// feishu/outbound.selfcheck.mjs — REST sender contract for outbound.js.
//
// Fully offline: http.js gets a scripted fake transport, so every request shape
// (endpoint, query, headers, body) is asserted and every error path can be forced
// without a token or a network. The tenant-token cache is exercised with an
// injected clock.

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setTransportForTest } from './http.js'
import {
  ERR_BAD_REQUEST,
  ERR_PERMISSION,
  ERR_RATE_LIMIT,
  ERR_SERVER,
  ERR_TOKEN,
  apiError,
  downloadResource,
  getTenantToken,
  getBotInfo,
  isDeniedSendPath,
  mediaKindForPath,
  mediaUploadTimeoutMs,
  multipartBody,
  resetTokenCacheForTest,
  sendFile,
  sendText,
  stripMediaLines,
  verifyBot,
} from './outbound.js'
import { MAX_FILE_MB } from './protocol.js'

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

// ── fake platform ──

const server = {
  requests: [],
  routes: new Map(),
}

function json(obj, status = 200) {
  return { status, ok: status < 400, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(obj)) }
}

function bytes(body, headers = {}) {
  return { status: 200, ok: true, headers, body: Buffer.isBuffer(body) ? body : Buffer.from(body) }
}

/** Scripts the next response for a path (FIFO); used for retry/refresh flows. */
function script(path, responses) {
  server.routes.set(path, [...responses])
}

setTransportForTest(async (req) => {
  const url = new URL(req.url)
  server.requests.push({
    method: req.method,
    path: url.pathname,
    search: url.search,
    query: url.searchParams,
    headers: req.headers || {},
    body: req.body,
    rawBody: Buffer.isBuffer(req.body) ? req.body : undefined,
    maxBytes: req.maxBytes,
  })
  const queue = server.routes.get(url.pathname)
  if (queue && queue.length > 0) return queue.shift()
  throw new Error(`no scripted response for ${url.pathname}`)
})

const lastRequest = () => server.requests[server.requests.length - 1]
const requestsTo = (path) => server.requests.filter((r) => r.path === path)
function reset() {
  server.requests.length = 0
  server.routes.clear()
  resetTokenCacheForTest()
}

const BASE = 'https://open.feishu.cn'
const TOKEN_PATH = '/open-apis/auth/v3/tenant_access_token/internal'
const SEND_PATH = '/open-apis/im/v1/messages'
const FILE_PATH = '/open-apis/im/v1/files'
const IMAGE_PATH = '/open-apis/im/v1/images'

const tokenOk = (token = 'T1', expire = 7200) => json({ code: 0, tenant_access_token: token, expire })
const sendOk = (id = 'om_1') => json({ code: 0, data: { message_id: id } })

// ── tenant token ──

await check('tenant token request shape + cache until expire-300', async () => {
  reset()
  script(TOKEN_PATH, [tokenOk('T1', 1000)])
  let now = 1_000_000
  const t1 = await getTenantToken({ baseUrl: BASE, appId: 'cli_a', appSecret: 's', now: () => now })
  eq(t1, 'T1', 'token')
  eq(lastRequest().body, JSON.stringify({ app_id: 'cli_a', app_secret: 's' }), 'body')
  eq(requestsTo(TOKEN_PATH).length, 1, 'one request')
  // 1000 - 300 = 700s of validity.
  now += 699_000
  eq(await getTenantToken({ baseUrl: BASE, appId: 'cli_a', appSecret: 's', now: () => now }), 'T1', 'served from cache')
  eq(requestsTo(TOKEN_PATH).length, 1, 'still one request')
  now += 2_000
  script(TOKEN_PATH, [tokenOk('T2', 1000)])
  eq(await getTenantToken({ baseUrl: BASE, appId: 'cli_a', appSecret: 's', now: () => now }), 'T2', 'refreshed')
  eq(requestsTo(TOKEN_PATH).length, 2, 'second request after expiry')
})

await check('concurrent refreshes collapse into one request (single flight)', async () => {
  reset()
  script(TOKEN_PATH, [tokenOk('T1', 7200)])
  const [a, b, c] = await Promise.all([
    getTenantToken({ baseUrl: BASE, appId: 'cli_a', appSecret: 's' }),
    getTenantToken({ baseUrl: BASE, appId: 'cli_a', appSecret: 's' }),
    getTenantToken({ baseUrl: BASE, appId: 'cli_a', appSecret: 's' }),
  ])
  eq([a, b, c], ['T1', 'T1', 'T1'], 'all callers get the token')
  eq(requestsTo(TOKEN_PATH).length, 1, 'one refresh for three callers')
})

await check('a failed refresh does not poison the cache', async () => {
  reset()
  script(TOKEN_PATH, [json({ code: 10003, msg: 'invalid param' })])
  let err = null
  try {
    await getTenantToken({ baseUrl: BASE, appId: 'cli_a', appSecret: 'bad' })
  } catch (e) {
    err = e
  }
  assert.ok(err, 'must throw')
  eq(err.code, ERR_BAD_REQUEST, 'classified')
  assert.ok(err.message.includes('10003'), 'raw platform code in the message')
  script(TOKEN_PATH, [tokenOk('T9', 7200)])
  eq(await getTenantToken({ baseUrl: BASE, appId: 'cli_a', appSecret: 'good' }), 'T9', 'retry succeeds')
})

await check('tokens are cached per app, not per pack', async () => {
  reset()
  script(TOKEN_PATH, [tokenOk('A', 7200)])
  eq(await getTenantToken({ baseUrl: BASE, appId: 'cli_a', appSecret: 's' }), 'A', 'app A')
  script(TOKEN_PATH, [tokenOk('B', 7200)])
  eq(await getTenantToken({ baseUrl: BASE, appId: 'cli_b', appSecret: 's' }), 'B', 'app B has its own')
  eq(requestsTo(TOKEN_PATH).length, 2, 'two requests')
})

await check('bot info / verifyBot never return the secret or the token', async () => {
  reset()
  script(TOKEN_PATH, [tokenOk('T1')])
  script('/open-apis/bot/v3/info', [
    json({ code: 0, bot: { app_name: '小发', open_id: 'ou_bot', activate_status: 2 } }),
  ])
  const info = await getBotInfo({ baseUrl: BASE, appId: 'cli_a', appSecret: 's3cret' })
  eq(info, { appName: '小发', openId: 'ou_bot', avatarUrl: '', activateStatus: 2 }, 'bot info')
  eq(lastRequest().headers.Authorization, 'Bearer T1', 'bearer token')
  reset()
  script(TOKEN_PATH, [tokenOk('T1')])
  script('/open-apis/bot/v3/info', [json({ code: 0, bot: { app_name: 'x', open_id: 'ou_b' } })])
  const verified = await verifyBot({ baseUrl: BASE, appId: 'cli_a', appSecret: 's3cret' })
  assert.ok(!JSON.stringify(verified).includes('s3cret'), 'no secret in the result')
  assert.ok(!JSON.stringify(verified).includes('T1'), 'no token in the result')
})

// ── error classification ──

await check('apiError classifies the platform codes', () => {
  eq(apiError(99991663, 'token expired').code, ERR_TOKEN, 'token')
  eq(apiError(99991664, 'token invalid').code, ERR_TOKEN, 'token 2')
  eq(apiError(230013, 'bot has no permission').code, ERR_PERMISSION, 'permission')
  eq(apiError(99991400, 'no auth').code, ERR_PERMISSION, 'auth')
  eq(apiError(230001, 'format').code, ERR_BAD_REQUEST, 'bad request')
  eq(apiError(12345, 'mystery').code, ERR_BAD_REQUEST, 'unknown codes are terminal, not retried')
  const err = apiError(230013, 'bot is not in the chat')
  assert.ok(err.message.includes('230013') && err.message.includes('bot is not in the chat'), 'raw code + message surfaced')
})

// ── text ──

await check('sendText: chunk order, ≥1s gap, and the exact body shape', async () => {
  reset()
  script(TOKEN_PATH, [tokenOk('T1')])
  script(SEND_PATH, [sendOk('om_1'), sendOk('om_2'), sendOk('om_3')])
  const sleeps = []
  const text = 'a'.repeat(25)
  await sendText({
    baseUrl: BASE,
    appId: 'cli_a',
    appSecret: 's',
    chatId: 'oc_chat',
    text,
    chunkChars: 10,
    chunkDelayMs: 100,
    sleep: async (ms) => sleeps.push(ms),
  })
  const sends = requestsTo(SEND_PATH)
  eq(sends.length, 3, 'three chunks')
  eq(sends.map((r) => JSON.parse(JSON.parse(r.body).content).text), ['a'.repeat(10), 'a'.repeat(10), 'a'.repeat(5)], 'chunk order')
  eq(sleeps, [1000, 1000], 'gap floored at 1s (platform rate limit)')
  eq(sends[0].search, '?receive_id_type=chat_id', 'receive_id_type')
  eq(JSON.parse(sends[0].body).receive_id, 'oc_chat', 'receive_id')
  eq(JSON.parse(sends[0].body).msg_type, 'text', 'msg_type')
  eq(sends[0].headers.Authorization, 'Bearer T1', 'authorization')
})

await check('sendText strips MEDIA: directives (never shown to the user)', async () => {
  reset()
  script(TOKEN_PATH, [tokenOk('T1')])
  script(SEND_PATH, [sendOk()])
  await sendText({
    baseUrl: BASE,
    appId: 'cli_a',
    appSecret: 's',
    chatId: 'oc_chat',
    text: '结果如下\nMEDIA:/tmp/deck.pptx\n请查收',
    sleep: async () => {},
  })
  const sent = JSON.parse(JSON.parse(requestsTo(SEND_PATH)[0].body).content).text
  eq(sent, '结果如下\n请查收', 'directive removed')
})

await check('sendText reports `remaining` when a later chunk fails', async () => {
  reset()
  script(TOKEN_PATH, [tokenOk('T1')])
  script(SEND_PATH, [sendOk(), json({ code: 230013, msg: 'no permission' })])
  let err = null
  try {
    await sendText({
      baseUrl: BASE,
      appId: 'cli_a',
      appSecret: 's',
      chatId: 'oc_chat',
      text: 'a'.repeat(25),
      chunkChars: 10,
      sleep: async () => {},
    })
  } catch (e) {
    err = e
  }
  assert.ok(err, 'must throw')
  eq(err.code, ERR_PERMISSION, 'classified')
  eq(err.remaining, ['a'.repeat(10), 'a'.repeat(5)], 'only the unsent chunks')
})

await check('expired token: refresh once and retry, never more', async () => {
  reset()
  script(TOKEN_PATH, [tokenOk('T1', 7200), tokenOk('T2', 7200)])
  script(SEND_PATH, [json({ code: 99991663, msg: 'token expired' }), sendOk()])
  await sendText({ baseUrl: BASE, appId: 'cli_a', appSecret: 's', chatId: 'oc_chat', text: 'hi', sleep: async () => {} })
  const sends = requestsTo(SEND_PATH)
  eq(sends.length, 2, 'one retry')
  eq(requestsTo(TOKEN_PATH).length, 2, 'token refreshed before the retry')
  eq(sends[0].headers.Authorization, 'Bearer T1', 'first attempt used the cached token')
  eq(sends[1].headers.Authorization, 'Bearer T2', 'second attempt carries the fresh token')
})

await check('permission errors are terminal (no retry)', async () => {
  reset()
  script(TOKEN_PATH, [tokenOk('T1')])
  script(SEND_PATH, [json({ code: 230013, msg: 'the bot is not in this chat' })])
  let err = null
  try {
    await sendText({ baseUrl: BASE, appId: 'cli_a', appSecret: 's', chatId: 'oc_chat', text: 'hi', sleep: async () => {} })
  } catch (e) {
    err = e
  }
  eq(err.code, ERR_PERMISSION, 'classified')
  eq(requestsTo(SEND_PATH).length, 1, 'exactly one attempt')
})

await check('rate limit (HTTP 429) backs off then fails with the rate-limit code', async () => {
  reset()
  script(TOKEN_PATH, [tokenOk('T1')])
  script(SEND_PATH, [json({ code: -1 }, 429), json({ code: -1 }, 429), json({ code: -1 }, 429), json({ code: -1 }, 429)])
  let err = null
  const waits = []
  try {
    await sendText({
      baseUrl: BASE,
      appId: 'cli_a',
      appSecret: 's',
      chatId: 'oc_chat',
      text: 'hi',
      sleep: async (ms) => waits.push(ms),
    })
  } catch (e) {
    err = e
  }
  eq(err.code, ERR_RATE_LIMIT, 'classified')
  eq(requestsTo(SEND_PATH).length, 4, 'initial + 3 retries')
  eq(waits, [700, 1400, 2100], 'linear backoff between retries')
  eq(err.remaining, ['hi'], 'the drain may retry it later')
})

await check('5xx is retried and then reported as a server error', async () => {
  reset()
  script(TOKEN_PATH, [tokenOk('T1')])
  script(SEND_PATH, [json({}, 502), json({}, 502), json({}, 502), json({}, 502)])
  let err = null
  try {
    await sendText({ baseUrl: BASE, appId: 'cli_a', appSecret: 's', chatId: 'oc_chat', text: 'hi', sleep: async () => {} })
  } catch (e) {
    err = e
  }
  eq(err.code, ERR_SERVER, 'classified')
  eq(requestsTo(SEND_PATH).length, 4, 'bounded retries')
})

// ── files ──

const tmp = mkdtempSync(join(tmpdir(), 'fatiao-feishu-outbound-'))
const filePath = join(tmp, '报告 final.txt')
writeFileSync(filePath, 'hello file')
const imagePath = join(tmp, '图.png')
writeFileSync(imagePath, 'PNG-BYTES')
const bigImagePath = join(tmp, 'big.png')
writeFileSync(bigImagePath, Buffer.alloc(11 * 1024 * 1024, 7))

await check('multipart body carries the platform field names', () => {
  const body = multipartBody(
    [
      { name: 'file_type', value: 'stream' },
      { name: 'file_name', value: 'a.txt' },
      { name: 'file', filename: '中文 名.txt', content: Buffer.from('x') },
    ],
    'BOUNDARY',
  ).toString('utf8')
  assert.ok(body.includes('Content-Disposition: form-data; name="file_type"'), 'file_type part')
  assert.ok(body.includes('name="file_name"'), 'file_name part')
  const disposition = body.split('\r\n').find((l) => l.includes('filename='))
  assert.ok(/filename="[\x20-\x7e]*"/.test(disposition), `ASCII fallback filename (${disposition})`)
  assert.ok(disposition.includes("filename*=UTF-8''%E4%B8%AD%E6%96%87%20%E5%90%8D.txt"), 'RFC 5987 UTF-8 filename')
  assert.ok(body.endsWith('--BOUNDARY--\r\n'), 'closing boundary')
})

await check('sendFile uploads with file_type=stream then sends msg_type=file', async () => {
  reset()
  script(TOKEN_PATH, [tokenOk('T1')])
  script(FILE_PATH, [json({ code: 0, data: { file_key: 'file_v3_abc' } })])
  script(SEND_PATH, [sendOk()])
  const res = await sendFile({ baseUrl: BASE, appId: 'cli_a', appSecret: 's', chatId: 'oc_chat', filePath, sleep: async () => {} })
  eq(res.kind, 'file', 'kind')
  eq(res.name, '报告 final.txt', 'name')
  const upload = requestsTo(FILE_PATH)[0]
  const raw = upload.rawBody.toString('utf8')
  assert.ok(raw.includes('name="file_type"') && raw.includes('stream'), 'file_type=stream')
  assert.ok(raw.includes('name="file_name"') && raw.includes('报告 final.txt'), 'file_name')
  assert.ok(upload.headers['Content-Type'].startsWith('multipart/form-data; boundary='), 'multipart content type')
  const send = requestsTo(SEND_PATH)[0]
  eq(JSON.parse(send.body).msg_type, 'file', 'msg_type')
  eq(JSON.parse(JSON.parse(send.body).content).file_key, 'file_v3_abc', 'file_key')
})

await check('small images take the image route (image_type=message)', async () => {
  reset()
  script(TOKEN_PATH, [tokenOk('T1')])
  script(IMAGE_PATH, [json({ code: 0, data: { image_key: 'img_v3_1' } })])
  script(SEND_PATH, [sendOk()])
  const res = await sendFile({ baseUrl: BASE, appId: 'cli_a', appSecret: 's', chatId: 'oc_chat', filePath: imagePath, sleep: async () => {} })
  eq(res.kind, 'image', 'kind')
  assert.ok(requestsTo(IMAGE_PATH)[0].rawBody.toString('utf8').includes('image_type'), 'image_type part')
  eq(JSON.parse(requestsTo(SEND_PATH)[0].body).msg_type, 'image', 'msg_type')
  eq(JSON.parse(JSON.parse(requestsTo(SEND_PATH)[0].body).content).image_key, 'img_v3_1', 'image_key')
})

await check('images over the 10 MB image cap fall back to the file route', async () => {
  reset()
  assert.ok(statSync(bigImagePath).size > 10 * 1024 * 1024, 'fixture is over the image cap')
  script(TOKEN_PATH, [tokenOk('T1')])
  script(FILE_PATH, [json({ code: 0, data: { file_key: 'file_big' } })])
  script(SEND_PATH, [sendOk()])
  const res = await sendFile({ baseUrl: BASE, appId: 'cli_a', appSecret: 's', chatId: 'oc_chat', filePath: bigImagePath, sleep: async () => {} })
  eq(res.kind, 'file', 'kind')
  eq(requestsTo(IMAGE_PATH).length, 0, 'image endpoint untouched')
  eq(requestsTo(FILE_PATH).length, 1, 'file endpoint used')
})

await check('over maxFileMB is refused before any request', async () => {
  reset()
  script(TOKEN_PATH, [tokenOk('T1')])
  let err = null
  try {
    await sendFile({ baseUrl: BASE, appId: 'cli_a', appSecret: 's', chatId: 'oc_chat', filePath: bigImagePath, maxFileMB: 5, sleep: async () => {} })
  } catch (e) {
    err = e
  }
  eq(err.code, 'E_MEDIA_TOO_LARGE', 'classified')
  eq(server.requests.length, 0, 'no traffic at all')
  eq(MAX_FILE_MB, 30, 'platform cap')
})

await check('mediaKindForPath + upload timeout bounds', () => {
  eq(mediaKindForPath('/tmp/a.PNG'), 'image', 'uppercase ext')
  eq(mediaKindForPath('/tmp/a.pdf'), 'file', 'document')
  eq(mediaKindForPath('/tmp/a'), 'file', 'no extension')
  eq(mediaUploadTimeoutMs(1), 120_000, 'floor')
  eq(mediaUploadTimeoutMs(1024 * 1024 * 1024), 600_000, 'ceiling')
  assert.ok(mediaUploadTimeoutMs(25 * 1024 * 1024) > 60_000, 'scales with size')
})

await check('isDeniedSendPath blocks dataRoot/agent only', () => {
  const root = mkdtempSync(join(tmpdir(), 'fatiao-feishu-root-'))
  mkdirSync(join(root, 'agent', 'plugins', 'feishu-channel'), { recursive: true })
  const secret = join(root, 'agent', 'plugins', 'feishu-channel', 'bots.json')
  writeFileSync(secret, '{}')
  mkdirSync(join(root, 'deliverables'), { recursive: true })
  const ok = join(root, 'deliverables', 'report.md')
  writeFileSync(ok, 'x')
  eq(isDeniedSendPath(secret, root), true, 'agent dir denied')
  eq(isDeniedSendPath(ok, root), false, 'deliverable allowed')
  eq(isDeniedSendPath(ok, ''), false, 'no dataRoot → no judgement')
  rmSync(root, { recursive: true, force: true })
})

// ── inbound resources ──

await check('downloadResource GETs the message resource with type', async () => {
  reset()
  script(TOKEN_PATH, [tokenOk('T1')])
  script('/open-apis/im/v1/messages/om_1/resources/file_v3_x', [bytes(Buffer.from('payload'), { 'content-type': 'application/octet-stream' })])
  const buf = await downloadResource({ baseUrl: BASE, appId: 'cli_a', appSecret: 's', messageId: 'om_1', fileKey: 'file_v3_x', type: 'image', maxBytes: 4 * 1024 * 1024 })
  eq(buf.toString('utf8'), 'payload', 'bytes')
  const req = lastRequest()
  eq(req.method, 'GET', 'GET')
  eq(req.query.get('type'), 'image', 'type query')
  eq(req.headers.Authorization, 'Bearer T1', 'auth')
  // Without this the transport buffers the whole body before the size check, so
  // a 5 GB inbound file would be held in memory (see http.js defaultTransport).
  eq(req.maxBytes, 4 * 1024 * 1024, 'the size cap reaches the transport, not just the post-hoc check')
})

await check('downloadResource surfaces platform errors and empty bodies', async () => {
  reset()
  script(TOKEN_PATH, [tokenOk('T1')])
  script('/open-apis/im/v1/messages/om_1/resources/k1', [json({ code: 234043, msg: 'wrong resource type' }, 400)])
  let err = null
  try {
    await downloadResource({ baseUrl: BASE, appId: 'cli_a', appSecret: 's', messageId: 'om_1', fileKey: 'k1' })
  } catch (e) {
    err = e
  }
  assert.ok(err && err.message.includes('234043'), 'raw code surfaced')
  script('/open-apis/im/v1/messages/om_1/resources/k1', [bytes(Buffer.alloc(0))])
  let empty = null
  try {
    await downloadResource({ baseUrl: BASE, appId: 'cli_a', appSecret: 's', messageId: 'om_1', fileKey: 'k1' })
  } catch (e) {
    empty = e
  }
  eq(empty.code, ERR_SERVER, 'empty body is an error')
})

await check('stripMediaLines keeps the rest of the reply', () => {
  eq(stripMediaLines('a\nMEDIA:/x/y.pdf\nb'), 'a\nb', 'removed')
  eq(stripMediaLines('a\nMEDIA:\nb'), 'a\nMEDIA:\nb', 'a bare MEDIA: marker is left alone')
})

rmSync(tmp, { recursive: true, force: true })
setTransportForTest(null)

console.log(`\noutbound.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
