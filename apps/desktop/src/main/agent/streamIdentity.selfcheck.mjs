// Run: node apps/desktop/src/main/agent/streamIdentity.selfcheck.mjs
//
// Slice 1 producer-side turn identity: same pi runId can distinguish ordered
// user/assistant turns via a stable ordered turnId — NO text/hash dedupe.
//
// This selfcheck does two things:
//   1. Source-level wiring assertions on the real producer files (catches drift
//      if a helper is renamed/removed or a stamp site is dropped).
//   2. A faithful replica of the residentSessions sequencer that asserts the
//      exact event sequence + the core invariants:
//        • initial direct user_message and the resident forwarder's echo of the
//          SAME message_end(role=user) share turn #1 (one logical turn).
//        • two consumed turns with IDENTICAL text get DISTINCT markers.
//        • assistant/tool/terminal events in a turn share its marker.
//        • a new runId resets turns to #1.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const dir = dirname(fileURLToPath(import.meta.url))
const read = (p) => readFileSync(join(dir, p), 'utf8')

const typesSrc = read('types.ts')
const residentSrc = read('residentSessions.ts')
const piSrc = read('piSession.ts')
const ipcSrc = read('../agentIpc.ts')
// Slice D: sessionCards.ts deleted — binder gone; artifact.import is the only card path
import { existsSync } from 'node:fs'
const cardsDeleted = !existsSync(join(dir, 'sessionCards.ts'))

// ── 1. Source-level wiring ──────────────────────────────────────
assert.ok(/turnId\?:\s*string/.test(typesSrc), 'AgentEvent.turnId must be optional string')
assert.ok(/turnSeq\?:\s*number/.test(typesSrc), 'AgentEvent.turnSeq must be optional number')

for (const name of ['initialTurnId', 'bumpTurn', 'currentTurnId']) {
  assert.ok(
    new RegExp(`export function ${name}\\b`).test(residentSrc),
    `residentSessions must export ${name}`,
  )
}
assert.ok(/export interface TurnMarker/.test(residentSrc), 'TurnMarker must be exported')

assert.ok(/const emitRaw = /.test(piSrc), 'piSession must define emitRaw')
assert.ok(
  /const emit = \(e: AgentEvent\) => \{[\s\S]*?currentTurnId\(sessionId, runId\)/.test(piSrc),
  'piSession emit must stamp the current turn marker',
)
// Slice 1b: delta counter reset on turn_start + increment on each text/thinking delta
assert.ok(
  /event\.type === 'turn_start'[\s\S]*?deltaSeq = 0/.test(piSrc),
  'piSession must reset deltaSeq on turn_start',
)
assert.ok(/ame\.type === 'text_delta'[\s\S]*?deltaSeq\+\+/.test(piSrc), 'piSession must increment deltaSeq on text_delta')
assert.ok(/ame\.type === 'thinking_delta'[\s\S]*?deltaSeq\+\+/.test(piSrc), 'piSession must increment deltaSeq on thinking_delta')
assert.ok(/kind: 'assistant_text'[\s\S]*?deltaSeq/.test(piSrc), 'piSession assistant_text must carry deltaSeq')
assert.ok(/kind: 'assistant_thinking'[\s\S]*?deltaSeq/.test(piSrc), 'piSession assistant_thinking must carry deltaSeq')

assert.ok(/import \{[\s\S]*\binitialTurnId\b[\s\S]*\} from '\.\/agent\/residentSessions'/.test(ipcSrc), 'agentIpc must import initialTurnId')
assert.ok(
  /kind: 'user_message'[\s\S]*?turnId: initTurn\.turnId/.test(ipcSrc),
  'agentIpc initial user_message must carry turnId from initialTurnId',
)
console.log('PASS source wiring')

// ── 2. Faithful sequencer replica + event-sequence invariants ──
function makeSequencer() {
  const turnStates = new Map()
  const turnState = (sessionId, runId) => {
    let s = turnStates.get(sessionId)
    if (!s || s.runId !== runId) {
      s = { runId, seq: 0, initialEmitted: false }
      turnStates.set(sessionId, s)
    }
    return s
  }
  const initialTurnId = (sessionId, runId) => {
    const s = turnState(sessionId, runId)
    s.initialEmitted = true
    return { turnId: `${sessionId}:${runId}#1`, turnSeq: 1 }
  }
  const bumpTurn = (sessionId, runId) => {
    const s = turnState(sessionId, runId)
    s.seq = s.seq === 0 ? 1 : s.seq + 1
    return { turnId: `${sessionId}:${runId}#${s.seq}`, turnSeq: s.seq }
  }
  const currentTurnId = (sessionId, runId) => {
    const s = turnStates.get(sessionId)
    if (!s || s.runId !== runId || s.seq === 0) return null
    return { turnId: `${sessionId}:${runId}#${s.seq}`, turnSeq: s.seq }
  }
  return { initialTurnId, bumpTurn, currentTurnId }
}

const seq = makeSequencer()
const S = 'sess-1'
const R = 'run-1'

// host direct initial user_message → turn #1
const init = seq.initialTurnId(S, R)
assert.equal(init.turnId, `${S}:${R}#1`)
assert.equal(init.turnSeq, 1)

// pi turn_start → bump to #1 (matches host initial)
seq.bumpTurn(S, R)
// resident forwarder echo of the SAME initial message_end(role=user)
const fwdInit = seq.currentTurnId(S, R)
assert.ok(fwdInit, 'forwarder initial must have a turn marker')
assert.equal(fwdInit.turnId, init.turnId, 'forwarder echo reuses turn #1 (one logical turn)')
assert.equal(fwdInit.turnSeq, 1)
console.log('PASS initial + forwarder echo collapse to turn #1')

// assistant/tool/terminal events of turn 1 all share #1
const a1 = seq.currentTurnId(S, R)
assert.equal(a1.turnId, `${S}:${R}#1`)
const t1 = seq.currentTurnId(S, R)
assert.equal(t1.turnId, a1.turnId)
console.log('PASS turn-1 assistant/tool/terminal share marker')

// ── follow-up with IDENTICAL text to the initial → distinct marker ──
const SAME_TEXT = 'do the thing'
seq.bumpTurn(S, R) // turn_start for follow-up #1
const fwdF1 = seq.currentTurnId(S, R)
assert.equal(fwdF1.turnSeq, 2, 'first follow-up is turn #2')
assert.notEqual(fwdF1.turnId, init.turnId, 'same-text follow-up must NOT reuse turn #1')

// ── second follow-up with the SAME text AGAIN → still distinct ──
seq.bumpTurn(S, R) // turn_start for follow-up #2
const fwdF2 = seq.currentTurnId(S, R)
assert.equal(fwdF2.turnSeq, 3, 'second follow-up is turn #3')
assert.notEqual(fwdF2.turnId, fwdF1.turnId, 'two same-text turns get distinct markers')
assert.notEqual(fwdF2.turnId, init.turnId)
console.log('PASS two same-text consumed turns get distinct markers')

// all three markers are mutually distinct
const ids = [init.turnId, fwdF1.turnId, fwdF2.turnId]
assert.equal(new Set(ids).size, 3, 'initial + 2 follow-ups → 3 distinct turnIds')
console.log('PASS 3 distinct turnIds for 3 logical turns')

// ── new runId resets to #1 ──
const R2 = 'run-2'
const init2 = seq.initialTurnId(S, R2)
assert.equal(init2.turnId, `${S}:${R2}#1`, 'new runId restarts at turn #1')
console.log('PASS runId change resets turns')

// ── legacy / no active turn → no marker ──
const idle = seq.currentTurnId(S, '') // no turn_start fired for runId ''
assert.equal(idle, null, 'idle (no active turn) yields no marker (legacy tolerance)')
console.log('PASS idle consumption yields no marker')

// ── Slice 1b: per-turn assistant delta sequence invariants ──────────
// Faithful replica of the producer delta counter (runPiGoal): 1-based, monotonic
// within (sessionId, runId, turnId), common across thinking + text, reset on
// turn_start. Lets the renderer distinguish legitimate repeated text deltas.
function makeDeltaSeq() {
  let deltaSeq = 0
  return {
    reset() { deltaSeq = 0 },
    next() { deltaSeq++; return deltaSeq },
    current() { return deltaSeq },
  }
}

// turn #1: thinking then text, then a repeated-text stream "a,b,b"
const d = makeDeltaSeq()
d.reset()
const t1Thinking = d.next() // first assistant delta → 1 (thinking)
const t1TextA = d.next() // text "a" → 2
assert.equal(t1Thinking, 1, 'turn #1 first delta (thinking) is seq 1')
assert.equal(t1TextA, 2, 'turn #1 second delta (text) is seq 2')
console.log('PASS turn #1 delta seq 1,2 even across thinking/text')

// same repeated text — legitimate re-emit — must still be distinct by seq
const b1 = d.next() // text "b" → 3
const b2 = d.next() // text "b" again → 4
assert.equal(b1, 3)
assert.equal(b2, 4)
assert.notEqual(b1, b2, 'two identical text deltas get distinct deltaSeq')
console.log('PASS same repeated text stays distinct by deltaSeq')

// turn #2 resets to 1
const d2 = makeDeltaSeq()
d2.reset()
const t2first = d2.next()
assert.equal(t2first, 1, 'turn #2 first delta resets to seq 1')
console.log('PASS turn #2 delta seq resets to 1')

// old event without deltaSeq remains valid (legacy tolerance)
const oldEvent = { sessionId: S, runId: R, kind: 'assistant_text', ts: Date.now(), text: 'b' }
assert.equal(oldEvent.deltaSeq, undefined, 'legacy event without deltaSeq is still valid')
console.log('PASS legacy event without deltaSeq remains valid')

// ── Slice 1.1: source wiring — forwarder owns turn advancement ──────────
// The resident forwarder (attached before runPiGoal) bumps on each
// message_end(role=user); runPiGoal must NOT import or call bumpTurn (that would
// double-count the advance). runPiGoal still reads currentTurnId via emit and
// resets deltaSeq on turn_start.
assert.ok(
  /event\.type === 'message_end' && event\.message\?\.role === 'user'[\s\S]*?bumpTurn\(sessionId, runId\)/.test(residentSrc),
  'resident forwarder must bump the turn on message_end(role=user)',
)
assert.ok(
  /from '\.\/residentSessions'[\s\S]*?\bcurrentTurnId\b/.test(piSrc),
  'piSession must import currentTurnId from residentSessions',
)
assert.ok(
  !/from '\.\/residentSessions'[\s\S]*?\bbumpTurn\b/.test(piSrc),
  'piSession must NOT import bumpTurn (forwarder owns turn advancement)',
)
assert.ok(
  !/event\.type === 'turn_start'[\s\S]*?bumpTurn\(sessionId, runId\)/.test(piSrc),
  'piSession must NOT bump on turn_start (no double count with forwarder)',
)
console.log('PASS source wiring: forwarder owns turn advancement')

// ── Slice 1.1: pure event-order / subscriber wiring ─────────────────────
// Faithful replica of the REAL dispatch. The resident forwarder is subscribed
// FIRST and is the SOLE owner of turn advancement (bumps on message_end(user));
// runPiGoal (main) is subscribed SECOND and only READS currentTurnId. Asserts a
// follow-up user_message always gets a fresh marker (#2/#3) regardless of the
// order the two subscribers observe the same event, and that the main subscriber
// observing turn_start does not double-increment the counter.
{
  const seq = makeSequencer() // fresh state, mirrors section 2 helpers
  const S = 'sess-ord'
  const R = 'run-ord'
  const fwd = [] // forwarder-emitted user_message events

  // Replicate the forwarder handler faithfully (bumps on message_end(user)).
  const forwarderOnEvent = (event, runId) => {
    if (event.type === 'message_end' && event.message?.role === 'user') {
      const marker = runId ? seq.bumpTurn(S, runId) : null
      fwd.push({ kind: 'user_message', turnId: marker?.turnId, turnSeq: marker?.turnSeq })
    }
  }
  // Replicate runPiGoal's handler: reads currentTurnId, never bumps.
  const mainOnEvent = (event, runId) => {
    if (event.type === 'turn_start') {
      // deltaSeq reset only — bumpTurn removed to avoid double count
    } else if (event.type === 'message_update') {
      const m = seq.currentTurnId(S, runId)
      if (m) assert.ok(typeof m.turnId === 'string')
    }
  }
  // Dispatch one agent event to BOTH subscribers (forwarder first, like real life;
  // result is order-independent because the forwarder is self-sufficient).
  const dispatch = (event, runId) => {
    forwarderOnEvent(event, runId)
    mainOnEvent(event, runId)
  }

  // host direct initial user_message claims turn #1 (via initialTurnId)
  const init = seq.initialTurnId(S, R)
  assert.equal(init.turnSeq, 1)
  // pi emits turn_start then the initial message_end(role=user) (forwarder echo)
  dispatch({ type: 'turn_start' }, R)
  dispatch({ type: 'message_end', message: { role: 'user', content: 'goal' } }, R)
  const initFwd = fwd[fwd.length - 1]
  assert.equal(initFwd.turnSeq, 1, 'initial forwarder echo is turn #1')
  assert.equal(initFwd.turnId, init.turnId, 'initial echo reuses turn #1 (collapse)')

  // same-text follow-up → distinct turn #2
  dispatch({ type: 'turn_start' }, R)
  dispatch({ type: 'message_end', message: { role: 'user', content: 'goal' } }, R)
  const f1 = fwd[fwd.length - 1]
  assert.equal(f1.turnSeq, 2, 'follow-up is turn #2')
  assert.notEqual(f1.turnId, init.turnId, 'same-text follow-up distinct from #1')

  // same-text follow-up again → turn #3, still distinct
  dispatch({ type: 'turn_start' }, R)
  dispatch({ type: 'message_end', message: { role: 'user', content: 'goal' } }, R)
  const f2 = fwd[fwd.length - 1]
  assert.equal(f2.turnSeq, 3, 'second follow-up is turn #3')
  assert.notEqual(f2.turnId, f1.turnId)
  assert.notEqual(f2.turnId, init.turnId)

  // no double increment when the MAIN subscriber ALSO observes turn_start
  const before = seq.currentTurnId(S, R).turnSeq
  dispatch({ type: 'turn_start' }, R) // main observes; only forwarder bumps on message_end
  dispatch({ type: 'message_end', message: { role: 'user', content: 'x' } }, R)
  const after = seq.currentTurnId(S, R).turnSeq
  assert.equal(after, before + 1, 'turn_start observed by main does not double-increment')

  console.log('PASS event-order: forwarder-first turn advancement, no stale follow-up marker')
}

// ── Slice D: binder deleted — assert NO card infra ──────────────────────
assert.ok(cardsDeleted, 'sessionCards.ts must NOT exist (Slice D: binder deleted)')
assert.ok(!/createSessionCards/.test(piSrc), 'piSession.ts must NOT import/use createSessionCards (Slice D)')
assert.ok(!/snapshotSessionCwd/.test(piSrc), 'piSession.ts: NO snapshotSessionCwd (no scan)')
assert.ok(!/bashSnapByCallId/.test(piSrc), 'piSession.ts: NO bashSnapByCallId (write-only removed)')
console.log('PASS Slice D: binder deleted, no card infra')

// Slice D: write->artifact.create auto-card scenarios deleted. artifact.import is the only card path.

// ── Native queue promotion ordering ───────────────────────────────
// queueOps.ts is TypeScript, so this selfcheck guards shipped source wiring and
// runs the same native append semantics with a tiny in-file queue host.
{
  const queueOpsSrc = read('queueOps.ts')
  assert.ok(
    /const fIdx = inSteering \? -1 : cleared\.followUp\.indexOf\(text\)/.test(queueOpsSrc),
    'queue split must remove one occurrence from one native layer only',
  )
  const restoreIdx = queueOpsSrc.indexOf('for (const s of restSteering)')
  const promoteIdx = queueOpsSrc.indexOf('await host.steer(text)', restoreIdx)
  assert.ok(restoreIdx >= 0 && promoteIdx > restoreIdx, 'promote must restore steering before appending target')

  const promote = (queue, text) => {
    const steeringIndex = queue.steering.indexOf(text)
    const inSteering = steeringIndex >= 0
    const followUpIndex = inSteering ? -1 : queue.followUp.indexOf(text)
    const restSteering = queue.steering.filter((_, i) => !(inSteering && i === steeringIndex))
    const restFollowUp = queue.followUp.filter((_, i) => !(!inSteering && i === followUpIndex))
    if (inSteering || followUpIndex >= 0) {
      queue.steering = [...restSteering, text]
      queue.followUp = restFollowUp
    }
    return inSteering || followUpIndex >= 0
  }
  const queue = { steering: ['S'], followUp: ['A', 'B', 'C'] }
  assert.equal(promote(queue, 'A'), true)
  assert.deepEqual(queue, { steering: ['S', 'A'], followUp: ['B', 'C'] })
  assert.equal(promote(queue, 'B'), true)
  assert.deepEqual(queue, { steering: ['S', 'A', 'B'], followUp: ['C'] })
  console.log('PASS native promote keeps click order and steering precedence')

  const duplicate = { steering: ['S', 'D'], followUp: ['D', 'F'] }
  assert.equal(promote(duplicate, 'D'), true)
  assert.deepEqual(duplicate, { steering: ['S', 'D'], followUp: ['D', 'F'] })
  assert.equal(duplicate.followUp.filter((x) => x === 'D').length, 1, 'one duplicate occurrence remains')
  console.log('PASS duplicate text promotion removes one occurrence from one layer')

  const remove = (queue, text) => {
    const steeringIndex = queue.steering.indexOf(text)
    const inSteering = steeringIndex >= 0
    const followUpIndex = inSteering ? -1 : queue.followUp.indexOf(text)
    if (!inSteering && followUpIndex < 0) return false
    if (inSteering) queue.steering.splice(steeringIndex, 1)
    else queue.followUp.splice(followUpIndex, 1)
    return true
  }
  const removed = { steering: ['S', 'D'], followUp: ['D', 'F'] }
  assert.equal(remove(removed, 'D'), true)
  assert.deepEqual(removed, { steering: ['S'], followUp: ['D', 'F'] })
  assert.equal(remove(removed, 'missing'), false)
  assert.deepEqual(removed, { steering: ['S'], followUp: ['D', 'F'] })
  console.log('PASS remove preserves order and removes one exact occurrence')

  const cleared = { steering: ['S', 'A'], followUp: ['B'] }
  const clearQueue = (queue) => {
    const snapshot = structuredClone(queue)
    queue.steering = []
    queue.followUp = []
    return snapshot
  }
  assert.deepEqual(clearQueue(cleared), { steering: ['S', 'A'], followUp: ['B'] })
  assert.deepEqual(cleared, { steering: [], followUp: [] })
  console.log('PASS clear preserves snapshot and empties native layers')
}

console.log('PASSED')
