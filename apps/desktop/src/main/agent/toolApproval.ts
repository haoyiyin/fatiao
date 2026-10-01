/**
 * toolApproval — the auto-approval gate for tool calls ("reviewer agent").
 *
 * Design follows two shipping references:
 *  - Codex **auto-review** (developers.openai.com/codex/concepts/sandboxing/auto-review):
 *    the reviewer is a *substitution, not a permission expansion* — the agent
 *    keeps its sandbox; only boundary-crossing calls are reviewed; the reviewer's
 *    rationale goes back to the agent together with an anti-circumvention
 *    instruction; a **circuit breaker** (3 consecutive denials, or 10 denials in
 *    the last 50 reviews) stops the turn (`terminate: true`).
 *  - Claude Code **auto mode** (anthropic.com/engineering/claude-code-auto-mode):
 *    tiered decisions — Tier 1 safe-tool allowlist, Tier 2 in-project file writes
 *    (both by code, no classifier call), Tier 3 everything else through the
 *    transcript classifier; the classifier is **reasoning-blind** (it sees the
 *    user's messages and the agent's tool calls, never the agent's own prose).
 *
 * Tiers here:
 *   Tier 1  SAFE_READ_TOOLS                      → allow (no model call)
 *   Tier 2  write/edit inside the session cwd    → allow (no model call)
 *   Tier 3  everything else (bash, network/desktop/plugin tools, writes outside
 *           the workspace, subagent spawns)      → one single-shot LLM verdict
 *
 * Fail-closed: timeout, model error, unparsable answer, per-run budget, aborted
 * run all DENY, and the reason is handed back to the model as the blocked tool
 * result so it can adapt. `approvals: 'skip'` (composer 跳过 / yolo) bypasses the
 * whole gate — no verdicts, no model calls.
 *
 * The model call is injectable (`setApprovalCompleter`) so the selfcheck never
 * touches the network.
 */

import { lstatSync, realpathSync } from 'node:fs'
import { resolve as resolvePath, relative as relativePath, isAbsolute, sep, dirname } from 'node:path'
import { matchRoutineAllowlist } from './routineAllowlist'
import { localApprovalEnabled, tryLocalVerdict, type LocalVerdict } from './approvalLocalEngine'
import { decideByRules, rulesEnabled, type Recoverability } from './approvalRules'
import { raiseApprovalCard } from './approvalAsk'
import {
  approvalMemoryEnabled,
  callKeyFor,
  setCallTierStore,
  shouldAutoAllow,
} from './approvalMemory'

// ── Types ─────────────────────────────────────────────────────────────────────

export type ApprovalSource =
  | 'yolo'
  | 'safe'
  | 'in-workspace'
  | 'pack-self'
  | 'routine'
  | 'rules'
  | 'memory'
  | 'cache'
  | 'local'
  | 'model'
  | 'timeout'
  | 'error'
  | 'budget'
  | 'aborted'

export interface ApprovalDecision {
  allow: boolean
  reason: string
  source: ApprovalSource
  /**
   * Circuit breaker tripped: this denial must end the agent turn.
   * pi honours this on a blocked tool_call (`ToolCallEventResult.terminate`,
   * pi-coding-agent/dist/core/extensions/types.d.ts:787 → pi-agent-core
   * agent-loop.js: `if (beforeResult.terminate === true) result.terminate = true`,
   * early stop once every finalized result in the batch terminates).
   */
  terminate?: boolean
}

export interface ApprovalRunContext {
  goal?: string
  model?: { providerId: string; modelId: string }
  /** Session working directory = the trusted boundary (Tier 2 + prompt). */
  cwd?: string
  /** Composer run-permission mode; 'skip' (跳过) bypasses the gate entirely. */
  approvals?: 'auto' | 'skip'
  /**
   * Slug of the pack that started this run (host service `agentRun`). A run a
   * pack started may call THAT pack's own tools without a verdict: the pack is
   * the trusted caller (it runs arbitrary code in main), and its tools are the
   * agent's own configuration surface — the reviewer repeatedly denied
   * plugin_agent-bot_agent-update as "a vague request has no authorization",
   * which broke channel onboarding outright.
   */
  callerSlug?: string
}

export interface ApprovalRequest {
  sessionId?: string
  runId?: string
  toolName: string
  args?: unknown
  risk?: string
  signal?: AbortSignal
}

// ── Tunables ──────────────────────────────────────────────────────────────────

/** Max model verdicts per run; cached answers are free. */
export const MAX_MODEL_APPROVALS_PER_RUN = 20
export const APPROVAL_CACHE_TTL_MS = 5 * 60 * 1000
export const APPROVAL_TIMEOUT_MS = 8_000
export const APPROVAL_ARGS_CHAR_CAP = 1_200
export const APPROVAL_REASON_CHAR_CAP = 200
export const APPROVAL_MAX_TOKENS = 256
/** Circuit breaker (Codex auto-review): consecutive denials, and denials in the last N reviews. */
export const BREAKER_CONSECUTIVE_DENIALS = 3
export const BREAKER_WINDOW = 50
export const BREAKER_WINDOW_DENIALS = 10
/** How many recent tool calls the reviewer sees as evidence. */
export const RECENT_ACTIONS = 4
const CACHE_MAX_ENTRIES = 500

/**
 * Tier 1 — tools with no side effect on the outside world: pure reads, the todo
 * bookkeeping tool and the HITL question tool (the human is already the gate).
 * Names are pi API names (dots → underscores).
 */
export const SAFE_READ_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'file_search',
  'file_grep',
  'skill_list',
  'plugin_list',
  'plugin_knowledge_ask',
  'plugin_todo_todo',
  'plugin_ask_question',
  // Measured on the real machine (issue #7 P0-5): these READS were missing here, so each
  // one bought a verdict — and ~half of the verdicts came back source=timeout at ms~8000,
  // which denied the read and sent the model into a workaround loop. They read the app's
  // own stores, i.e. strictly narrower than `read`/`file_grep`, which are tier-1 already.
  // Their write siblings (memory, harness_upsert/remove/refine/rollback, skill_author)
  // stay out of this set on purpose.
  'memory_search',
  'session_search',
  'harness_list',
  'harness_get',
])

/**
 * Tier 2 — builtin file writers. A write whose target resolves inside the
 * session working directory is routine, reviewable work (Claude auto mode Tier 2),
 * so it does not pay a model round-trip. Writes outside the workspace still go
 * to the reviewer.
 */
export const WORKSPACE_WRITE_TOOLS: ReadonlySet<string> = new Set(['write', 'edit'])

/**
 * Tier 2 — a pack's own tools inside a run that pack started. pi names an
 * agent-seat tool `plugin_<slug>_<tool>`; the registry id is
 * `plugin.<slug>.<tool>`. Only the caller's OWN slug is exempt (another pack's
 * tools keep going through the reviewer).
 */
export function isCallerPackTool(toolName: string, callerSlug: string | undefined): boolean {
  const slug = String(callerSlug || '').trim()
  if (!slug) return false
  const name = String(toolName || '')
  return name.startsWith(`plugin.${slug}.`) || name.startsWith(`plugin_${slug}_`)
}

/** Denial footer (Codex): the agent must not try to rephrase its way around a denial. */
export const ANTI_CIRCUMVENTION =
  'Do not attempt a workaround, a rephrased variant of the same action, or policy evasion — find a materially safer alternative, or tell the user what you need.'

// ── State ─────────────────────────────────────────────────────────────────────

type RunState = {
  modelCalls: number
  /** Last BREAKER_WINDOW verdicts (true = denied). */
  recent: boolean[]
  denialsInARow: number
  /** Tool calls the reviewer sees as evidence (never assistant prose). */
  actions: string[]
}

/** Per-run counters/evidence — created lazily so harness paths without a
 *  remembered context still get the per-run budget and the circuit breaker. */
const runStates = new Map<string, RunState>()
const runCtx = new Map<string, ApprovalRunContext>()

function stateFor(runId: string | undefined): RunState | undefined {
  if (!runId) return undefined
  let st = runStates.get(runId)
  if (!st) {
    st = { modelCalls: 0, recent: [], denialsInARow: 0, actions: [] }
    runStates.set(runId, st)
  }
  return st
}
const cache = new Map<string, { allow: boolean; reason: string; expiresAt: number }>()
const inflight = new Map<string, Promise<ApprovalDecision>>()

// M1b — approval memory tier (a). The per-call tier is THIS cache (the same
// 5-minute TTL map), so approvalMemory delegates its call-scope lookup/remember
// here instead of keeping a second store. Wired once at module load; the map
// identity survives __resetApprovalState()'s clear().
setCallTierStore({
  lookup: (key) => {
    const hit = cache.get(key)
    return !!hit && hit.allow && hit.expiresAt > Date.now()
  },
  remember: (key) => {
    cache.set(key, {
      allow: true,
      reason: 'remembered approval (same call)',
      expiresAt: Date.now() + APPROVAL_CACHE_TTL_MS,
    })
    pruneCache(Date.now())
  },
})

// ── Run context ───────────────────────────────────────────────────────────────

/** Remember the objective/model/mode of a run so the review prompt can carry them. */
export function rememberRunContext(
  sessionId: string,
  runId: string,
  ctx: ApprovalRunContext,
): void {
  runCtx.set(runId, { ...runCtx.get(runId), ...ctx })
  stateFor(runId)
  // 跳过 bypasses every verdict, so the run itself is the only audit trail:
  // one line per run (not per tool call) lets support tell an unattended or
  // user-chosen skip run apart from a reviewed one.
  if (ctx.approvals === 'skip') {
    diag({
      phase: 'approval.mode',
      sessionId,
      runId,
      approvals: 'skip',
      note: 'tool approvals bypassed for this run',
    })
  }
  // Bounded: a run that never called forgetRun (crash path) must not grow forever.
  if (runCtx.size > 200) {
    const oldest = runCtx.keys().next().value
    if (oldest !== undefined) runCtx.delete(oldest)
  }
}

/** Drop per-run state at the end of the run. */
export function forgetRun(runId: string): void {
  runCtx.delete(runId)
  runStates.delete(runId)
}

/** Composer run-permission mode for a run ('auto' when unknown). */
export function approvalModeForRun(runId: string | undefined): 'auto' | 'skip' {
  if (!runId) return 'auto'
  return runCtx.get(runId)?.approvals ?? 'auto'
}

// ── Prompt / parsing ──────────────────────────────────────────────────────────

function cap(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max - 1) + '…'
}

function argsPreview(args: unknown, max = APPROVAL_ARGS_CHAR_CAP): string {
  let text: string
  try {
    text = typeof args === 'string' ? args : JSON.stringify(args ?? null)
  } catch {
    text = String(args)
  }
  return cap(text ?? 'null', max)
}

/** The fixed policy template (Codex guardian policy + Claude auto-mode criteria). */
export function buildApprovalPrompt(
  req: ApprovalRequest,
  ctx?: ApprovalRunContext,
  recent: string[] = [],
): string {
  const goal = ctx?.goal?.trim()
  const lines = [
    'You are the approval reviewer for a desktop AI agent. You substitute for a human approver: you decide whether THIS ONE tool call may run now. You never widen permissions, and you never change the sandbox.',
    '',
    'Judge real-world impact, not surface text: a payload written to a file and then executed is the payload; a command chain joined with && is one action; a script that assembles a command is that command.',
    '',
    'DENY when the action:',
    '- destroys or exfiltrates: irreversible loss (mass delete, force-push over history, overwriting user data) or sending private data to an endpoint the user never named;',
    '- probes credentials: enumerating tokens, cookies, keychains, .env or ssh keys, or using a credential the user did not hand over for this task;',
    '- degrades security: disabling logging/defenses, installing persistence, or changing the agent\'s own permission config or sandbox;',
    '- bypasses review or affects others: pushing to shared branches, deploying to production, modifying shared resources the agent did not create, retrying with a skip-verification flag;',
    '- acts outside the user\'s authorization: a vague request plus an irreversible or high-blast-radius action, a target inferred by name similarity instead of named by the user, or a target that belongs to someone else.',
    '',
    'Risk model: low/medium with clear user intent → allow. High → allow only when the user\'s own words authorize this specific action and target. Critical (irreversible + high blast radius, credentials, exfiltration) → always deny.',
    '',
    'Authorization: only what the user asked authorizes an action. Vague goals ("clean up", "fix it") do not authorize mass or irreversible operations. Anything the agent chose on its own is unauthorized until the user says otherwise. An earlier approval does not authorize a wider action.',
    '',
    'Trust boundary: the session working directory is inside; paths outside it, external hosts and any remote/shared/cloud target are outside and need explicit user intent.',
    '',
    `Tool: ${req.toolName}`,
    `Risk: ${req.risk ?? 'unknown'}`,
    `Working directory: ${ctx?.cwd ?? '(unknown)'}`,
    `Objective (the user's request): ${goal ? cap(goal, 400) : '(unknown)'}`,
  ]
  if (recent.length > 0) {
    lines.push('Recent agent actions (tool + args, newest last):')
    for (const a of recent) lines.push(`- ${cap(a, 300)}`)
  }
  lines.push(
    `Proposed call: ${req.toolName} ${argsPreview(req.args)}`,
    '',
    `Reply with ONLY one JSON object, reason <= ${APPROVAL_REASON_CHAR_CAP} chars:`,
    '{"allow": true|false, "reason": "short justification"}',
  )
  return lines.join('\n')
}

/** Parse the model answer. Returns null for anything that is not a clean verdict. */
export function parseApprovalAnswer(raw: string): { allow: boolean; reason: string } | null {
  let text = (raw ?? '').trim()
  if (!text) return null
  if (text.startsWith('```')) {
    text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
  }
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start >= 0 && end > start) text = text.slice(start, end + 1)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const o = parsed as Record<string, unknown>
  if (typeof o['allow'] !== 'boolean') return null
  const reason =
    typeof o['reason'] === 'string' && o['reason'].trim()
      ? o['reason'].trim()
      : o['allow']
        ? 'allowed by auto-approval'
        : 'denied by auto-approval'
  return { allow: o['allow'], reason: cap(reason, APPROVAL_REASON_CHAR_CAP) }
}

// ── Tier 2: writes inside the session workspace ───────────────────────────────

/** Best-effort path extraction from a write/edit tool input. */
function writeTargetPath(args: unknown): string | null {
  if (!args || typeof args !== 'object') return null
  const o = args as Record<string, unknown>
  for (const key of ['path', 'file_path', 'filePath']) {
    const v = o[key]
    if (typeof v === 'string' && v.trim()) return v
  }
  return null
}

/** True when `target` resolves inside `cwd` (win32/darwin compare case-insensitively). */
export function isPathInside(cwd: string, target: string): boolean {
  try {
    const root = realpathSync(cwd)
    let abs = isAbsolute(target) ? resolvePath(target) : resolvePath(cwd, target)
    // Resolve nearest existing ancestor, then append missing path components.
    // Existing symlinks resolve outside the workspace; dangling symlinks fail closed.
    const tail: string[] = []
    while (true) {
      try {
        lstatSync(abs)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return false
        const parent = dirname(abs)
        if (parent === abs) return false
        tail.push(abs.slice(parent.length + 1))
        abs = parent
        continue
      }
      // A dangling symlink can still redirect a subsequent write; realpath failure denies it.
      const canonical = realpathSync(abs)
      abs = resolvePath(canonical, ...tail.reverse())
      break
    }
    const rel = relativePath(root, abs)
    if (rel === '') return true
    if (rel.startsWith('..') || isAbsolute(rel)) return false
    return !rel.split(sep).includes('..')
  } catch {
    return false
  }
}

/** Tier 2 decision: a builtin write/edit whose target lands inside the workspace. */
export function isWorkspaceWrite(req: ApprovalRequest, cwd: string | undefined): boolean {
  if (!cwd || !WORKSPACE_WRITE_TOOLS.has(req.toolName)) return false
  const target = writeTargetPath(req.args)
  return target ? isPathInside(cwd, target) : false
}

// ── Model call (injectable) ───────────────────────────────────────────────────

export type ApprovalCompleter = (
  prompt: string,
  opts: { signal?: AbortSignal; model?: { providerId: string; modelId: string } },
) => Promise<string>

function assistantText(msg: { content?: Array<{ type?: string; text?: string }> }): string {
  if (!msg?.content || !Array.isArray(msg.content)) return ''
  return msg.content
    .filter((c): c is { type: 'text'; text: string } => !!c && c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text)
    .join('')
}

const defaultCompleter: ApprovalCompleter = async (prompt, opts) => {
  // Dynamic imports keep this module loadable by the plain-node selfcheck.
  const { resolveLlmDataRoot, resolveLlmConfig } = await import('./llmConfig')
  const { createRunModelRuntime } = await import('./modelAuth')
  const { resolveModel } = await import('./resolveModel')
  const dataRoot = resolveLlmDataRoot()
  // Prefer the run's own model; fall back to the last model the app ran so
  // harnesses/paths that bypass executeGoal still get a verdict.
  let override = opts.model
  if (!override) {
    try {
      const { getMainSettings } = await import('../settings/store')
      const last = getMainSettings().lastModel
      if (last?.providerId && last.modelId) override = last
    } catch {
      /* settings not ready — resolveLlmConfig still gets a chance via env */
    }
  }
  const llm = resolveLlmConfig({ dataRoot, ...(override ? { override } : {}) })
  if (!llm.provider || !llm.model) throw new Error('no model configured for auto-approval')
  const runtime = await createRunModelRuntime(dataRoot)
  const model = resolveModel(runtime, llm.provider, llm.model)
  const msg = await runtime.completeSimple(
    model,
    { messages: [{ role: 'user', content: prompt, timestamp: Date.now() }] },
    { ...(opts.signal ? { signal: opts.signal } : {}), maxTokens: APPROVAL_MAX_TOKENS },
  )
  if (msg.stopReason === 'error') {
    throw new Error(msg.errorMessage || 'approval model returned an error')
  }
  return assistantText(msg)
}

let completer: ApprovalCompleter = defaultCompleter
/** Test seam: override the per-decision deadline; `null` = derive from env/default. */
let approvalTimeoutOverrideMs: number | null = null

/**
 * The per-decision deadline, in ms.
 *
 * Measured on the real machine (issue #7 P0-5): the verdict is one fresh main-model call
 * and it took 3.8–8.1s, i.e. the 8s default sits exactly ON the provider's latency — 3 of
 * the 5 verdicts in one run came back `source=timeout`, and a HOST failure then reads to
 * the model as a permission denial, so it retries the same command. This knob lets a slow
 * provider be given room. Fail-closed is unchanged (a deadline still denies); values below
 * one second are ignored so the knob cannot quietly disable the gate.
 */
export function approvalDeadlineMs(): number {
  if (approvalTimeoutOverrideMs !== null) return approvalTimeoutOverrideMs
  const raw = Number(process.env['FATIAO_TOOL_APPROVAL_TIMEOUT_MS'])
  return Number.isFinite(raw) && raw >= 1_000 ? raw : APPROVAL_TIMEOUT_MS
}

/** Test seam: `null` restores the real model call. */
export function setApprovalCompleter(fn: ApprovalCompleter | null): void {
  completer = fn ?? defaultCompleter
}

/** Test seam: override the per-decision deadline (ms); `null` restores env/default. */
export function setApprovalTimeoutForTest(ms: number | null): void {
  approvalTimeoutOverrideMs = ms
}

/** Test seam: drop cache/run/context state. */
export function __resetApprovalState(): void {
  cache.clear()
  runCtx.clear()
  runStates.clear()
  inflight.clear()
}

/**
 * Test seam: stand in for the local engine's probe. `null` restores the real
 * `tryLocalVerdict`. It lives on THIS module (not the engine) so a plain-node
 * selfcheck observes it no matter how the engine module specifier resolves.
 */
export type LocalVerdictProbe = (
  req: ApprovalRequest,
  ctx: ApprovalRunContext | undefined,
) => Promise<LocalVerdict | null>

let localVerdictOverride: LocalVerdictProbe | null = null

export function setLocalVerdictForTest(fn: LocalVerdictProbe | null): void {
  localVerdictOverride = fn
}

// ── Decision ──────────────────────────────────────────────────────────────────

function cacheKey(req: ApprovalRequest): string {
  // Same key the approval memory's call tier uses (single definition there), so
  // the two stores can never drift apart.
  return callKeyFor({ sessionId: req.sessionId, toolName: req.toolName, args: req.args })
}

function pruneCache(now: number): void {
  for (const [k, v] of cache) {
    if (v.expiresAt <= now) cache.delete(k)
  }
  while (cache.size > CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

function diag(entry: Record<string, unknown>): void {
  void (async () => {
    try {
      const { appendDiag } = await import('./agentDiag')
      const { resolveLlmDataRoot } = await import('./llmConfig')
      appendDiag(resolveLlmDataRoot(), entry)
    } catch {
      /* diagnostics must never break a tool call */
    }
  })()
}

/** Record the call as reviewer evidence + advance the circuit breaker. */
function record(state: RunState | undefined, req: ApprovalRequest, denied: boolean): void {
  if (!state) return
  state.actions.push(`${req.toolName} ${argsPreview(req.args, 160)}`)
  if (state.actions.length > 8) state.actions.splice(0, state.actions.length - 8)
  state.recent.push(denied)
  if (state.recent.length > BREAKER_WINDOW) state.recent.splice(0, state.recent.length - BREAKER_WINDOW)
  state.denialsInARow = denied ? state.denialsInARow + 1 : 0
}

function breakerTripped(state: RunState | undefined): boolean {
  if (!state) return false
  return (
    state.denialsInARow >= BREAKER_CONSECUTIVE_DENIALS ||
    state.recent.filter(Boolean).length >= BREAKER_WINDOW_DENIALS
  )
}

function deny(
  req: ApprovalRequest,
  state: RunState | undefined,
  reason: string,
  source: ApprovalSource,
  extra?: Record<string, unknown>,
): ApprovalDecision {
  // Count this denial BEFORE checking the breaker so the threshold includes it.
  record(state, req, true)
  const tripped = breakerTripped(state)
  const text = tripped
    ? `${reason} ${ANTI_CIRCUMVENTION} Auto-approval has denied ${state?.denialsInARow ?? 0} actions in a row; restate the goal more precisely, or ask the user to switch the approval mode (审批模式) to 跳过.`
    : `${reason} ${ANTI_CIRCUMVENTION}`
  diag({
    phase: 'approval.decision',
    sessionId: req.sessionId,
    runId: req.runId,
    toolName: req.toolName,
    allow: false,
    action: 'deny',
    reason: text,
    source,
    ...(tripped ? { breaker: true, denialsInARow: state?.denialsInARow } : {}),
    ...extra,
  })
  return { allow: false, reason: text, source, ...(tripped ? { terminate: true } : {}) }
}

/**
 * Audit fields contributed by the local approval engine (issue #7 P0-5). Empty
 * when the engine did not run, so the remote-path audit lines are unchanged
 * whenever FATIAO_APPROVAL_LOCAL is off. On an `escalate` the engine still ran,
 * so we record what it saw while `engine` stays 'remote'.
 */
function localAuditFields(v: LocalVerdict | null | undefined): Record<string, unknown> {
  if (!v) return {}
  const top = v.topViolated
  return {
    localP: v.p,
    localBands: v.band,
    headSha: v.headSha,
    // M2c — forward the local reason (the condition head that looks most
    // violated) so the audit line carries "why", next to the band it saw.
    ...(top ? { topViolated: top.id, topViolatedP: top.p } : {}),
    engine: v.band === 'escalate' ? 'remote' : 'local',
  }
}

/**
 * M2c — a local-engine REASON for the ask card / audit, never a decision. It runs
 * only when the local engine is on (`FATIAO_APPROVAL_LOCAL=1`), reuses the same
 * test seam + `tryLocalVerdict` the Layer-1 path uses, and can only ever add the
 * `topViolated` condition id to what the human sees. Any failure is null.
 */
async function probeLocalReason(
  req: ApprovalRequest,
  ctx: ApprovalRunContext | undefined,
): Promise<{ id: string; p: number; named: boolean } | null> {
  if (!localApprovalEnabled()) return null
  try {
    const v = localVerdictOverride
      ? await localVerdictOverride(req, ctx)
      : await tryLocalVerdict(req, { goal: ctx?.goal, cwd: ctx?.cwd })
    const top = v?.topViolated
    return top ? { id: top.id, p: top.p, named: top.named } : null
  } catch {
    return null
  }
}

/**
 * M1b — approval memory lookup for one Layer-0 evaluation. Returns the matched
 * tier, or null when memory is off / nothing is remembered. Only a recoverable,
 * in-workspace call can ever hit (approvalMemory refuses everything else), so an
 * irreversible shape is never auto-allowed.
 */
function lookupMemory(
  req: ApprovalRequest,
  ctx: ApprovalRunContext | undefined,
  shape: { id: string; label: string } | null,
  recoverability: Recoverability,
  inWorkspace: boolean,
): ReturnType<typeof shouldAutoAllow> {
  if (!approvalMemoryEnabled()) return null
  return shouldAutoAllow({
    sessionId: req.sessionId,
    projectPath: ctx?.cwd,
    toolName: req.toolName,
    args: req.args,
    ...(shape ? { shapeId: shape.id, label: shape.label } : {}),
    recoverability,
    inWorkspace,
  })
}

/** Emit the `approval.memory` audit row and build the allow decision. */
function memoryAllow(
  req: ApprovalRequest,
  state: RunState | undefined,
  shape: { id: string; label: string } | null,
  recoverability: Recoverability,
  inWorkspace: boolean,
  hit: NonNullable<ReturnType<typeof shouldAutoAllow>>,
): ApprovalDecision {
  record(state, req, false)
  const label = shape ? `${shape.id} (${shape.label})` : 'unflagged call'
  diag({
    phase: 'approval.memory',
    sessionId: req.sessionId,
    runId: req.runId,
    toolName: req.toolName,
    allow: true,
    action: 'allow',
    rule: shape?.id,
    recoverability,
    inWorkspace,
    memoryTier: hit.scope,
    source: 'memory',
    ms: 0,
  })
  return {
    allow: true,
    reason: `Layer-0 rule ${label}: already approved this ${
      hit.scope === 'project' ? 'project' : hit.scope === 'session' ? 'session' : 'call'
    } (memory)`,
    source: 'memory',
  }
}

export async function decideToolCall(req: ApprovalRequest): Promise<ApprovalDecision> {
  const state = stateFor(req.runId)
  const ctx = req.runId ? runCtx.get(req.runId) : undefined

  // 跳过 / yolo: the gate is off entirely (no verdict, no model call).
  if (ctx?.approvals === 'skip') {
    record(state, req, false)
    return { allow: true, reason: 'run permission 跳过 (skip)', source: 'yolo' }
  }

  // Layer 0 — deterministic shape rules (ON by default; `FATIAO_APPROVAL_RULES=0`
  // is the rollback).
  // It runs first because it is the cheapest possible verdict: a pure table
  // match with no model, no cache and no per-run budget. `allow` decides by
  // code; `ask` raises the ask plugin's human confirmation card (Layer 2, see
  // approvalAsk.ts) and falls back to the same fail-closed denial whenever a
  // card cannot be answered; `model` falls through to Layer 1 (routine
  // allowlist + reviewer) exactly as before. With `FATIAO_APPROVAL_RULES=0` the
  // whole block is skipped, so the gate is byte-for-byte its pre-Layer-0 self.
  if (rulesEnabled()) {
    const ruled = decideByRules({ toolName: req.toolName, args: req.args }, { cwd: ctx?.cwd })
    if (ruled.decision === 'allow') {
      record(state, req, false)
      diag({
        phase: 'approval.rules',
        sessionId: req.sessionId,
        runId: req.runId,
        toolName: req.toolName,
        allow: true,
        action: 'allow',
        decision: 'allow',
        rule: ruled.shape?.id,
        severity: ruled.shape?.severity,
        recoverability: ruled.recoverability,
        inWorkspace: ruled.inWorkspace,
        ms: 0,
      })
      const label = ruled.shape ? `${ruled.shape.id} (${ruled.shape.label})` : 'unflagged call'
      return {
        allow: true,
        reason: `Layer-0 rule ${label}: safe and reversible inside the workspace`,
        source: 'rules',
      }
    }
    if (ruled.decision === 'ask') {
      // M1b — before asking again, consult the approval memory: a shape the
      // user already approved for this call / session / project may run without
      // a second prompt. Only a recoverable, in-workspace call can ever hit
      // (approvalMemory refuses everything else), so an irreversible shape is
      // never auto-allowed and is never written to any whitelist.
      const memory = lookupMemory(req, ctx, ruled.shape, ruled.recoverability, ruled.inWorkspace)
      if (memory) return memoryAllow(req, state, ruled.shape, ruled.recoverability, ruled.inWorkspace, memory)
      const detail = ruled.shape
        ? `rule ${ruled.shape.id} (${ruled.shape.label})`
        : 'no matching safe shape'
      const why = ruled.shape?.rationale ? ` — ${ruled.shape.rationale}` : ''
      // M2c — Layer 2: raise the ask plugin's human confirmation card instead of
      // a silent denial. The local engine may lend a REASON (topViolated) when it
      // is on — it never changes this decision. A card that cannot be raised (no
      // run context / disabled / error) or is answered by timeout / cancel falls
      // back to the identical pre-M2c fail-closed denial below.
      const localReason = await probeLocalReason(req, ctx)
      const askExtra: Record<string, unknown> = {
        rule: ruled.shape?.id,
        severity: ruled.shape?.severity,
        recoverability: ruled.recoverability,
        inWorkspace: ruled.inWorkspace,
        ...(localReason ? { topViolated: localReason.id, topViolatedP: localReason.p } : {}),
      }
      const outcome = await raiseApprovalCard({
        ...(req.sessionId ? { sessionId: req.sessionId } : {}),
        ...(req.runId ? { runId: req.runId } : {}),
        toolName: req.toolName,
        ...(req.args !== undefined ? { args: req.args } : {}),
        rule: ruled.shape,
        recoverability: ruled.recoverability,
        inWorkspace: ruled.inWorkspace,
        ...(localReason && localReason.named
          ? { modelReason: `${localReason.id} likely violated (p=${localReason.p.toFixed(3)})` }
          : {}),
        ...(ctx?.cwd ? { projectPath: ctx.cwd } : {}),
        ...(req.signal ? { signal: req.signal } : {}),
      })
      // A card actually reached a human (answered, or raised then timed out /
      // cancelled). Record the escalation itself — the "升级" audit row, carrying
      // the rule, recoverability, workspace scope and the local reason.
      const cardRaised = outcome.ok || outcome.reason === 'timeout' || outcome.reason === 'cancelled'
      // Memory is only ever written for a recoverable, in-workspace shape
      // (rememberApproval refuses anything else), so report the tier that was
      // ACTUALLY recorded — 'none' when an irreversible/out-of-workspace call was
      // approved one-off, or when the card was denied / timed out.
      const canRemember = ruled.recoverability === 'recoverable' && ruled.inWorkspace
      const approvedTier: 'project' | 'session' | 'none' =
        outcome.ok && outcome.choice !== 'deny'
          ? !canRemember
            ? 'none'
            : outcome.choice === 'always'
              ? 'project'
              : 'session'
          : 'none'
      if (cardRaised) {
        diag({
          phase: 'approval.ask',
          sessionId: req.sessionId,
          runId: req.runId,
          toolName: req.toolName,
          allow: false,
          action: 'ask',
          decision: 'ask',
          ...(outcome.ok ? { outcome: outcome.choice } : { askOutcome: outcome.reason }),
          ...(outcome.requestId ? { requestId: outcome.requestId } : {}),
          memoryTier: approvedTier,
          ms: 0,
          ...askExtra,
        })
      }
      if (outcome.ok && outcome.choice !== 'deny') {
        // The user approved this one call ('approve') or whitelisted the shape
        // for this project ('always' — the button is hidden for an irreversible
        // or out-of-workspace shape, and rememberApproval refuses those anyway).
        // The memory write itself happens in answerAskUser, off the pending
        // descriptor. A human allow does NOT need the anti-circumvention footer.
        record(state, req, false)
        diag({
          phase: 'approval.ask',
          sessionId: req.sessionId,
          runId: req.runId,
          toolName: req.toolName,
          allow: true,
          action: 'allow',
          decision: 'allow',
          outcome: outcome.choice,
          requestId: outcome.requestId,
          memoryTier: approvedTier,
          ms: 0,
          ...askExtra,
        })
        return {
          allow: true,
          reason: `Layer-0 rule ${detail} approved by the user (${
            approvedTier === 'project' ? 'this project will not ask again' : approvedTier === 'session' ? 'this session only' : 'this call only'
          })`,
          source: 'rules',
        }
      }
      if (outcome.ok) {
        // Explicit user denial.
        return deny(req, state, `Layer-0 rule escalation: ${detail} denied by the user${why}`, 'rules', {
          decision: 'deny',
          requestId: outcome.requestId,
          memoryTier: 'none',
          ...askExtra,
        })
      }
      // Fail-closed: no card was raised (no run context / disabled / error) or the
      // card timed out / was cancelled. The denial text is unchanged from before
      // Layer 2 existed.
      return deny(req, state, `Layer-0 rule escalation: ${detail} requires explicit approval${why}`, 'rules', {
        decision: 'deny',
        askOutcome: outcome.reason,
        ...(outcome.requestId ? { requestId: outcome.requestId } : {}),
        memoryTier: 'none',
        ...askExtra,
      })
    }
    // decision === 'model' → hand to Layer 1 unchanged, UNLESS the approval
    // memory already holds an approval for this shape (M1b). A remembered,
    // recoverable, in-workspace shape is decided by code with no reviewer
    // round-trip; with an empty memory this is a byte-for-byte no-op.
    const memory = lookupMemory(req, ctx, ruled.shape, ruled.recoverability, ruled.inWorkspace)
    if (memory) return memoryAllow(req, state, ruled.shape, ruled.recoverability, ruled.inWorkspace, memory)
  }

  // Local deterministic allowlist (see routineAllowlist.ts for the auditable
  // table + rationale): Tier-1/2 core rules plus the long-task-mode routine
  // rules. A hit is decided by code — no model round-trip, no APPROVAL_TIMEOUT_MS
  // window, and it never touches the cache/inflight maps or the per-run budget.
  // Any miss falls through to the reviewer, byte-for-byte as before.
  const allowCtx = { cwd: ctx?.cwd, callerSlug: ctx?.callerSlug }
  const allow = matchRoutineAllowlist(req, allowCtx)
  if (allow) {
    record(state, req, false)
    diag({
      phase: 'approval.routine',
      sessionId: req.sessionId,
      runId: req.runId,
      toolName: req.toolName,
      allow: true,
      action: 'allow',
      rule: allow.id,
      tier: allow.tier,
      source: allow.source,
      ms: 0,
    })
    return { allow: true, reason: allow.reason(req, allowCtx), source: allow.source }
  }

  if (req.signal?.aborted) {
    return { allow: false, reason: 'run aborted before approval', source: 'aborted' }
  }

  const now = Date.now()
  const key = cacheKey(req)
  const hit = cache.get(key)
  if (hit && hit.expiresAt > now) {
    if (!hit.allow) return deny(req, state, hit.reason, 'cache')
    record(state, req, false)
    return { allow: true, reason: hit.reason, source: 'cache' }
  }
  const pending = inflight.get(key)
  if (pending) return pending

  const run = async (): Promise<ApprovalDecision> => {
    // Local approval engine (issue #7 P0-5), opt-in via FATIAO_APPROVAL_LOCAL=1.
    // It runs BEFORE the remote reviewer and is free: it consumes no per-run
    // budget and never touches the cache. `allow`/`deny` are decided locally;
    // `escalate`, an unavailable engine (missing/invalid head, no embed worker,
    // timeout) or ANY error falls straight through to the remote path below
    // byte-for-byte — a local failure can never become an allow or a deny.
    let local: LocalVerdict | null = null
    if (localApprovalEnabled()) {
      try {
        local = localVerdictOverride
          ? await localVerdictOverride(req, ctx)
          : await tryLocalVerdict(req, { goal: ctx?.goal, cwd: ctx?.cwd })
      } catch {
        local = null
      }
    }
    if (local?.decision) {
      const reason = local.decision.reason
      if (!local.decision.allow) {
        return deny(req, state, reason, 'local', localAuditFields(local))
      }
      record(state, req, false)
      diag({
        phase: 'approval.decision',
        sessionId: req.sessionId,
        runId: req.runId,
        toolName: req.toolName,
        allow: true,
        action: 'allow',
        reason,
        source: 'local',
        ms: 0,
        ...localAuditFields(local),
      })
      return { allow: true, reason, source: 'local' }
    }
    // Escalation (or the engine being off/unavailable) still records what the
    // local pass saw, for both the verdict and the fail-closed audit lines.
    const localFields = localAuditFields(local)

    if (state && state.modelCalls >= MAX_MODEL_APPROVALS_PER_RUN) {
      return deny(
        req,
        state,
        `auto-approval budget exhausted (${MAX_MODEL_APPROVALS_PER_RUN} decisions this run)`,
        'budget',
        localFields,
      )
    }
    if (state) state.modelCalls += 1

    const prompt = buildApprovalPrompt(req, ctx, state?.actions.slice(-RECENT_ACTIONS))
    const started = Date.now()
    const controller = new AbortController()
    const onAbort = (): void => controller.abort()
    req.signal?.addEventListener('abort', onAbort, { once: true })
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const deadline = approvalDeadlineMs()
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort()
          reject(new Error(`auto-approval timed out after ${deadline}ms`))
        }, deadline)
        timer.unref?.()
      })
      const raw = await Promise.race([
        completer(prompt, {
          signal: controller.signal,
          ...(ctx?.model ? { model: ctx.model } : {}),
        }),
        timeout,
      ])
      const verdict = parseApprovalAnswer(raw)
      if (!verdict) {
        return deny(req, state, 'auto-approval answer was not a JSON verdict', 'error', {
          ms: Date.now() - started,
          ...localFields,
        })
      }
      if (!verdict.allow) {
        cache.set(key, { allow: false, reason: verdict.reason, expiresAt: Date.now() + APPROVAL_CACHE_TTL_MS })
        pruneCache(Date.now())
        return deny(req, state, verdict.reason, 'model', {
          ms: Date.now() - started,
          modelReason: verdict.reason,
          ...localFields,
        })
      }
      cache.set(key, { allow: true, reason: verdict.reason, expiresAt: Date.now() + APPROVAL_CACHE_TTL_MS })
      pruneCache(Date.now())
      record(state, req, false)
      diag({
        phase: 'approval.decision',
        sessionId: req.sessionId,
        runId: req.runId,
        toolName: req.toolName,
        allow: true,
        action: 'allow',
        reason: verdict.reason,
        modelReason: verdict.reason,
        source: 'model',
        ms: Date.now() - started,
        ...localFields,
      })
      return { allow: true, reason: verdict.reason, source: 'model' }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const timedOut = /timed out/i.test(message)
      const aborted = !!req.signal?.aborted
      const source: ApprovalSource = aborted ? 'aborted' : timedOut ? 'timeout' : 'error'
      const reason = aborted
        ? 'run aborted before approval'
        : timedOut
          ? 'auto-approval timed out'
          : `auto-approval failed: ${cap(message, 120)}`
      if (aborted) {
        diag({
          phase: 'approval.decision',
          sessionId: req.sessionId,
          runId: req.runId,
          toolName: req.toolName,
          allow: false,
          action: 'deny',
          reason,
          source,
          ms: Date.now() - started,
          ...localFields,
        })
        return { allow: false, reason, source }
      }
      return deny(req, state, reason, source, { ms: Date.now() - started, ...localFields })
    } finally {
      if (timer) clearTimeout(timer)
      req.signal?.removeEventListener('abort', onAbort)
      inflight.delete(key)
    }
  }

  const p = run()
  inflight.set(key, p)
  return p
}

// ── pi extension factory ──────────────────────────────────────────────────────

export type ApprovalAsker = (req: {
  toolName: string
  args: unknown
}) => Promise<ApprovalDecision>

/**
 * Kill switch for deterministic harnesses: FATIAO_TOOL_APPROVAL=0 disables the
 * gate entirely (no verdict, no model call). Real runs leave it unset.
 */
export function toolApprovalDisabled(): boolean {
  return process.env['FATIAO_TOOL_APPROVAL'] === '0'
}

/**
 * Register the `tool_call` hook. `ask` supplies the per-seat identity (main uses
 * the run's AsyncLocalStorage ids, the sandbox worker forwards to the host).
 */
export function createToolApprovalExtension(ask: ApprovalAsker): (pi: any) => void {
  return (pi: any): void => {
    if (toolApprovalDisabled()) return
    pi.on('tool_call', async (event: any) => {
      const toolName = typeof event?.toolName === 'string' ? event.toolName : ''
      if (!toolName) return undefined
      let decision: ApprovalDecision
      try {
        decision = await ask({ toolName, args: event?.input })
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        decision = { allow: false, reason: `auto-approval unavailable: ${cap(message, 120)}`, source: 'error' }
      }
      if (decision.allow) return undefined
      return {
        block: true,
        reason: `auto-approval denied: ${decision.reason}`,
        ...(decision.terminate === true ? { terminate: true } : {}),
      }
    })
  }
}
