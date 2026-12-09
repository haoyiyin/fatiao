// Run: node --import tsx apps/desktop/src/renderer/src/hooks/frameCoalesce.selfcheck.mjs
//
// #318 — regression guard for the frame coalescer's deltaSeq watermark.
//
// `coalesceAssistantDelta` merges [seq 1, seq 2, seq 3] into ONE event. Before
// this fix the merged event carried only `deltaSeq: 3`, so `markDelta` could
// never advance the contiguous watermark past 0 (1 and 2 were never marked) and
// the persisted `Message.deltaSeq` stayed 0. A reattach/rehydrate then replayed
// 1..3 on top of text already on screen (duplicate). The coalesced event now
// carries every swallowed seq (`deltaSeqSpans`) and the stream applier marks
// them in order.
//
// The test drives the REAL exported functions (jiti, same loader as the
// neighbouring useAgentBridge selfchecks). The negative control feeds the OLD
// merged shape (latest seq only) and proves it leaves the watermark at 0, so
// the assertion can actually catch the regression.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createJiti } from 'jiti'

const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(import.meta.url, { jsx: true })
const mod = await jiti.import('./useAgentBridge.ts')
const { coalesceAssistantDelta, applyAgentEvent } = mod

let passed = 0
let failed = 0
function test(name, fn) {
  try {
    fn()
    console.log(`✓ ${name}`)
    passed++
  } catch (e) {
    console.log(`✗ ${name}: ${e.message}`)
    failed++
  }
}

const delta = (seq, text) => ({
  kind: 'assistant_text',
  sessionId: 's1',
  runId: 'r1',
  turnId: 't1',
  text,
  deltaSeq: seq,
})

const apply = (event, stream, actions) =>
  applyAgentEvent(event, (a) => actions.push(a), stream, 'en')

test('coalesced delta carries every swallowed seq (1,2,3)', () => {
  const merged = coalesceAssistantDelta(
    coalesceAssistantDelta(delta(1, 'a'), delta(2, 'b')),
    delta(3, 'c'),
  )
  assert.equal(merged.text, 'abc')
  assert.equal(merged.deltaSeq, 3)
  assert.deepEqual(merged.deltaSeqSpans, [1, 2, 3], 'spans must preserve the contiguous range')
})

test('applying the coalesced delta persists the contiguous watermark (3, not 0)', () => {
  const stream = new Map()
  const actions = []
  apply(
    coalesceAssistantDelta(coalesceAssistantDelta(delta(1, 'a'), delta(2, 'b')), delta(3, 'c')),
    stream,
    actions,
  )
  const append = actions.find((a) => a.type === 'message/append')
  assert.ok(append, 'first coalesced delta appends a row')
  assert.equal(append.message.content, 'abc')
  assert.equal(append.message.deltaSeq, 3, 'persisted watermark must reach the latest merged seq')
})

test('re-delivery of the same coalesced range is a no-op', () => {
  const stream = new Map()
  const actions = []
  const merged = coalesceAssistantDelta(
    coalesceAssistantDelta(delta(1, 'a'), delta(2, 'b')),
    delta(3, 'c'),
  )
  apply(merged, stream, actions)
  const updatesBefore = actions.filter((a) => a.type === 'message/update').length
  apply(merged, stream, actions)
  const updatesAfter = actions.filter((a) => a.type === 'message/update').length
  assert.equal(updatesAfter, updatesBefore, 'replayed range must not duplicate text')
})

test('a later coalesced range continues from the watermark', () => {
  const stream = new Map()
  const actions = []
  apply(
    coalesceAssistantDelta(coalesceAssistantDelta(delta(1, 'a'), delta(2, 'b')), delta(3, 'c')),
    stream,
    actions,
  )
  apply(coalesceAssistantDelta(delta(4, 'd'), delta(5, 'e')), stream, actions)
  const updates = actions.filter((a) => a.type === 'message/update')
  assert.ok(updates.length > 0, 'second range updates the row')
  assert.equal(updates[updates.length - 1].deltaSeq, 5)
  assert.equal(updates[updates.length - 1].content, 'abcde')
})

test('negative control: legacy merged shape (latest seq only) leaves watermark at 0', () => {
  const stream = new Map()
  const actions = []
  // The pre-fix coalescer returned exactly this: last event spread + joined text.
  apply({ ...delta(3, 'abc') }, stream, actions)
  const append = actions.find((a) => a.type === 'message/append')
  assert.ok(append)
  assert.equal(append.message.deltaSeq, 0, 'without spans the contiguous watermark cannot advance')
})

// ---------------------------------------------------------------------------
// Source guards pinned to the same defects (tool duration + rehydrate).
// ---------------------------------------------------------------------------
const sessionSrc = readFileSync(join(here, '..', 'state', 'SessionContext.tsx'), 'utf8')

function assertToolFinalizeKeepsDuration(src) {
  assert.match(
    src,
    /durationMs:\s*action\.durationMs\s*\?\?\s*m\.durationMs/,
    'message/toolFinalize must preserve the measured duration',
  )
}

function assertRehydrateChecksExistence(src) {
  const guards = src.match(/sessionStillExists\(\)/g) ?? []
  assert.ok(guards.length >= 3, `async rehydrate must re-check existence before dispatch (found ${guards.length})`)
}

test('source: toolFinalize writes durationMs', () => {
  assertToolFinalizeKeepsDuration(sessionSrc)
})

test('source: async rehydrate guards deleted sessions', () => {
  assertRehydrateChecksExistence(sessionSrc)
})

test('negative control: source guards reject the pre-fix shapes', () => {
  assert.throws(
    () => assertToolFinalizeKeepsDuration(sessionSrc.replace(/durationMs:\s*action\.durationMs\s*\?\?\s*m\.durationMs/, '')),
    /toolFinalize/,
  )
  assert.throws(
    () => assertRehydrateChecksExistence(sessionSrc.replace(/sessionStillExists\(\)/g, 'true')),
    /rehydrate/,
  )
})

console.log(`frameCoalesce.selfcheck: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
