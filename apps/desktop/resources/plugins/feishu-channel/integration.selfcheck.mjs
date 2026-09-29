// feishu/integration.selfcheck.mjs — whole-channel offline integration test.
// fake WS frame → backend.js → inbound.js → host.ensureSessionDir/agentRun →
// (fake host runs the agent) → pi-extension.js → outbound.js REST → same fake
// platform. Seams = the pack's own http.js transport + lark.js WS/sleep.
// Covers contract §3/§3.5: cold start, inbound text/file, reply text/file,
// dedupe + split/malformed frames, in-flight run, chunking, title rule, rate
// limit / permanent error / recovery, multi-bot isolation + cap, lifecycle.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTransportForTest } from './http.js'
import { setSleepForTest, setWsFactoryForTest } from './lark.js'
import { register } from './backend.js'
import { createPiExtensions } from './pi-extension.js'
import { chunkText } from './protocol.js'
import { decodeFrame, encodeFrame, headerValue, HEADER_MESSAGE_ID, HEADER_TYPE } from './proto.js'
import { sessionIdForPeer, writeSession } from './sessionmap.js'
import { readOutbox, writeOutbox } from './outbox.js'
import { readStore } from './bots.js'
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
const eq = (actual, expected, label) =>
  assert.deepEqual(actual, expected, `${label}: ${JSON.stringify(actual)} !== ${JSON.stringify(expected)}`)
const tick = () => new Promise((resolve) => setImmediate(resolve))
async function settle(times = 12) { for (let i = 0; i < times; i++) await tick() }
async function waitFor(cond, label, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (cond()) return
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

// ── temp dataRoot + config ──
const root = mkdtempSync(join(tmpdir(), 'fatiao-feishu-integ-'))
process.env['FATIAO_DATA_ROOT'] = root
const packDir = join(root, 'agent', 'plugins', 'feishu-channel')
const dataDir = join(packDir, 'data')
const configFile = join(packDir, 'config.json')
mkdirSync(dataDir, { recursive: true })
const readConfigFile = () => (existsSync(configFile) ? JSON.parse(readFileSync(configFile, 'utf8')) : {})
const writeConfig = (cfg) => writeFileSync(configFile, JSON.stringify(cfg, null, 2), 'utf8')
const writeBots = (bots) => writeFileSync(join(dataDir, 'bots.json'), JSON.stringify({ version: 1, bots }, null, 2), 'utf8')
const readBots = () => readStore(dataDir).bots
writeBots([{
  id: 'bot-a', label: '机器人A', enabled: true, secret: { appId: 'cli_a', appSecret: 'secret-a' },
  persona: '你是A', dmPolicy: 'allowlist', allowedUserIds: ['ou_allowed'], groupPolicy: 'mention',
  chunkChars: 4000, chunkDelayMs: 1200, maxFileMB: 25, botAgent: '', createdAt: 1,
  lastError: '', lastErrorAt: 0, lastInboundAt: 0,
}])
writeConfig({ enabled: true, replyProgress: 'chat' })

// ── one fake platform for the whole channel ──
const platform = {
  requests: [], sends: [], uploads: [], resources: [],
  policy: null, // null = accept; 'rate' = HTTP 429; 'perm' = permanent platform error; fn(sent) = per-send
}
const json = (obj, status = 200) => ({
  status, ok: status < 400, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(obj)),
})
const appIdOf = (headers) => String(headers?.Authorization || '').replace(/^Bearer\s+token-/, '')
async function fakeFeishu(req) {
  const url = new URL(req.url)
  const path = url.pathname
  const appId = appIdOf(req.headers)
  platform.requests.push({ method: req.method, path, appId, body: req.body })
  if (path === '/callback/ws/endpoint') {
    const body = JSON.parse(String(req.body))
    return json({ code: 0, data: { URL: `wss://fake/connect?device_id=${body.AppID}&service_id=99`,
      ClientConfig: { ReconnectCount: -1, ReconnectInterval: 1, ReconnectNonce: 0, PingInterval: 30 } } })
  }
  if (path === '/open-apis/auth/v3/tenant_access_token/internal') {
    const body = JSON.parse(String(req.body))
    return json({ code: 0, tenant_access_token: `token-${body.app_id}`, expire: 7200 })
  }
  if (path === '/open-apis/bot/v3/info') {
    return json({ code: 0, bot: { app_name: `app-${appId}`, open_id: `ou_bot_${appId}`, activate_status: 2 } })
  }
  if (path === '/open-apis/im/v1/messages') {
    const verdict = typeof platform.policy === 'function' ? platform.policy(platform.sends.length, appId) : platform.policy
    if (verdict === 'rate') return json({ code: -1, msg: 'too many requests' }, 429)
    if (verdict === 'perm') return json({ code: 230013, msg: 'bot is not in the chat' })
    const body = JSON.parse(String(req.body))
    platform.sends.push({ appId, receiveId: body.receive_id, msgType: body.msg_type,
      content: JSON.parse(body.content), query: Object.fromEntries(url.searchParams.entries()) })
    return json({ code: 0, data: { message_id: `om_out_${platform.sends.length}` } })
  }
  if (path === '/open-apis/im/v1/files' || path === '/open-apis/im/v1/images') {
    const image = path.endsWith('/images')
    platform.uploads.push({ appId, kind: image ? 'image' : 'file',
      body: Buffer.isBuffer(req.body) ? req.body : Buffer.from(String(req.body ?? '')) })
    return json({ code: 0, data: image ? { image_key: 'image_key_1' } : { file_key: 'file_key_1' } })
  }
  if (path.startsWith('/open-apis/im/v1/messages/') && path.includes('/resources/')) {
    platform.resources.push({ appId, type: url.searchParams.get('type'), path })
    return { status: 200, ok: true, headers: {}, body: Buffer.from('INBOUND-FILE-BYTES') }
  }
  throw new Error(`unexpected request: ${req.method} ${req.url}`)
}
setTransportForTest(fakeFeishu)

// ── fake WebSocket ──
const sockets = []
class FakeSocket {
  constructor(url) {
    this.url = url
    this.sent = []
    this.listeners = new Map()
    this.closed = false
    this.opened = false
    sockets.push(this)
  }
  addEventListener(type, fn) { this.listeners.set(type, [...(this.listeners.get(type) || []), fn]) }
  emit(type, event) { for (const fn of [...(this.listeners.get(type) || [])]) fn(event) }
  send(bytes) {
    if (this.closed) throw new Error('send on a closed socket')
    this.sent.push(Buffer.from(bytes))
  }
  close() {
    if (this.closed) return
    this.closed = true
    this.emit('close', {})
  }
  open() { this.opened = true; this.emit('open', {}) }
  message(data) { this.emit('message', { data }) }
  frames() { return this.sent.map((b) => decodeFrame(b)) }
  acks() { return this.frames().filter((f) => f.method === 1 && headerValue(f, HEADER_TYPE) === 'event') }
  pings() { return this.frames().filter((f) => f.method === 0 && headerValue(f, HEADER_TYPE) === 'ping') }
}
setWsFactoryForTest((url) => new FakeSocket(url))
setSleepForTest(async () => {}) // reconnect backoff must not slow the test
const socketFor = (appId) => sockets.findLast((s) => s.url.includes(`device_id=${appId}`) && !s.closed)
const openSockets = () => sockets.filter((s) => !s.closed)
async function openAll() {
  for (const sock of sockets.filter((s) => !s.closed && !s.opened)) sock.open()
  await settle(4)
}
// Interval bookkeeping: the disposer must kill every timer it created.
const realSetInterval = globalThis.setInterval
const realClearInterval = globalThis.clearInterval
const liveIntervals = new Set()
globalThis.setInterval = (fn, ms, ...args) => {
  const t = realSetInterval(fn, ms, ...args)
  liveIntervals.add(t)
  return t
}
globalThis.clearInterval = (t) => {
  liveIntervals.delete(t)
  realClearInterval(t)
}

// ── fake host bridge ──
const host = {
  calls: [], ensured: [], runs: [], cancels: [], prompts: [], logs: [],
  blockRun: null, reply: null, failRun: false, ensureDirOverride: null, reboundOnce: new Set(),
}
const services = new Map()
const tools = new Map()
const lifecycleHandlers = []
let settledHandler = null
async function hostCall(name, args) {
  host.calls.push({ name, args })
  if (name === 'setPluginConfig') {
    writeConfig({ ...readConfigFile(), ...(args?.patch || {}) })
    return { ok: true }
  }
  if (name === 'getPluginConfig') return readConfigFile()
  if (name === 'ensureSessionDir') {
    const requested = String(args?.sessionId || '')
    host.ensured.push(args)
    const rebind = host.ensureDirOverride
    const granted = rebind && rebind.requested === requested && !host.reboundOnce.has(requested) ? rebind.granted : requested
    if (granted !== requested) host.reboundOnce.add(requested)
    return { sessionId: granted, absolutePath: join(root, 'sessions', granted), relativeDir: join('sessions', granted) }
  }
  if (name === 'agentRun') return runAgent(args)
  if (name === 'agentCancel') {
    host.cancels.push(args)
    return { ok: true, value: { alreadyIdle: false } }
  }
  throw new Error(`unexpected host call: ${name}`)
}
const bridge = {
  dataRoot: root,
  host: { call: hostCall },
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
function fakePi() {
  const hooks = new Map()
  return {
    on(name, fn) {
      hooks.set(name, [...(hooks.get(name) || []), fn])
    },
    async fire(name, event) {
      const results = []
      for (const fn of hooks.get(name) || []) results.push(await fn(event))
      return results
    },
  }
}
/** Runs the "agent": real PORT B extension + real outbound against the fake platform. */
async function runAgent(args) {
  host.runs.push(args)
  if (host.blockRun) await host.blockRun.promise
  if (host.failRun) return { ok: false, message: '模拟失败' }
  const pi = fakePi()
  const api = {
    slug: 'feishu-channel', dataRoot: root, dataDir, sessionId: args.sessionId, cwd: root,
    hostCall: (n, a) => hostCall(n, a), log: (m) => host.logs.push(String(m)),
  }
  for (const fn of createPiExtensions(api).agentHooks) fn(pi)
  host.prompts.push((await pi.fire('before_agent_start', { systemPrompt: 'BASE' }))[0]?.systemPrompt)
  const reply = typeof host.reply === 'function' ? host.reply(args) : host.reply
  if (reply) await pi.fire('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: reply }] } })
  await pi.fire('agent_settled', {})
  return { ok: true, value: {} }
}

// ── event builders ──
let eventSeq = 0
function eventBody({ eventId, messageId, openId = 'ou_allowed', chatId = 'oc_1', chatType = 'p2p',
  type = 'text', content = '{"text":"你好"}', mentions, senderType = 'user' } = {}) {
  return {
    header: { event_id: eventId || `ev_${++eventSeq}`, event_type: 'im.message.receive_v1', create_time: String(Date.now()) },
    event: {
      sender: { sender_id: { open_id: openId, user_id: `u_${openId}` }, sender_type: senderType },
      message: { message_id: messageId, chat_id: chatId, chat_type: chatType, message_type: type, content,
        ...(mentions ? { mentions } : {}), create_time: String(Date.now()) },
    },
  }
}
function frameFor(body, { messageId = body.event.message.message_id, sum = 0, seq = 0 } = {}) {
  const headers = [
    { key: HEADER_TYPE, value: 'event' },
    { key: HEADER_MESSAGE_ID, value: messageId },
  ]
  if (sum > 0) headers.push({ key: 'sum', value: String(sum) }, { key: 'seq', value: String(seq) })
  return { seqId: 1, logId: 2, service: 99, method: 1, headers, payload: Buffer.from(JSON.stringify(body), 'utf8') }
}
const frameBytes = (body, opts) => encodeFrame(frameFor(body, opts))
const liveSocketFor = (appId) => {
  const sock = socketFor(appId)
  assert.ok(sock, `live socket for ${appId}`)
  return sock
}
async function deliver(appId, body, opts) {
  const sock = liveSocketFor(appId)
  sock.message(frameBytes(body, opts))
  await settle()
  return sock
}

// ── boot ──
const disposer = register(bridge)

await check('cold start: one connection for the enabled bot, handshake + ping + identity', async () => {
  await callService('setDataRoot', { root })
  await waitFor(() => socketFor('cli_a'), 'bot A socket')
  const handshakes = platform.requests.filter((r) => r.path === '/callback/ws/endpoint')
  eq(handshakes.length, 1, 'exactly one handshake on cold start')
  eq(JSON.parse(String(handshakes[0].body)).AppID, 'cli_a', 'handshake carries only bot A appId')
  await openAll()
  const sock = liveSocketFor('cli_a')
  await waitFor(() => sock.pings().length > 0, 'the open socket pings')
  eq(sock.pings()[0].service, 99, 'ping uses the service_id from the endpoint URL')
  const status = await callService('status')
  eq(status.enabled, true, 'channel enabled')
  eq(status.bots.map((b) => b.state), ['online'], 'bot online')
  eq(status.bots[0].appName, 'app-cli_a', 'identity probed')
  eq(status.bots[0].botOpenId, 'ou_bot_cli_a', 'bot open_id for @-detection')
})

await check('inbound text: ensureSessionDir + agentRun args, reply to the right peer/bot', async () => {
  host.reply = (args) => `收到：${args.goal}`
  platform.sends.length = 0
  host.ensured.length = 0
  host.runs.length = 0
  host.prompts.length = 0
  await deliver('cli_a', eventBody({ eventId: 'ev_text_1', messageId: 'om_1', content: '{"text":"你好 发条"}' }))
  eq(host.ensured.length, 1, 'one ensureSessionDir')
  const expected = sessionIdForPeer('bot-a|chat:oc_1')
  eq(host.ensured[0].sessionId, expected, 'session id = sha1(botId|peerKey)')
  eq(host.ensured[0].firstMessage, '你好 发条', 'first message titles the session')
  eq(host.ensured[0].permissionMode, { approvals: 'auto' }, 'ensureSessionDir gets auto approvals')
  eq(host.runs.length, 1, 'one agent run')
  eq(host.runs[0].goal, '你好 发条', 'goal is the user text')
  eq(host.runs[0].sessionId, expected, 'run targets that session')
  eq(host.runs[0].permissionMode, { approvals: 'auto' }, 'run gets auto approvals')
  eq('attachments' in host.runs[0], false, 'no attachments for a text-only message')
  await waitFor(() => platform.sends.length === 1, 'the reply was sent')
  eq(platform.sends[0].appId, 'cli_a', 'reply used bot A credentials')
  eq(platform.sends[0].receiveId, 'oc_1', 'reply went to the originating chat')
  eq(platform.sends[0].msgType, 'text', 'reply is a text message')
  eq(platform.sends[0].content.text, '收到：你好 发条', 'reply carries the agent text')
  assert.ok(host.prompts[0].includes('你是A'), 'the run went through the channel persona')
  assert.ok(host.prompts[0].includes('Feishu/Lark chat'), 'channel appendix present')
})

await check('sticky session: the second message reuses it and gets no second title', async () => {
  host.ensured.length = 0
  host.runs.length = 0
  await deliver('cli_a', eventBody({ eventId: 'ev_text_2', messageId: 'om_2', content: '{"text":"再来一件"}' }))
  eq(host.ensured.length, 1, 'ensured again')
  eq('firstMessage' in host.ensured[0], false, 'title only on the first message')
  eq(host.runs[0].sessionId, sessionIdForPeer('bot-a|chat:oc_1'), 'same session')
})

await check('inbound file: lands in uploads/ and rides agentRun as a relative attachment', async () => {
  host.reply = null
  host.runs.length = 0
  platform.resources.length = 0
  await deliver('cli_a', eventBody({
    eventId: 'ev_file_1', messageId: 'om_file_1', chatId: 'oc_files', type: 'file',
    content: '{"file_key":"fk_1","file_name":"报告 数据.txt"}',
  }))
  eq(host.runs.length, 1, 'a file-only message still runs')
  eq(host.runs[0].goal, '', 'no text → empty goal (host appends the attachment note)')
  eq(host.runs[0].attachments.length, 1, 'one attachment')
  eq(host.runs[0].attachments[0].relPath, 'uploads/报告 数据.txt', 'relative path keeps the name')
  eq(host.runs[0].attachments[0].size, 'INBOUND-FILE-BYTES'.length, 'size matches the bytes')
  eq(platform.resources[0].appId, 'cli_a', 'resource downloaded with bot A credentials')
  const onDisk = join(root, 'sessions', host.runs[0].sessionId, 'uploads', '报告 数据.txt')
  assert.ok(existsSync(onDisk), 'the file is on disk')
  eq(readFileSync(onDisk, 'utf8'), 'INBOUND-FILE-BYTES', 'content intact')
  // File-only first turn: the title is the local timestamp, never an empty string.
  const ensured = host.ensured[host.ensured.length - 1]
  eq(ensured.sessionId, sessionIdForPeer('bot-a|chat:oc_files'), 'file chat session id')
  assert.ok(/^\d{14}$/.test(String(ensured.firstMessage)), `timestamp title, got ${ensured.firstMessage}`)
})

await check('reply file: MEDIA: line becomes an upload + file message on the same chat', async () => {
  const filePath = join(root, 'deliverables', 'report.txt')
  mkdirSync(join(root, 'deliverables'), { recursive: true })
  writeFileSync(filePath, 'outbound-payload-42', 'utf8')
  host.reply = () => `文件给你\nMEDIA:${filePath}`
  platform.sends.length = 0
  platform.uploads.length = 0
  host.runs.length = 0
  await deliver('cli_a', eventBody({ eventId: 'ev_media', messageId: 'om_media', chatId: 'oc_media', content: '{"text":"发文件"}' }))
  await waitFor(() => platform.sends.length >= 2, 'text + file message')
  eq(platform.sends[0].msgType, 'text', 'text first')
  eq(platform.sends[0].content.text, '文件给你', 'the MEDIA line is stripped from the text')
  eq(platform.sends[1].msgType, 'file', 'file message second')
  eq(platform.sends[1].receiveId, 'oc_media', 'file goes to the same chat')
  eq(platform.sends[1].appId, 'cli_a', 'file uses the owning bot credentials')
  eq(platform.sends[1].content.file_key, 'file_key_1', 'the uploaded key is referenced')
  eq(platform.uploads.length, 1, 'one upload')
  assert.ok(platform.uploads[0].body.includes(Buffer.from('outbound-payload-42')), 'upload carries the bytes')
  assert.ok(platform.uploads[0].body.toString('utf8').includes('report.txt'), 'upload carries the file name')
})

await check('dedupe: the same event delivered twice runs once and replies once', async () => {
  host.reply = () => '只回一次'
  platform.sends.length = 0
  host.runs.length = 0
  const body = eventBody({ eventId: 'ev_dup', messageId: 'om_dup', chatId: 'oc_dup', content: '{"text":"重复投递"}' })
  await deliver('cli_a', body)
  await deliver('cli_a', body)
  eq(host.runs.length, 1, 'one run for two deliveries')
  await waitFor(() => platform.sends.length === 1, 'one reply')
  await settle()
  eq(platform.sends.length, 1, 'still one reply')
})

await check('split frames: out-of-order + duplicated parts reassemble once and ACK once', async () => {
  host.reply = null
  host.runs.length = 0
  const body = eventBody({ eventId: 'ev_split', messageId: 'om_split', chatId: 'oc_split', content: '{"text":"分片"}' })
  const sock = liveSocketFor('cli_a')
  const acksBefore = sock.acks().length
  const base = frameFor(body)
  const mid = Math.ceil(base.payload.length / 2)
  const split = (seq, part) => ({
    ...base,
    headers: [
      { key: HEADER_TYPE, value: 'event' },
      { key: HEADER_MESSAGE_ID, value: 'om_split' },
      { key: 'sum', value: '2' },
      { key: 'seq', value: String(seq) },
    ],
    payload: part,
  })
  // seq=1 first (incomplete), seq=0 (completes), then both parts duplicated.
  const parts = [base.payload.subarray(mid), base.payload.subarray(0, mid)]
  for (const frame of [split(1, parts[0]), split(0, parts[1]), split(0, parts[1]), split(1, parts[0])]) {
    sock.message(encodeFrame(frame))
    await settle(4)
  }
  await waitFor(() => host.runs.length >= 1, 'the reassembled event ran')
  await settle()
  eq(host.runs.length, 1, 'reassembly + dedupe leave exactly one run')
  const acks = sock.acks()
  // Two complete reassemblies: every complete message is ACKed (the server must
  // stop redelivering); dedupe keeps it from becoming a second run.
  eq(acks.length, acksBefore + 2, 'one ACK per complete reassembly')
  for (const ack of acks.slice(acksBefore)) {
    eq(headerValue(ack, HEADER_MESSAGE_ID), 'om_split', 'ACK echoes the message id')
    eq(JSON.parse(ack.payload.toString('utf8')), { code: 200 }, 'ACK payload')
  }
})

await check('malformed frame does not kill the loop', async () => {
  host.reply = null
  host.runs.length = 0
  liveSocketFor('cli_a').message(Buffer.from([0xff, 0xee, 0x00, 0x7f, 0x01, 0x02]))
  await settle()
  await deliver('cli_a', eventBody({ eventId: 'ev_after_garbage', messageId: 'om_after_garbage', chatId: 'oc_alive', content: '{"text":"还活着"}' }))
  eq(host.runs.length, 1, 'the next valid frame is processed')
})

await check('message during an in-flight run: no loss, per-chat order preserved', async () => {
  host.reply = (args) => `回复：${args.goal}`
  platform.sends.length = 0
  host.runs.length = 0
  let release
  host.blockRun = { promise: new Promise((resolve) => { release = resolve }) }
  await deliver('cli_a', eventBody({ eventId: 'ev_busy_1', messageId: 'om_busy_1', chatId: 'oc_busy', content: '{"text":"第一条"}' }))
  await waitFor(() => host.runs.length === 1, 'first run started')
  await deliver('cli_a', eventBody({ eventId: 'ev_busy_2', messageId: 'om_busy_2', chatId: 'oc_busy', content: '{"text":"第二条"}' }))
  await settle(20)
  eq(host.runs.length, 1, 'the second message waits for the in-flight run')
  release()
  host.blockRun = null
  await waitFor(() => host.runs.length === 2, 'second run dispatched')
  eq(host.runs.map((r) => r.goal), ['第一条', '第二条'], 'both messages delivered in order')
  await waitFor(() => platform.sends.length === 2, 'both replies')
  eq(platform.sends.map((s) => s.content.text), ['回复：第一条', '回复：第二条'], 'replies in order')
})

await check('long unicode reply: chunks stay <= chunkChars, order preserved, nothing lost', async () => {
  writeBots(readBots().map((b) => (b.id === 'bot-a' ? { ...b, chunkChars: 200 } : b)))
  await callService('sync')
  const text = '发条😀测试。'.repeat(60)
  const chunks = chunkText(text, 200)
  assert.ok(chunks.length >= 2, `expected a split (${chunks.length})`)
  host.reply = () => text
  platform.sends.length = 0
  host.runs.length = 0
  await deliver('cli_a', eventBody({ eventId: 'ev_long', messageId: 'om_long', chatId: 'oc_long', content: '{"text":"长文本"}' }))
  // Real 1.2s chunk gaps: wait for every chunk, then verify.
  await waitFor(() => platform.sends.length === chunks.length, 'all chunks sent', 8000)
  await settle(5)
  const sent = platform.sends.filter((s) => s.msgType === 'text').map((s) => s.content.text)
  eq(sent.length, chunks.length, 'one send per chunk')
  assert.ok(sent.every((c) => c.length <= 200), 'every chunk respects chunkChars')
  eq(sent.join(''), text, 'order preserved, no character lost')
  writeBots(readBots().map((b) => (b.id === 'bot-a' ? { ...b, chunkChars: 4000 } : b)))
  await callService('sync')
})

await check('inbound text is long-tracked: unicode survives into the goal untouched', async () => {
  host.reply = null
  host.runs.length = 0
  const text = '线😀'.repeat(300) + '\n第二行 emoji 🚀🇨🇳'
  await deliver('cli_a', eventBody({ eventId: 'ev_in_long', messageId: 'om_in_long', chatId: 'oc_in_long', content: JSON.stringify({ text }) }))
  eq(host.runs.length, 1, 'run dispatched')
  eq(host.runs[0].goal, text, 'the goal is byte-for-byte the inbound text')
})

await check('rate limit: the entry stays queued, order kept, attempts not burned', async () => {
  writeOutbox(dataDir, [])
  await callService('drainOutbox') // no-op on an empty queue
  writeOutbox(dataDir, [
    { kind: 'text', botId: 'bot-a', peer: 'chat:oc_1', chatId: 'oc_1', text: '限流一', ts: Date.now(), attempts: 0 },
    { kind: 'text', botId: 'bot-a', peer: 'chat:oc_1', chatId: 'oc_1', text: '限流二', ts: Date.now() + 1, attempts: 0 },
  ])
  platform.policy = 'rate'
  platform.sends.length = 0
  eq(await callService('drainOutbox'), 0, 'nothing delivered while throttled')
  platform.policy = null
  const queued = readOutbox(dataDir)
  eq(queued.map((e) => e.text), ['限流一', '限流二'], 'both entries still queued in order')
  eq(queued.map((e) => Number(e.attempts) || 0), [0, 0], 'a rate limit is never an attempt')
  eq(platform.sends.length, 0, 'no partial send leaked out')
  eq(await callService('drainOutbox'), 2, 'recovery delivers both')
  eq(platform.sends.map((s) => s.content.text), ['限流一', '限流二'], 'in order')
  eq(readOutbox(dataDir).length, 0, 'queue drained')
  eq(await callService('drainOutbox'), 0, 'a second drain sends nothing (exactly once)')
})

await check('permanent error: bounded attempts, then dropped — never an infinite retry', async () => {
  writeOutbox(dataDir, [{ kind: 'text', botId: 'bot-a', peer: 'chat:oc_1', chatId: 'oc_1', text: '永久失败', ts: Date.now(), attempts: 0 }])
  platform.policy = 'perm'
  platform.sends.length = 0
  await callService('drainOutbox')
  const queued = readOutbox(dataDir)
  eq(queued.length, 1, 'still queued after one failure')
  eq(Number(queued[0].attempts), 1, 'a real failure burns one attempt')
  eq(platform.sends.length, 0, 'never delivered')
  for (let i = 0; i < 25; i++) await callService('drainOutbox') // attempt cap, then dropped
  eq(readOutbox(dataDir).length, 0, 'the entry is dropped after the attempt cap')
  eq(platform.sends.length, 0, 'no send ever went out')
  platform.policy = null
})

await check('partial send: only the unsent chunks are queued, recovery sends exactly once', async () => {
  writeBots(readBots().map((b) => (b.id === 'bot-a' ? { ...b, chunkChars: 200 } : b)))
  await callService('sync')
  writeOutbox(dataDir, [])
  platform.sends.length = 0
  platform.policy = (sentCount) => (sentCount >= 1 ? 'perm' : null)
  // Distinct halves: identical text would make the "no duplicate" check a
  // tautology (and hide a wrongly re-queued first chunk).
  const text = '甲乙丙。'.repeat(50) + '丁戊己。'.repeat(50) // 400 chars → 2 chunks
  host.reply = () => text
  host.runs.length = 0
  await deliver('cli_a', eventBody({ eventId: 'ev_partial', messageId: 'om_partial', chatId: 'oc_partial', content: '{"text":"分批"}' }))
  await waitFor(() => readOutbox(dataDir).length > 0, 'the unsent chunks were queued')
  const queued = readOutbox(dataDir)
  assert.ok(queued.length >= 1, 'queued remaining chunks')
  eq(platform.sends.length, 1, 'only the first chunk was accepted')
  const alreadySent = platform.sends.map((s) => s.content.text)
  const overlap = queued.filter((e) => alreadySent.includes(e.text))
  assert.ok(overlap.length === 0, `no already-sent chunk is queued: sent=${JSON.stringify(alreadySent)} queued=${JSON.stringify(queued.map((e) => e.text))}`)
  platform.policy = null
  await callService('drainOutbox')
  await waitFor(() => readOutbox(dataDir).length === 0, 'queue drained')
  eq(platform.sends.map((s) => s.content.text).join(''), text, 'every chunk delivered exactly once, in order')
  writeBots(readBots().map((b) => (b.id === 'bot-a' ? { ...b, chunkChars: 4000 } : b)))
  await callService('sync')
})

await check('multi-bot: same peer under two bots = two sessions, personas and tokens stay apart', async () => {
  const added = await callService('botsAdd', {
    id: 'bot-b', label: '机器人B', appId: 'cli_b', appSecret: 'secret-b',
    persona: '你是B', dmPolicy: 'allowlist', allowedUserIds: ['ou_allowed'],
  })
  assert.ok(added.bot.id, 'bot B stored')
  await waitFor(() => socketFor('cli_b'), 'bot B connects')
  await openAll()
  platform.sends.length = 0
  host.runs.length = 0
  host.prompts.length = 0
  host.reply = (args) => `答：${args.goal}`
  await deliver('cli_a', eventBody({ eventId: 'ev_same_a', messageId: 'om_same_a', chatId: 'oc_same', openId: 'ou_allowed', content: '{"text":"同一个人"}' }))
  await deliver('cli_b', eventBody({ eventId: 'ev_same_b', messageId: 'om_same_b', chatId: 'oc_same', openId: 'ou_allowed', content: '{"text":"同一个人"}' }))
  eq(host.runs.length, 2, 'both bots ran')
  const sidA = sessionIdForPeer('bot-a|chat:oc_same')
  const sidB = sessionIdForPeer('bot-b|chat:oc_same')
  assert.notEqual(sidA, sidB, 'same peer → two session ids')
  eq(host.runs.map((r) => r.sessionId), [sidA, sidB], 'one run per bot session')
  assert.ok(host.prompts[0].includes('你是A') && !host.prompts[0].includes('你是B'), 'run A got persona A only')
  assert.ok(host.prompts[1].includes('你是B') && !host.prompts[1].includes('你是A'), 'run B got persona B only')
  await waitFor(() => platform.sends.length === 2, 'both replies')
  const sendA = platform.sends.find((s) => s.appId === 'cli_a')
  const sendB = platform.sends.find((s) => s.appId === 'cli_b')
  eq(sendA.receiveId, 'oc_same', 'A replies into the shared chat')
  eq(sendB.receiveId, 'oc_same', 'B replies into the shared chat')
  eq(sendA.content.text, '答：同一个人', 'A answer')
  eq(sendB.content.text, '答：同一个人', 'B answer')
})

await check('disabling one bot stops only that bot', async () => {
  const sockB = socketFor('cli_b')
  await callService('botsSetEnabled', { id: 'bot-b', enabled: false })
  await waitFor(() => sockB.closed, 'bot B socket closed')
  assert.ok(socketFor('cli_a'), 'bot A stays connected')
  host.reply = () => 'A 还在'
  platform.sends.length = 0
  host.runs.length = 0
  await deliver('cli_a', eventBody({ eventId: 'ev_a_alive', messageId: 'om_a_alive', chatId: 'oc_alive', content: '{"text":"在吗"}' }))
  eq(host.runs.length, 1, 'bot A still takes messages')
  await waitFor(() => platform.sends.length === 1, 'A still replies')
  eq(platform.sends[0].appId, 'cli_a', 'reply from A')
  eq((await callService('status')).bots.find((b) => b.id === 'bot-b').state, 'disabled', 'status marks B disabled')
  await callService('botsSetEnabled', { id: 'bot-b', enabled: true })
  await waitFor(() => socketFor('cli_b'), 'B reconnects')
  await openAll()
})

await check('a rate limit parks only the bot that hit it (multi-bot isolation)', async () => {
  writeOutbox(dataDir, [])
  writeOutbox(dataDir, [
    { kind: 'text', botId: 'bot-a', peer: 'chat:oc_cool_a', chatId: 'oc_cool_a', text: 'A 被限流', ts: Date.now(), attempts: 0 },
    { kind: 'text', botId: 'bot-b', peer: 'chat:oc_cool_b', chatId: 'oc_cool_b', text: 'B 不受影响', ts: Date.now() + 1, attempts: 0 },
  ])
  platform.policy = (n, appId) => (appId === 'cli_a' ? 'rate' : null)
  platform.sends.length = 0
  eq(await callService('drainOutbox'), 1, 'the other bot is delivered in the same pass')
  eq(platform.sends.map((s) => s.appId), ['cli_b'], 'the send came from bot B')
  const queued = readOutbox(dataDir)
  eq(queued.map((e) => e.text), ['A 被限流'], 'only the throttled bot stays queued')
  eq(queued.map((e) => Number(e.attempts) || 0), [0], 'a rate limit is never an attempt')
  platform.policy = null
  eq(await callService('drainOutbox'), 1, 'recovery delivers it')
  eq(readOutbox(dataDir).length, 0, 'queue drained')
})

await check('disabling a bot mid-run stops its pending reply', async () => {
  let release
  host.blockRun = { promise: new Promise((resolve) => { release = resolve }) }
  host.reply = () => 'B 的迟到回复'
  platform.sends.length = 0
  host.runs.length = 0
  await deliver('cli_b', eventBody({ eventId: 'ev_b_late', messageId: 'om_b_late', chatId: 'oc_b_late', content: '{"text":"慢回复"}' }))
  await waitFor(() => host.runs.length === 1, 'B run in flight')
  await callService('botsSetEnabled', { id: 'bot-b', enabled: false })
  release()
  host.blockRun = null
  await settle(30)
  eq(platform.sends.length, 0, 'a disabled bot does not send its late reply')
  await callService('botsSetEnabled', { id: 'bot-b', enabled: true })
  await waitFor(() => socketFor('cli_b'), 'B reconnects')
  await openAll()
})

await check('a failed run still gets a failure notice on the right chat', async () => {
  host.failRun = true
  host.reply = null
  platform.sends.length = 0
  host.runs.length = 0
  await deliver('cli_a', eventBody({ eventId: 'ev_run_fail', messageId: 'om_run_fail', chatId: 'oc_run_fail', content: '{"text":"会失败"}' }))
  await waitFor(() => platform.sends.length === 1, 'failure notice sent')
  eq(platform.sends[0].appId, 'cli_a', 'failure notice uses bot A')
  eq(platform.sends[0].receiveId, 'oc_run_fail', 'failure notice goes to the originating chat')
  assert.ok(platform.sends[0].content.text.includes('处理失败'), `notice wording: ${platform.sends[0].content.text}`)
  host.failRun = false
})

await check('the 5-bot cap refuses the 6th app', async () => {
  for (let i = 3; i <= 5; i++) {
    await callService('botsAdd', { id: `bot-f${i}`, label: `填充${i}`, appId: `cli_f${i}`, appSecret: 's' })
  }
  eq(readBots().length, 5, 'five apps stored')
  const err = await callService('botsAdd', { id: 'bot-f6', label: '第六个', appId: 'cli_f6', appSecret: 's' }).catch((e) => e)
  assert.ok(err instanceof Error && /最多只能添加 5 个机器人/.test(err.message), `6th refused: ${err && err.message}`)
  for (const id of ['bot-f3', 'bot-f4', 'bot-f5']) await callService('botsRemove', { id })
  await settle()
})

await check('fail-closed: sessions without a record or with a deleted bot never send', async () => {
  const wireExtension = (sessionId) => {
    const pi = fakePi()
    const api = {
      slug: 'feishu-channel', dataRoot: root, dataDir, sessionId, cwd: root,
      hostCall: (n, a) => hostCall(n, a), log: () => {},
    }
    for (const fn of createPiExtensions(api).agentHooks) fn(pi)
    return pi
  }
  platform.sends.length = 0
  // 1. A session the pack has no record for: not a channel conversation.
  const unknown = wireExtension('plugin_sess_feishu_9999999999999999')
  await unknown.fire('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: '不该发' }] } })
  await unknown.fire('agent_settled', {})
  eq(platform.sends.length, 0, 'unknown session sends nothing')
  // 2. A record whose bot was deleted: no credentials to send with.
  const ghost = 'plugin_sess_feishu_8888888888888888'
  writeSession(dataDir, ghost, { botId: 'bot-gone', peerId: 'chat:oc_ghost', chatId: 'oc_ghost', chatType: 'p2p' })
  const orphan = wireExtension(ghost)
  await orphan.fire('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: '也不该发' }] } })
  await orphan.fire('agent_settled', {})
  eq(platform.sends.length, 0, 'deleted-bot session sends nothing')
})

await check('outbox drain honors the bot file-size limit (no bypass on retry)', async () => {
  writeBots(readBots().map((b) => (b.id === 'bot-a' ? { ...b, maxFileMB: 1 } : b)))
  await callService('sync')
  writeOutbox(dataDir, [])
  platform.sends.length = 0
  platform.uploads.length = 0
  const big = join(root, 'deliverables', 'big.bin')
  writeFileSync(big, Buffer.alloc(2 * 1024 * 1024, 7))
  host.reply = () => `太大\nMEDIA:${big}`
  host.runs.length = 0
  await deliver('cli_a', eventBody({ eventId: 'ev_big', messageId: 'om_big', chatId: 'oc_big', content: '{"text":"大文件"}' }))
  await waitFor(() => readOutbox(dataDir).length > 0, 'the over-limit file was queued')
  eq(platform.uploads.length, 0, 'the live send refuses to upload an over-limit file')
  eq(platform.sends.filter((s) => s.msgType === 'file').length, 0, 'no file message on the first attempt')
  await callService('drainOutbox')
  eq(platform.uploads.length, 0, 'the retry must not bypass maxFileMB')
  eq(platform.sends.filter((s) => s.msgType === 'file').length, 0, 'no file message on retry')
  const queued = readOutbox(dataDir)
  eq(queued.length, 1, 'the entry stays queued (bounded retries, never a silent send)')
  assert.ok(Number(queued[0].attempts) >= 1, 'the refusal burns an attempt')
  writeOutbox(dataDir, [])
  writeBots(readBots().map((b) => (b.id === 'bot-a' ? { ...b, maxFileMB: 25 } : b)))
  await callService('sync')
})

await check('group run replies @ the asker through the whole path', async () => {
  platform.sends.length = 0
  host.runs.length = 0
  host.reply = () => '群里的回复'
  await deliver('cli_a', eventBody({
    eventId: 'ev_group_reply', messageId: 'om_group_reply', chatId: 'oc_group_reply', chatType: 'group',
    content: '{"text":"@_user_1 帮我查一下"}',
    mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_cli_a' }, name: '发条' }],
  }))
  eq(host.runs.length, 1, 'mentioned group message runs')
  eq(host.runs[0].goal, '帮我查一下', 'the bot mention is stripped from the goal')
  await waitFor(() => platform.sends.length === 1, 'group reply sent')
  eq(platform.sends[0].appId, 'cli_a', 'group reply uses bot A')
  eq(platform.sends[0].receiveId, 'oc_group_reply', 'reply into the group')
  eq(platform.sends[0].content.text, '<at user_id="ou_allowed"></at> 群里的回复', 'the asker is @-ed (Feishu needs it to notify)')
})

await check('a disabled channel ignores inbound events', async () => {
  writeConfig({ ...readConfigFile(), enabled: false })
  host.runs.length = 0
  await deliver('cli_a', eventBody({ eventId: 'ev_off', messageId: 'om_off', chatId: 'oc_off', content: '{"text":"关着的时候"}' }))
  eq(host.runs.length, 0, 'nothing runs while the channel is off')
  writeConfig({ ...readConfigFile(), enabled: true })
})

await check('the outbox drain skips a disabled bot, then delivers with its own credentials', async () => {
  await callService('botsSetEnabled', { id: 'bot-b', enabled: false })
  writeOutbox(dataDir, [{ kind: 'text', botId: 'bot-b', peer: 'chat:oc_bq', chatId: 'oc_bq', text: 'B 的排队', ts: Date.now(), attempts: 0 }])
  platform.sends.length = 0
  eq(await callService('drainOutbox'), 0, 'nothing sent for a disabled bot')
  eq(readOutbox(dataDir).length, 1, 'the entry waits, no attempt burned')
  await callService('botsSetEnabled', { id: 'bot-b', enabled: true })
  await waitFor(() => socketFor('cli_b'), 'B reconnects')
  await openAll()
  // sync() fires its own drain on re-enable; whoever drains, delivery must be
  // exactly once and from bot B.
  await waitFor(() => readOutbox(dataDir).length === 0, 'the entry is delivered after re-enable')
  const bSends = platform.sends.filter((s) => s.content.text === 'B 的排队')
  eq(bSends.length, 1, 'delivered exactly once')
  eq(bSends[0].appId, 'cli_b', 'B credentials')
  eq(bSends[0].receiveId, 'oc_bq', 'B chat')
})

await check('disposer: closes every socket, clears every interval; outbox drain inert', async () => {
  // Seed a delivered event so the next check can replay it (restart dedupe).
  host.reply = null
  host.runs.length = 0
  await deliver('cli_a', eventBody({ eventId: 'ev_replay', messageId: 'om_replay', chatId: 'oc_replay', content: '{"text":"重启前"}' }))
  await waitFor(() => host.runs.length === 1, 'pre-restart run')
  await disposer()
  await settle(6)
  eq(openSockets().length, 0, 'all sockets closed')
  eq(liveIntervals.size, 0, 'every interval cleared (ping + drain)')
  writeOutbox(dataDir, [{ kind: 'text', botId: 'bot-a', peer: 'chat:oc_1', chatId: 'oc_1', text: '停止后', ts: Date.now(), attempts: 0 }])
  platform.sends.length = 0
  eq(await callService('drainOutbox'), 0, 'nothing sent after dispose')
  eq(platform.sends.length, 0, 'no request left the process')
  eq(readOutbox(dataDir).length, 1, 'the entry stays queued for the next start')
  writeOutbox(dataDir, [])
})

await check('re-register after dispose works (connections + delivery come back)', async () => {
  const before = sockets.length
  const disposer2 = register(bridge)
  await callService('setDataRoot', { root })
  await waitFor(() => sockets.length > before, 'a fresh socket after re-register')
  await openAll()
  eq((await callService('status')).bots.find((b) => b.id === 'bot-a').state, 'online', 'bot A online again')
  host.reply = () => '重来也回'
  platform.sends.length = 0
  host.runs.length = 0
  await deliver('cli_a', eventBody({ eventId: 'ev_rereg', messageId: 'om_rereg', chatId: 'oc_rereg', content: '{"text":"回来了吗"}' }))
  eq(host.runs.length, 1, 'inbound works after re-register')
  await waitFor(() => platform.sends.length === 1, 'reply works after re-register')
  host.runs.length = 0
  await deliver('cli_a', eventBody({ eventId: 'ev_replay', messageId: 'om_replay', chatId: 'oc_replay', content: '{"text":"重启前"}' }))
  await settle(20)
  eq(host.runs.length, 0, 'a replayed pre-restart event does not run again (delivered.json)')
  await disposer2()
  await settle(4)
  eq(openSockets().length, 0, 'the second disposer stops everything again')
})

await check('sticky id survives a tombstone rebind (host returns a new id)', async () => {
  const dispatcher = register(bridge)
  await callService('setDataRoot', { root })
  await waitFor(() => socketFor('cli_a'), 'socket for the rebind test')
  await openAll()
  const original = sessionIdForPeer('bot-a|chat:oc_rebind')
  const granted = `${original}z`
  host.ensureDirOverride = { requested: original, granted }
  host.reply = null
  host.runs.length = 0
  await deliver('cli_a', eventBody({ eventId: 'ev_rebind_1', messageId: 'om_rebind_1', chatId: 'oc_rebind', content: '{"text":"第一句"}' }))
  await waitFor(() => host.runs.length === 1, 'rebind run')
  eq(host.runs[0].sessionId, granted, 'the rebound id is used immediately')
  await deliver('cli_a', eventBody({ eventId: 'ev_rebind_2', messageId: 'om_rebind_2', chatId: 'oc_rebind', content: '{"text":"第二句"}' }))
  await waitFor(() => host.runs.length === 2, 'second run')
  eq(host.runs[1].sessionId, granted, 'later messages stick to the rebound id')
  assert.ok(existsSync(join(dataDir, 'session-ids.json')), 'session-ids.json persisted')
  const ids = JSON.parse(readFileSync(join(dataDir, 'session-ids.json'), 'utf8'))
  eq(ids['bot-a|chat:oc_rebind'], granted, 'the mapping is stored per room')
  host.ensureDirOverride = null
  await dispatcher()
  await settle(4)
})

// ── cleanup ──
globalThis.setInterval = realSetInterval
globalThis.clearInterval = realClearInterval
setWsFactoryForTest(null)
setSleepForTest(null)
setTransportForTest(null)
rmSync(root, { recursive: true, force: true })
console.log(`\nintegration.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)