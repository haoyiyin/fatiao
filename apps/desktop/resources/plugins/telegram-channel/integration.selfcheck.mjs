// telegram/integration.selfcheck.mjs — ONE end-to-end offline drive of the whole
// Telegram channel: a scripted Bot API (http.js transport) + the REAL backend.js
// poll loops + the REAL pi-extension.js hooks + the real outbound/sessionmap/
// outbox/drain wiring, all against one temp dataRoot. Only the host bridge
// (host.call) and the transport are stubs.
//
// Covered (task §1–§6): cold-start handshake; inbound text/file/photo/voice →
// session → agentRun → reply on the wire with the right bot credentials;
// adversarial delivery (dedupe live + post-restart, junk frames, in-flight
// ordering, unicode + long replies, media-only titles); rate limits / permanent
// errors / recovery; multi-bot isolation (sessions, personas, credentials,
// disable/remove, 5-bot cap); lifecycle (disposer, plugin-disabled/enabled,
// re-register).
//
// Run from the repo root:
//   node apps/desktop/resources/plugins/telegram-channel/integration.selfcheck.mjs

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setTransportForTest } from './http.js'
import { register } from './backend.js'
import { createPiExtensions } from './pi-extension.js'
import { addBot, getBot, listBots, updateBot } from './bots.js'
import { createDrainer } from './drain.js'
import { readOutbox, writeOutbox } from './outbox.js'
import { chunkText, clipCaption, peerKeyForChat, roomKey } from './protocol.js'
import { readSession, sessionIdForRoom } from './sessionmap.js'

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
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(cond, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await cond()) return
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label || 'condition'}`)
    await sleep(25)
  }
}

// ── temp dataRoot (never touches a real install) ──

const root = mkdtempSync(join(tmpdir(), 'fatiao-tg-integration-'))
process.env['FATIAO_DATA_ROOT'] = root
const packDir = join(root, 'agent', 'plugins', 'telegram-channel')
const dataDir = join(packDir, 'data')
const configFile = join(packDir, 'config.json')
mkdirSync(dataDir, { recursive: true })
const BASE = 'https://api.telegram.test'
const readJson = (file, dflt) => {
  try {
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : dflt
  } catch {
    return dflt
  }
}
const writeConfig = (patch) => writeFileSync(configFile, JSON.stringify({ ...readJson(configFile, {}), ...patch }, null, 2))
writeConfig({ enabled: true, baseUrl: BASE, replyProgress: 'chat' })

const TOKEN_A = '100000001:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'
const TOKEN_B = '200000002:BBHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'
const FILLER_TOKENS = [1, 2, 3, 4].map((i) => `90000000${i}:${'F'.repeat(30)}`)
const botA = addBot(dataDir, { label: 'A', secret: { token: TOKEN_A }, allowedUserIds: ['777'], persona: '你是 A 的人设' })
const botB = addBot(dataDir, { label: 'B', secret: { token: TOKEN_B }, allowedUserIds: ['777'], persona: '你是 B 的人设' })

// ── the one scripted Bot API used by the whole channel ──

const ok = (result) => ({ status: 200, headers: {}, ok: true, body: Buffer.from(JSON.stringify({ ok: true, result })) })
const apiError = (error_code, description, extra = {}) => ({
  status: error_code >= 500 ? 500 : error_code,
  headers: {},
  ok: false,
  body: Buffer.from(JSON.stringify({ ok: false, error_code, description, ...extra })),
})

function parseMultipart(buf, contentType) {
  const boundary = /boundary=(.+)$/.exec(String(contentType || ''))?.[1]?.trim().replace(/^"|"$/g, '')
  if (!boundary) return null
  const form = {}
  for (const part of buf.toString('latin1').split(`--${boundary}`)) {
    const idx = part.indexOf('\r\n\r\n')
    if (idx < 0) continue
    // Headers and text values are UTF-8 on the wire; file bytes stay latin1.
    const head = Buffer.from(part.slice(0, idx), 'latin1').toString('utf8')
    const raw = part.slice(idx + 4)
    const value = raw.endsWith('\r\n') ? raw.slice(0, -2) : raw
    const name = /name="([^"]+)"/.exec(head)?.[1]
    if (!name) continue
    const filename = /filename="([^"]*)"/.exec(head)?.[1]
    form[name] = filename
      ? { filename, contentType: /Content-Type: ([^\r\n]+)/.exec(head)?.[1], bytes: Buffer.from(value, 'latin1') }
      : Buffer.from(value, 'latin1').toString('utf8')
  }
  return form
}

const server = {
  calls: [],
  sentTexts: [], // successful sendMessage calls only
  sendFailures: [],
  identities: { [TOKEN_A]: { id: 424242, is_bot: true, username: 'fatiao_bot' }, [TOKEN_B]: { id: 535353, is_bot: true, username: 'other_bot' } },
  updates: {},
  files: {}, // file_path -> Buffer
  getFileInfo: {}, // file_id -> {file_path}
  pollFail: {},
  forceBatch: {}, // token -> array | fn, returned once as the getUpdates result
  sendFail: null,
}
FILLER_TOKENS.forEach((token, i) => { server.identities[token] = { id: 600000 + i, is_bot: true, username: `filler_bot_${i}` } })

setTransportForTest(async (req) => {
  const url = new URL(req.url)
  const api = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(url.pathname)
  if (!api) {
    const f = /^\/file\/bot([^/]+)\/(.+)$/.exec(url.pathname)
    if (!f) return apiError(400, 'unknown path')
    const body = server.files[decodeURIComponent(f[2])]
    server.calls.push({ method: 'download', token: f[1], path: f[2] })
    return body ? { status: 200, headers: {}, ok: true, body } : { status: 404, headers: {}, ok: false, body: Buffer.from('nope') }
  }
  const token = api[1]
  const method = api[2]
  let body = null
  let form = null
  if (typeof req.body === 'string') {
    try { body = JSON.parse(req.body) } catch { body = null }
  } else if (Buffer.isBuffer(req.body)) {
    form = parseMultipart(req.body, req.headers?.['content-type'])
  }
  const call = { method, token, ...(body ? { body } : {}), ...(form ? { form } : {}) }
  server.calls.push(call)
  if (method === 'deleteWebhook') return ok(true)
  if (method === 'getMe') return server.identities[token] ? ok(server.identities[token]) : apiError(401, 'Unauthorized')
  if (method === 'getUpdates') {
    const fail = server.pollFail[token]
    if (fail && fail.count-- > 0) return apiError(fail.status || fail.error_code, fail.description || 'fake poll failure')
    const forced = server.forceBatch[token]
    if (forced) {
      delete server.forceBatch[token]
      return ok(typeof forced === 'function' ? forced() : forced)
    }
    const queue = server.updates[token] || (server.updates[token] = [])
    return ok(queue.length ? [queue.shift()] : [])
  }
  if (method === 'sendMessage' || method === 'sendChatAction' || method === 'sendPhoto' || method === 'sendDocument') {
    if (!server.identities[token]) return apiError(401, 'Unauthorized')
    const forced = server.sendFail ? server.sendFail(call) : null
    if (forced) {
      server.sendFailures.push(call)
      return apiError(forced.error_code || forced.status || 500, forced.description || 'fake send failure', forced.extra || {})
    }
    if (method === 'sendMessage') server.sentTexts.push({ token, chatId: String(call.body.chat_id), text: String(call.body.text), at: Date.now() })
    return ok({ message_id: 900 + server.calls.length })
  }
  if (method === 'getFile') {
    const info = server.getFileInfo[call.body?.file_id]
    return info ? ok({ ...info, file_id: call.body.file_id }) : apiError(400, 'file not found')
  }
  return apiError(404, `unknown method ${method}`)
})

// ── host bridge stub (records the host contract, owns the fake session dirs) ──

const ensureCalls = []
const runs = []
const lifecycle = []
const settledHooks = []
let blockGoals = []
const blockedRuns = []
let rebindNext = null
let runHandler = null

async function hostCall(name, args) {
  if (name === 'getPluginConfig') return readJson(configFile, {})
  if (name === 'setPluginConfig') {
    writeConfig(args?.patch || {})
    return readJson(configFile, {})
  }
  if (name === 'ensureSessionDir') {
    ensureCalls.push(args)
    const abs = join(root, 'sessions', String(args?.sessionId))
    mkdirSync(abs, { recursive: true })
    if (rebindNext) {
      const forced = rebindNext
      rebindNext = null
      mkdirSync(join(root, 'sessions', forced), { recursive: true })
      return { sessionId: forced, relativeDir: `sessions/${forced}`, absolutePath: join(root, 'sessions', forced), recreated: true }
    }
    return { sessionId: args?.sessionId, relativeDir: `sessions/${args?.sessionId}`, absolutePath: abs, recreated: false }
  }
  if (name === 'agentRun') {
    runs.push(args)
    if (runHandler) return runHandler(args)
    if (blockGoals.includes(args.goal)) await new Promise((resolve) => blockedRuns.push({ goal: args.goal, release: resolve }))
    return { ok: true }
  }
  if (name === 'agentCancel') return { ok: true, value: { alreadyIdle: false } }
  return { ok: true }
}

function makeBridge() {
  const services = new Map()
  return {
    services,
    bridge: {
      dataRoot: root,
      host: { call: hostCall },
      registerService: (name, fn) => services.set(name, fn),
      registerTool: (name, fn) => services.set(`tool:${name}`, fn),
      onLifecycle: (fn) => lifecycle.push(fn),
      onAgentSettled: (fn) => settledHooks.push(fn),
      require: async () => ({ shell: { openExternal: async () => {} } }),
    },
  }
}

const first = makeBridge()
let dispose = register(first.bridge)
let services = first.services
await services.get('setDataRoot')({ root }) // the host re-applies dataRoot after every load

// ── fixtures ──

const PEER_A = peerKeyForChat({ chatType: 'private', chatId: 777 })
const SESSION_A = sessionIdForRoom(roomKey(botA.id, PEER_A))
const SESSION_B = sessionIdForRoom(roomKey(botB.id, PEER_A))
const dms = (id, chatId, text, extra = {}) => ({
  update_id: id,
  message: {
    message_id: id,
    from: { id: 777, is_bot: false, username: 'alice' },
    chat: { id: chatId, type: 'private' },
    date: 1750000000,
    text,
    entities: [],
    ...extra,
  },
})
const getUpdatesCalls = (token) => server.calls.filter((c) => c.method === 'getUpdates' && c.token === token)
const textsTo = (chatId) => server.sentTexts.filter((s) => s.chatId === String(chatId)).map((s) => s.text)
const runsFor = (sessionId) => runs.filter((r) => r.sessionId === sessionId)
const sessionOf = (chatId) => sessionIdForRoom(roomKey(botA.id, peerKeyForChat({ chatType: 'private', chatId })))

/** The real pi-extension hooks for one session (the same object the agent seat mounts). */
function extensionFor(sessionId) {
  const hooks = new Map()
  const pi = { on: (name, fn) => hooks.set(name, fn) }
  const api = {
    slug: 'telegram-channel',
    sessionId,
    dataDir,
    dataRoot: root,
    hostCall: async (name) => (name === 'getPluginConfig' ? readJson(configFile, {}) : { ok: true }),
    log: () => {},
  }
  createPiExtensions(api).agentHooks[0](pi)
  assert.ok(hooks.get('agent_settled'), 'pi-extension registers agent_settled')
  return {
    prompt: (base = 'BASE') => hooks.get('before_agent_start')({ systemPrompt: base }),
    message: (text) => hooks.get('message_end')({ message: { role: 'assistant', content: [{ type: 'text', text }] } }),
    settle: () => hooks.get('agent_settled')({}),
  }
}
async function flushReply(sessionId, text) {
  const ext = extensionFor(sessionId)
  await ext.prompt()
  await ext.message(text)
  await ext.settle()
}

// ── 1. cold start / inbound text / reply ──

await check('cold start: every enabled bot handshakes (deleteWebhook → getMe) and long-polls', async () => {
  await lifecycle[0]({ type: 'app-ready' })
  await waitFor(() => getUpdatesCalls(TOKEN_A).length > 0 && getUpdatesCalls(TOKEN_B).length > 0, 4000, 'both pollers')
  const methods = server.calls.filter((c) => c.token === TOKEN_A).map((c) => c.method)
  assert.ok(methods.indexOf('deleteWebhook') < methods.indexOf('getMe'), 'deleteWebhook runs before getMe')
  assert.ok(methods.indexOf('getMe') < methods.indexOf('getUpdates'), 'identity is known before polling')
  assert.equal(getBot(dataDir, botA.id).botUsername, 'fatiao_bot', 'getMe identity cached for mention matching')
  const poll = getUpdatesCalls(TOKEN_A)[0]
  assert.equal(poll.body.timeout, 30, 'long-poll hold time')
  assert.deepEqual(poll.body.allowed_updates, ['message', 'edited_message'])
  // Cursor semantics: the request always asks for `last + 1`, so a fresh store
  // asks from update 1 — no pending update can be skipped on first contact.
  assert.equal(poll.body.offset, 1)
})

await check('an inbound DM runs the agent and the reply reaches the same chat with this bot token', async () => {
  const text = '帮我看下季度数据 📊'
  server.updates[TOKEN_A].push(dms(1001, 777, text))
  await waitFor(() => runs.length === 1, 5000, 'first run')
  const run = runs[0]
  assert.equal(run.goal, text)
  assert.equal(run.sessionId, SESSION_A, 'deterministic session id for (bot, peer)')
  assert.deepEqual(run.permissionMode, { approvals: 'auto' })
  assert.equal(run.attachments, undefined)
  assert.equal(ensureCalls[0].sessionId, SESSION_A)
  assert.equal(ensureCalls[0].firstMessage, text, 'the first message titles the session')
  assert.deepEqual(ensureCalls[0].permissionMode, { approvals: 'auto' })

  await flushReply(run.sessionId, '这一季度环比 +12%，主要是华东。')
  await waitFor(() => textsTo(777).length === 1, 3000, 'reply on the wire')
  const sent = server.sentTexts.find((s) => s.chatId === '777')
  assert.equal(sent.text, '这一季度环比 +12%，主要是华东。')
  assert.equal(sent.token, TOKEN_A, "the reply uses bot A's credentials")
  const wire = server.calls.find((c) => c.method === 'sendMessage' && c.token === TOKEN_A)
  assert.equal(wire.body.chat_id, '777')
  assert.deepEqual(wire.body.link_preview_options, { is_disabled: true })
  const typing = server.calls.find((c) => c.method === 'sendChatAction' && c.token === TOKEN_A)
  assert.equal(typing?.body.action, 'typing', 'typing… is announced while the run is active')
  assert.equal(typing?.body.chat_id, '777')
  await waitFor(() => getUpdatesCalls(TOKEN_A).some((c) => c.body.offset === 1002), 3000, 'cursor advanced to 1002')
})

await check('later messages carry no firstMessage (title is write-once)', async () => {
  server.updates[TOKEN_A].push(dms(1002, 777, '再给我一版简版'))
  await waitFor(() => runs.length === 2, 5000, 'second run')
  assert.equal('firstMessage' in ensureCalls.at(-1), false)
  assert.equal(runs[1].sessionId, SESSION_A, 'the peer sticks to its session')
})

// ── 2. inbound media → uploads/ → attachments → outbound file ──

const PDF_BYTES = Buffer.from('%PDF-1.4 fake quarterly report')
const JPG_BYTES = Buffer.from('JPEGDATA-0123456789')
const OGG_BYTES = Buffer.from('OggS-voice-note')

await check('an inbound document lands in uploads/ and rides agentRun.attachments', async () => {
  server.files['docs/report.pdf'] = PDF_BYTES
  server.getFileInfo['doc1'] = { file_path: 'docs/report.pdf' }
  server.updates[TOKEN_A].push(dms(2001, 777, '这是原始数据', {
    text: undefined,
    caption: '这是原始数据',
    document: { file_id: 'doc1', file_unique_id: 'du1', file_name: '季度报告 v2.pdf', file_size: PDF_BYTES.length, mime_type: 'application/pdf' },
  }))
  await waitFor(() => runs.length === 3, 5000, 'document run')
  const run = runs.at(-1)
  assert.equal(run.goal, '这是原始数据')
  assert.deepEqual(run.attachments, [{ name: '季度报告 v2.pdf', relPath: 'uploads/季度报告 v2.pdf', size: PDF_BYTES.length }])
  const landed = join(root, 'sessions', run.sessionId, 'uploads', '季度报告 v2.pdf')
  assert.ok(readFileSync(landed).equals(PDF_BYTES), 'the file is on disk in the session uploads dir')

  // A second file with the same name must never overwrite the first.
  server.files['docs/report2.pdf'] = PDF_BYTES
  server.getFileInfo['doc2'] = { file_path: 'docs/report2.pdf' }
  server.updates[TOKEN_A].push(dms(2002, 777, '同名的再来一份', {
    caption: '同名的再来一份',
    document: { file_id: 'doc2', file_unique_id: 'du2', file_name: '季度报告 v2.pdf', file_size: PDF_BYTES.length },
  }))
  await waitFor(() => runs.length === 4, 5000, 'second document run')
  assert.equal(runs.at(-1).attachments[0].relPath, 'uploads/季度报告 v2-2.pdf')
})

await check('an inbound photo (largest size) and voice note land with plausible names', async () => {
  server.files['photos/small.jpg'] = Buffer.from('small')
  server.files['photos/big.jpg'] = JPG_BYTES
  server.getFileInfo['p-small'] = { file_path: 'photos/small.jpg' }
  server.getFileInfo['p-big'] = { file_path: 'photos/big.jpg' }
  server.updates[TOKEN_A].push(dms(2003, 777, '看图', {
    caption: '看图',
    photo: [
      { file_id: 'p-small', file_unique_id: 'ps', width: 10, height: 10, file_size: 5 },
      { file_id: 'p-big', file_unique_id: 'pb', width: 1200, height: 800, file_size: JPG_BYTES.length },
    ],
  }))
  await waitFor(() => runs.length === 5, 5000, 'photo run')
  assert.equal(runs.at(-1).attachments[0].relPath, 'uploads/photo-pb.jpg')
  assert.equal(runs.at(-1).attachments[0].size, JPG_BYTES.length, 'the largest PhotoSize wins')

  server.files['voice/note.ogg'] = OGG_BYTES
  server.getFileInfo['v1'] = { file_path: 'voice/note.ogg' }
  server.updates[TOKEN_A].push(dms(2004, 777, '', { text: undefined, voice: { file_id: 'v1', file_unique_id: 'vu', file_size: OGG_BYTES.length, mime_type: 'audio/ogg' } }))
  await waitFor(() => runs.length === 6, 5000, 'voice run')
  assert.equal(runs.at(-1).attachments[0].relPath, 'uploads/voice-vu.ogg')
  assert.equal(runs.at(-1).goal, '', 'a media-only message sends the text it has (the host describes the file)')
})

await check('media-only first message is clock-titled; a failed download still runs', async () => {
  server.files['photos/new.jpg'] = JPG_BYTES
  server.getFileInfo['pn'] = { file_path: 'photos/new.jpg' }
  server.updates[TOKEN_A].push(dms(2005, 555, '', { text: undefined, photo: [{ file_id: 'pn', file_unique_id: 'pnu', width: 100, height: 100, file_size: JPG_BYTES.length }] }))
  await waitFor(() => runsFor(sessionOf(555)).length === 1, 5000, 'media-only run')
  const run = runs.at(-1)
  assert.equal(run.goal, '')
  assert.equal(run.attachments.length, 1)
  assert.match(String(ensureCalls.find((e) => e.sessionId === run.sessionId)?.firstMessage), /^\d{14}$/, 'timestamp title YYYYMMDDHHmmss')

  server.updates[TOKEN_A].push(dms(2006, 777, '', { text: undefined, document: { file_id: 'missing-one', file_unique_id: 'mu', file_name: 'gone.pdf', file_size: 3 } }))
  await waitFor(() => runs.length === 8, 5000, 'failed-media run')
  assert.match(runs.at(-1).goal, /附件下载失败：gone\.pdf/, 'the failure is visible in the goal')
  assert.equal(runs.at(-1).attachments, undefined)
})

await check('the reply sends a file back (sendDocument / sendPhoto) to the right peer', async () => {
  const docRun = runsFor(SESSION_A)[0]
  const filePath = join(root, 'sessions', docRun.sessionId, 'uploads', '季度报告 v2.pdf')
  await flushReply(SESSION_A, `报告在这：\nMEDIA:${filePath}\n还要别的吗？`)
  await waitFor(() => server.calls.some((c) => c.method === 'sendDocument' && c.token === TOKEN_A), 4000, 'outbound document')
  const call = server.calls.find((c) => c.method === 'sendDocument' && c.token === TOKEN_A)
  assert.equal(call.form.chat_id, '777')
  assert.equal(call.form.document.filename, '季度报告 v2.pdf')
  assert.equal(call.form.document.contentType, 'application/pdf')
  assert.ok(call.form.document.bytes.equals(PDF_BYTES), 'the uploaded bytes are the file')
  assert.equal(call.form.caption, undefined)
  assert.equal(textsTo(777).at(-1), '报告在这：\n还要别的吗？', 'the MEDIA line is stripped from the reply')

  const chatId = 556
  server.updates[TOKEN_A].push(dms(2007, chatId, '发我一张图'))
  await waitFor(() => runsFor(sessionOf(chatId)).length === 1, 5000, 'image chat run')
  const sid = runs.at(-1).sessionId
  const png = Buffer.from('PNGBYTES-xyz')
  const imgPath = join(root, 'sessions', sid, 'chart.png')
  writeFileSync(imgPath, png)
  await flushReply(sid, `MEDIA:${imgPath}`)
  await waitFor(() => server.calls.some((c) => c.method === 'sendPhoto' && c.token === TOKEN_A), 4000, 'outbound photo')
  const photo = server.calls.find((c) => c.method === 'sendPhoto' && c.token === TOKEN_A)
  assert.equal(photo.form.photo.filename, 'chart.png')
  assert.equal(photo.form.chat_id, String(chatId))
  assert.ok(photo.form.photo.bytes.equals(png))
})

await check('the native send-file tool uses the session bot and refuses dataRoot/agent', async () => {
  const chatId = 557
  server.updates[TOKEN_A].push(dms(2008, chatId, '发我文件'))
  await waitFor(() => runsFor(sessionOf(chatId)).length === 1, 5000, 'send-file chat')
  const sid = runs.at(-1).sessionId
  const file = join(root, 'sessions', sid, 'deliverable.pdf')
  writeFileSync(file, PDF_BYTES)
  const tool = services.get('tool:send-file')
  const res = await tool({ path: file, caption: '交付物' }, { sessionId: sid })
  assert.equal(res.status, 'ok')
  const call = server.calls.find((c) => c.method === 'sendDocument' && c.form?.document?.filename === 'deliverable.pdf')
  assert.equal(call.token, TOKEN_A, 'the file goes out with the session bot token')
  assert.equal(call.form.chat_id, String(chatId))
  assert.equal(call.form.caption, '交付物')
  const secret = join(root, 'agent', 'auth.json')
  writeFileSync(secret, '{"token":"x"}')
  await assert.rejects(() => tool({ path: secret }, { sessionId: sid }), /拒绝发送/)
})

await check('a rebounded session id sticks and the reply still finds the peer', async () => {
  const chatId = 558
  const derived = sessionOf(chatId)
  const rebounded = 'plugin_sess_tg_rebound99999999'
  rebindNext = rebounded
  server.updates[TOKEN_A].push(dms(2009, chatId, '换了会话 id'))
  await waitFor(() => runsFor(rebounded).length === 1, 5000, 'rebound run')
  assert.notEqual(runs.at(-1).sessionId, derived)
  assert.match(String(ensureCalls.find((e) => e.sessionId === derived)?.firstMessage), /换了会话 id/, 'the title still made it')

  server.updates[TOKEN_A].push(dms(2010, chatId, '下一条要粘住'))
  const before = runs.length
  await waitFor(() => runs.length === before + 1 && runs.at(-1).sessionId === rebounded, 5000, 'the rebound id is sticky')
  assert.equal('firstMessage' in ensureCalls.at(-1), false, 'only the first message titles the session')
  await flushReply(rebounded, '粘住了')
  await waitFor(() => textsTo(chatId).some((t) => t === '粘住了'), 4000, 'reply after a rebind')
  assert.equal(server.sentTexts.find((s) => s.text === '粘住了').token, TOKEN_A)
})

await check('a failed agent run answers the peer instead of staying silent', async () => {
  const chatId = 559
  runHandler = async () => ({ ok: false, message: 'no model configured' })
  server.updates[TOKEN_A].push(dms(2011, chatId, '这句会失败'))
  await waitFor(() => textsTo(chatId).some((t) => t.includes('处理失败')), 5000, 'failure notice')
  runHandler = null
  const notice = server.sentTexts.find((s) => s.chatId === String(chatId))
  assert.equal(notice.token, TOKEN_A)
  assert.ok(notice.text.includes('no model configured'), 'the reason reaches the user')
})

// ── 3. adversarial delivery ──

await check('the same update delivered twice runs once (live and after a restart)', async () => {
  const before = runs.length
  const dup = dms(3001, 777, '重复的一条')
  server.forceBatch[TOKEN_A] = [dup, dup]
  await waitFor(() => runs.length === before + 1, 5000, 'one run for two frames')
  await sleep(600)
  assert.equal(runs.length, before + 1, 'a duplicate frame in the same batch is dropped')

  server.updates[TOKEN_A].push(dms(3002, 777, '重启前已处理'))
  await waitFor(() => runs.length === before + 2, 5000, 'pre-restart run')
  await dispose()
  const second = makeBridge()
  dispose = register(second.bridge)
  services = second.services
  await services.get('setDataRoot')({ root })
  await waitFor(() => getUpdatesCalls(TOKEN_A).length > 0, 4000, 'restart poller')
  server.updates[TOKEN_A].push(dms(3002, 777, '重启前已处理'))
  await sleep(900)
  assert.equal(runs.length, before + 2, 'delivered.json stops the replay')
})

await check('junk frames and a non-array getUpdates do not kill the poll loop', async () => {
  const before = runs.length
  server.forceBatch[TOKEN_A] = [
    null,
    { update_id: 3101 },
    { update_id: 3102, message: { message_id: 1, from: { id: 777, is_bot: false }, chat: { type: 'private' }, text: 'no chat id' } },
    { update_id: 3103, message: { message_id: 2, from: { id: 1, is_bot: true }, chat: { id: 777, type: 'private' }, text: 'from another bot' } },
    dms(3104, 777, '我是正常的一条'),
  ]
  await waitFor(() => runs.length === before + 1, 5000, 'the valid frame after junk')
  assert.equal(runs.at(-1).goal, '我是正常的一条')

  server.forceBatch[TOKEN_A] = () => ({})
  await waitFor(async () => /instead of an array/.test((await services.get('status')()).bots.find((b) => b.id === botA.id).lastError), 5000, 'broken payload reported')
  const status = await services.get('status')()
  assert.equal(status.bots.find((b) => b.id === botA.id).running, true, 'the loop survives junk and a broken payload')
  assert.equal(status.bots.find((b) => b.id === botA.id).connected, true)
})

await check('a message arriving while a run is in flight waits its turn (per-chat order)', async () => {
  const sid = runsFor(SESSION_A)[0].sessionId
  const before = runs.length
  blockGoals = ['第一条慢任务']
  server.updates[TOKEN_A].push(dms(3201, 777, '第一条慢任务'))
  await waitFor(() => blockedRuns.length === 1, 5000, 'first run in flight')
  server.updates[TOKEN_A].push(dms(3202, 777, '第二条排队'))
  await sleep(900)
  assert.equal(runs.length, before + 1, 'the second message does not start a parallel run')
  blockedRuns[0].release()
  blockGoals = []
  await waitFor(() => runs.length === before + 2, 5000, 'second run after release')
  assert.equal(runs.at(-1).goal, '第二条排队')
  assert.equal(runs.at(-1).sessionId, sid)
})

await check('unicode + very long replies chunk in order with no loss and no split surrogate', async () => {
  // chunkChars must stay inside the pack's declared range (200..4000). The 'X'
  // prefix shifts emoji pairs onto odd offsets, so a hard cut at 200 lands
  // between the halves of a pair unless the chunker guards it.
  updateBot(dataDir, botA.id, { chunkChars: 200, chunkDelayMs: 0 })
  const long = `X${'🙂'.repeat(150)}\n${'第三段中文'.repeat(40)}\n尾`
  const before = server.sentTexts.length
  await flushReply(SESSION_A, long)
  await waitFor(() => textsTo(777).length > before, 5000, 'chunked reply flushed')
  await sleep(200)
  const chunks = server.sentTexts.slice(before).filter((s) => s.chatId === '777').map((s) => s.text)
  assert.ok(chunks.length > 2, `expected a multi-chunk send, got ${chunks.length} [${chunks.map((c) => c.length).join(",")}]`)
  assert.equal(chunks.join(''), long, 'no character lost, no duplicate')
  for (const part of chunks) {
    assert.ok(part.length > 0 && part.length <= 200, `chunk length ${part.length}`)
    const last = part.charCodeAt(part.length - 1)
    const firstCode = part.charCodeAt(0)
    assert.ok(!(last >= 0xd800 && last <= 0xdbff), 'a chunk must not end on a high surrogate')
    assert.ok(!(firstCode >= 0xdc00 && firstCode <= 0xdfff), 'a chunk must not start on a low surrogate')
  }
})

await check('chunkText/clipCaption never split a surrogate pair', async () => {
  const emoji = '🙂'.repeat(40)
  const parts = chunkText(emoji, 7)
  assert.ok(parts.length > 1)
  assert.equal(parts.join(''), emoji)
  for (const p of parts) {
    const last = p.charCodeAt(p.length - 1)
    assert.ok(!(last >= 0xd800 && last <= 0xdbff), `lone high surrogate at the end of ${JSON.stringify(p)}`)
  }
  assert.deepEqual(chunkText('🙂', 1), ['🙂'], 'a limit of 1 keeps the pair whole')
  const clipped = clipCaption('x'.repeat(1022) + '🙂'.repeat(20))
  assert.ok(!/\ud800(?![\udc00-\udfff])/.test(clipped), 'clipCaption left a lone high surrogate')
  assert.ok(clipped.endsWith('…'))
})

// ── 4. rate limit / permanent errors / recovery ──

// Four 200-char lines ending on a space (the pack's minimum chunkChars is 200):
// chunkText(…, 200) splits on the space, so the reply is exactly four known
// chunks and the second one carries the marker.
const CHUNKED_REPLY = ['A', 'B-CHUNK2-', 'C', 'D'].map((head) => (head + 'x'.repeat(400)).slice(0, 199) + ' ').join('')
let rateLimitBase = 0

await check('a rate-limited reply is queued, the drain does not burn attempts, then it recovers in order', async () => {
  updateBot(dataDir, botA.id, { chunkChars: 200, chunkDelayMs: 0 })
  rateLimitBase = server.sentTexts.length
  server.sendFail = (call) => (call.method === 'sendMessage' && String(call.body.text).includes('CHUNK2')
    ? { error_code: 429, description: 'Too Many Requests: retry later', status: 429, extra: { parameters: { retry_after: 1 } } }
    : null)
  await flushReply(SESSION_A, CHUNKED_REPLY)
  // The extension flushed chunk 1, gave up on chunk 2 (two 429s) and queued the rest.
  const queued = readOutbox(dataDir)
  assert.equal(queued.length, 3, `expected the three unsent chunks, got ${queued.length}`)
  assert.deepEqual(queued.map((e) => e.attempts), [0, 0, 0])
  assert.ok(queued.every((e) => e.botId === botA.id && e.peerKey === PEER_A))
  assert.ok(queued.some((e) => e.text.includes('CHUNK2')))

  // The poll-loop drain hit the same 429 and parked THIS bot (the cooldown is
  // per bot: bot A's rate limit must not stall bot B's queue).
  await waitFor(() => (readJson(join(dataDir, 'state.json'), {}).bots?.[botA.id]?.rateLimitedUntil || 0) > Date.now(), 6000, 'rate-limit cooldown')
  await sleep(300)
  const still = readOutbox(dataDir)
  assert.equal(still.length, 3, 'rate-limited entries stay queued')
  assert.deepEqual(still.map((e) => e.attempts), [0, 0, 0], 'a rate limit is not an attempt')

  // The 60s cooldown is what would delay a real recovery; clear it so the poll
  // loop picks the queue up now (the drain's own logic is what is under test).
  server.sendFail = null
  writeFileSync(join(dataDir, 'state.json'), JSON.stringify({ version: 1, bots: {} }))
  await waitFor(() => readOutbox(dataDir).length === 0, 8000, 'outbox drained')
  const expected = chunkText(CHUNKED_REPLY, 200)
  assert.equal(expected.length, 4, 'fixture: four chunks')
  assert.deepEqual(server.sentTexts.slice(rateLimitBase).map((s) => s.text), expected, 'all four chunks, in order, exactly once')
})

const drainerFor = (dir) => createDrainer({
  dataDir: () => dir,
  readConfig: () => readJson(configFile, {}),
  readBotState: () => ({ rateLimitedUntil: 0 }),
  writeBotState: () => {},
  listBots: () => listBots(dir),
  rateLimitCooldownMs: 60_000,
  log: () => {},
  warn: () => {},
})

await check('a permanent send error is bounded and dropped; a partial failure keeps the unsent copy', async () => {
  const bot = getBot(dataDir, botA.id)
  let sends = 0
  server.sendFail = (call) => {
    if (call.method === 'sendMessage' && String(call.body.text) === '永久失败的一句话') {
      sends++
      return { error_code: 400, description: 'Bad Request: chat not found', status: 400 }
    }
    return null
  }
  writeOutbox(dataDir, [{ kind: 'text', botId: bot.id, peerKey: PEER_A, text: '永久失败的一句话', ts: Date.now(), attempts: 0 }])
  const drainer = drainerFor(dataDir)
  for (let i = 0; i < 25; i++) await drainer.drain(bot)
  assert.equal(readOutbox(dataDir).length, 0, 'the entry is dropped after MAX_ATTEMPTS')
  assert.ok(sends > 0 && sends <= 21, `bounded attempts, got ${sends}`)

  // Two identical chunks queued in the same millisecond (the extension's own
  // shape): the first goes out, the second fails permanently — the queue must
  // still hold the undelivered copy.
  const ts = Date.now()
  writeOutbox(dataDir, [
    { kind: 'text', botId: bot.id, peerKey: PEER_A, text: '同一句话', ts, attempts: 0 },
    { kind: 'text', botId: bot.id, peerKey: PEER_A, text: '同一句话', ts, attempts: 0 },
  ])
  let n = 0
  server.sendFail = (call) => {
    if (call.method === 'sendMessage' && String(call.body.text) === '同一句话' && ++n === 2) {
      return { error_code: 400, description: 'Bad Request: chat not found', status: 400 }
    }
    return null
  }
  await drainer.drain(bot)
  server.sendFail = null
  assert.equal(server.sentTexts.filter((s) => s.text === '同一句话').length, 1, 'the first copy went out')
  assert.equal(readOutbox(dataDir).length, 1, 'the failed copy is still queued')
  writeOutbox(dataDir, [])
})

// ── 5. multi-bot ──

await check('two bots, one user → two sessions with per-bot persona and credentials', async () => {
  const before = runs.length
  server.updates[TOKEN_B].push(dms(5001, 777, 'B 你好'))
  await waitFor(() => runs.length === before + 1, 5000, 'bot B run')
  assert.equal(runs.at(-1).sessionId, SESSION_B)
  assert.notEqual(SESSION_A, SESSION_B, 'same peer, two bots → two sessions')
  assert.equal(readSession(dataDir, SESSION_A).botId, botA.id)
  assert.equal(readSession(dataDir, SESSION_B).botId, botB.id)

  const promptA = await extensionFor(SESSION_A).prompt('BASE')
  const promptB = await extensionFor(SESSION_B).prompt('BASE')
  assert.ok(promptA.systemPrompt.includes('你是 A 的人设') && !promptA.systemPrompt.includes('B 的人设'))
  assert.ok(promptB.systemPrompt.includes('你是 B 的人设') && !promptB.systemPrompt.includes('A 的人设'))

  server.sentTexts.length = 0
  await flushReply(SESSION_A, 'A 的答复')
  await flushReply(SESSION_B, 'B 的答复')
  await waitFor(() => textsTo(777).length === 2, 4000, 'both replies')
  const a = server.sentTexts.find((s) => s.text === 'A 的答复')
  const b = server.sentTexts.find((s) => s.text === 'B 的答复')
  assert.equal(a.token, TOKEN_A, "A's session sends with A's token")
  assert.equal(b.token, TOKEN_B, "B's session sends with B's token")
  assert.equal(a.chatId, '777')
  assert.equal(b.chatId, '777')
})

await check('disabling one bot stops only that one, and its session goes silent', async () => {
  await services.get('botsSetEnabled')({ botId: botB.id, enabled: false })
  await sleep(400)
  const pollsB = getUpdatesCalls(TOKEN_B).length
  const pollsA = getUpdatesCalls(TOKEN_A).length
  server.updates[TOKEN_B].push(dms(5002, 777, '停用后不该跑'))
  server.updates[TOKEN_A].push(dms(5003, 777, 'A 还在跑'))
  const before = runs.length
  await waitFor(() => runs.length === before + 1, 5000, 'A still routes')
  assert.equal(runs.at(-1).goal, 'A 还在跑')
  await sleep(600)
  assert.equal(getUpdatesCalls(TOKEN_B).length, pollsB, 'bot B stopped polling')
  assert.ok(getUpdatesCalls(TOKEN_A).length > pollsA, 'bot A kept polling')
  assert.equal(runs.some((r) => r.goal === '停用后不该跑'), false)

  const sentBefore = server.sentTexts.length
  await flushReply(SESSION_B, '停用后的答复不该发出')
  await sleep(200)
  assert.equal(server.sentTexts.length, sentBefore, 'a disabled bot sends nothing')
  await services.get('botsSetEnabled')({ botId: botB.id, enabled: true })
  await waitFor(() => getUpdatesCalls(TOKEN_B).length > pollsB, 5000, 'bot B back')
})

await check('the bot list caps at 5, rejects the 6th, and never leaks a token', async () => {
  for (let i = 0; i < FILLER_TOKENS.length && listBots(dataDir).length < 5; i++) {
    await services.get('botsAdd')({ bot: { label: `filler-${i}`, secret: { token: FILLER_TOKENS[i] } } })
  }
  assert.equal(listBots(dataDir).length, 5)
  await assert.rejects(() => services.get('botsAdd')({ bot: { label: 'sixth', secret: { token: '777777777:GGHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw' } } }), /最多/)
  assert.equal(listBots(dataDir).length, 5)
  const ui = await services.get('botsList')()
  assert.equal(ui.bots.length, 5)
  assert.equal(JSON.stringify(ui).includes('AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'), false)
  assert.equal(ui.bots.find((b) => b.id === botA.id).secret.token, '••••')
})

await check('removing a bot stops only its poller and clears its session map', async () => {
  await waitFor(() => getUpdatesCalls(FILLER_TOKENS[0]).length > 0, 5000, 'filler poller')
  const polls = getUpdatesCalls(FILLER_TOKENS[0]).length
  const filler = listBots(dataDir).find((b) => b.label === 'filler-0')
  await services.get('botsRemove')({ botId: filler.id })
  await sleep(500)
  assert.equal(listBots(dataDir).length, 4)
  assert.equal(getUpdatesCalls(FILLER_TOKENS[0]).length, polls, 'the removed bot stopped polling')
  assert.ok(getUpdatesCalls(TOKEN_A).length > 0 && getUpdatesCalls(TOKEN_B).length > 0, 'the other bots keep polling')
})

// ── 6. lifecycle ──

await check('plugin-disabled stops every poller and plugin-enabled restarts them', async () => {
  const hook = lifecycle.at(-1)
  await hook({ type: 'plugin-disabled' })
  await sleep(500)
  const frozen = server.calls.filter((c) => c.method === 'getUpdates').length
  await sleep(700)
  assert.equal(server.calls.filter((c) => c.method === 'getUpdates').length, frozen, 'no polls while the pack is disabled')

  const before = getUpdatesCalls(TOKEN_A).length
  await hook({ type: 'plugin-enabled' })
  await waitFor(() => getUpdatesCalls(TOKEN_A).length > before, 5000, 'polls resume after plugin-enabled')
  const runsBefore = runs.length
  server.updates[TOKEN_A].push(dms(8001, 777, '重新启用之后'))
  await waitFor(() => runs.length === runsBefore + 1, 5000, 'routing resumes')
  assert.equal(runs.at(-1).goal, '重新启用之后')
})

await check('the disposer stops every connection/timer; re-registering starts it again', async () => {
  const before = server.calls.filter((c) => c.method === 'getUpdates' || c.method === 'sendChatAction').length
  await dispose()
  await sleep(900)
  assert.equal(server.calls.filter((c) => c.method === 'getUpdates' || c.method === 'sendChatAction').length, before, 'no traffic after dispose')
  const idle = await services.get('status')()
  assert.ok(idle.bots.every((b) => b.running === false))

  const third = makeBridge()
  dispose = register(third.bridge)
  services = third.services
  await services.get('setDataRoot')({ root })
  await waitFor(() => getUpdatesCalls(TOKEN_A).length > 0, 5000, 'polls resume after re-register')
  const runsBefore = runs.length
  server.updates[TOKEN_A].push(dms(9001, 777, '重启之后还能用'))
  await waitFor(() => runs.length === runsBefore + 1, 5000, 'run after re-register')
  assert.equal(runs.at(-1).goal, '重启之后还能用')
  assert.equal(runs.at(-1).sessionId, SESSION_A)
})

await check('the settled hook drains the outbox of the session bot', async () => {
  writeOutbox(dataDir, [{ kind: 'text', botId: botA.id, peerKey: PEER_A, text: 'settle 后补发', ts: Date.now(), attempts: 0 }])
  await settledHooks.at(-1)({ sessionId: SESSION_A })
  await waitFor(() => server.sentTexts.some((s) => s.text === 'settle 后补发'), 5000, 'settled-hook drain')
  await waitFor(() => readOutbox(dataDir).length === 0, 4000, 'queue empty')
})

// ── wrap up ──

await dispose()
setTransportForTest(null)
rmSync(root, { recursive: true, force: true })
console.log(`\nintegration.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
