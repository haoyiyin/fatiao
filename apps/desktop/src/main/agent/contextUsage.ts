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

function contentChars(content: unknown): number {
  if (typeof content === 'string') return content.length
  if (!Array.isArray(content)) return 0
  let chars = 0
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const b = block as Record<string, unknown>
    if (b.type === 'text' && typeof b.text === 'string') chars += b.text.length
    else if (b.type === 'image') chars += ESTIMATED_IMAGE_CHARS
  }
  return chars
}

/** Port of pi's `estimateTokens(message)`. */
export function estimateMessageTokens(message: unknown): number {
  if (!message || typeof message !== 'object') return 0
  const m = message as Record<string, unknown>
  let chars = 0
  switch (m.role) {
    case 'user':
    case 'custom':
    case 'toolResult':
      return Math.ceil(contentChars(m.content) / 4)
    case 'assistant': {
      const blocks = Array.isArray(m.content) ? (m.content as unknown[]) : []
      for (const block of blocks) {
        if (!block || typeof block !== 'object') continue
        const b = block as Record<string, unknown>
        if (b.type === 'text' && typeof b.text === 'string') chars += b.text.length
        else if (b.type === 'thinking' && typeof b.thinking === 'string') chars += b.thinking.length
        else if (b.type === 'toolCall') {
          chars += String(b.name ?? '').length
          try {
            chars += JSON.stringify(b.arguments ?? {}).length
          } catch {
            /* circular args — skip */
          }
        }
      }
      return Math.ceil(chars / 4)
    }
    case 'bashExecution':
      return Math.ceil((String(m.command ?? '').length + String(m.output ?? '').length) / 4)
    default:
      return 0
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
  compact(customInstructions?: string): Promise<unknown>
  setModel(model: M): Promise<void>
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
 * Contract: leaves the session on `target` (it switches back when it had to
 * borrow another model for the summary). No-op when the context already fits, or
 * when no candidate window can hold it (pi's own path is then no worse).
 *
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
): Promise<boolean> {
  let tokens: number | null = null
  try {
    tokens = session.getContextUsage()?.tokens ?? null
  } catch {
    return false
  }
  if (tokens === null || !exceedsWindow(tokens, target.contextWindow ?? 0)) return false

  const summarizer = candidates.find(
    (c): c is M => !!c && c !== target && !exceedsWindow(tokens as number, c.contextWindow ?? 0),
  )
  if (!summarizer || session.model === undefined) return false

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
  return compacted
}
