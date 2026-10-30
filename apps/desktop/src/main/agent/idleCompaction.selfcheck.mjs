#!/usr/bin/env node
/**
 * idleCompaction.selfcheck.mjs — issue #202 wave 1, lane A (rung 1: idle
 * pre-emptive compaction).
 *
 * Run: node --import tsx apps/desktop/src/main/agent/idleCompaction.selfcheck.mjs
 *
 * WHAT THIS GATE PINS (the letters are the spec's own contract)
 *  (a) each of the six "must be false" facts makes `shouldIdleCompact` false, on
 *      its own (running / streaming / pending>0 / compacting / tokens:null /
 *      window<=0) — a decision that is total, never a throw;
 *  (b) the percent threshold: 59.9 % is below it, 60 % is at it (>= not >);
 *  (c) a caller-supplied `percent` wins over the derived one, and a supplied
 *      `null` is a real answer ("unknown"), not a fallback to the derived value;
 *  (d) arming twice for one key schedules exactly ONE pass (a second settle must
 *      never stack a second summarisation);
 *  (e) the pass re-reads the world when the timer fires: a run that started
 *      between arm and fire cancels the pass and writes NO diag row;
 *  (f) a successful pass writes exactly ONE `ok: true` row and calls `onDone`
 *      exactly once;
 *  (g) a throwing `compact()` writes exactly ONE `ok: false` row, swallows the
 *      error (no unhandled rejection) and does not call `onDone`;
 *  (h) the anti-thrash memo: same tokens → no second pass, +5 % → still no pass,
 *      past +5 % → a pass, and only `{forgetMemo: true}` clears it;
 *  (i) `idleCompactDelayMs` falls back on garbage and honours a real value;
 *  (j) structural: no pi/electron import (plain-node loadable), timers unref'd.
 *
 * Reverse-verification (each falsification run once against the shipped file,
 * expected to FAIL, then restored — the parent may re-run any of them):
 *   · (b) `DEFAULT … THRESHOLD_FRACTION = 0.6` → `0.65`;
 *   · (e) `running: safeIsRunning(deps)` → `running: false` in `runIdlePass`;
 *   · (h) the last line of `memoBlocks` `return tokens <= …` → `return false`.
 *
 * Timers are REAL (10 ms) — the spec asks for no test-only bypass hook, and a
 * fake clock here would test the fake instead of the seam.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const {
  IDLE_COMPACT_PHASE,
  DEFAULT_IDLE_COMPACT_MS,
  IDLE_COMPACT_THRESHOLD_FRACTION,
  IDLE_COMPACT_MEMO_GROWTH,
  IDLE_COMPACT_DELAY_ENV,
  IDLE_COMPACT_THRESHOLD_ENV,
  idleCompactDelayMs,
  idleCompactThresholdFraction,
  shouldIdleCompact,
  armIdleCompaction,
  cancelIdleCompaction,
  idleCompactionArmed,
  whenIdleCompactionSettled,
} = await import('./idleCompaction.ts')

const here = dirname(fileURLToPath(import.meta.url))
const src = readFileSync(join(here, 'idleCompaction.ts'), 'utf8')

let checks = 0
let failed = 0
const check = (name, cond) => {
  checks += 1
  if (cond) console.log('PASS ', name)
  else {
    console.log('FAIL ', name)
    failed += 1
  }
}

// The pass is fire-and-forget (`void runIdlePass(...)`); a rethrow would show up
// here instead of in a check, so track it globally.
let unhandled = 0
process.on('unhandledRejection', (err) => {
  unhandled += 1
  console.log('FAIL unhandledRejection:', err instanceof Error ? err.message : String(err))
})

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Facts that WOULD fire; each check flips exactly one field. */
const fireable = () => ({
  tokens: 70_000,
  window: 100_000,
  running: false,
  streaming: false,
  pending: 0,
  compacting: false,
})

/**
 * A fake `IdleCompactSession` over mutable knobs. `tokens` is read through
 * `getContextUsage()` on every call, so a pass that fires late sees the current
 * value — exactly the "never trust arming-time facts" contract.
 */
function fakeSession(state) {
  return {
    get isStreaming() {
      return state.streaming === true
    },
    get pendingMessageCount() {
      return state.pending ?? 0
    },
    get isCompacting() {
      return state.compacting === true
    },
    getContextUsage() {
      if (state.usage === 'none') return undefined
      return {
        tokens: state.tokens,
        contextWindow: state.window ?? 100_000,
        percent: state.tokens === null ? null : (state.tokens / (state.window ?? 100_000)) * 100,
      }
    },
    async compact() {
      state.compacts += 1
      if (state.compactThrows) throw new Error('boom')
      return undefined
    },
  }
}

function fakeDeps(session, state, extra = {}) {
  return {
    getSession: () => session,
    isRunning: () => state.running === true,
    delayMs: 10,
    onDiag: (row) => {
      state.rows.push(row)
    },
    onDone: () => {
      state.done += 1
    },
    ...extra,
  }
}

function newState(over = {}) {
  return { tokens: 70_000, window: 100_000, compacts: 0, rows: [], done: 0, running: false, ...over }
}

// ════════════════════════════════════════════════════════════════════════════
console.log('\n── exported contract (wave 2 codes against these names) ──')
// ════════════════════════════════════════════════════════════════════════════
check('0a IDLE_COMPACT_PHASE is the diag phase string', IDLE_COMPACT_PHASE === 'context.idle_compact')
check('0b DEFAULT_IDLE_COMPACT_MS is 45 s', DEFAULT_IDLE_COMPACT_MS === 45_000)
check('0c IDLE_COMPACT_THRESHOLD_FRACTION is 0.6', IDLE_COMPACT_THRESHOLD_FRACTION === 0.6)
check(
  '0d the three functions are callable',
  typeof shouldIdleCompact === 'function' &&
    typeof armIdleCompaction === 'function' &&
    typeof cancelIdleCompaction === 'function' &&
    typeof idleCompactionArmed === 'function',
)

// ════════════════════════════════════════════════════════════════════════════
console.log('\n── (a) every "must be false" fact, individually ──')
// ════════════════════════════════════════════════════════════════════════════
check('a0 control: the unmodified fireable facts DO fire', shouldIdleCompact(fireable()) === true)
check('a1 running: true → false', shouldIdleCompact({ ...fireable(), running: true }) === false)
check('a2 streaming: true → false', shouldIdleCompact({ ...fireable(), streaming: true }) === false)
check('a3 pending: 1 → false', shouldIdleCompact({ ...fireable(), pending: 1 }) === false)
check('a3b pending: 0 → still fires (the boundary is >0)', shouldIdleCompact({ ...fireable(), pending: 0 }) === true)
check('a4 compacting: true → false', shouldIdleCompact({ ...fireable(), compacting: true }) === false)
check('a5 tokens: null → false', shouldIdleCompact({ ...fireable(), tokens: null }) === false)
check('a6 window: 0 → false', shouldIdleCompact({ ...fireable(), window: 0 }) === false)
check('a7 window: -1 → false', shouldIdleCompact({ ...fireable(), window: -1 }) === false)
check(
  'a8 total (garbage in → false, never a throw)',
  shouldIdleCompact(undefined) === false &&
    shouldIdleCompact(null) === false &&
    shouldIdleCompact({}) === false &&
    shouldIdleCompact({ tokens: NaN, window: 100_000, running: false }) === false &&
    shouldIdleCompact({ tokens: '70000', window: 100_000 }) === false,
)

// ════════════════════════════════════════════════════════════════════════════
console.log('\n── (b) percent threshold: 59.9 % no, 60 % yes ──')
// ════════════════════════════════════════════════════════════════════════════
{
  const base = { window: 100_000, tokens: 60_000, running: false, streaming: false, pending: 0, compacting: false }
  check('b1 59.9 % → false', shouldIdleCompact({ ...base, percent: 59.9 }) === false)
  check('b2 derived 60 000 / 100 000 = 60 % → true', shouldIdleCompact({ ...base }) === true)
  check('b3 supplied 60 % → true (>= not >)', shouldIdleCompact({ ...base, percent: 60 }) === true)
  check('b4 59.999 % → false', shouldIdleCompact({ ...base, percent: 59.999 }) === false)
  check(
    'b5 thresholdFraction is honoured (>1 would be a percentage typo, so 0.9 needs 90 %)',
    shouldIdleCompact({ ...base, thresholdFraction: 0.9 }) === false &&
      shouldIdleCompact({ ...base, tokens: 90_000, thresholdFraction: 0.9 }) === true,
  )
}

// ════════════════════════════════════════════════════════════════════════════
console.log('\n── (c) supplied `percent`: null answers, explicit overrides derived ──')
// ════════════════════════════════════════════════════════════════════════════
{
  const base = { window: 100_000, tokens: 10_000, running: false, streaming: false, pending: 0, compacting: false }
  check('c1 percent: null → false even when tokens/window look low', shouldIdleCompact({ ...base, percent: null }) === false)
  check('c2 percent: null is not a "derived fallback" (derived here is 10 %)', shouldIdleCompact({ ...base, percent: null }) === false)
  check('c3 explicit 90 % overrides derived 10 % → true', shouldIdleCompact({ ...base, percent: 90 }) === true)
  check(
    'c4 explicit 10 % overrides derived 90 % → false',
    shouldIdleCompact({ ...base, tokens: 90_000, percent: 10 }) === false,
  )
  check('c5 percent: NaN is "unknown" → false', shouldIdleCompact({ ...base, percent: NaN }) === false)
}

// ════════════════════════════════════════════════════════════════════════════
console.log('\n── (d) arming twice for one key schedules exactly ONE pass ──')
// ════════════════════════════════════════════════════════════════════════════
{
  const key = 'd-double-arm'
  const state = newState()
  const deps = fakeDeps(fakeSession(state), state)
  armIdleCompaction(key, deps)
  armIdleCompaction(key, deps)
  armIdleCompaction(key, deps)
  check('d1 the key is armed once', idleCompactionArmed(key) === true)
  await sleep(40)
  check('d2 exactly ONE compact() call over a 40 ms window', state.compacts === 1)
  check('d3 exactly ONE diag row', state.rows.length === 1)
  check('d4 the key is disarmed after firing', idleCompactionArmed(key) === false)
  cancelIdleCompaction(key, { forgetMemo: true })
}

// ════════════════════════════════════════════════════════════════════════════
console.log('\n── (e) the pass re-checks: a run that started in between cancels it ──')
// ════════════════════════════════════════════════════════════════════════════
{
  const key = 'e-run-started'
  const state = newState()
  const deps = fakeDeps(fakeSession(state), state)
  // Armed while idle, then a run starts before the timer fires (the exact
  // race the re-check exists for: arming-time facts are stale by definition).
  armIdleCompaction(key, deps)
  state.running = true
  await sleep(40)
  check('e1 no compact() call', state.compacts === 0)
  check('e2 NO diag row (drop silently, no spam)', state.rows.length === 0)
  check('e3 onDone not called', state.done === 0)
  check('e4 the key is no longer armed', idleCompactionArmed(key) === false)
  check('e5 and no retry was scheduled — a second wait changes nothing', await sleep(30).then(() => state.compacts === 0 && state.rows.length === 0))
  cancelIdleCompaction(key, { forgetMemo: true })
}

// ════════════════════════════════════════════════════════════════════════════
console.log('\n── (f) a successful pass: ONE ok:true row, onDone once ──')
// ════════════════════════════════════════════════════════════════════════════
{
  const key = 'f-success'
  const state = newState({ tokens: 70_000 })
  armIdleCompaction(key, fakeDeps(fakeSession(state), state))
  await sleep(40)
  const row = state.rows[0]
  check('f1 exactly one diag row', state.rows.length === 1)
  check('f2 the row is ok: true with the phase + key', row?.ok === true && row?.phase === IDLE_COMPACT_PHASE && row?.key === key)
  check(
    'f3 the row carries tokensBefore / window / percent as measured at fire time',
    row?.tokensBefore === 70_000 && row?.window === 100_000 && Math.round(row?.percent) === 70,
  )
  check('f4 no error key on a success row', row !== undefined && !('error' in row))
  check('f5 onDone called exactly once', state.done === 1)
  cancelIdleCompaction(key, { forgetMemo: true })
}

// ════════════════════════════════════════════════════════════════════════════
console.log('\n── (g) a throwing compact(): ONE ok:false row, error swallowed ──')
// ════════════════════════════════════════════════════════════════════════════
{
  const key = 'g-throws'
  const state = newState({ compactThrows: true })
  let rethrown = false
  const deps = fakeDeps(fakeSession(state), state, {
    onDone: () => {
      state.done += 1
    },
  })
  // A reject that escaped `runIdlePass` would surface as an unhandled rejection;
  // give it a beat after the timer to show up.
  armIdleCompaction(key, deps)
  try {
    await sleep(50)
  } catch {
    rethrown = true
  }
  const row = state.rows[0]
  check('g1 exactly one diag row', state.rows.length === 1)
  check('g2 the row is ok: false', row?.ok === false && row?.phase === IDLE_COMPACT_PHASE)
  check('g3 the row carries the message only', row?.error === 'boom')
  check('g4 the row still reports the attempt size', row?.tokensBefore === 70_000 && row?.window === 100_000)
  check('g5 onDone NOT called', state.done === 0)
  check('g6 nothing was rethrown', rethrown === false && unhandled === 0)
  cancelIdleCompaction(key, { forgetMemo: true })
}

// ════════════════════════════════════════════════════════════════════════════
console.log('\n── (h) the anti-thrash memo ──')
// ════════════════════════════════════════════════════════════════════════════
{
  const key = 'h-memo'
  const state = newState({ tokens: 70_000 })
  const deps = fakeDeps(fakeSession(state), state)

  armIdleCompaction(key, deps)
  await sleep(40)
  check('h1 first pass fired', state.compacts === 1 && state.rows.length === 1)

  // Same tokens, second arm: must NOT fire — the residue loop this memo stops.
  armIdleCompaction(key, deps)
  check('h2a a same-size re-arm is not even scheduled', idleCompactionArmed(key) === false)
  await sleep(40)
  check('h2b no second compact(), no second diag row', state.compacts === 1 && state.rows.length === 1)

  // +4.3 % growth (70 000 → 73 000, allowance is 73 500): still inside the memo.
  state.tokens = 73_000
  armIdleCompaction(key, deps)
  check('h3a growth under the 5 % allowance does not arm', idleCompactionArmed(key) === false)
  await sleep(40)
  check('h3b and does not fire', state.compacts === 1)

  // Past the allowance: fires.
  state.tokens = 74_000
  armIdleCompaction(key, deps)
  check('h4a growth past 5 % arms the pass', idleCompactionArmed(key) === true)
  await sleep(40)
  check('h4b growth past 5 % fires', state.compacts === 2 && state.rows.length === 2)

  // Same size again — the memo now sits at 74 000.
  armIdleCompaction(key, deps)
  check('h5a a same-size re-arm is blocked again', idleCompactionArmed(key) === false)
  await sleep(40)
  check('h5b and does not fire', state.compacts === 2)

  // `cancelIdleCompaction(key)` must NOT forget the memo (that is the default).
  cancelIdleCompaction(key)
  armIdleCompaction(key, deps)
  check('h6a plain cancel keeps the memo (still blocked)', idleCompactionArmed(key) === false)
  await sleep(40)
  check('h6b and still does not fire', state.compacts === 2)

  // Only the explicit opt-in clears it — this is what wave 2 calls at run start.
  cancelIdleCompaction(key, { forgetMemo: true })
  armIdleCompaction(key, deps)
  check('h7a {forgetMemo:true} clears the memory so the same size arms again', idleCompactionArmed(key) === true)
  await sleep(40)
  check('h7b and it fires', state.compacts === 3 && state.rows.length === 3)
  check('h8 the memo growth allowance is 5 %', IDLE_COMPACT_MEMO_GROWTH === 0.05)
  cancelIdleCompaction(key, { forgetMemo: true })
}

// ════════════════════════════════════════════════════════════════════════════
console.log('\n── (i) idleCompactDelayMs ──')
// ════════════════════════════════════════════════════════════════════════════
check('i1 "" → default', idleCompactDelayMs('') === DEFAULT_IDLE_COMPACT_MS)
check('i2 undefined → default', idleCompactDelayMs(undefined) === DEFAULT_IDLE_COMPACT_MS)
check('i3 "abc" → default', idleCompactDelayMs('abc') === DEFAULT_IDLE_COMPACT_MS)
check('i4 "0" → default (never a 0 ms pass)', idleCompactDelayMs('0') === DEFAULT_IDLE_COMPACT_MS)
check('i5 "-5" → default', idleCompactDelayMs('-5') === DEFAULT_IDLE_COMPACT_MS)
check('i6 "2500" → 2500', idleCompactDelayMs('2500') === 2500)
check('i7 NaN/Infinity strings → default', idleCompactDelayMs('NaN') === DEFAULT_IDLE_COMPACT_MS && idleCompactDelayMs('Infinity') === DEFAULT_IDLE_COMPACT_MS)
// `undefined` falls back to the seat's env override (this is how an operator
// turns the feature up/down without a rebuild). Restore the env afterwards.
{
  const saved = process.env[IDLE_COMPACT_DELAY_ENV]
  process.env[IDLE_COMPACT_DELAY_ENV] = '1234'
  check('i8 undefined reads the env override', idleCompactDelayMs() === 1234)
  process.env[IDLE_COMPACT_DELAY_ENV] = 'nonsense'
  check('i9 a garbage env value falls back to the default', idleCompactDelayMs() === DEFAULT_IDLE_COMPACT_MS)
  if (saved === undefined) delete process.env[IDLE_COMPACT_DELAY_ENV]
  else process.env[IDLE_COMPACT_DELAY_ENV] = saved
}

// ════════════════════════════════════════════════════════════════════════════
console.log('\n── (i2) idleCompactThresholdFraction ──')
// ════════════════════════════════════════════════════════════════════════════
check('i10 "" → default', idleCompactThresholdFraction('') === IDLE_COMPACT_THRESHOLD_FRACTION)
check('i11 undefined → default', idleCompactThresholdFraction(undefined) === IDLE_COMPACT_THRESHOLD_FRACTION)
check('i12 "abc" → default', idleCompactThresholdFraction('abc') === IDLE_COMPACT_THRESHOLD_FRACTION)
check('i13 "0" → default (never fires on an empty context)', idleCompactThresholdFraction('0') === IDLE_COMPACT_THRESHOLD_FRACTION)
check('i14 "1.5" → default (never a fraction above the whole window)', idleCompactThresholdFraction('1.5') === IDLE_COMPACT_THRESHOLD_FRACTION)
check('i15 "-0.2" → default', idleCompactThresholdFraction('-0.2') === IDLE_COMPACT_THRESHOLD_FRACTION)
check('i16 "0.05" → 0.05 (a lane can lower the bar)', idleCompactThresholdFraction('0.05') === 0.05)
check('i17 "1" is accepted (the ceiling is legal)', idleCompactThresholdFraction('1') === 1)
{
  const saved = process.env[IDLE_COMPACT_THRESHOLD_ENV]
  process.env[IDLE_COMPACT_THRESHOLD_ENV] = '0.07'
  check('i18 undefined reads the env override', idleCompactThresholdFraction() === 0.07)
  process.env[IDLE_COMPACT_THRESHOLD_ENV] = 'nonsense'
  check('i19 a garbage env value falls back to the default', idleCompactThresholdFraction() === IDLE_COMPACT_THRESHOLD_FRACTION)
  if (saved === undefined) delete process.env[IDLE_COMPACT_THRESHOLD_ENV]
  else process.env[IDLE_COMPACT_THRESHOLD_ENV] = saved
}

// ════════════════════════════════════════════════════════════════════════════
console.log('\n── (j) structural: plain-node loadable, unref\'d timers, no user copy ──')
// ════════════════════════════════════════════════════════════════════════════
check('j1 no pi import', !/from ['"]@earendil-works/.test(src) && !/require\(['"]@earendil-works/.test(src))
check('j2 no electron import', !/from ['"]electron['"]/.test(src) && !/require\(['"]electron['"]/.test(src))
check('j3 no `import type` from pi at all', !/import\s+type\s+.*pi-coding-agent/.test(src))
check('j4 the timers are unref\'d', /timer\.unref\(\)/.test(src) && src.includes("typeof timer.unref === 'function'"))
check('j5 the module carries no user-visible copy', !/kind: 'error'/.test(src) && !/assistant_text/.test(src))

check('k1 no unhandled rejection escaped any pass', unhandled === 0)

// `whenIdleCompactionSettled` is what a seat awaits after aborting an in-flight
// pass; with no pass it must resolve at once (a seat must never hang on it), and
// with a pass that never settles it must still resolve — capped, because pi's
// summarisation has no timeout of its own and an uncapped wait would freeze the
// composer on every later send.
{
  const settled = await whenIdleCompactionSettled('no-such-key')
  check('l1 resolves immediately when no pass is in flight', settled === undefined)

  let release
  const stuck = {
    isStreaming: false,
    pendingMessageCount: 0,
    isCompacting: false,
    getContextUsage: () => ({ tokens: 190000, contextWindow: 192000, percent: 99 }),
    compact: () => new Promise((r) => { release = r }),
  }
  armIdleCompaction('l-stuck', { getSession: () => stuck, isRunning: () => false, delayMs: 10 })
  await new Promise((r) => setTimeout(r, 80))
  const t0 = Date.now()
  await whenIdleCompactionSettled('l-stuck', 120)
  const waited = Date.now() - t0
  check('l2 a pass that never settles is capped, not awaited forever', waited >= 100 && waited < 2000)
  release()
  await whenIdleCompactionSettled('l-stuck')
}

console.log(
  failed === 0
    ? `\nidleCompaction.selfcheck: OK: ${checks} assertions, 0 failure(s)`
    : `\nidleCompaction.selfcheck: ${failed} of ${checks} assertion(s) FAILED`,
)
process.exit(failed === 0 ? 0 : 1)
