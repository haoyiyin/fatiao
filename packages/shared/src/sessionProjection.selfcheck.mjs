#!/usr/bin/env node
// sessionProjection selfcheck — run: node --import tsx packages/shared/src/sessionProjection.selfcheck.mjs
// Also auto-discovered by apps/desktop/scripts/run-selfchecks.mjs (walk src/**/*.selfcheck.mjs)
import assert from 'node:assert/strict'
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

console.log('sessionProjection.selfcheck: all passed')
