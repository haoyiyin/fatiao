// hooks.selfcheck.mjs — PORT B behaviour of the Telegram channel (ported from
// the standalone pack's extension.selfcheck).
//
// Drives the REAL pack extension (createExtensions) against a temp dataRoot:
// session context → agent record → telegram channel runtime → hooks → the real
// stateless outbound.js → a recording Bot API transport. Nothing is stubbed
// except the transport and the host config call, so routing, prompt assembly,
// dedupe and the outbox queue are all exercised end to end.
//
// Run: node apps/desktop/resources/plugins/agent-bot/channels/telegram/hooks.selfcheck.mjs

import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { setTransportForTest } from './http.js'
import { addBot, getBot, readBots, setBotEnabled, updateBot } from './bots.js'
import { readOutbox, writeOutbox } from './outbox.js'
import { peerKeyForChat } from './protocol.js'
import { addAgent, updateAgent } from '../../agents.js'
import { bind } from '../../bindings.js'
import { newSessionId, rememberSessionContext, roomKeyFor } from '../../sessionmap-core.js'
import { createExtensions, PROGRESS_RULES } from '../../extension.js'
import { CHANNEL_APPENDIX } from './hooks.js'

const here = dirname(fileURLToPath(import.meta.url))
let pass = 0
let fail = 0
async function check(name, fn) {
  try {
    await fn()
    pass++
    console.log('ok -', name)
  } catch (e) {
    fail++
    console.error('FAIL -', name + ':', e && e.message ? e.message : e)
  }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ── temp dataRoot (never touches a real install) ──

const root = mkdtempSync(join(tmpdir(), 'fatiao-bot-hooks-'))
const packDir = join(root, 'agent', 'plugins', 'agent-bot')
const packData = join(packDir, 'data')
const channelDir = join(packData, 'channels', 'telegram')
const workDir = mkdtempSync(join(tmpdir(), 'fatiao-bot-cwd-'))
mkdirSync(channelDir, { recursive: true })
// The pack code (channels/<id>/index.js) is discovered from the pack dir at
// runtime; the temp pack dir only holds data, so link the real tree in.
try {
  symlinkSync(join(here, '..'), join(packDir, 'channels'), 'dir')
} catch {
  cpSync(join(here, '..'), join(packDir, 'channels'), { recursive: true })
}

const BASE = 'https://api.telegram.test'
const TOKEN_A = '100000001:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'
const TOKEN_B = '200000002:BBHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'
const channelConfigFile = join(channelDir, 'config.json')
const writeChannelConfig = (patch) =>
  writeFileSync(channelConfigFile, JSON.stringify({ enabled: true, baseUrl: BASE, ...patch }, null, 2))
writeChannelConfig({})

const agentA = addAgent(packData, { name: 'A', persona: 'A 的身份', replyProgress: 'off' })
const agentB = addAgent(packData, { name: 'B', persona: 'B 的身份', replyProgress: 'off' })
addBot(channelDir, { label: 'A', secret: { token: TOKEN_A }, allowedUserIds: ['1'] })
addBot(channelDir, { label: 'B', secret: { token: TOKEN_B }, allowedUserIds: ['2'] })
bind(packData, { agentId: agentA.id, channel: 'telegram', botId: 'b1' })
bind(packData, { agentId: agentB.id, channel: 'telegram', botId: 'b2' })

const peerA = peerKeyForChat({ chatType: 'private', chatId: 777 })
const sidA = newSessionId(roomKeyFor(agentA.id, 'telegram', 'b1', peerA))
const sidB = newSessionId(roomKeyFor(agentB.id, 'telegram', 'b2', peerA))
rememberSessionContext(packData, { sessionId: sidA, roomKey: roomKeyFor(agentA.id, 'telegram', 'b1', peerA), agentId: agentA.id, channel: 'telegram', botId: 'b1', peerKey: peerA, chatId: '777', chatType: 'private', messageThreadId: 0 })
rememberSessionContext(packData, { sessionId: sidB, roomKey: roomKeyFor(agentB.id, 'telegram', 'b2', peerA), agentId: agentB.id, channel: 'telegram', botId: 'b2', peerKey: peerA, chatId: '777', chatType: 'private', messageThreadId: 0 })
const sidOther = 'plugin_sess_other_0123456789abcdef'

// ── recording transport ──

const sent = { text: [], file: [], action: 0 }
let failSend = null // 'permanent' → every sendMessage answers 400

function bodyOf(req) {
  if (typeof req.body === 'string') {
    try {
      return JSON.parse(req.body)
    } catch {
      return null
    }
  }
  return null
}

setTransportForTest(async (req) => {
  const m = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(new URL(req.url).pathname)
  if (!m) return { status: 404, headers: {}, ok: false, body: Buffer.from('nope') }
  const token = m[1]
  const method = m[2]
  if (method === 'sendMessage') {
    if (failSend === 'permanent') {
      return { status: 400, headers: {}, ok: false, body: Buffer.from(JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request' })) }
    }
    const body = bodyOf(req) || {}
    sent.text.push({ token, chatId: String(body.chat_id), text: String(body.text) })
    return { status: 200, headers: {}, ok: true, body: Buffer.from(JSON.stringify({ ok: true, result: { message_id: 1 } })) }
  }
  if (method === 'sendPhoto' || method === 'sendDocument') {
    // The multipart body carries the filename; a send that reaches here means
    // sendMediaFile's statSync(filePath) succeeded (a relative path would have
    // been resolved against the WRONG cwd in this test process and failed).
    const raw = Buffer.isBuffer(req.body) ? req.body.toString('latin1') : String(req.body || '')
    const rawName = /filename="([^"]*)"/.exec(raw)?.[1] || ''
    // Multipart header bytes are UTF-8 on the wire; latin1 read them byte-wise.
    const filename = Buffer.from(rawName, 'latin1').toString('utf8')
    sent.file.push({ token, method, filename, bytes: Buffer.isBuffer(req.body) ? req.body.length : 0 })
    return { status: 200, headers: {}, ok: true, body: Buffer.from(JSON.stringify({ ok: true, result: { message_id: 2 } })) }
  }
  if (method === 'sendChatAction') {
    sent.action++
    return { status: 200, headers: {}, ok: true, body: Buffer.from(JSON.stringify({ ok: true, result: true })) }
  }
  return { status: 404, headers: {}, ok: false, body: Buffer.from(JSON.stringify({ ok: false, error_code: 404, description: 'unknown' })) }
})

// ── extension harness ──

const logs = []

function makeApi(sessionId) {
  return {
    slug: 'agent-bot',
    sessionId,
    dataRoot: root,
    dataDir: packData,
    cwd: workDir,
    hostCall: async (name) => {
      if (name === 'getPluginConfig') return { enabled: true }
      return { ok: true }
    },
    require: async () => ({}),
    log: (...args) => logs.push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(' ')),
  }
}

function hooksFor(sessionId) {
  // pi supports MANY handlers per event for one extension (runner.js: "A single
  // extension may register multiple handlers for the same event"): this fake
  // seat mirrors that — the pack routes channel hooks AND keeps memory
  // bookkeeping on message_end / agent_settled.
  const registered = new Map()
  const pi = {
    on: (name, fn) => {
      const list = registered.get(name) || []
      list.push(fn)
      registered.set(name, list)
    },
  }
  createExtensions(makeApi(sessionId)).agentHooks[0](pi)
  const hooks = new Map()
  for (const [name, list] of registered) {
    hooks.set(name, async (event, ctx) => {
      let out
      for (const fn of list) {
        const res = await fn(event, ctx)
        if (res !== undefined) out = res
      }
      return out
    })
  }
  assert.ok(hooks.get('agent_settled'), 'extension registers agent_settled')
  assert.ok(hooks.get('before_agent_start'), 'extension registers before_agent_start')
  return hooks
}

function reset() {
  sent.text.length = 0
  sent.file.length = 0
  sent.action = 0
  logs.length = 0
  failSend = null
  writeChannelConfig({})
  writeOutbox(channelDir, [])
}

const assistantText = (text) => ({ message: { role: 'assistant', content: [{ type: 'text', text }] } })
const assistantWithTool = (text) => ({
  message: {
    role: 'assistant',
    content: [
      { type: 'text', text },
      { type: 'toolCall', name: 'bash' },
    ],
  },
})
const setProgress = (agentId, level) => updateAgent(packData, agentId, { replyProgress: level })
const outbox = () => readOutbox(channelDir)

// ── single connection owner ──

await check('the agent seat never starts a poller of its own', () => {
  const ext = readFileSync(join(here, '..', '..', 'extension.js'), 'utf8')
  for (const banned of ['getUpdates', 'deleteWebhook', 'createServer', 'setInterval']) {
    assert.equal(ext.includes(banned), false, `extension.js must not reference ${banned}`)
  }
  const hooks = readFileSync(join(here, 'hooks.js'), 'utf8')
  for (const banned of ['getUpdates', 'deleteWebhook', 'setInterval']) {
    assert.equal(hooks.includes(banned), false, `hooks.js must not reference ${banned}`)
  }
  assert.ok(hooks.includes("from './outbound.js'"), 'the hooks reuse outbound.js')
})

// ── prompt assembly / persona ──

await check('persona, progress rules and the channel appendix are appended', async () => {
  reset()
  const hooks = hooksFor(sidA)
  const out = await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  assert.ok(out.systemPrompt.startsWith('BASE\n\nA 的身份'), 'the agent persona is appended')
  assert.ok(out.systemPrompt.includes(PROGRESS_RULES.off), 'the agent 过程消息 level is spelled out')
  assert.ok(out.systemPrompt.endsWith(CHANNEL_APPENDIX), 'the channel appendix goes last')
  assert.ok(!out.systemPrompt.includes('B 的身份'))
})

await check('a second agent gets its own persona (no cross-talk)', async () => {
  reset()
  const hooks = hooksFor(sidB)
  const out = await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  assert.ok(out.systemPrompt.includes('B 的身份'))
  assert.ok(!out.systemPrompt.includes('A 的身份'))
})

await check('a session that is not ours is left untouched', async () => {
  reset()
  const hooks = hooksFor(sidOther)
  assert.equal(await hooks.get('before_agent_start')({ systemPrompt: 'BASE' }), undefined)
  await hooks.get('message_end')(assistantText('不该发'))
  await hooks.get('agent_settled')({})
  assert.equal(sent.text.length, 0)
})

await check('a session whose agent was deleted sends nothing', async () => {
  reset()
  const sid = newSessionId(roomKeyFor('a999', 'telegram', 'b1', peerA))
  rememberSessionContext(packData, { sessionId: sid, roomKey: roomKeyFor('a999', 'telegram', 'b1', peerA), agentId: 'a999', channel: 'telegram', botId: 'b1', peerKey: peerA, chatId: '777', chatType: 'private' })
  const hooks = hooksFor(sid)
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  await hooks.get('message_end')(assistantText('读不到智能体'))
  await hooks.get('agent_settled')({})
  assert.equal(sent.text.length, 0)
})

// ── final reply ──

await check('the final reply is sent exactly once, with this bot token and chat', async () => {
  reset()
  const hooks = hooksFor(sidA)
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  await hooks.get('message_end')(assistantWithTool('让我查一下'))
  assert.equal(sent.text.length, 0, 'a tool-carrying turn is not the final answer')
  await hooks.get('message_end')(assistantText('查完了：42'))
  await hooks.get('agent_settled')({})
  assert.equal(sent.text.length, 1)
  assert.equal(sent.text[0].text, '查完了：42')
  assert.equal(sent.text[0].token, TOKEN_A)
  assert.equal(sent.text[0].chatId, '777')
})

await check('the second agent replies with its own token', async () => {
  reset()
  const hooks = hooksFor(sidB)
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  await hooks.get('message_end')(assistantText('B 的回答'))
  await hooks.get('agent_settled')({})
  assert.equal(sent.text.length, 1)
  assert.equal(sent.text[0].token, TOKEN_B)
})

await check('a silent run sends nothing', async () => {
  reset()
  const hooks = hooksFor(sidA)
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  await hooks.get('agent_settled')({})
  assert.equal(sent.text.length, 0)
})

// ── MEDIA lines ──

await check('MEDIA: lines are stripped from the reply and the file is sent', async () => {
  reset()
  const hooks = hooksFor(sidA)
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  const f = join(workDir, '季度 报告 2026.pdf')
  writeFileSync(f, 'PDF')
  await hooks.get('message_end')(assistantText(`你要的报告：\nMEDIA:${f}\n还要别的吗？`))
  await hooks.get('agent_settled')({})
  assert.equal(sent.text.length, 1)
  assert.equal(sent.text[0].text, '你要的报告：\n还要别的吗？', 'the MEDIA line is removed, the rest is untouched')
  assert.equal(sent.file.length, 1)
  assert.equal(sent.file[0].filename, '季度 报告 2026.pdf')
  assert.equal(sent.file[0].token, TOKEN_A)
})

await check('a file imported through artifact.import is forwarded once', async () => {
  reset()
  const hooks = hooksFor(sidA)
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  const f = join(workDir, 'slides.html')
  writeFileSync(f, '<html></html>')
  await hooks.get('tool_result')({
    toolName: 'artifact_import',
    isError: false,
    input: { path: f },
    content: [{ type: 'text', text: '已发卡' }],
  })
  assert.equal(sent.file.length, 1)
  // A MEDIA line for the same file later in the run must not duplicate it.
  await hooks.get('message_end')(assistantText(`好了\nMEDIA:${f}`))
  await hooks.get('agent_settled')({})
  assert.equal(sent.file.length, 1, 'same path is sent once per run')
})

await check('relative import + absolute MEDIA = one send (dedupe is canonical)', async () => {
  const rel = 'note.md'
  const abs = join(workDir, 'note.md')
  writeFileSync(abs, 'hello', 'utf8')

  reset()
  let hooks = hooksFor(sidA)
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  await hooks.get('tool_result')({ toolName: 'artifact_import', isError: false, input: { path: rel }, content: [] })
  assert.equal(sent.file.length, 1, 'the import is forwarded')
  await hooks.get('message_end')(assistantText(`好了\nMEDIA:${abs}`))
  await hooks.get('agent_settled')({})
  assert.equal(sent.file.length, 1, 'relative import + absolute MEDIA must not send twice')

  reset()
  hooks = hooksFor(sidA)
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  for (let i = 0; i < 2; i++) {
    await hooks.get('tool_result')({ toolName: 'artifact_import', isError: false, input: { path: rel }, content: [] })
  }
  assert.equal(sent.file.length, 1, 'a second import of the same file is skipped')

  const other = join(workDir, 'other.md')
  writeFileSync(other, 'world', 'utf8')
  reset()
  hooks = hooksFor(sidA)
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  await hooks.get('message_end')(assistantText(`MEDIA:${abs}\nMEDIA:${other}`))
  await hooks.get('agent_settled')({})
  assert.equal(sent.file.length, 2, 'two different files are two sends')
})

await check('a file under dataRoot/agent is refused', async () => {
  reset()
  const hooks = hooksFor(sidA)
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  const secret = join(packDir, 'config.json')
  writeFileSync(secret, '{}')
  await hooks.get('message_end')(assistantText(`MEDIA:${secret}`))
  await hooks.get('agent_settled')({})
  assert.equal(sent.file.length, 0)
})

// ── failure lanes ──

await check('a failed text send is queued in the outbox with botId + peerKey', async () => {
  reset()
  failSend = 'permanent'
  const hooks = hooksFor(sidA)
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  await hooks.get('message_end')(assistantText('发不出去的一句'))
  await hooks.get('agent_settled')({})
  assert.equal(sent.text.length, 0)
  const q = outbox()
  assert.equal(q.length, 1)
  assert.equal(q[0].botId, 'b1')
  assert.equal(q[0].peerKey, peerA)
  assert.equal(q[0].kind, 'text')
  assert.equal(q[0].text, '发不出去的一句')
})

await check('a failed file send is queued in the outbox', async () => {
  reset()
  const hooks = hooksFor(sidA)
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  // A directory is a permanent (non-retryable) media failure; the raw path is
  // queued so the backend retries it later.
  await hooks.get('message_end')(assistantText(`MEDIA:${workDir}`))
  await hooks.get('agent_settled')({})
  assert.equal(sent.file.length, 0)
  const q = outbox()
  assert.equal(q.length, 1)
  assert.equal(q[0].kind, 'file')
  assert.equal(q[0].path, workDir)
})

// ── off / disabled gates ──

await check('nothing is sent when the channel switch is off', async () => {
  reset()
  writeChannelConfig({ enabled: false })
  const hooks = hooksFor(sidA)
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  await hooks.get('message_end')(assistantText('应该被吞掉'))
  await hooks.get('agent_settled')({})
  assert.equal(sent.text.length, 0)
  assert.equal(outbox().length, 0)
})

await check('nothing is sent when this bot is disabled', async () => {
  reset()
  setBotEnabled(channelDir, 'b1', false)
  try {
    const hooks = hooksFor(sidA)
    await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
    await hooks.get('message_end')(assistantText('停用的机器人'))
    await hooks.get('agent_settled')({})
    assert.equal(sent.text.length, 0)
  } finally {
    setBotEnabled(channelDir, 'b1', true)
  }
})

// ── progress / denial / todo ──

await check('progress mode "chat" sends one coalesced line per long tool', async () => {
  reset()
  setProgress(agentA.id, 'chat')
  try {
    const hooks = hooksFor(sidA)
    await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
    await hooks.get('tool_execution_start')({ toolName: 'bash' })
    await sleep(30)
    await hooks.get('tool_execution_start')({ toolName: 'web.search' })
    assert.equal(sent.text.length, 1, 'the second line is coalesced within 3s')
    assert.equal(sent.text[0].text, '▸ bash …')
  } finally {
    setProgress(agentA.id, 'off')
  }
})

await check('progress mode "off" stays silent', async () => {
  reset()
  const hooks = hooksFor(sidA)
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  await hooks.get('tool_execution_start')({ toolName: 'bash' })
  await hooks.get('tool_execution_end')({ toolName: 'bash', isError: true, result: 'boom' })
  assert.equal(sent.text.length, 0)
})

await check('a denied tool reports one plain-text line, prefix not doubled', async () => {
  reset()
  setProgress(agentA.id, 'verbose')
  try {
    const hooks = hooksFor(sidA)
    await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
    await hooks.get('tool_result')({ toolName: 'bash', isError: true, content: '已被阻止：不在允许范围' })
    assert.equal(sent.text.length, 1)
    assert.equal(sent.text[0].text, '已阻止 bash：不在允许范围', 'the host prefix is stripped, not repeated')
  } finally {
    setProgress(agentA.id, 'off')
  }
})

await check('verbose mode mirrors narration and tool results', async () => {
  reset()
  setProgress(agentA.id, 'verbose')
  try {
    const hooks = hooksFor(sidA)
    await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
    await hooks.get('message_end')(assistantWithTool('我先读文件'))
    assert.equal(sent.text.length, 1)
    assert.equal(sent.text[0].text, '我先读文件')
    await hooks.get('tool_execution_start')({ toolName: 'bash' })
    await hooks.get('tool_execution_end')({ toolName: 'bash', isError: false, result: 'ok' })
    assert.deepEqual(sent.text.map((s) => s.text), ['我先读文件', '▸ bash …', '✓ bash'])
  } finally {
    setProgress(agentA.id, 'off')
  }
})

await check('the todo list line is sent once per run', async () => {
  reset()
  setProgress(agentA.id, 'chat')
  try {
    const hooks = hooksFor(sidA)
    await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
    const result = { toolName: 'plugin_todo_todo', isError: false, details: { tasks: [{ id: 1, status: 'in_progress', subject: '写报告' }] } }
    await hooks.get('tool_result')(result)
    await hooks.get('tool_result')(result)
    assert.equal(sent.text.length, 1)
    assert.equal(sent.text[0].text, '☐ 1/1 写报告')
  } finally {
    setProgress(agentA.id, 'off')
  }
})

// ── bots store sanity (the records the hooks read) ──

await check('bot records carry no persona (it lives on the agent)', () => {
  const bots = readBots(channelDir).bots
  assert.equal(bots.length, 2)
  for (const b of bots) assert.equal('persona' in b, false)
  assert.equal(getBot(channelDir, 'b1').secret.token, TOKEN_A)
})

setTransportForTest(null)
rmSync(root, { recursive: true, force: true })
rmSync(workDir, { recursive: true, force: true })

console.log(`\nhooks.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
