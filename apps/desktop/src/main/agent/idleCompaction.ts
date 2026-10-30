/**
 * Idle pre-emptive context compaction — the DECISION half (issue #202, rung 1).
 *
 * Why this exists: pi only compacts when a prompt would overflow (`prompt()` →
 * `_checkCompaction`) or when a run settles over the threshold. A session that
 * sits idle after a long run therefore carries a nearly-full window until the
 * user's NEXT send overflows — and that user-visible cost lands on the send.
 * This module owns the "should we compact now, while nobody is waiting?" answer
 * plus the timer that runs it; the seats (in-process `piSession.ts` and the
 * sandbox `agentWorker.ts`) only arm and cancel it.
 *
 * Two rules shape the whole file:
 *  - **The decision is pure.** `shouldIdleCompact` reads a plain facts record and
 *    returns a boolean. It is total (garbage in → `false`, never a throw) so a
 *    broken fact source can only cost a skipped pass, never a broken run.
 *  - **Arming time facts are never trusted.** `armIdleCompaction` only sets a
 *    timer; when it fires the pass re-reads the session and the run registry and
 *    re-runs the decision. A run that started in between therefore cannot be
 *    stepped on.
 *
 * No pi import, no electron import: the selfcheck drives this file under plain
 * node (`node --import tsx`) with a fake session, and the sandbox worker bundle
 * can pull it in without dragging pi into the worker's module graph.
 */

/** Diag phase for one idle-compaction attempt (agent diag log only — no user copy). */
export const IDLE_COMPACT_PHASE = 'context.idle_compact'

/** Default idle delay: long enough that a user who is still reading never pays
 *  for it, short enough that the next send finds a compact context. */
export const DEFAULT_IDLE_COMPACT_MS = 45_000

/** Share of the window that makes an idle pass worth starting. */
export const IDLE_COMPACT_THRESHOLD_FRACTION = 0.6

/**
 * Anti-thrash rule: a re-arm only fires when the context has grown by MORE than
 * this ratio since the last attempt. pi's `keepRecentTokens` residue can sit at
 * the same size run after run, so without this a small window would summarise on
 * every idle beat forever.
 */
export const IDLE_COMPACT_MEMO_GROWTH = 0.05

/** Env var read by `idleCompactDelayMs()` when it is called without an argument. */
export const IDLE_COMPACT_DELAY_ENV = 'FATIAO_IDLE_COMPACT_MS'

/** Env var read by `idleCompactThresholdFraction()` (test/lane hook, like the delay one). */
export const IDLE_COMPACT_THRESHOLD_ENV = 'FATIAO_IDLE_COMPACT_THRESHOLD'

/**
 * Idle delay in ms. `raw` (the env value, or a test/dev override) wins; anything
 * missing, unparsable, non-finite or `<= 0` falls back to
 * `DEFAULT_IDLE_COMPACT_MS` — a bad override must never schedule a 0 ms pass or
 * a `NaN` timer.
 */
export function idleCompactDelayMs(raw?: string | undefined): number {
  let value: unknown = raw
  if (value === undefined) {
    try {
      value = typeof process === 'undefined' ? undefined : process.env[IDLE_COMPACT_DELAY_ENV]
    } catch {
      value = undefined
    }
  }
  if (typeof value !== 'string') return DEFAULT_IDLE_COMPACT_MS
  const text = value.trim()
  if (text === '') return DEFAULT_IDLE_COMPACT_MS
  const parsed = Number(text)
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_IDLE_COMPACT_MS
  return parsed
}

/**
 * Threshold fraction for a pass. `raw` (the env value, or a test/lane override)
 * wins; anything missing, unparsable, non-finite or outside `(0, 1]` falls back
 * to `IDLE_COMPACT_THRESHOLD_FRACTION` — a bad override must never make every
 * settle compact (0) or never compact (>1).
 */
export function idleCompactThresholdFraction(raw?: string | undefined): number {
  let value: unknown = raw
  if (value === undefined) {
    try {
      value = typeof process === 'undefined' ? undefined : process.env[IDLE_COMPACT_THRESHOLD_ENV]
    } catch {
      value = undefined
    }
  }
  if (typeof value !== 'string') return IDLE_COMPACT_THRESHOLD_FRACTION
  const text = value.trim()
  if (text === '') return IDLE_COMPACT_THRESHOLD_FRACTION
  const parsed = Number(text)
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1) return IDLE_COMPACT_THRESHOLD_FRACTION
  return parsed
}

/** Everything the decision reads. Plain data: no session, no clock. */
export interface IdleCompactFacts {
  tokens: number | null
  window: number
  /** omitted → derived from tokens/window; null when either is unknown */
  percent?: number | null
  running: boolean
  streaming: boolean
  pending: number
  compacting: boolean
  thresholdFraction?: number
}

/** `number` when finite, else `null` (NaN/Infinity/strings are "unknown"). */
function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * Threshold as a percentage. The `* 100` is rounded to 6 decimals because the
 * naive product is not exact for every fraction (`0.7 * 100` is
 * `70.00000000000001`), and a percent that lands exactly on the threshold must
 * not fail the `>=` by one ulp.
 */
function thresholdPercentOf(f: IdleCompactFacts): number {
  const raw = finiteNumber(f.thresholdFraction)
  const fraction = raw !== null && raw > 0 ? raw : IDLE_COMPACT_THRESHOLD_FRACTION
  return Math.round(fraction * 100 * 1e6) / 1e6
}

/** The percent the decision actually compares: caller's value when supplied. */
function resolvePercent(f: IdleCompactFacts): number | null {
  if (f.percent !== undefined) return finiteNumber(f.percent)
  const tokens = finiteNumber(f.tokens)
  const window = finiteNumber(f.window)
  if (tokens === null || window === null || window <= 0) return null
  return (tokens / window) * 100
}

/**
 * The decision. Pure, total, never throws.
 *
 * `false` when ANY of: a run is live (`running`), a response is streaming, a
 * message is queued (`pending > 0`), a compaction is already in flight,
 * `tokens === null` (nothing measured yet), `window <= 0` (no window known).
 * Otherwise `percent >= thresholdFraction * 100`.
 *
 * Defensive details, all one-way (they can only skip a pass):
 *  - a non-finite `pending` counts as 0 — the run registry answers a number and
 *    0 means "nothing queued"; this is not a guess about the session state.
 *  - a non-finite `tokens` is treated like `null`, a non-finite `window` like 0.
 *  - `percent: null` is a real answer ("the caller could not compute it") and it
 *    is `false`, never a fallback to the derived value.
 */
export function shouldIdleCompact(f: IdleCompactFacts): boolean {
  try {
    if (!f || typeof f !== 'object') return false
    if (f.running || f.streaming || f.compacting) return false
    const pending = finiteNumber(f.pending)
    if (pending !== null && pending > 0) return false
    const tokens = finiteNumber(f.tokens)
    const window = finiteNumber(f.window)
    if (tokens === null || window === null || window <= 0) return false
    const percent = resolvePercent(f)
    if (percent === null) return false
    return percent >= thresholdPercentOf(f)
  } catch {
    return false
  }
}

/** Minimal `AgentSession` surface — structural so no pi type is imported. */
export interface IdleCompactSession {
  isStreaming: boolean
  pendingMessageCount: number
  isCompacting: boolean
  getContextUsage(): { tokens: number | null; contextWindow: number; percent: number | null } | undefined
  compact(): Promise<unknown>
}

/** The single call a seat makes to cancel a pass (both pi and our fake satisfy it). */
export interface IdleCompactAbortable {
  abortCompaction(): void
}

/** What a seat must hand to `armIdleCompaction` — live readers, not snapshots. */
export interface IdleCompactDeps<S extends IdleCompactSession> {
  getSession(): S | null
  isRunning(): boolean
  /** default `idleCompactDelayMs()` */
  delayMs?: number
  onDiag?(row: Record<string, unknown>): void
  /** after a successful pass; the caller emits a fresh, run-less gauge */
  onDone?(): void
}

/** Timers pending per key. One pass per key is the whole idempotency contract. */
const armedTimers = new Map<string, ReturnType<typeof setTimeout>>()

/**
 * The pass currently running per key. Needed because aborting a compaction is
 * ASYNC in effect even though `abortCompaction()` returns synchronously: pi's
 * `compact()` has already called `_disconnectFromAgent()`, so its own event
 * subscription is detached until the summarisation request rejects and its
 * `finally` reconnects. Sending a prompt inside that window still reaches the
 * model, but every event (and therefore the transcript write, which happens in
 * pi's `_handleAgentEvent`) is dropped — measured as a send that produced no
 * reply at all. A seat must be able to wait for the unwind.
 */
const inFlightPasses = new Map<string, Promise<void>>()

/**
 * Tokens the last attempt ran at, per key (the anti-thrash memo). Written when an
 * attempt STARTS — a failed compaction also costs a summarisation round-trip, so
 * it must count as "we already tried at this size".
 */
const attemptTokens = new Map<string, number>()

/** Session from the caller's reader; a throwing reader is "no session". */
function safeSession<S extends IdleCompactSession>(deps: IdleCompactDeps<S>): S | null {
  try {
    return deps.getSession() ?? null
  } catch {
    return null
  }
}

function safeUsage(session: IdleCompactSession | null): {
  tokens: number | null
  window: number
} | null {
  if (!session) return null
  try {
    const usage = session.getContextUsage()
    if (!usage) return null
    return { tokens: finiteNumber(usage.tokens), window: finiteNumber(usage.contextWindow) ?? 0 }
  } catch {
    return null
  }
}

/** A throwing `isRunning` counts as "a run may be live" — the safe side. */
function safeIsRunning<S extends IdleCompactSession>(deps: IdleCompactDeps<S>): boolean {
  try {
    return deps.isRunning() === true
  } catch {
    return true
  }
}

/** True when `tokens` has not grown past the memo's growth allowance. */
function memoBlocks(key: string, tokens: number | null): boolean {
  if (tokens === null) return false
  const last = attemptTokens.get(key)
  if (last === undefined) return false
  return tokens <= last * (1 + IDLE_COMPACT_MEMO_GROWTH)
}

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message
  const text = typeof err === 'string' ? err : String(err)
  return text || 'unknown'
}

/**
 * Schedule ONE idle pass for `key` (at most one at a time).
 *
 * Idempotent per key: arming twice replaces nothing — the first timer stands, so
 * two settles in a row cannot stack two summarisations. Also refuses to arm when
 * the context has not grown past the anti-thrash memo (see
 * `IDLE_COMPACT_MEMO_GROWTH`); the next settle re-arms, so nothing is lost.
 *
 * Never throws: a broken deps object can only mean "no pass".
 */
export function armIdleCompaction<S extends IdleCompactSession>(
  key: string,
  deps: IdleCompactDeps<S>,
): void {
  try {
    if (typeof key !== 'string' || key === '') return
    if (!deps || typeof deps !== 'object') return
    if (armedTimers.has(key)) return
    const tokensNow = safeUsage(safeSession(deps))?.tokens ?? null
    if (memoBlocks(key, tokensNow)) return
    const requested = finiteNumber(deps.delayMs)
    const delay = Math.max(0, requested ?? idleCompactDelayMs())
    const timer = setTimeout(() => {
      // Fire-and-forget: the pass swallows everything. `deps` carries live
      // readers, so nothing below is a snapshot taken at arming time.
      const pass = runIdlePass(key, deps).finally(() => {
        // Only clear if THIS pass still owns the slot: a cancel + re-arm in
        // between must not have its own handle wiped by a straggler.
        if (inFlightPasses.get(key) === pass) inFlightPasses.delete(key)
      })
      inFlightPasses.set(key, pass)
    }, delay)
    // A pending idle pass must never hold the process open.
    if (typeof timer.unref === 'function') timer.unref()
    armedTimers.set(key, timer)
  } catch {
    /* arming must never break a run */
  }
}

/**
 * Cancel a scheduled pass and forget the key (call at run start). The anti-thrash
 * memo SURVIVES by default — that is what stops the same size from being
 * summarised again on the next idle beat. Pass `{ forgetMemo: true }` when the
 * caller knows the context really changed (a new user turn).
 */
export function cancelIdleCompaction(key: string, opts?: { forgetMemo?: boolean }): void {
  try {
    const timer = armedTimers.get(key)
    if (timer !== undefined) {
      clearTimeout(timer)
      armedTimers.delete(key)
    }
  } catch {
    /* a lost timer handle is not worth a throw */
  }
  if (opts?.forgetMemo === true) {
    try {
      attemptTokens.delete(key)
    } catch {
      /* ignore */
    }
  }
}

/** Test/diag hook: is a pass scheduled for this key? */
export function idleCompactionArmed(key: string): boolean {
  return armedTimers.has(key)
}

/**
 * True when a pass for `key` is currently in flight.
 */
export function idleCompactionRunning(key: string): boolean {
  return inFlightPasses.has(key)
}

/**
 * How often a seat re-issues the abort while a pass is unwinding.
 *
 * `abortCompaction()` only takes effect once pi has PUBLISHED its abort
 * controller, which happens after `await this.abort()` inside `compact()` — the
 * same window in which `isCompacting` is still false. A single call inside that
 * window is a silent no-op and the whole summary then runs to completion, so the
 * seat would wait out a pass it meant to cancel. Knocking repeatedly (≤ 20 times
 * inside the cap) cancels it as soon as pi is able to.
 */
export const IDLE_COMPACT_ABORT_RETRY_MS = 50

/**
 * Cap on how long a seat will wait for an aborted pass to unwind.
 *
 * The wait exists so a prompt does not land inside pi's
 * `compact()`-disconnected window, but it must never become a hang: pi's
 * summarisation request has no timeout of its own, so a stuck summary would
 * otherwise block every send on that session forever — the exact opposite of
 * rung 2. 5 s is far longer than a cancelled fetch takes to unwind (measured:
 * sub-10 ms) and short enough that a pathological pass still degrades into one
 * dropped turn instead of a frozen composer.
 */
export const IDLE_COMPACT_UNWIND_CAP_MS = 5_000

/**
 * Abort the in-flight pass for `key` (if any) and wait for it to unwind. This is
 * THE pre-send contract for both seats (issue #202 rung 2).
 *
 * Why it is not just two statements:
 *  - `abortCompaction()` is a silent no-op until pi publishes its abort
 *    controller, which happens after `await this.abort()` INSIDE `compact()` —
 *    the same window in which `isCompacting` is still false. One call in that
 *    window lets the whole summary run, so the seat waits out a pass it meant to
 *    cancel. Hence the repeated knock until the pass is gone.
 *  - The wait must be bounded (`IDLE_COMPACT_UNWIND_CAP_MS`): pi's summarisation
 *    has no timeout of its own, and an unbounded wait would hang every send.
 *
 * Never throws, and a no-op when nothing is in flight (the normal path). An
 * aborted summary writes NOTHING to the transcript — pi appends the compaction
 * entry only AFTER the summary returns — so the send proceeds on the un-compacted
 * context and the request-time slim absorbs the overflow.
 */
export async function abortIdleCompactionAndWait(
  key: string,
  session: IdleCompactAbortable | null | undefined,
): Promise<void> {
  if (!idleCompactionRunning(key)) return
  const knock = (): void => {
    try {
      session?.abortCompaction()
    } catch {
      /* a throwing abort must never break the send */
    }
  }
  knock()
  const timer = setInterval(knock, IDLE_COMPACT_ABORT_RETRY_MS)
  if (typeof timer.unref === 'function') timer.unref()
  try {
    await whenIdleCompactionSettled(key)
  } finally {
    clearInterval(timer)
  }
}

/**
 * Resolves when the idle pass for `key` has fully unwound. MUST be awaited by a
 * seat that aborted an in-flight pass before sending: `session.abortCompaction()`
 * returns before pi's `compact()` reaches its `finally`, and pi keeps its own
 * agent subscription DETACHED for that whole window (`compact()` →
 * `_disconnectFromAgent()`), so a prompt sent inside it loses every event —
 * including the transcript write.
 *
 * Bounded by `capMs` (default `IDLE_COMPACT_UNWIND_CAP_MS`) and never rejects, so
 * a pass that refuses to settle can only cost this one send, never the UI. With
 * no pass in flight it resolves immediately, so the normal path costs nothing.
 */
export function whenIdleCompactionSettled(
  key: string,
  capMs: number = IDLE_COMPACT_UNWIND_CAP_MS,
): Promise<void> {
  const pass = inFlightPasses.get(key)
  if (pass === undefined) return Promise.resolve()
  const settled = pass.then(
    () => undefined,
    () => undefined,
  )
  const cap = finiteNumber(capMs)
  if (cap === null || cap <= 0) return settled
  return new Promise<void>((resolve) => {
    // NOT unref'd: an unref'd timer lets the loop drain and the awaiting seat then
    // never resumes. The wait is bounded by `cap` anyway, so it cannot hold the
    // process longer than that.
    const timer = setTimeout(resolve, cap)
    void settled.then(() => {
      clearTimeout(timer)
      resolve()
    })
  })
}

/**
 * One idle pass. Re-reads EVERYTHING (session, run state, fresh context usage)
 * because the facts at arming time are stale by construction, then decides.
 * A failed re-check drops silently — no diag row, no retry; the next run's
 * settle re-arms, which is the only retry policy we want.
 */
async function runIdlePass<S extends IdleCompactSession>(
  key: string,
  deps: IdleCompactDeps<S>,
): Promise<void> {
  armedTimers.delete(key)
  const session = safeSession(deps)
  if (!session) return
  const usage = safeUsage(session)
  if (!usage) return
  // `percent` is deliberately not supplied: the decision derives it from the
  // same tokens/window pair this pass reports, so the diag row and the decision
  // can never disagree.
  const facts: IdleCompactFacts = {
    tokens: usage.tokens,
    window: usage.window,
    // Resolved per pass, not at module load: a lane/test override
    // (`FATIAO_IDLE_COMPACT_THRESHOLD`) must take effect without a restart.
    thresholdFraction: idleCompactThresholdFraction(),
    running: safeIsRunning(deps),
    streaming: session.isStreaming === true,
    pending: finiteNumber(session.pendingMessageCount) ?? 0,
    compacting: session.isCompacting === true,
  }
  if (!shouldIdleCompact(facts)) return
  if (memoBlocks(key, usage.tokens)) return
  const tokensBefore = usage.tokens
  // Record the attempt before awaiting: an in-flight or failed pass must still
  // count against the memo, otherwise a residue-sized window loops.
  if (tokensBefore !== null) attemptTokens.set(key, tokensBefore)
  let ok = false
  let error: string | undefined
  try {
    await session.compact()
    ok = true
  } catch (err) {
    ok = false
    error = errorMessage(err)
  }
  const row: Record<string, unknown> = {
    phase: IDLE_COMPACT_PHASE,
    key,
    ok,
    tokensBefore,
    window: usage.window,
    percent: resolvePercent(facts),
  }
  if (!ok) row.error = error ?? 'unknown'
  try {
    deps.onDiag?.(row)
  } catch {
    /* diag must never break a pass */
  }
  if (ok) {
    try {
      deps.onDone?.()
    } catch {
      /* the caller's gauge emit is best effort */
    }
  }
}
