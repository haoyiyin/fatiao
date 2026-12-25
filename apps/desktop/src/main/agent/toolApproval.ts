/**
 * toolApproval — the auto-approval gate for tool calls.
 *
 * THREE-LAYER SMART GATE (plus fail-closed Pre-Gate floors):
 *
 *   `approvals: 'skip'` (composer 跳过 / yolo) bypasses the whole gate.
 *   Aborted runs fail closed before any approval work.
 *
 *   Pre-Gate floors (cannot be waived by allowlist, memory, routine rules,
 *   Guardian, or a human card):
 *     * hardline safety floor (`agent/approvalDetection.ts`)
 *     * user custom `denyPatterns` (`agent/approvalPolicy.ts`)
 *
 *   Layer 0 — deterministic rules (`approvalRules.ts`, ON by default):
 *     `allow` — a safe, recoverable, in-workspace (or strict-read) call is
 *     allowed by code. `deny` — a DANGER_DENY rule is denied outright.
 *     `uncovered` — everything else proceeds. Before Layer 0 sit the builtin
 *     fast paths: safe reads (`SAFE_READ_TOOLS`), in-workspace writes and the
 *     calling pack's own tools (`routineAllowlist.ts`).
 *
 *   Between Layer 0 and Guardian sit the user permanent allowlist
 *   (`allowPatterns`, refused for compound/manualOnly/scanIncomplete calls),
 *   approval memory and the routine allowlist (never for block/manualOnly/
 *   scanIncomplete calls).
 *
 *   Layer 1 — Guardian auxiliary LLM (`approvalGuardian.ts`): reviews the
 *     flagged call with comment-stripped XML-isolated input. `approve` allows
 *     once (source `guardian`); `deny` denies unless an attended run has a live
 *     card, in which case it falls through with one-shot-only confirmation;
 *     `escalate` (including disabled/unavailable/failed Guardian) falls through.
 *
 *   Layer 2 — blocking host approval card (`approvalUi.ts`): when the run is
 *     attended and a live approval channel exists, a real blocking card asks
 *     the human and resolves to `user-allow`, `user-deny`, `user-timeout`, or
 *     `aborted`. Manual-only / scan-incomplete / Guardian-denied calls are
 *     restricted to one-time approval. Unattended runs fail closed
 *     (`source: unattended`), and attended runs with no live UI channel also
 *     fail closed (`source: rules`). All denials carry anti-circumvention copy.
 */

import { lstatSync, realpathSync, readFileSync } from 'node:fs'
import { resolve as resolvePath, relative as relativePath, isAbsolute, sep, dirname, join as joinPath } from 'node:path'
import { matchRoutineAllowlist } from './routineAllowlist'
import { resolveLlmDataRoot } from './llmConfig'
import {
  decideByRules,
  rulesEnabled,
  type Recoverability,
  type RuleEvaluation,
} from './approvalRules'
import {
  approvalMemoryEnabled,
  callKeyFor,
  rememberApproval,
  setCallTierStore,
  shouldAutoAllow,
} from './approvalMemory'
import { analyzeShellCommand } from './approvalDetection'
import {
  addPermanentAllowPattern,
  hasAllowlistShellOperator,
  matchPermanentAllowlist,
  matchUserDenyRule,
  readActiveApprovalPolicy,
} from './approvalPolicy'
import { evaluateWithGuardian } from './approvalGuardian'
import { hasApprovalChannel, requestUserApproval } from './approvalUi'

// ── Types ─────────────────────────────────────────────────────────────────────

export type ApprovalSource =
  | 'yolo'
  | 'safe'
  | 'in-workspace'
  | 'pack-self'
  | 'routine'
  | 'rules'
  | 'memory'
  | 'aborted'
  | 'ask-unanswered'
  | 'ask-allow'
  | 'ask-pending'
  | 'guardian'
  | 'user-allow'
  | 'user-deny'
  | 'user-timeout'
  | 'allowlist'
  | 'denylist'
  | 'unattended'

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
   * terminal. Filled by `agentIpc.ts` beside `cwd`; absent for non-Electron
   * callers, which keeps the fail-closed default.
   */
  readRoots?: string[]
  /** Composer run-permission mode; 'skip' (跳过) bypasses the gate entirely. */
  approvals?: 'auto' | 'skip'
  /**
   * Slug of the pack that started this run (host service `agentRun`). A run a
   * pack started may call THAT pack's own tools without a verdict: the pack is
   * the trusted caller (it runs arbitrary code in main), and its tools are the
   * agent's own configuration surface. It also lands on every audit row this run
   * writes (`callerSlug`), so `approvals.jsonl` alone answers "which pack did
   * this" (wave3 #228 B1).
   */
  callerSlug?: string
  /**
   * True only for a run the composer started (the renderer's `agent:run`). Every
   * other entry point (automation / plugin / scheduler) leaves it unset. Drives
   * the terminal: an attended, unclassified call is blocked so the agent can ask
   * the user; an unattended one is allowed by code.
   */
  attended?: boolean
  /**
   * External channel run that can still reach a human through the IM adapter's
   * approval bridge. Deliberately separate from `attended`: it only unlocks the
   * Layer-2 approval card, never the desktop-only ask/vault prompts.
   */
  approvalInteractive?: boolean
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

/** How long a call-tier / pending-permit entry stays warm. */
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
  'todo',
  'ask_question',
  'plugin_todo_todo',
  'plugin_ask_question',
  // #8 — a chat reaction is UI-only cosmetic data: it never reads the
  // filesystem, never reaches the outside world and has no destructive sibling.
  'chat_react',
  // Measured on the real machine (issue #7 P0-5): these READS were missing here, so each
  // one bought a verdict — and ~half of the verdicts came back source=timeout at ms~8000,
  // which denied the read and sent the model into a workaround loop. They read the app's
  // own stores, i.e. strictly narrower than `read`/`file_grep`, which are tier-1 already.
  // Their write siblings (memory, skill_author) stay out of this set on purpose.
  'memory_search',
  'session_search',
  // #255 — cross-bot READS are pure host-registry reads with no filesystem path
  // (and no secret: `bot.list`/`bot.get` return allowlisted fields only), so they
  // belong on the Tier-1 list. Every WRITE (`bot_create` / `bot_delete` /
  // `bot_skills` / `bot_memory` / `bot_cron` / `bot_channels` / `bot_sessions`)
  // stays out: it reaches the human card here, and each
  // destructive action additionally passes `confirmDestructiveAction`.
  'bot_list',
  'bot_get',
  // #120 — vault metadata reads and the in-chat HITL credential prompt (human gate).
  'vault_list',
  'vault_search',
  'vault_requestCredential',
])

/**
 * Tier 2 — builtin file writers. A write whose target resolves inside the
 * session working directory is routine, reviewable work, so it does not pay a
 * model round-trip. Writes outside the workspace go to the terminal.
 */
export const WORKSPACE_WRITE_TOOLS: ReadonlySet<string> = new Set(['write', 'edit'])

/**
 * Tier 2 — a pack's own tools inside a run that pack started. pi names an
 * agent-seat tool `plugin_<slug>_<tool>`; the registry id is
 * `plugin.<slug>.<tool>`. Only the caller's OWN slug is exempt (another pack's
 * tools still go to the terminal).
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

// ── External MCP tools: one explicit approval branch ──────────────────────────

/**
 * Prefix of every external MCP tool name — `mcp__<server>__<tool>`, the name a
 * third-party server's tool gets when the host mirrors it into the shared registry
 * (built at runtime by pi-mcp's `createMcpToolName`; pi-mcp is NOT a dependency of
 * this repo yet, so the NAME is the only fact the gate has about such a call).
 *
 * Nothing else about the call can be trusted:
 *
 *  · the `inputSchema` is authored by the server, not by us;
 *  · `annotations.readOnlyHint` / `destructiveHint` are claims the server makes
 *    about itself (MCP declares them untrusted, and a hostile or buggy server
 *    always says "readOnly");
 *  · which server that is, and where its process lives, is host configuration.
 *
 * So an MCP call is never judged by shape: not a `safe` tool (a read hint is not
 * a read), not the workspace-write path, not a routine exemption, not the calling
 * pack's own tools, and not the approval memory (a standing session grant for a
 * third party is exactly what "approve every call" forbids). It may enter the
 * gate ONLY through {@link externalMcpTerminal}.
 *
 * Defined in this file because it is the approval policy owner and is loaded by
 * BOTH the main seat and the sandbox worker; `piTools.ts` imports it so the naming
 * side (`isMcpToolName`) and the approval side can never drift apart.
 */
export const MCP_TOOL_NAME_PREFIX = 'mcp__'

export function isExternalMcpTool(toolName: string): boolean {
  return typeof toolName === 'string' && toolName.startsWith(MCP_TOOL_NAME_PREFIX)
}

// ── Refusal copy: the approval-mode pins, named in the user's UI language ─────

/**
 * Every refusal ends by telling the user which control to flip. That control has
 * TWO NAMES — the label of the setting and the label of the option to pick — and
 * both are rendered by the Settings panel in the user's UI locale
 * (`chat.permissionMode` / `chat.permissionSkip` in `renderer/src/i18n/i18n.ts`).
 *
 * Before plan §6 these names were hard-coded Chinese inside an English sentence,
 * so an `en` user was told to switch 审批模式 to 跳过 — controls their UI does not
 * show under those names. The pins now come from the locale table below.
 *
 * Why the strings are copied and not imported: main cannot import the renderer
 * catalog (`i18n.ts` lives in `src/renderer` and is bundled for the browser), and
 * `toolApproval.ts` is loaded by BOTH the Electron main bundle and the sandboxed
 * `agentWorker` bundle. `approvalRefusalCopy.selfcheck.mjs` pins these four values
 * against `i18n.ts` verbatim, so a Settings-panel rename that forgets this table
 * fails the gate instead of re-creating the leak. (DEVIATION, reported: duplication
 * of four UI strings, with a drift guard.)
 *
 * Why the locale is read here and not via `agent/bashGuard`'s `readUiLocale()`: the
 * approval gate must stay loadable by the plain-node selfchecks, and `bashGuard`
 * runs `createRequire(__filename)` at module scope (ReferenceError in a plain ESM
 * load). The two mirrors below are the ones `tray.ts:persistUiLocale` writes, so
 * the precedence is identical: `<FATIAO_DATA_ROOT>/ui-locale` wins over the
 * spawn-time `FATIAO_UI_LOCALE` (a resident worker must see a mid-session switch).
 */
export type ApprovalCopyLocale = 'zh' | 'en'

/** The two Settings labels a refusal points at, exactly as the panel renders them. */
export const APPROVAL_UI_PINS: Record<ApprovalCopyLocale, { mode: string; skip: string }> = {
  // renderer/src/i18n/i18n.ts `chat.permissionMode` / `chat.permissionSkip`.
  zh: { mode: '审批模式', skip: '跳过' },
  en: { mode: 'Approval mode', skip: 'Skip' },
}

/** The mirrored UI locale, or `''` when nothing has pushed one (harness, first tick). */
export function readApprovalUiLocale(): string {
  const dr = process.env['FATIAO_DATA_ROOT']
  if (dr) {
    try {
      const fromFile = readFileSync(joinPath(dr, 'ui-locale'), 'utf8').trim()
      if (fromFile) return fromFile
    } catch {
      /* file missing / unreadable → env / unknown */
    }
  }
  return String(process.env['FATIAO_UI_LOCALE'] ?? '').trim()
}

/**
 * `zh*` (any script/region) → zh; `en*` → en; UNKNOWN / unset → `zh`, matching
 * the app-wide default (`renderer/src/i18n/i18n.ts` `DEFAULT_LOCALE = 'zh'` and
 * `bashGuard.readUiLocale()`'s default). The renderer pushes its locale on mount
 * (`TitleBar` → `tray:setLocale` → `persistUiLocale`), so an unset mirror only
 * happens in a harness — where zh keeps the pre-existing asserts honest.
 */
export function resolveApprovalCopyLocale(locale: string = readApprovalUiLocale()): ApprovalCopyLocale {
  return /^en/i.test(String(locale ?? '').trim()) ? 'en' : 'zh'
}

/**
 * The pin pair a refusal names: `approval mode (Skip)` for an `en` UI,
 * `审批模式 (跳过)` for a `zh` one. The option label travels in parentheses because
 * that is the string the user has to recognise in the dropdown.
 */
export function approvalModePin(locale: string = readApprovalUiLocale()): string {
  const l = resolveApprovalCopyLocale(locale)
  const pin = APPROVAL_UI_PINS[l]
  // The panel renders "Approval mode" as a label; mid-sentence it reads lowercase.
  return l === 'zh' ? `${pin.mode} (${pin.skip})` : `${pin.mode.toLowerCase()} (${pin.skip})`
}

/**
 * The actionable tail of a fail-closed denial. Exported so
 * `approvalRefusalCopy.selfcheck.mjs` renders both locales without a live model
 * turn; the call sites use the no-arg form, which reads the mirrored UI locale.
 */
export function approvalSwitchClause(locale: string = readApprovalUiLocale()): string {
  return `If it is genuinely needed, tell the user to switch the ${approvalModePin(locale)}.`
}

/** The tail of a circuit-breaker denial: same pins, different sentence. */
export function approvalBreakerClause(denialsInARow: number, locale: string = readApprovalUiLocale()): string {
  return (
    `Auto-approval has denied ${denialsInARow} actions in a row; restate the goal more precisely, ` +
    `or ask the user to switch the ${approvalModePin(locale)}.`
  )
}

/**
 * The two fail-closed refusal sentences (§6), built from the Layer-0 evaluation.
 * Exported for the selfcheck; `locale` defaults to the mirrored UI locale.
 *
 * The diagnostic spine stays English in BOTH locales on purpose: it is the string
 * the model receives as the blocked tool result, the audit row records verbatim,
 * and existing green asserts key off its phrases (`/outside the session workspace/i`
 * in `toolApproval.selfcheck.mjs`, the `rule=read-only-command` audit row). Only
 * the two labels a human has to find in the UI are localized. The matched rule id
 * keeps travelling in parentheses — tests and `agent-diag.jsonl` key off it.
 */
export function buildApprovalDenyReason(
  ruled: Pick<RuleEvaluation, 'shape' | 'recoverability'>,
  locale: string = readApprovalUiLocale(),
): string {
  const shape = ruled.shape
  const tail = approvalSwitchClause(locale)
  if (shape && shape.severity === 'safe' && ruled.recoverability === 'recoverable') {
    // FIX-1 — a safe shape that reaches here DID match a rule (the read-only
    // family), so the reason must not claim "matched no rule": the PATH GUARD
    // rejected it. §6(a) — the `read-only ` prefix is gone: `shape.label` already
    // reads "single read-only shell command", so the prefix doubled the wording.
    return (
      `Auto mode denied the ${shape.label} (${shape.id}): it is a read-only command whose path is ` +
      `outside the session workspace, so it is not a trusted workspace read. ${ANTI_CIRCUMVENTION} ${tail}`
    )
  }
  return (
    `Unclassified action: it matched no rule and is irreversible or outside the workspace, so auto ` +
    `mode denies it outright. ${ANTI_CIRCUMVENTION} ${tail}`
  )
}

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

/** Injectable clock so selfchecks can drive both TTLs deterministically. */
let approvalNowOverride: number | null = null
function nowMs(): number {
  return approvalNowOverride ?? Date.now()
}

/** Test seam: freeze/advance the clock used for the call-tier cache and permits. */
export function __setApprovalNowForTest(ms: number | null): void {
  approvalNowOverride = ms
}

/**
 * The legacy soft-boundary permit store is gone. The count stays exported as a
 * hard zero so stale callers/selfchecks can pin that no re-issue bypass exists.
 */
export function __pendingPermitCount(): number {
  return 0
}

// M1b — approval memory tier (a). The per-call tier is THIS cache (the same
// 5-minute TTL map), so approvalMemory delegates its call-scope lookup/remember
// here instead of keeping a second store. Wired once at module load; the map
// identity survives __resetApprovalState()'s clear().
setCallTierStore({
  lookup: (key) => {
    const hit = cache.get(key)
    return !!hit && hit.allow && hit.expiresAt > nowMs()
  },
  remember: (key) => {
    cache.set(key, {
      allow: true,
      reason: 'remembered approval (same call)',
      expiresAt: nowMs() + APPROVAL_CACHE_TTL_MS,
    })
    pruneCache(nowMs())
  },
})

// ── Run context ───────────────────────────────────────────────────────────────

/** Remember the objective/model/mode of a run so the terminal can carry them. */
export function rememberRunContext(
  sessionId: string,
  runId: string,
  ctx: ApprovalRunContext,
): void {
  runCtx.set(runId, { ...runCtx.get(runId), ...ctx })
  stateFor(runId)
  // 跳过 bypasses every verdict, so the run itself is the only audit trail:
  // one line per run (not per tool call) lets support tell an unattended or
  // user-chosen skip run apart from a decided one.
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

/**
 * wave3 #228 B1 — the two extra audit columns this gate knows about a run, and
 * NOTHING when it knows nothing. The rule is deliberately "no context ⇒ no
 * keys": a run that never registered a context (a plain harness call, a worker
 * process, a selfcheck calling `decideToolCall` directly) has a mode nobody can
 * know — writing `approvals: 'auto'` for it would be an INVENTED fact, and it
 * would also perturb `approvalAuditTrail.selfcheck.mjs`'s pinned key set (that
 * gate deliberately runs without a run context; it must keep seeing the
 * original columns + target). The mode itself comes from `approvalModeForRun` —
 * the ONE source of truth, not a second copy.
 */
export function approvalAuditContextForRun(
  runId: string | undefined,
): { callerSlug?: string; approvals?: 'auto' | 'skip' } {
  if (!runId) return {}
  const ctx = runCtx.get(runId)
  if (!ctx) return {}
  const callerSlug = String(ctx.callerSlug ?? '').trim()
  return {
    ...(callerSlug ? { callerSlug } : {}),
    approvals: approvalModeForRun(runId),
  }
}

/**
 * Attendance for a run — whether a human is present to answer a question. This is
 * deliberately INDEPENDENT of `approvals`: 跳过/yolo is still an attended run (a
 * human is right there and merely opted out of per-call approval), so gating the
 * ask-user affordance on the approval mode wrongly disabled asking exactly when
 * it matters. True only when the composer's `agent:run` handler set the marker;
 * every other entry point (automation / plugin / scheduler) leaves it unset, and
 * an unknown run fails closed as unattended.
 */
export function isRunAttended(runId: string | undefined): boolean {
  if (!runId) return false
  return runCtx.get(runId)?.attended === true
}

/** Layer-2 human prompt capability: desktop-attended OR channel-interactive, with a live UI channel. */
function canPromptForApproval(ctx: ApprovalRunContext | undefined, sessionId: string | undefined): boolean {
  return (ctx?.attended === true || ctx?.approvalInteractive === true) && hasApprovalChannel(sessionId)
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

/** Test seam: drop cache/run/context/permit state. */
export function __resetApprovalState(): void {
  cache.clear()
  runCtx.clear()
  runStates.clear()
  approvalNowOverride = null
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
  // A reason may already carry the footer (the unclassified fail-closed text
  // embeds it mid-sentence); do not repeat it.
  const withAnti = reason.includes(ANTI_CIRCUMVENTION) ? reason : `${reason} ${ANTI_CIRCUMVENTION}`
  const text = tripped
    ? `${withAnti} ${approvalBreakerClause(state?.denialsInARow ?? 0)}`
    : withAnti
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

/** True when the tool name is a shell tool (mirrors approvalRules' SHELL_TOOLS). */
function isShellTool(toolName: string): boolean {
  const n = String(toolName ?? '')
  const fixed = ['bash', 'shell', 'sh', 'cmd', 'powershell', 'pwsh', 'exec', 'terminal', 'run_command', 'run_terminal_cmd']
  if (fixed.some((x) => x.toLowerCase() === n.toLowerCase())) return true
  return /^plugin_.*_(?:bash|shell|terminal)$/i.test(n)
}

/** The command string carried by a shell tool call, or '' for non-shell/empty. */
function shellCommandFor(req: ApprovalRequest): string {
  if (!isShellTool(req.toolName)) return ''
  if (!req.args || typeof req.args !== 'object') return ''
  const o = req.args as Record<string, unknown>
  for (const key of ['command', 'cmd', 'script']) {
    const v = o[key]
    if (typeof v === 'string' && v.trim()) return v
  }
  return ''
}

/** Non-empty credentialIds carried by a bash tool call, or [] when absent. */
function bashCredentialIdsFor(req: ApprovalRequest): string[] {
  if (req.toolName !== 'bash') return []
  const raw = (req.args as { credentialIds?: unknown } | undefined)?.credentialIds
  if (!Array.isArray(raw)) return []
  return raw.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
}

/**
 * Human-readable credential labels + env var names ONLY (looked up from vault
 * metadata). Never decrypts or returns a secret value. Returns '' when metadata
 * cannot be read (the card still shows the generic credential approval line).
 */
async function describeBashCredentialMetadata(req: ApprovalRequest, credentialIds: string[]): Promise<string> {
  try {
    if (!req.sessionId) return ''
    const [{ getSessionEntry }, { resolveBotId }, { listBotCredentials }] = await Promise.all([
      import('../session/store'),
      import('../session/paths'),
      import('../bots/credentials/store'),
    ])
    const root = resolveLlmDataRoot()
    let metaBotId: string | undefined
    try {
      metaBotId = getSessionEntry(req.sessionId)?.botId
    } catch {
      metaBotId = undefined
    }
    const botId = resolveBotId(undefined, metaBotId, req.sessionId)
    const items = listBotCredentials(root, botId)
    const byId = new Map(items.map((item) => [item.id, item]))
    const parts: string[] = []
    for (const id of credentialIds) {
      const meta = byId.get(id)
      if (!meta) {
        parts.push('unknown credential')
        continue
      }
      if (meta.kind === 'api_key' && meta.envVarName) {
        parts.push(`${meta.label} ($${meta.envVarName})`)
      } else {
        parts.push(meta.label)
      }
    }
    return parts.join(', ')
  } catch {
    return ''
  }
}

/** Human-readable card description (never raw secrets; approvalUi redacts again). */
function buildCardDescription(req: ApprovalRequest, ruled: RuleEvaluation | null): string {
  const shape = ruled?.shape
  let head = shape
    ? `Matched rule ${shape.id} (${shape.label}): ${shape.rationale}`
    : 'Unclassified action: no shape rule matched this call.'
  if (ruled?.manualOnlyReason) head += ` Manual confirmation required: ${ruled.manualOnlyReason}`
  if (ruled?.scanIncomplete) head += ' Command analysis was incomplete or contained hidden characters.'
  if (!isShellTool(req.toolName)) {
    const target = deriveApprovalTarget(req.toolName, req.args)
    if (target) head += ` Target: ${target}.`
  }
  return head
}

/** User denial text carrying the user's own reason verbatim, plus the footer. */
function userDenyReasonText(reason: string | undefined): string {
  const custom = typeof reason === 'string' ? reason.trim() : ''
  return custom
    ? `User denied this action: ${custom}. ${ANTI_CIRCUMVENTION}`
    : `User denied this action. ${ANTI_CIRCUMVENTION}`
}

const EXTERNAL_MCP_DESCRIPTION = (toolName: string): string =>
  `External MCP tool "${toolName}" runs in a third-party server process and requires explicit approval for each call.`

/**
 * 审批结论落盘（lane B1，spec §4 B1.4 / §2.5）：把真正的决策逻辑改名成 inner，
 * 外面这层只多干一件事 —— 把结论追写到 <dataRoot>/logs/approvals.jsonl。
 *
 * 三个约束全部在这里兜住（§2.5）：
 *  1. **只能落白名单字段**：ts / toolName / allow / source / reason / target? /
 *     callerSlug? / approvals? / sessionId? / runId?。`req.args` 里可能有绝对路径、
 *     token、用户文件内容，一律不落盘 —— 筛字段在 `activity/approvals.ts` 的
 *     `pick()` 里再做一重。
 *  2. **写盘失败不许影响工具调用**：append 本身不抛，这里再套一层 fire-and-forget
 *     的 async IIFE（照本文件 `diag()` 的写法），连动态 import 失败也吞掉。
 *  3. **体积有上限**：单行 ≤4KiB、文件 >4MiB 先截到最后 1000 行（同在 approvals.ts）。
 *
 * wave3 #228 B1：从 run 上下文补上「谁发起的」（callerSlug）与「那次 run 的审批模式」
 * （approvals）。两者只在上下文真的存在时写（approvalAuditContextForRun）——
 * 盲猜一个 mode 等于造假数据。
 *
 * 调用方（piSession / childSession / agentWorker / 各自检）名字不用改。
 */
export async function decideToolCall(req: ApprovalRequest): Promise<ApprovalDecision> {
  const decision = await decideToolCallInner(req)
  auditApprovalDecision(req, decision)
  return decision
}

/**
 * 旁路落盘：不 await、不抛、不改返回值。没注册 dataRoot 的进程（worker 子进程 /
 * 未初始化的自检）也走这条路：import 失败或 resolveLlmDataRoot 抛都被吞掉。
 */
function auditApprovalDecision(req: ApprovalRequest, decision: ApprovalDecision): void {
  // wave3 #228 B1：run 上下文存在才有 callerSlug / approvals（上下文没有 ⇒ 这两个键
  // 都不落，mode 不可知）。**在 await 之前同步取**：写盘是 fire-and-forget，等两个
  // 动态 import 回来时 run 可能已经 forgetRun / __reset 了，那时再读 map 会把这一行
  // 的归属丢掉 —— 而「谁干的」必须在决策那一刻就已确定。
  const runAudit = approvalAuditContextForRun(req.runId)
  void (async () => {
    try {
      const { appendApprovalAudit } = await import('../activity/approvals')
      const { resolveLlmDataRoot } = await import('./llmConfig')
      const target = deriveApprovalTarget(req.toolName, req.args)
      appendApprovalAudit(resolveLlmDataRoot(), {
        ts: Date.now(),
        toolName: req.toolName,
        allow: decision.allow,
        source: String(decision.source ?? 'unknown'),
        reason: decision.reason ?? '',
        // lane D：派生的人话目标（basename / 命令首 token / host / 工具名），
        // 不是原始 args；拿不到就不写这个键。
        ...(target ? { target } : {}),
        ...runAudit,
        ...(req.sessionId ? { sessionId: req.sessionId } : {}),
        ...(req.runId ? { runId: req.runId } : {}),
      })
    } catch {
      /* 审计是旁路：写不进去也不能影响这一次工具调用 */
    }
  })()
}

/** `deriveApprovalTarget` 的长度上限（relay 给 approvals.ts#sanitizeAuditTarget 再截一次）。 */
export const APPROVAL_TARGET_MAX_CHARS = 80

/** 命中即整段脱敏（token / key / secret / password / bearer）。 */
const TARGET_SECRET_RE = /(token|key|secret|password|bearer)/i
/** 写/读/编辑类工具的参数键（pi 用 `path`，其它调用方可能带别的写法）。 */
const PATH_ARG_KEYS = ['path', 'file_path', 'filePath', 'filepath', 'filename', 'name']
/** shell 类工具的参数键。 */
const COMMAND_ARG_KEYS = ['command', 'cmd', 'script']
/** 联网类工具的参数键。 */
const URL_ARG_KEYS = ['url', 'uri', 'href']

function argText(args: unknown, keys: readonly string[]): string {
  if (!args || typeof args !== 'object') return ''
  const o = args as Record<string, unknown>
  for (const key of keys) {
    const v = o[key]
    if (typeof v === 'string' && v.trim()) return v
  }
  return ''
}

/** 压平空白 + 只看 basename（绝不留绝对路径）+ 命中密钥词整段 `***` + 截 80。 */
function cleanTarget(raw: string): string {
  const flat = String(raw ?? '').replace(/\s+/g, ' ').trim()
  if (!flat) return ''
  // 全是分隔符（`/`、`\\`）⇒ 没有 basename，当作「拿不到目标」。
  const parts = flat.split(/[\\/]/).filter((p) => p !== '')
  const leaf = parts.length > 0 ? parts[parts.length - 1] : ''
  if (!leaf) return ''
  if (TARGET_SECRET_RE.test(leaf)) return '***'
  return leaf.length > APPROVAL_TARGET_MAX_CHARS ? leaf.slice(0, APPROVAL_TARGET_MAX_CHARS) : leaf
}

/**
 * lane D（spec §4 Lane D-1）：从**调用参数**派生一个可读、已脱敏、≤80 字符的
 * 人话目标，供审批记录第二行显示。绝不回原始 args：
 *   · read / write / edit 类 ⇒ 路径的 basename（`report.docx`）；
 *   · bash / shell 类      ⇒ 命令的首个 token（`npm`）；
 *   · web.* / 联网类        ⇒ host（`example.com`）；
 *   · 其余                  ⇒ 工具名。
 * 任何一步失败（脏 args / URL 解析抛 / 非字符串）都退到工具名；**永不抛**。
 */
export function deriveApprovalTarget(toolName: string, args: unknown): string {
  const tool = String(toolName ?? '').trim()
  try {
    if (!args || typeof args !== 'object') return cleanTarget(tool)
    const base = tool.toLowerCase()
    if (base.startsWith('web.') || /(?:^|_)(?:fetch|http|browse|crawl|search_web)/.test(base)) {
      const rawUrl = argText(args, URL_ARG_KEYS) || argText(args, COMMAND_ARG_KEYS)
      let host = ''
      if (rawUrl) {
        try {
          host = new URL(rawUrl).hostname
        } catch {
          // 不是完整 URL：裸 host（`example.com/x`）取第一个段，否则交给 cleanTarget。
          const guess = /^([a-z0-9][a-z0-9.-]*\.[a-z]{2,})(?:[/?#:]|$)/i.exec(rawUrl.trim())
          host = guess ? guess[1] : ''
        }
      }
      // 只要 host；URL 解析不出来（`not a url at all`）就退到工具名 ——
      // 宁可在记录里显示「联网访问 web.fetch」，也不把一坨脏字符串当目标印出去。
      return cleanTarget(host) || cleanTarget(tool)
    }
    if (/(?:^|_)(?:bash|shell|sh|cmd|powershell|pwsh|exec|terminal|run_command|run_terminal_cmd)$/.test(base) || base === 'bash') {
      const cmd = argText(args, COMMAND_ARG_KEYS)
      if (cmd) {
        const first = cmd.trim().split(/\s+/)[0] ?? ''
        return cleanTarget(first) || cleanTarget(tool)
      }
      return cleanTarget(tool)
    }
    const pathArg = argText(args, PATH_ARG_KEYS)
    if (pathArg) return cleanTarget(pathArg) || cleanTarget(tool)
    return cleanTarget(tool)
  } catch {
    try {
      return cleanTarget(tool)
    } catch {
      return ''
    }
  }
}

/** 原来的 decideToolCall（Layer 0 规则 / memory / routine allowlist / 终端层）。
 *  对外一律走上面那个带审计的包装，这里不再导出。 */
async function decideToolCallInner(req: ApprovalRequest): Promise<ApprovalDecision> {
  const state = stateFor(req.runId)
  const ctx = req.runId ? runCtx.get(req.runId) : undefined

  // 1. 跳过 / yolo: unchanged — the gate is off entirely (no verdict).
  if (ctx?.approvals === 'skip') {
    record(state, false)
    return { allow: true, reason: 'run permission 跳过 (skip)', source: 'yolo' }
  }

  // 2. Abort check before any approval work.
  if (req.signal?.aborted) {
    return { allow: false, reason: 'run aborted before approval', source: 'aborted' }
  }

  // 3. Pre-Gate Floors: hardline floor + user custom denylist. Neither can be
  //    waived by allowlist, memory, routine rules, Guardian, or a human card.
  const policy = readActiveApprovalPolicy()
  const cmd = shellCommandFor(req)
  const analysis = cmd ? analyzeShellCommand(cmd) : null

  if (analysis?.hardlineMatch) {
    return deny(
      req,
      state,
      `Hardline safety floor matched (${analysis.hardlineMatch}) and is denied outright in auto mode`,
      'rules',
      { decision: 'deny', rule: 'hardline', hardline: analysis.hardlineMatch },
    )
  }

  if (policy.denyPatterns.length > 0) {
    const variants = isShellTool(req.toolName)
      ? analysis?.variants ?? (cmd ? [cmd] : [])
      : [req.toolName, `${req.toolName} ${deriveApprovalTarget(req.toolName, req.args)}`.trim()]
    const denyMatch = matchUserDenyRule(variants, policy.denyPatterns)
    if (denyMatch) {
      return deny(
        req,
        state,
        `Blocked by user deny rule "${denyMatch}". ${ANTI_CIRCUMVENTION}`,
        'denylist',
        { decision: 'deny', rule: 'user-denylist', pattern: denyMatch },
      )
    }
  }

  // 4. External MCP tools (`mcp__<server>__<tool>`): never allowed via
  //    allowlist, memory, routine rules, or Guardian. A danger DENY still fires.
  if (isExternalMcpTool(req.toolName)) {
    if (rulesEnabled()) {
      const danger = decideByRules(
        { toolName: req.toolName, args: req.args },
        { cwd: ctx?.cwd, readRoots: ctx?.readRoots },
      )
      if (danger.decision === 'deny') {
        return deny(
          req,
          state,
          `Layer-0 danger rule ${
            danger.shape ? `${danger.shape.id} (${danger.shape.label})` : 'matched'
          } is denied outright in auto mode, external MCP tool or not`,
          'rules',
          {
            decision: 'deny',
            rule: danger.shape?.id,
            severity: danger.shape?.severity,
            recoverability: danger.recoverability,
            inWorkspace: danger.inWorkspace,
            memoryTier: 'none',
            externalMcp: true,
          },
        )
      }
    }

    if (canPromptForApproval(ctx, req.sessionId)) {
      const prompt = await requestUserApproval({
        sessionId: req.sessionId!,
        runId: req.runId,
        toolName: req.toolName,
        title: req.toolName,
        target: deriveApprovalTarget(req.toolName, req.args),
        description: EXTERNAL_MCP_DESCRIPTION(req.toolName),
        ruleId: 'external-mcp',
        guardianVerdict: 'skipped',
        allowSession: false,
        allowPermanent: false,
        oneShotReason: 'External MCP tools require one-time confirmation for every call.',
        timeoutMs: policy.timeoutSec * 1000,
        signal: req.signal,
      })
      if (prompt.approved === true) {
        record(state, false)
        diag({
          phase: 'approval.user',
          sessionId: req.sessionId,
          runId: req.runId,
          toolName: req.toolName,
          allow: true,
          action: 'allow',
          source: 'user-allow',
          choice: prompt.choice,
          rule: 'external-mcp',
        })
        return {
          allow: true,
          source: 'user-allow',
          reason: `External MCP tool ${req.toolName} approved once by user.`,
        }
      }
      if (prompt.outcome === 'denied') {
        return deny(req, state, userDenyReasonText(prompt.reason), 'user-deny', {
          decision: 'deny',
          rule: 'external-mcp',
          userReason: prompt.reason,
        })
      }
      if (prompt.outcome === 'timeout') {
        return deny(
          req,
          state,
          `Approval timed out after ${policy.timeoutSec}s without user confirmation. ${ANTI_CIRCUMVENTION}`,
          'user-timeout',
          { decision: 'deny', rule: 'external-mcp' },
        )
      }
      return { allow: false, source: 'aborted', reason: 'External MCP approval cancelled.' }
    }

    const isUnattended = ctx?.attended !== true && ctx?.approvalInteractive !== true
    const source: ApprovalSource = isUnattended ? 'unattended' : 'rules'
    return deny(
      req,
      state,
      `External MCP tool: the tool ${req.toolName} comes from an external MCP server (a separate process, not part of this app). Auto mode never runs one without the user's approval, and this run has nobody attending who could give it, so it fails closed. ${ANTI_CIRCUMVENTION}`,
      source,
      {
        decision: 'deny',
        rule: 'external-mcp',
        memoryTier: 'none',
        ...(isUnattended ? { unattended: true } : {}),
      },
    )
  }

  // 4b. Bash with vault credentials (Channel B): mandatory human approval.
  //     Bypasses Layer-0 auto-allow, permanent allowlist, approval memory and
  //     Guardian auto-approve; always a real one-shot blocking card. Unattended
  //     runs fail closed. Card shows ONLY credential labels + env var names.
  const bashCredentialIds = bashCredentialIdsFor(req)
  if (bashCredentialIds.length > 0) {
    if (rulesEnabled()) {
      const danger = decideByRules(
        { toolName: req.toolName, args: req.args },
        { cwd: ctx?.cwd, readRoots: ctx?.readRoots },
      )
      if (danger.decision === 'deny') {
        return deny(
          req,
          state,
          `Layer-0 danger rule ${
            danger.shape ? `${danger.shape.id} (${danger.shape.label})` : 'matched'
          } is denied outright in auto mode`,
          'rules',
          {
            decision: 'deny',
            rule: danger.shape?.id,
            severity: danger.shape?.severity,
            recoverability: danger.recoverability,
            inWorkspace: danger.inWorkspace,
            memoryTier: 'none',
          },
        )
      }
    }
    const credentialSummary = await describeBashCredentialMetadata(req, bashCredentialIds)
    const oneShotReason =
      'Bash commands that inject vault credentials into their environment require explicit one-time human approval.'
    const credentialLine = credentialSummary
      ? ` Credentials: ${credentialSummary}.`
      : ' Credentials: vault credential injection requested.'
    if (canPromptForApproval(ctx, req.sessionId)) {
      const prompt = await requestUserApproval({
        sessionId: req.sessionId!,
        runId: req.runId,
        toolName: req.toolName,
        title: 'Run command with vault credentials',
        command: cmd || undefined,
        target: credentialSummary
          ? `${deriveApprovalTarget(req.toolName, req.args)} · ${credentialSummary}`
          : deriveApprovalTarget(req.toolName, req.args),
        description: `${buildCardDescription(req, null)}${credentialLine} ${oneShotReason}`,
        ruleId: 'bash-credentials',
        guardianVerdict: 'skipped',
        allowSession: false,
        allowPermanent: false,
        oneShotReason,
        timeoutMs: policy.timeoutSec * 1000,
        signal: req.signal,
      })
      if (prompt.approved === true) {
        record(state, false)
        diag({
          phase: 'approval.user',
          sessionId: req.sessionId,
          runId: req.runId,
          toolName: req.toolName,
          allow: true,
          action: 'allow',
          source: 'user-allow',
          choice: prompt.choice,
          rule: 'bash-credentials',
        })
        return {
          allow: true,
          source: 'user-allow',
          reason: `Approved by user (${prompt.choice ?? 'once'}) for vault credential injection.`,
        }
      }
      if (prompt.outcome === 'denied') {
        return deny(req, state, userDenyReasonText(prompt.reason), 'user-deny', {
          decision: 'deny',
          rule: 'bash-credentials',
          ...(prompt.reason ? { userReason: prompt.reason } : {}),
        })
      }
      if (prompt.outcome === 'timeout') {
        return deny(
          req,
          state,
          `Approval timed out after ${policy.timeoutSec}s without user confirmation. ${ANTI_CIRCUMVENTION}`,
          'user-timeout',
          { decision: 'deny', rule: 'bash-credentials' },
        )
      }
      return { allow: false, source: 'aborted', reason: 'Vault credential approval cancelled.' }
    }
    const isUnattended = ctx?.attended !== true && ctx?.approvalInteractive !== true
    const source: ApprovalSource = isUnattended ? 'unattended' : 'rules'
    return deny(
      req,
      state,
      `Bash vault credential injection requires explicit human approval for every call, and this run has nobody attending who could give it, so it fails closed.${credentialLine} ${ANTI_CIRCUMVENTION}`,
      source,
      {
        decision: 'deny',
        rule: 'bash-credentials',
        memoryTier: 'none',
        ...(isUnattended ? { unattended: true } : {}),
      },
    )
  }

  // 5. Layer 0 deterministic rules.
  let ruled: RuleEvaluation | null = null
  if (rulesEnabled()) {
    ruled = decideByRules(
      { toolName: req.toolName, args: req.args },
      { cwd: ctx?.cwd, readRoots: ctx?.readRoots },
    )
    if (ruled.decision === 'allow' && !ruled.scanIncomplete && !ruled.manualOnlyReason) {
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
  }

  const manualOnly = Boolean(ruled?.manualOnlyReason || analysis?.manualOnlyReason)
  const scanIncomplete = Boolean(
    ruled?.scanIncomplete || analysis?.scanIncomplete || analysis?.hasHiddenUnicode,
  )

  // 6. User permanent allowlist — checked AFTER hardline/denylist/DANGER rules.
  if (
    cmd &&
    !ruled?.scanIncomplete &&
    !ruled?.manualOnlyReason &&
    policy.allowPatterns.length > 0
  ) {
    const allowMatch = matchPermanentAllowlist(cmd, policy.allowPatterns, Boolean(ruled?.scanIncomplete))
    if (allowMatch) {
      record(state, false)
      diag({
        phase: 'approval.allowlist',
        sessionId: req.sessionId,
        runId: req.runId,
        toolName: req.toolName,
        allow: true,
        action: 'allow',
        source: 'allowlist',
        rule: allowMatch,
        ms: 0,
      })
      return {
        allow: true,
        source: 'allowlist',
        reason: `Allowed by permanent allowlist rule "${allowMatch}".`,
      }
    }
  }

  // 7. Approval memory & routine allowlist (never for block/manualOnly/scanIncomplete).
  if (!scanIncomplete && !manualOnly) {
    if (ruled && ruled.shape?.severity !== 'block') {
      const memory = lookupMemory(req, ctx, ruled.shape, ruled.recoverability, ruled.inWorkspace)
      if (memory) {
        return memoryAllow(req, state, ruled.shape, ruled.recoverability, ruled.inWorkspace, memory)
      }
    }
    if (!ruled || ruled.shape?.severity !== 'block') {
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
    }
  }

  // 8. Layer-0 disabled rollback: fail closed when nothing decided the call.
  if (!rulesEnabled()) {
    return deny(
      req,
      state,
      'Layer 0 rules are disabled (FATIAO_APPROVAL_RULES=0) and no rule decided this call, so auto mode fails closed',
      'rules',
      { decision: 'deny', askOutcome: 'unavailable' },
    )
  }

  const ruledEval = ruled as RuleEvaluation

  // 9. Smart Gate terminal — Layer 1 Guardian, Layer 2 blocking card / fail closed.
  let guardianVerdict: 'escalate' | 'deny' | 'skipped' = 'skipped'
  let guardianReason: string | undefined

  if (!manualOnly && !scanIncomplete) {
    const g = await evaluateWithGuardian({
      toolName: req.toolName,
      args: req.args,
      description: buildCardDescription(req, ruledEval),
      ruleId: ruledEval.shape?.id,
      goal: ctx?.goal,
      cwd: ctx?.cwd,
      modelOverride: ctx?.model,
      smartPolicy: policy.smartPolicy,
      signal: req.signal,
    })
    diag({
      phase: 'approval.guardian',
      sessionId: req.sessionId,
      runId: req.runId,
      toolName: req.toolName,
      verdict: g.verdict,
      ms: g.ms,
      modelId: g.modelId,
      reason: g.reason,
      rule: ruledEval.shape?.id,
    })
    if (g.verdict === 'approve') {
      record(state, false)
      return {
        allow: true,
        source: 'guardian',
        reason: `Smart review approved this call once (${g.reason}).`,
      }
    }
    if (g.verdict === 'deny') {
      guardianVerdict = 'deny'
      guardianReason = g.reason
      if (!canPromptForApproval(ctx, req.sessionId)) {
        return deny(
          req,
          state,
          `Smart review denied this action (${g.reason}). ${ANTI_CIRCUMVENTION}`,
          'guardian',
          { decision: 'deny', rule: ruledEval.shape?.id, guardianVerdict: 'deny' },
        )
      }
      // Attended with a live card: fall through so the user may still explicitly
      // approve ONCE or deny.
    } else if (g.verdict === 'escalate') {
      guardianVerdict = 'escalate'
      guardianReason = g.reason
    }
  }

  // Layer 2: blocking human approval card when attended/channel-interactive + channel is live.
  if (canPromptForApproval(ctx, req.sessionId)) {
    const oneShot = manualOnly || scanIncomplete || guardianVerdict === 'deny'
    const oneShotReason = manualOnly
      ? ruledEval.manualOnlyReason ?? analysis?.manualOnlyReason ?? 'Manual confirmation required.'
      : scanIncomplete
        ? 'Command analysis was incomplete or contained hidden characters; only one-time approval is permitted.'
        : guardianVerdict === 'deny'
          ? 'Smart review flagged this action as risky; only one-time approval is permitted.'
          : undefined
    const allowSession = !oneShot && ruledEval.recoverability === 'recoverable'
    const canAddShellAllow = Boolean(cmd && !hasAllowlistShellOperator(cmd))
    const canPersistProject = Boolean(
      ruledEval.recoverability === 'recoverable' && ruledEval.shape?.id && ctx?.cwd,
    )
    const allowPermanent = !oneShot && (canAddShellAllow || canPersistProject)

    const prompt = await requestUserApproval({
      sessionId: req.sessionId!,
      runId: req.runId,
      toolName: req.toolName,
      title: ruledEval.shape?.label ?? req.toolName,
      command: cmd || undefined,
      target: deriveApprovalTarget(req.toolName, req.args),
      description: buildCardDescription(req, ruledEval),
      ruleId: ruledEval.shape?.id,
      guardianVerdict,
      guardianReason,
      allowSession,
      allowPermanent,
      oneShotReason,
      timeoutMs: policy.timeoutSec * 1000,
      signal: req.signal,
    })

    if (prompt.approved === true) {
      record(state, false)
      if (prompt.choice === 'session' && allowSession) {
        rememberApproval(
          {
            toolName: req.toolName,
            ...(req.args !== undefined ? { args: req.args } : {}),
            ...(ruledEval.shape
              ? { shapeId: ruledEval.shape.id, label: ruledEval.shape.label }
              : {}),
            recoverability: ruledEval.recoverability,
            inWorkspace: ruledEval.inWorkspace,
            ...(req.sessionId ? { sessionId: req.sessionId } : {}),
          },
          'session',
        )
      }
      if (prompt.choice === 'always' && allowPermanent) {
        if (canAddShellAllow && cmd) addPermanentAllowPattern(cmd)
        if (canPersistProject && ctx?.cwd && ruledEval.shape) {
          rememberApproval(
            {
              toolName: req.toolName,
              ...(req.args !== undefined ? { args: req.args } : {}),
              shapeId: ruledEval.shape.id,
              label: ruledEval.shape.label,
              recoverability: ruledEval.recoverability,
              inWorkspace: ruledEval.inWorkspace,
              projectPath: ctx.cwd,
            },
            'project',
          )
        }
      }
      diag({
        phase: 'approval.user',
        sessionId: req.sessionId,
        runId: req.runId,
        toolName: req.toolName,
        allow: true,
        action: 'allow',
        source: 'user-allow',
        choice: prompt.choice,
        rule: ruledEval.shape?.id,
      })
      return {
        allow: true,
        source: 'user-allow',
        reason: `Approved by user (${prompt.choice ?? 'once'}).`,
      }
    }

    if (prompt.outcome === 'denied') {
      return deny(req, state, userDenyReasonText(prompt.reason), 'user-deny', {
        decision: 'deny',
        rule: ruledEval.shape?.id,
        ...(prompt.reason ? { userReason: prompt.reason } : {}),
      })
    }
    if (prompt.outcome === 'timeout') {
      return deny(
        req,
        state,
        `Approval timed out after ${policy.timeoutSec}s without user confirmation. ${ANTI_CIRCUMVENTION}`,
        'user-timeout',
        { decision: 'deny', rule: ruledEval.shape?.id },
      )
    }
    if (prompt.outcome === 'cancelled') {
      return { allow: false, source: 'aborted', reason: 'Approval cancelled because the run ended.' }
    }
  }

  // Layer 2 fallback: no human, or no UI channel -> FAIL CLOSED.
  const isUnattended = ctx?.attended !== true && ctx?.approvalInteractive !== true
  if (isUnattended) {
    return deny(
      req,
      state,
      `${buildApprovalDenyReason(ruledEval)} This run has no user attending, so auto mode fails closed.`,
      'unattended',
      {
        decision: 'deny',
        rule: ruledEval.shape?.id,
        recoverability: ruledEval.recoverability,
        inWorkspace: ruledEval.inWorkspace,
        unattended: true,
      },
    )
  }
  return deny(req, state, buildApprovalDenyReason(ruledEval), 'rules', {
    decision: 'deny',
    rule: ruledEval.shape?.id,
    recoverability: ruledEval.recoverability,
    inWorkspace: ruledEval.inWorkspace,
  })
}

// ── pi extension factory ──────────────────────────────────────────────────────

export type ApprovalAsker = (req: {
  toolName: string
  args: unknown
}) => Promise<ApprovalDecision>

/**
 * Kill switch for deterministic harnesses: FATIAO_TOOL_APPROVAL=0 disables the
 * gate entirely (no verdict). Real runs leave it unset.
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
      // `ask-pending` is NOT a denial — it is "ask the user, then re-issue". The
      // prefix drives what the model does next, so it must not read as a refusal.
      const prefix =
        decision.source === 'ask-pending' ? 'auto-approval: user confirmation needed' : 'auto-approval denied'
      return {
        block: true,
        reason: `${prefix}: ${decision.reason}`,
        ...(decision.terminate === true ? { terminate: true } : {}),
      }
    })
  }
}
