/**
 * Pre-send context slimming, wired as a host-owned pi `context` extension.
 *
 * WHY THIS EXISTS (product decision, approved)
 *
 * A user who switches from a big-window model to a small-window one (or types a
 * window bigger than the model really has) used to get pi's compaction, a still-
 * overflowing request, and a sentence about "switching to a larger-context
 * model". That sentence is unintelligible to this audience. The product answer:
 * **before the request leaves, silently slim it to a budget — never make the
 * user reason about a context window**. The pure budget lives in
 * `contextBudget.ts`; THIS module is the only place that talks to pi.
 *
 * WHAT IT MAY TOUCH
 *
 * Exactly one thing: the message array of the request being sent. pi 0.80.10
 * applies the `context` hook through `ExtensionRunner.emitContext()` →
 * `structuredClone` → `sdk.js transformContext` → `agent-loop.js`
 * `streamAssistantResponse`'s LOCAL `messages` variable. Nothing is persisted:
 * the UI transcript, the on-disk session and pi's own `agent.state.messages`
 * are untouched, which is why losing OLD tool-result detail here is an accepted
 * trade-off and the transcript is not.
 *
 * CONTRACT (each rule has an assertion in `contextSlim.selfcheck.mjs`)
 *
 *  1. It fits → return `undefined` (do NOT replace the request). The input array
 *     is never mutated: `slimMessagesForWindow` is pure and we only ever return
 *     the array it produced when it actually changed something.
 *  2. It does not fit → return `{ messages }`, the slimmed array only.
 *     `strategy:'keep-recent'` with an unchanged array (the module's honest
 *     "nothing was changeable" answer) is treated as "fits": returning the same
 *     array would replace the request with itself for no reason.
 *  3. Failure-safe: any exception (a getter, pi's context object, the module)
 *     is caught and reported to `onError`, and the hook returns `undefined` —
 *     never slim rather than break a run. pi also try/catches handler errors
 *     (`emitContext`) but this layer must not depend on that.
 *  4. The budget's invisible input is real: `systemPromptChars` is the char
 *     length of the SAME `composeSystemPrompt()` string that feeds
 *     `systemPromptOverride`, plus the char length of the ACTIVE tool
 *     declarations, plus (never less than) pi's effective system prompt for
 *     this request. Passing 0 makes the budget optimistic — see
 *     `systemPromptChars()` in the seat wiring and the selfcheck's 0-vs-real case.
 *  5. Everything else is resolved at HOOK time, not captured: a resident session
 *     reuses the first run's extension factories, so a captured window/model
 *     would go stale the moment the user switches models. The live model comes
 *     from pi's own extension context (`ctx.model`).
 *  6. Diagnostics go to the agent diag log (`context.slim`), never to user copy.
 *
 * ── RELATION TO pi'S OWN SETTINGS ───────────────────────────────────────────
 *
 * `opts.reserveTokens` / `opts.keepRecentTokens` come from pi's global
 * compaction settings (`SettingsManager.getCompactionSettings()`; 0.80.10
 * defaults 16384 / 20000, and 0.80.10 has NO per-model overrides — the
 * `perModelOverrides` pipe is reserved). `keepRecentTokens` is clamped to
 * `KEEP_RECENT_WINDOW_FRACTION` of the window: pi's own cut point finds nothing
 * to drop when the retained suffix is as big as the window (that is the stuck
 * state the old hint talked about), so passing it through unclamped would make
 * this hook a no-op exactly when a small window needs it most. On a large
 * window pi's value passes through untouched (parity).
 *
 * "Aggressive" mode is the second attempt's budget: smaller reserve, no
 * `keepRecentTokens` floor (level 2 may drop right down to the last user turn)
 * and a much smaller tool-result keep. It is requested per session by the seats
 * when pi reports a context overflow, and cleared when a run starts.
 */

import {
  slimMessagesForWindow,
  type ModelCompactionBudget,
  type SlimOptions,
  type SlimResult,
} from './contextBudget'
import { COMPACTION_RESERVE_TOKENS } from './contextUsage'

/** Diag phase for a real slimming event (agent-diag.jsonl, never user copy). */
export const CONTEXT_SLIM_PHASE = 'context.slim'
/** Diag phase for the one deep-slim retry after an overflow (seats). */
export const CONTEXT_OVERFLOW_RETRY_PHASE = 'context.overflow_retry'
/** Diag phase when the hook refused to slim because something threw. */
export const CONTEXT_SLIM_ERROR_PHASE = 'context.slim_error'

/** Aggressive reserve (tokens kept clear of the window) for the retry pass. */
export const AGGRESSIVE_RESERVE_TOKENS = 512
/** Aggressive chars kept on each side of a truncated tool result. */
export const AGGRESSIVE_TOOL_RESULT_KEEP_CHARS = 400
/** Cap on the retained verbatim suffix, as a fraction of the window. */
export const KEEP_RECENT_WINDOW_FRACTION = 0.25

/** The model surface this hook needs — pi's `Model` satisfies it. */
export interface ContextSlimModel {
  id?: string | undefined
  contextWindow?: number | undefined
}

/** Structural `AgentSession` surface used for the tool-declaration size. */
export interface ContextSlimToolSource {
  getActiveToolNames(): string[]
  getAllTools(): Array<{
    name?: string
    description?: unknown
    parameters?: unknown
    promptGuidelines?: unknown
  }>
}

/** One slim decision, as written to the diag log (no user-visible copy). */
export interface ContextSlimDiag {
  phase: string
  /** `aggressive` = the retry pass after a context overflow. */
  level: 'normal' | 'aggressive'
  strategy: SlimResult['strategy']
  modelId?: string | undefined
  window: number
  /** window − reserve − ceil(systemPromptChars / 4); may be ≤ 0 (no target). */
  budget: number
  reserveTokens: number
  /** Effective (post-clamp) retained-verbatim floor. */
  keepRecentTokens: number
  /** The raw pi setting, before the window clamp. */
  keepRecentTokensRaw: number
  /** Total chars sent OUTSIDE the message array (system prompt + tools). */
  systemPromptChars: number
  /** The `composeSystemPrompt()` half, before the tool declarations. */
  systemPromptComposeChars: number
  /** The active tool-declaration half. */
  toolDeclChars: number
  tokensBefore: number
  tokensAfter: number
  truncatedToolResults: number
  droppedMessages: number
  messageCount: number
  messagesAfter: number
}

export interface ContextSlimDeps {
  /** Fallback when pi's extension context carries no model (older pi / tests). */
  model?: (ctx: unknown) => ContextSlimModel | undefined
  /** Session whose active tools are declared to the provider (optional). */
  session?: () => ContextSlimToolSource | undefined
  /** The SAME composition that feeds `systemPromptOverride`. */
  systemPrompt: () => string
  /** Memo key for `systemPrompt`; recomputed whenever it changes. Optional —
   *  without it `systemPrompt` is re-read on every hook call. */
  promptKey?: () => string
  /** Session identity, used for the aggressive-retry flag + diagnostics. */
  sessionId?: () => string | undefined
  /** pi's global compaction settings (reserveTokens / keepRecentTokens). */
  compaction?: () => { reserveTokens?: number; keepRecentTokens?: number } | undefined
  /**
   * Write the window-clamped compaction budget back into pi's LIVE settings
   * (issue #193 step 1). Without this pi keeps its own `keepRecentTokens`
   * (20000), its cut point refuses to drop anything inside it, and every turn
   * on a window below ~41.4k pays a full summarisation request — see
   * `piCompactionKeepRecent`. Called ONLY when the value differs from what
   * `compaction()` already reports, because the hook runs before every request.
   */
  applyCompactionBudget?: (budget: { keepRecentTokens: number; reserveTokens: number }) => void
  /** Reserved pipe for pi ≥ 0.86 per-model overrides (0.80.10 has none). */
  perModelOverrides?: () => Record<string, ModelCompactionBudget> | undefined
  /** Chars kept on each side of a truncated tool result (normal pass). */
  toolResultKeepChars?: number
  /** Called once per real slimming event (diag log — never user copy). */
  onSlim?: (diag: ContextSlimDiag) => void
  /** Called when the hook refused to slim because something threw. */
  onError?: (err: unknown) => void
}

// ── aggressive (one-shot retry) state ───────────────────────────────────────
// Per SESSION, not per run: a resident session outlives a run, and the retry
// happens right after the failed one. The seats clear it when a run starts so
// a fresh user turn is never budgeted by an old failure.
const aggressiveSessions = new Set<string>()

/** Ask for the aggressive budget on this session's next request. */
export function requestAggressiveSlim(sessionId: string | undefined): void {
  if (sessionId) aggressiveSessions.add(sessionId)
}

/** Drop the aggressive budget for this session (run start / run end). */
export function clearAggressiveSlim(sessionId: string | undefined): void {
  if (sessionId) aggressiveSessions.delete(sessionId)
}

export function isAggressiveSlim(sessionId: string | undefined): boolean {
  return !!sessionId && aggressiveSessions.has(sessionId)
}

// ── system-prompt memo ──────────────────────────────────────────────────────
// `composeSystemPrompt()` reads plugin manifests/templates from disk; the hook
// runs before EVERY provider request of a run, so it must not re-compose. The
// memo is per deps object (one per session wiring) and invalidated by the
// seat's prompt fingerprint (skills + kbs); a keyless dep always recomputes.
const systemPromptCharsMemo = new WeakMap<object, { key: string; chars: number }>()

function safe<T>(fn: () => T, fallback: T): T {
  try {
    return fn()
  } catch {
    return fallback
  }
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function finitePositive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/**
 * The LIVE model pi is about to send to, read off the extension context.
 * Exported so both seats can use it as the first choice of their `model` getter
 * (a resident session reuses the first run's factories, so a captured window
 * would go stale the moment the user switches models).
 */
export function liveModelFromContext(ctx: unknown): ContextSlimModel | undefined {
  const model = (ctx as { model?: unknown } | null | undefined)?.model
  if (!model || typeof model !== 'object') return undefined
  const m = model as { id?: unknown; contextWindow?: unknown }
  const id = typeof m.id === 'string' ? m.id : undefined
  const contextWindow = finitePositive(m.contextWindow)
  if (id === undefined && contextWindow === undefined) return undefined
  return { id, contextWindow }
}

/** pi's effective system prompt for this request (`ctx.getSystemPrompt()`). */
function effectiveSystemPrompt(ctx: unknown): string | undefined {
  return safe(() => {
    const fn = (ctx as { getSystemPrompt?: unknown } | null | undefined)?.getSystemPrompt
    if (typeof fn !== 'function') return undefined
    const value = (fn as () => unknown).call(ctx)
    return typeof value === 'string' ? value : undefined
  }, undefined)
}

/**
 * Char size of the tool declarations the provider receives. Only the fields a
 * provider actually gets (name/description/parameters/guidelines) are counted —
 * pi's `sourceInfo` is local bookkeeping and is deliberately excluded.
 */
export function toolDeclarationChars(session: ContextSlimToolSource | undefined): number {
  if (!session) return 0
  return safe(() => {
    const names = new Set(session.getActiveToolNames())
    const declarations = session
      .getAllTools()
      .filter((tool) => !!tool && typeof tool.name === 'string' && names.has(tool.name))
      .map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        ...(tool.promptGuidelines === undefined ? {} : { promptGuidelines: tool.promptGuidelines }),
      }))
    return JSON.stringify(declarations).length
  }, 0)
}

interface SystemPromptSizes {
  total: number
  compose: number
  tools: number
}

/**
 * The `systemPromptChars` input: the composed prompt (memoized per promptKey)
 * plus the tool declarations, and never less than pi's own effective prompt.
 */
export function systemPromptChars(deps: ContextSlimDeps, ctx: unknown): SystemPromptSizes {
  const key = safe(() => deps.promptKey?.(), undefined)
  let compose: number
  const cached = key === undefined ? undefined : systemPromptCharsMemo.get(deps)
  if (key !== undefined && cached !== undefined && cached.key === key) {
    compose = cached.chars
  } else {
    compose = safe(() => deps.systemPrompt().length, 0)
    if (key !== undefined) systemPromptCharsMemo.set(deps, { key, chars: compose })
  }
  const effective = effectiveSystemPrompt(ctx)
  if (effective !== undefined) compose = Math.max(compose, effective.length)
  const tools = toolDeclarationChars(safe(() => deps.session?.(), undefined))
  return { total: compose + tools, compose, tools }
}

/**
 * pi's `keepRecentTokens` cannot exceed the room the window leaves: pi's own
 * cut point drops nothing when the retained suffix is bigger than the budget,
 * so an unclamped value would disable this hook for small windows.
 */
export function clampKeepRecentTokens(keepRecentTokens: number | undefined, window: number): number {
  const raw = Math.max(0, finiteOr(keepRecentTokens, 0))
  if (raw === 0) return 0
  return Math.min(raw, Math.floor(window * KEEP_RECENT_WINDOW_FRACTION))
}

/**
 * The `keepRecentTokens` pi ITSELF must use for this window (issue #193 step 1).
 *
 * Why this must reach pi and not just this hook's budget: the value is WRITTEN
 * INTO pi's live settings, so it decides where `findCutPoint` cuts on the next
 * `_checkCompaction`. pi's 20000 default means post-compaction context ≈
 * `keep (20000) + summary + system/tools (≈5000)` ≈ 25000, so on any window
 * below ~41.4k (`window − 16384 < 25000`) no compaction can get back under the
 * threshold: pi summarises EVERY turn and rewrites the previous summary each
 * time (fixture in `contextBudget.selfcheck` §10: 10/10 compactions at
 * 32k…42k before, ≤1 after).
 *
 * Deliberately NO floor above the window cap: the only value a floor could
 * lift is `configured < floor`, and there the cap (`min(raw, 25% of window)`)
 * already equals `configured`, so a floor would be cancelled by the cap on
 * every input — dead code that reads like a safeguard. A user who sets a tiny
 * `keepRecentTokens` gets it: that is an explicit choice, and the cap (25% of
 * the window) is the only rule that must win, because a suffix that cannot fit
 * is worse than losing recency — it disables compaction entirely.
 *
 * `configured === 0` returns 0: pi's "keep only the last user turn" setting
 * made explicitly, not an accident of a small window, so it is left alone.
 */
export function piCompactionKeepRecent(configured: number | undefined, window: number): number {
  const raw = finiteNonNegative(configured)
  if (raw === undefined || raw === 0) return 0
  const cap = clampKeepRecentTokens(raw, window)
  return cap > 0 ? cap : 0 // unusable window — never write a nonsense value
}

/**
 * The budget this request is slimmed to. Pure; exported for the selfcheck so
 * the "systemPromptChars really participates" case can be asserted directly.
 */
export function contextSlimOptions(
  deps: ContextSlimDeps,
  ctx: unknown,
): { opts: SlimOptions; sizes: SystemPromptSizes; level: 'normal' | 'aggressive' } | undefined {
  const model = liveModelFromContext(ctx) ?? safe(() => deps.model?.(ctx), undefined)
  const window = finitePositive(model?.contextWindow)
  if (window === undefined) return undefined // unknown window → never guess
  const sessionId = safe(() => deps.sessionId?.(), undefined)
  const level: 'normal' | 'aggressive' = isAggressiveSlim(sessionId) ? 'aggressive' : 'normal'
  const compaction = safe(() => deps.compaction?.(), undefined) ?? {}
  const rawReserve = finiteNonNegative(compaction.reserveTokens)
  const rawKeep = finiteNonNegative(compaction.keepRecentTokens)
  const reserveTokens =
    level === 'aggressive'
      ? Math.min(rawReserve ?? COMPACTION_RESERVE_TOKENS, AGGRESSIVE_RESERVE_TOKENS)
      : rawReserve
  const keepRecentTokens =
    level === 'aggressive' ? 0 : clampKeepRecentTokens(rawKeep, window)
  const configuredKeep = finiteNonNegative(deps.toolResultKeepChars)
  const toolResultKeepChars =
    level === 'aggressive'
      ? Math.min(configuredKeep ?? AGGRESSIVE_TOOL_RESULT_KEEP_CHARS, AGGRESSIVE_TOOL_RESULT_KEEP_CHARS)
      : configuredKeep
  const sizes = systemPromptChars(deps, ctx)
  const opts: SlimOptions = {
    window,
    ...(model?.id === undefined ? {} : { modelId: model.id }),
    ...(reserveTokens === undefined ? {} : { reserveTokens }),
    keepRecentTokens,
    ...(deps.perModelOverrides === undefined
      ? {}
      : { perModelOverrides: safe(() => deps.perModelOverrides?.(), undefined) }),
    systemPromptChars: sizes.total,
    ...(toolResultKeepChars === undefined ? {} : { toolResultKeepChars }),
  }
  return { opts, sizes, level }
}

// ── pi compaction-settings hand-off (issue #193 step 1) ─────────────────────
// Per deps object (one per session wiring): the value pi asked for before we
// clamped it, so a model switch from a small window back to a big one restores
// the user's own `keepRecentTokens` instead of ratcheting down forever (the
// clamped value is what `compaction()` reports on the next request, and it is
// indistinguishable from a user choice without this record).
const compactionIntent = new WeakMap<object, { intent: number; applied: number }>()

/**
 * Feed the window-clamped `keepRecentTokens` back to pi (issue #193 step 1).
 * No write when the value already matches what pi reports — this runs before
 * every provider request. A no-op in aggressive mode: that level's 0 is this
 * hook's one-shot retry budget, not a setting pi may keep.
 */
function syncCompactionBudget(
  deps: ContextSlimDeps,
  window: number,
  level: 'normal' | 'aggressive',
  compaction: { reserveTokens?: number; keepRecentTokens?: number },
): void {
  if (level !== 'normal' || deps.applyCompactionBudget === undefined) return
  const configured = finiteNonNegative(compaction.keepRecentTokens)
  const previous = compactionIntent.get(deps)
  // `configured === previous.applied` → this is OUR clamped value coming back,
  // so re-derive from the original intent for the window in force now.
  const intent = previous !== undefined && configured === previous.applied ? previous.intent : configured
  const keepRecentTokens = piCompactionKeepRecent(intent, window)
  compactionIntent.set(deps, { intent: intent ?? 0, applied: keepRecentTokens })
  if (configured === keepRecentTokens) return // unchanged — do not churn the settings
  const reserveTokens = finiteOr(compaction.reserveTokens, COMPACTION_RESERVE_TOKENS)
  safe(() => deps.applyCompactionBudget?.({ keepRecentTokens, reserveTokens }), undefined)
}

/**
 * The `context` hook body. Returns `{ messages }` ONLY when the array actually
 * changed; `undefined` otherwise (fits, unusable input, or any failure).
 */
export function handleContextSlim(
  event: unknown,
  ctx: unknown,
  deps: ContextSlimDeps,
): { messages: unknown[] } | undefined {
  try {
    const messages = (event as { messages?: unknown } | null | undefined)?.messages
    if (!Array.isArray(messages)) return undefined
    const resolved = contextSlimOptions(deps, ctx)
    if (!resolved) return undefined
    const { opts, sizes, level } = resolved
    // Issue #193 step 1 — BEFORE the fit check: a request that already fits is
    // exactly the case where pi is about to compact on its own, so the clamp
    // must reach pi on every path, not only when this hook slims.
    syncCompactionBudget(
      deps,
      opts.window,
      level,
      safe(() => deps.compaction?.(), undefined) ?? {},
    )
    const result = slimMessagesForWindow(messages, opts)
    // 'none' = fits/failure-safe; an unchanged array is the module's honest
    // "nothing was changeable" answer (strategy 'keep-recent') — neither may
    // replace the request.
    if (result.strategy === 'none' || result.messages === messages) return undefined
    if (deps.onSlim) {
      const { reserveTokens, keepRecentTokens } = resolveBudgetForDiag(opts)
      const diag: ContextSlimDiag = {
        phase: CONTEXT_SLIM_PHASE,
        level,
        strategy: result.strategy,
        modelId: opts.modelId,
        window: opts.window,
        budget: opts.window - reserveTokens - Math.ceil(sizes.total / 4),
        reserveTokens,
        keepRecentTokens,
        keepRecentTokensRaw: finiteOr(safe(() => deps.compaction?.(), undefined)?.keepRecentTokens, 0),
        systemPromptChars: sizes.total,
        systemPromptComposeChars: sizes.compose,
        toolDeclChars: sizes.tools,
        tokensBefore: result.tokensBefore,
        tokensAfter: result.tokensAfter,
        truncatedToolResults: result.truncatedToolResults,
        droppedMessages: result.droppedMessages,
        messageCount: messages.length,
        messagesAfter: result.messages.length,
      }
      safe(() => deps.onSlim?.(diag), undefined)
    }
    return { messages: result.messages }
  } catch (err) {
    // Rule 3: a broken hook must never break the run.
    safe(() => deps.onError?.(err), undefined)
    return undefined
  }
}

/** Re-derive the effective `{reserveTokens, keepRecentTokens}` for the diag. */
function resolveBudgetForDiag(opts: SlimOptions): { reserveTokens: number; keepRecentTokens: number } {
  return {
    reserveTokens: finiteOr(opts.reserveTokens, COMPACTION_RESERVE_TOKENS),
    keepRecentTokens: finiteOr(opts.keepRecentTokens, 0),
  }
}

/**
 * Register the hook on a pi extension api. Split out from the factory so a
 * selfcheck (and any future seat) can drive it with a fake `pi` object.
 */
export function registerContextSlim(pi: unknown, deps: ContextSlimDeps): void {
  const on = (pi as { on?: unknown } | null | undefined)?.on
  if (typeof on !== 'function') return
  ;(on as (event: string, handler: (...args: unknown[]) => unknown) => void).call(
    pi,
    'context',
    (event: unknown, ctx: unknown) => handleContextSlim(event, ctx, deps),
  )
}

/**
 * The host-owned pi extension factory for the seats. Never captures live state:
 * every input is a getter resolved when the request is prepared.
 */
export function createContextSlimExtension(deps: ContextSlimDeps): (pi: unknown) => void {
  return (pi: unknown) => registerContextSlim(pi, deps)
}
