// outbound.selfcheck.mjs — no network: every request goes through a fake
// transport installed with setTransportForTest. Verifies chunking order and
// spacing, -14 retry, -2 surfacing, media upload crypto/item shape, size gate,
// and the session map (atomic overwrite + list).

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setTransportForTest } from './http.js'
import { aesEcbDecrypt, aesEcbEncrypt, aesKeyFromApi, aesKeyToApi, pkcs7PaddedSize } from './crypto.js'
import * as outbound from './outbound.js'
import { mediaUploadTimeoutMs } from './outbound.js'
import { downloadAndDecryptMedia, getUpdates } from './ilink.js'
import * as sessionmap from './sessionmap.js'

const BASE = 'https://api.example.invalid'
const CDN = 'https://cdn.example.invalid/c2c'

let pass = 0
let fail = 0

async function check(name, fn) {
  try {
    await fn()
    pass++
    console.log(`ok - ${name}`)
  } catch (e) {
    fail++
    console.error(`FAIL - ${name}: ${e?.message}`)
  }
}

function jsonRes(obj, status = 200) {
  return {
    status,
    ok: status < 400,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify(obj)),
  }
}

function bytesRes(body, headers = {}, status = 200) {
  return { status, ok: status < 400, headers, body }
}

const tmpDirs = []
function mkTmp(prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix))
  tmpDirs.push(d)
  return d
}

const md5hex = (buf) => createHash('md5').update(buf).digest('hex')

// ── 1. text chunking: order + delays ──

await check('sendText chunks in order with delays', async () => {
  const calls = []
  const sleeps = []
  setTransportForTest(async (req) => {
    calls.push(req)
    return jsonRes({ ret: 0 })
  })
  const res = await outbound.sendText({
    baseUrl: BASE,
    token: 'T',
    peer: 'u@im.wechat',
    text: 'a'.repeat(25),
    contextToken: 'CTX',
    chunkChars: 10,
    chunkDelayMs: 50,
    sleep: async (ms) => { sleeps.push(ms) },
  })
  assert.deepEqual(res.chunks, ['aaaaaaaaaa', 'aaaaaaaaaa', 'aaaaa'])
  assert.equal(calls.length, 3)
  const sent = calls.map((c) => JSON.parse(c.body).msg.item_list[0].text_item.text)
  assert.deepEqual(sent, ['aaaaaaaaaa', 'aaaaaaaaaa', 'aaaaa'])
  assert.deepEqual(sleeps, [50, 50], 'one sleep between each pair of chunks')
})

// ── 2. -14 => exactly one tokenless retry, then success ──

await check('-14 retries exactly once without context_token', async () => {
  const calls = []
  setTransportForTest(async (req) => {
    const body = JSON.parse(req.body)
    calls.push(body.msg)
    if (calls.length === 1) return jsonRes({ ret: -14, errmsg: 'token expired' })
    return jsonRes({ ret: 0 })
  })
  await outbound.sendText({
    baseUrl: BASE,
    token: 'T',
    peer: 'u',
    text: 'hello',
    contextToken: 'CTX',
    sleep: async () => {},
  })
  assert.equal(calls.length, 2, 'one retry only')
  assert.equal(calls[0].context_token, 'CTX')
  assert.equal(calls[1].context_token, undefined, 'retry drops context_token')
})

await check('-14 without context_token throws (no retry)', async () => {
  let n = 0
  setTransportForTest(async () => {
    n++
    return jsonRes({ ret: -14 })
  })
  await assert.rejects(
    () => outbound.sendText({ baseUrl: BASE, token: 'T', peer: 'u', text: 'x', sleep: async () => {} }),
    (e) => e.code === -14,
  )
  assert.equal(n, 1)
})

await check('-14 retry that fails again throws after exactly one retry', async () => {
  let n = 0
  setTransportForTest(async () => {
    n++
    return jsonRes({ ret: -14, errmsg: 'still expired' })
  })
  await assert.rejects(
    () =>
      outbound.sendText({
        baseUrl: BASE,
        token: 'T',
        peer: 'u',
        text: 'hello',
        contextToken: 'CTX',
        sleep: async () => {},
      }),
    (e) => e.code === -14,
  )
  assert.equal(n, 2, 'one tokenless retry, then the error propagates')
})

// ── 3. -2 surfaces a rate-limit error ──

await check('-2 surfaces rate limit error', async () => {
  setTransportForTest(async () => jsonRes({ ret: -2, errmsg: 'too fast' }))
  await assert.rejects(
    () =>
      outbound.sendText({
        baseUrl: BASE,
        token: 'T',
        peer: 'u',
        text: 'hello',
        contextToken: 'CTX',
        sleep: async () => {},
      }),
    (e) => e.code === -2,
  )
})

// ── 3b. -2 + a stale-session errmsg is NOT a rate limit ──

await check('-2 (prepare failed) retries once without context_token', async () => {
  const bodies = []
  let n = 0
  setTransportForTest(async (req) => {
    n++
    bodies.push(JSON.parse(req.body))
    return n === 1 ? jsonRes({ ret: -2, errmsg: 'prepare failed' }) : jsonRes({ ret: 0, msg_id: '1' })
  })
  await outbound.sendText({
    baseUrl: BASE,
    token: 'T',
    peer: 'u',
    text: 'hello',
    contextToken: 'CTX',
    sleep: async () => {},
  })
  assert.equal(n, 2, 'exactly one tokenless retry')
  assert.equal(bodies[0].msg.context_token, 'CTX', 'first attempt echoes the token')
  assert.equal(bodies[1].msg.context_token, undefined, 'retry must drop the stale token')
})

await check('-2 (prepare failed) with no token → E_SESSION_NOT_READY, never a rate limit', async () => {
  setTransportForTest(async () => jsonRes({ ret: -2, errmsg: 'prepare failed' }))
  let caught = null
  try {
    await outbound.sendText({ baseUrl: BASE, token: 'T', peer: 'u', text: 'hello', sleep: async () => {} })
  } catch (e) {
    caught = e
  }
  assert.equal(caught?.code, 'E_SESSION_NOT_READY', `code, got ${caught?.code}`)
  assert.ok(
    !/rate limit/i.test(String(caught?.message ?? '')),
    `message must not mention a rate limit (wrong outbox lane): ${caught?.message}`,
  )
})

// ── 4/5. media upload: crypto round-trip + item fields ──

await check('media upload ciphertext decrypts to original + item fields', async () => {
  const dir = mkTmp('ft-wx-out-')
  const filePath = join(dir, 'photo.png')
  const original = Buffer.from(Array.from({ length: 200 }, (_, i) => (i * 7) % 256))
  writeFileSync(filePath, original)

  const captured = {}
  const sends = []
  setTransportForTest(async (req) => {
    if (req.url.includes('/getuploadurl')) {
      captured.uploadReq = JSON.parse(req.body)
      return jsonRes({ ret: 0, upload_param: 'UPPARAM' })
    }
    if (req.url.includes('/upload')) {
      captured.cipher = Buffer.from(req.body)
      captured.uploadUrl = req.url
      return bytesRes(Buffer.from(''), { 'x-encrypted-param': 'ENC-PARAM-XYZ' })
    }
    if (req.url.includes('/sendmessage')) {
      sends.push(JSON.parse(req.body).msg.item_list)
      return jsonRes({ ret: 0 })
    }
    throw new Error(`unexpected request ${req.method} ${req.url}`)
  })

  const out = await outbound.sendMediaFile({
    baseUrl: BASE,
    cdnBaseUrl: CDN,
    token: 'T',
    peer: 'u@im.wechat',
    filePath,
    caption: '看这张',
    maxFileMB: 25,
    contextToken: 'CTX',
  })
  assert.equal(out.kind, 'image')

  const keyHex = captured.uploadReq.aeskey
  assert.match(keyHex, /^[0-9a-f]{32}$/)
  assert.equal(captured.uploadReq.rawfilemd5, md5hex(original))
  assert.equal(captured.uploadReq.rawsize, original.length)
  assert.equal(captured.uploadReq.filesize, pkcs7PaddedSize(original.length))
  assert.equal(captured.uploadReq.media_type, 1, 'png => image media_type')
  assert.equal(captured.uploadReq.to_user_id, 'u@im.wechat')
  assert.ok(captured.uploadUrl.includes('encrypted_query_param=UPPARAM'))
  assert.ok(captured.uploadUrl.includes(`filekey=${captured.uploadReq.filekey}`))

  const decrypted = aesEcbDecrypt(captured.cipher, Buffer.from(keyHex, 'hex'))
  assert.deepEqual(decrypted, original, 'AES-ECB ciphertext round-trips')

  // One item per request (the official client never batches caption + media),
  // and media FIRST: a retried entry must not re-send a caption that already went out.
  assert.equal(sends.length, 2, 'media and caption are two separate sends')
  assert.equal(sends[0].length, 1)
  assert.equal(sends[0][0].type, 2, 'media first')
  assert.equal(sends[1].length, 1)
  assert.equal(sends[1][0].type, 1)
  assert.equal(sends[1][0].text_item.text, '看这张')
  const media = sends[0][0].image_item
  assert.equal(media.media.aes_key, Buffer.from(keyHex, 'utf8').toString('base64'))
  assert.deepEqual(aesKeyFromApi(media.media.aes_key), Buffer.from(keyHex, 'hex'))
  assert.equal(media.media.encrypt_query_param, 'ENC-PARAM-XYZ')
  assert.equal(media.media.encrypt_type, 1)
  // Per-type payload: an image carries `mid_size` (ciphertext bytes) and must NOT
  // carry file_item fields — the server answers "invalid request" if it does.
  assert.equal(media.mid_size, pkcs7PaddedSize(original.length))
  assert.equal(media.file_name, undefined)
  assert.equal(media.len, undefined)
})

await check('media without caption sends a single item + video/file kinds', async () => {
  const dir = mkTmp('ft-wx-out2-')
  const vid = join(dir, 'clip.mp4')
  const bin = join(dir, 'data.zip')
  writeFileSync(vid, Buffer.from('v'.repeat(64)))
  writeFileSync(bin, Buffer.from('z'.repeat(64)))
  let itemList = null
  setTransportForTest(async (req) => {
    if (req.url.includes('/getuploadurl')) return jsonRes({ ret: 0, upload_full_url: `${CDN}/upload?x=1` })
    if (req.url.includes('/upload')) return bytesRes(Buffer.from(''), { 'x-encrypted-param': 'E' })
    if (req.url.includes('/sendmessage')) {
      itemList = JSON.parse(req.body).msg.item_list
      return jsonRes({ ret: 0 })
    }
    throw new Error(`unexpected ${req.url}`)
  })
  const v = await outbound.sendMediaFile({ baseUrl: BASE, cdnBaseUrl: CDN, token: 'T', peer: 'u', filePath: vid, maxFileMB: 25 })
  assert.equal(v.kind, 'video')
  assert.equal(itemList.length, 1)
  assert.ok(itemList[0].video_item)
  assert.equal(itemList[0].video_item.video_size, pkcs7PaddedSize(64))
  const f = await outbound.sendMediaFile({ baseUrl: BASE, cdnBaseUrl: CDN, token: 'T', peer: 'u', filePath: bin, maxFileMB: 25 })
  assert.equal(f.kind, 'file')
  assert.ok(itemList[0].file_item)
  assert.equal(itemList[0].file_item.file_name, 'data.zip')
  assert.equal(itemList[0].file_item.len, '64', 'len is a plaintext byte count sent as a string')
})

await check('upload timeout scales with the file size (slow-uplink guard)', () => {
  // 25 MB (the default cap) must survive a 60 KB/s floor: ~490s, under the 900s ceiling.
  const t25 = mediaUploadTimeoutMs(25 * 1024 * 1024)
  assert.ok(t25 >= 400_000 && t25 <= 900_000, `25MB timeout sane: ${t25}`)
  // Tiny files keep a floor so a slow handshake still has room.
  assert.equal(mediaUploadTimeoutMs(1024), 120_000)
  // Huge files are capped so a wedged socket cannot hang the run forever.
  assert.equal(mediaUploadTimeoutMs(1024 * 1024 * 1024), 900_000)
  assert.ok(mediaUploadTimeoutMs(50 * 1024 * 1024) > mediaUploadTimeoutMs(5 * 1024 * 1024), 'monotonic')
})

await check('maxFileMB is enforced with a clear error', async () => {
  const dir = mkTmp('ft-wx-out3-')
  const big = join(dir, 'big.bin')
  writeFileSync(big, Buffer.alloc(4096, 1))
  setTransportForTest(async () => jsonRes({ ret: 0 }))
  await assert.rejects(
    () =>
      outbound.sendMediaFile({
        baseUrl: BASE,
        cdnBaseUrl: CDN,
        token: 'T',
        peer: 'u',
        filePath: big,
        maxFileMB: 0.001,
      }),
    (e) => e.code === 'E_MEDIA_TOO_LARGE' && /too large/.test(e.message),
  )

  // Boundary: exactly at the limit passes, one byte over fails.
  setTransportForTest(async (req) => {
    if (req.url.includes('/getuploadurl')) return jsonRes({ ret: 0, upload_param: 'P' })
    if (req.url.includes('/upload')) return bytesRes(Buffer.from(''), { 'x-encrypted-param': 'E' })
    return jsonRes({ ret: 0 })
  })
  const limitMB = 1 / 1024 // 1024 bytes
  const exact = join(dir, 'exact.bin')
  writeFileSync(exact, Buffer.alloc(1024, 0))
  await outbound.sendMediaFile({ baseUrl: BASE, cdnBaseUrl: CDN, token: 'T', peer: 'u', filePath: exact, maxFileMB: limitMB })
  const over = join(dir, 'over.bin')
  writeFileSync(over, Buffer.alloc(1025, 0))
  await assert.rejects(
    () => outbound.sendMediaFile({ baseUrl: BASE, cdnBaseUrl: CDN, token: 'T', peer: 'u', filePath: over, maxFileMB: limitMB }),
    (e) => e.code === 'E_MEDIA_TOO_LARGE',
  )
})

// ── 6. getUpdates client timeout resolves an empty batch ──

await check('getUpdates client timeout resolves empty batch', async () => {
  setTransportForTest(async () => {
    const e = new Error('aborted')
    e.name = 'AbortError'
    throw e
  })
  const r = await getUpdates({ baseUrl: BASE, token: 'T', syncBuf: 'CURSOR', timeoutMs: 1000 })
  assert.deepEqual(r, { ret: 0, msgs: [], get_updates_buf: 'CURSOR' })
})

await check('getUpdates caller abort propagates (not treated as timeout)', async () => {
  const ctrl = new AbortController()
  ctrl.abort()
  setTransportForTest(async () => {
    const e = new Error('aborted')
    e.name = 'AbortError'
    throw e
  })
  await assert.rejects(
    () => getUpdates({ baseUrl: BASE, token: 'T', syncBuf: 'CURSOR', timeoutMs: 1000, signal: ctrl.signal }),
    (e) => e.name === 'AbortError',
  )
})

await check('downloadAndDecryptMedia handles media.aes_key (base64 of hex) and item aeskey (hex)', async () => {
  const payload = Buffer.from('hello media bytes')
  const keyHex = '69'.repeat(16)
  const cipher = aesEcbEncrypt(payload, Buffer.from(keyHex, 'hex'))
  setTransportForTest(async (req) => {
    if (!req.url.includes('/download')) throw new Error(`unexpected ${req.method} ${req.url}`)
    return bytesRes(cipher)
  })
  const viaMedia = await downloadAndDecryptMedia({
    cdnBaseUrl: CDN,
    media: { media: { encrypt_query_param: 'Q1', aes_key: aesKeyToApi(keyHex) } },
  })
  assert.deepEqual(viaMedia, payload)
  const viaItem = await downloadAndDecryptMedia({
    cdnBaseUrl: CDN,
    media: { aeskey: keyHex, encrypt_query_param: 'Q2' },
  })
  assert.deepEqual(viaItem, payload)
})

// ── 7. session map round-trip ──

await check('session map round-trip, merge, atomic overwrite, list, clear', async () => {
  const dir = mkTmp('ft-wx-map-')
  const sid = sessionmap.sessionIdForPeer('abc@im.wechat')
  assert.match(sid, /^plugin_sess_wx_[0-9a-f]{16}$/)
  assert.equal(sessionmap.sessionFile(dir, sid), join(dir, 'sessions', `${sid}.json`))
  assert.equal(sessionmap.readSession(dir, sid), null)

  sessionmap.writeSession(dir, sid, {
    peerId: 'abc@im.wechat',
    accountId: 'bot@im.bot',
    lastContextToken: 'c1',
    lastInboundAt: 1,
  })
  const s1 = sessionmap.readSession(dir, sid)
  assert.equal(s1.peerId, 'abc@im.wechat')
  assert.equal(s1.lastContextToken, 'c1')

  sessionmap.writeSession(dir, sid, { lastContextToken: 'c2' })
  const s2 = sessionmap.readSession(dir, sid)
  assert.equal(s2.lastContextToken, 'c2', 'patch overwrites field')
  assert.equal(s2.peerId, 'abc@im.wechat', 'merge keeps prior fields')
  assert.equal(s2.accountId, 'bot@im.bot')

  const files = readdirSync(join(dir, 'sessions'))
  assert.deepEqual(files, [`${sid}.json`], 'no tmp leftover (atomic rename)')

  assert.equal(sessionmap.peerForSession(dir, sid), 'abc@im.wechat')
  const all = sessionmap.listSessions(dir)
  assert.equal(all.length, 1)
  assert.equal(all[0].sessionId, sid)

  sessionmap.clearSession(dir, sid)
  assert.equal(sessionmap.readSession(dir, sid), null)
  assert.equal(sessionmap.listSessions(dir).length, 0)

  assert.throws(() => sessionmap.readSession(dir, '../escape'), (e) => e.code === 'E_INVALID_SESSION_ID')
})

setTransportForTest(null)
for (const d of tmpDirs) rmSync(d, { recursive: true, force: true })

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'} - outbound.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
