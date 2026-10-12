/**
 * W2-A kickoffHold selfcheck — run:
 *   node apps/desktop/src/main/agentIpc.kickoffHold.selfcheck.mjs
 *
 * Plain node, NO electron import. Drives the pure decision helpers in
 * `agent/kickoffHold.ts` (the retry-loop policy extracted out of
 * `agentIpc.ts submitGoal`) plus a deterministic virtual-clock simulation of the
 * loop, and pins the source-level wiring in agentIpc.ts.
 *
 * Evidence being defended (parent probes/arm-r2/a5g.mjs): a follow-up sent ~4.5s
 * into a sandboxed run was rejected with 'no-session' then 'idle' (worker's
 * activeSession exists but session.isStreaming is still false), the old
 * `12 × 250ms / no-session only` budget gave up, and the send fell through to
 * the host FIFO where it ran as a SEPARATE run (beginRun ×2, 35.9s apart) —
 * silently.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  KICKOFF_DEADLINE_MS,
  KICKOFF_TICK_MS,
  KICKOFF_BACKOFF_CAP_MS,
  KICKOFF_FLAT_TICKS,
  KICKOFF_MAX_ATTEMPTS,
  shouldKeepWaitingKickoff,
  kickoffBackoffMs,
  classifyKickoffOutcome,
  isRetryableKickoffReason,
} from './agent/kickoffHold.ts'

const here = dirname(fileURLToPath(import.meta.url))

let failures = 0
function assert(cond, label) {
  if (!cond) {
    failures++
    console.error('FAIL:', label)
    return
  }
  console.log('PASS:', label)
}

// ---------------------------------------------------------------------------
// (1) 'no-session' + isRunning=true keeps waiting until the deadline
// ---------------------------------------------------------------------------
{
  const base = { deadlineMs: KICKOFF_DEADLINE_MS, isRunning: true }
  assert(
    shouldKeepWaitingKickoff({ ...base, now: 0, attempt: 0, lastReason: 'no-session' }) === true,
    '1a: no-session + live run keeps waiting at t=0',
  )
  let allTrue = true
  for (let t = 0; t < KICKOFF_DEADLINE_MS; t += 250) {
    if (!shouldKeepWaitingKickoff({ ...base, now: t, attempt: t / 250, lastReason: 'no-session' })) allTrue = false
  }
  assert(allTrue, `1b: no-session keeps waiting for every tick up to ${KICKOFF_DEADLINE_MS}ms`)
  assert(
    shouldKeepWaitingKickoff({ ...base, now: KICKOFF_DEADLINE_MS, attempt: 0, lastReason: 'no-session' }) === false,
    '1c: at the deadline it stops (3)',
  )
  assert(
    shouldKeepWaitingKickoff({ ...base, now: KICKOFF_DEADLINE_MS + 1, attempt: 0, lastReason: 'no-session' }) === false,
    '1d: past the deadline it stops',
  )
  assert(
    shouldKeepWaitingKickoff({ ...base, now: 0, attempt: KICKOFF_MAX_ATTEMPTS, lastReason: 'no-session' }) === false,
    '1e: poll-count cap stops it (belt and braces)',
  )
}

// 'idle' / 'no-worker' are kickoff-window symptoms too — the a5g repro died here.
{
  const base = { deadlineMs: KICKOFF_DEADLINE_MS, isRunning: true, now: 500, attempt: 2 }
  assert(shouldKeepWaitingKickoff({ ...base, lastReason: 'idle' }) === true, '1f: idle + live run keeps waiting')
  assert(shouldKeepWaitingKickoff({ ...base, lastReason: 'no-worker' }) === true, '1g: no-worker + live run keeps waiting')
  assert(
    shouldKeepWaitingKickoff({ ...base, lastReason: 'no-session', isRunning: false }) === false,
    '1h: run ended → stop immediately (outer FIFO is correct)',
  )
  assert(
    shouldKeepWaitingKickoff({ ...base, lastReason: 'idle', isRunning: false }) === false,
    '1i: run ended beats a retryable reason',
  )
}

// ---------------------------------------------------------------------------
// (2) terminal reasons stop immediately
// ---------------------------------------------------------------------------
{
  const base = { deadlineMs: KICKOFF_DEADLINE_MS, isRunning: true, now: 0, attempt: 0 }
  assert(shouldKeepWaitingKickoff({ ...base, lastReason: 'full' }) === false, '2a: full stops immediately')
  assert(shouldKeepWaitingKickoff({ ...base, lastReason: 'ok' }) === false, '2b: ok (accepted) stops')
  assert(shouldKeepWaitingKickoff({ ...base, lastReason: 'unknown' }) === false, '2c: unknown reason stops')
  assert(shouldKeepWaitingKickoff({ ...base, lastReason: '' }) === false, '2d: empty reason stops')
  assert(shouldKeepWaitingKickoff({ ...base, lastReason: 'not-found' }) === false, '2e: foreign reason stops')
  assert(isRetryableKickoffReason('no-session') && isRetryableKickoffReason('idle') && isRetryableKickoffReason('no-worker'), '2f: retryable set is exactly no-session/idle/no-worker')
  assert(!isRetryableKickoffReason('full') && !isRetryableKickoffReason('ok') && !isRetryableKickoffReason(undefined), '2g: full/ok/undefined are not retryable')
}

// ---------------------------------------------------------------------------
// (4) backoff grows but caps, and the 250ms tick is preserved up front
// ---------------------------------------------------------------------------
{
  assert(kickoffBackoffMs(0) === KICKOFF_TICK_MS, '4a: first tick is the historical 250ms')
  let monotonic = true
  let capped = true
  let grew = false
  let prev = 0
  for (let a = 0; a <= 200; a++) {
    const ms = kickoffBackoffMs(a)
    if (!Number.isFinite(ms) || ms <= 0) capped = false
    if (ms > KICKOFF_BACKOFF_CAP_MS) capped = false
    if (ms < prev) monotonic = false
    if (ms > prev) grew = true
    prev = ms
  }
  assert(monotonic, '4b: backoff never shrinks across 0..200')
  assert(capped, `4c: backoff stays positive and <= ${KICKOFF_BACKOFF_CAP_MS}ms cap`)
  assert(grew, '4d: backoff grows after the flat phase')
  assert(kickoffBackoffMs(KICKOFF_FLAT_TICKS) > kickoffBackoffMs(0), '4e: growth starts after the flat ticks')
  assert(kickoffBackoffMs(-5) === KICKOFF_TICK_MS && kickoffBackoffMs(NaN) === KICKOFF_TICK_MS, '4f: negative/NaN attempt is clamped')
}

// ---------------------------------------------------------------------------
// Loop simulation — mirrors agentIpc.ts's while-condition exactly, virtual clock
// ---------------------------------------------------------------------------
function simulateKickoff({ resolveReason, liveUntilMs = Infinity, deadlineMs = KICKOFF_DEADLINE_MS }) {
  let now = 0
  let attempt = 0
  let polls = 1
  let reason = resolveReason(0, 0)
  while (
    reason !== 'ok' &&
    shouldKeepWaitingKickoff({ now, deadlineMs, attempt, lastReason: reason, isRunning: now <= liveUntilMs })
  ) {
    now += kickoffBackoffMs(attempt)
    attempt++
    polls++
    reason = resolveReason(now, attempt)
    if (polls > 5000) throw new Error('simulation runaway')
  }
  return {
    waitedMs: now,
    lastReason: reason,
    attempts: attempt,
    polls,
    runEnded: !(now <= liveUntilMs),
  }
}

// The OLD policy, for contrast: fixed 12 × 250ms, only 'no-session' retried,
// entry guard also required reason === 'no-session'.
function simulateOld({ resolveReason, liveUntilMs = Infinity }) {
  let now = 0
  let reason = resolveReason(0, 0)
  if (reason === 'no-session' && 0 <= liveUntilMs) {
    for (let attempt = 0; attempt < 12; attempt++) {
      now += 250
      reason = resolveReason(now, attempt + 1)
      if (reason === 'ok') break
      if (reason !== 'no-session' && reason !== 'no-worker') break
    }
  }
  return { waitedMs: now, lastReason: reason }
}

{
  // a5g scenario: 'no-session' until 2.5s, 'idle' until the worker's
  // session.prompt starts at ~5s, then it accepts.
  const curve = (t) => (t < 2500 ? 'no-session' : t < 5000 ? 'idle' : 'ok')
  const r = simulateKickoff({ resolveReason: curve })
  assert(r.lastReason === 'ok', '3a: slow-box kickoff is served NATIVELY (no fall-through)')
  assert(r.waitedMs >= 5000 && r.waitedMs <= KICKOFF_DEADLINE_MS, `3b: held ${r.waitedMs}ms, inside the budget`)
  const old = simulateOld({ resolveReason: curve })
  assert(old.lastReason !== 'ok', `3c: OLD policy gave up at ${old.waitedMs}ms with '${old.lastReason}' (the bug)`)
  assert(old.waitedMs < 5000, '3d: OLD 12×250ms budget expired before the kickoff window closed')

  const idleOnly = simulateKickoff({ resolveReason: () => 'idle' })
  assert(
    idleOnly.attempts > 1,
    `3e: an 'idle' answer is polled ${idleOnly.polls}× now (old code polled 0 extra times → instant fall-through)`,
  )

  // Never ready within the budget, run still live → deadline stop.
  const starved = simulateKickoff({ resolveReason: () => 'no-session' })
  assert(starved.lastReason === 'no-session', '3f: starvation keeps the last reason')
  assert(starved.waitedMs >= KICKOFF_DEADLINE_MS, `3g: starvation stops at the deadline (waited ${starved.waitedMs}ms)`)
  assert(starved.polls >= 25, `3h: budget yields ~${starved.polls} polls (>=25) before capping`)
  assert(classifyKickoffOutcome(starved) === 'fallback-timeout', '3i: starvation classifies as fallback-timeout')

  // The run ends 1.2s in → FIFO is the correct path, we must not hold.
  const ended = simulateKickoff({ resolveReason: () => 'no-session', liveUntilMs: 1200 })
  assert(ended.runEnded === true, '3j: run-ended is detected')
  assert(ended.waitedMs <= 1700, `3k: run-ended stops the hold at once (waited ${ended.waitedMs}ms)`)
  assert(classifyKickoffOutcome(ended) === 'fallback-wrong-reason', '3l: run-ended fall-through is not flagged as a timeout')

  // Queue genuinely full → stop on the first answer.
  const full = simulateKickoff({ resolveReason: () => 'full' })
  assert(full.polls === 1 && full.attempts === 0, '3m: full stops without any retry')
  assert(classifyKickoffOutcome(full) === 'fallback-wrong-reason', '3n: full is not a kickoff timeout')
}

// ---------------------------------------------------------------------------
// classifyKickoffOutcome — every branch (the fallback diagnostic)
// ---------------------------------------------------------------------------
{
  assert(classifyKickoffOutcome({ waitedMs: 4200, lastReason: 'ok', runEnded: false }) === 'native', '5a: accepted send → native')
  assert(classifyKickoffOutcome({ waitedMs: 0, lastReason: 'ok', runEnded: true }) === 'native', '5b: ok wins over runEnded')
  assert(
    classifyKickoffOutcome({ waitedMs: KICKOFF_DEADLINE_MS, lastReason: 'no-session', runEnded: false }) === 'fallback-timeout',
    '5c: live run + budget spent + retryable reason → fallback-timeout',
  )
  assert(
    classifyKickoffOutcome({ waitedMs: KICKOFF_DEADLINE_MS + 999, lastReason: 'idle', runEnded: false }) === 'fallback-timeout',
    '5d: idle variant → fallback-timeout',
  )
  assert(
    classifyKickoffOutcome({ waitedMs: KICKOFF_DEADLINE_MS, lastReason: 'no-session', runEnded: true }) === 'fallback-wrong-reason',
    '5e: run ended → not a timeout anomaly',
  )
  assert(
    classifyKickoffOutcome({ waitedMs: 300, lastReason: 'full', runEnded: false }) === 'fallback-wrong-reason',
    '5f: terminal reason → not a timeout anomaly',
  )
  assert(
    classifyKickoffOutcome({ waitedMs: KICKOFF_DEADLINE_MS, lastReason: 'crashed', runEnded: false }) === 'fallback-wrong-reason',
    '5g: unknown reason at the deadline → wrong-reason bucket',
  )
}

// ---------------------------------------------------------------------------
// Source wiring: agentIpc.ts must actually use the helpers (and the old, too
// narrow / too short loop must be gone).
// ---------------------------------------------------------------------------
{
  const src = readFileSync(join(here, 'agentIpc.ts'), 'utf-8')
  assert(/from '\.\/agent\/kickoffHold'/.test(src), '6a: agentIpc imports ./agent/kickoffHold')
  assert(/shouldKeepWaitingKickoff\(\{/.test(src), '6b: agentIpc drives shouldKeepWaitingKickoff')
  assert(/await new Promise\(\(r\) => setTimeout\(r, kickoffBackoffMs\(kickoffAttempt\)\)\)/.test(src), '6c: agentIpc sleeps kickoffBackoffMs(attempt)')
  assert(/classifyKickoffOutcome\(\{/.test(src), '6d: agentIpc classifies the outcome')
  assert(
    src.includes("console.warn('[agentIpc] sandbox follow-up kickoff fallback'"),
    '6e: silent fall-through now warns',
  )
  assert(/sessionId,\s*waitedMs: kickoffWaitedMs,\s*lastReason: sb\.reason \?\? 'unknown',/.test(src), '6f: warn payload { sessionId, waitedMs, lastReason }')
  assert(!/for \(let attempt = 0; attempt < 12; attempt\+\+\)/.test(src), '6g: the fixed 12-tick budget is gone')
  assert(!/sb\.reason === 'no-session' && runRegistry\.isRunning/.test(src), '6h: the no-session-only entry guard is gone')
  assert(/runRegistry\.isRunning\(sessionId\)/.test(src), '6i: live-run check still gates the hold')
  assert(!/const again = await sandboxFollowUp/.test(src), '6j: old break-on-anything-else retry body is gone')
  assert(
    !readFileSync(join(here, 'agent/kickoffHold.ts'), 'utf-8').includes("from 'electron'"),
    '6k: kickoffHold.ts is electron-free (pure, selfcheck-importable)',
  )
}

if (failures > 0) {
  console.error(`FAILED ${failures} assertion(s)`)
  process.exit(1)
}
console.log('OK agentIpc.kickoffHold.selfcheck')
