/**
 * toolApproval — the auto-approval gate for tool calls.
 *
 * THREE LAYERS, cheapest first, with the MODEL REVIEWER as the terminal
 * (Codex-style auto-approval, 2026-10-03). Auto mode must not disturb the user:
 * the rules settle what they can, and the rule-stripped remainder is reviewed by
 * the model. A model "no" is a silent, fail-closed denial.
 *
 *   Layer 0  deterministic shape rules (`approvalRules.ts`, ON by default).
 *            `deny`  — a DANGER_DENY_IDS call (plan 3.1) is denied outright: no
 *                     local probe, no reviewer, no card.
 *            `allow` — a safe, recoverable, in-workspace (or strict-read) call
 *                     is allowed by code.
 *            `uncovered` — everything else (including a `block` rule that is not
 *                     on the deny list) is carried to the later layers.
 *   Layer 1  local embedding head (`approvalLocalEngine.ts`, ON by default).
 *            allow / deny by code; `escalate` (or an unavailable engine) falls
 *            through. It is reached ONLY for an `uncovered` verdict.
 *   Layer 2  model reviewer (`approvalReview.ts`) — the TERMINAL for an
 *            `uncovered` verdict the local engine did not settle. Four outcomes,
 *            none of which raises a card: allow → run (+ a 5-minute call-tier
 *            cache); deny → fail closed (`source=model`); timeout → fail closed
 *            (`source=timeout`); error/no model → fail closed (`source=error`).
 *            `FATIAO_APPROVAL_REVIEW=0` rolls the terminal back to the human
 *            confirmation card (`approvalAsk.ts` → ask plugin HITL),
 *            byte-for-byte the pre-2026-10-03 behaviour (including the
 *            `ask-unanswered` widening for a recoverable, in-workspace call).
 *
 * Before Layer 0 sit the builtin fast paths, decided by code with no model call:
 * Tier 1 safe reads (`SAFE_READ_TOOLS`), Tier 2 in-workspace writes and the
 * calling pack's own tools (`routineAllowlist.ts`). `approvals: 'skip'`
 * (composer 跳过 / yolo) bypasses the whole gate.
 *
 * Fail-closed throughout: an aborted run, a reviewer deny/timeout/error, a local
 * deny and a danger-list deny all DENY, and the reason is handed back to the model
 * as the blocked tool result (with the anti-circumvention instruction) so it can
 * adapt. The only widenings are the bounded card-rollback behaviour above and the
 * rules' strict-read allow.
 */

import { lstatSync, realpathSync } from 'node:fs'
import { resolve as resolvePath, relative as relativePath, isAbsolute, sep, dirname } from 'node:path'
import { matchRoutineAllowlist } from './routineAllowlist'
import { localApprovalEnabled, tryLocalVerdict, type LocalVerdict } from './approvalLocalEngine'
import {
  decideByRules,
  rulesEnabled,
  type Recoverability,
  type RuleEvaluation,
  type ShapeClassification,
} from './approvalRules'
import { raiseApprovalCard } from './approvalAsk'
import {
  reviewEnabled,
  reviewToolCall,
  setReviewCompleterForTest,
  setReviewTimeoutForTest,
  type ReviewInput,
} from './approvalReview'

// Test seams re-exported through THIS module for the same reason
// `setLocalVerdictForTest` lives here: a plain-node selfcheck importing
// `./approvalReview.ts` directly gets a SECOND module instance under tsx, so a
// seam set there would never reach the reviewer this module actually calls.
export { setReviewCompleterForTest, setReviewTimeoutForTest }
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
  | 'local'
  /**
   * Layer 2 reviewer verdicts (Codex-style auto-approval, 2026-10-03). `'model'`
   * is both the reviewer allow and its explicit deny; `'timeout'` / `'error'`
   * are the fail-closed terminals when the reviewer cannot decide. All four are
   * card-free: the human card is reachable only with `FATIAO_APPROVAL_REVIEW=0`.
   */
  | 'model'
  | 'timeout'
  | 'error'
  | 'aborted'
  /**
   * Layer-2 human answers (issue #39-A): a human pressed 批准 ('ask-allow') or
   * 拒绝 ('ask-deny') on the confirmation card. These are kept DISTINCT from
   * 'rules' so an audit reader can never mistake a human denial for a Layer-0
   * rule denial (or a human approval for a code allow).
   */
  | 'ask-allow'
  | 'ask-deny'
  /**
   * Layer 2 widened (issue #19): no human answered the confirmation card — it
   * could not be raised (no run / ask context, or disabled), it timed out, or the
   * run was cancelled — and the call is RECOVERABLE ∧ inside the workspace, so
   * code proceeded. Always audited with `unanswered:true`.
   */
  | 'ask-unanswered'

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
  /** Session working directory = the trusted boundary (Tier 2). */
  cwd?: string
  /**
   * Wave 4 高-1 — the app's own READ range (installed skills/plugins under the
   * data root + the factory resources dir). A read-only tool/shell command is
   * auto-allowed by Layer 0 only when its explicit path lands inside one of
   * these roots; every other read falls through to the routine allowlist or the
   * human card. Filled by `agentIpc.ts` beside `cwd`; absent for non-Electron
   * callers, which keeps the fail-closed default.
   */
  readRoots?: string[]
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

/** How long an approval-memory call-tier entry (the verdict cache) stays warm. */
export const APPROVAL_CACHE_TTL_MS = 5 * 60 * 1000
/** Circuit breaker (Codex auto-review): consecutive denials, and denials in the last N reviews. */
export const BREAKER_CONSECUTIVE_DENIALS = 3
export const BREAKER_WINDOW = 50
export const BREAKER_WINDOW_DENIALS = 10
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
 * to the escalation layers.
 */
export const WORKSPACE_WRITE_TOOLS: ReadonlySet<string> = new Set(['write', 'edit'])

/**
 * Tier 2 — a pack's own tools inside a run that pack started. pi names an
 * agent-seat tool `plugin_<slug>_<tool>`; the registry id is
 * `plugin.<slug>.<tool>`. Only the caller's OWN slug is exempt (another pack's
 * tools still go through the escalation layers).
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
  /** Last BREAKER_WINDOW verdicts (true = denied). */
  recent: boolean[]
  denialsInARow: number
}

/** Per-run counters — created lazily so harness paths without a remembered
 *  context still get the circuit breaker. */
const runStates = new Map<string, RunState>()
const runCtx = new Map<string, ApprovalRunContext>()

function stateFor(runId: string | undefined): RunState | undefined {
  if (!runId) return undefined
  let st = runStates.get(runId)
  if (!st) {
    st = { recent: [], denialsInARow: 0 }
    runStates.set(runId, st)
  }
  return st
}
const cache = new Map<string, { allow: boolean; reason: string; expiresAt: number }>()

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

/** Remember the objective/model/mode of a run so the escalation layers can carry them. */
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

// ── Helpers ───────────────────────────────────────────────────────────────────

function cap(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max - 1) + '…'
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

/** Test seam: drop cache/run/context state. */
export function __resetApprovalState(): void {
  cache.clear()
  runCtx.clear()
  runStates.clear()
}

// ── Decision ──────────────────────────────────────────────────────────────────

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

/** Advance the circuit breaker with one verdict. */
function record(state: RunState | undefined, denied: boolean): void {
  if (!state) return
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
  record(state, true)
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

/** Audit fields contributed by the local approval engine (issue #7 P0-5). */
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
  }
}

/**
 * Layer-1 audit payload carried into the Layer-2 escalation rows (issue #19): the
 * head's probability on this call (always, even when it named no single violated
 * condition) plus — when the head named one — the most-violated condition. This is
 * TELEMETRY for the audit line, never a decision.
 */
export interface EscalationLocal {
  /** Verdict-level P the head scores for this call. */
  p: number
  /** Which head produced `p` (best-effort). */
  headSha?: string
  /** The single most-violated condition, or null when the head named none. */
  top: { id: string; p: number; named: boolean } | null
}

/** `LocalVerdict` → the escalation audit payload. Null in, null out. */
function escalationLocalOf(v: LocalVerdict | null | undefined): EscalationLocal | null {
  if (!v) return null
  const top = v.topViolated
  return {
    p: v.p,
    ...(v.headSha ? { headSha: v.headSha } : {}),
    top: top ? { id: top.id, p: top.p, named: top.named } : null,
  }
}

/**
 * M1b — approval memory lookup for one Layer-0 evaluation. Returns the matched
 * tier, or null when memory is off / nothing is remembered. Only a recoverable
 * call can ever hit (approvalMemory refuses everything else), so an irreversible
 * shape is never auto-allowed. `inWorkspace` is forwarded for audit only — it no
 * longer gates the memory (C.1).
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
  record(state, false)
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

/**
 * Layer 2 — raise the human confirmation card and map the answer to a decision.
 *
 * @param esc.local Layer-1 telemetry (probability + named condition) for the audit
 *
 * The SINGLE terminal every escalation goes through: a Layer-0 `ask` verdict and
 * a Layer-0 `uncovered` verdict the local engine could not settle both land here.
 * The card carries 做什么 / 为什么问 / 影响面 and the three answers (批准 / 拒绝 /
 * 这类以后别问, the last only for a recoverable, in-workspace shape). Any outcome
 * that is not a real human answer — no ask context, a disabled card, a timeout or
 * a cancel — is then answered by CODE: a recoverable, in-workspace call PROCEEDS
 * (source=ask-unanswered, audited unanswered:true) so an unattended long task is
 * not blocked by an unanswerable card (issue #19); an irreversible or
 * out-of-workspace call, and any raise ERROR, fails CLOSED with the pre-Layer-2
 * denial wording. There is NO reviewer fallback.
 */
async function escalateToHuman(
  req: ApprovalRequest,
  state: RunState | undefined,
  ctx: ApprovalRunContext | undefined,
  esc: {
    shape: ShapeClassification | null
    recoverability: Recoverability
    inWorkspace: boolean
    local: EscalationLocal | null
  },
): Promise<ApprovalDecision> {
  const detail = esc.shape
    ? `rule ${esc.shape.id} (${esc.shape.label})`
    : 'no matching safe shape'
  const why = esc.shape?.rationale ? ` — ${esc.shape.rationale}` : ''
  const askExtra: Record<string, unknown> = {
    rule: esc.shape?.id,
    severity: esc.shape?.severity,
    recoverability: esc.recoverability,
    inWorkspace: esc.inWorkspace,
    // Layer-1 telemetry (issue #19): the head's probability on THIS call goes into
    // every escalation audit row — even when it named no single violated condition
    // (issue: a `model` verdict with no `topViolated` used to drop the score).
    ...(esc.local
      ? { localP: esc.local.p, ...(esc.local.headSha ? { headSha: esc.local.headSha } : {}) }
      : {}),
    ...(esc.local?.top ? { topViolated: esc.local.top.id, topViolatedP: esc.local.top.p } : {}),
  }
  const outcome = await raiseApprovalCard({
    ...(req.sessionId ? { sessionId: req.sessionId } : {}),
    ...(req.runId ? { runId: req.runId } : {}),
    toolName: req.toolName,
    ...(req.args !== undefined ? { args: req.args } : {}),
    rule: esc.shape,
    recoverability: esc.recoverability,
    inWorkspace: esc.inWorkspace,
    // 为什么问你 (issue #39-C): every escalation must produce a reason, because
    // the card renders its "why" row only when one exists. Three sources, in
    // order: the matched rule (label/rationale, the normal path), the local
    // model's reason (a named condition, or a generic line carrying its
    // probability), and — when BOTH are absent (an unflagged shape AND layer 1
    // inert: no interpreter / no head) — a neutral fallback so the row is never
    // blank on a machine where the local model cannot run.
    ...(esc.local
      ? {
          modelReason: esc.local.top?.named
            ? `${esc.local.top.id} likely violated (p=${esc.local.top.p.toFixed(3)})`
            : `local model flagged this call (p=${esc.local.p.toFixed(3)})`,
        }
      : esc.shape
        ? {}
        : { modelReason: 'this call did not match a pre-approved safe shape' }),
    ...(ctx?.cwd ? { projectPath: ctx.cwd } : {}),
    // Phase B: the run's original goal is handed to the EXPLAINER (it writes the
    // card's 做什么/为什么问你 in Chinese); it never influences the decision.
    ...(ctx?.goal ? { goal: ctx.goal } : {}),
    ...(req.signal ? { signal: req.signal } : {}),
  })
  // A card actually reached a human (answered, or raised then timed out /
  // cancelled). Record the escalation itself — the "升级" audit row, carrying
  // the rule, recoverability, workspace scope and the local reason.
  const cardRaised = outcome.ok || outcome.reason === 'timeout' || outcome.reason === 'cancelled'
  // Memory is only ever written for a recoverable shape (rememberApproval
  // refuses anything else), so report the tier that was ACTUALLY recorded —
  // 'none' when an irreversible call was approved one-off, or when the card was
  // denied / timed out. `inWorkspace` is no longer part of this gate (C.1).
  // Wave 5 — an 'always' (这类以后别问) answer only persists at PROJECT scope when
  // the call carries a CONCRETE shape id (rememberApproval refuses a shape-less
  // project entry); report 'none' in that case instead of a tier that was not
  // written, mirroring the card's canRemember flag.
  const canPersistSession = esc.recoverability === 'recoverable'
  const canPersistProject = canPersistSession && !!esc.shape?.id && esc.shape.id !== 'none'
  const approvedTier: 'project' | 'session' | 'none' =
    outcome.ok && outcome.choice !== 'deny'
      ? !canPersistSession
        ? 'none'
        : outcome.choice === 'always'
          ? canPersistProject
            ? 'project'
            : 'none'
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
    // The user approved this one call ('approve') or whitelisted the shape for
    // this project ('always' — the button is hidden for an irreversible or
    // out-of-workspace shape, and rememberApproval refuses those anyway). The
    // memory write itself happens in answerAskUser, off the pending descriptor.
    // A human allow does NOT need the anti-circumvention footer.
    record(state, false)
    diag({
      phase: 'approval.ask',
      sessionId: req.sessionId,
      runId: req.runId,
      toolName: req.toolName,
      allow: true,
      action: 'allow',
      decision: 'allow',
      source: 'ask-allow',
      outcome: outcome.choice,
      requestId: outcome.requestId,
      memoryTier: approvedTier,
      ms: 0,
      ...askExtra,
    })
    return {
      allow: true,
      reason: `Layer-0 escalation: ${detail} approved by the user (${
        approvedTier === 'project' ? 'this project will not ask again' : approvedTier === 'session' ? 'this session only' : 'this call only'
      })`,
      source: 'ask-allow',
    }
  }
  if (outcome.ok) {
    // Explicit user denial.
    return deny(req, state, `Layer-0 escalation: ${detail} denied by the user${why}`, 'ask-deny', {
      decision: 'deny',
      requestId: outcome.requestId,
      memoryTier: 'none',
      ...askExtra,
    })
  }
  // Nobody answered the card. That covers the three ways a card goes unanswered
  // (issue #19): it could not be raised at all (no run / ask context, or the card
  // is disabled), it timed out, or the run was cancelled. A RECOVERABLE call that
  // stays INSIDE the workspace PROCEEDS — otherwise an unattended long task would
  // be interrupted by a card deadline. The audit carries source=ask-unanswered and
  // unanswered:true so it is distinguishable from a human approval and from a
  // fail-closed irreversible ask. An irreversible / out-of-workspace call, and any
  // raise ERROR (outcome.reason==='error'), still fails CLOSED below: the widening
  // is bounded to the recoverable, in-workspace shape.
  if (outcome.reason !== 'error' && esc.recoverability === 'recoverable' && esc.inWorkspace) {
    record(state, false)
    diag({
      phase: 'approval.ask',
      sessionId: req.sessionId,
      runId: req.runId,
      toolName: req.toolName,
      allow: true,
      action: 'allow',
      decision: 'allow',
      source: 'ask-unanswered',
      unanswered: true,
      askOutcome: outcome.reason,
      ...(outcome.requestId ? { requestId: outcome.requestId } : {}),
      memoryTier: 'none',
      ms: 0,
      ...askExtra,
    })
    return {
      allow: true,
      reason:
        `Layer-0 escalation: ${detail} had no human answer (${outcome.reason}); ` +
        'allowed because the call is recoverable and stays inside the workspace ' +
        '(ask-unanswered — no confirmation card reached a human).',
      source: 'ask-unanswered',
    }
  }
  // Fail-closed: the card errored, or no card could be raised for a shape we may
  // NOT widen (irreversible, or outside the workspace), or the card timed out /
  // was cancelled on such a shape. There is no reviewer fallback.
  return deny(req, state, `Layer-0 escalation: ${detail} requires explicit approval${why}`, 'rules', {
    decision: 'deny',
    askOutcome: outcome.reason,
    ...(outcome.requestId ? { requestId: outcome.requestId } : {}),
    memoryTier: 'none',
    ...askExtra,
  })
}

/** The same key the approval-memory call tier uses (single definition there). */
function cacheKey(req: ApprovalRequest): string {
  return callKeyFor({ sessionId: req.sessionId, toolName: req.toolName, args: req.args })
}

/**
 * Layer 2 (Codex-style, 2026-10-03) — the MODEL REVIEWER is the terminal for a
 * Layer-0 `uncovered` verdict the local engine could not settle.
 *
 * Four outcomes, NONE of which raises a card:
 *   allow   → run, and remember the exact call for 5 minutes (the same call-tier
 *             map approval memory delegates to via `setCallTierStore`);
 *   deny    → fail closed with source `'model'`;
 *   timeout → fail closed with source `'timeout'` (the reviewer is aborted);
 *   error   → fail closed with source `'error'` (no model, bad answer, abort).
 *
 * `reviewToolCall` never throws, so a reviewer failure can only ever deny — it
 * can never become an allow and it can never reach the human card. The card is
 * still reachable, byte-for-byte, when `FATIAO_APPROVAL_REVIEW=0` rolls back.
 */
/**
 * The single terminal for an `uncovered` verdict the local engine did not settle:
 * the model reviewer by default, or the human card when `FATIAO_APPROVAL_REVIEW=0`
 * rolls back. Both raise NO card unless the reviewer is rolled back.
 */
function terminal(
  req: ApprovalRequest,
  state: RunState | undefined,
  ctx: ApprovalRunContext | undefined,
  ruled: RuleEvaluation,
  local: LocalVerdict | null,
): Promise<ApprovalDecision> {
  if (!reviewEnabled()) {
    return escalateToHuman(req, state, ctx, {
      shape: ruled.shape,
      recoverability: ruled.recoverability,
      inWorkspace: ruled.inWorkspace,
      local: escalationLocalOf(local),
    })
  }
  return reviewEscalation(req, state, ctx, ruled, local)
}

async function reviewEscalation(
  req: ApprovalRequest,
  state: RunState | undefined,
  ctx: ApprovalRunContext | undefined,
  ruled: RuleEvaluation,
  local: LocalVerdict | null,
): Promise<ApprovalDecision> {
  const input: ReviewInput = {
    toolName: req.toolName,
    ...(req.args !== undefined ? { args: req.args } : {}),
    ...(req.risk ? { risk: req.risk } : {}),
    ...(ctx?.cwd ? { cwd: ctx.cwd } : {}),
    ...(ctx?.goal ? { goal: ctx.goal } : {}),
    ...(ruled.shape
      ? {
          rule: {
            id: ruled.shape.id,
            label: ruled.shape.label,
            rationale: ruled.shape.rationale,
            severity: ruled.shape.severity,
          },
        }
      : {}),
    recoverability: ruled.recoverability,
    inWorkspace: ruled.inWorkspace,
    ...(local ? { localP: local.p } : {}),
  }
  const verdict = await reviewToolCall(input, {
    ...(req.signal ? { signal: req.signal } : {}),
    ...(ctx?.model ? { model: ctx.model } : {}),
  })
  const localFields = localAuditFields(local)
  const detail = ruled.shape
    ? `rule ${ruled.shape.id} (${ruled.shape.label})`
    : 'no matching safe shape'
  if (verdict.outcome === 'allow') {
    // Reviewer allow = a fresh verdict; remember the exact call for 5 minutes so a
    // repeated identical call is settled by code (source 'memory', no new review).
    cache.set(cacheKey(req), {
      allow: true,
      reason: verdict.reason,
      expiresAt: Date.now() + APPROVAL_CACHE_TTL_MS,
    })
    pruneCache(Date.now())
    record(state, false)
    diag({
      phase: 'approval.review',
      sessionId: req.sessionId,
      runId: req.runId,
      toolName: req.toolName,
      allow: true,
      action: 'allow',
      decision: 'allow',
      source: 'model',
      rule: ruled.shape?.id,
      recoverability: ruled.recoverability,
      inWorkspace: ruled.inWorkspace,
      modelReason: verdict.reason,
      ms: verdict.ms,
      ...localFields,
    })
    return { allow: true, reason: `Reviewer allowed ${detail}: ${verdict.reason}`, source: 'model' }
  }
  const source: ApprovalSource =
    verdict.outcome === 'deny' ? 'model' : verdict.outcome === 'timeout' ? 'timeout' : 'error'
  const reason =
    verdict.outcome === 'deny'
      ? `Reviewer denied ${detail}: ${verdict.reason}`
      : verdict.outcome === 'timeout'
        ? `Reviewer could not decide ${detail} in time; failing closed`
        : `Reviewer unavailable for ${detail} (${verdict.reason}); failing closed`
  return deny(req, state, reason, source, {
    decision: 'deny',
    reviewOutcome: verdict.outcome,
    ...(verdict.outcome === 'deny' ? { modelReason: verdict.reason } : {}),
    ms: verdict.ms,
    ...localFields,
  })
}

export async function decideToolCall(req: ApprovalRequest): Promise<ApprovalDecision> {
  const state = stateFor(req.runId)
  const ctx = req.runId ? runCtx.get(req.runId) : undefined

  // 跳过 / yolo: the gate is off entirely (no verdict, no model call).
  if (ctx?.approvals === 'skip') {
    record(state, false)
    return { allow: true, reason: 'run permission 跳过 (skip)', source: 'yolo' }
  }

  // Layer 0 — deterministic shape rules (ON by default; `FATIAO_APPROVAL_RULES=0`
  // is the rollback for the whole Layer-0 block).
  // `allow` decides by code; `ask` escalates to the human card (Layer 2, see
  // approvalAsk.ts); `model` (recoverable + in-workspace, not proven safe) is
  // carried to the body below, where — after the routine allowlist and the local
  // engine have had their say — it becomes the human card too. There is no
  // reviewer round-trip anywhere.
  let layer0Model: RuleEvaluation | null = null
  if (rulesEnabled()) {
    // NOTE: the variable is still called layer0Model for churn-minimalism, but
    // Wave 1 renamed the Layer-0 verdict it carries from 'model' to 'uncovered'.
    const ruled = decideByRules(
      { toolName: req.toolName, args: req.args },
      { cwd: ctx?.cwd, readRoots: ctx?.readRoots },
    )
    if (ruled.decision === 'allow') {
      record(state, false)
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
    if (ruled.decision === 'deny') {
      // DANGER_DENY_IDS (plan 3.1) — an UNCONDITIONAL danger verdict. The user
      // decided a narrow class of actions is never acceptable in auto mode,
      // whatever the goal says. Decided by CODE only: no local probe, no
      // reviewer, no card. Switching to 跳过 is the only way to run one.
      return deny(
        req,
        state,
        `Layer-0 danger rule ${
          ruled.shape ? `${ruled.shape.id} (${ruled.shape.label})` : 'matched'
        } is denied outright in auto mode`,
        'rules',
        {
          decision: 'deny',
          rule: ruled.shape?.id,
          severity: ruled.shape?.severity,
          recoverability: ruled.recoverability,
          inWorkspace: ruled.inWorkspace,
          memoryTier: 'none',
        },
      )
    }
    // decision === 'uncovered'.
    if (ruled.shape?.severity === 'block') {
      // A `block` rule NOT on the deny list is still an EXPLICIT danger verdict
      // (plan 3.2): the reviewer decides it (or the card on rollback) and nothing
      // cheaper may. The approval memory is never consulted (a dangerous shape
      // must never be memorizable), the routine allowlist may not exempt it, and
      // no local probe re-litigates it.
      return terminal(req, state, ctx, ruled, null)
    }
    // No DANGER_DENY rule fired and no danger rule matched at all. The approval
    // memory is consulted first (M1b): a remembered shape is decided by code with
    // no escalation; with an empty memory this is a no-op. `layer0Model`
    // remembers the verdict so the body below can run the routine allowlist
    // (which may still exempt the call) and Layer 1 before the terminal.
    const memory = lookupMemory(req, ctx, ruled.shape, ruled.recoverability, ruled.inWorkspace)
    if (memory) return memoryAllow(req, state, ruled.shape, ruled.recoverability, ruled.inWorkspace, memory)
    // ALWAYS remember the uncovered verdict. Wave 1 no longer guarantees it is
    // recoverable + in-workspace: an unmatched call can carry `unknown`
    // recoverability (a rule missing from the table) or sit outside the cwd. The
    // old `if (recoverable && inWorkspace)` guard then LEFT layer0Model null, so
    // an uncovered call whose Layer-1 verdict escalated fell through to the
    // fail-closed "no reviewer" deny instead of reaching the card. Carrying the
    // verdict unconditionally restores the terminal contract: Layer 1 decides
    // when it can, and the card (which itself fails closed for a non-recoverable
    // or out-of-workspace shape nobody answered) is reached otherwise.
    layer0Model = ruled
  }

  // Local deterministic allowlist (see routineAllowlist.ts for the auditable
  // table + rationale): Tier-1/2 core rules plus the long-task-mode routine
  // rules. A hit is decided by code — no model round-trip and no card.
  // Wave 5 高-1: readRoots is threaded through so the Tier-1 safe-read rule
  // shares Layer 0's read boundary (a path-bearing read must land in cwd or a
  // read root, otherwise it must fall through to the card).
  const allowCtx = { cwd: ctx?.cwd, readRoots: ctx?.readRoots, callerSlug: ctx?.callerSlug }
  const allow = matchRoutineAllowlist(req, allowCtx)
  if (allow) {
    record(state, false)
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

  // Layer 1 — local approval engine (issue #7 P0-5), ON by default; the rollback
  // is `FATIAO_APPROVAL_LOCAL=0`. It is free: no per-run budget, no cache. Its
  // `allow` / `deny` bands decide by code; `escalate`, an unavailable engine
  // (missing/invalid head, no embed worker, timeout) or ANY error falls through
  // to the human card below — a local failure can never become an allow or a deny.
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
    record(state, false)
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

  // Layer 2 — the terminal. By default (Codex-style auto-approval, 2026-10-03)
  // the MODEL REVIEWER decides a Layer-0 `uncovered` verdict the local engine
  // did not settle: allow → run, deny/timeout/error → fail closed, and NEVER a
  // card. `FATIAO_APPROVAL_REVIEW=0` restores the human card byte-for-byte.
  if (layer0Model) {
    // `local` carries Layer-1 telemetry (the head's probability on this exact
    // call, even when it named no single violated condition — issue #19).
    return terminal(req, state, ctx, layer0Model, local)
  }

  // Reached only with Layer 0 rolled back (`FATIAO_APPROVAL_RULES=0`): there is no
  // shape verdict to escalate and no reviewer to fall back to, so the call fails
  // CLOSED.
  return deny(
    req,
    state,
    'Layer 0 is disabled (FATIAO_APPROVAL_RULES=0) and this call was not decided by the local engine; no reviewer fallback exists',
    'rules',
    { decision: 'deny', askOutcome: 'unavailable' },
  )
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
        decision = { allow: false, reason: `auto-approval unavailable: ${cap(message, 120)}`, source: 'rules' }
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
