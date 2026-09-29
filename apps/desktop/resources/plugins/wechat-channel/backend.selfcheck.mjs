// wechat-channel/backend.selfcheck.mjs — integration selfcheck for backend.js.
//
// Pure node: no Electron, no network. http.js gets a fake in-memory transport
// (setTransportForTest) that behaves like a scripted iLink server, and the host
// bridge is a stub that records host.call() traffic. A temp dataRoot is used
// for config.json / data/state.json / data/sync.json, and removed at the end.
//
// Asserted invariants (plan P3):
//   - login flow (wait -> scaned -> confirmed) writes ONLY changed declared keys
//   - the getUpdates cursor advances once the batch is handed off; duplicate
//     deliveries across a crash-restart are absorbed by data/delivered.json
//   - duplicate delivery is dropped (message id + content fingerprint)
//   - DM policy is fail-closed (unknown peer and empty allowlist are denied)
//   - an allowed peer produces ensureSessionDir + agentRun with a
//     plugin_sess_wx_* session id and permissionMode {approvals:'auto'}
//   - an inbound image lands in the session uploads dir and in attachments
//   - a failed media download still runs the goal with a failure note
//   - -14 puts state into 'paused' (1h) and stops the long poll
//   - lifecycle before-quit stops cleanly + notifyStop; app-ready cannot
//     restart a paused poll
//   - send-file uploads/sends the file and enforces the size cap

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setTransportForTest } from './http.js'
import { aesEcbEncrypt, aesKeyFromApi, aesKeyToApi } from './crypto.js'
import { register, pairingPatch } from './backend.js'
import { enqueueOutbox, readOutbox, writeOutbox } from './outbox.js'
import { sessionIdForPeer } from './sessionmap.js'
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(cond, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await cond()) return
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label || 'condition'}`)
    await sleep(25)
  }
}

// ── temp dataRoot ──

const TOKEN = 'FAKE-TOKEN-FOR-TESTS'
const root = mkdtempSync(join(tmpdir(), 'fatiao-weixin-selfcheck-'))
process.env['FATIAO_DATA_ROOT'] = root // never read a real user config in this test
const packDir = join(root, 'agent', 'plugins', 'wechat-channel')
const dataDir = join(packDir, 'data')

mkdirSync(dataDir, { recursive: true })
const configFile = join(packDir, 'config.json')
function readConfigFile() {
  return existsSync(configFile) ? JSON.parse(readFileSync(configFile, 'utf8')) : {}
}
function writeConfig(patch) {
  writeFileSync(configFile, JSON.stringify({ ...readConfigFile(), ...patch }, null, 2))
}
function syncBuf() {
  const f = join(dataDir, 'sync.json')
  if (!existsSync(f)) return ''
  try {
    return String(JSON.parse(readFileSync(f, 'utf8')).getUpdatesBuf || '')
  } catch {
    return ''
  }
}
writeConfig({ enabled: true, dmPolicy: 'allowlist', allowedUserIds: 'peerA@im.wechat' })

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

const DECLARED_KEYS = new Set([
  'enabled', 'persona', 'botToken', 'accountId', 'baseUrl', 'dmPolicy', 'allowedUserIds',
  'replyProgress', 'chunkChars', 'chunkDelayMs', 'maxFileMB', 'botAgent',
])
const hostCalls = { ensureSessionDir: [], agentRun: [], setPluginConfig: [], agentCancel: [], annotateMessage: 0 }
/** When set, the next ensureSessionDir returns this id instead of the requested one. */
let forceRebindTo = null
const syncRace = [] // { at, buf } sampled DURING dispatch

async function hostCall(name, args) {
  if (name === 'setPluginConfig') {
    const patch = (args && args.patch) || {}
    for (const key of Object.keys(patch)) {
      assert.ok(DECLARED_KEYS.has(key), `backend wrote undeclared option '${key}'`)
    }
    hostCalls.setPluginConfig.push(patch)
    writeConfig(patch)
    return readConfigFile()
  }
  if (name === 'getPluginConfig') return readConfigFile()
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
  if (name === 'annotateMessage') {
    hostCalls.annotateMessage = (hostCalls.annotateMessage || 0) + 1
    return { ok: true, applied: true }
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
  throw new Error(`unexpected host.call('${name}')`)
}

const services = new Map()
const tools = new Map()
const lifecycles = []
const settledHooks = []
const bridge = {
  onAgentSettled: (fn) => settledHooks.push(fn),
  slug: 'wechat-channel',
  require: async (id) => {
    throw new Error(`unexpected require('${id}')`)
  },
  host: { call: hostCall },
  registerTool: (name, fn) => tools.set(name, fn),
  registerService: (name, fn) => services.set(name, fn),
  registerIpcChannel: () => {},
  registerRetrieval: () => {},
  onLifecycle: (fn) => lifecycles.push(fn),
}

register(bridge)
assert.ok(services.has('status') && services.has('loginStart') && services.has('logout') && services.has('sync'), 'PORT A services registered')
assert.ok(tools.has('send-file'), 'send-file tool registered')
await services.get('setDataRoot')({ root })

const status = () => services.get('status')()

// ── 1. login flow ──

const textMsgA = {
  message_id: '1001',
  from_user_id: 'peerA@im.wechat',
  context_token: 'CTX-A',
  item_list: [{ type: 1, text_item: { text: '你好' } }],
}

await check('loginStart -> confirmed writes only changed declared config keys', async () => {
  server.statuses.push({ status: 'wait' }, { status: 'scaned' }, confirmed)
  server.updates.push({ ret: 0, msgs: [textMsgA], get_updates_buf: 'BUF1' })

  const r = await services.get('loginStart')()
  assert.ok(r.qr && r.qr.size > 0 && Array.isArray(r.qr.rows) && r.qr.rows.length === r.qr.size && r.qr.rows[0][0] === '1', 'QR ships as a compact matrix (finder corner dark)')
  assert.deepEqual(r.qr, qrMatrixText(server.lastQrContent), 'the matrix is the REAL QR of the content the phone scans')
  assert.ok(!/data:/.test(JSON.stringify(r)), 'no data: URL anywhere in the loginStart payload (the qrDataUrl regression)')
  assert.ok(JSON.stringify(r).length < 40_000, `loginStart payload stays under 40 KB (${JSON.stringify(r).length} bytes)`)
  assert.equal(r.expiresInMs, 300000)

  await waitFor(() => readConfigFile().botToken === 'TOKEN-1', 8000, 'bot token written')
  const cfg = readConfigFile()
  assert.equal(cfg.accountId, 'bot-1@im.bot')
  // confirmed baseurl === default: the backend writes only CHANGED keys.
  assert.ok(cfg.baseUrl === undefined || cfg.baseUrl === 'https://ilinkai.weixin.qq.com')
  const patch = hostCalls.setPluginConfig.at(-1)
  assert.equal(patch.botToken, 'TOKEN-1')
  assert.equal(patch.accountId, 'bot-1@im.bot')
  // An allowlist the user curated is respected; baseUrl is unchanged so it stays
  // out of the patch entirely.
  assert.equal(patch.enabled, undefined, 'already enabled -> not re-written')
  assert.equal(patch.dmPolicy, undefined, 'existing allowlist is left alone')
  assert.equal(patch.allowedUserIds, undefined, 'existing allowlist is left alone')
  assert.ok(patch.baseUrl === undefined, 'baseUrl unchanged -> not in patch')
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
  // The login content is a liteapp deep link; the pre-fix qrSvgDataUrl of a
  // realistic (≈128-char) one measured 117,598 bytes and did not reach the
  // renderer. The compact wire must stay small no matter how long the URL is.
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
  writeFileSync(join(dataDir, 'state.json'), JSON.stringify({ pausedUntil: 0, lastError: '', lastErrorAt: 0, lastEventAt: 0 }))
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
  await services.get('loginStart')()
  await new Promise((r) => setTimeout(r, 1500))
  setTransportForTest(original)
  assert.equal(status().lastError, '', 'abort/timeout noise must never reach lastError')
})

// ── 2. dispatch: cursor after dispatch + agentRun params ──

await check('cursor persists only after dispatch; agentRun gets channel session', async () => {
  await waitFor(() => syncBuf() === 'BUF1' && hostCalls.agentRun.length === 1, 8000, 'first dispatch')
  assert.ok(syncRace.length >= 2, 'both dispatch steps sampled the cursor')
  // Concurrency contract (2026-09-28): the cursor advances as soon as the batch
  // is handed off — a long agent run must not stall the long poll. Restart
  // safety is carried by data/delivered.json instead of by the cursor position.
  const deliveredFile = join(dataDir, 'delivered.json')
  assert.ok(existsSync(deliveredFile), 'delivered.json written')
  const delivered = JSON.parse(readFileSync(deliveredFile, 'utf8'))
  assert.ok(delivered.ids.includes('peerA@im.wechat:1001'), 'message id persisted as delivered')

  const ensured = hostCalls.ensureSessionDir[0]
  assert.equal(ensured.firstMessage, '你好')
  assert.deepEqual(ensured.permissionMode, { approvals: 'auto' })

  const run = hostCalls.agentRun[0]
  assert.equal(run.sessionId, sessionIdForPeer('peerA@im.wechat'))
  assert.ok(run.sessionId.startsWith('plugin_sess_wx_'), 'session id prefix')
  assert.deepEqual(run.permissionMode, { approvals: 'auto' })
  assert.equal(run.goal, '你好')
  assert.equal(run.attachments, undefined, 'no attachments without media')

  const sess = JSON.parse(readFileSync(join(dataDir, 'sessions', `${run.sessionId}.json`), 'utf8'))
  assert.equal(sess.peerId, 'peerA@im.wechat')
  assert.equal(sess.lastContextToken, 'CTX-A')
  assert.ok(sess.lastInboundAt > 0)
})

// ── 3. global settings (page switch + progress level) + sync ────────────────
// The page writes its two global settings through the pack's own services so it
// never has to round-trip the token-holding config. Covered here because a
// regression would silently stop the poll loop, strand a bad progress value in
// config.json, or wipe the sign-in.

await check('globalSet merges one key at a time and never touches the sign-in', async () => {
  const cfgPath = join(root, 'agent', 'plugins', 'wechat-channel', 'config.json')
  const tokenBefore = JSON.parse(readFileSync(cfgPath, 'utf8')).botToken

  await services.get('globalSet')({ enabled: false })
  const off = await services.get('globalGet')()
  assert.equal(off.enabled, false, 'the master switch turns off')
  assert.equal((await services.get('status')()).running, false, 'turning the channel off stops the poll loop')
  assert.equal((await services.get('status')()).connected, true, 'the sign-in is kept while the channel is off')
  assert.equal(JSON.parse(readFileSync(cfgPath, 'utf8')).botToken, tokenBefore, 'the token survives the off switch')

  await services.get('globalSet')({ enabled: true })
  assert.equal((await services.get('status')()).running, true, 'switching back on restarts the poll loop')

  const afterLevel = await services.get('globalSet')({ replyProgress: 'verbose' })
  assert.equal(afterLevel.replyProgress, 'verbose', 'new level is echoed back')
  assert.equal(JSON.parse(readFileSync(cfgPath, 'utf8')).replyProgress, 'verbose', 'level is persisted')
  assert.equal(JSON.parse(readFileSync(cfgPath, 'utf8')).botToken, tokenBefore, 'the token survives the level change')

  const afterReject = await services.get('globalSet')({ replyProgress: 'nonsense' })
  assert.equal(afterReject.replyProgress, 'verbose', 'an unknown level is ignored, not stored')

  // Reload semantics: every read goes back to config.json, so both values must
  // be findable there unchanged.
  const reload = JSON.parse(readFileSync(cfgPath, 'utf8'))
  assert.equal(reload.enabled, true, 'enabled persisted across a re-read')
  assert.equal(reload.replyProgress, 'verbose', 'replyProgress persisted across a re-read')
  assert.equal((await services.get('globalGet')()).replyProgress, 'verbose', 'globalGet re-reads from disk')

  // leave the fixture exactly as this case found it (off, default level)
  await services.get('globalSet')({ enabled: false })
  await services.get('globalSet')({ replyProgress: 'chat' })
})

await check('personaSet merges one key and never touches the sign-in', async () => {
  const cfgPath = join(root, 'agent', 'plugins', 'wechat-channel', 'config.json')
  const tokenBefore = JSON.parse(readFileSync(cfgPath, 'utf8')).botToken

  const saved = await services.get('personaSet')({ text: '你是小红。' })
  assert.equal(saved.text, '你是小红。', 'personaSet echoes the stored text')
  assert.equal(JSON.parse(readFileSync(cfgPath, 'utf8')).persona, '你是小红。', 'persona is persisted')
  assert.equal(JSON.parse(readFileSync(cfgPath, 'utf8')).botToken, tokenBefore, 'the token survives a persona save')
  assert.deepEqual(hostCalls.setPluginConfig.at(-1), { persona: '你是小红。' }, 'personaSet writes exactly one key')
  assert.equal((await services.get('personaGet')()).text, '你是小红。', 'personaGet re-reads from disk')

  await services.get('personaSet')({ text: '' })
  assert.equal(JSON.parse(readFileSync(cfgPath, 'utf8')).persona, '', 'an empty persona clears it')
})

await check('sync starts/stops the poll from config', async () => {
  writeConfig({ enabled: false })
  await services.get('sync')()
  assert.equal(status().state, 'disabled')
  assert.equal(status().running, false)
  writeConfig({ enabled: true })
  await services.get('sync')()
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

  writeConfig({ allowedUserIds: '' })
  server.updates.push({
    ret: 0,
    msgs: [{ message_id: '2002', from_user_id: 'peerA@im.wechat', item_list: [{ type: 1, text_item: { text: 'still here?' } }] }],
    get_updates_buf: 'BUF3b',
  })
  await waitFor(() => syncBuf() === 'BUF3b', 8000, 'empty-allowlist batch')
  assert.equal(hostCalls.ensureSessionDir.length, ensures, 'empty allowlist denies fail-closed')
  writeConfig({ allowedUserIds: 'peerA@im.wechat' })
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
  // No placeholder text and no duplicated file name: the host appends its own
  // `[附件] name (uploads/…)` note to whatever goal we pass.
  assert.equal(run.goal, '', 'media-only messages carry no invented goal text')
  assert.deepEqual(readFileSync(join(root, 'sessions', run.sessionId, 'uploads', 'pic.jpg')), plain)
  // Write-once: only the first message of a conversation carries the title.
  assert.equal(hostCalls.ensureSessionDir.at(-1).firstMessage, undefined, 'later messages must not re-title the session')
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
  const st = JSON.parse(readFileSync(join(dataDir, 'state.json'), 'utf8'))
  assert.ok(st.pausedUntil > Date.now() + 55 * 60 * 1000, 'pausedUntil is ~1h out')
  const calls = server.updateRequests.length
  await sleep(900)
  assert.equal(server.updateRequests.length, calls, 'no getupdates after -14')
  assert.equal(status().running, false, 'poll loop stopped')
})

// ── 8. lifecycle ──

await check('before-quit stops cleanly + notifyStop; app-ready cannot restart paused poll', async () => {
  const stops = server.notifyStop
  await Promise.all(lifecycles.map((fn) => fn({ type: 'before-quit' })))
  await waitFor(() => server.notifyStop > stops, 3000, 'notifyStop')
  assert.equal(status().running, false, 'stopped')
  await Promise.all(lifecycles.map((fn) => fn({ type: 'app-ready' })))
  await sleep(300)
  assert.equal(status().running, false, 'paused poll not restarted by app-ready')
})

// ── 9. send-file ──

await check('send-file uploads and sends to the channel peer; size cap enforced', async () => {
  const run = hostCalls.agentRun.at(-1)
  const file = join(root, 'report.bin')
  writeFileSync(file, Buffer.alloc(2048, 7))

  const res = await tools.get('send-file')({ path: file, caption: 'cap' }, { sessionId: run.sessionId })
  assert.equal(res.status, 'ok')
  assert.equal(server.uploadUrls, 1)
  assert.equal(server.cdnUploads, 1)
  // One item per request: caption text, then the file.
  assert.equal(server.sends.length, 2)
  // Media first, caption second (a retried entry must not re-send its caption).
  const msg = server.sends[0]
  const textMsg = server.sends[1]
  assert.equal(textMsg.to_user_id, 'peerA@im.wechat')
  assert.equal(textMsg.item_list.length, 1)
  assert.equal(textMsg.item_list[0].text_item.text, 'cap')
  assert.equal(msg.to_user_id, 'peerA@im.wechat')
  assert.equal(msg.item_list.length, 1)
  assert.equal(msg.item_list[0].file_item.file_name, 'report.bin')
  assert.equal(msg.item_list[0].file_item.len, '2048', 'len is a string on the wire')
  assert.equal(aesKeyFromApi(msg.item_list[0].file_item.media.aes_key).length, 16)

  await assert.rejects(() => tools.get('send-file')({ path: 'relative.txt' }, { sessionId: run.sessionId }), /绝对路径/)

  writeConfig({ maxFileMB: 1 })
  const big = join(root, 'big.bin')
  writeFileSync(big, Buffer.alloc(1024 * 1024 + 1))
  await assert.rejects(() => tools.get('send-file')({ path: big }, { sessionId: run.sessionId }), /上限/)
})

// ── 10. slash commands + typing indicator ──

await check('/help is answered in-pack (no agent run) and typing starts', async () => {
  // Recover from the earlier -14 test (it pauses polling for an hour).
  writeFileSync(join(dataDir, 'state.json'), JSON.stringify({ pausedUntil: 0, lastError: '', lastEventAt: 0 }))
  await services.get('sync')()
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

  // /stop routes through the generic agentCancel host service.
  const beforeStopSends = server.sends.length
  server.updates.push({
    ret: 0,
    msgs: [{ message_id: '9002', from_user_id: 'peerA@im.wechat', context_token: 'CTX-A', item_list: [{ type: 1, text_item: { text: '/stop' } }] }],
    get_updates_buf: 'BUF-CMD2',
  })
  await waitFor(() => hostCalls.agentCancel.length === 1, 8000, 'agentCancel called')
  assert.equal(hostCalls.agentCancel[0].sessionId, sessionIdForPeer('peerA@im.wechat'))
  await waitFor(() => server.sends.length > beforeStopSends, 8000, 'stop reply')
  assert.equal(hostCalls.agentRun.length, before, 'commands never reach the agent')
})

// ── 11. id-less inbound, outbox drain semantics ──

await check('an inbound message WITHOUT an id is dispatched (regression: TDZ crash)', async () => {
  const before = hostCalls.agentRun.length
  const beforeSends = server.sends.length
  server.updates.push({
    ret: 0,
    msgs: [{ from_user_id: 'peerA@im.wechat', context_token: 'CTX-A', item_list: [{ type: 1, text_item: { text: '没有 id 的消息' } }] }],
    get_updates_buf: 'BUF-NOID',
  })
  await waitFor(() => hostCalls.agentRun.length > before, 8000, 'id-less dispatch')
  assert.equal(hostCalls.agentRun.at(-1).sessionId, sessionIdForPeer('peerA@im.wechat'))
  assert.ok(server.sends.length >= beforeSends)
})

await check('the same text with a NEW id is dispatched twice (legit repeat, no fingerprint drop)', async () => {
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

await check('concurrent drains send each queued entry exactly once (single-flight)', async () => {
  writeOutbox(dataDir, [])
  enqueueOutbox(dataDir, { kind: 'text', peer: 'peerA@im.wechat', text: '去重我' })
  const before = server.sends.length
  await Promise.all(settledHooks.map((fn) => fn({ sessionId: 'plugin_sess_wx_x', runId: 'r1' })))
  await Promise.all(settledHooks.map((fn) => fn({ sessionId: 'plugin_sess_wx_x', runId: 'r2' })))
  const texts = server.sends.slice(before).map((m) => JSON.stringify(m)).filter((t) => t.includes('去重我'))
  // The live poll loop drains on its own cadence, so the exact queue contents are
  // racy here; the invariant under test is: never more than one delivery.
  assert.equal(texts.length, 1, 'the queued text must be delivered exactly once')
  assert.ok(!texts.some((t) => t.includes('去重我') && t.includes('去重我去重我')))
})

await check('a rate-limited drain keeps the entry and does not burn an attempt', async () => {
  writeOutbox(dataDir, [])
  enqueueOutbox(dataDir, { kind: 'text', peer: 'peerA@im.wechat', text: '限流保留' })
  const original = transportImpl
  setTransportForTest(async (req) => {
    if (String(req.url).includes('/sendmessage')) return jsonRes({ ret: -2, errmsg: 'prepare failed' })
    return original(req)
  })
  await settledHooks[0]({ sessionId: 'plugin_sess_wx_x', runId: 'r3' })
  setTransportForTest(original)
  const left = readOutbox(dataDir)
  assert.equal(left.length, 1, 'rate-limited entry stays queued')
  assert.equal(left[0].text, '限流保留')
  assert.equal(left[0].attempts, 0, 'a rate limit must not count as an attempt')
  writeOutbox(dataDir, [])
})

await check('an entry enqueued during a drain survives (no lost update)', async () => {
  writeOutbox(dataDir, [])
  enqueueOutbox(dataDir, { kind: 'text', peer: 'peerA@im.wechat', text: 'A' })
  const original = transportImpl
  let release = null
  const gate = new Promise((r) => { release = r })
  setTransportForTest(async (req) => {
    if (String(req.url).includes('/sendmessage') && String(req.body || '').includes('A')) {
      await gate
    }
    return original(req)
  })
  const drain = settledHooks[0]({ sessionId: 'plugin_sess_wx_x', runId: 'r4' })
  await new Promise((r) => setTimeout(r, 50))
  enqueueOutbox(dataDir, { kind: 'text', peer: 'peerA@im.wechat', text: 'B-during-drain' })
  release()
  await drain
  setTransportForTest(original)
  const left = readOutbox(dataDir).map((e) => e.text)
  assert.ok(left.includes('B-during-drain'), 'entry appended mid-drain must survive the rewrite')
  writeOutbox(dataDir, [])
})

await check('a file-only FIRST message is titled by the wall-clock stamp', async () => {
  const peer = 'peerFile@im.wechat'
  writeConfig({ enabled: true, dmPolicy: 'allowlist', allowedUserIds: `peerA@im.wechat,${peer}` })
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
  assert.match(
    titled.firstMessage,
    /^\d{14}$/,
    `YYYYMMDDHHmmss title, got ${JSON.stringify(titled.firstMessage)}`,
  )
})

await check('a rebound (tombstoned) session id is remembered and reused', async () => {
  // The host NEVER resurrects a tombstoned id: it hands back a fresh one. The
  // pack must stick to it, or every message would open another conversation.
  const peer = 'peerA@im.wechat'
  forceRebindTo = 'plugin_sess_wx_rebound_fixed'
  const before = hostCalls.agentRun.length
  server.updates.push({
    ret: 0,
    msgs: [{ message_id: '9201', from_user_id: peer, context_token: 'CTX-A', item_list: [{ type: 1, text_item: { text: '第一条' } }] }],
    get_updates_buf: 'BUF-RB1',
  })
  await waitFor(() => hostCalls.agentRun.length > before, 8000, 'first rebound dispatch')
  assert.equal(hostCalls.agentRun.at(-1).sessionId, 'plugin_sess_wx_rebound_fixed', 'run uses the rebound id')

  const resolved = JSON.parse(readFileSync(join(packDir, 'data', 'session-ids.json'), 'utf8'))
  assert.equal(resolved[peer], 'plugin_sess_wx_rebound_fixed', 'rebound id is remembered per room')

  server.updates.push({
    ret: 0,
    msgs: [{ message_id: '9202', from_user_id: peer, context_token: 'CTX-A', item_list: [{ type: 1, text_item: { text: '第二条' } }] }],
    get_updates_buf: 'BUF-RB2',
  })
  await waitFor(() => hostCalls.agentRun.length > before + 1, 8000, 'second dispatch')
  assert.equal(
    hostCalls.agentRun.at(-1).sessionId,
    'plugin_sess_wx_rebound_fixed',
    'the NEXT message keeps the remembered id (no new conversation)',
  )
  assert.equal(hostCalls.ensureSessionDir.at(-1).sessionId, 'plugin_sess_wx_rebound_fixed', 'no re-derive')
})

// ── 12. logout ──

await check('logout stops polling and clears the stored sign-in', async () => {
  // Seed a peer map so the logout cleanup is actually exercised.
  writeFileSync(
    join(dataDir, 'sessions', 'plugin_sess_wx_probe.json'),
    JSON.stringify({ sessionId: 'plugin_sess_wx_probe', peerId: 'probe@im.wechat' }),
  )
  assert.ok(status().peerCount >= 1, 'peer map visible while signed in')

  await services.get('logout')()
  const cfg = readConfigFile()
  assert.equal(cfg.botToken, '')
  assert.equal(cfg.accountId, '')
  assert.equal(cfg.allowedUserIds, '', 'the paired account id is dropped with the sign-in')
  assert.equal(status().state, 'logged-out')
  assert.equal(status().running, false)
  assert.equal(status().peerCount, 0, 'no stale conversation count after logout')
  assert.equal(existsSync(join(dataDir, 'sessions', 'plugin_sess_wx_probe.json')), false, 'peer map cleared')
})

// ── teardown ──

setTransportForTest(null)
rmSync(root, { recursive: true, force: true })

console.log(`\nbackend.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
