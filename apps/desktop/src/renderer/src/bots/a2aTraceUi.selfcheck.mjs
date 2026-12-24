#!/usr/bin/env node
/**
 * Why: in-chat A2A collaboration/handoff UI regressed silently while the trace
 *      row was orphaned. These gates drive the pure matcher (`a2aTurnTraces.ts`)
 *      and render the real `A2aTraceRow` across direct delegation, parallel
 *      collaboration, multi-hop relay, live running, dedupe and refusal states.
 * Run: node --import tsx apps/desktop/src/renderer/src/bots/a2aTraceUi.selfcheck.mjs
 */
import assert from 'node:assert/strict'

const tracesMod = await import('./a2aTurnTraces.ts')
const { A2aTraceRow } = await import('./A2aTraceRow.tsx')
const React = (await import('react')).default
globalThis.React ??= React
const { renderToStaticMarkup } = await import('react-dom/server')

let passed = 0
let failed = 0
const failures = []

function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`  ok   ${name}`)
  } catch (error) {
    failed++
    failures.push(name)
    console.log(`  FAIL ${name}\n       ${error instanceof Error ? error.message : error}`)
  }
}

const BOTS = [
  { id: 'bot_coord', name: 'Coordinator', avatar: '' },
  { id: 'bot_res', name: 'Researcher' },
  { id: 'bot_writer', name: 'Writer' },
]
const BOT_BY_ID = new Map(BOTS.map((b) => [b.id, b]))
const botName = (id) => BOT_BY_ID.get(id)?.name
const names = (id) => botName(id) ?? id

const chat = [
  { id: 'u1', role: 'user', createdAt: 1_000, content: 'please research and write' },
  { id: 'a1', role: 'assistant', createdAt: 5_000, content: 'Done.' },
]

// ── 1. Direct delegation ──────────────────────────────────────────────────
check('[1] direct delegation attaches to the assistant turn and previews caller → target', () => {
  const traces = [
    {
      id: 't1',
      callerBotId: 'bot_coord',
      targetBotId: 'bot_res',
      hopDepth: 0,
      status: 'ok',
      durationMs: 1200,
      summary: 'research notes',
      createdAt: 2_000,
    },
  ]
  const match = tracesMod.matchA2aTurnTraces(chat, traces, { now: 6_000 })
  const matched = match.byAssistantId.get('a1')
  assert.ok(matched && matched.length === 1, 'trace must attach to assistant turn')
  assert.equal(matched[0].id, 't1')
  assert.equal(tracesMod.a2aTracePreview(matched, names), 'Coordinator → Researcher')
  assert.equal(tracesMod.totalA2aDurationMs(matched), 1200)
  assert.equal(tracesMod.overallA2aStatus(matched), 'ok')
})

// ── 2. Parallel collaboration A -> B, A -> C ──────────────────────────────
check('[2] parallel collaboration keeps both hops in one turn and previews a comma list', () => {
  const traces = [
    {
      id: 't1',
      callerBotId: 'bot_coord',
      targetBotId: 'bot_res',
      hopDepth: 0,
      status: 'ok',
      durationMs: 800,
      createdAt: 2_000,
    },
    {
      id: 't2',
      callerBotId: 'bot_coord',
      targetBotId: 'bot_writer',
      hopDepth: 0,
      status: 'ok',
      durationMs: 800,
      createdAt: 2_100,
    },
  ]
  const match = tracesMod.matchA2aTurnTraces(chat, traces, { now: 6_000 })
  const matched = match.byAssistantId.get('a1')
  assert.equal(matched.length, 2)
  assert.equal(tracesMod.a2aTracePreview(matched, names), 'Coordinator → Researcher, Writer')
  // Parallel hops overlap: total is the span (2100 + 800 - 2000 = 900), not the sum.
  assert.equal(tracesMod.totalA2aDurationMs(matched), 900)
})

// ── 3. 3-bot relay A -> B -> C ────────────────────────────────────────────
check('[3] 3-bot relay orders hops by depth and previews the chained path', () => {
  const traces = [
    {
      id: 't2',
      callerBotId: 'bot_res',
      targetBotId: 'bot_writer',
      hopDepth: 1,
      status: 'ok',
      durationMs: 500,
      createdAt: 3_000,
    },
    {
      id: 't1',
      callerBotId: 'bot_coord',
      targetBotId: 'bot_res',
      hopDepth: 0,
      status: 'ok',
      durationMs: 900,
      createdAt: 2_000,
    },
  ]
  const match = tracesMod.matchA2aTurnTraces(chat, traces, { now: 6_000 })
  const matched = match.byAssistantId.get('a1')
  assert.deepEqual(matched.map((t) => t.id), ['t1', 't2'])
  assert.equal(tracesMod.a2aTracePreview(matched, names), 'Coordinator → Researcher → Writer')
  const html = renderToStaticMarkup(
    React.createElement(A2aTraceRow, { traces: matched, locale: 'en', bots: BOTS, botName, defaultOpen: true }),
  )
  assert.ok(html.includes('#1'), 'first hop number')
  assert.ok(html.includes('#2'), 'second hop number')
  assert.ok(html.includes('ft-a2a-trace-item--nested'), 'nested hop indentation')
  assert.ok(html.includes('Coordinator → Researcher → Writer'))
  assert.ok(!html.includes('bot_coord') && !html.includes('bot_writer'), 'raw ids must not render')
})

// ── 4. Live running state ─────────────────────────────────────────────────
check('[4] live a2a_send tool row renders a running hop and auto-expands', () => {
  const messages = [
    { id: 'u1', role: 'user', createdAt: 1_000, content: 'ask researcher' },
    {
      id: 'tool1',
      role: 'tool-call',
      createdAt: 2_000,
      toolName: 'a2a_send',
      toolArgs: { targetBotId: 'bot_res', message: 'find sources' },
      toolRunning: true,
      toolStartedAt: 2_000,
    },
    { id: 'a1', role: 'assistant', createdAt: 5_000, content: 'working…' },
  ]
  const match = tracesMod.matchA2aTurnTraces(messages, [], {
    callerBotId: 'bot_coord',
    now: 3_500,
  })
  const matched = match.byAssistantId.get('a1')
  assert.ok(matched && matched.length === 1, 'live tool row attaches to assistant turn')
  assert.equal(matched[0].status, 'running')
  assert.equal(matched[0].callerBotId, 'bot_coord')
  assert.equal(matched[0].targetBotId, 'bot_res')
  assert.equal(matched[0].durationMs, 1500)
  assert.equal(tracesMod.overallA2aStatus(matched), 'running')
  const html = renderToStaticMarkup(
    React.createElement(A2aTraceRow, { traces: matched, locale: 'zh', bots: BOTS, botName }),
  )
  assert.ok(html.includes('<ul'), 'running trace must auto-expand')
  assert.ok(html.includes('进行中'), 'localized running status')
  assert.ok(html.includes('Coordinator') && html.includes('Researcher'))
  assert.ok(html.includes('1.5s'), 'live elapsed duration')
})

// ── 5. Dedupe completed tool row against persisted trace ──────────────────
check('[5] completed a2a tool row dedupes against the persisted trace (one render per hop)', () => {
  const messages = [
    { id: 'u1', role: 'user', createdAt: 1_000, content: 'ask researcher' },
    {
      id: 'tool1',
      role: 'tool-call',
      createdAt: 2_000,
      toolName: 'a2a.send',
      toolArgs: { targetBotId: 'bot_res', message: 'find sources' },
      toolRunning: false,
      toolOk: true,
    },
    { id: 'a1', role: 'assistant', createdAt: 5_000, content: 'done' },
  ]
  const traces = [
    {
      id: 'persisted-1',
      callerBotId: 'bot_coord',
      targetBotId: 'bot_res',
      hopDepth: 0,
      status: 'ok',
      durationMs: 1500,
      createdAt: 2_000,
    },
  ]
  const match = tracesMod.matchA2aTurnTraces(messages, traces, { callerBotId: 'bot_coord', now: 6_000 })
  const matched = match.byAssistantId.get('a1')
  assert.equal(matched.length, 1, `expected one hop, got ${matched.length}`)
  assert.equal(matched[0].id, 'persisted-1')
  assert.ok(!matched.some((t) => String(t.id).startsWith('live:')), 'completed tool echo must be dropped')
})

// ── 6. Error / refusal states + rendering ─────────────────────────────────
check('[6] cycle / max-hops / timeout render localized badges, duration and names', () => {
  const traces = [
    {
      id: 'e1',
      callerBotId: 'bot_coord',
      targetBotId: 'bot_res',
      hopDepth: 0,
      status: 'cycle',
      durationMs: 250,
      summary: 'A2A cycle refused',
      createdAt: 2_000,
    },
    {
      id: 'e2',
      callerBotId: 'bot_res',
      targetBotId: 'bot_writer',
      hopDepth: 1,
      status: 'max-hops',
      durationMs: 1500,
      summary: 'A2A depth limit reached',
      createdAt: 2_300,
    },
    {
      id: 'e3',
      callerBotId: 'bot_writer',
      targetBotId: 'bot_coord',
      hopDepth: 2,
      status: 'timeout',
      durationMs: 60_000,
      createdAt: 2_500,
    },
  ]
  const match = tracesMod.matchA2aTurnTraces(chat, traces, { now: 70_000 })
  const matched = match.byAssistantId.get('a1')
  assert.equal(matched.length, 3)
  assert.equal(tracesMod.overallA2aStatus(matched), 'error')
  assert.equal(tracesMod.totalA2aDurationMs(matched), 60_500)
  const html = renderToStaticMarkup(
    React.createElement(A2aTraceRow, { traces: matched, locale: 'zh', bots: BOTS, botName, defaultOpen: true }),
  )
  assert.ok(html.includes('循环拒绝'), 'cycle badge')
  assert.ok(html.includes('超出跳数上限'), 'max-hops badge')
  assert.ok(html.includes('超时'), 'timeout badge')
  assert.ok(html.includes('3 跳'), 'total hop count')
  assert.ok(html.includes('1m 0s'), 'total duration')
  assert.ok(html.includes('250ms') && html.includes('1.5s'), 'per-hop durations')
  assert.ok(html.includes('ft-a2a-trace-status--cycle'))
  assert.ok(html.includes('ft-a2a-trace-status--max-hops'))
  assert.ok(html.includes('ft-a2a-trace-status--timeout'))
  for (const bot of BOTS) assert.ok(!html.includes(bot.id), `raw bot id leaked: ${bot.id}`)
  assert.ok(!html.includes('@bot'), 'never fall back to @bot when bot metadata is provided')
})

// ── 7. Target id extraction follows main's parameter names ────────────────
check('[7] a2aTargetBotId prefers targetBotId and strips a leading @', () => {
  assert.equal(tracesMod.a2aTargetBotId({ targetBotId: '@bot_res', botId: 'other' }), 'bot_res')
  assert.equal(tracesMod.a2aTargetBotId({ botId: 'bot_writer' }), 'bot_writer')
  assert.equal(tracesMod.a2aTargetBotId({ message: 'x' }), undefined)
})

// ── 8. Orphan live trace (no assistant row yet) stays visible ─────────────
check('[8] live hop with no assistant row goes to orphan so the chat still shows progress', () => {
  const messages = [
    { id: 'u1', role: 'user', createdAt: 1_000, content: 'go' },
    {
      id: 'tool1',
      role: 'tool-call',
      createdAt: 2_000,
      toolName: 'a2a.send',
      toolArgs: { targetBotId: 'bot_res' },
      toolRunning: true,
      toolStartedAt: 2_000,
    },
  ]
  const match = tracesMod.matchA2aTurnTraces(messages, [], { callerBotId: 'bot_coord', now: 3_000 })
  assert.equal(match.orphan.length, 1)
  assert.equal(match.orphan[0].status, 'running')
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.log(`failed: ${failures.join(' | ')}`)
  process.exit(1)
}
