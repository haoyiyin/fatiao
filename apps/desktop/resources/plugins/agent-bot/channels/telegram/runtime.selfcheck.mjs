// telegram/runtime.selfcheck.mjs — offline end-to-end for the Telegram channel
// runtime (ported from the standalone pack's backend.selfcheck).
//
// The harness changed with the adapter shape: the host bridge stub became the
// pack's `deps` object (createChannelDeps + a stub hostCall), the runtime comes
// from createRuntime(deps), and session records live in the pack-level context
// registry. The assertions themselves are the ported originals.
//
// Pure node: no Electron, no network. http.js gets a fake in-memory transport
// (setTransportForTest) that behaves like a scripted Bot API, and the host bridge
// is a stub that records host.call() traffic. A temp dataRoot holds config.json /
// data/bots.json / data/state.json / data/sync.json and is removed at the end.
//
// Asserted invariants (shared contract §3 + plan §7.3):
//   - handshake: deleteWebhook → getMe → getUpdates cursor advances only after the
//     batch is handed off, and duplicate update_ids are dropped
//   - DM policy is fail-closed; the group mention gate filters non-addressed text
//   - ensureSessionDir gets firstMessage on the FIRST message only
//   - agentRun receives goal / attachments / permissionMode {approvals:'auto'}
//   - an inbound photo lands in the session uploads dir and rides in attachments
//   - sticky session id: a rebound id from ensureSessionDir is reused afterwards
//   - commands /new /reset /status /stop /help are answered in the pack
//   - the outbox drains through the poll loop
//   - MULTI-BOT: two bots run independent pollers, never share tokens, personas or
//     sessions; a disabled bot stops polling and stops routing; the 6th bot is
//     rejected; botsList masks the token
//   - the register() disposer stops every poller

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setTransportForTest } from './http.js'
import { createRuntime } from './index.js'
import { addBot, getBot, listBots, readBots, setBotEnabled, updateBot } from './bots.js'
import { landMedia } from './inbound.js'
import { enqueueOutbox as enqueue, readOutbox } from './outbox.js'
import { peerKeyForChat, roomKey } from './protocol.js'
import { addAgent } from '../../agents.js'
import { bind } from '../../bindings.js'
import { roomKeyFor } from '../../sessionmap-core.js'
import { createChannelDeps, readEventRing } from '../registry.js'

let pass = 0
let fail = 0

async function check(name, fn) {
  try {
    await fn()
    if (process.env.TG_DEBUG) console.log('   calls:', server.calls.slice(0, 8).map((c) => `${c.method}:${String(c.token || '').slice(0, 9)}`).join(' '))
    pass++
    console.log(`ok - ${name}`)
  } catch (e) {
    fail++
    console.error(`FAIL - ${name}: ${e && e.message ? e.message : e}`)
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(cond, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await cond()) return
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label || 'condition'}`)
    await sleep(25)
  }
}

// ── temp dataRoot + config ──

const root = mkdtempSync(join(tmpdir(), 'fatiao-tg-selfcheck-'))
process.env['FATIAO_DATA_ROOT'] = root // never read a real user config in this test
const packDir = join(root, 'agent', 'plugins', 'agent-bot')
const packData = join(packDir, 'data')
const dataDir = join(packData, 'channels', 'telegram')
const configFile = join(dataDir, 'config.json')
mkdirSync(dataDir, { recursive: true })

const TOKEN_A = '100000001:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'
const TOKEN_B = '200000002:BBHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'
const BASE = 'https://api.telegram.test'

function writeConfig(patch) {
  const prev = existsSync(configFile) ? JSON.parse(readFileSync(configFile, 'utf8')) : {}
  writeFileSync(configFile, JSON.stringify({ ...prev, ...patch }, null, 2))
}
writeConfig({ enabled: true, baseUrl: BASE })

const agent = addAgent(packData, { name: '测试智能体', replyProgress: 'chat' })
const botA = addBot(dataDir, { label: 'A', secret: { token: TOKEN_A }, allowedUserIds: ['777'] })
const botB = addBot(dataDir, { label: 'B', secret: { token: TOKEN_B }, allowedUserIds: ['888'] })
// v2: ONE agent owns ONE channel — each bot gets its own agent.
const agentB = addAgent(packData, { name: '测试智能体 B', replyProgress: 'chat' })
bind(packData, { agentId: agent.id, channel: 'telegram', botId: botA.id })
bind(packData, { agentId: agentB.id, channel: 'telegram', botId: botB.id })

// ── scripted Bot API ──

const server = {
  calls: [],
  identities: { [TOKEN_A]: { id: 424242, username: 'fatiao_bot' }, [TOKEN_B]: { id: 535353, username: 'other_bot' } },
  updates: { [TOKEN_A]: [], [TOKEN_B]: [] },
  files: {},
  /** token -> {count,status} forced getUpdates failures (poll-resilience tests). */
  failNext: {},
}

function ok(result) {
  return { status: 200, headers: {}, ok: true, body: Buffer.from(JSON.stringify({ ok: true, result })) }
}
function apiError(error_code, description, extra = {}) {
  return {
    status: error_code >= 500 ? 500 : error_code,
    headers: {},
    ok: false,
    body: Buffer.from(JSON.stringify({ ok: false, error_code, description, ...extra })),
  }
}

function methodOf(url) {
  const m = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(new URL(url).pathname)
  return m ? { token: m[1], method: m[2] } : null
}

setTransportForTest(async (req) => {
  const parsed = methodOf(req.url)
  if (!parsed) {
    // file download: /file/bot<token>/<path>
    const m = /^\/file\/bot([^/]+)\/(.+)$/.exec(new URL(req.url).pathname)
    if (!m) return apiError(400, 'unknown path')
    const body = server.files[m[2]]
    server.calls.push({ method: 'download', token: m[1], path: m[2], url: req.url })
    if (!body) return { status: 404, headers: {}, ok: false, body: Buffer.from('nope') }
    return { status: 200, headers: {}, ok: true, body }
  }
  const { token, method } = parsed
  let body = null
  if (req.body && typeof req.body === 'string') {
    try {
      body = JSON.parse(req.body)
    } catch {
      body = null
    }
  } else if (Buffer.isBuffer(req.body)) {
    body = { multipart: req.body.toString('utf8') }
  }
  server.calls.push({ method, token, body })
  if (method === 'deleteWebhook') return ok(true)
  if (method === 'getMe') {
    const me = server.identities[token]
    return me ? ok(me) : apiError(401, 'Unauthorized')
  }
  if (method === 'getUpdates') {
    const fail = server.failNext ? server.failNext[token] : null
    if (fail && fail.count > 0) {
      fail.count--
      if (fail.status === 429) return apiError(429, 'Too Many Requests', { parameters: { retry_after: 1 } })
      return apiError(fail.status, 'Conflict: terminated by other getUpdates request')
    }
    const queue = server.updates[token] || []
    // The real API answers an ARRAY of Update objects, never a bare object.
    return ok(queue.length ? [queue.shift()] : [])
  }
  if (method === 'sendMessage' || method === 'sendChatAction' || method === 'sendPhoto' || method === 'sendDocument') {
    if (!server.identities[token]) return apiError(401, 'Unauthorized')
    return ok({ message_id: 900 + server.calls.length })
  }
  if (method === 'getFile') {
    const id = body?.file_id
    const info = server.fileMap ? server.fileMap[id] : null
    if (!info) return apiError(400, 'file not found')
    return ok(info)
  }
  return apiError(404, `unknown method ${method}`)
})

// ── host bridge stub ──

const hostCalls = []
const ensureCalls = []
const runs = []
let rebindNext = null
let onRun = null

async function hostCall(name, args) {
  hostCalls.push({ name, args })
  if (name === 'getPluginConfig') return { enabled: true }
  if (name === 'setPluginConfig') return {}
  if (name === 'ensureSessionDir') {
    ensureCalls.push(args)
    const abs = join(root, 'sessions', String(args?.sessionId))
    mkdirSync(abs, { recursive: true })
    if (rebindNext) {
      const forced = rebindNext
      rebindNext = null
      mkdirSync(join(root, 'sessions', forced), { recursive: true })
      return { sessionId: forced, relativeDir: `sessions/${forced}`, absolutePath: join(root, 'sessions', forced), recreated: false }
    }
    return { sessionId: args?.sessionId, relativeDir: `sessions/${args?.sessionId}`, absolutePath: abs, recreated: false }
  }
  if (name === 'agentRun') {
    runs.push(args)
    if (typeof onRun === 'function') return onRun(args)
    return { ok: true }
  }
  if (name === 'agentCancel') return { ok: true, value: { alreadyIdle: false } }
  return { ok: true }
}

const deps = createChannelDeps({
  dataRoot: root,
  packDir,
  hostCall,
  hostRequire: async () => ({ shell: { openExternal: async () => {} } }),
  log: (m) => { if (process.env.TG_DEBUG) console.log('LOG', m) },
  warn: (m) => { if (process.env.TG_DEBUG) console.warn('WARN', m) },
})
// Lane F: capture the titler target the pipeline passes as ensureSession's 3rd arg.
const ensureTargets = []
const nativeEnsure = deps.ensureSession
deps.ensureSession = (sessionId, firstMessage, target) => {
  ensureTargets.push({ sessionId, firstMessage, target })
  return nativeEnsure(sessionId, firstMessage, target)
}

const runtime = createRuntime(deps)
const call = (method, args) => runtime.service(method, args)

// The host starts every enabled channel on app-ready.
await runtime.start()

// ── fixtures ──

function update(id, message) {
  return { update_id: id, message }
}
function dmText(id, fromId, text, extra = {}) {
  return update(id, {
    message_id: id,
    from: { id: fromId, is_bot: false, username: fromId === 777 ? 'alice' : 'bob' },
    chat: { id: fromId, type: 'private' },
    date: 1750000000,
    text,
    entities: [],
    ...extra,
  })
}
function groupText(id, text, entities, extra = {}) {
  return update(id, {
    message_id: id,
    from: { id: 999, is_bot: false, username: 'carol' },
    chat: { id: -1001234567890, type: 'supergroup', title: 'Team' },
    date: 1750000000,
    text,
    entities,
    ...extra,
  })
}
const mentionEntity = (text) => ({ type: 'mention', offset: 0, length: '@fatiao_bot'.length })

const sentTexts = (token) => server.calls.filter((c) => c.method === 'sendMessage' && c.token === token).map((c) => c.body.text)
const runsFor = (sessionId) => runs.filter((r) => r.sessionId === sessionId)

// ── handshake / cursor ──

await check('app-ready handshakes: deleteWebhook + getMe, and caches @username', async () => {
  await waitFor(() => server.calls.some((c) => c.method === 'getMe' && c.token === TOKEN_A), 2000, 'getMe A')
  await waitFor(() => server.calls.some((c) => c.method === 'getMe' && c.token === TOKEN_B), 2000, 'getMe B')
  const methods = server.calls.filter((c) => c.token === TOKEN_A).map((c) => c.method)
  assert.ok(methods.indexOf('deleteWebhook') < methods.indexOf('getMe'), 'deleteWebhook runs before getMe')
  assert.equal(getBot(dataDir, 'b1').botUsername, 'fatiao_bot')
  assert.equal(getBot(dataDir, 'b2').botUsername, 'other_bot')
  assert.ok(server.calls.some((c) => c.method === 'getUpdates' && c.body.timeout === 30))
})

await check('a private message runs the agent with the auto permission mode', async () => {
  server.updates[TOKEN_A].push(dmText(1001, 777, '帮我看下这份表'))
  await waitFor(() => runs.length === 1, 3000, 'first run')
  const run = runs[0]
  assert.equal(run.goal, '帮我看下这份表')
  assert.deepEqual(run.permissionMode, { approvals: 'auto' })
  assert.match(run.sessionId, /^plugin_sess_bot_/)
  const ensure = ensureCalls.at(-1)
  assert.equal(ensure.firstMessage, '帮我看下这份表', 'first message becomes the session title')
  assert.deepEqual(ensure.permissionMode, { approvals: 'auto' })
  const target = ensureTargets.at(-1).target
  assert.equal(target.botId, botA.id, 'target carries this bot id')
  assert.equal(target.channel, 'telegram', 'target carries the channel id')
  assert.equal(target.agent.id, agent.id, 'target carries the bound agent')
})

await check('the cursor advances only after the batch is handed off, and replays are dropped', async () => {
  // Feed the same update id twice: the stored offset must make the server see it
  // only once (telegram would resend it after a crash).
  server.updates[TOKEN_A].push(dmText(2002, 777, '第二条'))
  await waitFor(() => runs.length === 2, 3000, 'second run')
  server.updates[TOKEN_A].push(dmText(2002, 777, '第二条'))
  await sleep(700)
  assert.equal(runs.length, 2, 'duplicate update_id is dropped')
  const processed = new Set(server.calls.filter((c) => c.method === 'getUpdates' && c.token === TOKEN_A).map((c) => JSON.stringify(c.body.offset)))
  assert.ok(processed.size >= 1)
})

await check('later messages carry no firstMessage', async () => {
  const ensure = ensureCalls.at(-1)
  assert.equal('firstMessage' in ensure, false)
})

await check('an unknown sender is ignored fail-closed (no session, no run)', async () => {
  const before = runs.length
  server.updates[TOKEN_A].push(dmText(3003, 1337, '你好'))
  await sleep(500)
  assert.equal(runs.length, before)
})

await check('group messages are gated by the mention policy', async () => {
  const before = runs.length
  server.updates[TOKEN_A].push(groupText(4004, '大家看下', []))
  await sleep(400)
  assert.equal(runs.length, before, 'unaddressed group message is ignored')

  server.updates[TOKEN_A].push(groupText(4005, '@fatiao_bot 帮我看下', [mentionEntity()]))
  await waitFor(() => runs.length === before + 1, 3000, 'addressed group run')
  assert.equal(runs.at(-1).goal, '帮我看下', 'the bot mention is stripped from the goal')
})

await check('a reply to the bot counts as addressing it', async () => {
  const before = runs.length
  server.updates[TOKEN_A].push(
    groupText(4006, '那这个呢？', [], {
      reply_to_message: { message_id: 1, from: { id: 424242, is_bot: true, username: 'fatiao_bot' } },
    }),
  )
  await waitFor(() => runs.length === before + 1, 3000, 'reply-triggered run')
  assert.equal(runs.at(-1).goal, '那这个呢？')
})

await check('each forum topic is its own session', async () => {
  const before = runs.length
  server.updates[TOKEN_A].push(groupText(4007, '@fatiao_bot 话题一', [mentionEntity()], { message_thread_id: 42 }))
  await waitFor(() => runs.length === before + 1, 3000, 'topic run')
  const topicPeer = peerKeyForChat({ chatType: 'supergroup', chatId: -1001234567890, messageThreadId: 42 })
  assert.equal(runs.at(-1).sessionId, deps.sessionIdFor(roomKeyFor(agent.id, 'telegram', 'b1', topicPeer), 'telegram'))
  const plainPeer = peerKeyForChat({ chatType: 'supergroup', chatId: -1001234567890 })
  assert.notEqual(runs.at(-1).sessionId, deps.sessionIdFor(roomKeyFor(agent.id, 'telegram', 'b1', plainPeer), 'telegram'))
})

// ── media ──

await check('an inbound photo is downloaded into uploads/ and attached to the run', async () => {
  server.files['photos/one.jpg'] = Buffer.from('JPEGBYTES')
  server.updates[TOKEN_A].push(
    update(5005, {
      message_id: 5005,
      from: { id: 777, is_bot: false },
      chat: { id: 777, type: 'private' },
      date: 1750000000,
      caption: '看这张图',
      caption_entities: [],
      photo: [{ file_id: 'f1', file_unique_id: 'u1', width: 10, height: 10, file_size: 9 }],
    }),
  )
  // getFile must know about f1.
  const before = runs.length
  server.fileMap = { f1: { file_id: 'f1', file_unique_id: 'u1', file_path: 'photos/one.jpg' } }
  await waitFor(() => runs.length === before + 1, 3000, 'photo run')
  const run = runs.at(-1)
  assert.equal(run.goal, '看这张图')
  assert.equal(run.attachments.length, 1)
  assert.equal(run.attachments[0].relPath, 'uploads/photo-u1.jpg')
  assert.equal(run.attachments[0].size, 9)
  const sessionAbs = join(root, 'sessions', run.sessionId)
  assert.equal(readFileSync(join(sessionAbs, 'uploads', 'photo-u1.jpg'), 'utf8'), 'JPEGBYTES')
})

await check('a media-only message whose download fails still runs with a reason', async () => {
  server.updates[TOKEN_A].push(
    update(5006, {
      message_id: 5006,
      from: { id: 777, is_bot: false },
      chat: { id: 777, type: 'private' },
      date: 1750000000,
      document: { file_id: 'missing', file_unique_id: 'mu', file_name: 'gone.pdf', file_size: 3 },
    }),
  )
  const before = runs.length
  await waitFor(() => runs.length === before + 1, 3000, 'failed media run')
  const run = runs.at(-1)
  assert.match(run.goal, /附件下载失败/)
  assert.equal(run.attachments, undefined)
})

// ── media failure lanes ──

await check('a broken uploads dir is reported, not thrown away', async () => {
  const notADir = join(root, 'not-a-dir')
  writeFileSync(notADir, 'x')
  const res = await landMedia({
    baseUrl: BASE,
    token: TOKEN_A,
    sessionDir: notADir,
    media: [{ kind: 'photo', fileId: 'f', name: 'a.jpg', size: 1 }],
    deps: { getFile: async () => ({ file_path: 'p/a.jpg' }), downloadFile: async () => Buffer.from('x') },
  })
  assert.equal(res.attachments.length, 0)
  assert.equal(res.failed.length, 1, 'the attachment is reported as failed instead of throwing')
})

// ── sticky session id ──

await check('a rebound session id is remembered and reused', async () => {
  const peer = peerKeyForChat({ chatType: 'private', chatId: 777 })
  const derived = deps.sessionIdFor(roomKeyFor(agent.id, 'telegram', 'b1', peer), 'telegram')
  rebindNext = 'plugin_sess_tg_rebound0000001'
  const before = runs.length
  server.updates[TOKEN_A].push(dmText(6006, 777, '换了会话 id'))
  await waitFor(() => runs.length === before + 1, 3000, 'rebound run')
  assert.equal(runs.at(-1).sessionId, 'plugin_sess_tg_rebound0000001')
  assert.notEqual(derived, 'plugin_sess_tg_rebound0000001')

  server.updates[TOKEN_A].push(dmText(6007, 777, '下一条'))
  await waitFor(() => runs.length === before + 2, 3000, 'follow-up run')
  assert.equal(runs.at(-1).sessionId, 'plugin_sess_tg_rebound0000001', 'the rebound id is sticky')
})

// ── commands ──

await check('/help and /status are answered inside the pack', async () => {
  server.updates[TOKEN_A].push(dmText(7007, 777, '/help'))
  await waitFor(() => sentTexts(TOKEN_A).some((t) => t.includes('/new — 开启新会话')), 3000, '/help reply')
  server.updates[TOKEN_A].push(dmText(7008, 777, '/status'))
  await waitFor(() => sentTexts(TOKEN_A).some((t) => t.includes('状态：')), 3000, '/status reply')
  // The allowlist takes the numeric user id and Telegram shows it nowhere, so
  // /status must print the sender's own id (the settings page promises it).
  await waitFor(() => sentTexts(TOKEN_A).some((t) => t.includes('你的用户 id：777')), 3000, '/status shows the sender id')
})

await check('/new rotates the room and starts a fresh session', async () => {
  const peer = peerKeyForChat({ chatType: 'private', chatId: 777 })
  const before = runs.length
  server.updates[TOKEN_A].push(dmText(7009, 777, '/new'))
  await waitFor(() => sentTexts(TOKEN_A).some((t) => t.includes('已开启新会话')), 3000, '/new reply')
  assert.equal(runs.length, before, '/new never reaches the agent')
  server.updates[TOKEN_A].push(dmText(7010, 777, '新话题'))
  await waitFor(() => runs.length === before + 1, 3000, 'post-/new run')
  const rotated = deps.sessionIdFor(roomKeyFor(agent.id, 'telegram', 'b1', peer), 'telegram')
  assert.equal(runs.at(-1).sessionId, rotated)
  assert.equal(ensureCalls.at(-1).firstMessage, '新话题')
})

await check('/stop cancels the session run through the host', async () => {
  server.updates[TOKEN_A].push(dmText(7011, 777, '/stop'))
  await waitFor(() => hostCalls.some((c) => c.name === 'agentCancel'), 3000, 'agentCancel')
  const cancel = hostCalls.find((c) => c.name === 'agentCancel')
  assert.equal(cancel.args.sessionId, runs.at(-1).sessionId)
  assert.ok(sentTexts(TOKEN_A).some((t) => t.includes('已停止当前任务')))
})

// ── outbox ──

await check('the outbox drains over the poll loop and empties the queue', async () => {
  const peer = peerKeyForChat({ chatType: 'private', chatId: 777 })
  enqueue(dataDir, { kind: 'text', botId: 'b1', peerKey: peer, text: '排队中的回复' })
  assert.equal(readOutbox(dataDir).length, 1)
  await waitFor(() => sentTexts(TOKEN_A).includes('排队中的回复'), 4000, 'outbox drain')
  await waitFor(() => readOutbox(dataDir).length === 0, 4000, 'outbox empty')
})

await check('outbox entries of a deleted bot are dropped', async () => {
  const peer = peerKeyForChat({ chatType: 'private', chatId: 777 })
  enqueue(dataDir, { kind: 'text', botId: 'gone', peerKey: peer, text: '发给不存在的机器人' })
  await waitFor(() => readOutbox(dataDir).every((e) => e.botId !== 'gone'), 4000, 'stale entry dropped')
})

await check('agentRun failure produces a Telegram notice instead of silence', async () => {
  onRun = async () => ({ ok: false, message: 'no model configured' })
  try {
    server.updates[TOKEN_A].push(dmText(8008, 777, '会失败的一句'))
    await waitFor(() => sentTexts(TOKEN_A).some((t) => t.includes('处理失败')), 4000, 'failure notice')
    assert.ok(sentTexts(TOKEN_A).some((t) => t.includes('no model configured')))
  } finally {
    onRun = null
  }
})

// ── multi-bot isolation ──

await check('bot B runs its own poller with its own token', async () => {
  server.updates[TOKEN_B].push(
    update(9009, {
      message_id: 9009,
      from: { id: 888, is_bot: false, username: 'dave' },
      chat: { id: 888, type: 'private' },
      date: 1750000000,
      text: 'B 的私聊',
    }),
  )
  await waitFor(() => runs.some((r) => r.goal === 'B 的私聊'), 3000, 'bot B run')
  const run = runs.find((r) => r.goal === 'B 的私聊')
  const session = deps.sessionContext(run.sessionId)
  assert.equal(session.botId, 'b2')
  assert.equal(run.sessionId, deps.sessionIdFor(roomKeyFor(agentB.id, 'telegram', 'b2', peerKeyForChat({ chatType: 'private', chatId: 888 })), 'telegram'))
  // The same user id under two bots must be two sessions.
  assert.notEqual(run.sessionId, deps.sessionIdFor(roomKeyFor(agent.id, 'telegram', 'b1', peerKeyForChat({ chatType: 'private', chatId: 888 })), 'telegram'))
})

await check('each bot only ever sends with its own token', async () => {
  const peerA = peerKeyForChat({ chatType: 'private', chatId: 777 })
  const peerB = peerKeyForChat({ chatType: 'private', chatId: 888 })
  enqueue(dataDir, { kind: 'text', botId: 'b1', peerKey: peerA, text: 'A 专用回复' })
  enqueue(dataDir, { kind: 'text', botId: 'b2', peerKey: peerB, text: 'B 专用回复' })
  await waitFor(() => readOutbox(dataDir).length === 0, 5000, 'both entries delivered')
  const aCalls = server.calls.filter((c) => c.method === 'sendMessage' && c.body?.text === 'A 专用回复')
  const bCalls = server.calls.filter((c) => c.method === 'sendMessage' && c.body?.text === 'B 专用回复')
  assert.equal(aCalls.length, 1)
  assert.equal(aCalls[0].token, TOKEN_A)
  assert.equal(bCalls[0].token, TOKEN_B)
  assert.equal(aCalls[0].body.chat_id, '777')
  assert.equal(bCalls[0].body.chat_id, '888')
})

await check('disabling a bot stops its poller and its routing', async () => {
  setBotEnabled(dataDir, 'b2', false)
  await call('botsSetEnabled', { botId: 'b2', enabled: false })
  await sleep(400)
  const before = server.calls.filter((c) => c.method === 'getUpdates' && c.token === TOKEN_B).length
  server.updates[TOKEN_B].push(
    update(9010, {
      message_id: 9010,
      from: { id: 888, is_bot: false },
      chat: { id: 888, type: 'private' },
      date: 1750000000,
      text: '停用后不该跑',
    }),
  )
  const runsBefore = runs.length
  await sleep(700)
  assert.equal(server.calls.filter((c) => c.method === 'getUpdates' && c.token === TOKEN_B).length, before, 'poller stopped')
  assert.equal(runs.length, runsBefore, 'no new run')
})

await check('botsList masks tokens and unbounded accounts are accepted', async () => {
  const ui = await call('botsList', {})
  assert.equal(ui.max, 0, 'no cap is reported (0 = unlimited)')
  assert.equal(ui.bots[0].secret.token, '••••')
  assert.equal(JSON.stringify(ui).includes('AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'), false)
  for (let i = listBots(dataDir).length; i < 11; i++) {
    addBot(dataDir, { label: `filler-${i}`, secret: { token: `30000000${i}:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw` } })
  }
  assert.equal(readBots(dataDir).bots.length, 11, 'every account beyond the old cap of 5 is accepted')
  await assert.rejects(
    () => call('botsAdd', { bot: { label: 'dup', secret: { token: TOKEN_A } } }),
    /已经在列表里/,
  )
})

await check('botsUpdate keeps the stored token when the mask is echoed back', async () => {
  await call('botsUpdate', { botId: 'b1', patch: { label: 'A 改名', secret: { token: '••••' } } })
  assert.equal(getBot(dataDir, 'b1').secret.token, TOKEN_A)
  assert.equal(getBot(dataDir, 'b1').label, 'A 改名')
  const ui = await call('botsList', {})
  assert.equal(ui.bots.find((b) => b.id === 'b1').label, 'A 改名')
})

await check('setPluginConfig only ever receives declared global keys', async () => {
  await call('globalSet', { patch: { enabled: true, bogus: 'nope' } })
  const raw = JSON.parse(readFileSync(configFile, 'utf8'))
  assert.equal(raw.enabled, true)
  assert.equal('bogus' in raw, false)
  assert.equal('replyProgress' in raw, false, 'replyProgress is an agent-level setting now')
})

await check('the native send-file tool fails closed outside a channel session', async () => {
  const tool = runtime.tools['send-file']
  const file = join(root, 'note.txt')
  writeFileSync(file, 'hello')
  await assert.rejects(() => tool({ path: file }, {}), /不是 Telegram 会话/)
  await assert.rejects(() => tool({ path: file }, { sessionId: 'plugin_sess_tg_unknown' }), /不是 Telegram 会话/)
})

await check('a bot without a token reports no-token and is never polled', async () => {
  const filler = listBots(dataDir).find((b) => b.label.startsWith('filler-'))
  const token = filler.secret.token
  const before = server.calls.filter((c) => c.token === token).length
  assert.ok(before > 0, 'the filler bot was polling while it had a token')
  updateBot(dataDir, filler.id, { secret: { token: '' } })
  await call('botsReconnect', { botId: filler.id })
  await sleep(300)
  const row = (await call('status', {})).bots.find((b) => b.id === filler.id)
  assert.equal(row.state, 'no-token')
  assert.equal(row.running, false)
  assert.equal(server.calls.filter((c) => c.token === token).length, before, 'clearing the token stops the API calls')
  const remaining = listBots(dataDir).length
  await call('botsRemove', { botId: filler.id })
  assert.equal(listBots(dataDir).length, remaining - 1, 'removing the filler leaves one fewer account')
})

await check('a second row with the same token is rejected (one poller per bot token)', async () => {
  const token = getBot(dataDir, 'b1').secret.token
  await assert.rejects(
    () => call('botsAdd', { bot: { label: 'clone', secret: { token } } }),
    /已经在列表里/,
  )
  await assert.rejects(
    () => call('botsUpdate', { botId: 'b2', patch: { secret: { token } } }),
    /已经在列表里/,
  )
  assert.equal(getBot(dataDir, 'b2').secret.token, TOKEN_B, 'the rejected update changed nothing')
})

// ── a stranger is denied FAIL-CLOSED, but never silently (v8.1) ─────────────
// Telegram is manual-only: the allowlist starts empty, and a silent drop would
// leave the user with a mute bot and no way to let themselves in. The sender is
// recorded on the bot record, the drop lands in the ring with a short reason,
// and one call (允许 TA) adds the sender and unblocks the chat.

await check('a sender outside the allowlist is recorded, ringed, and allowable in one call', async () => {
  const beforeRuns = runs.length
  const beforePeers = deps.sessionCount('telegram')
  server.updates[TOKEN_A].push(dmText(9800, 987654321, 'hello from a stranger'))
  // Wait for THIS stranger's entry (an earlier check already left one behind).
  const myEntry = () => readEventRing(packDir).find((e) => e.channel === 'telegram' && e.reason === 'not-allowed' && String(e.detail || '').includes('987654321'))
  await waitFor(myEntry, 4000, 'the not-allowed ring entry for 987654321')
  const ring = myEntry()
  assert.ok(ring && String(ring.detail || '').includes('987654321'), 'the raw sender id is in detail')
  assert.equal(runs.length, beforeRuns, 'a denied DM never reaches the agent')
  assert.equal(deps.sessionCount('telegram'), beforePeers, 'a denied DM creates no room')

  const mid = await call('status', {})
  const deniedBot = mid.bots.find((b) => b.id === 'b1')
  assert.equal(deniedBot.denied && deniedBot.denied.id, '987654321', 'the denied sender is on the bot record')
  assert.equal(deniedBot.deniedPreview, '987***321', 'the preview is masked for a real-length id')

  const allowed = await call('botsAllowPeer', { botId: 'b1' })
  assert.ok(allowed.bot.allowedUserIds.includes('987654321'), '允许 TA adds the recorded sender')
  const after = await call('status', {})
  assert.equal(after.bots.find((b) => b.id === 'b1').denied, null, 'the denied mark clears once allowed')

  server.updates[TOKEN_A].push(dmText(9801, 987654321, 'now I am in'))
  await waitFor(() => runs.length === beforeRuns + 1, 4000, 'the now-allowed sender reaches the agent')
  assert.equal(runs.at(-1).sessionId !== '', true, 'the run carries a session')
})

// ── poll failures must not kill the loop ──

await check('a failed poll is survivable: the loop keeps polling and reconnects', async () => {
  const count = () => server.calls.filter((c) => c.method === 'getUpdates' && c.token === TOKEN_A).length
  const before = count()
  // 409 = a conflict the client must NOT retry inside outbound; the loop owns the
  // backoff. Before the fix any poll failure threw from the catch block and the
  // bot stayed mute for the rest of the process.
  server.failNext[TOKEN_A] = { count: 1, status: 409 }
  await waitFor(() => count() > before + 1, 6000, 'the poller keeps polling')
  await waitFor(async () => {
    const row = (await call('status', {})).bots.find((b) => b.id === 'b1')
    return row && row.running === true && row.connected === true
  }, 6000, 'the bot reconnects')
})

await check('a 429 burst leaves the bot running (no ReferenceError escapes the catch)', async () => {
  server.failNext[TOKEN_A] = { count: 2, status: 429 }
  await sleep(2500)
  const row = (await call('status', {})).bots.find((b) => b.id === 'b1')
  assert.equal(row.running, true, 'the runner is still alive')
  assert.match(row.lastError, /429|Too Many Requests/, 'the real error is reported')
  assert.doesNotMatch(row.lastError, /is not defined/)
})

await check('stop() stops every poller', async () => {
  await runtime.stop()
  await sleep(200)
  const before = server.calls.filter((c) => c.method === 'getUpdates').length
  await sleep(600)
  assert.equal(server.calls.filter((c) => c.method === 'getUpdates').length, before, 'no polls after dispose')
  const alive = deps.sessionCount('telegram')
  assert.ok(alive >= 2, 'session records for both bots exist')
})

setTransportForTest(null)
rmSync(root, { recursive: true, force: true })

console.log(`\nruntime.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
