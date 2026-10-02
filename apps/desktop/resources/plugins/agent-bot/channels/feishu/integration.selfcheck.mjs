// channels/feishu/integration.selfcheck.mjs — whole-channel end-to-end check
// (offline), the cross-module companion to runtime.selfcheck.mjs.
//
// runtime.selfcheck drives the REAL channel runtime with the pack core stubbed
// at the deps seam. This file closes the OTHER loop the runtime never sees: the
// REAL pack extension (extension.js → this channel's hooks) and the REAL
// outbound module, so an inbound WS frame flows all the way to a platform REST
// send and back. Seams = this channel's own http.js transport + lark.js WS/sleep.
//
// Locks (the shared contract's title path included):
//   • cold start → WS handshake → inbound text → ensureSessionDir + agentRun,
//     with the title/brand target the titler needs on the 3rd ensureSession arg;
//   • the run's persona + 过程消息 come from the AGENT record (not the bot);
//   • a reply written by the extension flushes out through outbound.js to the
//     same chat with the owning bot's credentials;
//   • a MEDIA: file reply uploads + lands on the same chat; a group reply @ the asker;
//   • dedupe + replay across a reload; sticky id survives a tombstone rebind;
//   • a failed run answers the chat; a disabled channel answers nothing.
//
// Pure node: no Electron, no real network, no credentials.
//   node apps/desktop/resources/plugins/agent-bot/channels/feishu/integration.selfcheck.mjs

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setTransportForTest } from './http.js'
import { setSleepForTest, setWsFactoryForTest } from './lark.js'
import { createRuntime } from './index.js'
import { readSession } from './sessionmap.js'
import { decodeFrame, encodeFrame, headerValue, HEADER_MESSAGE_ID, HEADER_TYPE } from './proto.js'
import { createExtensions } from '../../extension.js'
import { addAgent } from '../../agents.js'
import { bind } from '../../bindings.js'
import { createChannelDeps } from '../registry.js'
import { roomKeyFor } from '../../sessionmap-core.js'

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

const root = mkdtempSync(join(tmpdir(), 'fatiao-feishu-integ-'))
process.env['FATIAO_DATA_ROOT'] = root
const packDir = join(root, 'agent', 'plugins', 'agent-bot')
const packData = join(packDir, 'data')
const dataDir = join(packData, 'channels', 'feishu')
mkdirSync(dataDir, { recursive: true })
writeFileSync(join(packDir, 'config.json'), JSON.stringify({ enabled: true }, null, 2))
writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ enabled: true }, null, 2))

const writeBots = (bots) => writeFileSync(join(dataDir, 'bots.json'), JSON.stringify({ version: 1, bots }, null, 2), 'utf8')

const agentA = addAgent(packData, { name: '飞书助手', persona: '你是小飞。', replyProgress: 'chat' })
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
writeBots([BOT_A])
bind(packData, { agentId: agentA.id, channel: 'feishu', botId: 'bot-a' })

// ── the fake platform (REST) ──

const platform = { requests: [], sends: [], uploads: [], resources: [], policy: null }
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
    return jsonRes({ code: 0, msg: 'ok', tenant_access_token: tokenFor(body.app_id), expire: 3600 })
  }
  if (path === '/open-apis/bot/v3/info') {
    return jsonRes({ code: 0, msg: 'ok', bot: { app_name: `app-${appId}`, open_id: `ou_bot_${appId}`, activate_status: 2 } })
  }
  if (path === '/open-apis/im/v1/messages') {
    if (platform.policy === 'rate') return jsonRes({ code: 0, msg: 'rate' }, 429)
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
    const bytes = platform.resources.shift() || Buffer.from('resource-bytes')
    return { status: 200, ok: true, headers: {}, body: bytes }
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
setSleepForTest(async () => {})
setWsFactoryForTest((url) => new FakeSocket(url))

const socketFor = (appId) => {
  const s = sockets.find((x) => x.url.includes(`device_id=${appId}`) && !x.closed)
  assert.ok(s, `expected an open socket for ${appId}`)
  return s
}

// ── frame builder ──

function eventFrame({ messageId = 'om_1', eventId = 'ev_1', chatId = 'oc_1', chatType = 'p2p', sender = 'ou_allowed', text = 'hi', type = 'text', content, mentions = null } = {}) {
  const payload = JSON.stringify({
    header: { event_id: eventId, event_type: 'im.message.receive_v1', create_time: String(Date.now()) },
    event: {
      sender: { sender_id: { open_id: sender }, sender_type: 'user' },
      message: {
        message_id: messageId,
        chat_id: chatId,
        chat_type: chatType,
        message_type: type,
        content: content !== undefined ? content : JSON.stringify({ text }),
        create_time: String(Date.now()),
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
  else await sleep(25)
}

// ── host stub + deps/runtime ──

const host = { runs: [], cancels: [], ensureTargets: [], runFail: false }
let agentRunImpl = async () => ({ ok: true })

function makeRuntime() {
  const deps = createChannelDeps({
    dataRoot: root,
    packDir,
    hostCall: async (name, args) => {
      if (name === 'ensureSessionDir') {
        const abs = join(root, 'sessions', String(args.sessionId))
        mkdirSync(abs, { recursive: true })
        return { sessionId: args.sessionId, relativeDir: `x/${args.sessionId}`, absolutePath: abs }
      }
      if (name === 'agentRun') {
        host.runs.push(args)
        return agentRunImpl(args)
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
  // Lane F: capture the titler target (ensureSession's 3rd arg) at the seam.
  const nativeEnsure = deps.ensureSession
  deps.ensureSession = (sessionId, firstMessage, target) => {
    host.ensureTargets.push({ sessionId, firstMessage, target })
    return nativeEnsure(sessionId, firstMessage, target)
  }
  const runtime = createRuntime(deps)
  return { deps, runtime }
}

let { deps, runtime } = makeRuntime()
const feishuModule = await import('./index.js')
await runtime.start()

/**
 * Drives the REAL pack extension for one session the way pi would:
 * before_agent_start → message_end (the model's reply) → agent_settled. The
 * extension resolves the channel module from the overrides map (production
 * discovers it from disk), so the reply path is the production one.
 */
const extensionCache = new Map()
function extensionFor(sessionId) {
  let fns = extensionCache.get(sessionId)
  if (fns) return fns
  const hooks = {}
  const pi = { on: (name, fn) => ((hooks[name] ||= []).push(fn)) }
  const api = {
    slug: 'agent-bot',
    dataRoot: root,
    dataDir: packData,
    sessionId,
    cwd: root,
    hostCall: async () => ({ ok: false, message: 'no ext host in test' }),
    require: async () => ({}),
    log: () => {},
  }
  const channels = new Map([['feishu', feishuModule]])
  createExtensions(api, { packDir, deps, channels }).agentHooks[0](pi)
  fns = async (name, event) => {
    const out = []
    for (const fn of hooks[name] || []) out.push(await fn(event))
    return out
  }
  extensionCache.set(sessionId, fns)
  return fns
}

/** Runs one extension turn for a session, returning the assembled systemPrompt. */
async function runExtension(sessionId, { reply, media } = {}) {
  const fire = extensionFor(sessionId)
  const [started] = await fire('before_agent_start', { systemPrompt: 'BASE' })
  if (reply !== undefined) await fire('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: media ? `${reply}\nMEDIA:${media}` : reply }] } })
  await fire('agent_settled', {})
  return String(started?.systemPrompt || '')
}

// ── tests ──

await check('cold start: one connection for the enabled bot, handshake + identity', async () => {
  await waitFor(() => sockets.length === 1, 'one socket')
  const handshakes = platform.requests.filter((r) => r.path === '/callback/ws/endpoint').map((r) => JSON.parse(r.body).AppID)
  eq(handshakes, ['cli_a'], 'the handshake carries only this bot appId')
  socketFor('cli_a').open()
  await waitFor(() => runtime.status().bots.every((b) => b.online), 'online')
  const status = runtime.status()
  eq(status.botCount, 1, 'one bot')
  eq(status.bots[0].agentId, agentA.id, 'status resolves the bound agent')
})

await check('inbound text → ensureSessionDir(arg3 target) + agentRun, persona from the AGENT', async () => {
  host.runs.length = 0
  host.ensureTargets.length = 0
  const sock = socketFor('cli_a')
  const acked = acksOf(sock)
  await deliver(sock, eventFrame({ messageId: 'om_r1', eventId: 'ev_r1', chatId: 'oc_1', text: '第一个问题' }))

  const run = host.runs.at(-1)
  const roomKey = roomKeyFor(agentA.id, 'feishu', 'bot-a', 'chat:oc_1')
  const sessionId = deps.sessionIdFor(roomKey, 'feishu')
  eq(run.sessionId, sessionId, 'the run uses the bound agent + bot roomKey')
  eq(run.goal, '第一个问题', 'goal is the message text')

  // Lane F: the 3rd ensureSession arg is the titler target — and feishu is the
  // ONE channel that also knows its bot's brand (it passes it inline).
  const target = host.ensureTargets.find((e) => e.sessionId === sessionId)
  eq(target.firstMessage, '第一个问题', 'the first message becomes the title')
  eq(target.target.botId, 'bot-a', 'target carries this bot id')
  eq(target.target.channel, 'feishu', 'target carries the channel id')
  eq(target.target.agent.id, agentA.id, 'target carries the bound agent')
  eq(target.target.brand, 'feishu', 'feishu passes the brand it already knows')
  eq(acksOf(sock), acked + 1, 'exactly one ACK for the delivered event')

  // The pack-level record the extension reads names the agent + bot + chat.
  const ctx = deps.sessionContext(sessionId)
  eq(ctx.agentId, agentA.id, 'context → agent')
  eq(ctx.botId, 'bot-a', 'context → bot')
  eq(readSession(dataDir, sessionId).botId, 'bot-a', 'the channel record names the bot')

  // The reply written by the REAL extension flushes out through outbound.js.
  platform.sends.length = 0
  const prompt = await runExtension(sessionId, { reply: '收到' })
  assert.ok(prompt.includes('你是小飞。'), 'the AGENT persona reaches the system prompt')
  assert.ok(prompt.includes('Feishu/Lark chat'), 'the channel appendix reaches the system prompt')
  await waitFor(() => platform.sends.length === 1, 'the reply was sent')
  eq(platform.sends[0].appId, 'cli_a', 'reply used the owning bot credentials')
  eq(platform.sends[0].receiveId, 'chat_id', 'reply uses receive_id_type=chat_id')
  eq(platform.sends[0].parsed.text, '收到', 'reply carries the agent text')
  await waitFor(() => platform.requests.some((r) => r.path === '/open-apis/im/v1/messages'), 'send request landed')
})

await check('a second message reuses the session and gets no second title', async () => {
  host.ensureTargets.length = 0
  const sock = socketFor('cli_a')
  await deliver(sock, eventFrame({ messageId: 'om_r2', eventId: 'ev_r2', chatId: 'oc_1', text: '继续' }))
  const target = host.ensureTargets.at(-1)
  eq(target.firstMessage, undefined, 'no title on an existing session')
  eq(host.runs.at(-1).sessionId, host.runs[0].sessionId, 'same session')
})

await check('reply file: a MEDIA: line becomes an upload + file message on the same chat', async () => {
  const filePath = join(root, 'deliverables', 'report.txt')
  mkdirSync(join(root, 'deliverables'), { recursive: true })
  writeFileSync(filePath, 'outbound-payload-42', 'utf8')
  const roomKey = roomKeyFor(agentA.id, 'feishu', 'bot-a', 'chat:oc_media')
  const sessionId = deps.sessionIdFor(roomKey, 'feishu')
  await deliver(socketFor('cli_a'), eventFrame({ messageId: 'om_m1', eventId: 'ev_m1', chatId: 'oc_media', text: '发文件' }))
  platform.sends.length = 0
  platform.uploads.length = 0
  await runExtension(sessionId, { reply: '文件给你', media: filePath })
  await waitFor(() => platform.sends.length >= 2, 'text + file message')
  eq(platform.sends[0].parsed.text, '文件给你', 'the MEDIA line is stripped from the text')
  eq(platform.sends[1].msg_type, 'file', 'a file message follows')
  eq(platform.sends[1].receiveId, 'chat_id', 'the file goes to the same chat')
  eq(platform.uploads.length, 1, 'one upload')
})

await check('dedupe: the same event delivered twice runs once', async () => {
  host.runs.length = 0
  const sock = socketFor('cli_a')
  const body = eventFrame({ messageId: 'om_dup', eventId: 'ev_dup', chatId: 'oc_dup', text: '重复投递' })
  await deliver(sock, body)
  await deliver(sock, eventFrame({ messageId: 'om_dup', eventId: 'ev_dup', chatId: 'oc_dup', text: '重复投递' }), { expectRun: false })
  eq(host.runs.length, 1, 'one run for two deliveries')
})

await check('group policy: a mention is required and stripped from the goal', async () => {
  host.runs.length = 0
  const sock = socketFor('cli_a')
  await deliver(sock, eventFrame({ messageId: 'om_g1', eventId: 'ev_g1', chatId: 'oc_grp', chatType: 'group', text: '随便说说' }), { expectRun: false })
  eq(host.runs.length, 0, 'no mention → ignored')
  await deliver(
    sock,
    eventFrame({
      messageId: 'om_g2',
      eventId: 'ev_g2',
      chatId: 'oc_grp',
      chatType: 'group',
      text: '@_user_1 帮我查一下',
      mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_cli_a' }, name: '机器人', tenant_key: 't' }],
    }),
  )
  eq(host.runs.at(-1).goal, '帮我查一下', 'the bot mention is a trigger, not content')
  eq(readSession(dataDir, host.runs.at(-1).sessionId).chatType, 'group', 'the group chat type is recorded')
})

await check('a reply in a group @-es the asker', async () => {
  host.runs.length = 0
  platform.sends.length = 0
  const sock = socketFor('cli_a')
  await deliver(
    sock,
    eventFrame({
      messageId: 'om_g3',
      eventId: 'ev_g3',
      chatId: 'oc_grp2',
      chatType: 'group',
      sender: 'ou_allowed',
      text: '@_user_1 群里问',
      mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_cli_a' }, name: '机器人', tenant_key: 't' }],
    }),
  )
  const sessionId = host.runs.at(-1).sessionId
  await runExtension(sessionId, { reply: '群里的回复' })
  await waitFor(() => platform.sends.length >= 1, 'group reply sent')
  eq(platform.sends[0].parsed.text, '<at user_id="ou_allowed"></at> 群里的回复', 'the asker is @-ed')
})

await check('sticky id survives a tombstone rebind (host returns a new id)', async () => {
  const roomKey = roomKeyFor(agentA.id, 'feishu', 'bot-a', 'chat:oc_rebind')
  const derived = deps.sessionIdFor(roomKey, 'feishu')
  const rebound = 'plugin_sess_bot_rebound000001'
  const saved = deps.ensureSession
  deps.ensureSession = async (sessionId, firstMessage, target) => {
    const res = await saved(sessionId, firstMessage, target)
    return sessionId === derived ? { ...res, sessionId: rebound } : res
  }
  try {
    host.runs.length = 0
    const sock = socketFor('cli_a')
    await deliver(sock, eventFrame({ messageId: 'om_rb1', eventId: 'ev_rb1', chatId: 'oc_rebind', text: 'hi' }))
    eq(host.runs.at(-1).sessionId, rebound, 'the rebound id was used for the run')
    eq(readSession(dataDir, rebound).botId, 'bot-a', 'the rebound id was remembered in the channel record')
    await deliver(sock, eventFrame({ messageId: 'om_rb2', eventId: 'ev_rb2', chatId: 'oc_rebind', text: 'again' }))
    eq(host.runs.at(-1).sessionId, rebound, 'and reused afterwards')
  } finally {
    deps.ensureSession = saved
  }
})

await check('a failed run answers the chat instead of failing silently', async () => {
  platform.sends.length = 0
  agentRunImpl = async () => ({ ok: false, message: '模型不可用' })
  try {
    await deliver(socketFor('cli_a'), eventFrame({ messageId: 'om_fail', eventId: 'ev_fail', chatId: 'oc_fail', text: '跑一下' }))
    await waitFor(() => platform.sends.some((s) => String(s.parsed.text).includes('处理失败')), 'failure notice')
    const notice = platform.sends.find((s) => String(s.parsed.text).includes('处理失败'))
    eq(notice.receiveId, 'chat_id', 'the notice goes to the originating chat')
  } finally {
    agentRunImpl = async () => ({ ok: true })
  }
})

await check('a disabled channel ignores inbound events', async () => {
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ enabled: false }, null, 2))
  host.runs.length = 0
  await deliver(socketFor('cli_a'), eventFrame({ messageId: 'om_off', eventId: 'ev_off', chatId: 'oc_off', text: '关着的时候' }), { expectRun: false })
  eq(host.runs.length, 0, 'nothing runs while the channel is off')
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ enabled: true }, null, 2))
})

await check('reload: replay of a pre-restart event does not run again', async () => {
  host.runs.length = 0
  await deliver(socketFor('cli_a'), eventFrame({ messageId: 'om_replay', eventId: 'ev_replay', chatId: 'oc_replay', text: '重启前' }))
  await runtime.stop()
  const reloaded = makeRuntime()
  deps = reloaded.deps
  runtime = reloaded.runtime
  await runtime.start()
  await waitFor(() => sockets.some((s) => s.url.includes('cli_a') && !s.closed), 'reloaded socket')
  socketFor('cli_a').open()
  await waitFor(() => runtime.status().bots.every((b) => b.online), 'reloaded online')
  await deliver(socketFor('cli_a'), eventFrame({ messageId: 'om_replay', eventId: 'ev_replay', chatId: 'oc_replay', text: '重启前' }), { expectRun: false })
  eq(host.runs.length, 1, 'the replayed pre-restart event ran only once')
})

await check('stop() tears everything down', async () => {
  await runtime.stop()
  assert.equal(sockets.every((s) => s.closed), true, 'every connection closed')
})

// ── cleanup ──

setWsFactoryForTest(null)
setSleepForTest(null)
setTransportForTest(null)
rmSync(root, { recursive: true, force: true })

console.log(`\nintegration.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
