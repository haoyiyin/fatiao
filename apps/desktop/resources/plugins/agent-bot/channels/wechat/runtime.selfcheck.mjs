// wechat/runtime.selfcheck.mjs — offline end-to-end for the WeChat channel
// runtime (ported from the standalone pack's backend.selfcheck).
//
// The harness changed with the adapter shape: the host bridge stub became the
// pack's `deps` object (createChannelDeps + a stub hostCall), the runtime comes
// from createRuntime(deps), and the channel settings live in
// data/channels/wechat/config.json instead of the pack options. The assertions
// themselves are the ported originals, plus the drain unit block.
//
// Pure node: no Electron, no network. http.js gets a fake in-memory transport
// (setTransportForTest) that behaves like a scripted iLink server, and the host
// bridge is a stub that records host.call() traffic. A temp dataRoot holds the
// channel data dir and is removed at the end.
//
// Asserted invariants:
//   - login flow (wait -> scaned -> confirmed) writes ONLY changed config keys
//   - the getUpdates cursor advances once the batch is handed off; duplicate
//     deliveries across a crash-restart are absorbed by delivered.json
//   - duplicate delivery is dropped (message id + content fingerprint)
//   - DM policy is fail-closed (unknown peer and empty allowlist are denied)
//   - an allowed peer produces ensureSessionDir + agentRun with the sticky
//     session id, the routed agent and permissionMode {approvals:'auto'}
//   - an inbound image lands in the session uploads dir and in attachments
//   - a failed media download still runs the goal with a failure note
//   - -14 puts state into 'paused' (1h) and stops the long poll
//   - stop() notifies the server; a paused poll cannot be restarted
//   - send-file uploads/sends the file and enforces the size cap + dataRoot jail
//   - the outbox drain: single flight, rate limit is not an attempt, read-merge

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setTransportForTest } from './http.js'
import { aesEcbEncrypt, aesKeyFromApi, aesKeyToApi } from './crypto.js'
import { createRuntime } from './index.js'
import { pairingPatch } from './login.js'
import { createDrainer } from './drain.js'
import { enqueueOutbox, readOutbox, writeOutbox } from './outbox.js'
import { readSession } from './sessionmap.js'
import { qrMatrixText } from '../../qr.js'
import { addAgent } from '../../agents.js'
import { bind } from '../../bindings.js'
import { createStickyStore, readSessionContext, roomKeyFor, newSessionId } from '../../sessionmap-core.js'
import { createChannelDeps } from '../registry.js'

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

// ── temp dataRoot + channel config ──

const TOKEN = 'FAKE-TOKEN-FOR-TESTS'
const root = mkdtempSync(join(tmpdir(), 'fatiao-wechat-runtime-'))
process.env['FATIAO_DATA_ROOT'] = root // never read a real user config in this test
const packDir = join(root, 'agent', 'plugins', 'agent-bot')
const packData = join(packDir, 'data')
const channelDir = join(packData, 'channels', 'wechat')
const configFile = join(channelDir, 'config.json')
mkdirSync(channelDir, { recursive: true })

function readChannelConfig() {
  return existsSync(configFile) ? JSON.parse(readFileSync(configFile, 'utf8')) : {}
}
function writeChannelConfig(patch) {
  writeFileSync(configFile, JSON.stringify({ ...readChannelConfig(), ...patch }, null, 2))
}
writeChannelConfig({ enabled: true, dmPolicy: 'allowlist', allowedUserIds: 'peerA@im.wechat' })

const agent = addAgent(packData, { name: '微信助手', replyProgress: 'chat', reuseFatiaoSkills: false })
bind(packData, { agentId: agent.id, channel: 'wechat', botId: 'account' })
const ROOM_KEY = roomKeyFor(agent.id, 'wechat', 'account', 'peerA@im.wechat')
const DERIVED_SESSION = newSessionId(ROOM_KEY)

// ── scripted fake iLink server ──

const server = {
  qrRequests: 0,
  statuses: [],
  updates: [],
  lastBuf: 'BUF0',
  updateRequests: [],
  notifyStart: 0,
  notifyStop: 0,
  uploadUrls: 0,
  cdnUploads: 0,
  cdnBytes: Buffer.from(''),
  sends: [],
  cfgRequests: 0,
  typings: [],
}

const confirmed = {
  status: 'confirmed',
  ilink_bot_id: 'bot-1@im.bot',
  bot_token: 'TOKEN-1',
  baseurl: 'https://ilinkai.weixin.qq.com',
  ilink_user_id: 'botuser@im.wechat',
}

function jsonRes(obj, status = 200) {
  return { status, ok: status < 400, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(obj)) }
}
function bytesRes(body, headers = {}) {
  return { status: 200, ok: true, headers, body }
}

const transportImpl = async (req) => {
  const path = new URL(req.url).pathname
  if (path.endsWith('/ilink/bot/get_bot_qrcode')) {
    server.qrRequests++
    server.lastQrContent = `https://liteapp.weixin.qq.com/q/QR-${server.qrRequests}`
    return jsonRes({ ret: 0, qrcode: `QR-${server.qrRequests}`, qrcode_img_content: server.lastQrContent })
  }
  if (path.endsWith('/ilink/bot/get_qrcode_status')) {
    return jsonRes(server.statuses.length ? server.statuses.shift() : { status: 'wait' })
  }
  if (path.endsWith('/ilink/bot/msg/notifystart')) {
    server.notifyStart++
    return jsonRes({ ret: 0 })
  }
  if (path.endsWith('/ilink/bot/msg/notifystop')) {
    server.notifyStop++
    return jsonRes({ ret: 0 })
  }
  if (path.endsWith('/ilink/bot/getupdates')) {
    server.updateRequests.push(req.body)
    const next = server.updates.length ? server.updates.shift() : { ret: 0, msgs: [], get_updates_buf: server.lastBuf }
    if (next.get_updates_buf !== undefined) server.lastBuf = next.get_updates_buf
    return jsonRes(next)
  }
  if (path.endsWith('/ilink/bot/getuploadurl')) {
    server.uploadUrls++
    return jsonRes({ ret: 0, upload_full_url: 'https://cdn.example.invalid/upload?k=1' })
  }
  if (path.endsWith('/ilink/bot/sendmessage')) {
    server.sends.push(JSON.parse(req.body).msg)
    return jsonRes({ ret: 0 })
  }
  if (path.endsWith('/ilink/bot/getconfig')) {
    server.cfgRequests++
    return jsonRes({ ret: 0, typing_ticket: 'TT-1' })
  }
  if (path.endsWith('/ilink/bot/sendtyping')) {
    server.typings.push(JSON.parse(req.body || '{}'))
    return jsonRes({ ret: 0 })
  }
  if (path.includes('/download')) return bytesRes(server.cdnBytes)
  if (path.includes('/upload')) {
    server.cdnUploads++
    return bytesRes(Buffer.from(''), { 'x-encrypted-param': 'ENCPARAM-1' })
  }
  return jsonRes({ ret: 0 })
}
setTransportForTest(transportImpl)

// ── stub host bridge ──

const hostCalls = { ensureSessionDir: [], agentRun: [], agentCancel: [] }
const syncRace = [] // { at, buf } sampled DURING dispatch
/** When set, the next ensureSessionDir returns this id instead of the requested one. */
let forceRebindTo = null

function syncBuf() {
  const f = join(channelDir, 'sync.json')
  if (!existsSync(f)) return ''
  try {
    return String(JSON.parse(readFileSync(f, 'utf8')).getUpdatesBuf || '')
  } catch {
    return ''
  }
}

async function hostCall(name, args) {
  if (name === 'ensureSessionDir') {
    hostCalls.ensureSessionDir.push(args)
    syncRace.push({ at: 'ensureSessionDir', buf: syncBuf() })
    const forced = forceRebindTo
    forceRebindTo = null
    const sid = forced || args.sessionId
    const abs = join(root, 'sessions', sid)
    mkdirSync(abs, { recursive: true })
    return { sessionId: sid, relativeDir: `sessions/${sid}`, absolutePath: abs, recreated: false }
  }
  if (name === 'agentCancel') {
    hostCalls.agentCancel.push(args)
    return { ok: true }
  }
  if (name === 'agentRun') {
    syncRace.push({ at: 'agentRun', buf: syncBuf() })
    hostCalls.agentRun.push(args)
    return { ok: true }
  }
  if (name === 'setPluginConfig') {
    throw new Error('setPluginConfig must not be called: channel config is channel-owned')
  }
  throw new Error(`unexpected host.call('${name}')`)
}

const deps = createChannelDeps({
  dataRoot: root,
  packDir,
  hostCall,
  hostRequire: async (id) => {
    throw new Error(`unexpected require('${id}')`)
  },
  log: () => {},
  warn: () => {},
})
const runtime = createRuntime(deps)

const status = () => runtime.status()
await runtime.start()

// ── 1. login flow ──

const textMsgA = {
  message_id: '1001',
  from_user_id: 'peerA@im.wechat',
  context_token: 'CTX-A',
  item_list: [{ type: 1, text_item: { text: '你好' } }],
}

await check('loginStart -> confirmed writes only changed channel config keys', async () => {
  server.statuses.push({ status: 'wait' }, { status: 'scaned' }, confirmed)
  server.updates.push({ ret: 0, msgs: [textMsgA], get_updates_buf: 'BUF1' })

  const r = await runtime.service('loginStart')
  assert.ok(r.qr && r.qr.size > 0 && Array.isArray(r.qr.rows) && r.qr.rows.length === r.qr.size && r.qr.rows[0][0] === '1', 'QR ships as a compact matrix')
  assert.deepEqual(r.qr, qrMatrixText(server.lastQrContent), 'the matrix is the REAL QR of the content the phone scans')
  assert.ok(!/data:/.test(JSON.stringify(r)), 'no data: URL anywhere in the loginStart payload')
  assert.ok(JSON.stringify(r).length < 40_000, `loginStart payload stays under 40 KB (${JSON.stringify(r).length} bytes)`)
  assert.equal(r.expiresInMs, 300000)

  await waitFor(() => readChannelConfig().botToken === 'TOKEN-1', 8000, 'bot token written')
  const cfg = readChannelConfig()
  assert.equal(cfg.accountId, 'bot-1@im.bot')
  assert.ok(cfg.baseUrl === undefined || cfg.baseUrl === 'https://ilinkai.weixin.qq.com', 'confirmed default baseurl stays out of the patch')
  // Pure decision table for the first-ever pairing.
  const firstPair = pairingPatch(
    { enabled: false, botToken: '', accountId: '', baseUrl: 'https://ilinkai.weixin.qq.com', allowedUserIds: '' },
    { token: 'T2', accountId: 'bot-2@im.bot', baseUrl: '', userId: 'me@im.wechat' },
  )
  assert.deepEqual(firstPair, {
    botToken: 'T2',
    accountId: 'bot-2@im.bot',
    enabled: true,
    allowedUserIds: 'me@im.wechat',
    dmPolicy: 'allowlist',
  })
  assert.ok(server.notifyStart >= 1, 'notifyStart called')
  await waitFor(() => status().state === 'connected', 3000, 'status connected')
})

await check('a realistic iLink content URL still ships a <40 KB matrix, never a data URL', async () => {
  const url = 'https://liteapp.weixin.qq.com/q/' + 'Ab3D9fGh1Jk2Lm4nPq5Rs6Tu7Vw8Xy0z'.repeat(3)
  const wire = JSON.stringify({ qr: qrMatrixText(url), expiresInMs: 300000 })
  assert.ok(wire.length < 40_000, `realistic content wire stays small (${wire.length} bytes)`)
  assert.ok(!wire.includes('data:'), 'no data: URL anywhere on the wire')
})

await check('a fetch-level failure names the endpoint AND the network cause', async () => {
  const original = transportImpl
  setTransportForTest(async (req) => {
    if (String(req.url).includes('/getupdates')) {
      const cause = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
      throw Object.assign(new TypeError('fetch failed'), { cause })
    }
    return original(req)
  })
  await waitFor(() => String(status().lastError).includes('getupdates'), 12000, 'labeled fetch error')
  const msg = String(status().lastError)
  assert.ok(msg.includes('getupdates'), `endpoint labelled: ${msg}`)
  assert.ok(msg.includes('ECONNRESET'), `cause code surfaced: ${msg}`)
  setTransportForTest(original)
  writeFileSync(join(channelDir, 'state.json'), JSON.stringify({ pausedUntil: 0, lastError: '', lastErrorAt: 0, lastEventAt: 0 }))
})

await check('a client-side abort during QR polling is not shown as an error', async () => {
  const original = transportImpl
  setTransportForTest(async (req) => {
    if (String(req.url).includes('/get_qrcode_status')) {
      const err = new Error('This operation was aborted')
      err.name = 'AbortError'
      throw err
    }
    return original(req)
  })
  await runtime.service('loginStart')
  await sleep(1500)
  setTransportForTest(original)
  assert.equal(status().lastError, '', 'abort/timeout noise must never reach lastError')
})

// ── 2. dispatch: cursor after dispatch + agentRun params ──

await check('cursor persists only after dispatch; agentRun gets the routed session', async () => {
  await waitFor(() => syncBuf() === 'BUF1' && hostCalls.agentRun.length === 1, 8000, 'first dispatch')
  assert.ok(syncRace.length >= 2, 'both dispatch steps sampled the cursor')
  const deliveredFile = join(channelDir, 'delivered.json')
  assert.ok(existsSync(deliveredFile), 'delivered.json written')
  const delivered = JSON.parse(readFileSync(deliveredFile, 'utf8'))
  assert.ok(delivered.ids.includes('peerA@im.wechat:1001'), 'message id persisted as delivered')

  const ensured = hostCalls.ensureSessionDir[0]
  assert.equal(ensured.firstMessage, '你好')
  assert.deepEqual(ensured.permissionMode, { approvals: 'auto' })

  const run = hostCalls.agentRun[0]
  assert.equal(run.sessionId, DERIVED_SESSION, 'sticky id for the roomKey')
  assert.deepEqual(run.permissionMode, { approvals: 'auto' })
  assert.equal(run.goal, '你好')
  assert.equal(run.attachments, undefined, 'no attachments without media')

  const local = readSession(channelDir, run.sessionId)
  assert.equal(local.peerId, 'peerA@im.wechat')
  assert.equal(local.lastContextToken, 'CTX-A')
  assert.ok(local.lastInboundAt > 0)

  const ctxRecord = readSessionContext(packData, run.sessionId)
  assert.equal(ctxRecord.agentId, agent.id, 'session context names the routed agent')
  assert.equal(ctxRecord.botId, 'account')
  assert.equal(ctxRecord.channel, 'wechat')
})

// ── 3. channel settings (switch + allowlist) + sync ──

await check('globalSet merges one key at a time and never touches the sign-in', async () => {
  const tokenBefore = readChannelConfig().botToken
  await runtime.service('globalSet', { enabled: false })
  assert.equal(status().enabled, false, 'the channel switch turns off')
  assert.equal(status().running, false, 'turning the channel off stops the poll loop')
  assert.equal(status().connected, true, 'the sign-in is kept while the channel is off')
  assert.equal(readChannelConfig().botToken, tokenBefore, 'the token survives the off switch')
  await runtime.service('globalSet', { enabled: true })
  assert.equal(status().running, true, 'switching back on restarts the poll loop')

  const cfg = await runtime.service('globalSet', { dmPolicy: 'open', chunkChars: 999 })
  assert.equal(cfg.config.dmPolicy, 'open')
  assert.equal(cfg.config.chunkChars, 999, 'declared numeric key persisted')
  assert.equal(readChannelConfig().botToken, tokenBefore, 'the token survives a settings save')
  assert.equal(cfg.config.botToken, '', 'token is masked to the UI')
  assert.equal(cfg.config.hasToken, true, 'hasToken tells the UI a sign-in exists')
  await runtime.service('globalSet', { dmPolicy: 'allowlist' })
})

await check('sync starts/stops the poll from channel config', async () => {
  writeChannelConfig({ enabled: false })
  await runtime.service('sync')
  assert.equal(status().state, 'disabled')
  assert.equal(status().running, false)
  writeChannelConfig({ enabled: true })
  await runtime.service('sync')
  assert.equal(status().state, 'connected')
  assert.equal(status().running, true)
})

// ── 4. dedupe ──

await check('duplicate message is dropped (id + content fingerprint)', async () => {
  const runs = hostCalls.agentRun.length
  server.updates.push({ ret: 0, msgs: [textMsgA], get_updates_buf: 'BUF2' })
  await waitFor(() => syncBuf() === 'BUF2', 8000, 'duplicate batch')
  assert.equal(hostCalls.agentRun.length, runs, 'no second run for the duplicate')
})

// ── 5. DM policy fail-closed ──

await check('allowlist denies unknown peer; empty allowlist denies everyone', async () => {
  const ensures = hostCalls.ensureSessionDir.length
  server.updates.push({
    ret: 0,
    msgs: [{ message_id: '2001', from_user_id: 'stranger@im.wechat', item_list: [{ type: 1, text_item: { text: 'hi' } }] }],
    get_updates_buf: 'BUF3',
  })
  await waitFor(() => syncBuf() === 'BUF3', 8000, 'stranger batch')
  assert.equal(hostCalls.ensureSessionDir.length, ensures, 'unknown peer denied')

  writeChannelConfig({ allowedUserIds: '' })
  server.updates.push({
    ret: 0,
    msgs: [{ message_id: '2002', from_user_id: 'peerA@im.wechat', item_list: [{ type: 1, text_item: { text: 'still here?' } }] }],
    get_updates_buf: 'BUF3b',
  })
  await waitFor(() => syncBuf() === 'BUF3b', 8000, 'empty-allowlist batch')
  assert.equal(hostCalls.ensureSessionDir.length, ensures, 'empty allowlist denies fail-closed')
  writeChannelConfig({ allowedUserIds: 'peerA@im.wechat' })
})

// ── 6. inbound image -> attachment ──

await check('inbound image becomes attachment in the session uploads dir', async () => {
  const keyHex = '00112233445566778899aabbccddeeff'
  const plain = Buffer.from('FAKE-IMAGE-BYTES')
  server.cdnBytes = aesEcbEncrypt(plain, Buffer.from(keyHex, 'hex'))

  const runs = hostCalls.agentRun.length
  server.updates.push({
    ret: 0,
    msgs: [
      {
        message_id: '3001',
        from_user_id: 'peerA@im.wechat',
        context_token: 'CTX-IMG',
        item_list: [
          { type: 2, image_item: { media: { encrypt_query_param: 'P', aes_key: aesKeyToApi(keyHex) }, file_name: 'pic.jpg' } },
        ],
      },
    ],
    get_updates_buf: 'BUF4',
  })
  await waitFor(() => hostCalls.agentRun.length === runs + 1 && syncBuf() === 'BUF4', 8000, 'image batch')
  const run = hostCalls.agentRun.at(-1)
  assert.deepEqual(run.attachments, [{ name: 'pic.jpg', relPath: 'uploads/pic.jpg', size: plain.length }])
  assert.equal(run.goal, '', 'media-only messages carry no invented goal text')
  assert.deepEqual(readFileSync(join(root, 'sessions', run.sessionId, 'uploads', 'pic.jpg')), plain)
  assert.equal(hostCalls.ensureSessionDir.at(-1).firstMessage, undefined, 'later messages must not re-title the session')
  assert.equal(readSession(channelDir, run.sessionId).lastContextToken, 'CTX-IMG', 'context token refreshed for replies')
})

await check('failed media download still runs the goal with a failure note', async () => {
  const runs = hostCalls.agentRun.length
  server.updates.push({
    ret: 0,
    msgs: [
      {
        message_id: '3002',
        from_user_id: 'peerA@im.wechat',
        item_list: [
          { type: 2, image_item: { media: { encrypt_query_param: 'P', aes_key: 'not-a-valid-key' }, file_name: 'broken.jpg' } },
        ],
      },
    ],
    get_updates_buf: 'BUF5',
  })
  await waitFor(() => hostCalls.agentRun.length === runs + 1 && syncBuf() === 'BUF5', 8000, 'broken media batch')
  const run = hostCalls.agentRun.at(-1)
  assert.ok(run.goal.includes('附件下载失败：broken.jpg'), `goal carries failure note (got ${JSON.stringify(run.goal)})`)
  assert.equal(run.attachments, undefined, 'no attachment for the failed download')
})

// ── 7. -14 pause ──

await check('-14 pauses polling for 1h and stops the long poll', async () => {
  server.updates.push({ ret: -14, errmsg: 'token expired' })
  await waitFor(() => status().state === 'paused', 8000, 'paused state')
  const st = JSON.parse(readFileSync(join(channelDir, 'state.json'), 'utf8'))
  assert.ok(st.pausedUntil > Date.now() + 55 * 60 * 1000, 'pausedUntil is ~1h out')
  const calls = server.updateRequests.length
  await sleep(900)
  assert.equal(server.updateRequests.length, calls, 'no getupdates after -14')
  assert.equal(status().running, false, 'poll loop stopped')
})

// ── 8. lifecycle ──

await check('stop() notifies the server; a paused poll is not restarted', async () => {
  const stops = server.notifyStop
  await runtime.stop()
  await waitFor(() => server.notifyStop > stops, 3000, 'notifyStop')
  assert.equal(status().running, false, 'stopped')
  await runtime.start()
  await sleep(300)
  assert.equal(status().running, false, 'paused poll not restarted by start()')
})

// ── 9. send-file ──

await check('send-file uploads and sends to the channel peer; size cap + jail enforced', async () => {
  const run = hostCalls.agentRun.at(-1)
  const file = join(root, 'report.bin')
  writeFileSync(file, Buffer.alloc(2048, 7))

  const res = await runtime.tools['send-file']({ path: file, caption: 'cap' }, { sessionId: run.sessionId })
  assert.equal(res.status, 'ok')
  assert.equal(server.uploadUrls, 1)
  assert.equal(server.cdnUploads, 1)
  // One item per request: media first, caption second.
  assert.equal(server.sends.length, 2)
  const media = server.sends[0]
  const caption = server.sends[1]
  assert.equal(media.to_user_id, 'peerA@im.wechat')
  assert.equal(media.item_list[0].file_item.file_name, 'report.bin')
  assert.equal(media.item_list[0].file_item.len, '2048', 'len is a string on the wire')
  assert.equal(aesKeyFromApi(media.item_list[0].file_item.media.aes_key).length, 16)
  assert.equal(caption.item_list[0].text_item.text, 'cap')

  await assert.rejects(() => runtime.tools['send-file']({ path: 'relative.txt' }, { sessionId: run.sessionId }), /绝对路径/)
  await assert.rejects(() => runtime.tools['send-file']({ path: file }, {}), /无法确定发送对象/)

  // The pack token lives under dataRoot/agent: never sendable.
  const secret = join(packDir, 'data', 'channels', 'wechat', 'config.json')
  await assert.rejects(() => runtime.tools['send-file']({ path: secret }, { sessionId: run.sessionId }), /拒绝发送/)

  writeChannelConfig({ maxFileMB: 1 })
  const big = join(root, 'big.bin')
  writeFileSync(big, Buffer.alloc(1024 * 1024 + 1))
  await assert.rejects(() => runtime.tools['send-file']({ path: big }, { sessionId: run.sessionId }), /上限/)
  writeChannelConfig({ maxFileMB: 25 })
})

// ── 10. slash commands + typing indicator ──

await check('/help is answered in-pack (no agent run) and typing starts', async () => {
  // Recover from the earlier -14 test (it pauses polling for an hour).
  writeFileSync(join(channelDir, 'state.json'), JSON.stringify({ pausedUntil: 0, lastError: '', lastEventAt: 0 }))
  await runtime.service('sync')
  const before = hostCalls.agentRun.length
  const beforeSends = server.sends.length
  server.updates.push({
    ret: 0,
    msgs: [{ message_id: '9001', from_user_id: 'peerA@im.wechat', context_token: 'CTX-A', item_list: [{ type: 1, text_item: { text: '/help' } }] }],
    get_updates_buf: 'BUF-CMD',
  })
  await waitFor(() => server.sends.length > beforeSends, 8000, 'command reply')
  const reply = server.sends.slice(beforeSends).map((m) => JSON.stringify(m)).join(' ')
  assert.ok(reply.includes('/new'), 'help lists /new')
  assert.ok(reply.includes('/stop'), 'help lists /stop')
  assert.equal(hostCalls.agentRun.length, before, 'commands never reach the agent')
  await waitFor(() => server.typings.some((t) => Number(t.status) === 1), 8000, 'typing started')
  assert.ok(server.cfgRequests >= 1, 'typing ticket fetched via getconfig')

  const beforeStopSends = server.sends.length
  server.updates.push({
    ret: 0,
    msgs: [{ message_id: '9002', from_user_id: 'peerA@im.wechat', context_token: 'CTX-A', item_list: [{ type: 1, text_item: { text: '/stop' } }] }],
    get_updates_buf: 'BUF-CMD2',
  })
  await waitFor(() => hostCalls.agentCancel.length === 1, 8000, 'agentCancel called')
  assert.equal(hostCalls.agentCancel[0].sessionId, DERIVED_SESSION)
  await waitFor(() => server.sends.length > beforeStopSends, 8000, 'stop reply')
  assert.equal(hostCalls.agentRun.length, before, 'commands never reach the agent')
})

// ── 11. id-less inbound, outbox drain semantics ──

await check('an inbound message WITHOUT an id is dispatched', async () => {
  const before = hostCalls.agentRun.length
  server.updates.push({
    ret: 0,
    msgs: [{ from_user_id: 'peerA@im.wechat', context_token: 'CTX-A', item_list: [{ type: 1, text_item: { text: '没有 id 的消息' } }] }],
    get_updates_buf: 'BUF-NOID',
  })
  await waitFor(() => hostCalls.agentRun.length > before, 8000, 'id-less dispatch')
  assert.equal(hostCalls.agentRun.at(-1).sessionId, DERIVED_SESSION)
})

await check('the same text with a NEW id is dispatched twice (legit repeat)', async () => {
  const before = hostCalls.agentRun.length
  server.updates.push({
    ret: 0,
    msgs: [
      { message_id: '9101', from_user_id: 'peerA@im.wechat', context_token: 'CTX-A', item_list: [{ type: 1, text_item: { text: '好的' } }] },
      { message_id: '9102', from_user_id: 'peerA@im.wechat', context_token: 'CTX-A', item_list: [{ type: 1, text_item: { text: '好的' } }] },
    ],
    get_updates_buf: 'BUF-DUP',
  })
  await waitFor(() => hostCalls.agentRun.length >= before + 2, 8000, 'both repeats dispatched')
  assert.equal(hostCalls.agentRun.length, before + 2, 'content fingerprint must not drop an id-carrying repeat')
})

await check('outbox: single flight, rate limit is not an attempt, read-merge keeps new entries', async () => {
  writeOutbox(channelDir, [])
  const drainer = createDrainer({
    dataDir: () => channelDir,
    readConfig: () => readChannelConfigForDrain(),
    readState: () => JSON.parse(readFileSync(join(channelDir, 'state.json'), 'utf8')),
    writeState: (patch) => {
      const f = join(channelDir, 'state.json')
      const prev = existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {}
      writeFileSync(f, JSON.stringify({ ...prev, ...patch }))
    },
    log: () => {},
    warn: () => {},
  })
  // 1. rate-limited send keeps the entry and burns no attempt.
  enqueueOutbox(channelDir, { kind: 'text', peer: 'peerA@im.wechat', text: '限流保留' })
  const original = transportImpl
  setTransportForTest(async (req) => {
    if (String(req.url).includes('/sendmessage')) return jsonRes({ ret: -2, errmsg: 'prepare failed' })
    return original(req)
  })
  await drainer.drain()
  setTransportForTest(original)
  let left = readOutbox(channelDir)
  assert.equal(left.length, 1, 'rate-limited entry stays queued')
  assert.equal(left[0].attempts, 0, 'a rate limit must not count as an attempt')

  // 2. concurrent drains deliver exactly once.
  writeOutbox(channelDir, [])
  writeFileSync(join(channelDir, 'state.json'), JSON.stringify({ pausedUntil: 0, lastError: '', rateLimitedUntil: 0 }))
  enqueueOutbox(channelDir, { kind: 'text', peer: 'peerA@im.wechat', text: '去重我' })
  const before = server.sends.length
  await Promise.all([drainer.drain(), drainer.drain(), drainer.drain()])
  const texts = server.sends.slice(before).map((m) => JSON.stringify(m)).filter((t) => t.includes('去重我'))
  assert.equal(texts.length, 1, 'the queued text is delivered exactly once')

  // 2b. a SECOND drainer instance (the pi-extension is a different module
  // instance in the same process) shares the process-wide lock.
  writeOutbox(channelDir, [])
  const drainer2 = createDrainer({
    dataDir: () => channelDir,
    readConfig: () => readChannelConfigForDrain(),
    readState: () => JSON.parse(readFileSync(join(channelDir, 'state.json'), 'utf8')),
    writeState: (patch) => {
      const f = join(channelDir, 'state.json')
      const prev = existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {}
      writeFileSync(f, JSON.stringify({ ...prev, ...patch }))
    },
  })
  enqueueOutbox(channelDir, { kind: 'text', peer: 'peerA@im.wechat', text: '跨实例一次' })
  const before2 = server.sends.length
  await Promise.all([drainer.drain(), drainer2.drain()])
  const cross = server.sends.slice(before2).map((m) => JSON.stringify(m)).filter((t) => t.includes('跨实例一次'))
  assert.equal(cross.length, 1, 'two drainer instances (same process) send a queued entry once')
  // the lock must be released afterwards, not wedged on the settled promise
  enqueueOutbox(channelDir, { kind: 'text', peer: 'peerA@im.wechat', text: '锁后还能发' })
  const before3 = server.sends.length
  await drainer2.drain()
  assert.equal(server.sends.length, before3 + 1, 'drain keeps working after the shared lock is released')
  writeOutbox(channelDir, [])

  // 3. an entry enqueued during a drain survives the rewrite.
  writeOutbox(channelDir, [])
  enqueueOutbox(channelDir, { kind: 'text', peer: 'peerA@im.wechat', text: 'A' })
  let release = null
  const gate = new Promise((r) => {
    release = r
  })
  setTransportForTest(async (req) => {
    if (String(req.url).includes('/sendmessage') && String(req.body || '').includes('A')) await gate
    return original(req)
  })
  const drain = drainer.drain()
  await sleep(50)
  enqueueOutbox(channelDir, { kind: 'text', peer: 'peerA@im.wechat', text: 'B-during-drain' })
  release()
  await drain
  setTransportForTest(original)
  left = readOutbox(channelDir).map((e) => e.text)
  assert.ok(left.includes('B-during-drain'), 'entry appended mid-drain must survive')
  writeOutbox(channelDir, [])
})

function readChannelConfigForDrain() {
  const cfg = readChannelConfig()
  return {
    enabled: cfg.enabled === true,
    botToken: String(cfg.botToken || ''),
    baseUrl: cfg.baseUrl || 'https://ilinkai.weixin.qq.com',
    chunkChars: cfg.chunkChars,
    chunkDelayMs: cfg.chunkDelayMs,
    maxFileMB: cfg.maxFileMB || 25,
  }
}

await check('a file-only FIRST message is titled by the wall-clock stamp', async () => {
  const peer = 'peerFile@im.wechat'
  writeChannelConfig({ enabled: true, dmPolicy: 'allowlist', allowedUserIds: `peerA@im.wechat,${peer}` })
  const before = hostCalls.ensureSessionDir.length
  server.cdnBytes = Buffer.from('fake-image-bytes')
  server.updates.push({
    ret: 0,
    msgs: [
      {
        message_id: '9301',
        from_user_id: peer,
        context_token: 'CTX-F',
        item_list: [{ type: 2, image_item: { media: { full_url: 'https://cdn.example/f.png', aeskey: 'aa'.repeat(16), mid_size: 16 } } }],
      },
    ],
    get_updates_buf: 'BUF-F1',
  })
  await waitFor(() => hostCalls.ensureSessionDir.length > before, 8000, 'file-only dispatch')
  const titled = hostCalls.ensureSessionDir.at(-1)
  assert.match(titled.firstMessage, /^\d{14}$/, `YYYYMMDDHHmmss title, got ${JSON.stringify(titled.firstMessage)}`)
})

await check('a rebound (tombstoned) session id is remembered and reused', async () => {
  const peer = 'peerA@im.wechat'
  const rebound = 'plugin_sess_bot_rebound_fixed'
  forceRebindTo = rebound
  const before = hostCalls.agentRun.length
  server.updates.push({
    ret: 0,
    msgs: [{ message_id: '9201', from_user_id: peer, context_token: 'CTX-A', item_list: [{ type: 1, text_item: { text: '第一条' } }] }],
    get_updates_buf: 'BUF-RB1',
  })
  await waitFor(() => hostCalls.agentRun.length > before, 8000, 'first rebound dispatch')
  assert.equal(hostCalls.agentRun.at(-1).sessionId, rebound, 'run uses the rebound id')

  const sticky = createStickyStore({ sessionIdsFile: join(channelDir, 'session-ids.json'), roomsFile: join(channelDir, 'rooms.json') })
  assert.equal(sticky.sessionId(ROOM_KEY), rebound, 'rebound id is remembered per roomKey')

  server.updates.push({
    ret: 0,
    msgs: [{ message_id: '9202', from_user_id: peer, context_token: 'CTX-A', item_list: [{ type: 1, text_item: { text: '第二条' } }] }],
    get_updates_buf: 'BUF-RB2',
  })
  await waitFor(() => hostCalls.agentRun.length > before + 1, 8000, 'second dispatch')
  assert.equal(hostCalls.agentRun.at(-1).sessionId, rebound, 'the NEXT message keeps the remembered id')
  assert.equal(hostCalls.ensureSessionDir.at(-1).sessionId, rebound, 'no re-derive')
})

// ── 12. logout ──

await check('logout stops polling and clears the stored sign-in + peer map', async () => {
  const probe = 'plugin_sess_bot_probe'
  writeFileSync(
    join(channelDir, 'sessions', `${probe}.json`),
    JSON.stringify({ sessionId: probe, peerId: 'probe@im.wechat' }),
  )
  assert.ok(status().peerCount >= 1, 'peer map visible while signed in')
  await runtime.service('logout')
  const cfg = readChannelConfig()
  assert.equal(cfg.botToken, '')
  assert.equal(cfg.accountId, '')
  assert.equal(cfg.allowedUserIds, '', 'the paired account id is dropped with the sign-in')
  assert.equal(status().state, 'logged-out')
  assert.equal(status().running, false)
  assert.equal(status().peerCount, 0, 'no stale conversation count after logout')
  assert.equal(existsSync(join(channelDir, 'sessions', `${probe}.json`)), false, 'peer map cleared')
})

// ── teardown ──

await runtime.stop()
setTransportForTest(null)
rmSync(root, { recursive: true, force: true })

console.log(`\nruntime.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
