// feishu/backend.selfcheck.mjs — end-to-end offline harness for the channel
// backend: real backend.js + inbound.js + lark.js + outbound.js/bots.js against a
// fake platform. One pack, two brands: every bot's hosts come from its brand.
//
// Two seams only: http.js's transport (REST) and lark.js's WebSocket factory +
// sleep. Nothing touches the network, no credentials are real.
//
// Asserted invariants (channel contract §3 / §3.5):
//   - one long connection per ENABLED bot, handshake carries that bot's appId
//   - a brand=lark bot dials the Lark hosts for token, WS endpoint and send
//   - event → ACK echoes the message id with {"code":200} BEFORE the run
//   - dedupe by event_id and by message_id, persisted across a reload
//   - allowlist is fail-closed (open policy allows); self messages ignored
//   - group policy: mention required by default, @-mention stripped from the goal
//   - ensureSessionDir gets firstMessage only on the first message
//   - a rebound (tombstoned) session id is remembered and reused afterwards
//   - slash commands answer in the pack (and /new rotates the session)
//   - media lands in <session>/uploads and rides agentRun as an attachment
//   - the same chat under two bots is two sessions, with per-bot credentials
//   - outbox drains; rate limits do not count as attempts
//   - disable/remove stops just that bot; the 6th bot is refused
//   - lifecycle before-quit and the register() disposer stop every connection
//   - send-file resolves the bot/chat from the session and refuses agent paths

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { setTransportForTest } from './http.js'
import { setSleepForTest, setWsFactoryForTest } from './lark.js'
import { register } from './backend.js'
import { encodeFrame, decodeFrame, headerValue, HEADER_MESSAGE_ID, HEADER_TYPE } from './proto.js'
import { enqueueOutbox, readOutbox, writeOutbox } from './outbox.js'
import { sessionIdForPeer, writeSession } from './sessionmap.js'
import { readStore } from './bots.js'
import { setPairSleepForTest } from './pair.js'
import { qrMatrixText } from './qr.js'

let pass = 0
let fail = 0

async function check(name, fn) {
  try {
    await fn()
    pass++
    console.log(`ok - ${name}`)
  } catch (e) {
    fail++
    console.error(`FAIL - ${name}: ${e && e.message ? e.message : e}`)
  }
}

function eq(actual, expected, label) {
  assert.deepEqual(actual, expected, `${label}: ${JSON.stringify(actual)} !== ${JSON.stringify(expected)}`)
}

const tick = () => new Promise((resolve) => setImmediate(resolve))
async function settle(times = 8) {
  for (let i = 0; i < times; i++) await tick()
}

async function waitFor(cond, label, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (cond()) return
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

// ── temp dataRoot ──

const root = mkdtempSync(join(tmpdir(), 'fatiao-feishu-backend-'))
process.env['FATIAO_DATA_ROOT'] = root
const packDir = join(root, 'agent', 'plugins', 'feishu-channel')
const dataDir = join(packDir, 'data')
const configFile = join(packDir, 'config.json')
mkdirSync(dataDir, { recursive: true })

const readConfigFile = () => (existsSync(configFile) ? JSON.parse(readFileSync(configFile, 'utf8')) : {})
const writeBots = (bots) =>
  writeFileSync(join(dataDir, 'bots.json'), JSON.stringify({ version: 1, bots }, null, 2), 'utf8')
const readBotsFile = () => readStore(dataDir).bots

const BOT_A = {
  id: 'bot-a',
  label: '机器人A',
  enabled: true,
  secret: { appId: 'cli_a', appSecret: 'secret-a' },
  persona: '你是A',
  dmPolicy: 'allowlist',
  allowedUserIds: ['ou_allowed'],
  groupPolicy: 'mention',
  chunkChars: 4000,
  chunkDelayMs: 1200,
  maxFileMB: 25,
  botAgent: '',
  createdAt: 1,
  lastError: '',
  lastErrorAt: 0,
  lastInboundAt: 0,
}
const BOT_B = {
  ...BOT_A,
  id: 'bot-b',
  label: '机器人B',
  secret: { appId: 'cli_b', appSecret: 'secret-b' },
  persona: '你是B',
  dmPolicy: 'open',
  allowedUserIds: [],
}

writeBots([BOT_A, BOT_B])
writeFileSync(
  configFile,
  JSON.stringify({ enabled: true, replyProgress: 'verbose' }, null, 2),
  'utf8',
)

// ── fake platform (REST) ──

const platform = {
  requests: [],
  sends: [],
  uploads: [],
  resources: [],
  rateLimitSends: 0,
  failSendOnce: false,
}

function json(obj, status = 200) {
  return { status, ok: status < 400, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(obj)) }
}

const appIdOf = (headers) => {
  const auth = String(headers?.Authorization || '')
  return auth.replace(/^Bearer\s+token-/, '')
}

setTransportForTest(fakePlatformFetch)

// ── fake WebSocket ──

const sockets = []

class FakeSocket {
  constructor(url) {
    this.url = url
    this.sent = []
    this.listeners = new Map()
    this.closed = false
    sockets.push(this)
  }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) || []
    list.push(fn)
    this.listeners.set(type, list)
  }
  emit(type, event) {
    for (const fn of [...(this.listeners.get(type) || [])]) fn(event)
  }
  send(bytes) {
    if (this.closed) throw new Error('send on a closed socket')
    this.sent.push(Buffer.from(bytes))
  }
  close() {
    if (this.closed) return
    this.closed = true
    this.emit('close', {})
  }
  open() {
    this.emit('open', {})
  }
  message(bytes) {
    this.emit('message', { data: Uint8Array.from(bytes) })
  }
  acks() {
    return this.sent.map((b) => decodeFrame(b)).filter((f) => headerValue(f, HEADER_TYPE) === 'event')
  }
}

setWsFactoryForTest((url) => new FakeSocket(url))
setSleepForTest(async () => {}) // reconnect backoff must not slow the test

const socketFor = (appId) => sockets.findLast((s) => s.url.includes(`device_id=${appId}`) && !s.closed)
const openSockets = () => sockets.filter((s) => !s.closed)

async function openAll() {
  for (const sock of sockets.filter((s) => !s.closed && !s.opened)) {
    sock.opened = true
    sock.open()
  }
  await settle(4)
}

// ── bridge stub (host ports) ──

const host = {
  calls: [],
  ensured: [],
  runs: [],
  cancels: [],
  reboundOnce: new Set(),
  ensureDirOverride: null,
}
const services = new Map()
const tools = new Map()
const lifecycleHandlers = []
let settledHandler = null

const bridge = {
  dataRoot: root,
  host: {
    call: async (name, args) => {
      host.calls.push({ name, args })
      if (name === 'setPluginConfig') {
        const patch = args?.patch || {}
        writeFileSync(configFile, JSON.stringify({ ...readConfigFile(), ...patch }, null, 2), 'utf8')
        return { ok: true }
      }
      if (name === 'ensureSessionDir') {
        const requested = String(args?.sessionId || '')
        host.ensured.push(args)
        // One rebound id per test (tombstoned ids come back renamed).
        const rebind = host.ensureDirOverride
        if (rebind && rebind.requested === requested && !host.reboundOnce.has(requested)) {
          host.reboundOnce.add(requested)
          return { sessionId: rebind.granted, absolutePath: join(root, 'sessions', rebind.granted), relativeDir: join('sessions', rebind.granted) }
        }
        return { sessionId: requested, absolutePath: join(root, 'sessions', requested), relativeDir: join('sessions', requested) }
      }
      if (name === 'agentRun') {
        host.runs.push(args)
        return { ok: true, value: {} }
      }
      if (name === 'agentCancel') {
        host.cancels.push(args)
        return { ok: true, value: { alreadyIdle: false } }
      }
      throw new Error(`unexpected host call: ${name}`)
    },
  },
  registerService: (name, fn) => services.set(name, fn),
  registerTool: (name, fn) => tools.set(name, fn),
  onLifecycle: (fn) => lifecycleHandlers.push(fn),
  onAgentSettled: (fn) => {
    settledHandler = fn
  },
}

const callService = (name, args) => {
  const fn = services.get(name)
  assert.ok(fn, `service ${name} is registered`)
  return fn(args)
}

// ── event builders ──

let eventSeq = 0
function eventBody({ eventId, messageId, openId = 'ou_allowed', chatId = 'oc_1', chatType = 'p2p', type = 'text', content = '{"text":"你好"}', mentions, senderType = 'user' }) {
  return {
    header: { event_id: eventId || `ev_${++eventSeq}`, event_type: 'im.message.receive_v1', create_time: String(Date.now()), tenant_key: 't1' },
    event: {
      sender: { sender_id: { open_id: openId, user_id: `u_${openId}`, union_id: `un_${openId}` }, sender_type: senderType, tenant_key: 't1' },
      message: {
        message_id: messageId,
        chat_id: chatId,
        chat_type: chatType,
        message_type: type,
        content,
        ...(mentions ? { mentions } : {}),
        create_time: String(Date.now()),
      },
    },
  }
}

function frameFor(body, { messageId = body.event.message.message_id, sum = 0, seq = 0 } = {}) {
  const headers = [
    { key: HEADER_TYPE, value: 'event' },
    { key: HEADER_MESSAGE_ID, value: messageId },
  ]
  if (sum > 0) headers.push({ key: 'sum', value: String(sum) }, { key: 'seq', value: String(seq) })
  return encodeFrame({ seqId: 1, logId: 2, service: 99, method: 1, headers, payload: Buffer.from(JSON.stringify(body), 'utf8') })
}

async function deliverTo(appId, body, opts) {
  const sock = socketFor(appId)
  assert.ok(sock, `live socket for ${appId}`)
  sock.message(frameFor(body, opts))
  await settle(10)
  return sock
}

// ── boot ──

const disposer = register(bridge)

await check('setDataRoot opens one long connection per enabled bot', async () => {
  await callService('setDataRoot', { root })
  await waitFor(() => sockets.length >= 2, 'two sockets')
  await openAll()
  const handshakes = platform.requests.filter((r) => r.path === '/callback/ws/endpoint')
  eq(handshakes.length, 2, 'two handshakes')
  eq(
    handshakes.map((r) => JSON.parse(r.body).AppID).sort(),
    ['cli_a', 'cli_b'],
    'each bot handshakes with its own appId',
  )
  eq(platform.requests.filter((r) => r.path === '/open-apis/bot/v3/info').length, 2, 'identities probed')
  const status = await callService('status')
  eq(status.bots.map((b) => b.state), ['online', 'online'], 'both online')
  eq(status.bots.map((b) => b.appName), ['app-cli_a', 'app-cli_b'], 'per-bot app name')
  eq(status.bots.map((b) => b.botOpenId), ['ou_bot_cli_a', 'ou_bot_cli_b'], 'per-bot open_id')
})

await check('inbound text → ACK first, then ensureSessionDir + agentRun', async () => {
  host.ensured.length = 0
  host.runs.length = 0
  const body = eventBody({ eventId: 'ev_text_1', messageId: 'om_1', content: '{"text":"你好 发条"}' })
  const sock = await deliverTo('cli_a', body)
  const acks = sock.acks()
  const ack = acks[acks.length - 1]
  eq(headerValue(ack, HEADER_MESSAGE_ID), 'om_1', 'ack echoes the message id')
  eq(JSON.parse(ack.payload.toString('utf8')), { code: 200 }, 'ack payload')
  eq(host.ensured.length, 1, 'one ensureSessionDir')
  const expectedSession = sessionIdForPeer('bot-a|chat:oc_1')
  eq(host.ensured[0].sessionId, expectedSession, 'session id = sha1(botId|peerKey)')
  eq(host.ensured[0].firstMessage, '你好 发条', 'first message titles the session')
  eq(host.ensured[0].permissionMode, { approvals: 'auto' }, 'auto approvals for channel runs')
  eq(host.runs.length, 1, 'one run')
  eq(host.runs[0].goal, '你好 发条', 'goal is the text')
  eq(host.runs[0].sessionId, expectedSession, 'run targets the session')
  eq(host.runs[0].permissionMode, { approvals: 'auto' }, 'run permission mode')
  eq(readBotsFile().find((b) => b.id === 'bot-a').lastInboundAt > 0, true, 'lastInboundAt recorded')
})

await check('second message: no firstMessage, same sticky session', async () => {
  host.ensured.length = 0
  host.runs.length = 0
  await deliverTo('cli_a', eventBody({ eventId: 'ev_text_2', messageId: 'om_2', content: '{"text":"再来一件"}' }))
  eq(host.ensured.length, 1, 'ensured again')
  eq('firstMessage' in host.ensured[0], false, 'title only on the first message')
  eq(host.runs[0].sessionId, sessionIdForPeer('bot-a|chat:oc_1'), 'same session')
})

await check('a rebound session id is remembered and reused', async () => {
  const original = sessionIdForPeer('bot-a|chat:oc_1')
  const granted = `${original}r`
  host.ensureDirOverride = { requested: original, granted }
  host.ensured.length = 0
  host.runs.length = 0
  await deliverTo('cli_a', eventBody({ eventId: 'ev_rebind', messageId: 'om_rebind', content: '{"text":"rebind"}' }))
  eq(host.runs[0].sessionId, granted, 'the rebound id is used for this run')
  const ids = JSON.parse(readFileSync(join(dataDir, 'session-ids.json'), 'utf8'))
  eq(ids['bot-a|chat:oc_1'], granted, 'rebound id persisted per room')
  host.ensureDirOverride = null
  await deliverTo('cli_a', eventBody({ eventId: 'ev_after_rebind', messageId: 'om_after_rebind', content: '{"text":"after"}' }))
  eq(host.runs[1].sessionId, granted, 'later messages stick to the rebound id')
  assert.ok(readSessionExists(granted), 'the session record exists under the rebound id')
})

function readSessionExists(sessionId) {
  return existsSync(join(dataDir, 'sessions', `${sessionId}.json`))
}

await check('dedupe by event_id and by message_id', async () => {
  host.runs.length = 0
  const body = eventBody({ eventId: 'ev_dup', messageId: 'om_dup', content: '{"text":"dup"}' })
  await deliverTo('cli_a', body)
  eq(host.runs.length, 1, 'first delivery runs')
  await deliverTo('cli_a', body)
  eq(host.runs.length, 1, 'same event_id is dropped')
  await deliverTo('cli_a', eventBody({ eventId: 'ev_dup_2', messageId: 'om_dup', content: '{"text":"dup"}' }))
  eq(host.runs.length, 1, 'same message_id under a new event_id is dropped')
  const delivered = JSON.parse(readFileSync(join(dataDir, 'delivered.json'), 'utf8'))
  assert.ok(delivered.ids.includes('bot-a|ev|ev_dup'), 'persisted for restart safety')
})

await check('allowlist is fail-closed, dmPolicy=open lets everyone in', async () => {
  host.runs.length = 0
  await deliverTo('cli_a', eventBody({ eventId: 'ev_stranger', messageId: 'om_stranger', openId: 'ou_stranger', content: '{"text":"hi"}' }))
  eq(host.runs.length, 0, 'stranger ignored by bot A (allowlist)')
  eq(readSessionExists(sessionIdForPeer('bot-a|chat:oc_1')), true, 'and no new session was needed')
  await deliverTo('cli_b', eventBody({ eventId: 'ev_open', messageId: 'om_open', openId: 'ou_stranger', content: '{"text":"hi"}' }))
  eq(host.runs.length, 1, 'bot B is open to all')
  eq(host.runs[0].sessionId, sessionIdForPeer('bot-b|chat:oc_1'), 'bot B has its own session')
})

await check('the bot never answers itself', async () => {
  host.runs.length = 0
  await deliverTo('cli_a', eventBody({ eventId: 'ev_self', messageId: 'om_self', openId: 'ou_bot_cli_a', content: '{"text":"me"}' }))
  await deliverTo('cli_a', eventBody({ eventId: 'ev_self2', messageId: 'om_self2', openId: 'ou_other_bot', senderType: 'bot', content: '{"text":"me"}' }))
  eq(host.runs.length, 0, 'no runs')
})

await check('group policy: mention required, @-placeholder stripped from the goal', async () => {
  host.runs.length = 0
  await deliverTo('cli_a', eventBody({ eventId: 'ev_g1', messageId: 'om_g1', chatId: 'oc_grp', chatType: 'group', content: '{"text":"大家好"}' }))
  eq(host.runs.length, 0, 'unmentioned group message ignored')
  await deliverTo(
    'cli_a',
    eventBody({
      eventId: 'ev_g2',
      messageId: 'om_g2',
      chatId: 'oc_grp',
      chatType: 'group',
      content: '{"text":"@_user_1 帮我写个周报"}',
      mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_cli_a' }, name: '发条', mentioned_type: 'bot' }],
    }),
  )
  eq(host.runs.length, 1, 'mentioned group message runs')
  eq(host.runs[0].goal, '帮我写个周报', 'the bot mention is stripped')
  eq(host.runs[0].sessionId, sessionIdForPeer('bot-a|chat:oc_grp'), 'group chat has its own session')
})

await check('group policy=all accepts everything, off ignores everything', async () => {
  host.runs.length = 0
  const bots = readBotsFile().map((b) => (b.id === 'bot-a' ? { ...b, groupPolicy: 'all' } : b))
  writeBots(bots)
  await callService('sync')
  await deliverTo('cli_a', eventBody({ eventId: 'ev_g3', messageId: 'om_g3', chatId: 'oc_grp2', chatType: 'group', content: '{"text":"no mention"}' }))
  eq(host.runs.length, 1, 'all-messages policy runs')
  const off = readBotsFile().map((b) => (b.id === 'bot-a' ? { ...b, groupPolicy: 'off' } : b))
  writeBots(off)
  await callService('sync')
  await deliverTo(
    'cli_a',
    eventBody({
      eventId: 'ev_g4',
      messageId: 'om_g4',
      chatId: 'oc_grp2',
      chatType: 'group',
      content: '{"text":"@_user_1 hi"}',
      mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_cli_a' } }],
    }),
  )
  eq(host.runs.length, 1, 'off policy ignores even a mention')
  const back = readBotsFile().map((b) => (b.id === 'bot-a' ? { ...b, groupPolicy: 'mention' } : b))
  writeBots(back)
  await callService('sync')
})

await check('stale events are dropped (30 min window)', async () => {
  host.runs.length = 0
  const body = eventBody({ eventId: 'ev_stale', messageId: 'om_stale', content: '{"text":"old"}' })
  body.event.message.create_time = String(Date.now() - 40 * 60 * 1000)
  await deliverTo('cli_a', body)
  eq(host.runs.length, 0, 'nothing dispatched')
})

await check('commands are answered by the pack', async () => {
  platform.sends.length = 0
  await deliverTo('cli_a', eventBody({ eventId: 'ev_help', messageId: 'om_help', content: '{"text":"/help"}' }))
  eq(platform.sends.length, 1, 'help answered')
  assert.ok(platform.sends[0].content.text.includes('/new'), 'help text lists commands')
  eq(host.runs.length, 0, 'commands never reach the agent')
  await deliverTo('cli_a', eventBody({ eventId: 'ev_status', messageId: 'om_status', content: '{"text":"/status"}' }))
  assert.ok(platform.sends[1].content.text.includes('机器人A'), 'status names the bot')
  await deliverTo('cli_a', eventBody({ eventId: 'ev_stop', messageId: 'om_stop', content: '{"text":"/stop"}' }))
  eq(host.cancels.length, 1, 'stop cancels the session run')
  assert.ok(platform.sends[2].content.text.includes('已停止'), 'stop answered')
})

await check('/new rotates the room and starts a fresh session', async () => {
  host.runs.length = 0
  const before = sessionIdForPeer('bot-a|chat:oc_1')
  await deliverTo('cli_a', eventBody({ eventId: 'ev_new', messageId: 'om_new', content: '{"text":"/new"}' }))
  const rotated = sessionIdForPeer('bot-a|chat:oc_1#1')
  assert.notEqual(rotated, before, 'rotated id differs')
  await deliverTo('cli_a', eventBody({ eventId: 'ev_new2', messageId: 'om_new2', content: '{"text":"新话题"}' }))
  eq(host.runs[0].sessionId, rotated, 'next message lands in the new room')
  eq(host.runs[0].goal, '新话题', 'the command itself did not run')
})

await check('inbound image → uploads/ + attachment on agentRun', async () => {
  host.runs.length = 0
  platform.resources.length = 0
  await deliverTo('cli_b', eventBody({ eventId: 'ev_img', messageId: 'om_img', chatId: 'oc_img', type: 'image', content: '{"image_key":"img_key_1"}' }))
  eq(host.runs.length, 1, 'run dispatched')
  const run = host.runs[0]
  eq(run.goal, '', 'no text, no placeholder (the host appends the attachment note)')
  eq(run.attachments.length, 1, 'one attachment')
  eq(run.attachments[0].relPath, 'uploads/image-1.png', 'relative path under uploads/')
  eq(run.attachments[0].size, 'FILE-BYTES'.length, 'bytes written')
  eq(platform.resources[0].type, 'image', 'resource downloaded as image')
  const file = join(root, 'sessions', run.sessionId, 'uploads', 'image-1.png')
  eq(readFileSync(file, 'utf8'), 'FILE-BYTES', 'content on disk')
})

await check('a failed download still runs, with a note', async () => {
  host.runs.length = 0
  setTransportForTest(async (req) => {
    if (new URL(req.url).pathname.includes('/resources/')) return json({ code: 234043, msg: 'bad resource' }, 400)
    return fakePlatformFetch(req)
  })
  await deliverTo('cli_b', eventBody({ eventId: 'ev_img2', messageId: 'om_img2', chatId: 'oc_img2', type: 'file', content: '{"file_key":"file_x","file_name":"报告.pdf"}' }))
  eq(host.runs.length, 1, 'still runs')
  assert.ok(host.runs[0].goal.includes('附件下载失败'), `goal carries the note (${host.runs[0].goal})`)
  assert.ok(host.runs[0].goal.includes('报告.pdf'), 'names the file')
  setTransportForTest(fakePlatformFetch)
})

// The single source of the fake platform (re-installed by the test above).
async function fakePlatformFetch(req) {
  const url = new URL(req.url)
  const path = url.pathname
  platform.requests.push({ method: req.method, path, origin: url.origin, query: url.searchParams, headers: req.headers || {}, body: req.body, appId: appIdOf(req.headers) })
  if (path === '/callback/ws/endpoint') {
    const body = JSON.parse(String(req.body))
    return json({ code: 0, data: { URL: `wss://fake/connect?device_id=${body.AppID}&service_id=99`, ClientConfig: { ReconnectCount: -1, ReconnectInterval: 1, ReconnectNonce: 0, PingInterval: 30 } } })
  }
  if (path === '/open-apis/auth/v3/tenant_access_token/internal') {
    const body = JSON.parse(String(req.body))
    // Unknown apps are rejected exactly like the real platform rejects an app
    // that belongs to the OTHER service's tenant list.
    if (body.app_id === 'cli_cross_service') return json({ code: 10003, msg: 'app not found' })
    return json({ code: 0, tenant_access_token: `token-${body.app_id}`, expire: 7200 })
  }
  if (path === '/open-apis/bot/v3/info') {
    const appId = appIdOf(req.headers)
    return json({ code: 0, bot: { app_name: `app-${appId}`, open_id: `ou_bot_${appId}`, activate_status: 2 } })
  }
  if (path === '/open-apis/im/v1/messages') {
    if (platform.rateLimitSends > 0) {
      platform.rateLimitSends--
      return json({ code: -1, msg: 'too many requests' }, 429)
    }
    if (platform.failSendOnce) {
      platform.failSendOnce = false
      return json({ code: 230013, msg: 'bot is not in the chat' })
    }
    const body = JSON.parse(String(req.body))
    platform.sends.push({ appId: appIdOf(req.headers), origin: url.origin, receiveId: body.receive_id, msgType: body.msg_type, content: JSON.parse(body.content), query: url.searchParams })
    return json({ code: 0, data: { message_id: `om_out_${platform.sends.length}` } })
  }
  if (path === '/open-apis/im/v1/files') {
    platform.uploads.push({ appId: appIdOf(req.headers), origin: url.origin, kind: 'file', body: Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body) })
    return json({ code: 0, data: { file_key: 'file_key_1' } })
  }
  if (path === '/open-apis/im/v1/images') {
    platform.uploads.push({ appId: appIdOf(req.headers), origin: url.origin, kind: 'image', body: Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body) })
    return json({ code: 0, data: { image_key: 'image_key_1' } })
  }
  if (path.startsWith('/open-apis/im/v1/messages/') && path.includes('/resources/')) {
    platform.resources.push({ path, appId: appIdOf(req.headers), origin: url.origin, type: url.searchParams.get('type') })
    return { status: 200, ok: true, headers: {}, body: Buffer.from('FILE-BYTES') }
  }
  throw new Error(`unexpected request: ${req.url}`)
}

await check('per-bot credentials: every call uses the owning app', async () => {
  // Bot B answers a command, so both bots have traffic to compare.
  await deliverTo('cli_b', eventBody({ eventId: 'ev_b_status', messageId: 'om_b_status', openId: 'ou_stranger', chatId: 'oc_b', content: '{"text":"/status"}' }))
  const sends = platform.sends.map((s) => s.appId)
  assert.ok(sends.includes('cli_a') && sends.includes('cli_b'), `both bots sent (${sends.join(',')})`)
  const identities = platform.requests.filter((r) => r.path === '/open-apis/bot/v3/info').map((r) => r.appId)
  assert.ok(identities.includes('cli_a') && identities.includes('cli_b'), 'identities probed per bot')
  const botBSend = platform.sends.find((s) => s.appId === 'cli_b')
  eq(botBSend.receiveId, 'oc_b', 'bot B answered its own chat')
  const botASends = platform.sends.filter((s) => s.appId === 'cli_a')
  assert.ok(botASends.every((s) => s.receiveId !== 'oc_b'), 'bot A never speaks into bot B\'s chat')
})

await check('outbox drains on demand', async () => {
  writeOutbox(dataDir, [])
  enqueueOutbox(dataDir, { kind: 'text', botId: 'bot-a', peer: 'chat:oc_1', chatId: 'oc_1', text: '排队中的回复' })
  const before = platform.sends.length
  const sent = await callService('drainOutbox')
  eq(sent, 1, 'one entry delivered')
  eq(platform.sends.length, before + 1, 'sent over REST')
  eq(platform.sends[platform.sends.length - 1].content.text, '排队中的回复', 'same text')
  eq(readOutbox(dataDir).length, 0, 'queue is empty')
})

await check('outbox drains each entry with its own bot credentials', async () => {
  // The queue is shared by every bot, so the drain must resolve the OWNER of each
  // entry: sending bot B's reply with bot A's app would leak one tenant's chat
  // into the other app.
  writeOutbox(dataDir, [])
  enqueueOutbox(dataDir, { kind: 'text', botId: 'bot-a', peer: 'chat:oc_1', chatId: 'oc_1', text: '给 A' })
  enqueueOutbox(dataDir, { kind: 'text', botId: 'bot-b', peer: 'chat:oc_b', chatId: 'oc_b', text: '给 B' })
  const before = platform.sends.length
  const sent = await callService('drainOutbox')
  eq(sent, 2, 'both delivered')
  const fresh = platform.sends.slice(before)
  eq(fresh.map((s) => s.appId).sort(), ['cli_a', 'cli_b'], 'each entry used its own app')
  eq(fresh.find((s) => s.appId === 'cli_a').receiveId, 'oc_1', 'bot A speaks into A\'s chat')
  eq(fresh.find((s) => s.appId === 'cli_b').receiveId, 'oc_b', 'bot B speaks into B\'s chat')
  eq(readOutbox(dataDir).length, 0, 'queue empty')
})

await check('rate limits park the entry without counting an attempt', async () => {
  writeOutbox(dataDir, [])
  enqueueOutbox(dataDir, { kind: 'text', botId: 'bot-a', peer: 'chat:oc_1', chatId: 'oc_1', text: '限流中' })
  platform.rateLimitSends = 10
  const sent = await callService('drainOutbox')
  eq(sent, 0, 'nothing delivered')
  const queued = readOutbox(dataDir)
  eq(queued.length, 1, 'still queued')
  eq(Number(queued[0].attempts), 0, 'a rate limit is not an attempt')
  platform.rateLimitSends = 0
  await new Promise((r) => setTimeout(r, 25))
})

await check('bots.list masks secrets; bots.update with the mask keeps the stored value', async () => {
  const listed = await callService('botsList')
  assert.ok(!JSON.stringify(listed.bots).includes('secret-a'), 'no secret in the list')
  eq(listed.bots.find((b) => b.id === 'bot-a').appSecret, '••••', 'masked')
  const updated = await callService('botsUpdate', { id: 'bot-a', label: 'A 改名', appSecret: '••••' })
  eq(updated.bot.label, 'A 改名', 'label updated')
  eq(readBotsFile().find((b) => b.id === 'bot-a').secret.appSecret, 'secret-a', 'stored secret survived')
})

await check('testConnection returns the app name and open_id without secrets', async () => {
  const res = await callService('testConnection', { id: 'bot-a' })
  eq(res.appName, 'app-cli_a', 'app name')
  eq(res.openId, 'ou_bot_cli_a', 'open id')
  assert.ok(!JSON.stringify(res).includes('secret-a'), 'no secret')
  assert.ok(res.hint.includes('ou_bot_cli_a'), 'hint names the @-check id')
})

await check('testConnection dials the brand-selected host and surfaces the raw code', async () => {
  // The brand decides the host: feishu → open.feishu.cn, lark → open.larksuite.com.
  const feishuBefore = platform.requests.length
  const okRes = await callService('testConnection', { appId: 'cli_brand', appSecret: 's', brand: 'feishu' })
  eq(okRes.brand, 'feishu', 'brand echoed')
  const feishuCalls = platform.requests.slice(feishuBefore).filter((r) => r.path === '/open-apis/auth/v3/tenant_access_token/internal')
  assert.ok(feishuCalls.length === 1 && feishuCalls[0].origin === 'https://open.feishu.cn', 'brand feishu → Feishu host')
  const larkBefore = platform.requests.length
  const larkRes = await callService('testConnection', { appId: 'cli_brand', appSecret: 's', brand: 'lark' })
  eq(larkRes.brand, 'lark', 'lark brand echoed')
  const larkCalls = platform.requests.slice(larkBefore).filter((r) => r.path === '/open-apis/auth/v3/tenant_access_token/internal')
  assert.ok(larkCalls.length === 1 && larkCalls[0].origin === 'https://open.larksuite.com', 'brand lark → Lark host')
  // An unknown brand can never pick a foreign service.
  const junkBefore = platform.requests.length
  await callService('testConnection', { appId: 'cli_brand', appSecret: 's', brand: 'wechat' })
  const junkCalls = platform.requests.slice(junkBefore).filter((r) => r.path === '/open-apis/auth/v3/tenant_access_token/internal')
  assert.ok(junkCalls.length === 1 && junkCalls[0].origin === 'https://open.feishu.cn', 'unknown brand → Feishu host')
  // A credential the selected service does not know dies there with the raw code.
  let err = null
  try {
    await callService('testConnection', { appId: 'cli_cross_service', appSecret: 'foreign-secret' })
  } catch (e) {
    err = e
  }
  assert.ok(err, 'the call fails instead of silently succeeding')
  assert.match(err.message, /code=10003/, `raw platform code is surfaced: ${err.message}`)
  const authCalls = platform.requests.filter((r) => r.path === '/open-apis/auth/v3/tenant_access_token/internal')
  eq(authCalls[authCalls.length - 1].origin, 'https://open.feishu.cn', 'the failed attempt stayed on the selected host')
})

await check('scan-to-create turns the scanned app into a connected bot', async () => {
  // The registration endpoint lives on the accounts host (always Feishu for
  // begin); everything else keeps using the fake platform.
  setPairSleepForTest(async () => {})
  platform.pairPolls = 0
  setTransportForTest(async (req) => {
    const url = new URL(req.url)
    if (url.pathname !== '/oauth/v1/app/registration') return fakePlatformFetch(req)
    platform.requests.push({ method: req.method, path: url.pathname, origin: url.origin, headers: req.headers || {}, body: req.body })
    const fields = new URLSearchParams(String(req.body))
    if (fields.get('action') === 'begin') {
      return json({
        device_code: 'dev-pair',
        user_code: 'uc-pair',
        verification_uri_complete: 'https://accounts.feishu.cn/page/launcher?user_code=uc-pair',
        interval: 5,
        expires_in: 600,
      })
    }
    platform.pairPolls = Number(platform.pairPolls) + 1
    if (platform.pairPolls === 1) return json({ error: 'authorization_pending' })
    if (platform.pairPolls === 2) return json({ error: 'authorization_pending', user_info: { tenant_brand: 'lark' } })
    return json({
      client_id: 'cli_pair',
      client_secret: 'secret_pair',
      user_info: { open_id: 'ou_pair', tenant_brand: 'lark' },
    })
  })

  // The brand selected on the page drives the flow: labels, saved record and
  // the mismatch report against what the platform says the tenant is.
  const started = await callService('pairStart', { brand: 'lark' })
  eq(started.userCode, 'uc-pair', 'user code surfaced to the page')
  assert.ok(started.qr && started.qr.size > 0 && Array.isArray(started.qr.rows) && started.qr.rows.length === started.qr.size && started.qr.rows[0][0] === '1', 'QR ships as a compact matrix (finder corner dark)')
  assert.ok(JSON.stringify(started).length < 40_000, 'the pairStart payload stays small (no data-URL blowup)')
  assert.ok(String(started.verificationUrl).includes('addons='), 'the preset rides the QR link')
  // The matrix on the wire must be the QR of the exact URL the page receives
  // (tracking params + addons), not a stale/partial URL or the old data: string.
  const expectedQr = qrMatrixText(started.verificationUrl)
  assert.ok(
    started.qr.size === expectedQr.size && started.qr.rows.join('\n') === expectedQr.rows.join('\n'),
    'the shipped matrix encodes the exact verification URL the page gets',
  )
  assert.ok(Number(started.expiresInMs) > 0, 'expiry surfaced')

  let snap = { status: 'idle' }
  for (let i = 0; i < 300 && snap.status !== 'completed'; i++) {
    snap = await callService('pairPoll')
    await new Promise((r) => setImmediate(r))
  }
  eq(snap.status, 'completed', 'pairing completed')
  eq(snap.mismatch, false, 'the platform brand matches the selected one')
  assert.ok(!JSON.stringify(snap).includes('secret_pair') && !JSON.stringify(snap).includes('dev-pair'), 'pairPoll leaks neither the secret nor the device code')

  const bot = readBotsFile().find((b) => b.secret.appId === 'cli_pair')
  assert.ok(bot, 'a new bot entry was created')
  eq(bot.secret.appSecret, 'secret_pair', 'appSecret stored (backend only)')
  eq(bot.brand, 'lark', 'the scanned bot is saved on the platform-reported brand')
  assert.match(bot.label, /^Lark/, `the default label names the brand: ${bot.label}`)
  eq(bot.enabled, true, 'the new bot is enabled')
  const listed = await callService('botsList')
  eq(listed.bots.find((b) => b.appId === 'cli_pair').appSecret, '••••', 'the page only sees the mask')

  await waitFor(
    () => platform.requests.some((r) => r.path === '/callback/ws/endpoint' && JSON.parse(String(r.body)).AppID === 'cli_pair'),
    'handshake for the new bot',
  )
  await openAll()
  const row = (await callService('status')).bots.find((b) => b.appId === 'cli_pair')
  eq(row.state, 'online', 'the new bot was connected')

  const polls = platform.requests.filter((r) => r.path === '/oauth/v1/app/registration')
  assert.ok(polls.every((r) => r.origin.startsWith('https://accounts.')), 'registration stayed on accounts hosts')
  eq((await callService('pairCancel')).status, 'cancelled', 'cancel is idempotent after completion')

  await callService('botsRemove', { id: bot.id })
  await settle(4)
  setTransportForTest(fakePlatformFetch)
  setPairSleepForTest(null)
})

await check('per-bot disable stops only that connection', async () => {
  const sockB = socketFor('cli_b')
  await callService('botsSetEnabled', { id: 'bot-b', enabled: false })
  await waitFor(() => sockB.closed, 'bot B socket closed')
  assert.ok(!socketFor('cli_a') || !socketFor('cli_a').closed, 'bot A stays connected')
  const status = await callService('status')
  eq(status.bots.find((b) => b.id === 'bot-b').state, 'disabled', 'status reflects the switch')
  host.runs.length = 0
  await callService('botsSetEnabled', { id: 'bot-b', enabled: true })
  await waitFor(() => socketFor('cli_b'), 'bot B reconnects')
  await openAll()
  eq(sockets.length >= 3, true, 'a new socket was dialed')
})

await check('removing a bot stops it and drops it from the list', async () => {
  const sock = socketFor('cli_b')
  await callService('botsRemove', { id: 'bot-b' })
  await waitFor(() => sock.closed, 'socket closed')
  const status = await callService('status')
  eq(status.bots.map((b) => b.id), ['bot-a'], 'only bot A remains')
  // put it back for the remaining checks
  await callService('botsAdd', { id: 'bot-b', label: '机器人B', appId: 'cli_b', appSecret: 'secret-b', dmPolicy: 'open' })
  await waitFor(() => socketFor('cli_b'), 'bot B is back')
  await openAll()
})

await check('a lark bot takes token, WS, inbound and outbound traffic to the Lark hosts', async () => {
  const added = await callService('botsAdd', {
    id: 'bot-lark',
    label: 'Lark机器人',
    brand: 'lark',
    appId: 'cli_lark',
    appSecret: 'secret-lark',
    dmPolicy: 'open',
  })
  eq(added.bot.brand, 'lark', 'brand round-trips through PORT A')
  const epOf = (r) => {
    try {
      return JSON.parse(String(r.body)).AppID
    } catch {
      return ''
    }
  }
  await waitFor(() => platform.requests.some((r) => r.path === '/callback/ws/endpoint' && epOf(r) === 'cli_lark'), 'lark WS endpoint fetched')
  const epReq = platform.requests.findLast((r) => r.path === '/callback/ws/endpoint' && epOf(r) === 'cli_lark')
  eq(epReq.origin, 'https://open.larksuite.com', 'WS endpoint fetched from the Lark host')
  await waitFor(() => socketFor('cli_lark'), 'lark socket dialed')
  await openAll()
  const bodyAppId = (r) => {
    try {
      return JSON.parse(String(r.body)).app_id
    } catch {
      return ''
    }
  }
  const tokenReqs = platform.requests.filter((r) => r.path === '/open-apis/auth/v3/tenant_access_token/internal' && bodyAppId(r) === 'cli_lark')
  assert.ok(tokenReqs.length >= 1 && tokenReqs.every((r) => r.origin === 'https://open.larksuite.com'), 'tenant token from the Lark host')

  // Inbound: the event arrives over the lark socket, its media downloads from lark.
  host.runs.length = 0
  platform.resources.length = 0
  await deliverTo('cli_lark', eventBody({ eventId: 'ev_lark_img', messageId: 'om_lark_img', chatId: 'oc_lark_img', type: 'image', content: '{"image_key":"img_lark_1"}' }))
  eq(host.runs.length, 1, 'lark inbound dispatched a run')
  eq(platform.resources[platform.resources.length - 1].origin, 'https://open.larksuite.com', 'inbound resource downloaded from the Lark host')

  // Outbound: the send-file tool uploads and sends on the bot's brand too.
  const sessionId = sessionIdForPeer('bot-lark|chat:oc_lark_img', 'lark')
  writeSession(dataDir, sessionId, { botId: 'bot-lark', peerId: 'chat:oc_lark_img', chatId: 'oc_lark_img', chatType: 'p2p' })
  const filePath = join(root, 'deliverables', 'lark.md')
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, 'hi')
  platform.uploads.length = 0
  platform.sends.length = 0
  const res = await tools.get('send-file')({ path: filePath }, { sessionId })
  eq(res.kind, 'file', 'lark send-file uploaded')
  eq(platform.uploads[platform.uploads.length - 1].origin, 'https://open.larksuite.com', 'media upload to the Lark host')
  eq(platform.sends[platform.sends.length - 1].origin, 'https://open.larksuite.com', 'message send to the Lark host')

  await callService('botsRemove', { id: 'bot-lark' })
  await settle(4)
})

await check('the 6th bot is refused (cap 5)', async () => {
  for (let i = 3; i <= 5; i++) {
    await callService('botsAdd', { id: `bot-f${i}`, label: `填充${i}`, appId: `cli_f${i}`, appSecret: 's' })
  }
  eq(readBotsFile().length, 5, 'five bots stored')
  let err = null
  try {
    await callService('botsAdd', { id: 'bot-f6', label: '第六个', appId: 'cli_f6', appSecret: 's' })
  } catch (e) {
    err = e
  }
  assert.ok(err && /最多只能添加 5 个机器人/.test(err.message), `refused: ${err && err.message}`)
  for (const id of ['bot-f3', 'bot-f4', 'bot-f5']) await callService('botsRemove', { id })
  await settle(4)
})

await check('configSet keeps the switch/replyProgress and stores no host at all', async () => {
  const sock = socketFor('cli_a')
  assert.ok(sock, 'bot A is connected before the switch is flipped')
  await callService('configSet', { enabled: false })
  eq(readConfigFile().enabled, false, 'off')
  await waitFor(() => sock.closed, 'connections stopped while disabled')
  writeBots(readBotsFile().filter((b) => b.id === 'bot-a'))
  await callService('configSet', { enabled: true })
  await waitFor(() => socketFor('cli_a'), 'reconnected')
  await openAll()
  // Hosts are per-bot (brands.js), NOT config: a legacy/foreign baseUrl is
  // silently dropped and never stored.
  const saved = await callService('configSet', { baseUrl: 'https://open.larksuite.com', replyProgress: 'chat' })
  assert.ok(!('baseUrl' in saved), 'configGet exposes no baseUrl')
  assert.ok(!('baseUrl' in readConfigFile()), 'config.json stores no baseUrl')
  writeFileSync(configFile, JSON.stringify({ enabled: true, baseUrl: 'https://evil.example', replyProgress: 'chat' }, null, 2), 'utf8')
  const re = await callService('configGet')
  assert.ok(!('baseUrl' in re), 'a hand-edited baseUrl is ignored entirely')
  eq(re.replyProgress, 'chat', 'the switch/replyProgress still round-trip')
})

await check('send-file resolves bot + chat from the session and refuses agent paths', async () => {
  const sessionId = sessionIdForPeer('bot-a|chat:oc_1')
  writeSession(dataDir, sessionId, { botId: 'bot-a', peerId: 'chat:oc_1', chatId: 'oc_1', chatType: 'p2p' })
  const tool = tools.get('send-file')
  assert.ok(typeof tool === 'function', 'send-file tool registered')
  const filePath = join(root, 'deliverables', 'report.md')
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, 'hello')
  platform.uploads.length = 0
  const res = await tool({ path: filePath }, { sessionId })
  eq(res.kind, 'file', 'uploaded as a file')
  eq(platform.uploads[0].appId, 'cli_a', 'sent with the session bot credentials')
  eq(platform.sends[platform.sends.length - 1].receiveId, 'oc_1', 'sent to the session chat')

  const secretPath = join(root, 'agent', 'plugins', 'feishu-channel', 'data', 'bots.json')
  let err = null
  try {
    await tool({ path: secretPath }, { sessionId })
  } catch (e) {
    err = e
  }
  assert.ok(err && /拒绝发送/.test(err.message), `agent paths are refused (${err && err.message})`)

  let wrong = null
  try {
    await tool({ path: filePath }, { sessionId: 'plugin_sess_feishu_0000000000000000' })
  } catch (e) {
    wrong = e
  }
  assert.ok(wrong && /不是本渠道的会话/.test(wrong.message), 'unknown sessions fail closed')
})

await check('agent_settled hook drains the outbox', async () => {
  writeOutbox(dataDir, [])
  enqueueOutbox(dataDir, { kind: 'text', botId: 'bot-a', peer: 'chat:oc_1', chatId: 'oc_1', text: 'settle' })
  const before = platform.sends.length
  assert.ok(typeof settledHandler === 'function', 'onAgentSettled was registered')
  settledHandler({ sessionId: sessionIdForPeer('bot-a|chat:oc_1'), runId: 'r1' })
  await waitFor(() => platform.sends.length === before + 1, 'settled drain sent')
  eq(readOutbox(dataDir).length, 0, 'queue drained')
})

await check('a dropped socket is dialed again without user action', async () => {
  const before = sockets.length
  const sock = socketFor('cli_a')
  assert.ok(sock, 'bot A is connected')
  sock.close()
  await waitFor(() => sockets.length > before, 'the backend dials a replacement')
  const fresh = socketFor('cli_a')
  assert.ok(fresh && fresh !== sock, 'replacement socket for the same bot')
  fresh.open()
  await settle(4)
  const status = await callService('status')
  eq(status.bots.find((b) => b.id === 'bot-a').state, 'online', 'back online')
})

await check('before-quit stops every connection and dials nothing new', async () => {
  const before = sockets.length
  for (const handler of lifecycleHandlers) await handler({ type: 'before-quit' })
  await settle(6)
  eq(openSockets().length, 0, 'all sockets closed')
  await settle(10)
  eq(sockets.length, before, 'no reconnect after stop')
})

await check('a stopped pack never sends: the outbox drain is inert after plugin-disabled', async () => {
  // The rate-limit cooldown timer (15s) and any late caller still reach the
  // drain after the pack was stopped, so the stopped flag — not just the closed
  // sockets — has to gate the network.
  for (const handler of lifecycleHandlers) await handler({ type: 'plugin-disabled' })
  await settle(4)
  writeOutbox(dataDir, [])
  enqueueOutbox(dataDir, { kind: 'text', botId: 'bot-a', peer: 'chat:oc_1', chatId: 'oc_1', text: '停止后不该发' })
  const before = platform.sends.length
  const sent = await callService('drainOutbox')
  eq(sent, 0, 'nothing delivered')
  eq(platform.sends.length, before, 'no request went out')
  eq(readOutbox(dataDir).length, 1, 'the reply stays queued for the next start')
})

await check('the disposer is safe to call and stops everything', async () => {
  assert.equal(typeof disposer, 'function', 'register returns a disposer')
  await disposer()
  await settle(4)
  eq(openSockets().length, 0, 'still nothing listening')
})

// ── cleanup ──

await check('requests only ever dialed the two service hosts the bots selected', async () => {
  // open host per brand for REST/WS, accounts host for the scan-to-create flow.
  const origins = [...new Set(platform.requests.map((r) => r.origin))].sort()
  assert.ok(origins.includes('https://open.feishu.cn'), 'the Feishu host was used')
  assert.ok(origins.includes('https://open.larksuite.com'), 'the Lark host was used')
  assert.ok(
    origins.every(
      (o) => o === 'https://open.feishu.cn' || o === 'https://open.larksuite.com' || o.startsWith('https://accounts.'),
    ),
    `unexpected origin: ${origins.join(', ')}`,
  )
})

setWsFactoryForTest(null)
setSleepForTest(null)
setTransportForTest(null)
rmSync(root, { recursive: true, force: true })

console.log(`\nbackend.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
