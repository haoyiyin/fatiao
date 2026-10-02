// integration.selfcheck.mjs — whole-channel end-to-end check (offline).
//
// One fake QQ server (a scripted fetch transport + a fake WebSocket registry)
// drives the REAL channel runtime, the REAL pack extension (PORT B) and the
// REAL outbound / sessionmap / outbox / drain modules, with only the network
// seam replaced. The per-module selfchecks stub their neighbours; this file is
// the one that sees the wiring between them:
//   • cold start → gateway identify → inbound → session/run → reply flush, with
//     the peer, the bot and the access token asserted on the wire;
//   • inbound photo/voice/file → session uploads/ → agentRun.attachments, and a
//     file reply (MEDIA: line) going back out;
//   • adversarial delivery: redelivery, content-fingerprint dedupe, junk frames,
//     a message while a run is in flight, long unicode replies, a first message
//     with no text;
//   • the retry lane: a throttled extension send parks in the outbox, the drain
//     keeps it without burning attempts, then delivers it exactly once; a
//     terminal error is attempted once per drain and the ceiling holds; a
//     partially delivered reply keeps its whole tail;
//   • multi-bot: two bots, one peer → two sessions, per-AGENT persona and
//     per-bot token on the wire; disabling one stops only that one; the 5-bot
//     cap; the mask round-trip;
//   • lifecycle: stop() stops everything and a reloaded instance works.
//
// Run from the repo root: node apps/desktop/resources/plugins/agent-bot/channels/qq/integration.selfcheck.mjs

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setTransportForTest } from './http.js'
import { setWsFactoryForTest } from './qqbot.js'
import { clearTokenCache } from './openapi.js'
import { readBots, writeBots } from './bots.js'
import { readSession, writeSession } from './sessionmap.js'
import { readOutbox, writeOutbox } from './outbox.js'
import { PROGRESS_RULES, createExtensions } from '../../extension.js'
import { addAgent } from '../../agents.js'
import { bind } from '../../bindings.js'
import { createChannelDeps } from '../registry.js'
import { createRuntime } from './index.js'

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(cond, timeoutMs = 3000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await cond()) return
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`)
    await sleep(10)
  }
}

/** Runs `fn` with long backoff sleeps collapsed (1000–20000ms → 1ms). */
async function withFastBackoff(fn) {
  const real = globalThis.setTimeout
  globalThis.setTimeout = (cb, ms, ...rest) => real(cb, ms >= 1000 && ms <= 20000 ? 1 : ms, ...rest)
  try {
    return await fn()
  } finally {
    globalThis.setTimeout = real
  }
}

const CONFIG = { enabled: true, baseUrl: 'https://api.bot.qq.com' }
const GATEWAY_URL = 'wss://gw.example/websocket'

// ── temp dataRoot ──

const root = mkdtempSync(join(tmpdir(), 'fatiao-qq-integration-'))
process.env['FATIAO_DATA_ROOT'] = root
const packDir = join(root, 'agent', 'plugins', 'agent-bot')
const packData = join(packDir, 'data')
const dataDir = join(packData, 'channels', 'qq')
const sessionCwd = join(root, 'session-cwd')
mkdirSync(dataDir, { recursive: true })
mkdirSync(sessionCwd, { recursive: true })
writeFileSync(join(packDir, 'config.json'), JSON.stringify({ enabled: true }, null, 2))
writeFileSync(join(dataDir, 'config.json'), JSON.stringify(CONFIG, null, 2))
// Persona / 过程消息 live on the AGENT record now.
const agentA = addAgent(packData, { name: '甲助手', persona: '人设 A', replyProgress: 'chat', reuseFatiaoSkills: false })
const agentB = addAgent(packData, { name: '乙助手', persona: '人设 B', replyProgress: 'verbose', reuseFatiaoSkills: false })

// ── the fake QQ server ──

const server = {
  tokenRequests: [],
  gatewayFetches: [],
  messages: [],
  uploads: [],
  downloads: [],
  attachments: new Map(),
  /** (url, body, nth) => { status?, body? } — the scripted reply. */
  reply: () => ({ status: 200, body: { id: 'OK' } }),
}
function resetServer() {
  server.messages.length = 0
  server.uploads.length = 0
  server.downloads.length = 0
  server.reply = () => ({ status: 200, body: { id: 'OK' } })
}
const parseBody = (req) => {
  try {
    return JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body ?? '{}'))
  } catch {
    return {}
  }
}
const okJson = (body, status = 200) => ({ status, headers: {}, ok: status < 400, body: Buffer.from(JSON.stringify(body)) })

setTransportForTest(async (req) => {
  const url = String(req.url)
  const auth = String(req.headers?.Authorization || '')
  if (url.endsWith('/app/getAppAccessToken')) {
    const body = parseBody(req)
    server.tokenRequests.push({ appId: body.appId, auth })
    return okJson({ access_token: `TOK-${body.appId}`, expires_in: '7200' })
  }
  if (url.endsWith('/gateway')) {
    server.gatewayFetches.push({ auth })
    return okJson({ url: GATEWAY_URL })
  }
  if (/\/v2\/(users|groups)\/[^/]+\/messages$/.test(url)) {
    const body = parseBody(req)
    server.messages.push({ url, auth, body })
    const r = server.reply(url, body, server.messages.length)
    return okJson(r.body ?? {}, r.status)
  }
  if (/\/v2\/(users|groups)\/[^/]+\/files$/.test(url)) {
    server.uploads.push({ url, auth, body: parseBody(req) })
    return okJson({ file_info: 'FINFO-1', file_uuid: 'U1', ttl: 300 })
  }
  if (url.startsWith('https://files.example/')) {
    server.downloads.push(url)
    return { status: 200, headers: {}, ok: true, body: server.attachments.get(url) || Buffer.from('x') }
  }
  return okJson({})
})

// ── the fake WebSocket registry ──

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
  open() {
    if (this.onopen) this.onopen({})
  }
  frame(obj) {
    if (this.onmessage) this.onmessage({ data: typeof obj === 'string' ? obj : JSON.stringify(obj) })
  }
  hello(interval = 45_000) {
    this.open()
    this.frame({ op: 10, d: { heartbeat_interval: interval } })
  }
  dispatch(type, data, s) {
    this.frame({ op: 0, s: s ?? this.sent.length + 1, t: type, d: data })
  }
  identify() {
    return this.sent.find((f) => f.op === 2)
  }
}
setWsFactoryForTest((url) => new FakeSocket(url))
clearTokenCache()

const liveSocket = (appId) => {
  const want = `QQBot TOK-${appId}`
  const sock = sockets.find((s) => !s.closed && s.identify()?.d?.token === want)
  assert.ok(sock, `no live socket for ${appId}`)
  return sock
}
const newestSocket = () => {
  const sock = sockets.filter((s) => !s.closed).at(-1)
  assert.ok(sock, 'no live socket at all')
  return sock
}

// ── stub hostCall + deps/runtime ──

const hostCalls = []
let agentRunImpl = async () => ({ ok: true, value: {} })
const hostCall = async (name, args) => {
  hostCalls.push({ name, args })
  if (name === 'ensureSessionDir') {
    const id = String(args?.sessionId || '')
    const abs = join(sessionCwd, id)
    mkdirSync(abs, { recursive: true })
    return { sessionId: id, relativeDir: `20260101/qq/${id}`, absolutePath: abs }
  }
  if (name === 'agentRun') return agentRunImpl(args)
  if (name === 'agentCancel') return { ok: true, value: { alreadyIdle: false } }
  return { ok: true }
}

// Lane F: collect the titler target the pipeline passes as ensureSession's 3rd
// arg (titler-only, so it never reaches hostCall).
const ensureTargets = []
function makeRuntime() {
  const deps = createChannelDeps({
    dataRoot: root,
    packDir,
    hostCall,
    hostRequire: async () => ({ shell: { openExternal: async () => {} } }),
    log: () => {},
    warn: () => {},
  })
  const nativeEnsure = deps.ensureSession
  deps.ensureSession = (sessionId, firstMessage, target) => {
    ensureTargets.push({ sessionId, firstMessage, target })
    return nativeEnsure(sessionId, firstMessage, target)
  }
  const runtime = createRuntime(deps)
  runtime.start()
  return { deps, runtime }
}

let { deps, runtime } = makeRuntime()
await sleep(30)

const call = (name, args) => runtime.service(name, args)
const runs = () => hostCalls.filter((c) => c.name === 'agentRun')
const lastRun = () => runs().at(-1)
const wireFor = (openid) => server.messages.filter((m) => m.url.endsWith(`/users/${openid}/messages`) || m.url.endsWith(`/groups/${openid}/messages`))
const repliesFor = (openid) => wireFor(openid).filter((m) => m.body.msg_type === 0 || m.body.msg_type === 7)
const triggerDrain = () => runtime.hooks.agentSettled({ api: { cwd: sessionCwd }, session: { sessionId: 'plugin_sess_bot_none' }, event: {} })
const readState = () => JSON.parse(readFileSync(join(dataDir, 'state.json'), 'utf8'))
const readConfigStore = () => JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8'))

/** Drives the real pack extension for one session (the production PORT B path). */
async function runExtension(sessionId, { prompt = 'BASE', text, media } = {}) {
  const hooks = {}
  const pi = { on: (n, f) => ((hooks[n] ||= []).push(f)) }
  const api = { slug: 'agent-bot', dataRoot: root, dataDir: packData, sessionId, cwd: sessionCwd, hostCall, log: () => {} }
  createExtensions(api, { packDir, deps, channels: new Map([['qq', await import('./index.js')]]) }).agentHooks[0](pi)
  const started = await hooks.before_agent_start[0]({ systemPrompt: prompt })
  if (text !== undefined) {
    const content = media ? `${text}\nMEDIA:${media}` : text
    await hooks.message_end[0]({ message: { role: 'assistant', content: [{ type: 'text', text: content }] } })
  }
  await hooks.agent_settled[0]({})
  return String(started?.systemPrompt || '')
}

// ── fixtures ──

const c2cEvent = (over = {}) => ({
  id: over.id ?? 'MSG-1',
  author: { id: 'A', user_openid: over.peer ?? 'PEER-1', bot: false },
  content: over.content ?? '你好',
  message_type: over.messageType ?? 0,
  ...(over.scene === null ? {} : { message_scene: { source: 'default', ext: [`msg_idx=${over.idx ?? 'IDX-1'}`] } }),
  timestamp: '2026-07-21T10:00:00+08:00',
  ...(over.attachments ? { attachments: over.attachments } : {}),
})
const addBot = async (label, appId, agent) => {
  const before = sockets.length
  const added = await call('botsAdd', { label, appId, appSecret: `SEC-${appId}` })
  bind(packData, { agentId: agent.id, channel: 'qq', botId: added.bot.id })
  await waitFor(() => sockets.length > before, 3000, `socket for ${appId}`)
  const sock = newestSocket()
  sock.hello()
  await waitFor(() => Boolean(sock.identify()), 1000, 'identify')
  return readBots(dataDir).find((b) => b.appId === appId)
}

let botA = null
let botB = null

// ── 1. cold start ──

await check('cold start: one gateway per bot, Identify carries QQBot <token> + the C2C/group intents', async () => {
  botA = await addBot('A', 'APP-A', agentA)
  botB = await addBot('B', 'APP-B', agentB)
  assert.equal(sockets.length, 2, 'one connection per enabled bot')
  const a = liveSocket('APP-A')
  const identify = a.identify()
  assert.equal(identify.d.token, 'QQBot TOK-APP-A', 'the gateway token prefix is QQBot')
  assert.equal(identify.d.intents, 1 << 25)
  assert.deepEqual(identify.d.shard, [0, 1])
  assert.equal(a.url, GATEWAY_URL)
  // The token request itself carries no Authorization header (docs: none).
  const tokenReq = server.tokenRequests.find((t) => t.appId === 'APP-A')
  assert.ok(tokenReq, 'the access token was fetched')
  assert.equal(tokenReq.auth, '', 'the token endpoint gets no Authorization header')
  // /gateway is authenticated with the app token.
  assert.equal(server.gatewayFetches[0].auth, 'QQBot TOK-APP-A')
  a.frame({ op: 0, s: 1, t: 'READY', d: {} })
  assert.equal((await call('status')).bots.find((b) => b.id === botA.id).state, 'online')
})

// ── 2. inbound text → session + run → reply on the wire ──

await check('inbound text → session/run → the reply goes to the right peer with that bot’s token', async () => {
  hostCalls.length = 0
  resetServer()
  await call('botsUpdate', { id: botA.id, patch: { dmPolicy: 'open' } })
  liveSocket('APP-A').dispatch('C2C_MESSAGE_CREATE', c2cEvent({ id: 'MSG-1', peer: 'PEER-1', content: '帮我看看这个' }))
  await waitFor(() => runs().length === 1, 3000, 'agentRun')

  const ensure = hostCalls.find((c) => c.name === 'ensureSessionDir')
  assert.ok(ensure.args.sessionId.startsWith('plugin_sess_bot_'), 'channel session id')
  assert.equal(ensure.args.firstMessage, '帮我看看这个', 'the first turn carries the title')
  assert.deepEqual(ensure.args.permissionMode, { approvals: 'auto' })
  const target = ensureTargets.find((e) => e.sessionId === ensure.args.sessionId).target
  assert.equal(target.botId, botA.id, 'target carries this bot id')
  assert.equal(target.channel, 'qq', 'target carries the channel id')
  assert.equal(target.agent.id, agentA.id, 'target carries the bound agent')
  const run = lastRun()
  assert.equal(run.args.sessionId, ensure.args.sessionId)
  assert.equal(run.args.goal, '帮我看看这个')
  assert.equal(run.args.attachments, undefined)

  // The C2C "typing…" indicator goes out while the agent works (msg_type 6).
  // It is fired without await by the backend, so under load it can land AFTER
  // agentRun was recorded: poll the LIVE frame list (a frozen snapshot can
  // never become true — that was the 1-in-4 flake) until the terminal state,
  // then assert exactly one.
  const typingFrames = () => wireFor('PEER-1').filter((m) => m.body.msg_type === 6)
  await waitFor(() => typingFrames().length >= 1, 3000, 'input_notify')
  assert.equal(typingFrames().length, 1, 'exactly one input_notify per inbound message')
  const typing = typingFrames()
  assert.deepEqual(typing[0].body.input_notify, { input_type: 1, input_second: 60 })
  assert.equal(typing[0].auth, 'QQBot TOK-APP-A')

  // The agent answers; the extension flushes it through the real sender.
  await runExtension(run.args.sessionId, { text: '看好了。' })
  const sent = repliesFor('PEER-1')
  assert.equal(sent.length, 1, 'exactly one reply')
  assert.equal(sent[0].body.content, '看好了。')
  assert.equal(sent[0].body.msg_type, 0)
  assert.equal(sent[0].body.msg_id, 'MSG-1', 'the reply rides the inbound passive window')
  assert.equal(sent[0].auth, 'QQBot TOK-APP-A', "bot A's token, not bot B's")
})

// ── 3. inbound media ──

await check('inbound photo/voice/file land in uploads/ and ride agentRun.attachments', async () => {
  hostCalls.length = 0
  resetServer()
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5, 6])
  const silk = Buffer.from('silk-bytes')
  const csv = Buffer.from('a,b\n1,2\n')
  server.attachments.set('https://files.example/p1', png)
  server.attachments.set('https://files.example/v1', silk)
  server.attachments.set('https://files.example/f1', csv)
  liveSocket('APP-A').dispatch('C2C_MESSAGE_CREATE', {
    ...c2cEvent({ id: 'MSG-MEDIA', peer: 'PEER-MEDIA', content: '看看这几个', idx: 'IDX-M' }),
    attachments: [
      { url: 'https://files.example/p1', content_type: 'image/png', size: png.length },
      { url: 'https://files.example/v1', content_type: 'voice', size: silk.length },
      { url: 'https://files.example/f1', filename: '../报表 final.csv', content_type: 'file', size: csv.length },
    ],
  })
  await waitFor(() => runs().length === 1, 3000, 'media run')
  const run = lastRun()
  assert.deepEqual(
    run.args.attachments.map((a) => a.relPath),
    ['uploads/qq-1.png', 'uploads/qq-2.silk', 'uploads/报表 final.csv'],
    'names are id/type-derived, path-safe and relative to the session dir',
  )
  assert.deepEqual(run.args.attachments.map((a) => a.size), [png.length, silk.length, csv.length])
  const uploadsDir = join(sessionCwd, run.args.sessionId, 'uploads')
  assert.deepEqual(readFileSync(join(uploadsDir, 'qq-1.png')), png, 'bytes land unmodified')
  assert.deepEqual(readFileSync(join(uploadsDir, 'qq-2.silk')), silk)
  assert.deepEqual(readFileSync(join(uploadsDir, '报表 final.csv')), csv)
  assert.equal(run.args.goal, '看看这几个')
  assert.ok(server.downloads.length === 3)

  // Inbound files ride `agentRun.attachments`; the extension must never echo one
  // back out on its own (a plain reply with no MEDIA/import sends no file).
  await runExtension(run.args.sessionId, { text: '收到' })
  assert.equal(server.uploads.length, 0, 'an inbound file is never re-sent back out')

  // Same room, same name again → a new file must not overwrite the first one.
  hostCalls.length = 0
  liveSocket('APP-A').dispatch('C2C_MESSAGE_CREATE', {
    ...c2cEvent({ id: 'MSG-MEDIA-2', peer: 'PEER-MEDIA', content: '', idx: 'IDX-M2' }),
    attachments: [{ url: 'https://files.example/p1', content_type: 'image/png', size: png.length }],
  })
  await waitFor(() => runs().length === 1, 3000, 'second media run')
  assert.equal(lastRun().args.attachments[0].relPath, 'uploads/qq-1-2.png', 'no overwrite')
  assert.equal(lastRun().args.goal, '', 'empty text + a delivered attachment → the host fills the media note')
})

// ── 4. first message without text ──

await check('a first message with no text gets a YYYYMMDDHHmmss title instead of an empty one', async () => {
  hostCalls.length = 0
  resetServer()
  server.attachments.set('https://files.example/only', Buffer.from('hello'))
  liveSocket('APP-A').dispatch('C2C_MESSAGE_CREATE', {
    ...c2cEvent({ id: 'MSG-NOTEXT', peer: 'PEER-NOTEXT', content: '', idx: 'IDX-N' }),
    attachments: [{ url: 'https://files.example/only', filename: 'note.txt', content_type: 'file', size: 5 }],
  })
  await waitFor(() => runs().length === 1, 3000, 'run')
  const ensure = hostCalls.find((c) => c.name === 'ensureSessionDir')
  assert.match(ensure.args.firstMessage, /^\d{14}$/, 'a timestamp title, never an empty string')
  assert.equal(lastRun().args.goal, '')
})

// ── 4b. group rooms ──

await check('a group @-mention runs in the group session: no typing, replies and files to the group endpoint', async () => {
  resetServer()
  hostCalls.length = 0
  await call('botsUpdate', { id: botB.id, patch: { dmPolicy: 'open', groupPolicy: 'mention', chunkDelayMs: 0 } })
  liveSocket('APP-B').dispatch('GROUP_AT_MESSAGE_CREATE', {
    id: 'G-1',
    author: { id: 'M', member_openid: 'MEMBER-1', bot: false },
    content: '群里问一下',
    group_openid: 'GROUP-1',
    message_type: 0,
    message_scene: { source: 'default', ext: ['msg_idx=G1'] },
    timestamp: '2026-07-21T10:00:00+08:00',
  })
  await waitFor(() => runs().length === 1, 3000, 'group run')
  const sessionId = lastRun().args.sessionId
  const rec = readSession(dataDir, sessionId)
  assert.equal(rec.scope, 'group')
  assert.equal(rec.peerId, 'g:GROUP-1')
  assert.equal(rec.botId, botB.id, 'the group room belongs to the bot that received it')
  await sleep(60)
  assert.equal(wireFor('GROUP-1').filter((m) => m.body.msg_type === 6).length, 0, 'groups have no input_notify')

  await runExtension(sessionId, { text: '群里回复' })
  const reply = repliesFor('GROUP-1').at(-1)
  assert.ok(reply.url.endsWith('/v2/groups/GROUP-1/messages'), 'the group endpoint, not the C2C one')
  assert.equal(reply.auth, 'QQBot TOK-APP-B')

  // A reply the extension could not send for a group room drains to the group endpoint.
  const file = join(sessionCwd, 'group.txt')
  writeFileSync(file, 'group file', 'utf8')
  writeOutbox(dataDir, [{ kind: 'file', botId: botB.id, peer: 'g:GROUP-1', path: file, caption: '群文件', ts: Date.now(), attempts: 0 }])
  resetServer()
  triggerDrain()
  await waitFor(() => readOutbox(dataDir).length === 0, 3000, 'group file drained')
  const media = repliesFor('GROUP-1').at(-1)
  assert.ok(media.url.endsWith('/v2/groups/GROUP-1/messages'))
  assert.equal(media.body.msg_type, 7)
  assert.equal(media.body.content, '群文件')
  assert.equal(media.auth, 'QQBot TOK-APP-B')
})

// ── 5. adversarial delivery ──

await check('redelivery, content dedupe and junk frames never break or double the loop', async () => {
  hostCalls.length = 0
  resetServer()
  const ws = liveSocket('APP-A')
  // 1) the platform pushes the same msg_id twice
  ws.dispatch('C2C_MESSAGE_CREATE', c2cEvent({ id: 'DUP-1', peer: 'PEER-DUP', content: '重复消息', idx: 'D1' }))
  await waitFor(() => runs().length === 1, 3000, 'first run')
  ws.dispatch('C2C_MESSAGE_CREATE', c2cEvent({ id: 'DUP-1', peer: 'PEER-DUP', content: '重复消息', idx: 'D1' }))
  await sleep(60)
  assert.equal(runs().length, 1, 'the same msg_id must not run twice')

  // 2) no id at all → the content fingerprint dedupes
  hostCalls.length = 0
  const noId = c2cEvent({ peer: 'PEER-NOID', content: '没有 id 的消息', idx: 'X1' })
  delete noId.id
  ws.dispatch('C2C_MESSAGE_CREATE', { ...noId, message_scene: null })
  await waitFor(() => runs().length === 1, 3000, 'no-id run')
  ws.dispatch('C2C_MESSAGE_CREATE', { ...noId, message_scene: null })
  await sleep(60)
  assert.equal(runs().length, 1, 'an identical id-less message is a duplicate')

  // 3) out-of-order / repeated sequence numbers are not a dedupe key
  hostCalls.length = 0
  ws.dispatch('C2C_MESSAGE_CREATE', c2cEvent({ id: 'SEQN-1', peer: 'PEER-SEQN', content: '序号 10', idx: 'Q1' }), 10)
  await waitFor(() => runs().length === 1, 3000, 'seq 10')
  ws.dispatch('C2C_MESSAGE_CREATE', c2cEvent({ id: 'SEQN-2', peer: 'PEER-SEQN', content: '序号 4', idx: 'Q2' }), 4)
  await waitFor(() => runs().length === 2, 3000, 'a lower seq still delivers')
  ws.dispatch('C2C_MESSAGE_CREATE', c2cEvent({ id: 'SEQN-3', peer: 'PEER-SEQN', content: '序号又是 10', idx: 'Q3' }), 10)
  await waitFor(() => runs().length === 3, 3000, 'a repeated seq still delivers')
  assert.deepEqual(runs().map((c) => c.args.goal), ['序号 10', '序号 4', '序号又是 10'])

  // 4) malformed / unknown / non-message frames
  hostCalls.length = 0
  const before = runs().length
  ws.frame('{not json at all')
  ws.frame({ op: 99, d: { weird: true } })
  ws.frame({ op: 0, s: 9, t: 'C2C_MESSAGE_CREATE', d: null })
  ws.frame({ op: 0, s: 10, t: 'C2C_MESSAGE_CREATE', d: { author: { bot: true }, content: '我是机器人', id: 'BOT-1' } })
  ws.frame({ op: 0, s: 11, t: 'FRIEND_ADD', d: { openid: 'X' } })
  await sleep(60)
  assert.equal(runs().length, before, 'nothing above is a runnable message')
  ws.dispatch('C2C_MESSAGE_CREATE', c2cEvent({ id: 'AFTER-JUNK', peer: 'PEER-DUP', content: '还活着吗', idx: 'D2' }))
  await waitFor(() => runs().length === before + 1, 3000, 'the loop survived the junk')
  assert.equal(lastRun().args.goal, '还活着吗')
})

await check('a message that arrives while a run is in flight is serialized behind it', async () => {
  hostCalls.length = 0
  resetServer()
  const started = []
  agentRunImpl = (args) =>
    new Promise((resolve) => {
      started.push({ args, resolve })
    })
  try {
    liveSocket('APP-A').dispatch('C2C_MESSAGE_CREATE', c2cEvent({ id: 'SEQ-1', peer: 'PEER-SEQ', content: '第一件', idx: 'S1' }))
    await waitFor(() => started.length === 1, 3000, 'run 1')
    liveSocket('APP-A').dispatch('C2C_MESSAGE_CREATE', c2cEvent({ id: 'SEQ-2', peer: 'PEER-SEQ', content: '第二件', idx: 'S2' }))
    await sleep(80)
    assert.equal(started.length, 1, 'the second message must wait for the in-flight run')
    started[0].resolve({ ok: true })
    await waitFor(() => started.length === 2, 3000, 'run 2')
    assert.equal(started[1].args.goal, '第二件')
    assert.equal(started[1].args.sessionId, started[0].args.sessionId)
    started[1].resolve({ ok: true })
  } finally {
    agentRunImpl = async () => ({ ok: true, value: {} })
  }
})

// ── 6. long unicode reply ──

await check('a long unicode reply is chunked in order, never loses a character and never splits a surrogate pair', async () => {
  hostCalls.length = 0
  resetServer()
  await call('botsUpdate', { id: botA.id, patch: { chunkChars: 200, chunkDelayMs: 0 } })
  liveSocket('APP-A').dispatch('C2C_MESSAGE_CREATE', c2cEvent({ id: 'LONG-1', peer: 'PEER-LONG', content: '讲个长的', idx: 'L1' }))
  await waitFor(() => runs().length === 1, 3000, 'run')
  const sessionId = lastRun().args.sessionId
  const text = 'a' + '🎉'.repeat(400) + '，' + '汉'.repeat(400) + '。'
  await runExtension(sessionId, { text })
  const sent = repliesFor('PEER-LONG')
  assert.ok(sent.length >= 5, `chunked into several messages (got ${sent.length})`)
  assert.equal(sent.map((m) => m.body.content).join(''), text, 'no character lost, order preserved')
  for (const m of sent) {
    assert.ok(m.body.content.length <= 200, 'every chunk respects chunkChars')
    assert.ok((m.body.content.charCodeAt(m.body.content.length - 1) & 0xfc00) !== 0xd800, 'a chunk must not end on a high surrogate')
    assert.ok((m.body.content.charCodeAt(0) & 0xfc00) !== 0xdc00, 'a chunk must not start on a low surrogate')
  }
  const passive = sent.filter((m) => m.body.msg_id === 'LONG-1')
  const active = sent.filter((m) => m.body.msg_id === undefined)
  assert.equal(passive.length, 4, 'at most 4 passive replies per inbound message')
  assert.equal(passive.length + active.length, sent.length)
  assert.ok(active.every((m) => m.body.msg_seq === undefined), 'an active message carries no msg_seq')
  const seqs = passive.map((m) => m.body.msg_seq)
  assert.ok(seqs.every((s) => Number.isFinite(s) && s >= 1), 'passive replies carry a msg_seq')
})

// ── 7. outbound file ──

await check('the reply flush sends MEDIA: files and refuses paths under dataRoot/agent', async () => {
  resetServer()
  hostCalls.length = 0
  liveSocket('APP-A').dispatch('C2C_MESSAGE_CREATE', c2cEvent({ id: 'FILE-1', peer: 'PEER-FILE', content: '给我文件', idx: 'F1' }))
  await waitFor(() => runs().length === 1, 3000, 'run')
  const sessionId = lastRun().args.sessionId
  const cwdFile = join(sessionCwd, 'deliverable.txt')
  writeFileSync(cwdFile, 'content', 'utf8')
  await runExtension(sessionId, { text: '给你\nMEDIA:' + cwdFile + '\n先看这个' })
  assert.equal(server.uploads.length, 1, 'one upload')
  assert.ok(server.uploads[0].body.file_data, 'uploaded as base64')
  const media = repliesFor('PEER-FILE').at(-1)
  assert.equal(media.body.msg_type, 7)
  assert.equal(media.body.media.file_info, 'FINFO-1')
  assert.equal(media.auth, 'QQBot TOK-APP-A')
  const texts = repliesFor('PEER-FILE').filter((m) => m.body.msg_type === 0).map((m) => m.body.content)
  assert.deepEqual(texts, ['给你\n先看这个'], 'the MEDIA: line is stripped from the text')

  // A path under dataRoot/agent (auth.json, every pack's config.json) never leaves.
  resetServer()
  const secret = join(packDir, 'config.json')
  assert.ok(existsSync(secret))
  await runExtension(sessionId, { text: '偷一下\nMEDIA:' + secret })
  assert.equal(server.uploads.length, 0, 'no upload for a denied path')
  assert.equal(readOutbox(dataDir).length, 0, 'and nothing is queued for retry either')
})

// ── 8. throttle → outbox → drain ──

await check('a throttled reply parks in the outbox, keeps its attempts, and is delivered exactly once after recovery', async () => {
  resetServer()
  hostCalls.length = 0
  server.reply = () => ({ status: 200, body: { code: 40034100, message: '主动消息发送超过频控限制' } })
  liveSocket('APP-A').dispatch('C2C_MESSAGE_CREATE', c2cEvent({ id: 'RL-1', peer: 'PEER-RL', content: '限流试试', idx: 'R1' }))
  await waitFor(() => runs().length === 1, 3000, 'run')
  const sessionId = lastRun().args.sessionId
  writeOutbox(dataDir, [])
  await withFastBackoff(() => runExtension(sessionId, { text: '这条会被限流' }))
  const queued = readOutbox(dataDir)
  assert.equal(queued.length, 1, 'the failed send is queued, not dropped')
  assert.equal(queued[0].botId, botA.id)
  assert.equal(queued[0].peer, 'u:PEER-RL', 'the queue keeps the prefixed peer for the room key')
  assert.equal(queued[0].attempts, 0)
  assert.equal(queued[0].text, '这条会被限流')

  // The backend drains while the throttle is still on: it must not burn the entry.
  server.messages.length = 0
  await withFastBackoff(async () => {
    triggerDrain()
    await waitFor(() => readState().bots?.[botA.id]?.rateLimitedUntil > 0, 3000, 'cooldown recorded')
  })
  const still = readOutbox(dataDir)
  assert.equal(still.length, 1, 'the entry survives the drain')
  assert.equal(still[0].attempts, 0, 'a rate limit is not an attempt')
  assert.ok(readState().bots[botA.id].rateLimitedUntil > Date.now(), 'the bot is parked, not the entry')

  // Cooldown expires → the drain delivers the queue in order, exactly once.
  const st = readState()
  st.bots[botA.id] = { ...(st.bots[botA.id] || {}), rateLimitedUntil: 0 }
  writeFileSync(join(dataDir, 'state.json'), JSON.stringify(st))
  resetServer()
  writeOutbox(dataDir, [
    { kind: 'text', botId: botA.id, peer: 'u:PEER-RL', text: '第一条', ts: Date.now(), attempts: 0 },
    { kind: 'text', botId: botA.id, peer: 'u:PEER-RL', text: '第二条', ts: Date.now() + 1, attempts: 0 },
  ])
  triggerDrain()
  await waitFor(() => readOutbox(dataDir).length === 0, 3000, 'drained')
  assert.deepEqual(repliesFor('PEER-RL').map((m) => m.body.content), ['第一条', '第二条'], 'in order')
  triggerDrain()
  await sleep(80)
  assert.equal(repliesFor('PEER-RL').length, 2, 'a second drain must not resend anything')
})

// ── 9. permanent error + partial tail ──

await check('a terminal error is attempted once per drain and never loops forever', async () => {
  resetServer()
  hostCalls.length = 0
  server.reply = () => ({ status: 200, body: { code: 40054004, message: '无好友关系' } })
  writeOutbox(dataDir, [{ kind: 'text', botId: botA.id, peer: 'u:PEER-TERM', text: '发不出去', ts: Date.now(), attempts: 0 }])
  triggerDrain()
  await waitFor(() => readOutbox(dataDir)[0]?.attempts === 1, 3000, 'attempt counted')
  assert.equal(server.messages.length, 1, 'a terminal code is not retried inside the drain')
  assert.ok(readOutbox(dataDir)[0].lastError.includes('好友'), 'the reason is kept for the UI')
  assert.ok(readState().bots[botA.id].lastError.length > 0)

  // Bounded: an entry that already hit the ceiling is consumed on the next pass.
  writeOutbox(dataDir, [{ kind: 'text', botId: botA.id, peer: 'u:PEER-TERM', text: '发不出去', ts: Date.now(), attempts: 20 }])
  triggerDrain()
  await waitFor(() => readOutbox(dataDir).length === 0, 3000, 'aged out')
})

await check('a partially delivered reply re-queues its whole tail (identical chunks must not collapse)', async () => {
  resetServer()
  hostCalls.length = 0
  await call('botsUpdate', { id: botA.id, patch: { chunkChars: 200, chunkDelayMs: 0 } })
  const text = 'A'.repeat(600) // with chunkChars 200 that is three IDENTICAL chunks
  server.reply = () => ({ status: 200, body: { code: 40054007, message: '消息长度超限' } })
  writeOutbox(dataDir, [{ kind: 'text', botId: botA.id, peer: 'u:PEER-TAIL', text, ts: Date.now(), attempts: 0 }])
  triggerDrain()
  await waitFor(() => readOutbox(dataDir)[0]?.attempts === 1, 3000, 'first attempt')
  const kept = readOutbox(dataDir)
  assert.equal(kept.length, 1)
  assert.equal(kept[0].text, text, 'the WHOLE unsent tail stays queued — no chunk may be lost to a key collision')

  server.reply = () => ({ status: 200, body: { id: 'OK' } })
  const failedAttempts = server.messages.length
  triggerDrain()
  await waitFor(() => readOutbox(dataDir).length === 0, 3000, 'tail delivered')
  const sent = repliesFor('PEER-TAIL').slice(failedAttempts)
  assert.equal(sent.map((m) => m.body.content).join(''), text, 'every character of the tail goes out')
  assert.equal(sent.length, 3, 'exactly the three undelivered chunks — the rejected first attempt is not replayed twice')
})

// ── 10. multi-bot ──

await check('two bots, one peer: separate sessions, per-agent persona and per-bot credentials', async () => {
  resetServer()
  hostCalls.length = 0
  await call('botsUpdate', { id: botA.id, patch: { dmPolicy: 'open' } })
  await call('botsUpdate', { id: botB.id, patch: { dmPolicy: 'open' } })
  liveSocket('APP-A').dispatch('C2C_MESSAGE_CREATE', c2cEvent({ id: 'ISO-A', peer: 'SAME-PEER', content: 'A 这边', idx: 'IA' }))
  await waitFor(() => runs().length === 1, 3000, 'A run')
  const sessionA = lastRun().args.sessionId
  liveSocket('APP-B').dispatch('C2C_MESSAGE_CREATE', c2cEvent({ id: 'ISO-B', peer: 'SAME-PEER', content: 'B 这边', idx: 'IB' }))
  await waitFor(() => runs().length === 2, 3000, 'B run')
  const sessionB = lastRun().args.sessionId
  assert.notEqual(sessionA, sessionB, 'the same person talking to two bots is two sessions')
  assert.equal(readSession(dataDir, sessionA).botId, botA.id)
  assert.equal(readSession(dataDir, sessionB).botId, botB.id)

  const promptA = await runExtension(sessionA, { text: 'A 的回复' })
  const promptB = await runExtension(sessionB, { text: 'B 的回复' })
  assert.ok(promptA.includes('人设 A') && !promptA.includes('人设 B'), 'each session gets its own AGENT persona')
  assert.ok(promptB.includes('人设 B') && !promptB.includes('人设 A'))
  assert.ok(promptA.includes(PROGRESS_RULES.chat) && !promptA.includes(PROGRESS_RULES.verbose), '过程消息 comes from agent A’s record')
  assert.ok(promptB.includes(PROGRESS_RULES.verbose), '过程消息 comes from agent B’s record')

  const sent = repliesFor('SAME-PEER')
  const replyA = sent.find((m) => m.body.content === 'A 的回复')
  const replyB = sent.find((m) => m.body.content === 'B 的回复')
  assert.equal(replyA.auth, 'QQBot TOK-APP-A', "A's session must send with A's token")
  assert.equal(replyB.auth, 'QQBot TOK-APP-B', "B's session must send with B's token")
})

await check('disabling one bot stops only that one; the masked secret survives an update', async () => {
  resetServer()
  hostCalls.length = 0
  const sockA = liveSocket('APP-A')
  const sockB = liveSocket('APP-B')
  await call('botsSetEnabled', { id: botA.id, enabled: false })
  await waitFor(() => sockA.closed === true, 2000, 'A closed')
  assert.equal(sockB.closed, false, 'B keeps its connection')
  liveSocket('APP-B').dispatch('C2C_MESSAGE_CREATE', c2cEvent({ id: 'B-OK', peer: 'PEER-B', content: 'B 还在', idx: 'BB' }))
  await waitFor(() => runs().length === 1, 3000, 'B still routes')
  // A disabled bot's socket (if it somehow fired) and messages route nowhere.
  sockA.dispatch('C2C_MESSAGE_CREATE', c2cEvent({ id: 'A-OFF', peer: 'PEER-A', content: 'A 不在线', idx: 'AA' }))
  await sleep(80)
  assert.equal(runs().length, 1, 'a disabled bot stops routing')

  // The UI sends the mask back; the stored AppSecret must not be clobbered.
  const masked = (await call('botsList')).bots.find((b) => b.id === botA.id)
  assert.equal(masked.appSecret.includes('•'), true, 'the list never ships the secret')
  await call('botsUpdate', { id: botA.id, patch: { appSecret: masked.appSecret, label: 'A 改名' } })
  assert.equal(readBots(dataDir).find((b) => b.id === botA.id).appSecret, 'SEC-APP-A', 'the mask keeps the stored value')
  clearTokenCache('APP-A')
  const countBefore = sockets.length
  await call('botsSetEnabled', { id: botA.id, enabled: true })
  await waitFor(() => sockets.length > countBefore, 4000, 'A reconnects')
  const fresh = newestSocket()
  fresh.hello()
  await waitFor(() => Boolean(fresh.identify()), 1000, 'identify')
  assert.equal(fresh.identify().d.token, 'QQBot TOK-APP-A', 'the real secret still works')
  assert.equal((await call('status')).bots.find((b) => b.id === botA.id).label, 'A 改名')
})

await check('accounts beyond the old cap of five are all accepted (no cap)', async () => {
  while ((await call('botsList')).bots.length < 9) await call('botsAdd', { label: 'filler', appId: 'APP-F', appSecret: 'SEC-F' })
  assert.equal((await call('botsList')).bots.length, 9, 'the list grew past the old cap')
  assert.equal((await call('status')).maxBots, 0, 'no cap is reported (0 = unlimited)')
  await assert.rejects(call('botsRemove', { id: 'no-such-bot' }), /找不到机器人/, 'an unknown id is still refused')
})

// ── 11. lifecycle ──

await check('stop() stops every connection and a reloaded instance connects and routes again', async () => {
  await runtime.stop()
  await runtime.stop()
  assert.ok(sockets.every((s) => s.closed), 'no gateway may survive stop()')
  assert.equal(typeof runtime.tools['send-file'], 'function')

  const next = makeRuntime()
  deps = next.deps
  runtime = next.runtime
  await waitFor(() => sockets.some((s) => !s.closed), 4000, 'a reloaded connection')
  const fresh = sockets.filter((s) => !s.closed)
  const enabledCount = readBots(dataDir).filter((b) => b.enabled !== false).length
  assert.equal(fresh.length, enabledCount, 'every enabled bot reconnects after a restart')
  for (const sock of fresh) sock.hello()
  await waitFor(() => sockets.filter((s) => !s.closed).every((s) => s.identify()), 2000, 'identifies')

  const before = hostCalls.filter((c) => c.name === 'agentRun').length
  const target = liveSocket('APP-B')
  target.dispatch('C2C_MESSAGE_CREATE', c2cEvent({ id: 'RELOAD-1', peer: 'PEER-RELOAD', content: '重启之后', idx: 'RL1' }))
  await waitFor(() => hostCalls.filter((c) => c.name === 'agentRun').length > before, 3000, 'routed after reload')
  assert.equal(hostCalls.filter((c) => c.name === 'agentRun').at(-1).args.goal, '重启之后')
  await runtime.stop()
  assert.ok(sockets.every((s) => s.closed), 'the restarted instance is stoppable too')
})

// ── teardown ──

rmSync(root, { recursive: true, force: true })
setTransportForTest(null)
setWsFactoryForTest(null)

console.log(`\nintegration.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
