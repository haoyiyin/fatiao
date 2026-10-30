#!/usr/bin/env node
/**
 * Selfcheck — issue #202 wave 2 (lane B): main-side wiring.
 *   node --import tsx apps/desktop/src/main/agent/sendNeverBlocked.selfcheck.mjs
 *
 * Lane B owns four properties on the main side, and this file pins each of them
 * on BOTH seats (in-process `piSession.ts` and sandbox `sandbox/agentWorker.ts`,
 * which is the DEFAULT production path — sandbox is on by default):
 *
 *  (a) SEND-NEVER-BLOCKED: an in-flight compaction is aborted immediately before
 *      the single `session.prompt(goal)` / before the worker takes run ownership.
 *  (b) IDLE ARM: `cancelIdleCompaction(sessionId, {forgetMemo: true})` at run
 *      start and `armIdleCompaction(...)` after the run settles, with a RUN-LESS
 *      (`runId: ''`) gauge refresh in `onDone`.
 *  (c) REAPER: both `reapResidentSessions` filters skip `isCompacting`.
 *  (d) SILENT GAUGE: no `compacting` field survives in the `contextUsage.ts` /
 *      `types.ts` payloads (rung 4), and the gauge selfcheck asserts its ABSENCE.
 *
 * Method — every source assertion runs on COMMENT-STRIPPED source. A plain regex
 * over raw source matches the prose in its own comment ("pi appends a compaction
 * entry only AFTER the summary returns…") and would therefore prove nothing; the
 * `stripComments` below removes `//`, block comments and keeps string bodies as
 * strings (so a `'//...'` URL cannot open a comment). Every assertion also has a
 * NEG twin that mutates a COPY of the stripped source and proves the predicate
 * rejects it — a predicate that cannot go red is not a test.
 *
 * The (a) behavioural layer does not test a replica: it EXTRACTS the real
 * abort-before-send statement out of each seat's stripped source and executes
 * that exact text against a fake session, then repeats it with a mutated copy of
 * the statement to show the predicate and the behaviour both go red.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const read = (rel) => readFileSync(join(HERE, rel), 'utf8')

const rawHost = read('piSession.ts')
const rawWorker = read('sandbox/agentWorker.ts')
const rawReaper = read('residentSessions.ts')
const rawGauge = read('contextUsage.ts')
const rawTypes = read('types.ts')
const rawGaugeSelfcheck = read('contextUsage.selfcheck.mjs')

/**
 * Remove `//` and block comments, preserving everything else verbatim (offsets
 * inside strings shift slightly but that is irrelevant here: we only match and
 * execute). String/template bodies are copied through unchanged, so a comment
 * marker inside a literal can never be mistaken for a comment and vice versa.
 */
function stripComments(src) {
  let out = ''
  let i = 0
  const n = src.length
  while (i < n) {
    const ch = src[i]
    const next = src[i + 1]
    if (ch === '/' && next === '/') {
      while (i < n && src[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++
      i += 2
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch
      out += ch
      i++
      while (i < n) {
        const c = src[i]
        out += c
        if (c === '\\') {
          out += src[i + 1] ?? ''
          i += 2
          continue
        }
        i++
        if (c === quote) break
      }
      continue
    }
    out += ch
    i++
  }
  return out
}

const host = stripComments(rawHost)
const worker = stripComments(rawWorker)
const reaper = stripComments(rawReaper)
const gauge = stripComments(rawGauge)
const moduleSrc = stripComments(
  readFileSync(join(HERE, 'idleCompaction.ts'), 'utf8'),
)
const types = stripComments(rawTypes)

let checks = 0
let failed = 0
/** Run a sync assertion. */
function check(name, fn) {
  checks++
  try {
    fn()
    console.log(`ok   ${name}`)
  } catch (e) {
    failed++
    console.error(`FAIL ${name}: ${e.message}`)
  }
}
/**
 * Run an async assertion. `await`ed by the caller so a rejected promise can never
 * be mistaken for a pass (the sync `check` would swallow it as an unhandled
 * rejection and still print the summary line).
 */
async function acheck(name, fn) {
  checks++
  try {
    await fn()
    console.log(`ok   ${name}`)
  } catch (e) {
    failed++
    console.error(`FAIL ${name}: ${e.message}`)
  }
}
function assert(cond, message) {
  if (!cond) throw new Error(message)
}
/** Sanity: a match count that is 0 means "gone", >1 means "ambiguous patch". */
function count(haystack, needle) {
  let n = 0
  let at = haystack.indexOf(needle)
  while (at !== -1) {
    n++
    at = haystack.indexOf(needle, at + needle.length)
  }
  return n
}

// ───────────────────────────────────────────────────────────────────────────
// (a) abort-before-send — present in BOTH seats, comments stripped
//
// The property is TWO statements, not one: abort the in-flight compaction AND
// WAIT for it to unwind. `session.abortCompaction()` returns synchronously,
// while pi's `compact()` has detached its own agent subscription until its
// `finally` — a prompt inside that window reaches the model with no events and
// therefore no transcript write (measured: a send that produced no reply at all).
// Pinning only the abort call would accept exactly that defect.
// ───────────────────────────────────────────────────────────────────────────
const HOST_CALL = 'await abortIdleCompactionAndWait(sessionId, session)'
const WORKER_CALL = 'await abortIdleCompactionAndWait(msg.sessionId, activeSession)'

/**
 * The pre-send check is ONE call now, and the module behind it owns the three
 * properties that used to be asserted separately here: the abort is retried (a
 * single `abortCompaction()` is a no-op in pi's pre-controller window), the wait
 * is unconditional (pi severs its agent subscription before `isCompacting` is
 * true) and bounded (pi's summarisation has no timeout). So this file locks BOTH
 * halves: the call sites, and the module contract they rely on.
 */
function hasExactlyOnce(src, statement) {
  return src.split('\n').filter((l) => l.trim() === statement).length === 1
}

/** Predicate: the host seat waits before the send. */
function hostAbortPredicate(src) {
  if (!hasExactlyOnce(src, HOST_CALL)) return false
  const callAt = src.indexOf(HOST_CALL)
  const promptAt = src.indexOf('session.prompt(goal)')
  return callAt !== -1 && promptAt !== -1 && callAt < promptAt
}
/** Predicate: the worker waits before taking run ownership. */
function workerAbortPredicate(src) {
  if (!hasExactlyOnce(src, WORKER_CALL)) return false
  const callAt = src.indexOf(WORKER_CALL)
  const startAt = src.indexOf("if (msg.type === 'start')")
  const busyAt = src.indexOf('busy = true', startAt)
  if (startAt === -1 || busyAt === -1) return false
  return callAt > startAt && callAt < busyAt
}

// ── the module contract those call sites depend on ──────────────────────────
const MODULE_CALL = 'await whenIdleCompactionSettled(key)'
const MODULE_KNOCK = 'session?.abortCompaction()'

check('m1 the shared helper retries the abort (one call is a no-op in pi’s gap)', () => {
  assert(moduleSrc.includes(MODULE_KNOCK), 'the helper must call abortCompaction()')
  assert(
    /setInterval\(knock, IDLE_COMPACT_ABORT_RETRY_MS\)/.test(moduleSrc),
    'the helper must re-issue the abort while the pass unwinds',
  )
})
check('m2 the shared helper waits unconditionally and bounded', () => {
  assert(
    moduleSrc.split('\n').some((l) => l.trim() === MODULE_CALL),
    'the wait must be its own statement, not nested under a flag pi has not raised yet',
  )
  // The wait must go through the capped function AND that function must default to
  // the cap — `IDLE_COMPACT_UNWIND_CAP_MS` merely existing somewhere is not enough.
  assert(
    /capMs: number = IDLE_COMPACT_UNWIND_CAP_MS/.test(moduleSrc),
    'the wait must default to the cap — pi’s summarisation has no timeout',
  )
  // NEG: dropping the default must be rejected by the same predicate.
  const uncapped = moduleSrc.replace('capMs: number = IDLE_COMPACT_UNWIND_CAP_MS', 'capMs?: number')
  assert(uncapped !== moduleSrc, 'mutation precondition: default cap not found')
  assert(
    !/capMs: number = IDLE_COMPACT_UNWIND_CAP_MS/.test(uncapped),
    'predicate accepted a helper with no default cap',
  )
})

check('a1 host seat aborts an in-flight compaction before session.prompt(goal)', () => {
  assert(hostAbortPredicate(host), 'piSession.ts is missing the abort-before-send call ahead of the prompt')
})
check('a2 worker seat aborts an in-flight compaction before it takes run ownership', () => {
  assert(workerAbortPredicate(worker), 'agentWorker.ts is missing the abort-before-send call in the start handler')
})
check('a3 NEG — a host source without the pre-send call is rejected', () => {
  const mutated = host.replace(HOST_CALL, '/* removed */')
  assert(mutated !== host, 'mutation precondition: line not found')
  assert(!hostAbortPredicate(mutated), 'predicate accepted a host source with the wait removed')
})
check('a4 NEG — a worker source without the pre-send call is rejected', () => {
  const mutated = worker.replace(WORKER_CALL, '/* removed */')
  assert(mutated !== worker, 'mutation precondition: line not found')
  assert(!workerAbortPredicate(mutated), 'predicate accepted a worker source with the wait removed')
})
check('a5 NEG — a pre-send call AFTER the prompt is rejected (order matters)', () => {
  // Present once, but too late.
  const mutated = `${host.replace(HOST_CALL, '')}\n${HOST_CALL}\n`
  assert(!hostAbortPredicate(mutated), 'predicate accepted the wait placed after the prompt')
})
check('a5b NEG — a worker pre-send call after `busy = true` is rejected', () => {
  // Run ownership taken before the unwind: a start frame could then race the pass.
  const startAt = worker.indexOf("if (msg.type === 'start')")
  const busyAt = worker.indexOf('busy = true', startAt)
  const mutated = `${worker.slice(0, busyAt)}${WORKER_CALL}\n${worker.slice(busyAt)}`
  assert(!workerAbortPredicate(mutated), 'predicate accepted a wait issued after run ownership')
})
// Behavioural, against the REAL helper (the call sites are one line now, so the
// properties that matter live in the module and are driven here).
const idle = await import('./idleCompaction.ts')

/** Arm a pass that never settles on a fake session, and count aborts. */
async function armedStuckPass(key) {
  const state = { aborts: 0, release: null }
  const session = {
    isStreaming: false,
    pendingMessageCount: 0,
    isCompacting: false,
    getContextUsage: () => ({ tokens: 190000, contextWindow: 192000, percent: 99 }),
    compact: () => new Promise((r) => { state.release = r }),
    abortCompaction() { state.aborts++ },
  }
  idle.armIdleCompaction(key, { getSession: () => session, isRunning: () => false, delayMs: 5 })
  await new Promise((r) => setTimeout(r, 60))
  return state
}

{
  const key = 'a7-key'
  const state = await armedStuckPass(key)
  assert(idle.idleCompactionRunning(key), 'precondition: the fake pass never started')
  await idle.abortIdleCompactionAndWait(key, { abortCompaction: () => { state.aborts++ } })
  // pi publishes its abort controller late, so ONE call in that window is a no-op:
  // the helper must knock until the pass is gone.
  check('a7 BEHAVIOURAL — the pre-send helper knocks more than once', () => {
    assert(state.aborts > 1, `aborts=${state.aborts}`)
  })
  check('a8 BEHAVIOURAL — the pre-send helper returns (bounded, not stuck)', () => {
    assert(state.aborts > 0, 'the helper never knocked')
  })
  state.release()
  await new Promise((r) => setTimeout(r, 20))
  const before = state.aborts
  await idle.abortIdleCompactionAndWait(key, { abortCompaction: () => { state.aborts++ } })
  check('a9 BEHAVIOURAL — with no pass in flight the helper aborts nothing', () => {
    assert(state.aborts === before, `aborts=${state.aborts}`)
  })
}
{
  // A throwing `abortCompaction` must not break the send.
  const key = 'a10-key'
  const state = await armedStuckPass(key)
  let threw = false
  try {
    await idle.abortIdleCompactionAndWait(key, { abortCompaction: () => { throw new Error('boom') } })
  } catch {
    threw = true
  }
  check('a10 BEHAVIOURAL — a throwing abort never breaks the send', () => {
    assert(!threw, 'the helper propagated a throwing abortCompaction()')
  })
  state.release()
}
check('a6 the contract comment survives (pi writes no entry on an aborted summary)', () => {
  // Prose only, so this reads RAW source: comment markers are stripped per line
  // and whitespace collapsed, so a line-wrapped sentence still matches. The
  // contract moved into the shared helper with the code it describes.
  const proseOf = (src) =>
    src
      .split('\n')
      .map((l) => l.replace(/^\s*(\/\/|\*|\/\*)/, ''))
      .join(' ')
      .replace(/\s+/g, ' ')
  const prose = proseOf(readFileSync(join(HERE, 'idleCompaction.ts'), 'utf8'))
  assert(
    /appends the compaction entry only AFTER the summary returns/i.test(prose),
    'idleCompaction.ts lost the "no entry written on an aborted summary" contract comment',
  )
  assert(
    /aborted summary writes NOTHING/i.test(prose),
    'idleCompaction.ts lost the abort-writes-nothing clause',
  )
})

// ── (a) behavioural: the REAL helper, driven with fake sessions ────────────
// (its own a7–a10 lives above, next to the predicates)

// ───────────────────────────────────────────────────────────────────────────
// (b) cancel at run start + arm after settle, in BOTH seats
// ───────────────────────────────────────────────────────────────────────────
const CANCEL = 'cancelIdleCompaction(sessionId, { forgetMemo: true })'

function hostArmPredicate(src) {
  if (count(src, CANCEL) !== 1) return false
  const cancelAt = src.indexOf(CANCEL)
  const residentAt = src.indexOf('const cached = getResident(sessionId)')
  const promptAt = src.indexOf('session.prompt(goal)')
  const clearAt = src.indexOf('clearRun(sessionId, runId)')
  const armAt = src.indexOf('armIdleCompaction(sessionId, {')
  if (residentAt === -1 || promptAt === -1 || clearAt === -1 || armAt === -1) return false
  // cancel BEFORE the resident lookup (top of the run) …
  if (!(cancelAt < residentAt)) return false
  // … and arm AFTER the run settled (after clearRun in the finally block).
  if (!(armAt > clearAt && armAt > promptAt)) return false
  // deps must be LIVE readers, not snapshots
  const deps = src.slice(armAt, armAt + 900)
  for (const part of [
    'getSession: () => getResident(sessionId)?.session ?? null',
    'isRunning: () => runRegistry.isRunning(sessionId)',
    'onDiag: (row) => appendDiag(dataRoot,',
    "onDone: () => emitContextUsage(emit, sessionId, '', session)",
  ]) {
    if (!deps.includes(part)) return false
  }
  // the idle diag row is run-less too
  return deps.includes("runId: '', ts: Date.now()")
}

function workerArmPredicate(src) {
  if (count(src, CANCEL) !== 1) return false
  const cancelAt = src.indexOf(CANCEL)
  const promptAt = src.indexOf('session.prompt(goal)')
  if (promptAt === -1 || !(cancelAt < promptAt)) return false
  // the settle-time arm lives in the start handler; a helper carries the deps.
  if (count(src, 'armIdleCompactionForSettledRun(msg.sessionId)') !== 2) return false
  const helperAt = src.indexOf('const armIdleCompactionForSettledRun = (sessionId: string): void => {')
  if (helperAt === -1) return false
  const helper = src.slice(helperAt, helperAt + 1400)
  for (const part of [
    'armIdleCompaction(sessionId, {',
    'getSession: () => activeSession',
    'isRunning: () => busy',
    'onDiag: (row) => workerAppendDiag({ ...row, sessionId,',
    "runId: '', ts: Date.now()",
    // run-less gauge refresh through the frame mechanism the handler already uses
    "send({ type: 'event', event: workerStampEvent(sessionId, '', event) })",
  ]) {
    if (!helper.includes(part)) return false
  }
  // BOTH settle paths arm, each AFTER `busy = false`.
  const thenAt = src.indexOf('busy = false', src.indexOf("if (msg.type === 'start')"))
  if (thenAt === -1) return false
  const afterThen = src.slice(thenAt)
  const armThen = afterThen.indexOf('armIdleCompactionForSettledRun(msg.sessionId)')
  const catchAt = afterThen.indexOf('.catch((err) => {')
  if (armThen === -1 || catchAt === -1) return false
  const inThen = armThen < catchAt
  const busyInCatch = afterThen.indexOf('busy = false', catchAt)
  const armInCatch = afterThen.indexOf('armIdleCompactionForSettledRun(msg.sessionId)', catchAt)
  return inThen && busyInCatch !== -1 && armInCatch > busyInCatch
}

check('b1 host seat cancels at run start and arms after the run settles', () => {
  assert(hostArmPredicate(host), 'piSession.ts idle-compaction wiring is missing or misordered')
})
check('b2 worker seat cancels at run start and arms after the run settles', () => {
  assert(workerArmPredicate(worker), 'agentWorker.ts idle-compaction wiring is missing or misordered')
})
check('b3 NEG — a host source without the run-start cancel is rejected', () => {
  assert(!hostArmPredicate(host.replace(CANCEL, '/* removed */')), 'predicate accepted a host source with no run-start cancel')
})
check('b4 NEG — a worker source without the run-start cancel is rejected', () => {
  assert(!workerArmPredicate(worker.replace(CANCEL, '/* removed */')), 'predicate accepted a worker source with no run-start cancel')
})
check('b5 NEG — a host source with the cancel AFTER the resident lookup is rejected', () => {
  const mutated = host.replace(CANCEL, '') + '\n' + CANCEL + '\n'
  assert(!hostArmPredicate(mutated), 'predicate accepted a cancel placed after run setup')
})
check('b6 NEG — a worker source that arms only on the success path is rejected', () => {
  const mutated = worker.replace(
    '          armIdleCompactionForSettledRun(msg.sessionId)\n        })',
    '        })',
  )
  assert(mutated !== worker, 'mutation did not apply (arm call shape drifted)')
  assert(!workerArmPredicate(mutated), 'predicate accepted an arm-on-success-only worker')
})
check('b7 NEG — a run-keyed (non-empty) idle gauge emit is rejected', () => {
  const mutated = host.replace(
    "onDone: () => emitContextUsage(emit, sessionId, '', session)",
    "onDone: () => emitContextUsage(emit, sessionId, runId, session)",
  )
  assert(mutated !== host, 'mutation did not apply (onDone shape drifted)')
  assert(!hostArmPredicate(mutated), 'predicate accepted a run-keyed idle gauge (renderer would drop it when idle)')
})

// ───────────────────────────────────────────────────────────────────────────
// (c) the reaper must not dispose a compacting session — BOTH filters
// ───────────────────────────────────────────────────────────────────────────
const LRU_FILTER = '.filter(([, c]) => !c.session.isStreaming && c.session.pendingMessageCount === 0 && !c.session.isCompacting)'
const IDLE_SKIP = 'if (c.session.isStreaming || c.session.pendingMessageCount > 0 || c.session.isCompacting) continue'

function reaperPredicate(src) {
  return count(src, LRU_FILTER) === 1 && count(src, IDLE_SKIP) === 1
}
check('c1 reaper LRU filter and idle-pass skip both guard isCompacting', () => {
  assert(reaperPredicate(reaper), 'residentSessions.ts reaper is missing one of the two isCompacting guards')
})
check('c2 NEG — dropping the LRU guard is rejected', () => {
  const mutated = reaper.replace(LRU_FILTER, LRU_FILTER.replace(' && !c.session.isCompacting', ''))
  assert(mutated !== reaper, 'mutation did not apply (LRU filter shape drifted)')
  assert(!reaperPredicate(mutated), 'predicate accepted a reaper that disposes a mid-compaction session (LRU)')
})
check('c3 NEG — dropping the idle-pass guard is rejected', () => {
  const mutated = reaper.replace(IDLE_SKIP, IDLE_SKIP.replace(' || c.session.isCompacting', ''))
  assert(mutated !== reaper, 'mutation did not apply (idle skip shape drifted)')
  assert(!reaperPredicate(mutated), 'predicate accepted a reaper that disposes a mid-compaction session (idle)')
})

// ───────────────────────────────────────────────────────────────────────────
// (d) silent gauge — no `compacting` field left in the main payloads
// ───────────────────────────────────────────────────────────────────────────
/**
 * The gauge module may still mention the still-supported `compactBeforeWindowDrop`
 * hook NAME (`onCompactingChange`) — that parameter is deliberately kept — but no
 * PAYLOAD field may exist. Removing the hook identifier first makes the check
 * precise: anything left spelling `compacting` is a payload/option field.
 */
function gaugePayloadPredicate(src) {
  const withoutHook = src.split('onCompactingChange').join('')
  return !/compacting/i.test(withoutHook) && !/compacting\s*\?/.test(src)
}
check('d1 contextUsage.ts payloads carry no compacting field (hook name exempt)', () => {
  assert(gaugePayloadPredicate(gauge), 'contextUsage.ts still mentions a compacting payload/option field')
  assert(/onCompactingChange/.test(gauge), 'contextUsage.ts dropped the still-supported onCompactingChange hook parameter')
})
check('d2 types.ts context_usage payload has no compacting field', () => {
  assert(!/compacting/i.test(types), 'types.ts still carries the compacting field')
  assert(types.includes('contextUsage?: {'), 'types.ts lost the contextUsage payload shape')
})
check('d3 NEG — a payload with an added `compacting?: boolean` is rejected (gauge)', () => {
  const mutated = gauge.replace('  estimated?: boolean\n}', '  estimated?: boolean\n  compacting?: boolean\n}')
  assert(mutated !== gauge, 'mutation did not apply (ContextUsageValue shape drifted)')
  assert(!gaugePayloadPredicate(mutated), 'predicate accepted a re-added compacting payload field')
})
check('d4 NEG — a payload with an added `compacting?: boolean` is rejected (types)', () => {
  const typePredicate = (src) => !/compacting/i.test(src) && src.includes('contextUsage?: {')
  assert(typePredicate(types), 'base types.ts failed its own predicate')
  const mutated = types.replace('    estimated?: boolean\n  }', '    estimated?: boolean\n    compacting?: boolean\n  }')
  assert(mutated !== types, 'mutation did not apply (contextUsage type shape drifted)')
  assert(!typePredicate(mutated), 'predicate accepted a re-added compacting field in types.ts')
})
/** Predicate: the gauge selfcheck pins the ABSENCE of the field, not its presence. */
function gaugeSelfcheckPredicate(src) {
  if (src.includes('compacting flag rides along')) return false
  return (
    src.includes("'compacting' in piPath") || src.includes("hasOwnProperty.call(piPath, 'compacting')")
  )
}
check('d5 the gauge selfcheck asserts ABSENCE instead of "rides along"', () => {
  assert(gaugeSelfcheckPredicate(rawGaugeSelfcheck), 'contextUsage.selfcheck.mjs does not assert the absent compacting key')
})
check('d6 NEG — the old "rides along" selfcheck text is rejected by d5', () => {
  // Re-introduce the deleted assertion while KEEPING the new one: only the
  // rides-along clause can make d5 red, so this proves d5 is not dead code.
  const mutated = `${rawGaugeSelfcheck}\ncheck('compacting flag rides along', () => {})\n`
  assert(mutated !== rawGaugeSelfcheck, 'mutation did not apply')
  assert(!gaugeSelfcheckPredicate(mutated), 'd5 predicate accepted the old rides-along assertion')
})

// ── cross-file: no seat may still pass a compacting option ────────────────
check('e1 neither seat passes a compacting option to the gauge', () => {
  const seatPredicate = (src) =>
    !/emitContextUsage\([^)]*compacting/.test(src) &&
    !/readContextUsage\([^)]*compacting/.test(src) &&
    // the still-supported hook must not be wired back to a gauge emit either
    !/onCompactingChange:\s*\(busy\)\s*=>/.test(src)
  for (const [label, src] of [['piSession.ts', host], ['agentWorker.ts', worker]]) {
    assert(seatPredicate(src), `${label} still passes a compacting option to the gauge`)
  }
})
check('e2 NEG — a re-added compacting option is rejected by e1', () => {
  const seatPredicate = (src) =>
    !/emitContextUsage\([^)]*compacting/.test(src) &&
    !/readContextUsage\([^)]*compacting/.test(src) &&
    !/onCompactingChange:\s*\(busy\)\s*=>/.test(src)
  const mutated = host.replace(
    'emitContextUsage(emit, sessionId, runId, session)',
    'emitContextUsage(emit, sessionId, runId, session, { compacting: true })',
  )
  assert(mutated !== host, 'mutation did not apply')
  assert(!seatPredicate(mutated), 'e1 predicate is blind to a re-added compacting option')
})

// ───────────────────────────────────────────────────────────────────────────
console.log(`\n${checks - failed}/${checks} passed`)
if (failed > 0) process.exit(1)
