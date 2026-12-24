#!/usr/bin/env node
/**
 * completionChime selfcheck — pins the native host completion chime replacing
 * the retired `three-tone-chime` plugin.
 *
 * Run: node --import tsx apps/desktop/src/renderer/src/chat/completionChime.selfcheck.mjs
 *
 * Why: the old plugin lived in a pack whose uninstall silently killed the chime.
 * The host now owns the listener + WebAudio arpeggio, so these assertions pin
 * the done-event gating, runId dedupe, setting gate, missing-AudioContext
 * tolerance, and the exact C5/E5/G5 tones.
 */
import assert from 'node:assert/strict'

const { CHIME_FREQUENCIES, playCompletionChime, createCompletionChimeListener } = await import('./completionChime.ts')

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`ok - ${name}`)
  } catch (e) {
    failed++
    console.error(`FAIL - ${name}: ${e && e.message ? e.message : e}`)
  }
}

function makeMockContext({ state = 'running', resumeTo = 'running' } = {}) {
  const notes = []
  const created = { oscillators: 0, gains: 0 }
  const ctx = {
    state,
    currentTime: 1,
    destination: { name: 'destination' },
    resumeCalls: 0,
    resume: async () => {
      ctx.resumeCalls++
      ctx.state = resumeTo
    },
    createOscillator: () => {
      created.oscillators++
      const osc = {
        type: '',
        frequency: { value: 0 },
        connected: null,
        started: null,
        stopped: null,
        connect(node) { this.connected = node },
        start(t) { this.started = t },
        stop(t) { this.stopped = t },
      }
      notes.push(osc)
      return osc
    },
    createGain: () => {
      created.gains++
      const gain = {
        ramp: [],
        connected: null,
        gain: {
          value: 1,
          setValueAtTime(v, t) { gain.ramp.push(['set', v, t]) },
          exponentialRampToValueAtTime(v, t) { gain.ramp.push(['exp', v, t]) },
        },
        connect(node) { this.connected = node },
      }
      return gain
    },
  }
  return { ctx, notes, created }
}

check('CHIME_FREQUENCIES are exact C5 E5 G5', () => {
  assert.deepEqual([...CHIME_FREQUENCIES], [523.25, 659.25, 783.99])
})

check('plays on kind done when enabled', () => {
  let plays = 0
  const onEvent = createCompletionChimeListener({ isEnabled: () => true, play: () => { plays++ } })
  onEvent({ kind: 'done', runId: 'r1' })
  assert.equal(plays, 1)
})

check('dedupes duplicate runId deliveries', () => {
  let plays = 0
  const onEvent = createCompletionChimeListener({ isEnabled: () => true, play: () => { plays++ } })
  onEvent({ kind: 'done', runId: 'r1' })
  onEvent({ kind: 'done', runId: 'r1' })
  onEvent({ kind: 'done', runId: 'r1' })
  assert.equal(plays, 1)
})

check('plays again on a new runId', () => {
  let plays = 0
  const onEvent = createCompletionChimeListener({ isEnabled: () => true, play: () => { plays++ } })
  onEvent({ kind: 'done', runId: 'r1' })
  onEvent({ kind: 'done', runId: 'r2' })
  assert.equal(plays, 2)
})

check('silent when disabled', () => {
  let plays = 0
  let enabled = false
  const onEvent = createCompletionChimeListener({ isEnabled: () => enabled, play: () => { plays++ } })
  onEvent({ kind: 'done', runId: 'r1' })
  enabled = true
  onEvent({ kind: 'done', runId: 'r1' })
  assert.equal(plays, 1, 'disabled run ignored without consuming runId; enabled replays it once')
})

check('ignores error / cancelled / assistant_text / missing runId / null event', () => {
  let plays = 0
  const onEvent = createCompletionChimeListener({ isEnabled: () => true, play: () => { plays++ } })
  onEvent({ kind: 'error', runId: 'r1' })
  onEvent({ kind: 'cancelled', runId: 'r2' })
  onEvent({ kind: 'assistant_text', runId: 'r3' })
  onEvent({ kind: 'done' })
  onEvent({ kind: 'done', runId: '' })
  onEvent(null)
  onEvent(undefined)
  assert.equal(plays, 0)
})

check('degrades cleanly without AudioContext or webkitAudioContext', () => {
  const savedAC = globalThis.AudioContext
  const savedWAC = globalThis.webkitAudioContext
  try {
    delete globalThis.AudioContext
    delete globalThis.webkitAudioContext
    assert.doesNotThrow(() => playCompletionChime())
    assert.doesNotThrow(() => playCompletionChime(() => null))
    assert.doesNotThrow(() => playCompletionChime(() => undefined))
  } finally {
    if (savedAC !== undefined) globalThis.AudioContext = savedAC
    if (savedWAC !== undefined) globalThis.webkitAudioContext = savedWAC
  }
})

check('a throwing ctx factory / oscillator never escapes', () => {
  assert.doesNotThrow(() => playCompletionChime(() => { throw new Error('boom') }))
  const broken = {
    state: 'running',
    currentTime: 0,
    destination: {},
    createOscillator() { throw new Error('audio broken') },
    createGain() { throw new Error('audio broken') },
  }
  assert.doesNotThrow(() => playCompletionChime(() => broken))
  let plays = 0
  const onEvent = createCompletionChimeListener({ isEnabled: () => true, play: () => { plays++; throw new Error('play failed') } })
  assert.doesNotThrow(() => onEvent({ kind: 'done', runId: 'r-throw' }))
  assert.equal(plays, 1)
})

check('plays exact C5/E5/G5 sine tones on a running mock AudioContext', () => {
  const { ctx, notes, created } = makeMockContext({ state: 'running' })
  playCompletionChime(() => ctx)
  assert.equal(notes.length, 3)
  assert.equal(created.gains, 3)
  assert.deepEqual(notes.map((o) => o.frequency.value), [523.25, 659.25, 783.99])
  assert.ok(notes.every((o) => o.type === 'sine'))
  assert.ok(notes.every((o, i) => Math.abs(o.started - (1.02 + i * 0.15)) < 1e-9), 'staggered 0.15s arpeggio')
  assert.ok(notes.every((o) => Math.abs(o.stopped - (o.started + 0.32)) < 1e-9))
  assert.ok(notes.every((o) => o.connected && o.connected.connected === ctx.destination))
})

const resumeResult = await (async () => {
  const { ctx, notes } = makeMockContext({ state: 'suspended', resumeTo: 'running' })
  playCompletionChime(() => ctx)
  const resumeCalls = ctx.resumeCalls
  const before = notes.length
  await Promise.resolve()
  await Promise.resolve()
  return { resumeCalls, before, notes: notes.map((o) => o.frequency.value) }
})()
check('suspended AudioContext resumes exactly once, schedules after resume resolves', () => {
  assert.equal(resumeResult.resumeCalls, 1)
  assert.equal(resumeResult.before, 0, 'does not schedule while suspended')
  assert.deepEqual(resumeResult.notes, [523.25, 659.25, 783.99])
})

console.log(`\ncompletionChime.selfcheck.mjs: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
