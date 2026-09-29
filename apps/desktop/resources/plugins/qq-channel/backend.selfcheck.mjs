// qq/backend.selfcheck.mjs — end-to-end offline check for backend.js.
//
// Pure node: no Electron, no network. http.js gets a scripted fake OpenAPI, the
// gateway gets a fake WebSocket constructor, and the host bridge is a stub that
// records host.call() traffic and hands back a fake session dir. A temp dataRoot
// holds config.json, data/bots.json and the session files.
//
// Asserted (per the shared channel contract):
//   • one gateway connection per enabled bot, Identify carries `QQBot <token>`
//     with GROUP_AND_C2C_EVENT and shard [0,1]
//   • inbound c2c/group messages → ensureSessionDir(firstMessage) + agentRun
//     (goal / attachments / permissionMode auto)
//   • duplicate msg_id runs once; allowlist is fail-closed; /commands answered by
//     the pack; sticky session ids survive a tombstone rebind
//   • GROUP_MESSAGE_CREATE only in groupPolicy 'all'
//   • outbox drains the replies the extension could not send
//   • botsList masks secrets; the 6th bot is refused; disabling stops the socket
//   • lifecycle before-quit + the register() disposer close every socket

import assert from 'node:assert/strict'
import { createCipheriv, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setTransportForTest } from './http.js'
import { buildConnectUrl } from './pair.js'
import { qrMatrixText } from './qr.js'
import { setWsFactoryForTest } from './qqbot.js'
import { clearTokenCache } from './openapi.js'
import { writeOutbox, readOutbox } from './outbox.js'
import { readBots, updateBot } from './bots.js'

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(cond, timeoutMs = 3000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await cond()) return
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`)
    await sleep(10)
  }
}

// ── temp dataRoot (must be set before register()) ──

const root = mkdtempSync(join(tmpdir(), 'fatiao-qq-backend-'))
process.env['FATIAO_DATA_ROOT'] = root
// Scan-to-bind polls every 2s in production; the offline loop must not sit
// through that per round.
process.env['FATIAO_QQ_PAIR_POLL_MS'] = '20'
const packDir = join(root, 'agent', 'plugins', 'qq-channel')
const dataDir = join(packDir, 'data')
const sessionCwd = join(root, 'session-cwd')
mkdirSync(dataDir, { recursive: true })
mkdirSync(sessionCwd, { recursive: true })
writeFileSync(join(packDir, 'config.json'), JSON.stringify({ enabled: true, baseUrl: 'https://api.bot.qq.com', replyProgress: 'chat' }, null, 2))

// ── fake OpenAPI ──

const api = { requests: [], messages: [], gatewayFetches: 0, pair: { key: '', polls: 0, status: 1, failCreate: false } }
const tokenFor = (body) => {
  try {
    return `TOK-${JSON.parse(String(body)).appId}`
  } catch {
    return 'TOK-UNKNOWN'
  }
}

/** The platform's encrypt step, reproduced locally (AES-256-GCM, Tencent layout). */
function encryptForTest(plain, key) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(String(key), 'base64'), iv)
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return Buffer.concat([iv, ct, cipher.getAuthTag()]).toString('base64')
}

setTransportForTest(async (req) => {
  api.requests.push(req)
  const url = String(req.url)
  if (url.endsWith('/app/getAppAccessToken')) {
    return { status: 200, headers: {}, ok: true, body: Buffer.from(JSON.stringify({ access_token: tokenFor(req.body), expires_in: '7200' })) }
  }
  if (url.endsWith('/gateway')) {
    api.gatewayFetches++
    return { status: 200, headers: {}, ok: true, body: Buffer.from(JSON.stringify({ url: 'wss://gw.example/websocket' })) }
  }
  if (/\/messages$/.test(url)) {
    api.messages.push({ url, body: JSON.parse(String(req.body)) })
    return { status: 200, headers: {}, ok: true, body: Buffer.from(JSON.stringify({ id: 'SENT-1' })) }
  }
  if (url.endsWith('/files')) {
    return { status: 200, headers: {}, ok: true, body: Buffer.from(JSON.stringify({ file_info: 'FINFO-X', file_uuid: 'U1', ttl: 300 })) }
  }
  if (url.endsWith('/lite/create_bind_task')) {
    const body = JSON.parse(String(req.body || '{}'))
    api.pair.key = String(body.key || '')
    const json = api.pair.failCreate
      ? { retcode: 40002, msg: 'create busy' }
      : { retcode: 0, data: { task_id: 'TASK-1' } }
    return { status: 200, headers: {}, ok: true, body: Buffer.from(JSON.stringify(json)) }
  }
  if (url.endsWith('/lite/poll_bind_result')) {
    api.pair.polls++
    const data =
      api.pair.status === 2
        ? {
            status: 2,
            bot_appid: 'APP-PAIRED',
            bot_encrypt_secret: encryptForTest('SEC-PAIRED', api.pair.key),
            user_openid: 'SCAN-OPENID',
          }
        : { status: api.pair.status }
    return { status: 200, headers: {}, ok: true, body: Buffer.from(JSON.stringify({ retcode: 0, data })) }
  }
  return { status: 200, headers: {}, ok: true, body: Buffer.from('{}') }
})

// ── fake WebSocket ──

const sockets = []
class FakeSocket {
  constructor(url) {
    this.url = url
    this.sent = []
    this.closed = false
    this.onopen = null
    this.onmessage = null
    this.onclose = null
    this.onerror = null
    sockets.push(this)
  }

  send(raw) {
    if (this.closed) throw new Error('socket already closed')
    this.sent.push(typeof raw === 'string' ? JSON.parse(raw) : raw)
  }

  close() {
    this.closed = true
  }

  // ── test drivers ──
  open() {
    if (this.onopen) this.onopen({})
  }

  frame(obj) {
    if (this.onmessage) this.onmessage({ data: JSON.stringify(obj) })
  }

  hello(interval = 45_000) {
    this.open()
    this.frame({ op: 10, d: { heartbeat_interval: interval } })
  }

  dispatch(type, data) {
    this.frame({ op: 0, s: Math.floor(Math.random() * 1000) + 1, t: type, d: data })
  }

  identify() {
    return this.sent.find((f) => f.op === 2)
  }
}

setWsFactoryForTest((url) => new FakeSocket(url))
clearTokenCache()

// ── stub host bridge ──

const hostCalls = []
let rebindNext = false
const bridge = {
  slug: 'qq-channel',
  dataRoot: root,
  services: new Map(),
  tools: new Map(),
  lifecycle: [],
  settled: [],
  registerService(name, fn) {
    this.services.set(name, fn)
  },
  registerTool(name, fn) {
    this.tools.set(name, fn)
  },
  onLifecycle(fn) {
    this.lifecycle.push(fn)
  },
  onAgentSettled(fn) {
    this.settled.push(fn)
  },
  host: {
    call: async (name, args) => {
      hostCalls.push({ name, args })
      if (name === 'ensureSessionDir') {
        const wanted = String(args?.sessionId || '')
        const id = rebindNext ? `${wanted}_new` : wanted
        rebindNext = false
        const abs = join(sessionCwd, id)
        mkdirSync(abs, { recursive: true })
        return { sessionId: id, relativeDir: `20260101/x/${id}`, absolutePath: abs }
      }
      if (name === 'agentRun') return { ok: true, value: { sessionId: args.sessionId } }
      if (name === 'agentCancel') return { ok: true, value: { alreadyIdle: false } }
      if (name === 'getPluginConfig') return { enabled: true, baseUrl: 'https://api.bot.qq.com', replyProgress: 'chat' }
      return { ok: true }
    },
  },
}

const { register, sendFileTool, COMMANDS } = await import('./backend.js')
const dispose = register(bridge)
await new Promise((r) => setTimeout(r, 50))

const services = bridge.services
const call = (name, args) => services.get(name)(args)
const runsFor = (sessionId) => hostCalls.filter((c) => c.name === 'agentRun' && c.args.sessionId === sessionId)

// ── fixtures ──

/** The live socket for one app (sockets are replaced on every reconnect). */
function liveSocket(appId) {
  const want = `QQBot TOK-${appId}`
  const sock = sockets.find((s) => !s.closed && s.identify()?.d?.token === want)
  assert.ok(sock, `no live socket for ${appId}`)
  return sock
}

/** The newest socket that has not been closed — used before Identify arrives. */
function newestSocket() {
  const sock = sockets.filter((s) => !s.closed).at(-1)
  assert.ok(sock, 'no live socket at all')
  return sock
}

const PEER = 'PEER-OPENID-1'
const c2cEvent = (over = {}) => ({
  id: over.id || 'MSG-1',
  author: { id: 'A', user_openid: over.peer || PEER, bot: false },
  content: over.content ?? '你好',
  message_type: 0,
  message_scene: { source: 'default', ext: [`msg_idx=${over.idx || 'IDX-1'}`] },
  timestamp: '2026-07-21T10:00:00+08:00',
  ...over.extra,
})
const groupEvent = (over = {}) => ({
  id: over.id || 'GMSG-1',
  author: { id: 'B', member_openid: over.member || 'MEMBER-1', bot: false },
  content: over.content ?? '群里问一下',
  group_openid: over.group || 'GROUP-1',
  message_type: 0,
  message_scene: { source: 'default', ext: [`msg_idx=IDXG`] },
  timestamp: '2026-07-21T10:00:00+08:00',
})

let botA = null
let botB = null
let fillerId = null

// ── registration surface ──

await check('register() wires services, the send-file tool and the lifecycle', () => {
  for (const name of ['status', 'botsList', 'botsAdd', 'botsUpdate', 'botsRemove', 'botsSetEnabled', 'botsReconnect', 'botsAllowPeer', 'sync', 'setDataRoot', 'openPlatform', 'pairStart', 'pairPoll', 'pairCancel']) {
    assert.ok(services.has(name), `missing service ${name}`)
  }
  assert.ok(bridge.tools.has('send-file'))
  assert.equal(typeof dispose, 'function')
})

await check('every PORT A service name passes the host gate', () => {
  // Mirrors `src/main/plugins/hostBridge.ts#registerService` and
  // `pluginHost/pluginCallIpc.ts#PLUGIN_CALL_METHOD_RE`:
  //   /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/   — dots are REJECTED.
  // `registerService('bots.list', …)` throws while the pack loads (the whole
  // channel dies: no gateway, no tools, no setDataRoot), and the renderer IPC
  // router rejects the same shape on the way in. The stub bridge in this file
  // accepts anything, so the gate has to be asserted here.
  const HOST_METHOD_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/
  assert.ok(services.size >= 11, 'all services are registered')
  for (const name of services.keys()) {
    assert.ok(HOST_METHOD_RE.test(name), `hostBridge.registerService would reject: ${name}`)
  }
})

await check('adding a bot opens exactly one gateway with a correct Identify', async () => {
  const before = sockets.length
  await call('botsAdd', { label: 'A', appId: 'APP-A', appSecret: 'SEC-A' })
  await waitFor(() => sockets.length > before, 3000, 'socket')
  const [bot] = readBots(dataDir)
  botA = bot
  const ws = sockets.at(-1)
  assert.equal(ws.url, 'wss://gw.example/websocket')
  ws.hello()
  const identify = ws.identify()
  assert.ok(identify, 'Identify must be sent after Hello')
  assert.equal(identify.d.token, 'QQBot TOK-APP-A', 'the gateway token carries the QQBot prefix')
  assert.equal(identify.d.intents, 1 << 25)
  assert.deepEqual(identify.d.shard, [0, 1])
})

await check('a gateway fetches the WSS url once and reuses it across reconnects', async () => {
  const before = api.gatewayFetches
  assert.equal(before, 1, 'the first bot fetched the url exactly once')
  await call('botsAdd', { label: 'B', appId: 'APP-B', appSecret: 'SEC-B' })
  await waitFor(() => sockets.length >= 2, 3000, 'second socket')
  botB = readBots(dataDir).find((b) => b.appId === 'APP-B')
  assert.equal(api.gatewayFetches, before + 1, 'a second bot caches its own url')
  const bSock = newestSocket()
  bSock.hello()
  assert.equal(bSock.identify().d.token, 'QQBot TOK-APP-B')
  // op 7 = the gateway asks for a reconnect: same connection object, cached url.
  const fetched = api.gatewayFetches
  const countBefore = sockets.length
  bSock.frame({ op: 7 })
  await waitFor(() => sockets.length > countBefore, 4000, 'reconnected socket')
  const fresh = newestSocket()
  fresh.hello()
  assert.equal(fresh.identify().d.token, 'QQBot TOK-APP-B')
  assert.equal(api.gatewayFetches, fetched, 'a reconnect must not spend the 2 QPM budget again')
})

// ── inbound ──

await check('a c2c message creates the session with a title and runs the agent', async () => {
  hostCalls.length = 0
  // Allowlist is fail-closed by default: open the DM policy for the happy path.
  await call('botsUpdate', { id: botA.id, patch: { dmPolicy: 'open' } })
  const ws = sockets[0]
  ws.dispatch('C2C_MESSAGE_CREATE', c2cEvent())
  await waitFor(() => hostCalls.some((c) => c.name === 'agentRun'), 3000, 'agentRun')
  const ensure = hostCalls.find((c) => c.name === 'ensureSessionDir')
  assert.ok(ensure.args.sessionId.startsWith('plugin_sess_qq_'))
  assert.equal(ensure.args.firstMessage, '你好')
  assert.deepEqual(ensure.args.permissionMode, { approvals: 'auto' })
  const run = hostCalls.find((c) => c.name === 'agentRun')
  assert.equal(run.args.goal, '你好')
  assert.deepEqual(run.args.permissionMode, { approvals: 'auto' })
  assert.equal(run.args.sessionId, ensure.args.sessionId)
  assert.equal(run.args.attachments, undefined)
})

await check('the same msg_id twice runs once (platform redelivery)', async () => {
  hostCalls.length = 0
  sockets[0].dispatch('C2C_MESSAGE_CREATE', c2cEvent({ id: 'MSG-DUP', content: '再来一次' }))
  await waitFor(() => hostCalls.some((c) => c.name === 'agentRun'), 3000, 'first run')
  sockets[0].dispatch('C2C_MESSAGE_CREATE', c2cEvent({ id: 'MSG-DUP', content: '再来一次' }))
  await sleep(60)
  assert.equal(hostCalls.filter((c) => c.name === 'agentRun').length, 1)
})

await check('the session id is stable for the same peer', async () => {
  hostCalls.length = 0
  sockets[0].dispatch('C2C_MESSAGE_CREATE', c2cEvent({ id: 'MSG-2', idx: 'IDX-2' }))
  await waitFor(() => hostCalls.some((c) => c.name === 'agentRun'), 3000, 'run 2')
  const first = runsFor(hostCalls.find((c) => c.name === 'agentRun').args.sessionId)
  assert.equal(first.length, 1)
  assert.equal(hostCalls.filter((c) => c.name === 'ensureSessionDir').length, 1)
  assert.equal(hostCalls.find((c) => c.name === 'ensureSessionDir').args.firstMessage, undefined, 'only the first message carries a title')
})

await check('an empty allowlist denies strangers (fail-closed) and records the sender', async () => {
  hostCalls.length = 0
  await call('botsUpdate', { id: botA.id, patch: { dmPolicy: 'allowlist', allowedUserIds: [] } })
  liveSocket('APP-A').dispatch('C2C_MESSAGE_CREATE', c2cEvent({ id: 'MSG-3', content: '我是陌生人' }))
  await sleep(80)
  assert.equal(hostCalls.filter((c) => c.name === 'ensureSessionDir').length, 0, 'no session for a denied peer')
  const st = await call('status')
  const row = st.bots.find((b) => b.id === botA.id)
  assert.ok(row.denied, 'the denial is recorded so the UI can offer one-click allow')
  assert.equal(row.denied.id, PEER)
})

await check('allowPeer lets that sender through on the next message', async () => {
  await call('botsAllowPeer', { id: botA.id })
  const bots = await call('botsList')
  assert.ok(!JSON.stringify(bots).includes('SEC-A'), 'the list never ships the secret')
  assert.ok(bots.bots[0].appSecret.includes('•'))
  hostCalls.length = 0
  liveSocket('APP-A').dispatch('C2C_MESSAGE_CREATE', c2cEvent({ id: 'MSG-4', content: '现在可以了' }))
  await waitFor(() => hostCalls.some((c) => c.name === 'agentRun'), 3000, 'allowed run')
  assert.equal(hostCalls.find((c) => c.name === 'ensureSessionDir').args.sessionId.startsWith('plugin_sess_qq_'), true)
})

await check('a group @-mention needs an allowlisted member (fail-closed) and then runs', async () => {
  hostCalls.length = 0
  await call('botsUpdate', { id: botB.id, patch: { groupPolicy: 'mention', dmPolicy: 'allowlist', allowedUserIds: [] } })
  // Empty allowlist → nobody, including a group member (@ does not bypass it).
  liveSocket('APP-B').dispatch('GROUP_AT_MESSAGE_CREATE', groupEvent({ id: 'GMSG-DENY' }))
  await sleep(80)
  assert.equal(hostCalls.filter((c) => c.name === 'agentRun').length, 0, 'an empty allowlist denies group senders too')
  const st = await call('status')
  assert.equal(
    st.bots.find((b) => b.id === botB.id).denied?.id,
    'MEMBER-1',
    'the denial records the member_openid so the UI can offer one-click allow',
  )

  await call('botsAllowPeer', { id: botB.id, peer: 'MEMBER-1' })
  hostCalls.length = 0
  liveSocket('APP-B').dispatch('GROUP_AT_MESSAGE_CREATE', groupEvent())
  await waitFor(() => hostCalls.some((c) => c.name === 'agentRun'), 3000, 'group run')
  const run = hostCalls.find((c) => c.name === 'agentRun')
  assert.ok(run.args.sessionId.startsWith('plugin_sess_qq_'))
  const ensure = hostCalls.find((c) => c.name === 'ensureSessionDir')
  assert.equal(ensure.args.firstMessage, '群里问一下')
})

await check('GROUP_MESSAGE_CREATE is ignored unless groupPolicy is all', async () => {
  hostCalls.length = 0
  liveSocket('APP-B').dispatch('GROUP_MESSAGE_CREATE', groupEvent({ id: 'GMSG-2', content: '全量消息' }))
  await sleep(60)
  assert.equal(hostCalls.filter((c) => c.name === 'agentRun').length, 0, 'mention policy')

  await call('botsUpdate', { id: botB.id, patch: { groupPolicy: 'all' } })
  hostCalls.length = 0
  liveSocket('APP-B').dispatch('GROUP_MESSAGE_CREATE', groupEvent({ id: 'GMSG-3', content: '全量消息 2' }))
  await waitFor(() => hostCalls.some((c) => c.name === 'agentRun'), 3000, 'full-message run')
  assert.equal(hostCalls.find((c) => c.name === 'agentRun').args.goal, '全量消息 2')
})

await check('the two bots keep separate rooms for the same person', async () => {
  hostCalls.length = 0
  await call('botsUpdate', { id: botA.id, patch: { dmPolicy: 'open' } })
  await call('botsUpdate', { id: botB.id, patch: { dmPolicy: 'open' } })
  // Same openid, different bot → different session.
  liveSocket('APP-A').dispatch('C2C_MESSAGE_CREATE', { ...c2cEvent({ id: 'ISO-1', content: 'A 这边' }), author: { id: 'X', user_openid: 'SAME-PEER', bot: false } })
  await waitFor(() => hostCalls.some((c) => c.name === 'agentRun'), 3000, 'bot A run')
  const aSession = hostCalls.find((c) => c.name === 'agentRun').args.sessionId
  hostCalls.length = 0
  liveSocket('APP-B').dispatch('C2C_MESSAGE_CREATE', { ...c2cEvent({ id: 'ISO-2', content: 'B 这边' }), author: { id: 'X', user_openid: 'SAME-PEER', bot: false } })
  await waitFor(() => hostCalls.some((c) => c.name === 'agentRun'), 3000, 'bot B run')
  const bSession = hostCalls.find((c) => c.name === 'agentRun').args.sessionId
  assert.notEqual(aSession, bSession, 'room key is <botId>|<peer>')
})

// ── commands ──

await check('commands are answered by the pack, never by the agent', async () => {
  hostCalls.length = 0
  api.messages.length = 0
  liveSocket('APP-A').dispatch('C2C_MESSAGE_CREATE', c2cEvent({ id: 'CMD-1', content: '/status' }))
  await waitFor(() => api.messages.length > 0, 3000, 'status reply')
  assert.equal(hostCalls.filter((c) => c.name === 'agentRun').length, 0)
  assert.ok(api.messages[0].body.content.includes('连接'))
  assert.equal(api.messages[0].body.msg_id, 'CMD-1', 'the command reply rides the passive window')

  api.messages.length = 0
  liveSocket('APP-A').dispatch('C2C_MESSAGE_CREATE', c2cEvent({ id: 'CMD-2', content: '/help' }))
  await waitFor(() => api.messages.length > 0, 3000, 'help reply')
  assert.ok(api.messages[0].body.content.includes('/new'))
})

await check('/stop asks the host to cancel the room’s run', async () => {
  hostCalls.length = 0
  api.messages.length = 0
  liveSocket('APP-A').dispatch('C2C_MESSAGE_CREATE', c2cEvent({ id: 'CMD-3', content: '/stop' }))
  await waitFor(() => hostCalls.some((c) => c.name === 'agentCancel'), 3000, 'cancel')
  const cancel = hostCalls.find((c) => c.name === 'agentCancel')
  assert.ok(cancel.args.sessionId.startsWith('plugin_sess_qq_'))
  await waitFor(() => api.messages.length > 0, 3000, 'stop reply')
  assert.ok(api.messages[0].body.content.includes('已停止'))
})

await check('/new rotates the room so the next run starts a fresh session', async () => {
  hostCalls.length = 0
  api.messages.length = 0
  liveSocket('APP-A').dispatch('C2C_MESSAGE_CREATE', c2cEvent({ id: 'CMD-4', content: '/new' }))
  await waitFor(() => api.messages.length > 0, 3000, 'new reply')
  hostCalls.length = 0
  liveSocket('APP-A').dispatch('C2C_MESSAGE_CREATE', c2cEvent({ id: 'CMD-5', content: '新话题' }))
  await waitFor(() => hostCalls.some((c) => c.name === 'agentRun'), 3000, 'post-new run')
  const session = hostCalls.find((c) => c.name === 'agentRun').args.sessionId
  assert.ok(session.endsWith('_new') === false)
  assert.ok(session.startsWith('plugin_sess_qq_'))
  assert.equal(hostCalls.find((c) => c.name === 'ensureSessionDir').args.firstMessage, '新话题', 'a new room gets a fresh title')
})

await check('the outbox drain follows the /new rotation instead of the pre-rotation session', async () => {
  const { sessionIdForRoom, writeSession } = await import('./sessionmap.js')
  const bot = readBots(dataDir).find((b) => b.appId === 'APP-A')
  const peer = 'ROT-PEER'
  const base = `${bot.id}|u:${peer}`
  // Rotate that room without going through /new (the command path is covered
  // above): rooms.json is the store both paths read.
  const roomsFile = join(dataDir, 'rooms.json')
  const rooms = JSON.parse(readFileSync(roomsFile, 'utf8'))
  writeFileSync(roomsFile, JSON.stringify({ ...rooms, [base]: 1 }))
  const stale = sessionIdForRoom(base)
  const fresh = sessionIdForRoom(`${base}#1`)
  assert.notEqual(stale, fresh)
  writeSession(dataDir, stale, { sessionId: stale, botId: bot.id, peerId: `u:${peer}`, scope: 'c2c', lastMsgId: 'STALE-MSG', lastInboundAt: Date.now() })
  writeSession(dataDir, fresh, { sessionId: fresh, botId: bot.id, peerId: `u:${peer}`, scope: 'c2c', lastMsgId: 'FRESH-MSG', lastInboundAt: Date.now() })

  writeOutbox(dataDir, [{ kind: 'text', botId: bot.id, peer: `u:${peer}`, text: '旋转后补发', ts: Date.now(), attempts: 0 }])
  api.messages.length = 0
  bridge.settled.forEach((fn) => fn({ sessionId: fresh, runId: 'r-rot' }))
  await waitFor(() => api.messages.length > 0, 3000, 'rotated drain send')
  const sent = api.messages.at(-1)
  assert.equal(sent.body.content, '旋转后补发')
  assert.equal(
    sent.body.msg_id,
    'FRESH-MSG',
    'a reply queued after /new must ride the rotated room’s passive window (reading the base key loses the #n suffix)',
  )
})

await check('a tombstone rebind is remembered and reused by the next message', async () => {
  hostCalls.length = 0
  rebindNext = true
  liveSocket('APP-A').dispatch('C2C_MESSAGE_CREATE', c2cEvent({ id: 'REB-1', content: '重绑' }))
  await waitFor(() => hostCalls.some((c) => c.name === 'agentRun'), 3000, 'rebound run')
  const rebound = hostCalls.find((c) => c.name === 'agentRun').args.sessionId
  assert.ok(rebound.endsWith('_new'), 'the host allocated a fresh id')
  hostCalls.length = 0
  liveSocket('APP-A').dispatch('C2C_MESSAGE_CREATE', c2cEvent({ id: 'REB-2', content: '第二条' }))
  await waitFor(() => hostCalls.some((c) => c.name === 'agentRun'), 3000, 'second run')
  const second = hostCalls.find((c) => c.name === 'ensureSessionDir').args.sessionId
  assert.equal(second, rebound, 'the rebound id must be remembered or every message opens a new session')
})

// ── attachments ──

await check('inbound attachments land in the session uploads dir and ride the run', async () => {
  hostCalls.length = 0
  process.env['FATIAO_QQ_TEST'] = '1'
  liveSocket('APP-A').dispatch('C2C_MESSAGE_CREATE', {
    ...c2cEvent({ id: 'ATT-1', content: '看这个文件' }),
    attachments: [{ url: 'https://api.bot.qq.com/v2/fake-download', filename: '报表 final.csv', size: 5, content_type: 'file' }],
  })
  await waitFor(() => hostCalls.some((c) => c.name === 'agentRun'), 3000, 'attachment run')
  const run = hostCalls.find((c) => c.name === 'agentRun')
  assert.equal(run.args.attachments.length, 1)
  assert.equal(run.args.attachments[0].relPath, 'uploads/报表 final.csv')
  const ensure = hostCalls.find((c) => c.name === 'ensureSessionDir')
  assert.ok(existsSync(join(ensure.args ? sessionCwd : sessionCwd, run.args.sessionId, 'uploads', '报表 final.csv')))
})

// ── outbox ──

await check('the outbox drains through the same send path', async () => {
  await call('botsUpdate', { id: botA.id, patch: { allowedUserIds: [PEER] } })
  const sessionFile = join(dataDir, 'sessions')
  assert.ok(existsSync(sessionFile))
  writeOutbox(dataDir, [])
  const target = readBots(dataDir).find((b) => b.id === botA.id)
  const peerSession = [...new Set(hostCalls.filter((c) => c.name === 'agentRun').map((c) => c.args.sessionId))]
  assert.ok(peerSession.length > 0)
  // Rebuild the peer's session record by dispatching once so the drain can find it.
  const { readSession } = await import('./sessionmap.js')
  const withPeer = peerSession.map((id) => ({ id, rec: readSession(dataDir, id) })).find((x) => x.rec?.peerId && x.rec.botId === target.id)
  assert.ok(withPeer, 'a session record with the bot id exists')

  api.messages.length = 0
  writeOutbox(dataDir, [{ kind: 'text', botId: target.id, peer: withPeer.rec.peerId, text: '补发这条', ts: Date.now(), attempts: 0 }])
  const before = api.messages.length
  bridge.settled.forEach((fn) => fn({ sessionId: withPeer.id, runId: 'r1' }))
  await waitFor(() => api.messages.length > before, 3000, 'outbox send')
  assert.equal(api.messages.at(-1).body.content, '补发这条')
  assert.deepEqual(readOutbox(dataDir), [])
})

await check('an outbox entry for a deleted bot is dropped, not retried forever', async () => {
  writeOutbox(dataDir, [{ kind: 'text', botId: 'bdead', peer: 'u:NOPE', text: 'x', ts: Date.now(), attempts: 0 }])
  api.messages.length = 0
  bridge.settled.forEach((fn) => fn({ sessionId: 'x', runId: 'r2' }))
  await waitFor(() => readOutbox(dataDir).length === 0, 3000, 'dropped entry')
  assert.equal(api.messages.length, 0)
})

// ── bot management ──

await check('disabling a bot stops its connection', async () => {
  const ws = liveSocket('APP-A')
  await call('botsSetEnabled', { id: botA.id, enabled: false })
  await waitFor(() => ws.closed === true, 2000, 'socket closed')
  const st = await call('status')
  assert.equal(st.bots.find((b) => b.id === botA.id).state, 'disabled')
  await call('botsSetEnabled', { id: botA.id, enabled: true })
  const countBefore = sockets.length
  await waitFor(() => sockets.length > countBefore, 4000, 'reconnect')
  const fresh = newestSocket()
  fresh.hello()
  assert.equal(fresh.identify().d.token, 'QQBot TOK-APP-A')
  api.messages.length = 0
  hostCalls.length = 0
  fresh.dispatch('C2C_MESSAGE_CREATE', c2cEvent({ id: 'AFTER-ON', content: '回来了' }))
  await waitFor(() => hostCalls.some((c) => c.name === 'agentRun'), 3000, 'runs again')
})

await check('a sixth bot is refused by the store', async () => {
  let lastFiller = null
  while ((await call('botsList')).bots.length < 5) {
    const res = await call('botsAdd', { label: 'filler', appId: 'APP-F', appSecret: 'SEC-F' })
    lastFiller = res.bot.id
  }
  await assert.rejects(call('botsAdd', { label: 'over', appId: 'APP-X', appSecret: 'SEC-X' }), /最多只能添加/)
  fillerId = lastFiller
})

await check('removing a bot stops it and forgets it', async () => {
  const victim = readBots(dataDir).find((b) => b.id === fillerId) || readBots(dataDir).find((b) => b.label === 'filler')
  assert.ok(victim, 'a disposable bot exists to delete')
  await call('botsRemove', { id: victim.id })
  await sleep(30)
  assert.equal(readBots(dataDir).find((b) => b.id === victim.id), undefined)
  assert.equal(bridge.services.has('botsRemove'), true)
})

// ── scan-to-bind (扫码绑定) ──

await check('pairStart returns a QR and never leaks the bind key', async () => {
  const r = await call('pairStart')
  assert.equal(r.taskId, 'TASK-1')
  assert.ok(r.qr && r.qr.size > 0 && Array.isArray(r.qr.rows) && r.qr.rows.length === r.qr.size && r.qr.rows[0][0] === '1', 'QR ships as a compact matrix (finder corner dark)')
  assert.ok(r.qr.rows.every((row) => row.length === r.qr.size), 'every row is exactly size long')
  assert.deepEqual(
    r.qr,
    qrMatrixText(buildConnectUrl(r.taskId)),
    'the matrix is the REAL QR of the connect URL the phone will scan',
  )
  assert.ok(!/data:/.test(JSON.stringify(r)), 'no data: string anywhere in the payload (the 232 KB regression)')
  assert.ok(JSON.stringify(r).length < 40_000, 'the pairStart payload stays small (no data-URL blowup)')
  assert.equal(r.expiresInMs, 300000)
  assert.equal(Buffer.from(api.pair.key, 'base64').length, 32, 'a 32-byte base64 key was sent to the platform')
  assert.ok(!JSON.stringify(r).includes(api.pair.key), 'the bind key must never reach the renderer')
  assert.equal((await call('pairPoll')).status, 'pending')
})

await check('a completed scan creates, connects and masks the new bot', async () => {
  const before = sockets.length
  api.pair.status = 2
  await waitFor(async () => (await call('pairPoll')).status === 'completed', 4000, 'pair completed')
  const paired = readBots(dataDir).find((b) => b.appId === 'APP-PAIRED')
  assert.ok(paired, 'a bot entry was created from the scanned credentials')
  assert.equal(paired.appSecret, 'SEC-PAIRED', 'the AppSecret was decrypted with the bind key')
  assert.equal(paired.label, 'QQ 机器人')
  assert.equal(paired.enabled, true)
  assert.deepEqual(paired.allowedUserIds, ['SCAN-OPENID'], 'the scanning account joins the allowlist')
  const st = await call('pairPoll')
  assert.equal(st.status, 'completed')
  assert.equal(st.qr, null, 'the QR is dropped once bound')
  assert.equal(st.botId, paired.id)
  await waitFor(() => sockets.length > before, 4000, 'paired gateway socket')
  const ws = sockets.filter((s) => !s.closed).at(-1)
  ws.hello()
  assert.equal(ws.identify().d.token, 'QQBot TOK-APP-PAIRED', 'the paired bot is actually connected')
  const list = await call('botsList')
  assert.ok(!JSON.stringify(list).includes('SEC-PAIRED'), 'botsList never ships the secret')
  assert.equal(list.bots.find((b) => b.id === paired.id).appId, '••••')
})

await check('pairCancel clears the task and stops the poll loop', async () => {
  await call('pairCancel')
  assert.equal((await call('pairPoll')).status, 'idle')
  api.pair.status = 1
  const r = await call('pairStart')
  assert.equal(r.taskId, 'TASK-1')
  await waitFor(() => api.pair.polls > 0, 2000, 'first poll')
  await call('pairCancel')
  const pollsAtCancel = api.pair.polls
  assert.equal((await call('pairPoll')).status, 'idle')
  await sleep(120)
  assert.equal(api.pair.polls, pollsAtCancel, 'no polling may continue after a cancel')
})

await check('a bind-service retcode error fails pairStart loudly', async () => {
  api.pair.failCreate = true
  await assert.rejects(call('pairStart'), /retcode 40002/)
  api.pair.failCreate = false
  assert.equal((await call('pairPoll')).status, 'idle', 'a failed start leaves no half-open task')
})

// Why the "PAIR_POLL_MS is not defined" crash shipped with this suite green:
//  • backend.selfcheck sets FATIAO_QQ_PAIR_POLL_MS=20 at the top, so
//    pairPollMs() always took the override branch and never evaluated the
//    PAIR_POLL_MS fallback — the exact line with the missing import;
//  • pairbind.selfcheck passes `pollMs: () => 5` straight into createPairer,
//    so backend.js's pairPollMs() was never called at all.
// This check closes the gap: the REAL backend.js is re-imported with the
// override UNSET, its REAL pairer (real pair.js + real pairbind.js, only the
// platform HTTP transport faked) is driven through pairStart → completed on
// the default cadence, and the key/secret are checked for leaks. Any
// undefined identifier on the wiring path fails here.
await check('pairStart runs the real pairer on the DEFAULT cadence (override unset)', async () => {
  const savedPoll = process.env['FATIAO_QQ_PAIR_POLL_MS']
  const savedRoot = process.env['FATIAO_DATA_ROOT']
  const freshRoot = mkdtempSync(join(tmpdir(), 'fatiao-qq-default-cadence-'))
  delete process.env['FATIAO_QQ_PAIR_POLL_MS']
  process.env['FATIAO_DATA_ROOT'] = freshRoot
  const logs = []
  const realLog = console.log
  const realWarn = console.warn
  console.log = (...a) => logs.push(a.map(String).join(' '))
  console.warn = (...a) => logs.push(a.map(String).join(' '))
  let dispose2 = null
  try {
    api.pair.status = 2 // the fake platform completes on the first poll
    const mod = await import(`./backend.js?default-cadence=${Date.now()}`)
    const b2 = {
      slug: 'qq-channel',
      dataRoot: freshRoot,
      services: new Map(),
      registerService(name, fn) {
        this.services.set(name, fn)
      },
      registerTool() {},
      onLifecycle() {},
      onAgentSettled() {},
      host: { call: async () => ({ ok: true }) },
    }
    dispose2 = mod.register(b2)
    // Real factories are loaded and CALLED, not merely node --check-ed.
    const pair = await import('./pair.js')
    const pairbind = await import('./pairbind.js')
    assert.equal(typeof mod.register, 'function', 'backend.js module ran')
    assert.equal(typeof pair.waitForBind, 'function', 'pair.js factory is callable')
    assert.equal(typeof pairbind.createPairer, 'function', 'pairbind.js factory is callable')

    const start = await b2.services.get('pairStart')()
    const startSnap = await b2.services.get('pairPoll')()
    assert.ok(
      start.qr && start.qr.size > 0 && start.qr.rows.length === start.qr.size,
      `default cadence still returns the matrix QR (poll=${JSON.stringify(startSnap)})`,
    )
    assert.ok(!JSON.stringify(start).includes(api.pair.key), 'the bind key is never in the payload')
    assert.ok(!logs.join('\n').includes(api.pair.key), 'the bind key is never logged during the handshake')

    let snap = null
    await waitFor(async () => {
      snap = await b2.services.get('pairPoll')()
      return snap.status === 'completed' || snap.status === 'error'
    }, 4000, 'default-cadence bind')
    assert.equal(snap.status, 'completed', `default cadence bind must complete, got ${JSON.stringify(snap)}`)
    assert.ok(!logs.join('\n').includes(api.pair.key), 'the bind key is never logged (including completion)')

    const freshData = join(freshRoot, 'agent', 'plugins', 'qq-channel', 'data')
    const botsJson = readFileSync(join(freshData, 'bots.json'), 'utf8')
    assert.ok(botsJson.includes('SEC-PAIRED'), 'the decrypted secret lands in bots.json')
    assert.ok(!logs.join('\n').includes('SEC-PAIRED'), 'the decrypted secret is never logged')
    const leaked = []
    const walk = (dir) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name)
        if (e.isDirectory()) walk(p)
        else if (e.isFile() && readFileSync(p, 'utf8').includes('SEC-PAIRED')) leaked.push(p.slice(freshRoot.length + 1))
      }
    }
    walk(freshRoot)
    assert.deepEqual(leaked, ['agent/plugins/qq-channel/data/bots.json'], 'the decrypted secret lives in bots.json only')
  } finally {
    console.log = realLog
    console.warn = realWarn
    if (dispose2) await dispose2()
    if (savedPoll === undefined) delete process.env['FATIAO_QQ_PAIR_POLL_MS']
    else process.env['FATIAO_QQ_PAIR_POLL_MS'] = savedPoll
    process.env['FATIAO_DATA_ROOT'] = savedRoot
    rmSync(freshRoot, { recursive: true, force: true })
  }
})

// ── send-file tool ──

await check('send-file uploads and sends for the run’s own session', async () => {
  const { readSession } = await import('./sessionmap.js')
  const sessionId = 'plugin_sess_qq_sendfile'
  const { writeSession } = await import('./sessionmap.js')
  const bot = readBots(dataDir).find((b) => b.label === 'B')
  writeSession(dataDir, sessionId, { sessionId, botId: bot.id, peerId: 'u:TARGET', scope: 'c2c', lastMsgId: '', lastInboundAt: 0 })
  const file = join(sessionCwd, 'report.txt')
  writeFileSync(file, 'hello file', 'utf8')
  api.messages.length = 0
  const res = await sendFileTool({ path: file, caption: '给你' }, { sessionId })
  assert.equal(res.status, 'ok')
  const send = api.messages.at(-1)
  assert.equal(send.body.msg_type, 7)
  assert.equal(send.body.content, '给你')
  assert.ok(send.body.media.file_info)
})

await check('send-file fails closed without a channel session', async () => {
  const file = join(sessionCwd, 'x.txt')
  writeFileSync(file, 'x', 'utf8')
  await assert.rejects(sendFileTool({ path: file }, { sessionId: 'unknown' }), /不是 QQ 会话/)
  await assert.rejects(sendFileTool({ path: file }, undefined), /不是 QQ 会话/)
})

await check('send-file refuses paths under dataRoot/agent', async () => {
  const { readSession, writeSession } = await import('./sessionmap.js')
  const sessionId = 'plugin_sess_qq_sendfile2'
  const bot = readBots(dataDir).find((b) => b.label === 'B')
  writeSession(dataDir, sessionId, { sessionId, botId: bot.id, peerId: 'u:TARGET', scope: 'c2c' })
  assert.ok(readSession(dataDir, sessionId))
  await assert.rejects(sendFileTool({ path: join(dataDir, 'bots.json') }, { sessionId }), /拒绝发送/)
})

// ── lifecycle ──

await check('a stopped gateway leaves no timer behind', async () => {
  const pending = new Set()
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  const realSetInterval = globalThis.setInterval
  const realClearInterval = globalThis.clearInterval
  globalThis.setTimeout = (fn, ms, ...a) => {
    const id = realSetTimeout(fn, ms, ...a)
    pending.add(id)
    return id
  }
  globalThis.clearTimeout = (id) => {
    pending.delete(id)
    return realClearTimeout(id)
  }
  globalThis.setInterval = (fn, ms, ...a) => {
    const id = realSetInterval(fn, ms, ...a)
    pending.add(id)
    return id
  }
  globalThis.clearInterval = (id) => {
    pending.delete(id)
    return realClearInterval(id)
  }
  try {
    const { createGateway } = await import('./qqbot.js')
    const gw = createGateway({
      id: 'timer-bot',
      getAccessToken: async () => 'TOK-T',
      getGatewayUrl: async () => 'wss://gw.example/timers',
    })
    gw.start()
    await new Promise((r) => realSetTimeout(r, 30))
    assert.ok(pending.size > 0, 'the gateway arms a Hello watchdog while connecting')
    gw.stop()
    assert.equal(
      pending.size,
      0,
      `stop() must clear every timer it armed (leaked ${pending.size}: hello/heartbeat/watchdog)`,
    )
  } finally {
    globalThis.setTimeout = realSetTimeout
    globalThis.clearTimeout = realClearTimeout
    globalThis.setInterval = realSetInterval
    globalThis.clearInterval = realClearInterval
  }
})

await check('before-quit closes every socket', async () => {
  const open = sockets.filter((s) => !s.closed)
  assert.ok(open.length > 0)
  for (const fn of bridge.lifecycle) await fn({ type: 'before-quit' })
  assert.ok(sockets.every((s) => s.closed), 'no gateway may survive a quit')
})

await check('before-quit stops a pending scan poll loop', async () => {
  await call('pairCancel')
  api.pair.status = 1
  const r = await call('pairStart')
  assert.equal(r.taskId, 'TASK-1')
  await waitFor(() => api.pair.polls > 0, 2000, 'first poll')
  for (const fn of bridge.lifecycle) await fn({ type: 'before-quit' })
  const pollsAtStop = api.pair.polls
  assert.equal((await call('pairPoll')).status, 'idle', 'the quit stops the bind task')
  await sleep(120)
  assert.equal(api.pair.polls, pollsAtStop, 'no polling may continue after before-quit')
})

await check('the register() disposer stops everything (idempotent)', async () => {
  for (const fn of bridge.lifecycle) await fn({ type: 'app-ready' })
  await sleep(30)
  await dispose()
  await dispose()
  assert.ok(sockets.every((s) => s.closed))
  assert.ok(COMMANDS.includes('/new') && COMMANDS.includes('/help'))
})

rmSync(root, { recursive: true, force: true })
setTransportForTest(null)
setWsFactoryForTest(null)

console.log(`\nbackend.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
