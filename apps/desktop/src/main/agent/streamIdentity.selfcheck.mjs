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
const cardsSrc = read('sessionCards.ts')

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
assert.ok(/onEvent: emitRaw/.test(piSrc), 'piSession cards must use emitRaw (no turn stamp)')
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

// ── Slice: async artifact card keeps originating turn marker ──────────────
// Source wiring: createSessionCards must accept a source-time marker resolver,
// capture it per originating call id at tool_execution_start, and attach it to
// the synthetic artifact.create tool_end (so a late import keeps turn #1 even
// after turn #2 begins). Fail-open when no resolver / no active turn.
assert.ok(/export function createSessionCards\(/.test(cardsSrc), 'sessionCards must export createSessionCards')
assert.ok(/getCurrentMarker\??:/.test(cardsSrc), 'createSessionCards opts must accept getCurrentMarker')
assert.ok(/markerByCallId/.test(cardsSrc), 'sessionCards must capture marker per call id')
assert.ok(
  /tool_execution_start' && id\)[\s\S]*?captureMarker\(id\)/.test(cardsSrc),
  'sessionCards must capture marker at tool_execution_start',
)
assert.ok(/emitFakeCreateCard\([\s\S]*?(marker|CapturedMarker)/.test(cardsSrc), 'emitFakeCreateCard must receive the captured marker')
assert.ok(/turnId: marker\.turnId/.test(cardsSrc), 'fake create must attach turnId from captured marker')
assert.ok(/turnSeq: marker\.turnSeq/.test(cardsSrc), 'fake create must attach turnSeq from captured marker')
assert.ok(/onEvent: emitRaw/.test(piSrc), 'piSession cards must still use emitRaw (marker carried verbatim)')

// ── Slice 1A fix: synthetic card must NOT claim a real toolCallId ──────────
// The synthetic artifact.create is a card-import side effect, not a real pi tool
// call. Stamping the originating write/bash toolCallId onto it collides with the
// REAL tool:result identity on the plugin bus, so the fake event must emit an
// id-less { name } call. The originating id stays a marker-map KEY only.
assert.ok(
  /call: \{ name: 'artifact\.create' \}/.test(cardsSrc),
  'synthetic artifact.create must emit an id-less { name } call',
)
assert.ok(
  !/toolCallId/.test(cardsSrc.match(/call: \{[^}]*\}/)[0]),
  'synthetic artifact.create call must not carry toolCallId',
)
assert.ok(
  !/toolCallId/.test(cardsSrc.match(/type CapturedMarker = [^\n]*/)[0]),
  'CapturedMarker must be turn-only (no toolCallId member)',
)
assert.ok(
  !/\{\s*\.\.\.m,\s*toolCallId:/.test(cardsSrc),
  'captureMarker must not fold the originating toolCallId into the marker',
)
// The originating id is still the MAP KEY that ties a call to its marker.
assert.ok(
  /markerByCallId\.set\(id,[^)]*\)/.test(cardsSrc),
  'marker map must remain keyed on the originating call id',
)
console.log('PASS source wiring: synthetic card carries no toolCallId')

// ── Slice 1A fix: one bash call → marker captured ONCE, shared by all files ──
// Deleting the marker per generated file left every file after the first
// markerless. The marker must be taken once per CALL and reused across the whole
// synchronous card-scheduling loop for that call.
assert.ok(
  !/if \(callId\) markerByCallId\.delete\(callId\)/.test(cardsSrc),
  'queueCard must not delete the marker (per-file consumption drops the 2nd+ file marker)',
)
assert.ok(
  /function takeMarker\(/.test(cardsSrc),
  'sessionCards must take the marker once per originating call',
)
assert.ok(
  /const marker = takeMarker\(id\)[\s\S]*?for \(const n of after\) if \(!before\.has\(n\)\) queueCard\(n, marker\)/.test(cardsSrc),
  'bash loop must reuse ONE captured marker for every new file',
)
assert.ok(
  /function queueCard\(n: string, marker: CapturedMarker\)/.test(cardsSrc),
  'queueCard must receive the marker, not the call id',
)
assert.ok(
  /queueCard\(basename\(path\), takeMarker\(id\)\)/.test(cardsSrc),
  'write path must still take its marker once per call',
)
console.log('PASS source wiring: bash takes one marker for all generated files')
assert.ok(
  /createSessionCards\([\s\S]*?getCurrentMarker: \(\) => currentTurnId\(sessionId, runId\)/.test(piSrc),
  'piSession must wire currentTurnId as the marker resolver for cards',
)
console.log('PASS source wiring: async card carries originating turn marker')

// ── Faithful replica: late import keeps turn #1 ────────────────────────────
// Mirrors createSessionCards capture-and-carry (marker captured source-time,
// attached at async completion). A deferred import lets us advance to turn #2
// BEFORE the import resolves, then assert the emitted card still shows turn #1.
function basenameOf(p) {
  const i = p.lastIndexOf('/')
  const j = p.lastIndexOf('\\\\')
  return p.slice(Math.max(i, j) + 1)
}
function makeCards({ getCurrentMarker, importFile, shouldAutoCard = () => true, bashNewFiles = () => [] }) {
  const writeArgsByCallId = new Map()
  const markerByCallId = new Map()
  const emitted = []
  let pending = []
  const captureMarker = (id) => {
    if (!id || markerByCallId.has(id)) return
    // Turn marker ONLY — the synthetic card is not a real tool call, so the
    // originating id is a map key and is never copied into the emitted event.
    markerByCallId.set(id, getCurrentMarker ? getCurrentMarker() : null)
  }
  // Consumed ONCE per originating call, never per generated file.
  const takeMarker = (id) => {
    const m = markerByCallId.get(id) ?? null
    markerByCallId.delete(id)
    return m
  }
  const emitFakeCreateCard = (meta, marker) => {
    emitted.push({
      kind: 'tool_end',
      // No toolCallId: a synthetic card must never claim a real tool-call identity.
      call: { name: 'artifact.create' },
      ok: true,
      result: meta,
      ...(marker && marker.turnId !== undefined ? { turnId: marker.turnId } : {}),
      ...(marker && marker.turnSeq !== undefined ? { turnSeq: marker.turnSeq } : {}),
    })
  }
  const queueCard = (n, marker) => {
    if (!shouldAutoCard(n)) return
    pending.push(
      importFile({ name: n }).then((meta) => {
        if (!meta) return
        emitFakeCreateCard(meta, marker)
      }).catch(() => {}),
    )
  }
  const onFrame = (f) => {
    if (!f || typeof f !== 'object') return
    const id = typeof f.toolCallId === 'string' ? f.toolCallId : ''
    const name = typeof f.toolName === 'string' ? f.toolName : ''
    if (f.type === 'tool_execution_start' && id) {
      if (name === 'write') writeArgsByCallId.set(id, f.args)
      captureMarker(id)
      return
    }
    if (f.type !== 'tool_execution_end' || !id || f.isError) return
    captureMarker(id)
    if (name === 'write') {
      const path = writeArgsByCallId.get(id)?.path
      writeArgsByCallId.delete(id)
      if (typeof path === 'string' && path) queueCard(basenameOf(path), takeMarker(id))
    } else if (name === 'bash') {
      // ONE marker for the whole call, taken BEFORE the per-file loop and reused
      // for every new file — mirrors the real snapshotSessionCwd before/after diff.
      const marker = takeMarker(id)
      for (const n of bashNewFiles(id)) queueCard(n, marker)
    }
  }
  const flush = async () => { if (pending.length === 0) return; await Promise.all(pending.splice(0)) }
  return { onFrame, flush, emitted, pending }
}

// turn marker source mirrors residentSessions.currentTurnId
let liveSeq = 0
const currentTurnId = () => (liveSeq === 0 ? null : { turnId: `turn#${liveSeq}`, turnSeq: liveSeq })

// deferred import: resolve it manually to simulate a slow session-cwd import
function defer() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

// Scenario: turn #1 write → queued import; turn #2 begins BEFORE import resolves.
{
  const d = defer()
  const cards = makeCards({
    getCurrentMarker: currentTurnId,
    importFile: () => d.promise.then(() => ({ id: 'art-1', format: 'text', title: 'f.txt' })),
  })
  liveSeq = 1 // turn #1 active
  cards.onFrame({ type: 'tool_execution_start', toolName: 'write', toolCallId: 'call-1', args: { path: '/cwd/f.txt' } })
  cards.onFrame({ type: 'tool_execution_end', toolName: 'write', toolCallId: 'call-1', isError: false })
  assert.equal(cards.pending.length, 1, 'card import queued during turn #1')
  // turn #2 begins before the import resolves
  liveSeq = 2
  d.resolve() // import now resolves
  await cards.flush()
  assert.equal(cards.emitted.length, 1, 'exactly one synthetic create emitted')
  assert.equal(cards.emitted[0].turnId, 'turn#1', 'delayed card keeps originating turn #1')
  assert.equal(cards.emitted[0].turnSeq, 1, 'delayed card keeps turnSeq #1')
  // and crucially NOT the now-current turn #2
  assert.notEqual(cards.emitted[0].turnId, 'turn#2', 'delayed card must not leak turn #2 marker')
  console.log('PASS late import keeps originating turn #1 after turn #2 starts')
}

// Scenario: markerless legacy — no active turn at capture time → no turnId.
{
  const d = defer()
  const cards = makeCards({
    getCurrentMarker: currentTurnId,
    importFile: () => d.promise.then(() => ({ id: 'art-2', format: 'text', title: 'g.txt' })),
  })
  liveSeq = 0 // no active turn
  cards.onFrame({ type: 'tool_execution_start', toolName: 'write', toolCallId: 'call-2', args: { path: '/cwd/g.txt' } })
  cards.onFrame({ type: 'tool_execution_end', toolName: 'write', toolCallId: 'call-2', isError: false })
  d.resolve()
  await cards.flush()
  assert.equal(cards.emitted[0].turnId, undefined, 'markerless legacy: no turnId when idle')
  assert.equal(cards.emitted[0].turnSeq, undefined, 'markerless legacy: no turnSeq when idle')
  console.log('PASS markerless legacy stays valid (no active turn)')
}

// Scenario: resolver omitted (sandboxed worker) → markerless, still emits.
{
  const d = defer()
  const cards = makeCards({
    importFile: () => d.promise.then(() => ({ id: 'art-3', format: 'text', title: 'h.txt' })),
  })
  liveSeq = 1 // active, but no resolver supplied
  cards.onFrame({ type: 'tool_execution_start', toolName: 'write', toolCallId: 'call-3', args: { path: '/cwd/h.txt' } })
  cards.onFrame({ type: 'tool_execution_end', toolName: 'write', toolCallId: 'call-3', isError: false })
  d.resolve()
  await cards.flush()
  assert.equal(cards.emitted.length, 1, 'resolver omitted still emits a card')
  assert.equal(cards.emitted[0].turnId, undefined, 'resolver omitted → markerless (fail-open)')
  console.log('PASS resolver-omitted path stays markerless (fail-open)')
}

// Scenario: bash new-file import also carries the originating turn marker.
{
  const d = defer()
  const cards = makeCards({
    getCurrentMarker: currentTurnId,
    importFile: () => d.promise.then(() => ({ id: 'art-4', format: 'text', title: 'b.txt' })),
    bashNewFiles: (id) => (id === 'call-4' ? ['b.txt'] : []),
  })
  liveSeq = 1
  cards.onFrame({ type: 'tool_execution_start', toolName: 'bash', toolCallId: 'call-4' })
  cards.onFrame({ type: 'tool_execution_end', toolName: 'bash', toolCallId: 'call-4', isError: false })
  // snapshot diff yields one new file → queueCard(name, callId) with turn #1 marker
  liveSeq = 2 // turn #2 begins before import resolves
  d.resolve()
  await cards.flush()
  assert.equal(cards.emitted.length, 1, 'bash new-file import emits one card')
  assert.equal(cards.emitted[0].turnId, 'turn#1', 'bash card keeps originating turn #1')
  assert.equal(cards.emitted[0].turnSeq, 1)
  console.log('PASS bash new-file card keeps originating turn #1')
}

// ── Slice 1A fix: synthetic card never claims a real toolCallId ────────────
// The originating write/bash toolCallId is a marker-map key, NOT an event field.
// Copying it into the fake artifact.create would collide with the real tool:result
// identity on the plugin bus.
{
  const d = defer()
  const cards = makeCards({
    getCurrentMarker: currentTurnId,
    importFile: () => d.promise.then(() => ({ id: 'art-5', format: 'text', title: 'no-id.txt' })),
  })
  liveSeq = 1
  const ORIGIN_ID = 'call-real-5'
  cards.onFrame({ type: 'tool_execution_start', toolName: 'write', toolCallId: ORIGIN_ID, args: { path: '/cwd/no-id.txt' } })
  cards.onFrame({ type: 'tool_execution_end', toolName: 'write', toolCallId: ORIGIN_ID, isError: false })
  d.resolve()
  await cards.flush()
  assert.equal(cards.emitted.length, 1, 'one synthetic create emitted')
  const ev = cards.emitted[0]
  assert.ok(!('toolCallId' in ev.call), 'synthetic artifact.create must have NO toolCallId field')
  assert.equal(ev.call.toolCallId, undefined, 'synthetic artifact.create toolCallId is undefined')
  assert.notEqual(ev.call.toolCallId, ORIGIN_ID, 'synthetic card must not claim the originating call id')
  assert.equal(ev.call.name, 'artifact.create', 'call name is preserved')
  // turn association is STILL carried, so the fix does not regress slice-1 behavior
  assert.equal(ev.turnId, 'turn#1', 'synthetic card keeps turn association without an id')
  assert.equal(ev.turnSeq, 1)
  console.log('PASS synthetic card has no toolCallId (turn marker preserved)')
}

// ── Slice 1A fix: two files from ONE bash call share the same turn marker ──
// Previously the marker was deleted on the first generated file, so the second
// card resolved markerless. Both must now get the exact captured source marker.
{
  const d = defer()
  const cards = makeCards({
    getCurrentMarker: currentTurnId,
    importFile: ({ name }) => d.promise.then(() => ({ id: `art-${name}`, format: 'text', title: name })),
    bashNewFiles: (id) => (id === 'call-6' ? ['one.txt', 'two.txt'] : []),
  })
  liveSeq = 1 // turn #1 active at capture time
  cards.onFrame({ type: 'tool_execution_start', toolName: 'bash', toolCallId: 'call-6' })
  cards.onFrame({ type: 'tool_execution_end', toolName: 'bash', toolCallId: 'call-6', isError: false })
  assert.equal(cards.pending.length, 2, 'both new files queued')
  liveSeq = 2 // turn #2 begins BEFORE the imports resolve
  d.resolve()
  await cards.flush()
  assert.equal(cards.emitted.length, 2, 'two synthetic creates emitted')
  for (const [i, ev] of cards.emitted.entries()) {
    assert.equal(ev.turnId, 'turn#1', `bash file #${i + 1} keeps originating turn #1`)
    assert.equal(ev.turnSeq, 1, `bash file #${i + 1} keeps originating turnSeq #1`)
    assert.notEqual(ev.turnId, 'turn#2', `bash file #${i + 1} must not leak turn #2`)
    assert.ok(!('toolCallId' in ev.call), `bash file #${i + 1} synthetic card has no toolCallId`)
  }
  assert.equal(
    cards.emitted[0].turnId,
    cards.emitted[1].turnId,
    'two files from the same bash call share the exact same turn marker',
  )
  assert.equal(cards.emitted[0].turnSeq, cards.emitted[1].turnSeq, 'both share the same turnSeq')
  console.log('PASS two files from one bash share the same source turn marker')
}

// ── Slice 1A fix: late resolution after the NEXT turn keeps the original marker ──
// Extends the existing late-import case with the no-toolCallId invariant: the
// marker is captured source-time, so advancing to turn #2 (and even resolving
// after a further bump) cannot re-derive or drop it.
{
  const d = defer()
  const cards = makeCards({
    getCurrentMarker: currentTurnId,
    importFile: () => d.promise.then(() => ({ id: 'art-7', format: 'text', title: 'late.txt' })),
  })
  liveSeq = 1
  cards.onFrame({ type: 'tool_execution_start', toolName: 'write', toolCallId: 'call-7', args: { path: '/cwd/late.txt' } })
  cards.onFrame({ type: 'tool_execution_end', toolName: 'write', toolCallId: 'call-7', isError: false })
  liveSeq = 2 // next turn begins
  liveSeq = 3 // and AGAIN — resolution is now two turns late
  d.resolve()
  await cards.flush()
  assert.equal(cards.emitted.length, 1, 'one delayed synthetic create emitted')
  const ev = cards.emitted[0]
  assert.equal(ev.turnId, 'turn#1', 'card resolved two turns late still carries turn #1')
  assert.equal(ev.turnSeq, 1)
  assert.notEqual(ev.turnId, 'turn#3', 'card must not derive the now-current turn #3')
  assert.ok(!('toolCallId' in ev.call), 'late card still carries no toolCallId')
  console.log('PASS late resolution after the next turn keeps the original marker')
}

// ── Slice 1A fix: legacy markerless (no active turn) still emits, no id ────
{
  const d = defer()
  const cards = makeCards({
    getCurrentMarker: currentTurnId,
    importFile: () => d.promise.then(() => ({ id: 'art-8', format: 'text', title: 'legacy.txt' })),
  })
  liveSeq = 0 // no active turn at capture time
  cards.onFrame({ type: 'tool_execution_start', toolName: 'write', toolCallId: 'call-8', args: { path: '/cwd/legacy.txt' } })
  cards.onFrame({ type: 'tool_execution_end', toolName: 'write', toolCallId: 'call-8', isError: false })
  d.resolve()
  await cards.flush()
  assert.equal(cards.emitted.length, 1, 'markerless legacy still emits a card')
  const ev = cards.emitted[0]
  assert.equal(ev.turnId, undefined, 'legacy markerless: no turnId')
  assert.equal(ev.turnSeq, undefined, 'legacy markerless: no turnSeq')
  assert.ok(!('toolCallId' in ev.call), 'legacy markerless card still has no toolCallId')
  console.log('PASS legacy markerless remains valid and id-less')
}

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
