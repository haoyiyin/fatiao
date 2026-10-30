/**
 * Context-window accounting for the composer gauge (`context_usage` events).
 *
 * pi already exposes `AgentSession.getContextUsage()` (compaction-aware). Two
 * gaps are filled here, both display-only:
 *  - right after a compaction pi reports `tokens: null` until the next assistant
 *    usage arrives → fall back to a chars/4 estimate of the live messages;
 *  - sessions loaded from disk (historical) → same estimate path.
 *
 * The estimator is a faithful port of pi's own `estimateTokens` /
 * `estimateContextTokens` (dist/core/compaction/compaction.js) so the gauge and
 * pi's compaction decisions never disagree by more than rounding.
 */
import type { AgentEvent } from './types'

/** Mirror of pi's `ContextUsage` (core/extensions/types.d.ts). */
export interface ContextUsageLike {
  tokens: number | null
  contextWindow: number
  percent: number | null
}

/** Minimal `AgentSession` surface — structural so the sandbox worker bundle and
 *  the in-proc main path can both import this without pulling pi statically. */
export interface ContextUsageSession {
  getContextUsage(): ContextUsageLike | undefined
  /** pi's `AgentSession.messages` getter (post-compaction context). Optional so
   *  tests can pass a bare stub. */
  messages?: readonly unknown[]
}

export interface ContextUsageValue {
  tokens: number | null
  contextWindow: number
  percent: number | null
  /** tokens came from the chars/4 fallback, not from provider usage. */
  estimated?: boolean
  /** a compaction is running; `tokens` still describes the pre-compaction context. */
  compacting?: boolean
}

const ESTIMATED_IMAGE_CHARS = 4800

/** pi's `DEFAULT_COMPACTION_SETTINGS.reserveTokens` — headroom pi leaves below the
 *  window before it compacts. Used as the "fits" test for both the context and
 *  the summarization request. */
export const COMPACTION_RESERVE_TOKENS = 16384

/** Text size split into the two token classes (issue #193 step 4). */
export interface CharMix {
  /** ASCII/Latin: `chars / 4` tokens. */
  ascii: number
  /** CJK (Han/Kana/Hangul/wide punctuation): 1 token per char. */
  wide: number
}

/**
 * True for a UTF-16 code unit in one of the wide classes. Written as a single
 * range test on purpose (it runs per character of every message):
 *   U+3000–U+303F wide punctuation · U+3040–U+309F Hiragana · U+30A0–U+30FF
 *   Katakana · U+3400–U+4DBF CJK ext A · U+4E00–U+9FFF CJK unified ·
 *   U+F900–U+FAFF CJK compatibility · U+AC00–U+D7AF Hangul syllables.
 * Everything between 0x3100 and 0x33FF (bopomofo, CJK strokes) is deliberately
 * NOT in this class — not in the measured sample set, and chars/4 is the safe
 * side there. Update with a measurement, not a guess.
 */
function isWideUnit(code: number): boolean {
  if (code < 0x3000 || code > 0xfaff) return false
  return (
    // U+3000–U+303F wide punctuation, U+3040–U+309F Hiragana, U+30A0–U+30FF
    // Katakana — contiguous, so one test covers all three.
    code <= 0x30ff ||
    (code >= 0x3400 && code <= 0x4dbf) || // CJK ext A
    (code >= 0x4e00 && code <= 0x9fff) || // CJK unified ideographs
    (code >= 0xac00 && code <= 0xd7af) || // Hangul syllables
    (code >= 0xf900 && code <= 0xfaff) // CJK compatibility ideographs
  )
}

/**
 * Char→token conversion for the estimator (issue #193 step 4). Measured through
 * the pack's loopback proxy (`max_tokens:1`, 400 chars): 400 ASCII → 168 prompt
 * tokens (chars/4 under-counts 1.7× with message framing), 400 Han → 468
 * (≈1.0 token/char on the marginal rate — chars/4 under-counts 4.7×). So ASCII
 * stays `chars/4` and a wide char costs 1 token (measured 1.17 marginal; 1 is
 * the safe side). Never LOWER than the provider for a CJK string, which is the
 * whole point: the budget must not be optimistic on a Chinese conversation.
 */
export function tokenCost(chars: CharMix): number {
  const ascii = chars.ascii > 0 ? chars.ascii : 0
  const wide = chars.wide > 0 ? chars.wide : 0
  return Math.ceil(ascii / 4) + wide
}

/** Accumulate one string into a mix, in place (no arrays, one pass). */
function addText(mix: CharMix, text: string): void {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x3000) {
      mix.ascii++
      continue
    }
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      // Astral (e.g. Han ext B): the pair is one character, one wide token.
      const low = text.charCodeAt(i + 1)
      if (low >= 0xdc00 && low <= 0xdfff) {
        mix.wide++
        i++
        continue
      }
    }
    if (isWideUnit(code)) mix.wide++
    else mix.ascii++
  }
}

/**
 * `tokenCost` for ONE raw string (issue #193 wave 2). The summarisation-input
 * estimate (`compactionSummary.ts`) measures TEXT it is about to put on the
 * wire, not a message, so it needs the same one-pass classifier over a string.
 * Exported instead of copied: the CJK rule must have exactly one definition.
 */
export function textTokenCost(text: string): number {
  if (typeof text !== 'string' || text.length === 0) return 0
  return tokenCost(mixOf(text))
}

/**
 * Incremental accumulator for callers that measure text they build up PIECE BY
 * PIECE (the compaction chunker walks a message list once and must not
 * re-serialise the growing prefix). The mix is an opaque `CharMix`; add pieces
 * (including the `\n\n` separators `serializeConversation` inserts) and read the
 * total with `mixTokenCost`. Same classifier, one rounding at the end.
 */
export function createCharMix(): CharMix {
  return { ascii: 0, wide: 0 }
}

export function addTextToMix(mix: CharMix, text: string): void {
  if (typeof text === 'string' && text.length > 0) addText(mix, text)
}

export function mixTokenCost(mix: CharMix): number {
  return tokenCost(mix)
}

function mixOf(...texts: string[]): CharMix {
  const mix: CharMix = { ascii: 0, wide: 0 }
  for (const text of texts) addText(mix, text)
  return mix
}

/** Char mix of a pi message content (string or block array). */
function contentMix(content: unknown): CharMix {
  const mix: CharMix = { ascii: 0, wide: 0 }
  if (typeof content === 'string') {
    addText(mix, content)
    return mix
  }
  if (!Array.isArray(content)) return mix
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const b = block as Record<string, unknown>
    if (b.type === 'text' && typeof b.text === 'string') addText(mix, b.text)
    else if (b.type === 'image') mix.ascii += ESTIMATED_IMAGE_CHARS
  }
  return mix
}

/** Char mix of one whole message (the same fields the estimator charges for). */
function messageMix(message: unknown): CharMix {
  const mix: CharMix = { ascii: 0, wide: 0 }
  if (!message || typeof message !== 'object') return mix
  const m = message as Record<string, unknown>
  switch (m.role) {
    case 'user':
    case 'custom':
    case 'toolResult': {
      const content = contentMix(m.content)
      mix.ascii += content.ascii
      mix.wide += content.wide
      return mix
    }
    case 'assistant': {
      // One mix over every field the provider pays for, one rounding at the end
      // (a per-block `ceil` would inflate short ASCII blocks).
      const blocks = Array.isArray(m.content) ? (m.content as unknown[]) : []
      for (const block of blocks) {
        if (!block || typeof block !== 'object') continue
        const b = block as Record<string, unknown>
        if (b.type === 'text' && typeof b.text === 'string') addText(mix, b.text)
        else if (b.type === 'thinking' && typeof b.thinking === 'string') addText(mix, b.thinking)
        else if (b.type === 'toolCall') {
          addText(mix, String(b.name ?? ''))
          try {
            addText(mix, JSON.stringify(b.arguments ?? {}))
          } catch {
            /* circular args — skip */
          }
        }
      }
      return mix
    }
    case 'bashExecution':
      return mixOf(String(m.command ?? ''), String(m.output ?? ''))
    default:
      return mix
  }
}

/** Port of pi's `estimateTokens(message)` over `tokenCost`. */
export function estimateMessageTokens(message: unknown): number {
  if (!message || typeof message !== 'object') return 0
  return tokenCost(messageMix(message))
}

/** One `context.estimate_gap` diag row (issue #193 step 0). Diag-only. */
export interface EstimateGap {
  /** `input + cacheRead + cacheWrite` of the last assistant message with usage. */
  providerPromptTokens: number
  /** `Σ estimateMessageTokens` of the messages the prompt consisted of. */
  messageSideTokens: number
  /** provider / estimate — >1 means the estimator under-counts. */
  gapRatio: number
  /** Share of wide (CJK) chars in that same prefix, 0–1. */
  wideCharShare: number
  /** Messages in the compared prefix (the assistant message itself excluded). */
  prefixMessages: number
}

/**
 * Compare the provider's own prompt count with the estimator on the SAME
 * transcript prefix (issue #193 step 0 / §3d). Nothing here decides anything —
 * it is the row that proves (or refutes) the CJK under-count on a real zh
 * session. Returns `undefined` when no assistant usage is in the array (nothing
 * to compare against).
 *
 * The prefix is `[0, lastUsageIndex)`: an assistant message's prompt is the
 * history BEFORE it, and its `output` is not prompt (the spec's total is
 * `input + cacheRead + cacheWrite`, so both sides exclude output).
 */
export function estimateGap(messages: readonly unknown[]): EstimateGap | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || typeof m !== 'object') continue
    const rec = m as Record<string, unknown>
    if (rec.role !== 'assistant') continue
    if (rec.stopReason === 'aborted' || rec.stopReason === 'error') continue
    const usage = rec.usage
    if (!usage || typeof usage !== 'object') continue
    const u = usage as Record<string, unknown>
    const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
    const providerPromptTokens = num(u.input) + num(u.cacheRead) + num(u.cacheWrite)
    if (providerPromptTokens <= 0) continue
    let estimated = 0
    let ascii = 0
    let wide = 0
    for (let j = 0; j < i; j++) {
      const mix = messageMix(messages[j])
      ascii += mix.ascii
      wide += mix.wide
      estimated += tokenCost(mix)
    }
    const chars = ascii + wide
    return {
      providerPromptTokens,
      messageSideTokens: estimated,
      gapRatio: estimated > 0 ? Math.round((providerPromptTokens / estimated) * 100) / 100 : 0,
      wideCharShare: chars > 0 ? Math.round((wide / chars) * 1000) / 1000 : 0,
      prefixMessages: i,
    }
  }
  return undefined
}

/** Diag phase for the estimate-vs-provider gap row (issue #193 step 0). */
export const CONTEXT_ESTIMATE_GAP_PHASE = 'context.estimate_gap'

/**
 * Append ONE `context.estimate_gap` row for this run (issue #193 step 0).
 * `append` is the seat's diag sink (`appendDiag` / `workerAppendDiag`), so this
 * module stays free of electron/fs. Diag-only: it never reaches user copy and
 * never feeds a decision — it is the evidence that step 4's weighting holds (or
 * does not) on a real zh session.
 */
export function appendEstimateGapDiag(
  append: (entry: Record<string, unknown>) => void,
  session: { messages?: readonly unknown[] } | null | undefined,
  ids: { sessionId: string; runId: string },
): void {
  try {
    const messages = session?.messages
    if (!messages || messages.length === 0) return
    const gap = estimateGap(messages)
    if (!gap) return
    append({ phase: CONTEXT_ESTIMATE_GAP_PHASE, ...ids, ts: Date.now(), ...gap })
  } catch {
    /* diag must never break a run */
  }
}

function usageTotal(usage: Record<string, unknown>): number {
  const total = typeof usage.totalTokens === 'number' ? usage.totalTokens : 0
  if (total > 0) return total
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  return num(usage.input) + num(usage.output) + num(usage.cacheRead) + num(usage.cacheWrite)
}

/**
 * Port of pi's `estimateContextTokens(messages)`: last assistant usage + chars/4
 * estimate of everything after it (or a full estimate when there is no usage).
 */
export function estimateContextTokens(messages: readonly unknown[]): {
  tokens: number
  estimated: boolean
} {
  let lastUsageIndex = -1
  let usageTokens = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || typeof m !== 'object') continue
    const rec = m as Record<string, unknown>
    if (rec.role !== 'assistant') continue
    const usage = rec.usage
    if (!usage || typeof usage !== 'object') continue
    const stopReason = rec.stopReason
    if (stopReason === 'aborted' || stopReason === 'error') continue
    const total = usageTotal(usage as Record<string, unknown>)
    if (total > 0) {
      lastUsageIndex = i
      usageTokens = total
      break
    }
  }
  let trailing = 0
  for (let i = (lastUsageIndex === -1 ? 0 : lastUsageIndex + 1); i < messages.length; i++) {
    trailing += estimateMessageTokens(messages[i])
  }
  return { tokens: usageTokens + trailing, estimated: lastUsageIndex === -1 }
}

/**
 * Live gauge value for a session: pi's own accounting first, chars/4 fallback
 * when pi cannot answer (post-compaction / no usage yet). `undefined` when the
 * window itself is unknown — callers must not render a gauge then.
 */
export function readContextUsage(
  session: ContextUsageSession | null | undefined,
  opts?: { compacting?: boolean },
): ContextUsageValue | undefined {
  if (!session) return undefined
  let pi: ContextUsageLike | undefined
  try {
    pi = session.getContextUsage()
  } catch {
    pi = undefined
  }
  if (!pi || pi.contextWindow <= 0) return undefined
  const compacting = opts?.compacting ? { compacting: true } : {}
  if (pi.tokens !== null && Number.isFinite(pi.tokens)) {
    return {
      tokens: pi.tokens,
      contextWindow: pi.contextWindow,
      percent: pi.percent,
      ...compacting,
    }
  }
  const messages = session.messages
  if (!messages || messages.length === 0) {
    return { tokens: null, contextWindow: pi.contextWindow, percent: null, ...compacting }
  }
  const est = estimateContextTokens(messages)
  return {
    tokens: est.tokens,
    contextWindow: pi.contextWindow,
    percent: (est.tokens / pi.contextWindow) * 100,
    estimated: true,
    ...compacting,
  }
}

/** Read + emit one `context_usage` event (no-op when the window is unknown). */
export function emitContextUsage(
  emit: (event: AgentEvent) => void,
  sessionId: string,
  runId: string,
  session: ContextUsageSession | null | undefined,
  opts?: { compacting?: boolean },
): void {
  const contextUsage = readContextUsage(session, opts)
  if (!contextUsage) return
  emit({ sessionId, runId, kind: 'context_usage', ts: Date.now(), contextUsage })
}

/** True when `tokens` no longer fit `window` under pi's own threshold rule. */
export function exceedsWindow(
  tokens: number,
  window: number,
  reserve = COMPACTION_RESERVE_TOKENS,
): boolean {
  return window > 0 && tokens > window - reserve
}

/** Last assistant model recorded on a pi branch — the model that produced the
 *  context we may need to summarize. */
export function lastAssistantModelFromEntries(
  entries: readonly unknown[],
): { providerId: string; modelId: string } | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]
    if (!entry || typeof entry !== 'object') continue
    const rec = entry as Record<string, unknown>
    if (rec.type !== 'message') continue
    const message = rec.message
    if (!message || typeof message !== 'object') continue
    const m = message as Record<string, unknown>
    if (m.role !== 'assistant') continue
    const providerId = typeof m.provider === 'string' ? m.provider : ''
    const modelId = typeof m.model === 'string' ? m.model : ''
    if (providerId && modelId) return { providerId, modelId }
  }
  return null
}

export interface WindowDropSession<M> {
  model?: M | null
  getContextUsage(): ContextUsageLike | undefined
  /** pi's `AgentSession.messages` getter (post-compaction context). Optional so
   *  tests can pass a bare stub; when present it feeds the chars/4 fallback that
   *  covers the post-compaction `tokens: null` gap (see `readContextUsage`). */
  messages?: readonly unknown[]
  compact(customInstructions?: string): Promise<unknown>
  setModel(model: M): Promise<void>
}

/**
 * Token count for the shrink guard: pi's own number when it can answer, the
 * chars/4 estimate otherwise — exactly the "pi reports `tokens: null` right
 * after a compaction" gap `readContextUsage` documents. `null` only when
 * neither source can produce a number.
 */
function guardContextTokens<M>(session: WindowDropSession<M>): number | null {
  const usage = readContextUsage(session)
  if (usage && usage.tokens !== null && Number.isFinite(usage.tokens)) return usage.tokens
  const messages = session.messages
  if (!messages || messages.length === 0) return null
  return estimateContextTokens(messages).tokens
}

export interface CompactBeforeWindowDropResult {
  /** a compaction actually ran and succeeded. */
  compacted: boolean
  /** the (re-estimated) context now fits the target window. */
  fits: boolean
}

/**
 * Compress the context BEFORE switching to a model whose window no longer holds
 * it.
 *
 * pi's own overflow recovery summarizes with `session.model` — after the switch
 * that is the *small* model, so the single summarization request (pi sends the
 * whole discarded history in one call, no token budgeting) overflows again and
 * the run dies with `Context overflow recovery failed…`. Summarizing while the
 * outgoing model is still selected is the difference between recovery and a hard
 * failure.
 *
 * The pre-check reads the same pi-first / chars/4-fallback chain as the gauge:
 * right after a compaction pi answers `tokens: null` (no assistant usage after
 * the compaction boundary, 0.80.10 `agent-session.js:2522-2546`), and the
 * just-compacted context (~summary + `keepRecentTokens`) is precisely what a
 * "switch to a smaller model" user action must still be measured, otherwise the
 * guard silently no-ops and the switch dies with `E_MODEL_ERROR`.
 *
 * Contract: leaves the session on `target` (it switches back when it had to
 * borrow another model for the summary). No-op when the context already fits, or
 * when no candidate window can hold it (pi's own path is then no worse).
 *
 * @returns `{ compacted, fits }` — `compacted` = a successful `session.compact()`
 *   ran; `fits` = the post-compaction estimate holds the target window (false on
 *   any path where that could not be established, including "nothing to do
 *   because no count and no candidate"). Callers that only care whether a
 *   compaction happened use `.compacted`; on `compacted && !fits` a diagnostic
 *   has already been logged and the caller may surface a warning.
 * @param candidates models allowed to produce the summary, best first (usually
 *   `[session.model, <model from the transcript>]`) — resolved by the caller.
 */
export async function compactBeforeWindowDrop<M extends {
  provider: string
  id: string
  contextWindow?: number
}>(
  session: WindowDropSession<M>,
  target: M,
  candidates: ReadonlyArray<M | null | undefined>,
  hooks?: { onCompactingChange?: (busy: boolean) => void },
): Promise<CompactBeforeWindowDropResult> {
  const window = target.contextWindow ?? 0
  const before = guardContextTokens(session)
  if (before === null || !exceedsWindow(before, window)) {
    // Nothing to compact: either it fits, or no source could count it (never
    // guess — pi's own path is no worse and we must not switch models blind).
    return { compacted: false, fits: before !== null && !exceedsWindow(before, window) }
  }

  const summarizer = candidates.find(
    (c): c is M => !!c && c !== target && !exceedsWindow(before, c.contextWindow ?? 0),
  )
  if (!summarizer || session.model === undefined) return { compacted: false, fits: false }

  hooks?.onCompactingChange?.(true)
  let compacted = false
  try {
    if (session.model !== summarizer) await session.setModel(summarizer)
    await session.compact()
    compacted = true
  } catch {
    // best effort — pi's own overflow recovery still runs after the switch
    compacted = false
  } finally {
    hooks?.onCompactingChange?.(false)
  }
  // Always leave the session on the model the caller asked for (a failed
  // compaction must not strand it on the borrowed summarizer).
  try {
    if (session.model !== target) await session.setModel(target)
  } catch {
    /* caller's own setModel will surface a real auth error */
  }
  if (!compacted) return { compacted: false, fits: false }
  // pi is back to `tokens: null` after the compaction, so re-measure through the
  // same estimate chain (summary + kept original messages).
  const after = guardContextTokens(session)
  const fits = after !== null && !exceedsWindow(after, window)
  // Warn only when the compaction DEMONSTRABLY shrank the estimate and the result
  // still cannot hold the target window. An unchanged estimate is not evidence of
  // a failed compaction: verbatim mode keeps `keepRecentTokens` of original
  // history, and the chars/4 estimate still counts the kept assistant usage from
  // before the boundary — so `after ≈ before` fires on every successful
  // pre-switch compaction (real-machine replay: 54399 before → 54399 after on a
  // compaction that did append its entry). That is log noise, not a failure.
  if (!fits && before !== null && after !== null && after < before) {
    console.warn(
      `[contextUsage] compaction before window drop left the context over the target ` +
        `window (${target.provider}/${target.id}): ~${after} tokens (was ~${before}), ` +
        `${window} window (usable ${window - COMPACTION_RESERVE_TOKENS})`,
    )
  }
  return { compacted: true, fits }
}
