/**
 * Pre-send context slimming — the "silent shrink" behind the no-jargon promise.
 *
 * WHY THIS EXISTS
 *
 * A user switching from a big-context model to a small-window one (or typing a
 * window bigger than the model really has) gets pi's compaction, a still-
 * overflowing request, and the message "switch to a model with a bigger context
 * window". That sentence is unintelligible to the audience this product targets.
 * The approved product decision is: **before the request leaves, silently slim it
 * to a budget, and never make the user reason about a context window**.
 *
 * WHAT IT MAY TOUCH (approved trade-off: losing OLD tool-result detail in the
 * model's context is acceptable; the UI transcript and the on-disk session
 * history are not — verified: pi 0.80.10 applies the `context` hook through
 * `runner.emitContext()` → `structuredClone` → `transformContext`, i.e. into a
 * LOCAL variable of the agent loop; nothing is persisted).
 *
 * This module is a PURE function over a message array: no I/O, no clock, no LLM,
 * no static pi import (it only reuses the ported estimators in `contextUsage.ts`,
 * so the numbers here and pi's own compaction decision cannot disagree by more
 * than rounding). It does not mutate its input and does not know about sessions:
 * the caller (session layer, wired in a later change) does
 *
 *     const r = slimMessagesForWindow(ctx.messages, {
 *       window: model.contextWindow,
 *       systemPromptChars: systemPrompt.length + JSON.stringify(tools).length,
 *     })
 *     if (r.strategy !== 'none') ctx.messages = r.messages
 *
 * ── CONTRACT ────────────────────────────────────────────────────────────────
 *
 * `SlimOptions.window`      target model's context window in tokens
 *                           (`Model.contextWindow`). Non-finite/<=0 → no-op.
 * `SlimOptions.reserveTokens`
 *                           headroom below the window — named after pi's
 *                           `compaction.settings.reserveTokens` (default
 *                           `COMPACTION_RESERVE_TOKENS` = pi 0.80.10's 16384).
 * `SlimOptions.keepRecentTokens`
 *                           recent history that must stay VERBATIM — named after
 *                           pi's `compaction.settings.keepRecentTokens`. Level 1
 *                           never truncates inside it and level 2 never drops
 *                           below it (a TOKEN floor on the retained suffix, not a
 *                           message count — a binding floor also shrinks the set
 *                           of level-1 candidates, see rule 4). pi 0.80.10 ships 20000
 *                           (`PI_DEFAULT_KEEP_RECENT_TOKENS`); the default here is
 *                           0 (only the last user turn is protected) so the
 *                           module's own behaviour stays the minimal one and the
 *                           caller opts into pi parity through this field or a
 *                           `perModelOverrides` row.
 * `SlimOptions.modelId` / `SlimOptions.perModelOverrides`
 *                           pi `compaction.perModelOverrides`: model id →
 *                           `{ reserveTokens, keepRecentTokens }`. When `modelId`
 *                           matches a row, the row wins over the top-level fields
 *                           — see `resolveCompactionBudget`.
 * `SlimOptions.systemPromptChars`
 *                           size of everything the caller sends OUTSIDE the
 *                           message array (system prompt + skills + tool
 *                           declarations), in chars. The budget deducts
 *                           `ceil(systemPromptChars / 4)`. Pass a real number or
 *                           the budget is optimistic — this is the one input the
 *                           module cannot see, and rule (5) can only hold for the
 *                           message side of the request.
 * `SlimOptions.toolResultKeepChars`
 *                           chars kept on each side of a truncated tool result
 *                           (default 2000). No pi counterpart: pi never rewrites
 *                           message content, it summarises (which is exactly what
 *                           this module exists to avoid — see the mapping below).
 *
 * `SlimResult.messages`     the array to send. On `strategy:'none'` it is THE
 *                           SAME array object that came in (identity preserved,
 *                           callers can cheaply no-op). Otherwise a new array;
 *                           untouched elements keep their identity.
 * `SlimResult.strategy`     `'none'` — nothing to do (fits, or unusable input);
 *                           `'truncate-tool-results'` — only level 1 was needed;
 *                           `'keep-recent'` — messages were dropped, and/or the
 *                           budget could not be reached (see tokensAfter).
 * `SlimResult.tokensBefore` / `tokensAfter`
 *                           MESSAGE-SIDE token estimates: `Σ estimateMessageTokens`
 *                           over the array (`messageSideTokens`), i.e. pi's own
 *                           per-message estimator applied to exactly the messages
 *                           we shrink. The system prompt / tool weight is NOT
 *                           included here — it enters as the `systemPromptChars`
 *                           deduction of the budget, so the two numbers stay
 *                           separate and `tokensAfter <= budget` stays checkable.
 *                           pi's usage anchor (`estimateContextTokens`) is
 *                           deliberately NOT used: it can outlive the messages it
 *                           counted (post-compaction), so it cannot be shrunk and
 *                           would trigger pointless drops.
 * `SlimResult.truncatedToolResults`
 *                           tool-result messages whose text was actually shortened.
 * `SlimResult.droppedMessages`
 *                           oldest messages dropped whole (level 2).
 *
 * ── RULES (each one has a selfcheck assertion) ──────────────────────────────
 *
 *  1. Measure first: budget = window - reserve - ceil(systemPromptChars/4). If
 *     the messages already fit, `'none'` and the input array is returned as-is
 *     (no copy, no mutation). A non-positive budget is treated as "no usable
 *     target" → `'none'`, untouched (a nonsense target must not destroy context).
 *  2. Level 1 — truncate tool results only, leaving messages themselves in place.
 *     Candidates are `role:'toolResult'` messages OLDER than the last user message,
 *     walked oldest → newest: each oversized one is cut to
 *     `head(toolResultKeepChars) + [[fatiao: truncated N of M chars]] +
 *     tail(toolResultKeepChars)`. The walk stops as soon as the budget is met, so
 *     only as few (and only the oversized) tool results lose their middle.
 *     The most recent turn — the last `user` message and everything after it — is
 *     NEVER touched, and neither is anything inside the last `keepRecentTokens`.
 *     Image blocks are never touched (only text is slimmed).
 *  3. Idempotent: an already-marked text is left byte-identical (no second
 *     marker, no further shortening). Two calls on the same input produce
 *     byte-identical output.
 *  4. Level 2 — only when truncation is not enough: drop whole messages from the
 *     OLDEST end. The boundary must be call/result-group safe: no `toolCall`
 *     without its `toolResult`, no orphan `toolResult` (its assistant's
 *     `toolCall` goes with it). The last `user` message is never dropped and the
 *     retained suffix always keeps at least `keepRecentTokens` tokens verbatim;
 *     the result is never empty.
 *  5. Never over budget: `tokensAfter <= budget` whenever any configuration can
 *     reach it. Only in the extreme (system prompt + the last user turn alone do
 *     not fit, i.e. nothing droppable is left) may `tokensAfter > budget` — then
 *     `strategy:'keep-recent'` says so honestly; the module never reports a
 *     number it did not measure. It also never GROWS the estimate.
 *  6. Failure-safe: a non-array input, garbage elements, or nonsense options
 *     return `{ strategy:'none', messages: <the input value as given> }` — never
 *     a throw. Slimming is an optimisation; it must never break a run.
 *  7. Pure, deterministic, no I/O, no time, no randomness.
 *
 * ── RELATION TO pi'S NATIVE MECHANISM (referenced versions) ─────────────────
 *
 * This module is fatiao's own; it only borrows pi's *thinking* so a future
 * migration back to native pi behaviour is a wiring change, not a rewrite. The
 * field names above (`reserveTokens`, `keepRecentTokens`, `perModelOverrides`,
 * `tokensBefore`) are pi's on purpose.
 *
 *   pi 0.86.0 — per-model compaction budgets:
 *     `compaction.settings` gains per-model overrides
 *     (`compaction.perModelOverrides`: model id → `{ reserveTokens,
 *     keepRecentTokens }`). → this module's `resolveCompactionBudget(options)`
 *     with `SlimOptions.modelId` / `SlimOptions.perModelOverrides`: same shape,
 *     same precedence (row > global > default). Nothing else here changes.
 *
 *   pi 0.87.0 — retain-none compaction:
 *     pi can compact keeping NO original messages (`appendCompaction(summary,
 *     null, tokensBefore)` — no `firstKeptEntryId`, so everything before the
 *     summary is gone) and it also drives the summarisation request off
 *     `context_with_system`-style accounting (system prompt + tool declarations
 *     counted into the budget, not just the message array). → the two halves of
 *     this module map to it as follows:
 *       · `strategy:'keep-recent'` ≈ retain-none, CONSERVATIVELY: pi keeps
 *         nothing, this module always keeps at least the last user turn (and
 *         `keepRecentTokens` more when the caller passes it), which is the
 *         behaviour a small model can still answer from.
 *       · `strategy:'truncate-tool-results'` has no pi counterpart: pi would have
 *         to summarise (an extra LLM round trip, tokens re-generated) whereas
 *         this rewrites old tool output in place — request-time slimming only,
 *         never persisted.
 *       · `SlimOptions.systemPromptChars` is the `context_with_system` half:
 *         the caller deducts system prompt + skills + tool declarations from the
 *         budget. pi 0.80.10 (the pinned version here) does NOT do this — its
 *         `shouldCompact` compares `estimateContextTokens(messages)` against
 *         `contextWindow - reserveTokens` — which is part of why a window typed
 *         too optimistically used to end in "switch to a bigger model" instead of
 *         a fitting request.
 *     With pi ≥ 0.87 the native path can replace this module wholesale: what
 *     stays are the *inputs* (per-model budgets, system+tools accounting) and the
 *     caller contract; what can be deleted is the whole level 1 (tool-result
 *     truncation) and level 2 (prefix dropping) machinery plus `prefixDropIsGroupSafe`
 *     — retain-none needs no boundary arithmetic because it keeps nothing.
 *
 * Verified locally against pi 0.80.10 (`dist/core/compaction/compaction.js`):
 * `DEFAULT_COMPACTION_SETTINGS = { reserveTokens: 16384, keepRecentTokens: 20000 }`,
 * `shouldCompact: contextTokens > contextWindow - reserveTokens`,
 * `findCutPoint(..., keepRecentTokens)`, `generateSummary(messages, model,
 * reserveTokens, …)`, `appendCompaction(summary, firstKeptEntryId, tokensBefore)`.
 * The 0.86/0.87 rows are the referenced upstream behaviour, not code available in
 * this checkout (pi is pinned to 0.80.10 here) — they are documentation, not a
 * runtime dependency.
 */

import {
  COMPACTION_RESERVE_TOKENS,
  estimateMessageTokens,
} from './contextUsage'

export interface SlimOptions {
  /** Target model's context window (tokens), from pi's `model.contextWindow`. */
  window: number
  /** Headroom kept below the window — pi's `compaction.settings.reserveTokens`.
   *  Defaults to `COMPACTION_RESERVE_TOKENS` (pi 0.80.10's 16384). */
  reserveTokens?: number
  /** Recent history that must stay verbatim — pi's
   *  `compaction.settings.keepRecentTokens`. Default 0 = only the last user turn
   *  is protected; pass pi's own value (0.80.10: 20000) for parity. */
  keepRecentTokens?: number
  /** Model id whose `perModelOverrides` row applies (pi keys those by model id). */
  modelId?: string
  /** pi `compaction.perModelOverrides`: model id → budget overrides. */
  perModelOverrides?: Record<string, ModelCompactionBudget>
  /** System prompt + skills + tool declarations, in chars; the budget deducts
   *  `ceil(systemPromptChars / 4)`. Omitted → 0 (optimistic; pass it!). */
  systemPromptChars?: number
  /** Chars kept on each side of a truncated tool result. Default 2000. */
  toolResultKeepChars?: number
}

/** One pi `compaction.perModelOverrides` row: model id → budget overrides. */
export interface ModelCompactionBudget {
  reserveTokens?: number
  keepRecentTokens?: number
}

/** pi 0.80.10 `DEFAULT_COMPACTION_SETTINGS.keepRecentTokens`. Pass it (or a
 *  per-model override) when the caller wants parity with pi's own compaction;
 *  this module's own default stays 0 (protect the last user turn only). */
export const PI_DEFAULT_KEEP_RECENT_TOKENS = 20000

/**
 * Effective `{ reserveTokens, keepRecentTokens }` for one call, resolved with
 * pi's precedence: `perModelOverrides[modelId]` → top-level field → default
 * (`COMPACTION_RESERVE_TOKENS` / 0). Pure and total: garbage yields the defaults.
 */
export function resolveCompactionBudget(opts: SlimOptions): {
  reserveTokens: number
  keepRecentTokens: number
} {
  const options = isRecord(opts) ? (opts as SlimOptions) : ({} as SlimOptions)
  const modelId = typeof options.modelId === 'string' ? options.modelId : ''
  const overrides = isRecord(options.perModelOverrides) ? options.perModelOverrides : null
  const row = overrides && modelId ? overrides[modelId] : undefined
  const fromRow = isRecord(row) ? row : undefined
  const reserveTokens = Math.max(
    0,
    finiteOr(fromRow?.reserveTokens ?? options.reserveTokens, COMPACTION_RESERVE_TOKENS),
  )
  const keepRecentTokens = Math.max(
    0,
    finiteOr(fromRow?.keepRecentTokens ?? options.keepRecentTokens, 0),
  )
  return { reserveTokens, keepRecentTokens }
}

export interface SlimResult {
  /** Array to send. Same object as the input when `strategy === 'none'`. */
  messages: unknown[]
  strategy: 'none' | 'truncate-tool-results' | 'keep-recent'
  /** Message-side token estimate before slimming (see the header contract). */
  tokensBefore: number
  /** Message-side token estimate after slimming. */
  tokensAfter: number
  /** Tool-result messages whose text was shortened (level 1). */
  truncatedToolResults: number
  /** Oldest messages dropped whole (level 2). */
  droppedMessages: number
}

/** Default chars kept on each side of a truncated tool result. */
export const DEFAULT_TOOL_RESULT_KEEP_CHARS = 2000

/**
 * Marker inserted where a tool result was cut. Doubles as the idempotency
 * sentinel: a text containing this prefix is considered already slimmed and is
 * never touched again (so a second pass cannot stack markers or shorten further).
 * A tool output that happens to contain this literal string is left alone — a
 * benign miss in the safe direction (not slimming never breaks a run).
 */
export const SLIM_MARKER_PREFIX = '[[fatiao: truncated '

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/**
 * Message-side token total: `Σ estimateMessageTokens` — pi's own per-message
 * estimator, applied to exactly the messages we may shrink. Exported so the
 * wiring can log/compare the same number this module budgets with.
 */
export function messageSideTokens(messages: readonly unknown[]): number {
  let total = 0
  for (const message of messages) total += estimateMessageTokens(message)
  return total
}

function marker(removed: number, total: number): string {
  return `${SLIM_MARKER_PREFIX}${removed} of ${total} chars]]`
}

/** Move a slice end left so it never splits a surrogate pair. */
function boundaryEnd(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return index
  const code = text.charCodeAt(index - 1)
  return code >= 0xd800 && code <= 0xdbff ? index + 1 : index
}

/** Move a slice start right so it never splits a surrogate pair. */
function boundaryStart(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return index
  const code = text.charCodeAt(index)
  return code >= 0xdc00 && code <= 0xdfff ? index - 1 : index
}

/**
 * `head + marker + tail` for an oversized text, or `null` when it must not be
 * touched (already marked, or the cut would not actually shorten it — a message
 * never grows).
 */
function truncateText(text: string, keep: number): string | null {
  if (text.includes(SLIM_MARKER_PREFIX)) return null
  const headEnd = boundaryEnd(text, keep)
  const tailStart = boundaryStart(text, text.length - keep)
  if (headEnd >= tailStart) return null
  const removed = tailStart - headEnd
  const next = `${text.slice(0, headEnd)}${marker(removed, text.length)}${text.slice(tailStart)}`
  return next.length < text.length ? next : null
}

interface SlimmedMessage {
  message: Record<string, unknown>
  tokensBefore: number
  tokensAfter: number
}

/**
 * Level 1 on one message: truncate the text of a `role:'toolResult'` message.
 * Returns `null` when nothing changed (not a tool result, nothing oversized,
 * already slimmed, or the estimator would not go down).
 */
function slimToolResult(message: unknown, keep: number): SlimmedMessage | null {
  if (!isRecord(message) || message.role !== 'toolResult') return null
  const content = message.content
  let nextContent: unknown
  if (typeof content === 'string') {
    const text = truncateText(content, keep)
    if (text === null) return null
    nextContent = text
  } else if (Array.isArray(content)) {
    let changed = false
    const blocks = content.map((block) => {
      if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string') return block
      const text = truncateText(block.text, keep)
      if (text === null) return block
      changed = true
      return { ...block, text }
    })
    if (!changed) return null
    nextContent = blocks
  } else {
    return null
  }
  const next: Record<string, unknown> = { ...message, content: nextContent }
  const tokensBefore = estimateMessageTokens(message)
  const tokensAfter = estimateMessageTokens(next)
  // Monotonicity guard: only accept a cut that measurably shrinks the estimate.
  if (tokensAfter >= tokensBefore) return null
  return { message: next, tokensBefore, tokensAfter }
}

/** Ids of the tool calls declared by an assistant message. */
function toolCallIds(message: unknown): string[] {
  if (!isRecord(message) || message.role !== 'assistant' || !Array.isArray(message.content)) return []
  const ids: string[] = []
  for (const block of message.content) {
    if (!isRecord(block) || block.type !== 'toolCall') continue
    const id = block.id
    if (typeof id === 'string' && id) ids.push(id)
  }
  return ids
}

/** Id of the call a `role:'toolResult'` message answers. */
function toolResultId(message: unknown): string | null {
  if (!isRecord(message) || message.role !== 'toolResult') return null
  const id = message.toolCallId
  return typeof id === 'string' && id ? id : null
}

/**
 * True when dropping the prefix `[0, boundary)` leaves both sides of every
 * call/result group whole: no `toolResult` whose `toolCall` stayed behind, no
 * `toolCall` whose `toolResult` stayed behind. Cutting mid-group is exactly the
 * shape providers reject with a 400 ("tool result without preceding tool call").
 *
 * O(n) per call; `unsafePrefixBoundaries` is the O(n)-total form used by the
 * search itself, and this function is a lookup in it (one rule, one place).
 */
export function prefixDropIsGroupSafe(messages: readonly unknown[], boundary: number): boolean {
  if (!Number.isInteger(boundary) || boundary <= 0 || boundary > messages.length) return false
  return !unsafePrefixBoundaries(messages)[boundary]
}

/**
 * Indexed by boundary: `out[b] === 1` when dropping `[0, b)` is NOT group-safe.
 * Built in one forward pass (issue #193 step 5): a boundary cuts a group exactly
 * when one occurrence of a tool-call id sits before it and another at or after
 * it, so each id contributes ONE interval `(first, last]` — a diff array turns
 * the whole rule into two increments per id. Same answer as the per-boundary
 * Set scan the search used to run (asserted by `contextSlimPrefix.selfcheck`),
 * at O(n) total instead of O(n²).
 */
export function unsafePrefixBoundaries(messages: readonly unknown[]): Uint8Array {
  const n = messages.length
  const unsafe = new Uint8Array(n + 1)
  if (n === 0) return unsafe
  // id → [first index, last index] over BOTH sides of the group.
  const span = new Map<string, [number, number]>()
  const note = (id: string, index: number): void => {
    const seen = span.get(id)
    if (seen === undefined) span.set(id, [index, index])
    else seen[1] = index
  }
  for (let i = 0; i < n; i++) {
    for (const id of toolCallIds(messages[i])) note(id, i)
    const resultId = toolResultId(messages[i])
    if (resultId) note(resultId, i)
  }
  // `unsafe[b]` for b in (first, last]: diff[first + 1]++, diff[last + 1]--.
  const diff = new Int32Array(n + 2)
  for (const [first, last] of span.values()) {
    if (last <= first) continue // a lone call or a lone result never straddles
    diff[first + 1] += 1
    diff[last + 1] -= 1
  }
  let open = 0
  for (let b = 1; b <= n; b++) {
    open += diff[b]
    if (open > 0) unsafe[b] = 1
  }
  return unsafe
}

/**
 * Slim `messages` so the message side of the outgoing request fits `opts.window`.
 * Pure: the input array and its elements are never mutated; see the file header
 * for the full contract and the rules this implementation guarantees.
 */
export function slimMessagesForWindow(
  messages: readonly unknown[],
  opts: SlimOptions,
): SlimResult {
  const untouched = (tokensBefore = 0): SlimResult => ({
    // Failure-safe / nothing-to-do: hand the input back exactly as received
    // (a weird value is never turned into an empty array — that would send
    // nothing at all).
    messages: messages as unknown[],
    strategy: 'none',
    tokensBefore,
    tokensAfter: tokensBefore,
    truncatedToolResults: 0,
    droppedMessages: 0,
  })
  try {
    if (!Array.isArray(messages)) return untouched()
    const options = isRecord(opts) ? (opts as SlimOptions) : ({} as SlimOptions)
    const window = finiteOr(options.window, NaN)
    const { reserveTokens, keepRecentTokens } = resolveCompactionBudget(options)
    const systemPromptChars = Math.max(0, finiteOr(options.systemPromptChars, 0))
    const keep = Math.max(
      1,
      Math.round(finiteOr(options.toolResultKeepChars, DEFAULT_TOOL_RESULT_KEEP_CHARS)),
    )
    const budget = window - reserveTokens - Math.ceil(systemPromptChars / 4)
    const tokensBefore = messageSideTokens(messages)
    // Rule 1/6: no usable target (unknown/silly window, reserveTokens >= window)
    // or already fitting → leave everything alone (with the honest measurement).
    if (!Number.isFinite(window) || window <= 0 || budget <= 0) return untouched(tokensBefore)
    if (tokensBefore <= budget) return untouched(tokensBefore)

    // The most recent turn — the last user message and everything after it — is
    // never truncated and never dropped.
    let lastUserIndex = -1
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]
      if (isRecord(message) && message.role === 'user') {
        lastUserIndex = i
        break
      }
    }
    const protectedFrom = lastUserIndex === -1 ? messages.length : lastUserIndex
    // pi parity: `keepRecentTokens` of recent history stays verbatim. Walk back
    // from the tail until that much is accumulated; a drop boundary must not be
    // larger than that index, so the retained suffix always keeps it. With the
    // default 0 this reduces to "the whole tail" (the last-user-turn rule above
    // is then the binding constraint).
    let keepRecentFrom = messages.length - 1
    if (keepRecentTokens > 0) {
      let accumulated = 0
      for (let i = messages.length - 1; i >= 0; i--) {
        accumulated += estimateMessageTokens(messages[i])
        keepRecentFrom = i
        if (accumulated >= keepRecentTokens) break
      }
    }
    const verbatimFrom = Math.min(protectedFrom, keepRecentFrom)
    // Never empty the array: keep at least the final message.
    const maxDropBoundary = Math.min(verbatimFrom, messages.length - 1)

    // ── Level 1: truncate tool results, oldest first ────────────────────────
    const working = messages.slice()
    let tokens = tokensBefore
    let truncatedToolResults = 0
    for (let i = 0; i < verbatimFrom && tokens > budget; i++) {
      const slimmed = slimToolResult(working[i], keep)
      if (!slimmed) continue
      working[i] = slimmed.message
      tokens -= slimmed.tokensBefore - slimmed.tokensAfter
      truncatedToolResults++
    }

    // ── Level 2: drop whole messages from the oldest end ────────────────────
    let droppedMessages = 0
    let kept = working
    if (tokens > budget && maxDropBoundary > 0) {
      // One prefix-sum array for the whole search (issue #193 step 5). The old
      // shape summed `[0, boundary)` inside the loop, i.e. O(n²) — 17 ms at 500
      // messages, 517 ms at 4000, on the main process before EVERY request.
      // `prefix[b]` = tokens of `working[0..b)`. The group-safety rule is
      // precomputed the same way (`unsafe`), because asking it per boundary was
      // the other half of the same O(n²): 512 ms → <10 ms at 3000 messages.
      const prefix = new Float64Array(working.length + 1)
      for (let i = 0; i < working.length; i++) {
        prefix[i + 1] = prefix[i] + estimateMessageTokens(working[i])
      }
      const unsafe = unsafePrefixBoundaries(working)
      let best = 0
      let bestTokens = tokens
      for (let boundary = 1; boundary <= maxDropBoundary; boundary++) {
        if (unsafe[boundary]) continue
        const nextTokens = tokens - prefix[boundary]
        best = boundary
        bestTokens = nextTokens
        if (nextTokens <= budget) break
      }
      // `best` is the largest group-safe prefix that fits, or — when nothing can
      // reach the budget — the largest group-safe prefix at all (retreat as far
      // as the pairing rules allow; rule 5 reports the honest residue).
      if (best > 0) {
        kept = kept.slice(best)
        droppedMessages = best
        tokens = bestTokens
      }
    }

    const changed = truncatedToolResults > 0 || droppedMessages > 0
    if (!changed) {
      // Nothing was changeable (e.g. only the protected tail is over budget).
      return { ...untouched(), tokensBefore, tokensAfter: tokensBefore, strategy: 'keep-recent' }
    }
    const tokensAfter = tokens
    const strategy: SlimResult['strategy'] =
      tokensAfter <= budget
        ? droppedMessages > 0
          ? 'keep-recent'
          : 'truncate-tool-results'
        : 'keep-recent'
    return { messages: kept, strategy, tokensBefore, tokensAfter, truncatedToolResults, droppedMessages }
  } catch {
    // Rule 6: an exotic message shape must never break the run.
    return untouched()
  }
}
