// channels/feishu/runtime.selfcheck.mjs — offline end-to-end for the Feishu /
// Lark channel runtime (ported from the standalone pack's backend.selfcheck +
// integration.selfcheck).
//
// The harness changed with the adapter shape: the host bridge stub became the
// pack's `deps` object (channels/registry.js#createChannelDeps + a stub hostCall)
// and the runtime comes from createRuntime(deps). The assertions themselves are
// the ported originals plus the routing rules the plan froze:
//   * an inbound message resolves bot → AGENT → sessionId + the agent's skillPaths
//   * 过程消息 / persona never come from the bot record (bots have no persona)
//   * every drop is reported to the diagnostics ring instead of being silent
//   * the post-create self-check records the platform's raw answer
//
// Pure node: no Electron, no network. http.js gets a fake platform transport and
// lark.js a fake WebSocket + sleep, so frames are driven by hand.
//
// Asserted invariants:
//   - one long connection per ENABLED bot, handshake carries that bot's appId
//   - a brand=lark bot dials the Lark hosts for token, WS endpoint and send
//   - event → ACK echoes the message id with {"code":200} BEFORE the run
//   - dedupe by event_id and by message_id, persisted across a reload
//   - allowlist is fail-closed (open policy allows); self messages ignored
//   - group policy: mention required by default, @-placeholder stripped
//   - ensureSessionDir gets firstMessage only on the first message
//   - a rebound (tombstoned) session id is remembered and reused afterwards
//   - slash commands answer in the pack (and /new rotates the session)
//   - media lands in <session>/uploads and rides agentRun as an attachment
//   - the same chat under two bots is two sessions, with per-bot credentials
//   - outbox drains; rate limits do not count as attempts
//   - disable/remove stops just that bot; the 6th bot is refused
//   - drop diagnostics carry a reason (unbound bot / not allowed / group policy)
//   - the scan-to-create flow adds the bot AND records the setup self-check
//   - send-file resolves the bot/chat from the session and refuses agent paths

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setTransportForTest } from './http.js'
import { setSleepForTest, setWsFactoryForTest } from './lark.js'
import { createRuntime } from './index.js'
import { senderAllowed } from './inbound.js'
import { decodeFrame, encodeFrame, headerValue, HEADER_MESSAGE_ID, HEADER_TYPE } from './proto.js'
import { enqueueOutbox, readOutbox, writeOutbox } from './outbox.js'
import { botsFile, getBot, listBots } from './bots.js'
import { readSession } from './sessionmap.js'
import { addAgent } from '../../agents.js'
import { bind } from '../../bindings.js'
import { createChannelDeps } from '../registry.js'
import { roomKeyFor } from '../../sessionmap-core.js'
import { ensureAgentSkill } from '../../skillpaths.js'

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
    if (process.env.FEISHU_DEBUG) console.error(e && e.stack)
  }
}

const eq = (actual, expected, label) =>
  assert.deepEqual(actual, expected, `${label}: ${JSON.stringify(actual)} !== ${JSON.stringify(expected)}`)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(cond, label, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await cond()) return
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label || 'condition'}`)
    await sleep(15)
  }
}

// ── temp dataRoot + config ──

const root = mkdtempSync(join(tmpdir(), 'fatiao-feishu-rt-'))
process.env['FATIAO_DATA_ROOT'] = root
const packDir = join(root, 'agent', 'plugins', 'agent-bot')
const packData = join(packDir, 'data')
const dataDir = join(packData, 'channels', 'feishu')
const packConfigFile = join(packDir, 'config.json')
const channelConfigFile = join(dataDir, 'config.json')
mkdirSync(dataDir, { recursive: true })

const writePackConfig = (cfg) => writeFileSync(packConfigFile, JSON.stringify(cfg, null, 2), 'utf8')
const writeChannelConfig = (cfg) => writeFileSync(channelConfigFile, JSON.stringify(cfg, null, 2), 'utf8')
writePackConfig({ enabled: true })
writeChannelConfig({ enabled: true })

const writeBots = (bots) => writeFileSync(join(dataDir, 'bots.json'), JSON.stringify({ version: 1, bots }, null, 2), 'utf8')

const agentA = addAgent(packData, { name: '飞书助手', persona: '你是小飞。', replyProgress: 'chat' })
const agentB = addAgent(packData, { name: '第二个助手', persona: '你是小C。', replyProgress: 'off' })

const BOT_A = {
  id: 'bot-a',
  label: '机器人A',
  enabled: true,
  brand: 'feishu',
  secret: { appId: 'cli_a', appSecret: 'secret-a' },
  dmPolicy: 'allowlist',
  allowedUserIds: ['ou_allowed'],
  groupPolicy: 'mention',
  chunkChars: 4000,
  chunkDelayMs: 1200,
  maxFileMB: 25,
  createdAt: 1,
}
const BOT_B = {
  id: 'bot-b',
  label: '机器人B',
  enabled: true,
  brand: 'lark',
  secret: { appId: 'cli_b', appSecret: 'secret-b' },
  dmPolicy: 'open',
  allowedUserIds: [],
  groupPolicy: 'mention',
  chunkChars: 4000,
  chunkDelayMs: 1200,
  maxFileMB: 25,
  createdAt: 2,
}
writeBots([BOT_A, BOT_B])
bind(packData, { agentId: agentA.id, channel: 'feishu', botId: 'bot-a' })
bind(packData, { agentId: agentB.id, channel: 'feishu', botId: 'bot-b' })

// ── host stub (the only thing stubbed about the host) ──

const host = {
  calls: [],
  ensured: [],
  runs: [],
  cancels: [],
  inboundEvents: [],
  sessionDir: (sessionId) => join(root, 'sessions', sessionId),
  runFail: false,
}

const deps = createChannelDeps({
  dataRoot: root,
  packDir,
  hostCall: async (name, args) => {
    host.calls.push({ name, args })
    if (name === 'ensureSessionDir') {
      host.ensured.push(args)
      return { sessionId: args.sessionId, absolutePath: host.sessionDir(args.sessionId), relativeDir: `x/${args.sessionId}` }
    }
    if (name === 'agentRun') {
      host.runs.push(args)
      if (host.runFail) return { ok: false, message: '模型不可用' }
      return { ok: true }
    }
    if (name === 'agentCancel') {
      host.cancels.push(args)
      return { ok: true, value: { alreadyIdle: false } }
    }
    if (name === 'setPluginConfig') return {}
    return {}
  },
  hostRequire: async () => ({}),
  log: () => {},
  warn: () => {},
})

// Lane F: capture the titler target the pipeline passes as ensureSession's 3rd
// arg (feishu is the ONE channel that also knows its bot's brand).
const ensureTargets = []
const nativeEnsure = deps.ensureSession
deps.ensureSession = (sessionId, firstMessage, target) => {
  ensureTargets.push({ sessionId, firstMessage, target })
  return nativeEnsure(sessionId, firstMessage, target)
}

const ringEvents = []
const nativeOnInbound = deps.onInbound
deps.onInbound = (event) => {
  ringEvents.push(event)
  return nativeOnInbound(event)
}
host.inboundEvents = ringEvents

// ── fake platform (REST) ──

const platform = {
  requests: [],
  sends: [],
  uploads: [],
  resources: [],
  policy: null, // null = accept; 'rate' = HTTP 429; 'forbid' = permission code
}

const jsonRes = (obj, status = 200) => ({
  status,
  ok: status < 400,
  headers: { 'content-type': 'application/json' },
  body: Buffer.from(JSON.stringify(obj)),
})
const appIdOf = (headers) => String(headers?.Authorization || '').replace(/^Bearer\s+token-/, '')
const tokenFor = (appId) => `token-${appId}`

setTransportForTest(async (req) => {
  const url = new URL(req.url)
  const path = url.pathname
  const appId = appIdOf(req.headers)
  platform.requests.push({ method: req.method, path, appId, body: String(req.body ?? '') })

  if (path === '/callback/ws/endpoint') {
    const body = JSON.parse(String(req.body))
    // A bot whose handshake the platform rejects (Lark scan-created app without
    // the long-connection subscription): the driver must surface the raw code.
    if (body.AppID === 'cli_driverbad') return jsonRes({ code: 10003, msg: 'invalid app_secret' })
    return jsonRes({
      code: 0,
      msg: 'ok',
      data: {
        URL: `wss://ws.test/connect?device_id=${body.AppID}&service_id=4242`,
        ClientConfig: { ReconnectCount: -1, ReconnectInterval: 1, ReconnectNonce: 0, PingInterval: 60 },
      },
    })
  }
  if (path === '/open-apis/auth/v3/tenant_access_token/internal') {
    const body = JSON.parse(String(req.body))
    if (body.app_secret === 'bad-secret') return jsonRes({ code: 10003, msg: 'invalid app_secret' })
    return jsonRes({ code: 0, msg: 'ok', tenant_access_token: tokenFor(body.app_id), expire: 3600 })
  }
  if (path === '/open-apis/bot/v3/info') {
    return jsonRes({ code: 0, msg: 'ok', bot: { app_name: `app-${appId}`, open_id: `ou_bot_${appId}`, activate_status: 2 } })
  }
  if (path === '/open-apis/im/v1/messages') {
    if (platform.policy === 'rate') return jsonRes({ code: 0, msg: 'rate' }, 429)
    if (platform.policy === 'forbid') return jsonRes({ code: 230020, msg: 'target revoked' })
    const receiveId = url.searchParams.get('receive_id_type')
    const body = JSON.parse(String(req.body))
    platform.sends.push({ appId, receiveId, ...body, parsed: JSON.parse(body.content) })
    return jsonRes({ code: 0, msg: 'ok', data: { message_id: `om_sent_${platform.sends.length}` } })
  }
  if (path === '/open-apis/im/v1/files' || path === '/open-apis/im/v1/images') {
    platform.uploads.push({ appId, path, method: req.method })
    return jsonRes({ code: 0, msg: 'ok', data: path.endsWith('images') ? { image_key: 'img_1' } : { file_key: 'file_1' } })
  }
  if (/^\/open-apis\/im\/v1\/messages\/[^/]+\/resources\/[^/]+$/.test(path)) {
    if (path.includes('missing-key')) return jsonRes({ code: 234043, msg: 'no such resource' }, 404)
    const bytes = platform.resources.shift() || Buffer.from('resource-bytes')
    return { status: 200, ok: true, headers: {}, body: bytes }
  }
  if (path === '/oauth/v1/app/registration') {
    return jsonRes(platform.registration(url, String(req.body)))
  }
  throw new Error(`unexpected request: ${req.url}`)
})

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
  message(buf) {
    this.emit('message', { data: Uint8Array.from(buf) })
  }
  frames() {
    return this.sent.map((bytes) => decodeFrame(bytes))
  }
}

const socketFor = (appId) => {
  const s = sockets.find((x) => x.url.includes(`device_id=${appId}`) && !x.closed)
  assert.ok(s, `expected an open socket for ${appId}`)
  return s
}

setSleepForTest(async () => {})
setWsFactoryForTest((url) => new FakeSocket(url))

// ── frames ──

function eventFrame({ messageId = 'om_1', eventId = 'ev_1', chatId = 'oc_1', chatType = 'p2p', sender = 'ou_allowed', text = 'hi', type = 'text', content, mentions = null, senderType = 'user', createTime } = {}) {
  const payload = JSON.stringify({
    header: { event_id: eventId, event_type: 'im.message.receive_v1', create_time: String(createTime ?? Date.now()) },
    event: {
      sender: { sender_id: { open_id: sender }, sender_type: senderType },
      message: {
        message_id: messageId,
        chat_id: chatId,
        chat_type: chatType,
        message_type: type,
        content: content !== undefined ? content : JSON.stringify({ text }),
        create_time: String(createTime ?? Date.now()),
        ...(mentions ? { mentions } : {}),
      },
    },
  })
  return encodeFrame({
    seqId: 1,
    logId: 2,
    service: 4242,
    method: 1,
    headers: [
      { key: HEADER_TYPE, value: 'event' },
      { key: HEADER_MESSAGE_ID, value: messageId },
    ],
    payloadEncoding: '',
    payloadType: '',
    payload: Buffer.from(payload, 'utf8'),
    logIdNew: '',
  })
}

const acksOf = (sock) => sock.frames().filter((f) => headerValue(f, HEADER_TYPE) === 'event' && f.method === 1).length

/** Pushes a frame and waits until the run pipeline settled. */
async function deliver(sock, bytes, { expectRun = true } = {}) {
  const before = host.runs.length
  sock.message(bytes)
  if (expectRun) await waitFor(() => host.runs.length > before, 'agentRun')
  else await sleep(20)
}

// ── runtime ──

const runtime = createRuntime(deps)

const ring = (kind) => host.inboundEvents.filter((e) => e.kind === kind)
// ── tests ──

await check('start() opens one long connection per enabled bot, handshake carries its appId', async () => {
  await runtime.start()
  await waitFor(() => sockets.length === 2, 'two sockets')
  const handshakes = platform.requests.filter((r) => r.path === '/callback/ws/endpoint').map((r) => JSON.parse(r.body).AppID)
  eq(handshakes.sort(), ['cli_a', 'cli_b'], 'each bot handshakes with its OWN appId')
  eq(sockets.map((s) => s.url.includes('device_id=cli_a') || s.url.includes('device_id=cli_b')), [true, true], 'per-bot handshake')
  const status = runtime.status()
  eq(status.botCount, 2, 'two bots')
  eq(status.enabled, true, 'channel on')
  eq(status.bots.find((b) => b.id === 'bot-a').agentId, agentA.id, 'status resolves the bound agent')
  eq(status.bots.find((b) => b.id === 'bot-b').agentId, agentB.id, 'the other agent')
  eq(status.maxBots, 0, 'no cap (0 = unlimited) exposed for the UI')
  for (const sock of sockets) sock.open()
  await waitFor(() => runtime.status().bots.every((b) => b.online), 'online')
  eq(sockets.every((s) => s.frames().some((f) => f.method === 0)), true, 'a ping went out')
})

await check('inbound resolves bot → AGENT → sessionId + the agent skillPaths (mutation target)', async () => {
  host.ensured.length = 0
  host.runs.length = 0
  host.inboundEvents.length = 0
  const sock = socketFor('cli_a')
  const acked = acksOf(sock)
  await deliver(sock, eventFrame({ messageId: 'om_r1', eventId: 'ev_r1', text: '第一个问题' }))

  eq(host.runs.length, 1, 'one run')
  const run = host.runs[0]
  const roomKey = roomKeyFor(agentA.id, 'feishu', 'bot-a', 'chat:oc_1')
  const sessionId = deps.sessionIdFor(roomKey, 'feishu')
  assert.match(sessionId, /^plugin_sess_bot_[0-9a-f]{16}$/, 'pack-core session id')
  eq(run.sessionId, sessionId, 'the run uses the room key of the BOUND agent + bot')
  eq(run.goal, '第一个问题', 'goal is the message text')
  eq(run.permissionMode, { approvals: 'auto' }, 'runs are autonomous')
  eq(run.skillPaths, [], 'agent A has no own skills and reuse is off — an empty list, not the global set')
  assert.equal(host.ensured[0].sessionId, sessionId, 'ensureSessionDir used the same id')
  eq(host.ensured[0].firstMessage, '第一个问题', 'first message becomes the session title')
  eq(host.ensured[0].permissionMode, { approvals: 'auto' }, 'same mode as the run')
  const target = ensureTargets.find((e) => e.sessionId === sessionId).target
  eq(target.botId, 'bot-a', 'target carries this bot id')
  eq(target.channel, 'feishu', 'target carries the channel id')
  eq(target.agent.id, agentA.id, 'target carries the bound agent')
  eq(target.brand, 'feishu', 'feishu passes the bot brand it already knows')

  // The pack-level record the extension reads names the agent + bot + chat.
  const ctx = deps.sessionContext(sessionId)
  eq(ctx.agentId, agentA.id, 'context → agent')
  eq(ctx.channel, 'feishu', 'context → channel')
  eq(ctx.botId, 'bot-a', 'context → bot')
  eq(ctx.chatId, 'oc_1', 'context → chat')
  eq(run.skillPaths.length, 0, 'agent A has no own skills')
  eq(deps.sessionContext(sessionId).agentId, agentA.id, 'the run resolves to the BOUND agent, not any other')

  // The channel's own record carries what the hooks need for a group @.
  const thread = readSession(dataDir, sessionId)
  eq(thread.botId, 'bot-a', 'thread → bot')
  eq(thread.lastSenderOpenId, 'ou_allowed', 'thread → last sender')
  eq(thread.chatType, 'p2p', 'thread → chat type')
  eq(acksOf(sock), acked + 1, 'exactly one ACK for the delivered event')
  eq(ring('inbound').length, 1, 'the diagnostics ring saw the inbound')

  // The agent's OWN skill directory is what the run carries (skipped: nothing
  // else — `reuseFatiaoSkills` is off and no global skill is enabled).
  ensureAgentSkill(packData, agentA.id, { slug: 'own-feishu', description: '飞书专属技能' })
  await deliver(sock, eventFrame({ messageId: 'om_skill1', eventId: 'ev_skill1', chatId: 'oc_skill', text: '用技能' }))
  eq(
    host.runs.at(-1).skillPaths,
    [join(packData, 'agents', agentA.id, 'skills', 'own-feishu')],
    'the run carries agent A\'s own skill dir',
  )

  // A different agent on the same channel must not inherit it.
  ensureAgentSkill(packData, agentB.id, { slug: 'own-b', description: 'B 的技能' })
  const sockB0 = socketFor('cli_b')
  sockB0.open()
  await waitFor(() => runtime.status().bots.find((b) => b.id === 'bot-b').online, 'bot b online')
  await deliver(sockB0, eventFrame({ messageId: 'om_skill2', eventId: 'ev_skill2', chatId: 'oc_skill_b', sender: 'ou_anyone', text: 'B 的技能' }))
  eq(
    host.runs.at(-1).skillPaths,
    [join(packData, 'agents', agentB.id, 'skills', 'own-b')],
    'the other agent gets its OWN skill list',
  )
})

await check('a second message reuses the sticky session and gets no second title', async () => {
  host.ensured.length = 0
  const sock = socketFor('cli_a')
  await deliver(sock, eventFrame({ messageId: 'om_r2', eventId: 'ev_r2', text: '继续' }))
  eq(host.ensured.length, 1, 'ensureSessionDir called')
  eq('firstMessage' in host.ensured[0], false, 'no title attempt on an existing session')
  const run = host.runs.at(-1)
  eq(run.sessionId, host.runs[0].sessionId, 'same session')
})

await check('a rebound (tombstoned) session id is remembered and reused afterwards', async () => {
  const roomKey = roomKeyFor(agentA.id, 'feishu', 'bot-a', 'chat:oc_rebind')
  const derived = deps.sessionIdFor(roomKey, 'feishu')
  const rebound = 'plugin_sess_bot_rebound0000001'
  // The host answers with a fresh id: the plugin must stick with it.
  const saved = deps.ensureSession
  deps.ensureSession = async (sessionId, firstMessage) => {
    const res = await saved(sessionId, firstMessage)
    return sessionId === derived ? { ...res, sessionId: rebound } : res
  }
  try {
    const sock = socketFor('cli_a')
    await deliver(sock, eventFrame({ messageId: 'om_rb1', eventId: 'ev_rb1', chatId: 'oc_rebind', text: 'hi' }))
    eq(host.runs.at(-1).sessionId, rebound, 'the rebound id was used for the run')
    eq(readSession(dataDir, rebound).botId, 'bot-a', 'the rebound id was remembered in the thread record')
    host.runs.length = 0
    await deliver(sock, eventFrame({ messageId: 'om_rb2', eventId: 'ev_rb2', chatId: 'oc_rebind', text: 'again' }))
    eq(host.runs.at(-1).sessionId, rebound, 'and reused afterwards')
  } finally {
    deps.ensureSession = saved
  }
})

await check('dedupe by event_id and by message_id (persisted across a reload)', async () => {
  const sock = socketFor('cli_a')
  const before = host.runs.length
  await deliver(sock, eventFrame({ messageId: 'om_dup1', eventId: 'ev_dup1', text: 'one' }))
  await deliver(sock, eventFrame({ messageId: 'om_dup2', eventId: 'ev_dup1', text: 'same event id' }), { expectRun: false })
  await deliver(sock, eventFrame({ messageId: 'om_dup1', eventId: 'ev_dup9', text: 'same message id' }), { expectRun: false })
  eq(host.runs.length, before + 1, 'only the first delivery ran')

  // A fresh runtime reads delivered.json: a crash-restart must not replay.
  const beforeSockets = new Set(sockets)
  const reloaded = createRuntime(deps)
  await reloaded.start()
  await waitFor(() => sockets.some((s) => !beforeSockets.has(s) && s.url.includes('cli_a')), 'reloaded socket')
  const fresh = sockets.find((s) => !beforeSockets.has(s) && s.url.includes('cli_a'))
  fresh.open()
  await deliver(fresh, eventFrame({ messageId: 'om_dup1', eventId: 'ev_dup1', text: 'replay' }), { expectRun: false })
  eq(host.runs.length, before + 1, 'a replayed event is dropped after a restart')
  await reloaded.stop()
})

await check('allowlist is fail-closed; dmPolicy=open lets everyone in', async () => {
  const sock = socketFor('cli_a')
  let before = host.runs.length
  await deliver(sock, eventFrame({ messageId: 'om_deny1', eventId: 'ev_deny1', sender: 'ou_stranger', text: 'hi' }), { expectRun: false })
  eq(host.runs.length, before, 'not allowed → no run')
  const drop = ring('dropped').filter((e) => e.reason === 'not-allowed').at(-1)
  assert.ok(drop, 'the drop is reported')
  eq(drop.detail, 'sender ou_stranger is not in the bot allowlist', 'the raw fact is in detail')
  eq(drop.senderOpenId, 'ou_stranger', 'the denied peer rides along for “allow TA”')
  assert.equal(typeof drop.at, 'number', 'every ring entry carries `at`')
  const row = runtime.status().bots.find((b) => b.id === 'bot-a')
  eq(row.denied?.id, 'ou_stranger', 'the status row records the denied peer')
  eq(row.deniedPreview, 'ou_***ger', 'masked preview for the UI (same shape as qq)')
  // The shared channel panel's 允许 TA calls this method on every channel.
  const allowed = await runtime.service('botsAllowPeer', { id: 'bot-a' })
  eq(allowed.bot.allowedUserIds.includes('ou_stranger'), true, 'the denied peer joins the allowlist through the channel')
  eq(allowed.bot.label, '机器人A', 'the label survives — a partial patch must not reset it to the appId')
  eq(runtime.status().bots.find((b) => b.id === 'bot-a').denied, null, 'the denied row clears once allowed')

  before = host.runs.length
  await deliver(sock, eventFrame({ messageId: 'om_ok1', eventId: 'ev_ok1', sender: 'ou_allowed', text: 'hi' }))
  eq(host.runs.length, before + 1, 'an allowed sender runs')

  // bot-b is open to everyone.
  const sockB = socketFor('cli_b')
  sockB.open()
  await waitFor(() => runtime.status().bots.find((b) => b.id === 'bot-b').online, 'bot b online')
  before = host.runs.length
  await deliver(sockB, eventFrame({ messageId: 'om_open1', eventId: 'ev_open1', chatId: 'oc_b', sender: 'ou_anyone', text: 'hi' }))
  eq(host.runs.length, before + 1, 'open policy runs')
})

await check('the bot never answers itself', async () => {
  const sock = socketFor('cli_a')
  const before = host.runs.length
  await deliver(sock, eventFrame({ messageId: 'om_self1', eventId: 'ev_self1', sender: 'ou_bot_cli_a', senderType: 'bot', text: 'hi' }), { expectRun: false })
  eq(host.runs.length, before, 'no run for a bot sender')
})

await check('group policy: mention required, @-placeholder stripped from the goal', async () => {
  const sock = socketFor('cli_a')
  let before = host.runs.length
  await deliver(
    sock,
    eventFrame({ messageId: 'om_g1', eventId: 'ev_g1', chatId: 'oc_grp', chatType: 'group', sender: 'ou_allowed', text: '随便说说' }),
    { expectRun: false },
  )
  eq(host.runs.length, before, 'no mention → ignored')
  const groupDrop = ring('dropped').filter((e) => e.reason === 'group-policy').at(-1)
  assert.ok(groupDrop, 'group ignore is reported')
  assert.match(groupDrop.detail, /group policy/, 'the policy text is in detail')
  assert.equal(typeof groupDrop.at, 'number', 'timestamped')

  await deliver(
    sock,
    eventFrame({
      messageId: 'om_g2',
      eventId: 'ev_g2',
      chatId: 'oc_grp',
      chatType: 'group',
      sender: 'ou_allowed',
      text: '@_user_1 帮我查一下',
      mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_cli_a' }, name: '机器人', tenant_key: 't' }],
    }),
  )
  eq(host.runs.at(-1).goal, '帮我查一下', 'the bot mention is a trigger, not content')
  eq(readSession(dataDir, host.runs.at(-1).sessionId).chatType, 'group', 'the group chat type is recorded')
})

await check('group policy=all accepts everything, off ignores everything', async () => {
  const bot = getBot(dataDir, 'bot-a')
  const bots = listBots(dataDir).map((b) => (b.id === 'bot-a' ? { ...b, groupPolicy: 'all' } : b))
  writeBots(bots)
  const sock = socketFor('cli_a')
  let before = host.runs.length
  await deliver(sock, eventFrame({ messageId: 'om_g3', eventId: 'ev_g3', chatId: 'oc_grp2', chatType: 'group', sender: 'ou_allowed', text: 'no mention' }))
  eq(host.runs.length, before + 1, 'all = every group message')

  writeBots(listBots(dataDir).map((b) => (b.id === 'bot-a' ? { ...b, groupPolicy: 'off' } : b)))
  before = host.runs.length
  await deliver(
    sock,
    eventFrame({ messageId: 'om_g4', eventId: 'ev_g4', chatId: 'oc_grp2', chatType: 'group', sender: 'ou_allowed', text: '@_user_1 hi', mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_cli_a' }, name: 'bot' }] }),
    { expectRun: false },
  )
  eq(host.runs.length, before, 'off = silence even when mentioned')
  writeBots(listBots(dataDir).map((b) => (b.id === 'bot-a' ? { ...b, groupPolicy: bot.groupPolicy } : b)))
})

await check('stale events are dropped (30 min window)', async () => {
  const sock = socketFor('cli_a')
  const before = host.runs.length
  await deliver(
    sock,
    eventFrame({ messageId: 'om_stale', eventId: 'ev_stale', text: 'old news', createTime: Date.now() - 31 * 60 * 1000 }),
    { expectRun: false },
  )
  eq(host.runs.length, before, 'stale event dropped')
  const stale = ring('dropped').filter((e) => e.reason === 'stale-event').at(-1)
  assert.ok(stale, 'and reported')
  assert.match(stale.detail, /limit 30min/, 'the age limit is in detail')
  assert.equal(typeof stale.at, 'number', 'timestamped')
})

await check('an unbound bot drops the message and reports the reason', async () => {
  const bots = listBots(dataDir)
  writeBots([...bots, { ...BOT_A, id: 'bot-unbound', label: 'unbound', secret: { appId: 'cli_unbound', appSecret: 's' } }])
  await runtime.service('sync', {})
  await waitFor(() => sockets.some((s) => s.url.includes('cli_unbound') && !s.closed), 'unbound socket')
  const sock = socketFor('cli_unbound')
  sock.open()
  const before = host.runs.length
  await deliver(sock, eventFrame({ messageId: 'om_u1', eventId: 'ev_u1', chatId: 'oc_u', sender: 'ou_allowed', text: 'hi' }), { expectRun: false })
  eq(host.runs.length, before, 'no run')
  const unbound = ring('dropped').filter((e) => e.reason === 'unbound-bot').at(-1)
  assert.ok(unbound, 'reason reported (fail-closed routing)')
  assert.match(unbound.detail, /bot-unbound/, 'the bot id is in detail')
  assert.equal(typeof unbound.at, 'number', 'timestamped')
  await runtime.service('botsRemove', { id: 'bot-unbound' })
})

await check('slash commands answer in the pack: /status from the AGENT, /new rotates, /stop cancels', async () => {
  const sock = socketFor('cli_a')
  platform.sends.length = 0
  const runsBefore = host.runs.length
  await deliver(sock, eventFrame({ messageId: 'om_c1', eventId: 'ev_c1', chatId: 'oc_cmd', text: '/status' }), { expectRun: false })
  await waitFor(() => platform.sends.length >= 1, 'status reply')
  const statusText = platform.sends[0].parsed.text
  assert.ok(statusText.includes('机器人：机器人A'), `bot label (${statusText})`)
  assert.ok(statusText.includes(`智能体：${agentA.name}`), 'the AGENT name comes from the bindings')
  assert.ok(statusText.includes('过程消息：只发进度'), 'the AGENT 过程消息 level (chat → 只发进度)')
  eq(host.runs.length, runsBefore, 'the command never ran the agent')

  host.runs.length = 0
  await deliver(sock, eventFrame({ messageId: 'om_c2', eventId: 'ev_c2', chatId: 'oc_cmd', text: '/new' }), { expectRun: false })
  const roomKey = roomKeyFor(agentA.id, 'feishu', 'bot-a', 'chat:oc_cmd')
  const rotated = deps.sessionIdFor(roomKey, 'feishu')
  assert.notEqual(rotated, host.runs[0]?.sessionId || '', 'a fresh session id')
  await deliver(sock, eventFrame({ messageId: 'om_c3', eventId: 'ev_c3', chatId: 'oc_cmd', text: '新会话' }))
  eq(host.runs.at(-1).sessionId, rotated, 'the next message uses the rotated session')

  host.cancels.length = 0
  await deliver(sock, eventFrame({ messageId: 'om_c4', eventId: 'ev_c4', chatId: 'oc_cmd', text: '/stop' }), { expectRun: false })
  await waitFor(() => host.cancels.length === 1, 'cancel')
  eq(host.cancels[0].sessionId, rotated, 'cancel targets this room\'s session')
})

await check('inbound media lands in <session>/uploads and rides agentRun as an attachment', async () => {
  platform.resources = [Buffer.from('png-bytes')]
  host.runs.length = 0
  const sock = socketFor('cli_a')
  await deliver(
    sock,
    eventFrame({ messageId: 'om_m1', eventId: 'ev_m1', chatId: 'oc_media', text: '看这个', type: 'image', content: JSON.stringify({ image_key: 'img_key_1' }) }),
  )
  const run = host.runs.at(-1)
  eq(run.attachments.length, 1, 'one attachment')
  assert.match(run.attachments[0].relPath, /^uploads\/image-1\.png$/, 'relative path inside the session dir')
  eq(run.attachments[0].size, 9, 'bytes written')
  const file = join(host.sessionDir(run.sessionId), run.attachments[0].relPath)
  eq(existsSync(file), true, 'the file is on disk')
  eq(readFileSync(file, 'utf8'), 'png-bytes', 'content')
})

await check('a failed media download is reported in the goal, the run still happens', async () => {
  host.runs.length = 0
  const sock = socketFor('cli_a')
  await deliver(
    sock,
    eventFrame({
      messageId: 'om_m2',
      eventId: 'ev_m2',
      chatId: 'oc_media2',
      text: '',
      type: 'file',
      content: JSON.stringify({ file_key: 'missing-key', file_name: 'x.pdf' }),
    }),
  )
  const run = host.runs.at(-1)
  assert.ok(run, 'the message still ran')
  assert.match(String(run.goal), /附件下载失败/, `the failure is stated in the goal (${run.goal})`)
  assert.match(String(run.goal), /x\.pdf/, 'with the file name')
  eq(run.attachments, undefined, 'and no attachment list')
})

await check('same chat under two bots = two sessions, with per-bot credentials', async () => {
  const sockB = socketFor('cli_b')
  host.runs.length = 0
  platform.sends.length = 0
  await deliver(sockB, eventFrame({ messageId: 'om_b1', eventId: 'ev_b1', chatId: 'oc_shared', sender: 'ou_anyone', text: 'b 说话' }))
  const runB = host.runs.at(-1)
  eq(deps.sessionContext(runB.sessionId).agentId, agentB.id, 'bot-b answers as its own agent')
  eq(runB.permissionMode, { approvals: 'auto' }, 'same run shape')
  const ctxB = deps.sessionContext(runB.sessionId)
  eq(ctxB.botId, 'bot-b', 'the context names bot-b')

  const sockA = socketFor('cli_a')
  await deliver(sockA, eventFrame({ messageId: 'om_a1', eventId: 'ev_a1', chatId: 'oc_shared', sender: 'ou_allowed', text: 'a 说话' }))
  const runA = host.runs.at(-1)
  assert.notEqual(runA.sessionId, runB.sessionId, 'two conversations')
  eq(deps.sessionContext(runA.sessionId).agentId, agentA.id, 'bot-a runs its own agent')
  eq(deps.sessionContext(runA.sessionId).botId, 'bot-a', 'bot-a owns its session')
})

await check('the outbox drains; a rate limit keeps the entry and does not count attempts', async () => {
  writeOutbox(dataDir, [])
  enqueueOutbox(dataDir, { kind: 'text', botId: 'bot-a', peer: 'chat:oc_a', chatId: 'oc_a', text: '排队的话' })
  eq(readOutbox(dataDir).length, 1, 'queued')
  platform.policy = 'rate'
  const sent = await runtime.service('drainOutbox', {})
  eq(sent, 0, 'rate limit blocks the send')
  const after = readOutbox(dataDir)
  eq(after.length, 1, 'still queued')
  eq(Number(after[0].attempts), 0, 'a rate limit is not an attempt')
  assert.match(String(after[0].lastError), /429/, 'the raw error is recorded')

  platform.policy = null
  const sent2 = await runtime.service('drainOutbox', {})
  eq(sent2, 1, 'delivered once the limit passed')
  eq(readOutbox(dataDir).length, 0, 'queue empty')
  eq(platform.sends.at(-1).parsed.text, '排队的话', 'the queued text went out')
})

await check('status() carries the raw last error and the no-events hint', async () => {
  const bot = getBot(dataDir, 'bot-a')
  const savedAt = bot.lastErrorAt
  writeBots(listBots(dataDir).map((b) => (b.id === 'bot-a' ? { ...b, lastError: '接口报错：code=230020 target revoked', lastErrorAt: Date.now() } : b)))
  const status = runtime.status()
  const row = status.bots.find((b) => b.id === 'bot-a')
  assert.match(row.lastError, /230020/, 'the platform’s own words reach the page')
  eq(typeof row.hint, 'string', 'hint field exists')
  eq(row.queue, 0, 'per-bot queue depth')
  eq(typeof status.totalPeers, 'number', 'peer count exposed')
  writeBots(listBots(dataDir).map((b) => (b.id === 'bot-a' ? { ...b, lastError: '', lastErrorAt: savedAt } : b)))
})

await check('the diagnostics ring carries the raw driver error of a failed handshake', async () => {
  host.inboundEvents.length = 0
  // The bad bot retries the handshake forever with an instant backoff; yield a
  // macrotask so the wait below (and the rest of the suite) can make progress.
  setSleepForTest(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })
  try {
    writeBots([
      ...listBots(dataDir),
      { ...BOT_A, id: 'bot-driverbad', label: 'driverbad', secret: { appId: 'cli_driverbad', appSecret: 'secret-x' }, enabled: true },
    ])
    await runtime.start()
    await waitFor(() => ring('error').some((e) => e.botId === 'bot-driverbad'), 'the ring got the driver error')
    const err = ring('error').find((e) => e.botId === 'bot-driverbad')
    eq(err.channel, 'feishu', 'channel stamped on the event')
    eq(err.kind, 'error', 'kind distinguishes it from inbound/dropped')
    assert.match(String(err.detail), /10003|invalid app_secret/, 'the platform raw text is in the ring (not only lastError)')
    // The reconnect loop keeps failing; dedupe must keep the ring readable.
    await sleep(80)
    eq(ring('error').filter((e) => e.botId === 'bot-driverbad').length, 1, 'one line per distinct driver error')
  } finally {
    setSleepForTest(async () => {})
    await runtime.service('botsRemove', { id: 'bot-driverbad' })
  }
})

await check('a failing post-create self-check also lands its raw API error in the ring', async () => {
  host.inboundEvents.length = 0
  writeBots([...listBots(dataDir), { ...BOT_A, id: 'bot-apibad', label: 'apibad', secret: { appId: 'cli_check', appSecret: 'bad-secret' }, enabled: false }])
  const setup = await runtime.service('diagnose', { id: 'bot-apibad' })
  eq(setup.ok, false, 'the check failed')
  const err = ring('error').find((e) => e.botId === 'bot-apibad')
  assert.ok(err, 'diagnose failure is in the ring, not only on the bot record')
  assert.match(String(err.detail), /10003|invalid app_secret/, 'the raw API answer travels with it')
  await runtime.service('botsRemove', { id: 'bot-apibad' })
})

await check('hintFor reports "connected but no events" after the window (silent-mute → visible)', async () => {
  const { hintFor } = await import('./index.js')
  eq(hintFor({ connected: false, connectedAt: 1, lastInboundAt: 0, now: 10 ** 9 }), '', 'not connected → no hint')
  eq(hintFor({ connected: true, connectedAt: 1000, lastInboundAt: 999999, now: 2000 }), '', 'a recent event → no hint')
  assert.match(hintFor({ connected: true, connectedAt: 1000, lastInboundAt: 0, now: 1000 + 11 * 60 * 1000 }), /im\.message\.receive_v1/, 'the subscription checklist shows up')
})

await check('the post-create self-check records the platform raw answer', async () => {
  writeBots([
    BOT_A,
    BOT_B,
    { ...BOT_A, id: 'bot-check', label: 'check', secret: { appId: 'cli_check', appSecret: 'bad-secret' } },
  ])
  const setup = await runtime.service('diagnose', { id: 'bot-check' })
  eq(setup.ok, false, 'a bad secret fails the check')
  eq(setup.steps.length, 2, 'credentials + long connection')
  eq(setup.steps[0].step, 'credentials')
  assert.match(setup.steps[0].detail, /10003|invalid app_secret/, 'the platform code is kept verbatim')
  assert.match(setup.hint, /订阅方式/, 'the console checklist travels with it')
  const stored = getBot(dataDir, 'bot-check')
  eq(stored.setupCheck.ok, false, 'persisted on the bot for the status page')
  assert.match(stored.lastError, /app_secret/, 'and as lastError')

  const good = await runtime.service('diagnose', { id: 'bot-a' })
  eq(good.ok, true, 'credentials + long connection OK for the real bot')
  eq(getBot(dataDir, 'bot-a').setupCheck.ok, true, 'persisted')
  writeBots(listBots(dataDir).filter((b) => b.id !== 'bot-check'))
})

await check('botsAllowPeer fails closed with nothing to add', async () => {
  // Fresh bot without a recorded denial: the button must error, not update "someone".
  const added = await runtime.service('botsAdd', { label: 'no-deny', appId: 'cli_nd', appSecret: 's-nd', enabled: false })
  let err = ''
  try {
    await runtime.service('botsAllowPeer', { id: added.bot.id })
  } catch (e) {
    err = e instanceof Error ? e.message : String(e)
  }
  assert.match(err, /没有可添加的发送者/, 'fail closed')
  await runtime.service('botsRemove', { id: added.bot.id })
})

await check('testConnection reports the WS handshake alongside the bot identity', async () => {
  const res = await runtime.service('testConnection', { brand: 'lark', appId: 'cli_t', appSecret: 's-t' })
  eq(res.ok, true, 'ok')
  eq(res.brand, 'lark', 'brand echoed (feishu/lark selection)')
  eq(res.openId, 'ou_bot_cli_t', 'open_id for the group @ check')
  eq(res.ws.ok, true, 'the long-connection handshake is part of the check')
})

await check('the scan-to-create flow adds the bot and runs the setup self-check', async () => {
  platform.registration = (url, body) => {
    if (body.includes('action=begin')) {
      return { error: '', device_code: 'dc_1', user_code: 'UC-1', interval: 5, expire_in: 600, verification_uri_complete: 'https://accounts.feishu.cn/page/launcher?user_code=UC-1' }
    }
    return { error: '', client_id: 'cli_pair', client_secret: 'pair-secret', user_info: { open_id: 'ou_pair', tenant_brand: 'lark' } }
  }
  const before = listBots(dataDir).length
  const started = await runtime.service('pairStart', { brand: 'feishu' })
  eq(started.status, 'polling', 'begin worked')
  eq(started.userCode, 'UC-1', 'the public code')
  assert.ok(started.qr && Array.isArray(started.qr.rows), 'a QR matrix, not an image URL')
  await waitFor(() => listBots(dataDir).length === before + 1, 'the paired bot landed')
  const paired = listBots(dataDir).find((b) => b.secret.appId === 'cli_pair')
  eq(paired.brand, 'lark', 'the platform-reported brand wins')
  eq(paired.allowedUserIds, ['ou_pair'], 'the scanning user joins the allowlist — their first DM must not be dropped as not-allowed')
  await waitFor(() => getBot(dataDir, paired.id).setupCheck, 'the setup self-check ran')
  eq(getBot(dataDir, paired.id).setupCheck.ok, true, 'the self-check is stored for the status page')
  await waitFor(() => sockets.some((s) => s.url.includes('cli_pair') && !s.closed), 'the new bot connected')
  eq(runtime.service('pairPoll', {}).status, 'completed', 'the poll snapshot is terminal')
  runtime.service('pairCancel', {})
  eq(runtime.service('pairPoll', {}).status, 'idle', 'cancel drops the pairing session')
  await runtime.service('botsRemove', { id: paired.id })
})

await check('an expired scan lands in the ring as pair-expired with the platform text', async () => {
  platform.registration = (url, body) => {
    if (body.includes('action=begin')) {
      return { error: '', device_code: 'dc_x', user_code: 'UC-X', interval: 5, expire_in: 600, verification_uri_complete: 'https://accounts.feishu.cn/page/launcher?user_code=UC-X' }
    }
    return { error: 'expired_token', error_description: 'device code expired' }
  }
  const before = ring('dropped').filter((e) => e.reason === 'pair-expired').length
  const started = await runtime.service('pairStart', { brand: 'feishu' })
  eq(started.status, 'polling', 'begin worked')
  await waitFor(() => runtime.service('pairPoll', {}).status === 'expired', 'the pairing expired')
  await waitFor(() => ring('dropped').filter((e) => e.reason === 'pair-expired').length === before + 1, 'ring entry')
  const ev = ring('dropped').filter((e) => e.reason === 'pair-expired').at(-1)
  eq(ev.detail, 'device code expired', 'the platform text is in detail')
  assert.equal(typeof ev.at, 'number', 'timestamped')
  runtime.service('pairCancel', {})
})

await check('a scan with a known shell id adopts that record (bound id survives)', async () => {
  // channelSet binds botId = agentId and writes an empty shell; the page's scan
  // must fill THAT record so the binding keeps resolving (v4).
  platform.registration = (url, body) => {
    if (body.includes('action=begin')) {
      return { error: '', device_code: 'dc_2', user_code: 'UC-2', interval: 5, expire_in: 600, verification_uri_complete: 'https://accounts.feishu.cn/page/launcher?user_code=UC-2' }
    }
    return { error: '', client_id: 'cli_pair', client_secret: 'pair-secret', user_info: { open_id: 'ou_pair', tenant_brand: 'lark' } }
  }
  const shell = { id: 'agent-shell', label: 'shell', enabled: false, allowedUserIds: ['ou_existing'] }
  writeFileSync(join(dataDir, 'bots.json'), JSON.stringify({ version: 1, bots: [...listBots(dataDir), shell] }, null, 2))
  const before = listBots(dataDir).length
  const started = await runtime.service('pairStart', { brand: 'feishu', botId: shell.id })
  eq(started.status, 'polling', 'begin worked')
  await waitFor(() => Boolean(getBot(dataDir, shell.id)?.secret?.appId === 'cli_pair'), 'the shell was adopted')
  eq(listBots(dataDir).length, before, 'no second record was added')
  eq(getBot(dataDir, shell.id).id, shell.id, 'the bound id survives')
  eq(getBot(dataDir, shell.id).ownerOpenId, 'ou_pair', 'the onboarding peer rode along')
  eq(getBot(dataDir, shell.id).allowedUserIds, ['ou_existing', 'ou_pair'], 'the scanner is APPENDED — the existing list is kept')
  runtime.service('pairCancel', {})
  // Drop the adopted shell again: later checks must see the same store they set up.
  writeFileSync(join(dataDir, 'bots.json'), JSON.stringify({ version: 1, bots: listBots(dataDir).filter((b) => b.id !== shell.id) }, null, 2))
})

await check('v7: the bot owner can never be locked out (policy + inbound + append)', async () => {
  // A record paired BEFORE the scanner-append existed: owner set, allowlist empty.
  writeBots([{ ...BOT_A, allowedUserIds: [], ownerOpenId: 'ou_owner' }, BOT_B])
  // The policy gate allows the owner unconditionally and still denies strangers.
  eq(senderAllowed(getBot(dataDir, 'bot-a'), { sender: { openId: 'ou_owner' } }), true, 'senderAllowed: the owner bypasses the empty allowlist')
  eq(senderAllowed(getBot(dataDir, 'bot-a'), { sender: { openId: 'ou_stranger' } }), false, 'a stranger is still fail-closed')
  // The inbound path heals the record before the policy check: owner appended.
  const sock = socketFor('cli_a')
  const before = host.runs.length
  await deliver(sock, eventFrame({ messageId: 'om_own1', eventId: 'ev_own1', sender: 'ou_owner', text: 'hi' }))
  eq(host.runs.length, before + 1, 'the owner DM runs even with an empty stored allowlist')
  eq(getBot(dataDir, 'bot-a').allowedUserIds, ['ou_owner'], 'and the owner was appended + persisted')
  eq(getBot(dataDir, 'bot-a').ownerOpenId, 'ou_owner', 'the owner marker survives')
  // A refused stranger stays out and is NOT an error (dropped hint only).
  const beforeStranger = host.runs.length
  await deliver(sock, eventFrame({ messageId: 'om_own2', eventId: 'ev_own2', sender: 'ou_stranger', text: 'hi' }), { expectRun: false })
  eq(host.runs.length, beforeStranger, 'a stranger is still dropped')
  const drop = ring('dropped').filter((e) => e.reason === 'not-allowed').at(-1)
  assert.ok(drop, 'the drop is reported with its reason code')
  const rows = runtime.status().bots
  const row = rows.find((b) => b.id === 'bot-a')
  eq(row.lastError, '', 'a not-allowed drop is not an error (never under 最近错误)')
  eq(row.denied?.id, 'ou_stranger', 'it is the denied hint line instead')
  eq(typeof row.deniedPreview, 'string', 'with the masked preview the UI shows')
  // The hint's 允许 TA action appends the stranger through the channel.
  const allowed = await runtime.service('botsAllowPeer', { id: 'bot-a', peer: 'ou_stranger' })
  assert.ok(allowed.bot.allowedUserIds.includes('ou_stranger'), '允许 TA appends the denied peer')
})

await check('v7 self-heal on read: a stored owner missing from the allowlist is appended once', async () => {
  writeBots([{ ...BOT_A, allowedUserIds: ['ou_allowed'], ownerOpenId: 'ou_owner' }, BOT_B])
  const file = botsFile(dataDir)
  const old = new Date(Date.now() - 60_000)
  utimesSync(file, old, old)
  const before = readFileSync(file, 'utf8')
  runtime.status()
  const healed = getBot(dataDir, 'bot-a')
  assert.ok(healed.allowedUserIds.includes('ou_owner'), 'status() healed the missing owner')
  assert.notEqual(readFileSync(file, 'utf8'), before, 'the heal was persisted')
  // Idempotent: a second refresh with the owner already listed writes NOTHING.
  utimesSync(file, old, old)
  const mtime = readFileSync(file, 'utf8')
  runtime.status()
  assert.equal(readFileSync(file, 'utf8'), mtime, 'content unchanged')
  eq(statSync(file).mtime.getTime(), old.getTime(), 'no second write (mtime untouched)')
  // No owner on the record → no write either.
  writeBots([BOT_A, BOT_B])
  utimesSync(file, old, old)
  runtime.status()
  eq(statSync(file).mtime.getTime(), old.getTime(), 'a bot without ownerOpenId is never touched')
})

await check('v7: botsAdd keeps the owner in the allowlist whatever the UI sends', async () => {
  const added = await runtime.service('botsAdd', {
    label: 'ob',
    appId: 'cli_ob',
    appSecret: 's-ob',
    enabled: false,
    ownerOpenId: 'ou_owner_9',
    allowedUserIds: [],
  })
  const id = added.bot.id
  eq(getBot(dataDir, id).allowedUserIds, ['ou_owner_9'], 'the owner is appended on write')
  // A later UI patch that omits (or empties) the list cannot lock the owner out.
  await runtime.service('botsUpdate', { id, label: 'ob-renamed', allowedUserIds: [] })
  eq(getBot(dataDir, id).allowedUserIds, ['ou_owner_9'], 'kept across a UI edit')
  const listed = await runtime.service('botsList', {})
  assert.equal(Object.hasOwn(listed.bots.find((b) => b.id === id), 'ownerOpenId'), false, 'not part of the public row')
  await runtime.service('botsRemove', { id })
})

await check('v7: no channel runtime exposes a proactive-send hook', async () => {
  eq(typeof runtime.onboardingPeer, 'undefined', 'onboardingPeer is gone from the adapter surface')
  eq(typeof runtime.sendProactive, 'undefined', 'and nothing replaced it')
})

await check('botsList masks the secret; unknown channel methods throw', async () => {
  const listed = await runtime.service('botsList', {})
  eq(listed.bots.length, listBots(dataDir).length, 'all bots')
  for (const b of listed.bots) eq(b.appSecret, '••••', 'masked')
  assert.ok(!JSON.stringify(listed).includes('secret-a'), 'no raw secret in the payload')
  assert.throws(() => runtime.service('nope', {}), /unknown channel method/)
})

await check('disable/remove stops just that bot; more than five bots are all accepted', async () => {
  const sockB = socketFor('cli_b')
  await runtime.service('botsSetEnabled', { id: 'bot-b', enabled: false })
  await waitFor(() => sockB.closed, 'bot-b socket closed')
  assert.equal(socketFor('cli_a').closed, false, 'bot-a kept its connection')

  await runtime.service('botsSetEnabled', { id: 'bot-b', enabled: true })
  await waitFor(() => sockets.some((s) => s.url.includes('cli_b') && !s.closed), 'bot-b reconnected')

  for (let i = 3; i <= 9; i++) {
    await runtime.service('botsAdd', { label: `b${i}`, appId: `cli_${i}`, appSecret: `s${i}`, enabled: false })
  }
  eq(listBots(dataDir).length, 9, 'every bot beyond the old cap of five was accepted')
  eq(runtime.status().maxBots, 0, 'no cap is reported (0 = unlimited)')
  await assert.rejects(() => runtime.service('botsAdd', { label: 'bad', appId: '', appSecret: 's' }), /appId/, 'a missing appId is still refused')
  const listed = await runtime.service('botsList', {})
  for (const b of listed.bots.filter((x) => /^b[3-9]$/.test(x.label))) await runtime.service('botsRemove', { id: b.id })
  eq(listBots(dataDir).length, 2, 'cleaned up')
})

await check('send-file resolves the bot + chat from the session and refuses agent paths', async () => {
  const roomKey = roomKeyFor(agentA.id, 'feishu', 'bot-a', 'chat:oc_file')
  const sessionId = deps.sessionIdFor(roomKey, 'feishu')
  await deps.runAgent({ sessionId, goal: 'x', agent: agentA, room: { roomKey, agentId: agentA.id, channel: 'feishu', botId: 'bot-a', peerKey: 'chat:oc_file', chatId: 'oc_file', chatType: 'p2p' } })
  const filePath = join(root, 'report.md')
  writeFileSync(filePath, 'hello', 'utf8')
  platform.uploads.length = 0
  platform.sends.length = 0
  const res = await runtime.tools['send-file']({ path: filePath }, { sessionId })
  eq(res.sent, true, 'sent')
  eq(platform.uploads.length, 1, 'uploaded through the file route')
  eq(platform.sends.at(-1).receiveId, 'chat_id', 'the message route got the chat id')
  assert.ok(platform.sends.at(-1).parsed.file_key, 'the uploaded key was sent')

  const secret = join(root, 'agent', 'x.json')
  mkdirSync(join(root, 'agent'), { recursive: true })
  writeFileSync(secret, '{}', 'utf8')
  await assert.rejects(() => runtime.tools['send-file']({ path: secret }, { sessionId }), /dataRoot\/agent/)
  await assert.rejects(() => runtime.tools['send-file']({ path: filePath }, { sessionId: 'plugin_sess_bot_nope0000000001' }), /不是本渠道/)
  await assert.rejects(() => runtime.tools['send-file']({ path: 'relative.md' }, { sessionId }), /绝对路径/)
})

await check('a failed run answers the chat instead of failing silently', async () => {
  platform.sends.length = 0
  host.runFail = true
  try {
    const sock = socketFor('cli_a')
    await deliver(sock, eventFrame({ messageId: 'om_fail', eventId: 'ev_fail', chatId: 'oc_fail', sender: 'ou_allowed', text: '跑一下' }))
    await waitFor(() => platform.sends.some((s) => String(s.parsed.text).includes('处理失败')), 'failure notice')
    const failed = ring('run-failed').at(-1)
    assert.ok(failed, 'reported to the diagnostics ring')
    assert.equal(failed.reason, 'run-failed', 'the short reason code rides along (UI copy: reason.run-failed)')
    assert.match(failed.detail, /模型不可用/, 'the raw platform/host error is in detail')
    assert.equal(typeof failed.at, 'number', 'timestamped')
  } finally {
    host.runFail = false
  }
})

await check('gateway OFF stops every connection; an event on a live socket is dropped as channel-off', async () => {
  // 1) the real race: the channel switch flips while a socket is still open.
  writeChannelConfig({ enabled: false })
  const sock = socketFor('cli_a')
  const runs = host.runs.length
  sock.message(eventFrame({ messageId: 'om_off1', eventId: 'ev_off1', chatId: 'oc_off', text: 'hi' }))
  await sleep(30)
  eq(host.runs.length, runs, 'nothing ran while the channel is off')
  const off = ring('dropped').filter((e) => e.reason === 'channel-off').at(-1)
  assert.ok(off, 'the drop is reported')
  assert.equal(typeof off.detail, 'string', 'detail is always present')
  assert.equal(typeof off.at, 'number', 'timestamped')
  writeChannelConfig({ enabled: true })

  // 2) the gateway master switch tears every connection down.
  writePackConfig({ enabled: false })
  await runtime.service('sync', {})
  await waitFor(() => sockets.every((s) => s.closed), 'all sockets closed')
  eq(runtime.status().enabled, false, 'status says off')
  writePackConfig({ enabled: true })
  await runtime.service('sync', {})
  await waitFor(() => sockets.some((s) => !s.closed && s.url.includes('cli_a')), 'restarted')
})

await check('a disabled bot reports bot-disabled with its short-code detail', async () => {
  const before = ring('dropped').filter((e) => e.reason === 'bot-disabled').length
  writeBots(listBots(dataDir).map((b) => (b.id === 'bot-a' ? { ...b, enabled: false } : b)))
  const sock = socketFor('cli_a')
  sock.message(eventFrame({ messageId: 'om_botoff', eventId: 'ev_botoff', chatId: 'oc_botoff', sender: 'ou_allowed', text: 'hi' }))
  await waitFor(() => ring('dropped').filter((e) => e.reason === 'bot-disabled').length === before + 1, 'bot-disabled ring')
  const ev = ring('dropped').filter((e) => e.reason === 'bot-disabled').at(-1)
  assert.match(ev.detail, /disabled/, 'the bot state is named in detail')
  assert.equal(typeof ev.at, 'number', 'timestamped')
  writeBots(listBots(dataDir).map((b) => (b.id === 'bot-a' ? { ...b, enabled: true } : b)))
  await runtime.service('sync', {})
})

await check('channel switch OFF keeps the pack alive but refuses to send', async () => {
  writeChannelConfig({ enabled: false })
  await runtime.service('sync', {})
  await waitFor(() => sockets.every((s) => s.closed), 'sockets closed by the channel switch')
  const status = runtime.status()
  eq(status.enabled, false, 'channel off')
  eq(runtime.service('configGet', {}).enabled, false, 'config exposes it')
  writeChannelConfig({ enabled: true })
  await runtime.service('sync', {})
  await waitFor(() => sockets.some((s) => !s.closed), 'back on')
})

await check('stop() tears everything down (lifecycle before-quit)', async () => {
  const live = sockets.filter((s) => !s.closed)
  assert.ok(live.length > 0, 'sockets are live before the stop')
  await runtime.stop()
  eq(sockets.every((s) => s.closed), true, 'every connection closed')
  const runs = host.runs.length
  const manual = new FakeSocket('wss://ws.test/connect?device_id=cli_a&service_id=1')
  manual.open()
  try {
    manual.message(eventFrame({ messageId: 'om_stop1', eventId: 'ev_stop1', text: 'hi' }))
    await sleep(30)
    eq(host.runs.length, runs, 'a stopped runtime dispatches nothing')
  } finally {
    manual.close()
  }
})

rmSync(root, { recursive: true, force: true })

console.log(`\nruntime.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
