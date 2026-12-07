/**
 * Pure helper for thinking display mode, duration formatting, and active reader latch.
 * 
 * Streaming vs completed:
 * - streaming = liveStream && !hasContent (actively receiving thinking before text/completion)
 * - While streaming: compact 5-line viewport with max-height: 7.5em, edge fade, stick-to-bottom + unlock
 * - Once finished (!streaming) AND expanded (!collapsed): full natural flow (NO max-height cap, NO overflow-y scrollbar, NO fade masks), ALWAYS starts at line 1!
 * - Transitioning from streaming→finished while kept open: do NOT jump to bottom; keep natural readable top/position.
 * 
 * Active reader latch:
 * - Track which message IDs have active readers (user detached mid-stream)
 * - Completion skips auto-collapse when active reader exists
 */

const ACTIVE_READER_STORE = new Map<string, boolean>()

export function setThinkingActiveReader(messageId: string, reading: boolean): void {
  if (reading) {
    ACTIVE_READER_STORE.set(messageId, true)
  } else {
    ACTIVE_READER_STORE.delete(messageId)
  }
}

export function isThinkingActiveReader(messageId: string): boolean {
  return ACTIVE_READER_STORE.get(messageId) === true
}

export function clearThinkingActiveReader(messageId: string): void {
  ACTIVE_READER_STORE.delete(messageId)
}

/** Format thinking duration in seconds or minutes+seconds. Clamps negative/NaN, rounds total seconds before split to prevent "1m 60s". */
export function formatThinkingDurationSeconds(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return ''
  const s = Math.max(1, Math.round(ms / 1000))
  if (s < 60) {
    return `${s}s`
  }
  const m = Math.floor(s / 60)
  const r = s % 60
  return `${m}m ${r}s`
}

/**
 * Determine if thinking is currently streaming (compact viewport).
 * streaming = actively receiving thinking deltas before any text content appears.
 */
export function isThinkingStreaming(liveStream: boolean, hasContent: boolean): boolean {
  return liveStream && !hasContent
}
