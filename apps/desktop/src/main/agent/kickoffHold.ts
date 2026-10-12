/**
 * Kickoff-window hold policy for sandboxed follow-up sends (QA10 W2-A).
 *
 * Why this exists: the per-session submit gate releases as soon as the run is
 * registered (`beginRun`), but the sandboxed worker only calls
 * `session.prompt` some seconds later on slow boxes. A follow-up send that
 * lands inside that window is rejected by the worker with
 * `'no-session'` (no `activeSession` yet) or `'idle'` (session exists but
 * `session.isStreaming` is still false — agentWorker.ts ~1532), and the old
 * fixed `12 × 250ms` budget on `'no-session'` only expired and let the send
 * fall through to the host FIFO, where it executed as a SEPARATE run instead
 * of joining the live run's native queue (no QueueStrip entry, no in-run
 * consumption).
 *
 * The decision logic lives here as pure functions (no electron, no timers, no
 * registry) so `agentIpc.kickoffHold.selfcheck.mjs` can drive it directly.
 */

/** Hard wall-clock budget for holding a send inside the kickoff window. */
export const KICKOFF_DEADLINE_MS = 20_000
/** First tick — matches the historical 250ms poll so a healthy box is unchanged. */
export const KICKOFF_TICK_MS = 250
/** Upper bound for a single tick once the ramp engages. */
export const KICKOFF_BACKOFF_CAP_MS = 1_000
/** Number of polls that stay on the flat 250ms tick (~2s of fast polling). */
export const KICKOFF_FLAT_TICKS = 8
/** After the flat phase the tick grows by one 250ms step every N polls. */
export const KICKOFF_RAMP_EVERY = 8
/** Belt-and-braces poll count cap; the wall-clock deadline always wins first. */
export const KICKOFF_MAX_ATTEMPTS = 80

/**
 * Reasons that mean "the native queue is not reachable YET" — worth another
 * poll while the run is still live. `'full'` (queue at capacity) and `'ok'`
 * are terminal; anything else the worker answers is terminal too.
 */
export const RETRYABLE_KICKOFF_REASONS: ReadonlySet<string> = new Set([
  'no-session',
  'idle',
  'no-worker',
])

export function isRetryableKickoffReason(reason: string | null | undefined): boolean {
  return typeof reason === 'string' && RETRYABLE_KICKOFF_REASONS.has(reason)
}

export interface KickoffWaitInput {
  /** Current wall clock (Date.now()). */
  now: number
  /** Absolute deadline (start + KICKOFF_DEADLINE_MS). */
  deadlineMs: number
  /** Zero-based index of the retry already performed. */
  attempt: number
  /** Reason of the LAST failed attempt ('ok' is used for a success). */
  lastReason: string
  /** runRegistry.isRunning(sessionId) — the run must still be live. */
  isRunning: boolean
}

/**
 * Should we keep holding the send in the kickoff retry loop?
 *
 * Stops immediately on: run ended (the outer FIFO is then the CORRECT path),
 * a terminal reason (`'full'`, `'ok'`, unknown), the wall-clock deadline, or
 * the poll-count cap.
 */
export function shouldKeepWaitingKickoff(input: KickoffWaitInput): boolean {
  if (!input.isRunning) return false
  if (!isRetryableKickoffReason(input.lastReason)) return false
  if (!(input.now < input.deadlineMs)) return false
  if (input.attempt >= KICKOFF_MAX_ATTEMPTS) return false
  return true
}

/**
 * Tick length before poll #`attempt`. Flat 250ms for the first
 * `KICKOFF_FLAT_TICKS` polls (the kickoff window usually closes in a couple of
 * seconds and we want it caught fast), then one extra 250ms step every
 * `KICKOFF_RAMP_EVERY` polls, capped at `KICKOFF_BACKOFF_CAP_MS` — so a 20s
 * budget still yields ~30 polls. Never below the historical 250ms tick.
 */
export function kickoffBackoffMs(attempt: number): number {
  const a = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0
  if (a < KICKOFF_FLAT_TICKS) return KICKOFF_TICK_MS
  const step = Math.ceil((a - KICKOFF_FLAT_TICKS + 1) / KICKOFF_RAMP_EVERY)
  return Math.min(KICKOFF_TICK_MS * (1 + step), KICKOFF_BACKOFF_CAP_MS)
}

export type KickoffOutcome = 'native' | 'fallback-timeout' | 'fallback-wrong-reason'

export interface KickoffOutcomeInput {
  /** Wall-clock ms spent in the retry loop (0 when it never ran). */
  waitedMs: number
  /** Final reason of the sandbox follow-up ('ok' when it was accepted). */
  lastReason: string
  /** The run had already ended when we gave up → FIFO is the correct path. */
  runEnded: boolean
}

/**
 * Classify why the send ended where it did, so the silent fall-through becomes
 * observable:
 * - `native`                → the worker accepted it into the live run queue.
 * - `fallback-timeout`      → the run was STILL live, the reason was still a
 *                             retryable one and the 20s budget ran out. This is
 *                             the anomaly worth a console.warn.
 * - `fallback-wrong-reason` → any other fall-through (terminal/unknown reason,
 *                             or the run genuinely ended) — FIFO was correct.
 */
export function classifyKickoffOutcome(input: KickoffOutcomeInput): KickoffOutcome {
  if (input.lastReason === 'ok') return 'native'
  const budgetSpent = input.waitedMs >= KICKOFF_DEADLINE_MS
  if (!input.runEnded && budgetSpent && isRetryableKickoffReason(input.lastReason)) {
    return 'fallback-timeout'
  }
  return 'fallback-wrong-reason'
}
