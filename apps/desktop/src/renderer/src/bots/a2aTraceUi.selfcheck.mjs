#!/usr/bin/env node
/**
 * Why: in-chat A2A collaboration/handoff UI regressed silently while the trace
 *      row was orphaned. These gates drive the pure matcher (`a2aTurnTraces.ts`)
 *      and render the real `A2aTraceRow` across direct delegation, parallel
 *      collaboration, multi-hop relay, live running, dedupe and refusal states.
 * Run: node --import tsx apps/desktop/src/renderer/src/bots/a2aTraceUi.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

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

// ── 9. Ask + reply dialogue with requestSummary ───────────────────────────
check('[9] ask + reply dialogue renders dashed ask, solid reply, mentions and hop numbers', () => {
  const traces = [
    {
      id: 'd1',
      callerBotId: 'bot_coord',
      targetBotId: 'bot_res',
      hopDepth: 0,
      status: 'ok',
      durationMs: 800,
      requestSummary: 'find sources for the brief',
      summary: '@Coordinator found the sources',
      createdAt: 2_000,
    },
    {
      id: 'd2',
      callerBotId: 'bot_res',
      targetBotId: 'bot_writer',
      hopDepth: 1,
      status: 'ok',
      durationMs: 500,
      requestSummary: 'write the report from these notes',
      summary: 'draft is ready',
      createdAt: 3_000,
    },
  ]
  const match = tracesMod.matchA2aTurnTraces(chat, traces, { now: 6_000 })
  const matched = match.byAssistantId.get('a1')
  assert.equal(matched[0].requestSummary, 'find sources for the brief')
  assert.equal(matched[1].requestSummary, 'write the report from these notes')
  const html = renderToStaticMarkup(
    React.createElement(A2aTraceRow, { traces: matched, locale: 'en', bots: BOTS, botName, defaultOpen: true }),
  )
  assert.ok(html.includes('ft-a2a-trace-turn--ask'), 'ask turn rendered')
  assert.ok(html.includes('ft-a2a-trace-turn--reply'), 'reply turn rendered')
  assert.ok(html.includes('ft-a2a-trace-bubble--ask'), 'dashed ask bubble class')
  assert.ok(html.includes('ft-a2a-trace-bubble--reply'), 'solid reply bubble class')
  assert.ok(html.includes('ft-a2a-trace-mention">@Researcher</span>'), '@target mention highlighted in ask verb')
  assert.ok(html.includes('ft-a2a-trace-mention">@Coordinator</span>'), 'mention highlighted in reply')
  assert.ok(html.includes('find sources for the brief'), 'ask text visible')
  assert.ok(html.includes('draft is ready'), 'reply text visible')
  assert.ok(html.includes('#1') && html.includes('#2'), 'hop numbers visible')
  assert.ok(html.includes('ft-a2a-trace-item--nested'), 'nested relay indentation')
  for (const bot of BOTS) assert.ok(!html.includes(bot.id), `raw bot id leaked: ${bot.id}`)

  const css = readFileSync(new URL('../App.css', import.meta.url), 'utf8')
  assert.ok(
    /\.ft-a2a-trace-bubble--ask\s*\{[^}]*border:\s*1px dashed var\(--ft-a2a-ask-border\)/.test(css),
    'ask bubble must be dashed in CSS',
  )
  assert.ok(
    /\.ft-a2a-trace-bubble--reply\s*\{[^}]*border:\s*1px solid var\(--ft-border(?:-strong)?-color\)/.test(css),
    'reply bubble must be solid in CSS',
  )
})

// ── 10. Legacy trace without requestSummary ───────────────────────────────
check('[10] legacy trace omits the ask bubble but still shows caller → target and reply', () => {
  const traces = [
    {
      id: 'legacy-1',
      callerBotId: 'bot_coord',
      targetBotId: 'bot_res',
      hopDepth: 0,
      status: 'ok',
      durationMs: 700,
      summary: 'legacy reply text',
      createdAt: 2_000,
    },
  ]
  const match = tracesMod.matchA2aTurnTraces(chat, traces, { now: 6_000 })
  const matched = match.byAssistantId.get('a1')
  assert.equal(matched[0].requestSummary, undefined)
  const html = renderToStaticMarkup(
    React.createElement(A2aTraceRow, { traces: matched, locale: 'en', bots: BOTS, botName, defaultOpen: true }),
  )
  assert.ok(!html.includes('ft-a2a-trace-bubble--ask'), 'legacy trace must not render an ask bubble')
  assert.ok(html.includes('ft-a2a-trace-bubble--reply'), 'legacy trace still renders reply bubble')
  assert.ok(html.includes('Coordinator') && html.includes('Researcher') && html.includes('→'))
  assert.ok(html.includes('legacy reply text'))
  assert.ok(html.includes('#1'))
})

// ── 11. Live running tool extraction and working copy ─────────────────────
check('[11] live running tool extracts toolArgs.message and renders localized working copy', () => {
  const messages = [
    { id: 'u1', role: 'user', createdAt: 1_000, content: 'ask researcher' },
    {
      id: 'tool1',
      role: 'tool-call',
      createdAt: 2_000,
      toolName: 'a2a_send',
      toolArgs: { targetBotId: 'bot_res', message: 'find primary sources' },
      toolRunning: true,
      toolStartedAt: 2_000,
    },
    { id: 'a1', role: 'assistant', createdAt: 5_000, content: 'working…' },
  ]
  const match = tracesMod.matchA2aTurnTraces(messages, [], { callerBotId: 'bot_coord', now: 3_500 })
  const matched = match.byAssistantId.get('a1')
  assert.equal(matched[0].requestSummary, 'find primary sources')
  const html = renderToStaticMarkup(
    React.createElement(A2aTraceRow, { traces: matched, locale: 'zh', bots: BOTS, botName }),
  )
  assert.ok(html.includes('find primary sources'), 'ask request visible')
  assert.ok(html.includes('ft-a2a-trace-bubble--ask'))
  assert.ok(html.includes('ft-a2a-trace-bubble--running'))
  assert.ok(html.includes('正在处理协作请求…'), 'localized working copy when reply is empty')

  const noSummaryMessages = [
    { id: 'u1', role: 'user', createdAt: 1_000, content: 'ask researcher' },
    {
      id: 'tool2',
      role: 'tool-call',
      createdAt: 2_000,
      toolName: 'a2a_send',
      toolArgs: { targetBotId: 'bot_res' },
      toolRunning: true,
      toolStartedAt: 2_000,
    },
    { id: 'a1', role: 'assistant', createdAt: 5_000, content: 'working…' },
  ]
  const matchNoSummary = tracesMod.matchA2aTurnTraces(noSummaryMessages, [], {
    callerBotId: 'bot_coord',
    now: 3_000,
  })
  const noSummaryTrace = matchNoSummary.byAssistantId.get('a1')[0]
  assert.equal(noSummaryTrace.requestSummary, undefined)
  const noSummaryHtml = renderToStaticMarkup(
    React.createElement(A2aTraceRow, { traces: [noSummaryTrace], locale: 'en', bots: BOTS, botName }),
  )
  assert.ok(noSummaryHtml.includes('Working on handoff…'))
  assert.ok(!noSummaryHtml.includes('ft-a2a-trace-bubble--ask'))
})

// ── 12. Completed tool row backfills requestSummary ───────────────────────
check('[12] completed tool row backfills requestSummary onto a legacy persisted trace', () => {
  const messages = [
    { id: 'u1', role: 'user', createdAt: 1_000, content: 'ask researcher' },
    {
      id: 'tool1',
      role: 'tool-call',
      createdAt: 2_000,
      toolName: 'a2a.send',
      toolArgs: { targetBotId: 'bot_res', message: 'backfilled prompt' },
      toolRunning: false,
      toolOk: true,
    },
    { id: 'a1', role: 'assistant', createdAt: 5_000, content: 'done' },
  ]
  const traces = [
    {
      id: 'persisted-legacy',
      callerBotId: 'bot_coord',
      targetBotId: 'bot_res',
      hopDepth: 0,
      status: 'ok',
      durationMs: 1_500,
      createdAt: 2_000,
    },
  ]
  const match = tracesMod.matchA2aTurnTraces(messages, traces, { callerBotId: 'bot_coord', now: 6_000 })
  const matched = match.byAssistantId.get('a1')
  assert.equal(matched.length, 1)
  assert.equal(matched[0].id, 'persisted-legacy')
  assert.equal(matched[0].requestSummary, 'backfilled prompt')
  const html = renderToStaticMarkup(
    React.createElement(A2aTraceRow, { traces: matched, locale: 'en', bots: BOTS, botName, defaultOpen: true }),
  )
  assert.ok(html.includes('backfilled prompt'))
  assert.ok(html.includes('ft-a2a-trace-bubble--ask'))
})

// ── 13. Avatar variants and deterministic non-green initial badges ────────
check('[13] SVG/image/preset avatars render and missing avatars use deterministic initial badges', () => {
  const avatarBots = [
    { id: 'bot_svg', name: 'SvgBot', avatar: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/></svg>' },
    { id: 'bot_img', name: 'ImgBot', avatar: 'data:image/png;base64,AAAA' },
    { id: 'bot_preset', name: 'PresetBot', avatar: 'preset:search' },
    { id: 'bot_plain', name: 'PlainBot' },
    { id: 'bot_plain2', name: 'OtherBot' },
    { id: 'bot_coord', name: 'Coordinator' },
  ]
  const byId = new Map(avatarBots.map((b) => [b.id, b]))
  const resolver = (id) => byId.get(id)?.name
  const traces = [
    {
      id: 'av1',
      callerBotId: 'bot_coord',
      targetBotId: 'bot_svg',
      hopDepth: 0,
      status: 'ok',
      durationMs: 100,
      requestSummary: 'draw a diagram',
      summary: 'svg done',
      createdAt: 2_000,
    },
    {
      id: 'av2',
      callerBotId: 'bot_img',
      targetBotId: 'bot_preset',
      hopDepth: 0,
      status: 'ok',
      durationMs: 100,
      requestSummary: 'search the web',
      summary: 'preset done',
      createdAt: 2_100,
    },
    {
      id: 'av3',
      callerBotId: 'bot_plain',
      targetBotId: 'bot_plain2',
      hopDepth: 0,
      status: 'ok',
      durationMs: 100,
      requestSummary: 'compare notes',
      summary: 'plain done',
      createdAt: 2_200,
    },
  ]
  const match = tracesMod.matchA2aTurnTraces(chat, traces, { now: 6_000 })
  const matched = match.byAssistantId.get('a1')
  const props = { traces: matched, locale: 'en', bots: avatarBots, botName: resolver, defaultOpen: true }
  const html = renderToStaticMarkup(React.createElement(A2aTraceRow, props))
  assert.ok(html.includes('src="data:image/svg+xml;charset=utf-8,'), 'inline svg renders as img data URL')
  assert.ok(html.includes('src="data:image/png;base64,AAAA"'), 'png data URL renders as img')
  assert.ok(html.includes('ft-a2a-trace-avatar--preset'), 'preset avatar renders as inline svg')
  assert.ok(/<span class="ft-a2a-trace-avatar ft-a2a-trace-avatar--preset"/.test(html))
  assert.ok(/<svg viewBox="0 0 24 24"/.test(html), 'preset uses compact 24x24 viewBox')
  const initialClassRe = /ft-a2a-trace-initial ft-a2a-trace-initial--([0-3])/g
  const classes = [...html.matchAll(initialClassRe)].map((m) => m[1])
  assert.ok(classes.length >= 2, 'missing avatars fall back to initial badges')
  assert.ok(classes.every((c) => ['0', '1', '2', '3'].includes(c)), 'palette index is 0..3')
  assert.ok(classes.includes('2') && classes.includes('0'), 'bot id hashing distributes palettes')
  const htmlAgain = renderToStaticMarkup(React.createElement(A2aTraceRow, props))
  assert.equal(htmlAgain, html, 'initial palette class is deterministic for the same bot id')
  for (const bot of avatarBots) assert.ok(!html.includes(bot.id), `raw bot id leaked: ${bot.id}`)
})

// ── 14. Request text extraction + participant id helper ───────────────────
check('[14] a2aRequestText and a2aParticipantBotIds understand tool args and hop order', () => {
  assert.equal(tracesMod.a2aRequestText({ message: '  hello  ' }), 'hello')
  assert.equal(tracesMod.a2aRequestText({ prompt: 'p' }), 'p')
  assert.equal(tracesMod.a2aRequestText({ task: 't' }), 't')
  assert.equal(tracesMod.a2aRequestText({ question: 'q' }), 'q')
  assert.equal(tracesMod.a2aRequestText({ input: 'i' }), 'i')
  assert.equal(tracesMod.a2aRequestText({ message: '   ', prompt: 'fallback' }), 'fallback')
  assert.equal(tracesMod.a2aRequestText(undefined), undefined)
  const ids = tracesMod.a2aParticipantBotIds(
    [
      { id: 'p2', callerBotId: 'bot_res', targetBotId: 'bot_writer', hopDepth: 1, status: 'ok', createdAt: 2 },
      { id: 'p1', callerBotId: 'bot_coord', targetBotId: 'bot_res', hopDepth: 0, status: 'ok', createdAt: 1 },
    ],
    3,
  )
  assert.deepEqual(ids, ['bot_res', 'bot_writer'])
  assert.deepEqual(
    tracesMod.a2aParticipantBotIds([
      { id: 'p1', callerBotId: 'bot_coord', targetBotId: '', hopDepth: 0, status: 'ok' },
    ]),
    ['bot_coord'],
  )
})

// ── 15. Completed trace with no summary omits empty reply bubble ──────────
check('[15] completed trace with no summary does not render an empty reply bubble', () => {
  const traces = [
    {
      id: 'nosummary-1',
      callerBotId: 'bot_coord',
      targetBotId: 'bot_res',
      hopDepth: 0,
      status: 'ok',
      durationMs: 600,
      requestSummary: 'ask with no reply summary',
      createdAt: 2_000,
    },
  ]
  const match = tracesMod.matchA2aTurnTraces(chat, traces, { now: 6_000 })
  const matched = match.byAssistantId.get('a1')
  const html = renderToStaticMarkup(
    React.createElement(A2aTraceRow, { traces: matched, locale: 'en', bots: BOTS, botName, defaultOpen: true }),
  )
  assert.ok(html.includes('ask with no reply summary'), 'ask request visible')
  assert.ok(!html.includes('ft-a2a-trace-bubble--reply'), 'empty reply bubble must not render')
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.log(`failed: ${failures.join(' | ')}`)
  process.exit(1)
}
