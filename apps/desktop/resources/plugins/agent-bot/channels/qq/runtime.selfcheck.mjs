// runtime.selfcheck.mjs — offline end-to-end for the QQ channel runtime (ported
// from the standalone pack's backend.selfcheck).
//
// The harness changed with the adapter shape: the host bridge stub became the
// pack's `deps` object (createChannelDeps + a stub hostCall), the runtime comes
// from createRuntime(deps), and session records live in the pack-level context
// registry. The assertions themselves are the ported originals.
//
// Pure node: no Electron, no network. http.js gets a scripted fake OpenAPI, the
// gateway gets a fake WebSocket constructor, and the hostCall stub records the
// traffic and hands back a fake session dir. A temp dataRoot holds the pack
// config, agents/bindings and the channel's data dir.
//
// Asserted:
//   • one gateway connection per enabled bot, Identify carries `QQBot <token>`
//     with GROUP_AND_C2C_EVENT and shard [0,1]
//   • inbound c2c/group messages → ensureSessionDir(firstMessage) + agentRun
//     (goal / attachments / permissionMode auto), routed to the bot's OWN agent
//   • duplicate msg_id runs once; allowlist is fail-closed; /commands answered by
//     the pack; sticky session ids survive a tombstone rebind
//   • GROUP_MESSAGE_CREATE only in groupPolicy 'all'
//   • outbox drains the replies the extension could not send
//   • botsList masks secrets; the 6th bot is refused; disabling stops the socket
//   • start()/stop() idempotence closes every socket

import assert from 'node:assert/strict'
import { createCipheriv, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { addAgent } from '../../agents.js'
import { bind } from '../../bindings.js'
import { createChannelDeps, readEventRing } from '../registry.js'
import { createRuntime } from './index.js'
import { COMMANDS } from './commands.js'
import { setTransportForTest } from './http.js'
import { buildConnectUrl } from './pair.js'
import { qrMatrixText } from '../../qr.js'
import { setWsFactoryForTest } from './qqbot.js'
import { clearTokenCache } from './openapi.js'
import { writeOutbox, readOutbox } from './outbox.js'
import { readSession } from './sessionmap.js'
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

// ── temp dataRoot ──

const root = mkdtempSync(join(tmpdir(), 'fatiao-qq-runtime-'))
process.env['FATIAO_DATA_ROOT'] = root
// Scan-to-bind polls every 2s in production; the offline loop must not sit
// through that per round.
process.env['FATIAO_QQ_PAIR_POLL_MS'] = '20'
const packDir = join(root, 'agent', 'plugins', 'agent-bot')
const packData = join(packDir, 'data')
const dataDir = join(packData, 'channels', 'qq')
const sessionCwd = join(root, 'session-cwd')
mkdirSync(dataDir, { recursive: true })
mkdirSync(sessionCwd, { recursive: true })
// pack-level gateway config + this channel's own config
writeFileSync(join(packDir, 'config.json'), JSON.stringify({ enabled: true }, null, 2))
writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ enabled: true, baseUrl: 'https://api.bot.qq.com' }, null, 2))
const agentA = addAgent(packData, { name: '助手 A', replyProgress: 'chat' })
const agentB = addAgent(packData, { name: '助手 B', replyProgress: 'verbose' })

// ── fake OpenAPI ──

const api = { requests: [], messages: [], gatewayFetches: 0, pair: { key: '', polls: 0, status: 1, failCreate: false, userOpenid: 'SCAN-OPENID' } }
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
            user_openid: api.pair.userOpenid,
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

// ── stub hostCall + deps/runtime ──

const hostCalls = []
let rebindNext = false
let runFailNext = false
const hostCall = async (name, args) => {
  hostCalls.push({ name, args })
  if (name === 'ensureSessionDir') {
    const wanted = String(args?.sessionId || '')
    const id = rebindNext ? `${wanted}_new` : wanted
    rebindNext = false
    const abs = join(sessionCwd, id)
    mkdirSync(abs, { recursive: true })
    return { sessionId: id, relativeDir: `20260101/x/${id}`, absolutePath: abs }
  }
  if (name === 'agentRun') {
    if (runFailNext) {
      runFailNext = false
      return { ok: false, message: '模型不可用' }
    }
    return { ok: true, value: { sessionId: args.sessionId } }
  }
  if (name === 'agentCancel') return { ok: true, value: { alreadyIdle: false } }
  return { ok: true }
}

const deps = createChannelDeps({
  dataRoot: root,
  packDir,
  hostCall,
  hostRequire: async () => ({ shell: { openExternal: async () => {} } }),
  log: () => {},
  warn: () => {},
})

// Lane F: capture the titler target the pipeline passes as ensureSession's 3rd
// arg (the target is titler-only, so it never reaches hostCall).
const ensureTargets = []
const nativeEnsure = deps.ensureSession
deps.ensureSession = (sessionId, firstMessage, target) => {
  ensureTargets.push({ sessionId, firstMessage, target })
  return nativeEnsure(sessionId, firstMessage, target)
}

const runtime = createRuntime(deps)
runtime.start()
await new Promise((r) => setTimeout(r, 50))

const call = (name, args) => runtime.service(name, args)
const sendFileTool = (args, ctx) => runtime.tools['send-file'](args, ctx)
const runsFor = (sessionId) => hostCalls.filter((c) => c.name === 'agentRun' && c.args.sessionId === sessionId)
const bindBot = (agent, botId) => bind(packData, { agentId: agent.id, channel: 'qq', botId })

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

const SERVICE_NAMES = [
  'status', 'config', 'globalGet', 'globalSet', 'openPlatform',
  'pairStart', 'pairPoll', 'pairCancel', 'sync', 'drainOutbox',
  'botsList', 'botsAdd', 'botsUpdate', 'botsRemove', 'botsSetEnabled', 'botsReconnect', 'botsAllowPeer',
]

await check('createRuntime() wires services, the send-file tool and the lifecycle', () => {
  const src = readFileSync(new URL('./index.js', import.meta.url), 'utf8')
  for (const name of SERVICE_NAMES) {
    assert.ok(new RegExp(`\\n\\s*${name}:`).test(src), `missing service ${name}`)
  }
  assert.equal(typeof runtime.tools['send-file'], 'function')
  assert.equal(typeof runtime.start, 'function')
  assert.equal(typeof runtime.stop, 'function')
  assert.equal(typeof runtime.status, 'function')
  assert.equal(typeof runtime.agentIdForBot, 'function')
  assert.equal(typeof runtime.hooks.beforeAgentStart, 'function')
  assert.equal(typeof runtime.hooks.agentSettled, 'function')
  assert.throws(() => runtime.service('nope'), /unknown channel method/)
})

await check('every PORT A service name passes the host method gate', () => {
  // The pack UI reaches these through `channelCall`, which the pack core
  // registers with the HOST gate:
  //   /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/   — dots are REJECTED by hostBridge.
  // A dotted channel method would work in this stub and fail in the app.
  const HOST_METHOD_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/
  assert.ok(SERVICE_NAMES.length >= 11, 'all services are present')
  for (const name of SERVICE_NAMES) {
    assert.ok(HOST_METHOD_RE.test(name), `hostBridge would reject: ${name}`)
  }
})

await check('adding a bot opens exactly one gateway with a correct Identify', async () => {
  const before = sockets.length
  const added = await call('botsAdd', { label: 'A', appId: 'APP-A', appSecret: 'SEC-A' })
  bindBot(agentA, added.bot.id)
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
  const added = await call('botsAdd', { label: 'B', appId: 'APP-B', appSecret: 'SEC-B' })
  bindBot(agentB, added.bot.id)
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
  assert.ok(ensure.args.sessionId.startsWith('plugin_sess_bot_'))
  assert.equal(ensure.args.firstMessage, '你好')
  assert.deepEqual(ensure.args.permissionMode, { approvals: 'auto' })
  const target = ensureTargets.find((e) => e.sessionId === ensure.args.sessionId).target
  assert.equal(target.botId, botA.id, 'target carries this bot id')
  assert.equal(target.channel, 'qq', 'target carries the channel id')
  assert.equal(target.agent.id, agentA.id, 'target carries the bound agent')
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
  const drop = readEventRing(packDir).filter((e) => e.kind === 'dropped' && e.reason === 'not-allowed').at(-1)
  assert.ok(drop, 'the drop is on the diagnostics ring (short code)')
  assert.equal(drop.detail, `sender ${PEER} is not in the bot allowlist`, 'the raw fact is in detail')
  assert.equal(drop.senderId, PEER, 'the denied peer rides along')
  assert.equal(typeof drop.at, 'number', 'every ring entry carries `at`')
})

await check('allowPeer lets that sender through on the next message', async () => {
  await call('botsAllowPeer', { id: botA.id })
  const bots = await call('botsList')
  assert.ok(!JSON.stringify(bots).includes('SEC-A'), 'the list never ships the secret')
  assert.ok(bots.bots[0].appSecret.includes('•'))
  hostCalls.length = 0
  liveSocket('APP-A').dispatch('C2C_MESSAGE_CREATE', c2cEvent({ id: 'MSG-4', content: '现在可以了' }))
  await waitFor(() => hostCalls.some((c) => c.name === 'agentRun'), 3000, 'allowed run')
  assert.equal(hostCalls.find((c) => c.name === 'ensureSessionDir').args.sessionId.startsWith('plugin_sess_bot_'), true)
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
  assert.ok(run.args.sessionId.startsWith('plugin_sess_bot_'))
  const ensure = hostCalls.find((c) => c.name === 'ensureSessionDir')
  assert.equal(ensure.args.firstMessage, '群里问一下')
})

await check('GROUP_MESSAGE_CREATE is ignored unless groupPolicy is all', async () => {
  hostCalls.length = 0
  liveSocket('APP-B').dispatch('GROUP_MESSAGE_CREATE', groupEvent({ id: 'GMSG-2', content: '全量消息' }))
  await sleep(60)
  assert.equal(hostCalls.filter((c) => c.name === 'agentRun').length, 0, 'mention policy')
  const gp = readEventRing(packDir).filter((e) => e.kind === 'dropped' && e.reason === 'group-policy').at(-1)
  assert.ok(gp, 'the group-policy drop is on the ring with its own code')
  assert.match(gp.detail, /group policy/, 'the policy text is in detail')
  const st = await call('status')
  assert.equal(
    st.bots.find((b) => b.id === botB.id).denied,
    null,
    'a group-policy drop must NOT look like a person to allow (noteDenied is allowlist-only)',
  )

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

await check('an unbound bot drops the message and reports unbound-bot', async () => {
  hostCalls.length = 0
  const before = sockets.length
  const added = await call('botsAdd', { label: 'unbound', appId: 'APP-UB', appSecret: 'SEC-UB', dmPolicy: 'open' })
  await waitFor(() => sockets.length > before, 3000, 'unbound socket')
  const ws = sockets.filter((s) => !s.closed).at(-1)
  ws.hello()
  assert.equal(ws.identify().d.token, 'QQBot TOK-APP-UB')
  hostCalls.length = 0
  ws.dispatch('C2C_MESSAGE_CREATE', c2cEvent({ id: 'MSG-UB', content: '没人管我' }))
  await sleep(80)
  assert.equal(hostCalls.filter((c) => c.name === 'agentRun').length, 0, 'no run without a bound agent')
  const drop = readEventRing(packDir).filter((e) => e.kind === 'dropped' && e.reason === 'unbound-bot').at(-1)
  assert.ok(drop, 'unbound-bot reported')
  assert.match(drop.detail, /not bound to any agent/, 'the routing fact is in detail')
  assert.equal(typeof drop.at, 'number', 'timestamped')
  await call('botsRemove', { id: added.bot.id })
})

await check('a failed run is reported as run-failed with the raw error', async () => {
  await call('botsUpdate', { id: botA.id, patch: { dmPolicy: 'open' } })
  hostCalls.length = 0
  runFailNext = true
  liveSocket('APP-A').dispatch('C2C_MESSAGE_CREATE', c2cEvent({ id: 'MSG-FAIL', content: '跑一下' }))
  await waitFor(() => readEventRing(packDir).some((e) => e.kind === 'dropped' && e.reason === 'run-failed'), 3000, 'run-failed ring entry')
  const drop = readEventRing(packDir).filter((e) => e.kind === 'dropped' && e.reason === 'run-failed').at(-1)
  assert.match(drop.detail, /模型不可用/, 'the host error is in detail')
  assert.equal(typeof drop.at, 'number', 'timestamped')
})

await check('channel-off and bot-disabled are reported with short codes', async () => {
  // channel off while the socket is still live (the real race; sync is not called).
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ enabled: false, baseUrl: 'https://api.bot.qq.com' }, null, 2))
  const sock = liveSocket('APP-A')
  const beforeOff = readEventRing(packDir).filter((e) => e.reason === 'channel-off').length
  sock.dispatch('C2C_MESSAGE_CREATE', c2cEvent({ id: 'MSG-OFF', content: '关掉试试' }))
  await waitFor(() => readEventRing(packDir).filter((e) => e.reason === 'channel-off').length === beforeOff + 1, 3000, 'channel-off ring')
  const off = readEventRing(packDir).filter((e) => e.reason === 'channel-off').at(-1)
  assert.match(off.detail, /switch is off/, 'the switch is named in detail')
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ enabled: true, baseUrl: 'https://api.bot.qq.com' }, null, 2))
  await call('sync', {})

  // bot disabled in the store while the gateway socket is still up.
  const botsNow = readBots(dataDir)
  writeFileSync(join(dataDir, 'bots.json'), JSON.stringify(botsNow.map((b) => (b.id === botA.id ? { ...b, enabled: false } : b)), null, 2))
  const beforeBot = readEventRing(packDir).filter((e) => e.reason === 'bot-disabled').length
  liveSocket('APP-A').dispatch('C2C_MESSAGE_CREATE', c2cEvent({ id: 'MSG-BOTOFF', content: '被停用' }))
  await waitFor(() => readEventRing(packDir).filter((e) => e.reason === 'bot-disabled').length === beforeBot + 1, 3000, 'bot-disabled ring')
  const off2 = readEventRing(packDir).filter((e) => e.reason === 'bot-disabled').at(-1)
  assert.match(off2.detail, /disabled/, 'the bot state is named in detail')
  writeFileSync(join(dataDir, 'bots.json'), JSON.stringify(readBots(dataDir).map((b) => (b.id === botA.id ? { ...b, enabled: true } : b)), null, 2))
  await call('sync', {})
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
  assert.ok(cancel.args.sessionId.startsWith('plugin_sess_bot_'))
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
  assert.ok(session.startsWith('plugin_sess_bot_'))
  assert.equal(hostCalls.find((c) => c.name === 'ensureSessionDir').args.firstMessage, '新话题', 'a new room gets a fresh title')
})

await check('the outbox drain uses the entry’s own session (post-/new rotation), not a guessed room', async () => {
  const { writeSession } = await import('./sessionmap.js')
  const bot = readBots(dataDir).find((b) => b.appId === 'APP-A')
  const peer = 'ROT-PEER'
  const base = deps.roomKeyFor(agentA.id, 'qq', bot.id, `u:${peer}`)
  const stale = deps.sessionIdFor(base, 'qq')
  // Rotate that room without going through /new (the command path is covered
  // above): the pack core owns rooms.json, the rotation is the same store.
  const fresh = deps.rotateRoom(base, 'qq')
  assert.notEqual(stale, fresh)
  writeSession(dataDir, stale, { sessionId: stale, botId: bot.id, peerId: `u:${peer}`, scope: 'c2c', lastMsgId: 'STALE-MSG', lastInboundAt: Date.now() })
  writeSession(dataDir, fresh, { sessionId: fresh, botId: bot.id, peerId: `u:${peer}`, scope: 'c2c', lastMsgId: 'FRESH-MSG', lastInboundAt: Date.now() })

  writeOutbox(dataDir, [
    { kind: 'text', botId: bot.id, peer: `u:${peer}`, sessionId: fresh, text: '旋转后补发', ts: Date.now(), attempts: 0 },
    { kind: 'text', botId: bot.id, peer: `u:${peer}`, sessionId: stale, text: '旧会话补发', ts: Date.now() + 1, attempts: 0 },
  ])
  api.messages.length = 0
  await runtime.hooks.agentSettled({ api: { cwd: sessionCwd }, session: { sessionId: fresh }, event: {} })
  await waitFor(() => api.messages.length >= 2, 3000, 'rotated drain send')
  const freshSend = api.messages.find((m) => m.body.content === '旋转后补发')
  const staleSend = api.messages.find((m) => m.body.content === '旧会话补发')
  assert.ok(freshSend && staleSend, 'both entries must go out')
  assert.equal(
    freshSend.body.msg_id,
    'FRESH-MSG',
    'a reply queued after /new must ride the rotated room’s passive window (reading the base key loses the #n suffix)',
  )
  assert.equal(staleSend.body.msg_id, 'STALE-MSG', 'an entry from another session keeps ITS own passive window')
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
  writeOutbox(dataDir, [{ kind: 'text', botId: target.id, peer: withPeer.rec.peerId, sessionId: withPeer.id, text: '补发这条', ts: Date.now(), attempts: 0 }])
  const before = api.messages.length
  await runtime.hooks.agentSettled({ api: { cwd: sessionCwd }, session: { sessionId: withPeer.id }, event: {} })
  await waitFor(() => api.messages.length > before, 3000, 'outbox send')
  assert.equal(api.messages.at(-1).body.content, '补发这条')
  assert.deepEqual(readOutbox(dataDir), [])
})

await check('an outbox entry for a deleted bot is dropped, not retried forever', async () => {
  writeOutbox(dataDir, [{ kind: 'text', botId: 'bdead', peer: 'u:NOPE', text: 'x', ts: Date.now(), attempts: 0 }])
  api.messages.length = 0
  await runtime.hooks.agentSettled({ api: { cwd: sessionCwd }, session: { sessionId: 'plugin_sess_bot_none' }, event: {} })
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

await check('accounts beyond the old cap of five are all accepted (no cap)', async () => {
  let lastFiller = null
  while ((await call('botsList')).bots.length < 9) {
    const res = await call('botsAdd', { label: 'filler', appId: 'APP-F', appSecret: 'SEC-F' })
    lastFiller = res.bot.id
  }
  assert.ok(lastFiller, 'every account beyond the old cap is accepted')
  assert.equal((await call('botsList')).bots.length, 9, 'the list grew past the old cap')
  assert.equal((await call('status')).maxBots, 0, 'no cap is reported (0 = unlimited)')
  // per-item validation still fails closed on an unknown id
  await assert.rejects(call('botsRemove', { id: 'no-such-bot' }), /找不到机器人/, 'an unknown id is still refused')
  fillerId = lastFiller
})

await check('removing a bot stops it and forgets it', async () => {
  const victim = readBots(dataDir).find((b) => b.id === fillerId) || readBots(dataDir).find((b) => b.label === 'filler')
  assert.ok(victim, 'a disposable bot exists to delete')
  await call('botsRemove', { id: victim.id })
  await sleep(30)
  assert.equal(readBots(dataDir).find((b) => b.id === victim.id), undefined)
  assert.ok(SERVICE_NAMES.includes('botsRemove'), 'the service stays wired after a remove')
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

await check('a scan with a known shell id adopts that record (no orphan bot)', async () => {
  // channelSet binds botId = agentId and writes an empty shell; the page's scan
  // must fill THAT record so the binding keeps resolving (v4). Reuse the bot
  // the previous check paired so the 5-bot cap is not in the way.
  const existing = readBots(dataDir).find((b) => b.appId === 'APP-PAIRED')
  assert.ok(existing, 'the completed-scan bot is present')
  updateBot(dataDir, existing.id, { appId: '', appSecret: '', enabled: false })
  const before = readBots(dataDir).length
  api.pair.status = 1
  await call('pairStart', { botId: existing.id })
  assert.equal((await call('pairPoll')).status, 'pending')
  api.pair.status = 2
  await waitFor(async () => (await call('pairPoll')).status === 'completed', 4000, 'adopted pair completed')
  const bots = readBots(dataDir)
  assert.equal(bots.length, before, 'adoption must not add a second record')
  const adopted = bots.find((b) => b.id === existing.id)
  assert.equal(adopted.appId, 'APP-PAIRED', 'credentials landed on the bound shell id')
  assert.equal(adopted.appSecret, 'SEC-PAIRED')
  assert.equal(adopted.enabled, true, 'adoption enables the bot')
  assert.equal((await call('pairPoll')).botId, existing.id)
})

await check('a re-scan APPENDS the new scanner and never wipes the allowlist', async () => {
  const existing = readBots(dataDir).find((b) => b.appId === 'APP-PAIRED')
  assert.ok(existing, 'the adopted bot is present')
  // Peers already allowed (by hand or an earlier scan) must survive a re-scan.
  updateBot(dataDir, existing.id, { appId: '', appSecret: '', enabled: false, allowedUserIds: ['MANUAL-1', 'SCAN-OPENID'] })
  api.pair.userOpenid = 'NEW-SCANNER'
  api.pair.status = 1
  await call('pairStart', { botId: existing.id })
  api.pair.status = 2
  await waitFor(async () => (await call('pairPoll')).status === 'completed', 4000, 'append pair completed')
  const appended = readBots(dataDir).find((b) => b.id === existing.id)
  assert.deepEqual(appended.allowedUserIds, ['MANUAL-1', 'SCAN-OPENID', 'NEW-SCANNER'], 'the new scanner is appended; existing peers are kept')
  // An answer with no open_id must keep the list untouched, not clear it.
  updateBot(dataDir, existing.id, { appId: '', appSecret: '', enabled: false })
  api.pair.userOpenid = ''
  api.pair.status = 1
  await call('pairStart', { botId: existing.id })
  api.pair.status = 2
  await waitFor(async () => (await call('pairPoll')).status === 'completed', 4000, 'blank-scanner pair completed')
  const kept = readBots(dataDir).find((b) => b.id === existing.id)
  assert.deepEqual(kept.allowedUserIds, ['MANUAL-1', 'SCAN-OPENID', 'NEW-SCANNER'], 'a missing open_id keeps the allowlist untouched')
  api.pair.userOpenid = 'SCAN-OPENID'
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

// Why the old "PAIR_POLL_MS is not defined" crash shipped with this suite green:
//  • the suite sets FATIAO_QQ_PAIR_POLL_MS=20 at the top, so pairPollMs() always
//    took the override branch and never evaluated the PAIR_POLL_MS fallback —
//    the exact line with the missing import;
//  • pairbind.selfcheck passes `pollMs: () => 5` straight into createPairer, so
//    index.js's pairPollMs() was never called at all.
// This check closes the gap: the REAL index.js is re-imported with the override
// UNSET, its REAL pairer (real pair.js + real pairbind.js, only the platform
// HTTP transport faked) is driven through pairStart → completed on the default
// cadence, and the key/secret are checked for leaks. Any undefined identifier
// on the wiring path fails here.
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
  const freshPackDir = join(freshRoot, 'agent', 'plugins', 'agent-bot')
  const freshData = join(freshPackDir, 'data', 'channels', 'qq')
  mkdirSync(freshData, { recursive: true })
  writeFileSync(join(freshData, 'config.json'), JSON.stringify({ enabled: true, baseUrl: 'https://api.bot.qq.com' }))
  let rt2 = null
  try {
    api.pair.status = 2 // the fake platform completes on the first poll
    const mod = await import(`./index.js?default-cadence=${Date.now()}`)
    // Real factories are loaded and CALLED, not merely node --check-ed.
    const pair = await import('./pair.js')
    const pairbind = await import('./pairbind.js')
    assert.equal(typeof mod.createRuntime, 'function', 'index.js module ran')
    assert.equal(typeof pair.waitForBind, 'function', 'pair.js factory is callable')
    assert.equal(typeof pairbind.createPairer, 'function', 'pairbind.js factory is callable')

    rt2 = mod.createRuntime(
      createChannelDeps({
        dataRoot: freshRoot,
        packDir: freshPackDir,
        hostCall: async () => ({ ok: true }),
        hostRequire: async () => ({ shell: { openExternal: async () => {} } }),
        log: () => {},
        warn: () => {},
      }),
    )
    rt2.start()
    const start = await rt2.service('pairStart')
    const startSnap = await rt2.service('pairPoll')
    assert.ok(
      start.qr && start.qr.size > 0 && start.qr.rows.length === start.qr.size,
      `default cadence still returns the matrix QR (poll=${JSON.stringify(startSnap)})`,
    )
    assert.ok(!JSON.stringify(start).includes(api.pair.key), 'the bind key is never in the payload')
    assert.ok(!logs.join('\n').includes(api.pair.key), 'the bind key is never logged during the handshake')

    let snap = null
    await waitFor(async () => {
      snap = await rt2.service('pairPoll')
      return snap.status === 'completed' || snap.status === 'error'
    }, 4000, 'default-cadence bind')
    assert.equal(snap.status, 'completed', `default cadence bind must complete, got ${JSON.stringify(snap)}`)
    assert.ok(!logs.join('\n').includes(api.pair.key), 'the bind key is never logged (including completion)')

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
    assert.deepEqual(leaked, ['agent/plugins/agent-bot/data/channels/qq/bots.json'], 'the decrypted secret lives in bots.json only')
  } finally {
    console.log = realLog
    console.warn = realWarn
    if (rt2) await rt2.stop()
    if (savedPoll === undefined) delete process.env['FATIAO_QQ_PAIR_POLL_MS']
    else process.env['FATIAO_QQ_PAIR_POLL_MS'] = savedPoll
    process.env['FATIAO_DATA_ROOT'] = savedRoot
    rmSync(freshRoot, { recursive: true, force: true })
  }
})

// ── send-file tool ──

await check('send-file uploads and sends for the run’s own session', async () => {
  const { readSession } = await import('./sessionmap.js')
  const sessionId = 'plugin_sess_bot_sendfile'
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
  const sessionId = 'plugin_sess_bot_sendfile2'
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

await check('stop() closes every socket (before-quit path)', async () => {
  const open = sockets.filter((s) => !s.closed)
  assert.ok(open.length > 0)
  await runtime.stop()
  assert.ok(sockets.every((s) => s.closed), 'no gateway may survive a quit')
})

await check('stop() stops a pending scan poll loop', async () => {
  await call('pairCancel')
  api.pair.status = 1
  const r = await call('pairStart')
  assert.equal(r.taskId, 'TASK-1')
  await waitFor(() => api.pair.polls > 0, 2000, 'first poll')
  await runtime.stop()
  const pollsAtStop = api.pair.polls
  assert.equal((await call('pairPoll')).status, 'idle', 'the stop stops the bind task')
  await sleep(120)
  assert.equal(api.pair.polls, pollsAtStop, 'no polling may continue after stop')
})

await check('start()/stop() are idempotent and restartable', async () => {
  runtime.start()
  await sleep(30)
  const before = sockets.length
  await runtime.stop()
  await runtime.stop()
  assert.ok(sockets.every((s) => s.closed))
  runtime.start()
  await waitFor(() => sockets.length > before, 4000, 'restarted socket')
  for (const s of sockets.filter((s) => !s.closed)) s.hello()
  const restarted = sockets.find((s) => !s.closed && s.identify()?.d?.token === 'QQBot TOK-APP-A')
  assert.ok(restarted, 'the restarted runtime reconnects the enabled bots (not only the paired one)')
  assert.ok(COMMANDS.includes('/new') && COMMANDS.includes('/help'))
})

rmSync(root, { recursive: true, force: true })
setTransportForTest(null)
setWsFactoryForTest(null)

console.log(`\nruntime.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
