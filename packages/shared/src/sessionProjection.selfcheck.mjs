#!/usr/bin/env node
// sessionProjection selfcheck — run: node --import tsx packages/shared/src/sessionProjection.selfcheck.mjs
// Also auto-discovered by apps/desktop/scripts/run-selfchecks.mjs (walk src/**/*.selfcheck.mjs)
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { projectSessionView } from './sessionProjection.ts'

function eq(a, b, msg) { assert.deepEqual(a, b, msg) }
function ok(v, msg) { assert.ok(v, msg) }

// 1. basic merge: transcript + msg patch (attachments, thinkingCollapsed, artifactIds)
{
  const transcript = [
    { id: 'm1', role: 'user', content: 'hi', createdAt: 100 },
    { id: 'm2', role: 'assistant', content: 'hello', createdAt: 101, thinking: 'hmm', thinkingCollapsed: true },
    { id: 'm3', role: 'tool-call', content: '', createdAt: 102, toolName: 'bash', toolArgs: { cmd: 'ls' }, toolCallId: 'c1', toolRunning: true },
    { id: 'm4', role: 'tool-result', content: '', createdAt: 103, toolName: 'bash', toolOk: true, toolValue: 'ok', toolCallId: 'c1' },
  ]
  const uiEvents = [
    { v: 1, seq: 1, ts: 200, k: 'msg', id: 'm2', d: { thinkingCollapsed: false } },
    { v: 1, seq: 2, ts: 201, k: 'msg', id: 'm1', d: { attachments: [{ id: 'a1', name: 'f.txt', relPath: 'uploads/f.txt', size: 10 }] } },
    { v: 1, seq: 3, ts: 202, k: 'msg', id: 'm2', d: { artifactIds: ['art1'] } },
  ]
  const r = projectSessionView({ transcript, uiEvents })
  eq(r.messages.length, 4)
  eq(r.messages[0].attachments, [{ id: 'a1', name: 'f.txt', relPath: 'uploads/f.txt', size: 10 }])
  eq(r.messages[1].thinkingCollapsed, false)
  eq(r.messages[1].artifactIds, ['art1'])
  eq(r.messages[2].toolName, 'bash')
  eq(r.messages[3].toolOk, true)
  console.log('PASS basic merge')
}

// 2. same id last-write-wins (field granularity)
{
  const transcript = [{ id: 'm1', role: 'assistant', content: 'a', createdAt: 1, thinkingCollapsed: true }]
  const uiEvents = [
    { v: 1, seq: 1, ts: 10, k: 'msg', id: 'm1', d: { thinkingCollapsed: true, artifactIds: ['old'] } },
    { v: 1, seq: 2, ts: 11, k: 'msg', id: 'm1', d: { thinkingCollapsed: false } },
    { v: 1, seq: 3, ts: 12, k: 'msg', id: 'm1', d: { artifactIds: ['new'] } },
  ]
  const r = projectSessionView({ transcript, uiEvents })
  eq(r.messages[0].thinkingCollapsed, false, 'last thinkingCollapsed wins')
  eq(r.messages[0].artifactIds, ['new'], 'last artifactIds wins (later event overwrites)')
  console.log('PASS last-write-wins')
}

// 3. missing id ignored + counted; ask/title semantics
{
  const transcript = [{ id: 'm1', role: 'user', content: 'hi', createdAt: 1 }]
  const uiEvents = [
    { v: 1, seq: 1, ts: 10, k: 'msg', id: '', d: { artifactIds: ['x'] } }, // missing id
    { v: 1, seq: 2, ts: 11, k: 'ask', id: 'm1', d: { toolQuestion: 'q?', toolRequestId: 'r1' } },
    { v: 1, seq: 3, ts: 12, k: 'title', id: 'm1', d: { title: 'New Title' } },
    { v: 1, seq: 4, ts: 13, k: 'ask', id: 'm1', d: { toolQuestion: 'q2' } }, // overwrites
  ]
  const r = projectSessionView({ transcript, uiEvents })
  eq(r.diagnostics.ignoredMissingId, 1)
  eq(r.messages[0].toolQuestion, 'q2')
  eq(r.messages[0].toolRequestId, 'r1') // earlier ask field retained (merge)
  eq(r.title, 'New Title')
  // title event does not patch message content
  ok(!('title' in (r.messages[0])), 'title event not patched onto message')
  console.log('PASS missing id + ask/title')
}

// 4. tool rows order preserved (no reordering)
{
  const transcript = [
    { id: 'a1', role: 'assistant', content: 'step1', createdAt: 1 },
    { id: 't1', role: 'tool-call', content: '', createdAt: 2, toolName: 'read', toolCallId: 'c1' },
    { id: 't2', role: 'tool-result', content: '', createdAt: 3, toolName: 'read', toolCallId: 'c1', toolOk: true },
    { id: 't3', role: 'tool-call', content: '', createdAt: 4, toolName: 'bash', toolCallId: 'c2' },
    { id: 't4', role: 'tool-result', content: '', createdAt: 5, toolName: 'bash', toolCallId: 'c2', toolOk: false },
    { id: 'a2', role: 'assistant', content: 'done', createdAt: 6 },
  ]
  const r = projectSessionView({ transcript, uiEvents: [] })
  eq(r.messages.map(m => m.id), ['a1', 't1', 't2', 't3', 't4', 'a2'])
  console.log('PASS tool rows order')
}

// 5. out-of-order uiEvents converge (sort by ts,seq)
{
  const transcript = [{ id: 'm1', role: 'assistant', content: 'x', createdAt: 1 }]
  const uiEventsShuffled = [
    { v: 1, seq: 3, ts: 30, k: 'msg', id: 'm1', d: { artifactIds: ['c'] } },
    { v: 1, seq: 1, ts: 10, k: 'msg', id: 'm1', d: { artifactIds: ['a'] } },
    { v: 1, seq: 2, ts: 20, k: 'msg', id: 'm1', d: { artifactIds: ['b'] } },
  ]
  const uiEventsOrdered = [...uiEventsShuffled].sort((a, b) => a.ts - b.ts)
  const r1 = projectSessionView({ transcript, uiEvents: uiEventsShuffled })
  const r2 = projectSessionView({ transcript, uiEvents: uiEventsOrdered })
  eq(r1.messages[0].artifactIds, ['c'])
  eq(r2.messages[0].artifactIds, ['c'])
  eq(r1.messages[0].artifactIds, r2.messages[0].artifactIds)
  console.log('PASS out-of-order convergence')
}

// 6. empty inputs
{
  const r = projectSessionView({ transcript: [], uiEvents: [] })
  eq(r.messages, [])
  eq(r.diagnostics.ignoredMissingId, 0)
  const r2 = projectSessionView({ transcript: null, uiEvents: null })
  eq(r2.messages, [])
  console.log('PASS empty inputs')
}

// 7. bad inputs don't throw
{
  const r = projectSessionView({
    transcript: [{ id: 'ok', role: 'user', content: 'hi', createdAt: 1 }, null, 123, { role: 'user' }, { id: '', role: 'user', content: '' }],
    uiEvents: [
      null, 123,
      { v: 99, seq: 1, ts: 1, k: 'msg', id: 'ok', d: {} }, // unsupported version
      { v: 1, seq: 1, ts: 1, k: 'msg', id: 'ok', d: null }, // bad d
      { v: 1, seq: 1, ts: 1, k: 'weird', id: 'ok', d: {} }, // bad kind
      { v: 1, seq: 1, ts: 1, k: 'msg', id: 'ok', d: { artifactIds: ['kept'] } },
    ],
  })
  ok(r.messages.length >= 1)
  ok(r.diagnostics.ignoredBadShape > 0)
  ok(r.diagnostics.ignoredUnsupportedVersion > 0)
  console.log('PASS bad inputs resilient')
}

// 8. pure: same input → same output (no Date.now)
{
  const transcript = [{ id: 'm1', role: 'user', content: 'hi', createdAt: 5 }]
  const uiEvents = [{ v: 1, seq: 1, ts: 10, k: 'msg', id: 'm1', d: { artifactIds: ['a'] } }]
  const a = projectSessionView({ transcript, uiEvents })
  const b = projectSessionView({ transcript, uiEvents })
  eq(a, b)
  // input not mutated
  eq(transcript[0].artifactIds, undefined)
  console.log('PASS pure / no mutation')
}

// 9. mutation: flip last-write-wins to first-write-wins → must fail if someone "optimizes" incorrectly
// We simulate the bug locally and assert it would diverge.
{
  function projectFirstWins({ transcript, uiEvents }) {
    // buggy variant: first patch wins per field
    const t = transcript.filter(m => m && typeof m === 'object' && typeof m.id === 'string' && m.id)
    const evs = uiEvents.filter(e => e && typeof e === 'object' && e.v === 1 && typeof e.id === 'string' && e.id).sort((a, b) => a.ts - b.ts)
    const patches = new Map()
    for (const ev of evs) {
      if (ev.k === 'title' || ev.k === 'meta') continue
      const prev = patches.get(ev.id) ?? {}
      const next = { ...prev }
      for (const [k, v] of Object.entries(ev.d)) if (!(k in next)) next[k] = v // first wins — bug
      patches.set(ev.id, next)
    }
    const msgs = t.map(m => ({ ...m, ...(patches.get(m.id) ?? {}) }))
    return msgs
  }
  const transcript = [{ id: 'm1', role: 'assistant', content: 'x', createdAt: 1 }]
  const uiEvents = [
    { v: 1, seq: 1, ts: 10, k: 'msg', id: 'm1', d: { artifactIds: ['first'] } },
    { v: 1, seq: 2, ts: 11, k: 'msg', id: 'm1', d: { artifactIds: ['second'] } },
  ]
  const correct = projectSessionView({ transcript, uiEvents })
  const buggy = projectFirstWins({ transcript, uiEvents })
  // this assertion MUST fail if correct impl were changed to first-wins
  assert.notDeepEqual(correct.messages[0].artifactIds, buggy[0].artifactIds, 'mutation: last-wins vs first-wins must differ')
  eq(correct.messages[0].artifactIds, ['second'], 'correct is last-wins')
  console.log('PASS mutation guard (last-wins ≠ first-wins)')
}

// 10. does not read Date.now
{
  const src = await import('node:fs').then(m => m.readFileSync(new URL('./sessionProjection.ts', import.meta.url), 'utf8')).catch(() => '')
  // allow Date.now in comments but not in executable code — simple literal check
  const codeWithoutComments = src.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')
  ok(!codeWithoutComments.includes('Date.now'), 'must not call Date.now()')
  ok(!codeWithoutComments.includes('new Date('), 'must not call new Date()')
  console.log('PASS no Date.now')
}

// 11. synthesize a message pi never logged (send died at model preflight)
{
  const transcript = [{ id: 'm1', role: 'user', content: 'hi', createdAt: 100 }, { id: 'm2', role: 'assistant', content: 'ok', createdAt: 101 }]
  const uiEvents = [
    { v: 1, seq: 1, ts: 300, k: 'msg', id: 'failed-1', d: { role: 'user', content: '这是什么', createdAt: 300, attachments: [{ id: 'a1', name: 'y.mp3', relPath: 'uploads/y.mp3', size: 5 }] } },
    { v: 1, seq: 2, ts: 301, k: 'msg', id: 'm2', d: { role: 'user', content: '不应重复', createdAt: 301 } },
    { v: 1, seq: 3, ts: 302, k: 'msg', id: 'only-attach', d: { attachments: [{ id: 'a2', name: 'z.txt', relPath: 'uploads/z.txt', size: 1 }] } },
  ]
  const r = projectSessionView({ transcript, uiEvents })
  eq(r.messages.length, 3, 'transcript 2 + synthesized 1 (no duplicate for m2, no content → no synth)')
  eq(r.messages[2].id, 'failed-1')
  eq(r.messages[2].content, '这是什么')
  eq(r.messages[2].role, 'user')
  eq(r.messages[2].createdAt, 300)
  eq(r.messages[2].attachments, [{ id: 'a1', name: 'y.mp3', relPath: 'uploads/y.mp3', size: 5 }])
  ok(r.messages.filter((m) => m.id === 'm2').length === 1, 'transcript message is never duplicated by a synth patch')
  eq(r.messages[1].content, '不应重复', 'a content patch still applies to a transcript message (renderer text wins)')
  ok(!r.messages.some((m) => m.id === 'only-attach'), 'an event without content is not synthesized')
  eq(r.diagnostics.synthesized, 1)
  console.log('PASS synthesize ui-only message')
}

// 12. synthesized messages come after the transcript, ordered by createdAt
{
  const uiEvents = [
    { v: 1, seq: 2, ts: 410, k: 'msg', id: 'later', d: { role: 'user', content: 'later', createdAt: 410 } },
    { v: 1, seq: 1, ts: 400, k: 'msg', id: 'earlier', d: { role: 'user', content: 'earlier', createdAt: 400 } },
  ]
  const r = projectSessionView({ transcript: [{ id: 't1', role: 'user', content: 'x', createdAt: 1 }], uiEvents })
  eq(r.messages.map((m) => m.id), ['t1', 'earlier', 'later'])
  eq(r.diagnostics.synthesized, 2)
  console.log('PASS synthesized ordering')
}

// 13. mutation guard: synthesis is load-bearing (dropping role/content would lose the message)
{
  const uiEvents = [{ v: 1, seq: 1, ts: 500, k: 'msg', id: 'failed-2', d: { role: 'user', content: '活着', createdAt: 500 } }]
  const withSynth = projectSessionView({ transcript: [], uiEvents })
  const withoutSynth = projectSessionView({ transcript: [], uiEvents: uiEvents.map((e) => ({ ...e, d: { ...e.d, content: '' } })) })
  eq(withSynth.messages.length, 1, 'content present → recovered')
  eq(withoutSynth.messages.length, 0, 'content gone → nothing to recover')
  console.log('PASS mutation: synthesis load-bearing')
}

// 14. a retried send must not duplicate the bubble (transcript already has the text)
{
  const transcript = [
    { id: 'pi-user-1', role: 'user', content: '这是什么', createdAt: 900 },
    { id: 'pi-asst-1', role: 'assistant', content: 'ok', createdAt: 901 },
  ]
  const uiEvents = [{ v: 1, seq: 1, ts: 899, k: 'msg', id: 'renderer-user-1', d: { role: 'user', content: '这是什么', createdAt: 899 } }]
  const r = projectSessionView({ transcript, uiEvents })
  eq(r.messages.map((m) => m.id), ['pi-user-1', 'pi-asst-1'], 'same text already in the transcript → no synthetic duplicate')
  eq(r.diagnostics.synthesized, 0)
  // different text → still recovered
  const r2 = projectSessionView({
    transcript,
    uiEvents: [{ v: 1, seq: 2, ts: 950, k: 'msg', id: 'renderer-user-2', d: { role: 'user', content: '另一条没送达的', createdAt: 950 } }],
  })
  eq(r2.messages.length, 3, 'a genuinely missing message is still synthesized')
  eq(r2.diagnostics.synthesized, 1)
  console.log('PASS no duplicate after retry')
}

// 15. __loc locator: a live-uuid patch joins pi's hist-* transcript row
{
  const transcript = [
    { id: 'hist-0-100', role: 'user', content: 'hi there', createdAt: 100 },
    { id: 'hist-1-101', role: 'assistant', content: 'hello', createdAt: 101 },
  ]
  const uiEvents = [
    {
      v: 1, seq: 1, ts: 200, k: 'msg', id: 'uuid-a',
      d: {
        attachments: [{ id: 'a1', name: 'f.txt', relPath: 'uploads/f.txt', size: 1 }],
        __loc: { role: 'user', prefix: 'hi there', createdAt: 100 },
      },
    },
    {
      v: 1, seq: 2, ts: 201, k: 'msg', id: 'uuid-b',
      d: { thinkingCollapsed: true, __loc: { role: 'assistant', prefix: 'hello', createdAt: 101 } },
    },
  ]
  const r = projectSessionView({ transcript, uiEvents })
  eq(r.messages.map((m) => m.id), ['hist-0-100', 'hist-1-101'], 'no synthetic duplicates')
  eq(r.messages[0].attachments?.length, 1, 'user patch applied through the locator')
  eq(r.messages[1].thinkingCollapsed, true, 'assistant patch applied through the locator')
  eq(r.diagnostics.synthesized, 0, 'locator match suppresses synthesis')
  eq('__loc' in r.messages[0], false, '__loc is stripped from the projected message')
  console.log('PASS __loc joins live rows to transcript ids')
}

// 16. __loc ambiguity: identical rows disambiguated by createdAt; no locator → synthesis
{
  const transcript = [
    { id: 'u1', role: 'user', content: 'same', createdAt: 1000 },
    { id: 'u2', role: 'user', content: 'same', createdAt: 2000 },
  ]
  const r = projectSessionView({
    transcript,
    uiEvents: [
      { v: 1, seq: 1, ts: 3000, k: 'msg', id: 'uuid-x', d: { thinkingCollapsed: true, __loc: { role: 'user', prefix: 'same', createdAt: 2000 } } },
    ],
  })
  eq(r.messages[1].thinkingCollapsed, true, 'nearest createdAt wins among identical rows')
  eq(r.messages[0].thinkingCollapsed, undefined, 'the other row is untouched')
  eq(r.diagnostics.synthesized, 0, 'no synthesis when the locator matched')

  // Ambiguous without createdAt → not applied, and no fabricated duplicate (the
  // patch carries no content, so synthesis has nothing to recover).
  const amb = projectSessionView({
    transcript,
    uiEvents: [{ v: 1, seq: 1, ts: 3000, k: 'msg', id: 'uuid-y', d: { thinkingCollapsed: true, __loc: { role: 'user', prefix: 'same' } } }],
  })
  eq(amb.messages.length, 2, 'ambiguous locator adds no row')
  eq(amb.messages[0].thinkingCollapsed, undefined, 'ambiguous locator does not guess')
  console.log('PASS __loc ambiguity rules')
}

// 12. edit-and-rerun (#88): a stale ui-event for an ABANDONED turn must not be
// re-synthesized. pi keeps the abandoned branch on disk (leaf moved past it) and
// the renderer's ui-events keep the aborted send, so without the supersede signal
// the projection resurrects the edited-away message after a reload.
{
  const transcript = [
    { id: 'u2', role: 'user', content: 'EDITED', createdAt: 2000 },
    { id: 'a2', role: 'assistant', content: 'ok', createdAt: 2100 },
  ]
  const uiEvents = [
    { v: 1, seq: 1, ts: 1000, k: 'msg', id: 'uuid-base', d: { role: 'user', content: 'BASE', createdAt: 1000, __loc: { role: 'user', prefix: 'BASE', createdAt: 1000 } } },
    { v: 1, seq: 2, ts: 2000, k: 'msg', id: 'uuid-edit', d: { role: 'user', content: 'EDITED', createdAt: 2000, __loc: { role: 'user', prefix: 'EDITED', createdAt: 2000 } } },
  ]

  // Control: with no supersede signal the abandoned send comes back (the bug).
  const before = projectSessionView({ transcript, uiEvents })
  eq(before.diagnostics.synthesized, 1, 'control: stale event is synthesized without the signal')
  ok(JSON.stringify(before.messages).includes('BASE'), 'control: the edited-away text is rendered')

  // Fixed: the loader reports the abandoned text, so the stale event is dropped.
  const after = projectSessionView({ transcript, uiEvents, superseded: [{ role: 'user', prefix: 'BASE' }] })
  eq(after.diagnostics.supersededSuppressed, 1, 'stale event counted as superseded')
  eq(after.diagnostics.synthesized, 0, 'nothing synthesized')
  eq(after.messages.filter((m) => m.role === 'user').length, 1, 'only the edited turn survives')
  ok(!JSON.stringify(after.messages).includes('BASE'), 'the edited-away text is gone')
  ok(JSON.stringify(after.messages).includes('EDITED'), 'the edited turn is kept')

  // A failed send pi never logged must STILL be recovered (the feature synthesis
  // exists for) — the signal only suppresses turns pi actually logged.
  const stillRecovered = projectSessionView({
    transcript: [{ id: 'a1', role: 'assistant', content: 'ok', createdAt: 100 }],
    uiEvents: [{ v: 1, seq: 1, ts: 200, k: 'msg', id: 'uuid-lost', d: { role: 'user', content: 'NEVER-LOGGED', createdAt: 200 } }],
    superseded: [{ role: 'user', prefix: 'BASE' }],
  })
  eq(stillRecovered.diagnostics.synthesized, 1, 'an unrelated failed send is still recovered')
  eq(stillRecovered.diagnostics.supersededSuppressed, 0, 'unrelated send is not suppressed')

  // Malformed signal entries are ignored, never crash the fold.
  const junk = projectSessionView({ transcript, uiEvents, superseded: [null, 7, {}, { role: 'user' }, { prefix: 'x' }] })
  eq(junk.diagnostics.supersededSuppressed, 0, 'malformed signal entries are ignored')
  eq(junk.messages.length, 3, 'projection still completes')

  // Empty prefix must not act as a wildcard for the whole role.
  const wildcardGuard = projectSessionView({ transcript, uiEvents, superseded: [{ role: 'user', prefix: '' }] })
  eq(wildcardGuard.diagnostics.synthesized, 1, 'empty prefix suppresses nothing')
  console.log('PASS superseded (edit-and-rerun) suppression')
}

// 17. `title` ui-event projection contract (QA15 R5): the fold applies a title
// event to the SESSION view (its `id` is the session id, not a message id),
// never patches a message row, and the LAST title wins. This is the RELOAD
// path — SessionContext rehydrate feeds `projected.title` into
// `session/rename`. The live sidebar does NOT read this fold: the IPC
// `session:appendUiEvent` is a durable log only (main sessionIpc.ts), so a
// probe that appends a title event changes nothing until a reload. Live
// feedback comes from the reducer dispatch (LeftSidebar) or the
// `session:changed` broadcast (sessionTitle.ts); see sessionRename.selfcheck.mjs.
{
  const transcript = [{ id: 'm1', role: 'user', content: 'hi', createdAt: 1 }]
  const first = { v: 1, seq: 1, ts: 10, k: 'title', id: 'sess-abc', d: { title: 'first' } }
  const second = { v: 1, seq: 2, ts: 11, k: 'title', id: 'sess-abc', d: { title: 'second' } }
  const r = projectSessionView({ transcript, uiEvents: [first, second] })
  eq(r.title, 'second', 'last title event wins')
  eq(r.messages.length, 1, 'title events never synthesize a message')
  eq(r.diagnostics.synthesized, 0, 'title events are not msg patches')
  ok(!('title' in r.messages[0]), 'title event does not patch a message row')
  // the shipped payload shape (buildTitleUiEventPayload → id === sessionId) is
  // applied even though no message carries that id
  eq(projectSessionView({ transcript, uiEvents: [first] }).title, 'first', 'session-id-keyed title applies')
  // an earlier title still loses to a later one out of order (ts sort)
  eq(projectSessionView({ transcript, uiEvents: [second, first] }).title, 'second', 'converges regardless of array order')
  // no title event → no title key, so callers never clobber a stored title
  ok(!('title' in projectSessionView({ transcript, uiEvents: [] })), 'no event → no title')
  console.log('PASS title event projection (reload path)')
}

// 18. #183 hidden trigger turns never reach the UI: a `hidden === true` row is
// dropped for EVERY role (the automation / proactive `hiddenUserTurn` path),
// whether the flag comes from the transcript row or from an `__entryId`
// ui-event patch — that patch is how the durable record hides a turn after a
// restart. The join is EXACT (pi entry id), never a text prefix.
{
  const transcript = [
    { id: 'u1', role: 'user', content: 'visible ask', createdAt: 100 },
    { id: 'a1', role: 'assistant', content: 'answer', createdAt: 101 },
    { id: 'u2', role: 'user', content: 'AUTOMATION TRIGGER', createdAt: 200, hidden: true },
    { id: 'a2', role: 'assistant', content: 'automation output', createdAt: 201 },
  ]
  const r = projectSessionView({ transcript, uiEvents: [] })
  eq(r.messages.map((m) => m.id), ['u1', 'a1', 'a2'], 'hidden user row dropped, its assistant output kept')
  ok(!JSON.stringify(r.messages).includes('AUTOMATION TRIGGER'), 'trigger text is gone')

  // synthesis path: a hidden ui-only turn must not be recovered either
  const synth = projectSessionView({
    transcript: [],
    uiEvents: [{ v: 1, seq: 1, ts: 400, k: 'msg', id: 'uuid-only', d: { role: 'user', content: 'ONLY-EVENT', createdAt: 400, hidden: true } }],
  })
  eq(synth.messages.length, 0, 'a hidden ui-only turn is not synthesized')
  console.log('PASS hidden rows dropped (#183)')
}

// 18b. #183 durable `__entryId` patch: exact join on pi's entry id. The text in
// the row is irrelevant — only the id decides (the old `__loc` prefix scheme is
// gone from this path: a different wording can never resurrect a trigger row).
{
  const patch = {
    v: 1, seq: 1, ts: 300, k: 'msg', id: 'e1',
    d: { __entryId: 'e1', hidden: true },
  }
  // (1) matching entryId → row dropped
  const hit = projectSessionView({
    transcript: [{ id: 'hist-u', entryId: 'e1', role: 'user', content: 'PROACTIVE TRIGGER', createdAt: 300 }],
    uiEvents: [patch],
  })
  eq(hit.messages.length, 0, 'an __entryId patch marked hidden drops the row it names')
  eq(hit.diagnostics.synthesized, 0, 'the patch joined the row instead of synthesizing one')

  // (2) different entryId → NOT dropped (no prefix guessing, no nearest-row pick)
  const miss = projectSessionView({
    transcript: [{ id: 'hist-u', entryId: 'e2', role: 'user', content: 'PROACTIVE TRIGGER', createdAt: 300 }],
    uiEvents: [patch],
  })
  eq(miss.messages.map((m) => m.id), ['hist-u'], 'a non-matching entryId leaves the row visible')
  ok('hidden' in miss.messages[0] === false, 'no hidden flag leaks onto an unjoined row')

  // (3) row without entryId → fail-soft: nothing is hidden (never guess)
  const noEntry = projectSessionView({
    transcript: [{ id: 'hist-u', role: 'user', content: 'PROACTIVE TRIGGER', createdAt: 300 }],
    uiEvents: [patch],
  })
  eq(noEntry.messages.map((m) => m.id), ['hist-u'], 'a row without entryId is never hidden by an __entryId patch')

  // (4) `__entryId` is a routing key, not a message field — it must not leak
  const leak = projectSessionView({
    transcript: [{ id: 'hist-u', entryId: 'e1', role: 'user', content: 'ok', createdAt: 300 }],
    uiEvents: [{ v: 1, seq: 1, ts: 300, k: 'msg', id: 'e1', d: { __entryId: 'e1', artifactIds: ['art1'] } }],
  })
  eq('__entryId' in leak.messages[0], false, '__entryId is never applied as a message field')
  eq(leak.messages[0].artifactIds, ['art1'], 'ordinary fields of the same patch still apply')
  console.log('PASS __entryId exact join (#183)')
}

// 19. #183 silent reply: an assistant row whose content is empty after trim, or
// exactly the sentinel, is dropped. User rows are NEVER dropped for this reason
// (an empty or `SILENT` user send is still the user's own words).
{
  const { SILENT_REPLY_MARKER } = await import('./sessionProjection.ts')
  eq(SILENT_REPLY_MARKER, 'SILENT', 'sentinel is exported from the shared projection')
  const transcript = [
    { id: 'u1', role: 'user', content: 'ping', createdAt: 1 },
    { id: 'a1', role: 'assistant', content: '   \n\t ', createdAt: 2 },
    { id: 'u2', role: 'user', content: '', createdAt: 3 },
    { id: 'u3', role: 'user', content: 'SILENT', createdAt: 4 },
    { id: 'a2', role: 'assistant', content: 'real answer', createdAt: 5 },
  ]
  const r = projectSessionView({ transcript, uiEvents: [] })
  eq(r.messages.map((m) => m.id), ['u1', 'u2', 'u3', 'a2'], 'blank assistant row dropped; user rows kept')

  const sentinel = projectSessionView({
    transcript: [
      { id: 'u1', role: 'user', content: 'check', createdAt: 1 },
      { id: 'a1', role: 'assistant', content: 'SILENT', createdAt: 2 },
    ],
    uiEvents: [],
  })
  eq(sentinel.messages.map((m) => m.id), ['u1'], 'exact sentinel assistant row dropped')

  // trim-adjacent forms are still "only the sentinel"
  const padded = projectSessionView({
    transcript: [{ id: 'a1', role: 'assistant', content: '  SILENT\n', createdAt: 1 }],
    uiEvents: [],
  })
  eq(padded.messages.length, 0, 'sentinel after trim (surrounding whitespace) is dropped')
  console.log('PASS silent assistant rows dropped (#183)')
}

// 20. #183 negative case: a NORMAL assistant sentence that merely contains the
// word SILENT survives — only exact equality after trim counts. Also covers the
// near-miss strings that must NOT be treated as the sentinel.
{
  for (const content of [
    'the SILENT marker is set',
    'SILENT!',
    'silent',
    'You said SILENT, so I stayed quiet.',
    'SILENTX',
  ]) {
    const r = projectSessionView({
      transcript: [{ id: 'a1', role: 'assistant', content, createdAt: 1 }],
      uiEvents: [],
    })
    eq(r.messages.length, 1, `ordinary sentence survives: ${JSON.stringify(content)}`)
    eq(r.messages[0].content, content, 'content untouched')
  }
  // and `hidden: false` / absent must not drop anything either
  const explicitFalse = projectSessionView({
    transcript: [{ id: 'u1', role: 'user', content: 'hi', createdAt: 1, hidden: false }],
    uiEvents: [],
  })
  eq(explicitFalse.messages.length, 1, 'hidden:false is not hidden')
  console.log('PASS non-sentinel SILENT sentences survive (#183)')
}

// 20b. #265 — the leak was not only the bare sentinel. A silent-capable turn
// could emit `SILENCE`, `silent`, or a wrapped/punctuated `SILENT` and the chat
// would show it. `isTolerantSilentReplyText` is the ONE predicate for those
// variants, and inside a hidden user turn the projection drops them all; a
// normal conversation that says “silent” keeps its words.
{
  const { isTolerantSilentReplyText, heldReplyIsSilent } = await import('./sessionProjection.ts')
  ok(typeof isTolerantSilentReplyText === 'function', 'shared exports the tolerant sentinel predicate')
  for (const silent of [
    'SILENT',
    '  SILENT\n',
    'SILENCE',
    'silence',
    'silent',
    'Silent',
    'Silence.',
    '"SILENT"',
    "'silence'",
    '`SILENT`',
    '**SILENT**',
    '_silent_',
    '「SILENT」',
    '[SILENCE]',
    '(SILENT)',
    'SILENT.',
    'SILENT。',
    'SILENT!',
    'SILENT！',
    '  *SILENT*.  ',
    '',
  ]) {
    eq(isTolerantSilentReplyText(silent), true, `wrapped/punctuated sentinel is silent: ${JSON.stringify(silent)}`)
  }
  for (const keep of [
    'the SILENT marker is set',
    'You said SILENT, so I stayed quiet.',
    'SILENTLY',
    'SILENT SILENT',
    'please be silent for a moment',
    'silence is golden',
    'SILENT 但我发现一个问题',
    'SILENTX',
  ]) {
    eq(isTolerantSilentReplyText(keep), false, `ordinary text is NOT the sentinel: ${JSON.stringify(keep)}`)
  }
  eq(isTolerantSilentReplyText(undefined), true, 'an absent reply is silent')
  eq(isTolerantSilentReplyText(null), true, 'a null reply is silent')

  // The LIVE path concatenates streamed chunks before deciding, so the tolerant
  // predicate sees `sil` + `ence.` as one token.
  eq(heldReplyIsSilent([{ kind: 'assistant_text', text: 'sil' }, { kind: 'assistant_text', text: 'ence.' }]), true, 'streamed silence is silent live')
  eq(heldReplyIsSilent([{ kind: 'assistant_text', text: '**SILENCE**' }]), true, 'wrapped SILENCE is silent live')
  eq(heldReplyIsSilent([{ kind: 'assistant_text', text: 'not silent at all' }]), false, 'a real sentence still flushes live')

  const hiddenTurn = projectSessionView({
    transcript: [
      { id: 'u1', role: 'user', content: '<proactive trigger>', hidden: true, createdAt: 1 },
      { id: 'a1', role: 'assistant', content: 'SILENCE', thinking: 'I should stay quiet', createdAt: 2 },
      { id: 'a2', role: 'assistant', content: 'silent', createdAt: 3 },
      { id: 'a3', role: 'assistant', content: '  **SILENT**. ', createdAt: 4 },
      { id: 't1', role: 'tool', content: 'tool output', createdAt: 5 },
      { id: 'a4', role: 'assistant', content: 'silence', createdAt: 6 },
      { id: 'u2', role: 'user', content: 'normal chat', hidden: false, createdAt: 7 },
      { id: 'a5', role: 'assistant', content: 'silent', createdAt: 8 },
      { id: 'a6', role: 'assistant', content: 'a real answer', createdAt: 9 },
    ],
    uiEvents: [],
  })
  eq(hiddenTurn.messages.map((m) => m.id), ['t1', 'u2', 'a5', 'a6'], 'hidden-turn variants dropped across a tool row; normal chat keeps “silent”')
  eq(hiddenTurn.messages.find((m) => m.id === 'a5').content, 'silent', 'an ordinary conversation is not censored')
  eq(hiddenTurn.messages.some((m) => m.thinking), false, 'thinking on a dropped sentinel row is dropped with it')

  // The hidden flag can also arrive as a Pass 1 ui-event patch (`__entryId`);
  // the sentinel check must run on the MERGED row, not the transcript row.
  const patchedHidden = projectSessionView({
    transcript: [
      { id: 'u9', role: 'user', content: '<automation trigger>', createdAt: 20 },
      { id: 'a9', role: 'assistant', content: 'SILENCE.', thinking: 'quiet', createdAt: 21 },
    ],
    uiEvents: [
      { v: 1, seq: 1, ts: 22, k: 'msg', id: 'u9', d: { hidden: true } },
    ],
  })
  eq(patchedHidden.messages.map((m) => m.id), [], 'a hidden patch applied in Pass 1 also suppresses the variant')
  console.log('PASS hidden-turn silent variants dropped (#265)')
}

// 21. QA-1028 #4 — the LIVE half of the silent drop, plus the one-and-only
// sentinel. Reload drops a `SILENT` assistant row through `isDroppedRow`; the
// live path must drop it too, otherwise the row is on screen until the session is
// re-projected (the user's "SILENT 直接输出到主会话里"). Both halves must share ONE
// predicate and ONE literal:
//   · `isSilentReplyText` is that predicate — shared owns it, `agentIpc` imports it;
//   · `agentIpc` must NOT keep a private copy of the literal (it had one);
//   · the proactive pack (plain JS, cannot import shared) hardcodes it, so this
//     gate compares the two literals byte-for-byte.
{
  const mod = await import('./sessionProjection.ts')
  const { isSilentReplyText } = mod
  ok(typeof isSilentReplyText === 'function', 'shared exports isSilentReplyText for the live path')
  eq(isSilentReplyText('SILENT'), true, 'the bare sentinel is silent')
  eq(isSilentReplyText('  SILENT\n'), true, 'the sentinel after trim is silent')
  eq(isSilentReplyText(''), true, 'an empty reply is silent (nothing was said)')
  eq(isSilentReplyText(undefined), true, 'an absent reply is silent')
  for (const keep of ['the SILENT marker is set', 'SILENT!', 'silent', 'SILENTX']) {
    eq(isSilentReplyText(keep), false, `an ordinary sentence is NOT silent: ${JSON.stringify(keep)}`)
  }

  const here = dirname(fileURLToPath(import.meta.url))
  const repo = join(here, '..', '..', '..')
  const agentIpcSrc = readFileSync(join(repo, 'apps/desktop/src/main/agentIpc.ts'), 'utf8')
  ok(
    /import \{[^}]*\bisSilentReplyText\b[^}]*\} from '@fatiao\/shared'/.test(agentIpcSrc),
    "agentIpc must import isSilentReplyText from '@fatiao/shared' (no second predicate)",
  )
  ok(
    !/const SILENT_REPLY_MARKER = /.test(agentIpcSrc),
    'agentIpc must not keep a private copy of the sentinel literal — shared owns it',
  )
  ok(
    /const holdSilentReply = allowSilentReply === true \|\| callerSlug === REACTION_CALLER_SLUG/.test(agentIpcSrc),
    'the live hold is scoped via the generic allowSilentReply flag (or the reaction caller), never to every assistant row',
  )
  ok(
    !/PROACTIVE_CALLER_SLUG/.test(agentIpcSrc),
    'the live hold no longer keys on the removed PROACTIVE_CALLER_SLUG constant',
  )
  ok(
    !/const holdSilentReply = true/.test(agentIpcSrc),
    'the live hold is never unconditionally true for ordinary runs',
  )
  ok(
    /if \(heldReplyIsSilent\(events\)\) return/.test(agentIpcSrc),
    'the held events are judged ONCE with the shared predicate before anything is emitted',
  )

  // The live decision itself, driven with the exact event shapes agentIpc buffers.
  const { heldReplyIsSilent } = mod
  ok(typeof heldReplyIsSilent === 'function', 'shared exports heldReplyIsSilent for the live path')
  eq(heldReplyIsSilent([{ kind: 'assistant_text', text: 'SIL' }, { kind: 'assistant_text', text: 'ENT' }]), true, 'streamed sentinel chunks are silent as a whole (no half-row flash)')
  eq(heldReplyIsSilent([{ kind: 'assistant_text', text: '  SILENT\n' }]), true, 'padded single sentinel is silent')
  eq(heldReplyIsSilent([]), true, 'a run with no assistant text is silent')
  eq(heldReplyIsSilent(undefined), true, 'nothing held is silent')
  eq(heldReplyIsSilent([{ kind: 'assistant_text', text: '想要我帮你看那份表格吗？' }]), false, 'a real proactive message paints')
  eq(heldReplyIsSilent([{ kind: 'assistant_text', text: 'SIL' }, { kind: 'assistant_text', text: 'ENT 但我发现一个问题' }]), false, 'a sentinel PREFIX followed by real text still paints')
  eq(
    heldReplyIsSilent([{ kind: 'assistant_text', text: '', noticeKey: 'chat.err.E_MODEL_MISSING' }]),
    false,
    'a system notice is never model output — it must paint even on a silent run',
  )
  ok(
    /const emit = \(event: AgentEvent\)/.test(agentIpcSrc),
    'agentIpc keeps ONE event choke point (the hold must live there, not per producer)',
  )

  // The THIRD side of the same invariant: with the text withheld, the renderer
  // must not paint the synthetic empty assistant placeholder for that run either
  // (a hidden trigger turn has no user row, so the "last row is a user row" rule
  // cannot fire). Otherwise live shows an empty bubble the reload does not have.
  const bridgeSrc = readFileSync(join(repo, 'apps/desktop/src/renderer/src/hooks/useAgentBridge.ts'), 'utf8')
  ok(
    /const hiddenRunRef = useRef\(new Set<string>\(\)\)/.test(bridgeSrc),
    'useAgentBridge tracks runs whose trigger turn was hidden',
  )
  ok(
    /hiddenRunRef\.current\.add\(`\$\{sid\}:\$\{event\.runId\}`\)/.test(bridgeSrc),
    'a hidden trigger turn books its runId (otherwise the terminal event cannot know)',
  )
  ok(
    /suppressEmptyBubble[\s\S]{0,200}hiddenRunRef\.current\.has\(hiddenRunKey\)/.test(bridgeSrc),
    'a hidden run never paints the empty assistant placeholder (live must match the reload drop)',
  )

  const packSrc = readFileSync(join(repo, 'apps/desktop/resources/plugins/proactive/backend.js'), 'utf8')
  const packLiteral = /export const SILENT = '([^']*)'/.exec(packSrc)
  ok(packLiteral, 'the pack still exports its SILENT literal')
  eq(packLiteral[1], mod.SILENT_REPLY_MARKER, 'pack sentinel === shared sentinel')
  console.log('PASS live silent drop is wired to the one shared predicate (#4)')
}

// 22. Issue #8 — a user tapback persisted through the `__loc` locator survives a
// reload, replaces cleanly, and retracts cleanly WITHOUT resurrecting the earlier
// reaction. This is the reload half of the bidirectional reaction contract; the
// live renderer writes `{ reactions: buildReactionUiPatch(...) }` per event.
{
  const transcript = [
    { id: 'hist-u1', role: 'user', content: 'hello world', createdAt: 100 },
    { id: 'hist-a1', role: 'assistant', content: 'hi', createdAt: 101 },
  ]
  const loc = { role: 'user', prefix: 'hello world', createdAt: 100 }
  const add = { v: 1, seq: 1, ts: 200, k: 'msg', id: 'live-1', d: { reactions: { user: { emoji: '👍', ts: 10 } }, __loc: loc } }
  const replace = { v: 1, seq: 2, ts: 201, k: 'msg', id: 'live-1', d: { reactions: { user: { emoji: '🎉', ts: 20 } }, __loc: loc } }
  const retract = { v: 1, seq: 3, ts: 202, k: 'msg', id: 'live-1', d: { reactions: { user: null }, __loc: loc } }

  const reloaded = projectSessionView({ transcript, uiEvents: [add] })
  eq(reloaded.messages[0].reactions, { user: { actor: 'user', emoji: '👍', ts: 10 } }, 'user reaction survives reload via __loc')
  eq(reloaded.messages[1].reactions, undefined, 'sibling row untouched')
  eq(reloaded.diagnostics.synthesized, 0, 'locator join, not synthesis')

  eq(
    projectSessionView({ transcript, uiEvents: [add, replace] }).messages[0].reactions,
    { user: { actor: 'user', emoji: '🎉', ts: 20 } },
    'later reaction replaces the earlier one',
  )

  const retracted = projectSessionView({ transcript, uiEvents: [add, replace, retract] })
  eq(retracted.messages[0].reactions, undefined, 'retraction clears the reaction')
  ok(!('reactions' in retracted.messages[0]), 'no `reactions: null` key leaks onto ProjectionMessage')
  // round-trip through a fresh projection (true reload) still yields nothing
  const again = projectSessionView({ transcript: JSON.parse(JSON.stringify(transcript)), uiEvents: JSON.parse(JSON.stringify([add, replace, retract])) })
  eq(again.messages[0].reactions, undefined, 'retraction is durable across reload (no resurrection)')
  console.log('PASS reactions: __loc add/replace/retract (#8)')
}

// 23. Issue #8 — an agent tapback joined by `__entryId` and a user tapback
// joined by `__loc` land on the SAME transcript row and must merge, not
// clobber each other; an ordinary field (`artifactIds`) from either source must
// still apply.
{
  const transcript = [
    { id: 'hist-a1', entryId: 'e-a1', role: 'assistant', content: 'hello world', createdAt: 101 },
  ]
  const uiEvents = [
    {
      v: 1, seq: 1, ts: 200, k: 'msg', id: 'live-user',
      d: { reactions: { user: { emoji: '👍', ts: 10 } }, __loc: { role: 'assistant', prefix: 'hello world', createdAt: 101 } },
    },
    {
      v: 1, seq: 2, ts: 201, k: 'msg', id: 'evt-agent',
      d: { __entryId: 'e-a1', reactions: { agent: { emoji: '❤️', ts: 11 } } },
    },
    {
      v: 1, seq: 3, ts: 202, k: 'msg', id: 'evt-art',
      d: { __entryId: 'e-a1', artifactIds: ['art1'] },
    },
  ]
  const r = projectSessionView({ transcript, uiEvents })
  eq(r.messages.length, 1, 'one row joined by both keys')
  eq(r.messages[0].reactions, {
    user: { actor: 'user', emoji: '👍', ts: 10 },
    agent: { actor: 'agent', emoji: '❤️', ts: 11 },
  }, 'user (__loc) + agent (__entryId) reactions coexist')
  eq(r.messages[0].artifactIds, ['art1'], 'artifactIds from the entry-id patch still apply')
  eq('__entryId' in r.messages[0], false, 'routing key never leaks')

  // a later retraction from the OTHER join key must win over the earlier reaction
  const crossRetract = projectSessionView({
    transcript,
    uiEvents: [
      uiEvents[0],
      { v: 1, seq: 2, ts: 201, k: 'msg', id: 'evt-agent', d: { __entryId: 'e-a1', reactions: { user: null } } },
    ],
  })
  eq(crossRetract.messages[0].reactions, undefined, 'retraction through __entryId overrides a __loc reaction')
  ok(!('reactions' in crossRetract.messages[0]), 'no null key after cross-key retraction')
  console.log('PASS reactions: __entryId + __loc merge (#8)')
}

// 24. Issue #8 — sequential add → retract patches built by `buildReactionUiPatch`
// (exactly what the renderer persists) fold to no reaction at all. This is the
// negative control for the zombie-tapback bug: a blind object spread would let
// the earlier `{ user: {...} }` patch win and resurrect the retracted emoji.
{
  const { buildReactionUiPatch, applyReactionChange } = await import('./messageReactions.ts')
  const transcript = [{ id: 'row-1', entryId: 'e-1', role: 'user', content: 'react to me', createdAt: 100 }]
  const afterAdd = applyReactionChange(undefined, 'user', '👍', 10)
  const addPatch = buildReactionUiPatch(afterAdd, 'user')
  const retractPatch = buildReactionUiPatch(undefined, 'user')
  eq(addPatch, { user: { actor: 'user', emoji: '👍', ts: 10 } }, 'add patch carries only the actor')
  eq(retractPatch, { user: null }, 'retract patch is an explicit null')

  const added = projectSessionView({
    transcript,
    uiEvents: [{ v: 1, seq: 1, ts: 200, k: 'msg', id: 'row-1', d: { __entryId: 'e-1', reactions: addPatch } }],
  })
  eq(added.messages[0].reactions, { user: { actor: 'user', emoji: '👍', ts: 10 } }, 'add patch paints the tapback')

  const both = projectSessionView({
    transcript,
    uiEvents: [
      { v: 1, seq: 1, ts: 200, k: 'msg', id: 'row-1', d: { __entryId: 'e-1', reactions: addPatch } },
      { v: 1, seq: 2, ts: 201, k: 'msg', id: 'row-1', d: { __entryId: 'e-1', reactions: retractPatch } },
    ],
  })
  eq(both.messages[0].reactions, undefined, 'add → retract folds to no reaction')
  ok(!('reactions' in both.messages[0]), 'the retract does not leave a null key behind')
  eq(both.diagnostics.synthesized, 0, 'reaction patches never synthesize a message')

  // mutation guard: folding the patches with a blind spread (the bug) would
  // leave the stale add patch in the folded record.
  const blind = { ...addPatch, ...retractPatch }
  eq(blind.user, null, 'sanity: spread keeps the retract...')
  const buggyFold = { ...retractPatch, ...addPatch }
  eq(buggyFold.user?.emoji, '👍', 'control: reverse-order spread resurrects the reaction the projection must drop')
  eq(both.messages[0].reactions, undefined, 'projection does NOT resurrect it')
  console.log('PASS reactions: sequential add → retract (#8)')
}

console.log('sessionProjection.selfcheck: all passed')
