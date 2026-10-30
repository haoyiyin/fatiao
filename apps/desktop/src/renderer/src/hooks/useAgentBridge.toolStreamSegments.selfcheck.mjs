// Run: node --import tsx apps/desktop/src/renderer/src/hooks/useAgentBridge.toolStreamSegments.selfcheck.mjs
//
// QA-196 (#196) — "a turn whose tool row fails renders no answer text live".
//
// The evidence is captured, not guessed: /home/user/qa1029/forensics196 holds two
// real mac turns (`orig-053702*`, session 01a18999). Both transcripts end with the
// same answer and both live streams lost it. The exact sequence, derived from
// `orig-053702.jsonl` (transcript) + `orig-053702-ui.jsonl` (renderer delta log):
//
//   1. user_message            "What is my QA29 laundry code? Answer with the code only."
//   2. assistant_thinking      "QA29 is unknown; search memory/knowledge bases."
//   3. tool_start/end          plugin.agents.agent-memory-search   ok:false  (Chinese error)
//   4. tool_start/end          memory_search                       ok:true
//   5. assistant_text          "BANANA-7731"     <-- sub-stream, deltaSeq restarts at 1
//   6. done
//
// THE MECHANISM (proved below against the pre-fix source as well as by behavior):
// `deltaSeq` is documented "1-based monotonic within one logical turn", but the
// producer resets it on pi's `turn_start`, and pi emits one `turn_start` per
// assistant response — including the one that follows a tool round-trip. The
// host's turn marker does NOT advance there (only a consumed user `message_end`
// calls `bumpTurn`), so step 5 lands on the SAME `streamKeyFor` key as step 2 and
// every one of its seqs was already in `deltaSeqs` ⇒ dropped as "already applied".
// A reload projects the transcript and therefore showed the answer.
//
// This file loads the REAL module (jiti, jsx) and drives the REAL `applyAgentEvent`
// with a reducer-faithful fake dispatch: `message/append` + `message/update` are
// folded into the rows a user would see, exactly like SessionContext's reducer.
//
// Groups:
//   [A] the captured QA-196 sequence paints the answer (the fix)
//   [B] negative control: replayed duplicate assistant_text (same seq) still dropped
//   [C] negative control: append-only legacy event (no seq) still concatenates
//   [D] negative control: a merely DELAYED in-order seq is not mistaken for a restart
//   [E] source guards: the restart detection is ordering-based and remains bounded
//   [F] the falsifier: mutating the real source back to the pre-fix dedupe must
//       make [A] fail (asserted programmatically, not by hand)

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createJiti } from 'jiti'

const here = dirname(fileURLToPath(import.meta.url))
const SRC_PATH = process.env['FATIAO_USEAGENTBRIDGE_SRC'] || join(here, 'useAgentBridge.ts')
const jiti = createJiti(import.meta.url, { jsx: true })

// ── reducer-faithful fake dispatch ────────────────────────────────────────────
/** Fold the two actions the assistant stream uses into the rows a user sees.
 * `message/append` adds a row; `message/update` patches it in place (content /
 * thinking / durationMs) — the same fields SessionContext's reducer writes. */
function makeSink() {
  const rows = new Map()
  const actions = []
  const dispatch = (a) => {
    actions.push(a)
    if (a.type === 'message/append') {
      rows.set(a.message.id, {
        id: a.message.id,
        role: a.message.role,
        content: a.message.content ?? '',
        thinking: a.message.thinking ?? '',
        durationMs: a.message.durationMs,
        deltaSeq: a.message.deltaSeq,
        runId: a.message.runId,
        turnId: a.message.turnId,
      })
      return
    }
    if (a.type === 'message/update') {
      const r = rows.get(a.messageId)
      if (!r) return
      if (a.content !== undefined) r.content = a.content
      if (a.thinking !== undefined) r.thinking = a.thinking
      if (a.durationMs !== undefined) r.durationMs = a.durationMs
      if (a.deltaSeq !== undefined) r.deltaSeq = a.deltaSeq
      if (a.thinkingCollapsed !== undefined) r.thinkingCollapsed = a.thinkingCollapsed
    }
  }
  return { rows, actions, dispatch }
}

/** The rows a user would actually read: assistant bubbles in order. */
const assistantRows = (sink) =>
  [...sink.rows.values()].filter((r) => r.role === 'assistant')
/** The concatenation of every visible assistant bubble — what the user sees. */
const liveAnswerText = (sink) =>
  assistantRows(sink).map((r) => r.content).join('')

const SID = '01a18999-4000-74c9-be34-ad09d158b269'
const RUN = 'run-01a18999'
const TURN = `${SID}:${RUN}#1`
const ev = (o, extra) => ({ sessionId: SID, runId: RUN, turnId: TURN, ...o, ...(extra ? { extra } : {}) })

// ── the exact captured sequence (steps 2..6; the user row is not a stream row) ─
/** From `orig-053702.jsonl`: thinking, agent-memory-search (isError), memory_search,
 *  then the assistant text `BANANA-7731`. The producer's deltaSeq is 1-based per
 *  assistant response, so the answer RESTARTS at 1 — that restart is the defect. */
function qa196Sequence() {
  // The provider streams the thinking too (the live log shows one `thinkingCollapsed`
  // patch per chunk); chunking it is what makes the pre-fix loss TOTAL rather than
  // partial — the answer's seqs are all inside the thinking's applied range.
  const THINK = 'QA29 is unknown; search memory/knowledge bases.'
  const thinkChunks = THINK.match(/.{1,8}/g) ?? []
  let thinkSeq = 0
  return [
    ...thinkChunks.map((c) =>
      ev({ kind: 'assistant_thinking', ts: 1793309884444 + thinkSeq, text: c, deltaSeq: ++thinkSeq })),
    ev({ kind: 'tool_start', ts: 1793309884445, call: { name: 'plugin.agents.agent-memory-search', toolCallId: 'call_3e64b1ad53a342f79264c814' } }),
    ev({
      kind: 'tool_end',
      ts: 1793309892041,
      ok: false,
      call: { name: 'plugin.agents.agent-memory-search', toolCallId: 'call_3e64b1ad53a342f79264c814' },
      message: '当前会话不是渠道会话，无法确定这是哪个智能体的记忆',
    }),
    ev({ kind: 'tool_start', ts: 1793309892042, call: { name: 'memory_search', toolCallId: 'call_67cc33908c054f79bd942260' } }),
    ev({ kind: 'tool_end', ts: 1793309892043, ok: true, call: { name: 'memory_search', toolCallId: 'call_67cc33908c054f79bd942260' } }),
    // The answer sub-stream: deltaSeq restarts at 1 (a real provider streams it in
    // several chunks; the transcript only shows the joined text).
    ev({ kind: 'assistant_text', ts: 1793309892044, text: 'BANAN', deltaSeq: 1 }),
    ev({ kind: 'assistant_text', ts: 1793309892045, text: 'A-77', deltaSeq: 2 }),
    ev({ kind: 'assistant_text', ts: 1793309892046, text: '31', deltaSeq: 3 }),
    ev({ kind: 'done', ts: 1793309892047 }),
  ]
}

/** Drive a sequence through the real module and return the sink. */
export async function drive(mod, events, optsFor = () => undefined) {
  const sink = makeSink()
  const stream = new Map()
  for (const e of events) {
    mod.applyAgentEvent(e, sink.dispatch, stream, 'en', optsFor(e))
  }
  return sink
}

const mod = await jiti.import('./useAgentBridge.ts')
assert.equal(typeof mod.applyAgentEvent, 'function', 'applyAgentEvent must be exported for testing')

// ── [A] the captured sequence paints the answer ───────────────────────────────
console.log('[A] captured QA-196 sequence: the answer text must reach the rows')
{
  const sink = await drive(mod, qa196Sequence())
  const text = liveAnswerText(sink)
  assert.ok(
    text.includes('BANANA-7731'),
    `the live rows must contain the answer "BANANA-7731"; got ${JSON.stringify(assistantRows(sink).map((r) => r.content))}`,
  )
  assert.equal(text, 'BANANA-7731', `nothing but the answer may be painted (got ${JSON.stringify(text)})`)
  // Shape parity with a reload: two assistant rows for this turn — thinking, then text.
  const rows = assistantRows(sink)
  assert.equal(rows.length, 2, `a reload paints thinking + text as 2 rows; live must match (got ${rows.length})`)
  assert.equal(rows[0].thinking, 'QA29 is unknown; search memory/knowledge bases.', 'row 1 keeps the FULL streamed thinking')
  assert.equal(rows[0].content, '', 'row 1 carries no answer text')
  assert.equal(rows[1].content, 'BANANA-7731', 'row 2 carries the answer')
  // BOTH rows end finalized: the closed sub-stream by the restart, the answer by
  // `done` (which finalizes the entry under the same key). Neither is left running,
  // so no bubble is stranded in the "streaming" state.
  assert.equal(typeof rows[0].durationMs, 'number', 'the closed sub-stream row is finalized with durationMs')
  assert.equal(typeof rows[1].durationMs, 'number', 'the answer row is finalized by done (not left running)')
  // The failing tool row is finalized separately and never became the answer row.
  const toolRows = [...sink.rows.values()].filter((r) => r.role === 'tool-call')
  assert.ok(toolRows.length >= 1, 'the failing tool row still exists as its own row')
  console.log(`  PASS rows=${rows.length} answer=${JSON.stringify(text)}`)
}

// ── [B] replayed duplicate assistant_text (same seq) must STILL be dropped ────
console.log('[B] negative control: a replayed duplicate assistant_text is still dropped')
{
  const base = [
    ev({ kind: 'assistant_text', ts: 1, text: 'abc', deltaSeq: 1 }),
    ev({ kind: 'assistant_text', ts: 2, text: 'def', deltaSeq: 2 }),
  ]
  const live = await drive(mod, base)
  assert.equal(liveAnswerText(live), 'abcdef', 'baseline live text')
  // Same seqs again on the LIVE path — the reattach/live double-delivery shape.
  {
    const sink = await drive(mod, [
      ...base,
      ev({ kind: 'assistant_text', ts: 3, text: 'def', deltaSeq: 2 }),
      ev({ kind: 'assistant_text', ts: 3, text: 'abc', deltaSeq: 1 }),
    ])
    assert.equal(liveAnswerText(sink), 'abcdef', 'live re-delivery of an applied seq adds nothing')
    assert.equal(assistantRows(sink).length, 1, 'live re-delivery must not open a second row')
  }
  // Same seqs again on the REPLAY path (what reattach actually uses).
  {
    const sink = await drive(
      mod,
      [...base, ev({ kind: 'assistant_text', ts: 3, text: 'def', deltaSeq: 2 })],
      () => ({ skipIfReplay: true, silent: true }),
    )
    assert.equal(liveAnswerText(sink), 'abcdef', 'replay duplicate adds nothing')
    assert.equal(assistantRows(sink).length, 1, 'replay duplicate must not open a second row')
  }
  // A replay of the FULL captured sequence (tools included) must not duplicate the
  // answer: the latch is live-only, so replay keeps its persisted-watermark dedupe.
  {
    const seq = qa196Sequence()
    const sink = await drive(mod, seq, () => ({ skipIfReplay: true, silent: true }))
    assert.equal(liveAnswerText(sink), 'BANANA-7731', `replay alone paints the answer once (got ${JSON.stringify(liveAnswerText(sink))})`)
    assert.equal(assistantRows(sink).length, 2, 'replay alone paints thinking + text rows once')
  }
  console.log('  PASS live + replay duplicates dropped, replay of the whole turn paints once')
}

// ── [C] append-only legacy event (no seq) still concatenates ─────────────────
console.log('[C] negative control: delta-less legacy events still concatenate')
{
  const sink = await drive(mod, [
    ev({ kind: 'assistant_text', ts: 1, text: 'a' }),
    ev({ kind: 'assistant_text', ts: 2, text: 'b' }),
    ev({ kind: 'assistant_text', ts: 3, text: 'c' }),
  ])
  assert.equal(liveAnswerText(sink), 'abc', 'legacy append-only stream concatenates')
  assert.equal(assistantRows(sink).length, 1, 'legacy stream stays ONE row')
  // …and a legacy stream that ALSO sees a tool row in between is not split either
  // (no seq means no restart signal; the legacy reconcile path owns it).
  const withTool = await drive(mod, [
    ev({ kind: 'assistant_text', ts: 1, text: 'a' }),
    ev({ kind: 'tool_start', ts: 2, call: { name: 'read', toolCallId: 'c1' } }),
    ev({ kind: 'tool_end', ts: 3, ok: false, call: { name: 'read', toolCallId: 'c1' } }),
    ev({ kind: 'assistant_text', ts: 4, text: 'b' }),
  ])
  assert.equal(liveAnswerText(withTool), 'ab', 'legacy events are never split by a tool row')
  console.log('  PASS legacy streams keep concatenating (with and without a tool row)')
}

// ── [D] a delayed in-order seq is not a restart ──────────────────────────────
console.log('[D] negative control: a merely delayed in-order seq must not open a new row')
{
  // Reviewer repro preserved by markDelta: seq1, seq3, then late seq2. No tool row
  // arrived, so the counter never restarted — the late delta extends the stream.
  const sink = await drive(mod, [
    ev({ kind: 'assistant_text', ts: 1, text: 'a', deltaSeq: 1 }),
    ev({ kind: 'assistant_text', ts: 2, text: 'c', deltaSeq: 3 }),
    ev({ kind: 'assistant_text', ts: 3, text: 'b', deltaSeq: 2 }),
  ])
  assert.equal(assistantRows(sink).length, 1, 'a delayed in-order seq must not open a second row')
  assert.equal(liveAnswerText(sink), 'acb', 'late seq appends to the same sub-stream')
  // Even WITH a tool row in between, an EXTENDING seq continues the same row: the
  // restart is only believed when the seq goes backwards.
  const extending = await drive(mod, [
    ev({ kind: 'assistant_text', ts: 1, text: 'a', deltaSeq: 1 }),
    ev({ kind: 'tool_end', ts: 2, ok: false, call: { name: 'read', toolCallId: 'c9' } }),
    ev({ kind: 'assistant_text', ts: 3, text: 'b', deltaSeq: 2 }),
  ])
  assert.equal(extending, extending)
  assert.equal(assistantRows(extending).length, 1, 'an extending seq after a tool row keeps ONE row')
  assert.equal(liveAnswerText(extending), 'ab', 'an extending seq after a tool row concatenates')
  console.log('  PASS delayed/extending seqs never open a new row')
}

// ── [E] source guards ────────────────────────────────────────────────────────
console.log('[E] source guards: restart detection is ordering-based and stays bounded')
{
  const src = readFileSync(SRC_PATH, 'utf8')
  assert.ok(src.includes('function opensNewSegment'), 'opensNewSegment must exist (#196 restart probe)')
  assert.ok(src.includes('function latchSegmentBoundary'), 'latchSegmentBoundary must exist (#196 boundary latch)')
  const body = src.slice(src.indexOf('function opensNewSegment'), src.indexOf('function latchSegmentBoundary'))
  // Ordering, not text: the probe compares SEQ against the seq watermark.
  assert.ok(/seq <= \(entry\.segMax/.test(body), 'restart must be decided by seq ordering (seq <= segMax), never by text')
  assert.ok(!/entry\.text/.test(body.split('\n').filter((l) => !l.trim().startsWith('*')).join('\n')),
    'restart detection must not consult entry text (text is never identity)')
  // The boundary half is mandatory: a lower seq ALONE is never a restart (that is
  // the delayed-in-order-seq case group [D] pins behaviorally).
  assert.ok(/entry\.segmentBoundary !== true\) return false/.test(body),
    'a lower seq alone must never be a restart (segmentBoundary latch required)')
  // Both tool branches latch the boundary (start AND end — the failing row arrives
  // as tool_end, so latching only on start would miss the captured sequence).
  const apply = src.slice(src.indexOf('export function applyAgentEvent'))
  const toolStart = apply.slice(apply.indexOf("event.kind === 'tool_start'"), apply.indexOf("event.kind === 'tool_end'"))
  const toolEnd = apply.slice(apply.indexOf("event.kind === 'tool_end'"), apply.indexOf("if (event.kind === 'done')"))
  assert.ok(toolStart.includes('latchSegmentBoundary(streamMsg, event)'), 'tool_start must latch the sub-stream boundary')
  assert.ok(toolEnd.includes('latchSegmentBoundary(streamMsg, event)'), 'tool_end must latch the sub-stream boundary (a failed row takes this branch)')
  // Bounded: the fix must not introduce an unbounded per-key history.
  assert.ok(!/segSeqs|allSeqs|history/.test(src), 'no unbounded seq history may be introduced')
  console.log('  PASS ordering-based probe (seq + tool-row latch), both tool branches latch')
}

// ── [F] falsifier: revert the dedupe and [A] MUST go red ─────────────────────
console.log('[F] falsifier: the pre-fix dedupe must fail group [A]')
{
  // One-line revert of the fix: make the restart probe inert (what the shipped
  // pre-fix code did — every applied seq is unconditionally dropped).
  const src = readFileSync(SRC_PATH, 'utf8')
  const mutated = src.replace(
    '  const restarts = !!current && seq != null && opensNewSegment(current, seq)',
    '  const restarts = false && !!current && seq != null && opensNewSegment(current, seq)',
  )
  assert.notEqual(mutated, src, 'falsifier could not find the restart decision line — update this selfcheck anchor')
  const mutatedPath = join(here, '.useAgentBridge.196.mutated.ts')
  const { writeFileSync, unlinkSync } = await import('node:fs')
  writeFileSync(mutatedPath, mutated)
  try {
    const mutatedMod = await jiti.import(mutatedPath)
    // The mutated module must reproduce the reported defect verbatim.
    const sink = await drive(mutatedMod, qa196Sequence())
    const text = liveAnswerText(sink)
    assert.ok(
      !text.includes('BANANA-7731'),
      `RED expected: the pre-fix dedupe must lose the answer; got ${JSON.stringify(text)}`,
    )
    // The exact pre-fix symptom: the answer's first chunk(s) — every seq at or
    // below the thinking watermark — were swallowed. `BANAN` (answer seq 1) is the
    // one the thinking's seq 1 stole; seqs 2/3 survive because they exceed it.
    assert.equal(text, '', `RED expected the pre-fix loss (no answer at all); got ${JSON.stringify(text)}`)
    console.log(`  PASS reverted source loses the answer (RED reproduced: ${JSON.stringify(text)})`)
  } finally {
    unlinkSync(mutatedPath)
  }
}

console.log('useAgentBridge.toolStreamSegments.selfcheck: ALL PASS')
