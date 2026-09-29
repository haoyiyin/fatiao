// qq/outbound.selfcheck.mjs — send-path contract for outbound.js.
//
// Pure node, no network: http.js gets an in-memory transport that plays the QQ
// OpenAPI (token / messages / upload_prepare / PUT / upload_part_finish / files)
// and records every request, so the exact wire bodies ARE the assertions.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setTransportForTest } from './http.js'
import { clearTokenCache } from './openapi.js'
import { resetMsgSeqForTest, passiveUsable, sendMediaFile, sendText, sendTyping } from './outbound.js'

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

// ── fake OpenAPI ──

const calls = []
let script = () => ({ status: 200, body: {} })
let tokenSeq = 0

function jsonBody(req) {
  try {
    return JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body ?? '{}'))
  } catch {
    return null
  }
}

function install() {
  calls.length = 0
  tokenSeq = 0
  // Default script: a benign OpenAPI that uploads and sends successfully.
  script = (req) => {
    if (req.url.endsWith('/files')) return { status: 200, body: { file_info: 'FINFO-1', ttl: 300 } }
    return { status: 200, body: { id: 'MSG-OK' } }
  }
  clearTokenCache()
  resetMsgSeqForTest(0)
  setTransportForTest(async (req) => {
    calls.push(req)
    if (req.url.endsWith('/app/getAppAccessToken')) {
      tokenSeq++
      return { status: 200, headers: {}, ok: true, body: Buffer.from(JSON.stringify({ access_token: `TOK${tokenSeq}`, expires_in: '7200' })) }
    }
    const r = script(req)
    const text = typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? {})
    return { status: r.status, headers: {}, ok: r.status < 400, body: Buffer.from(text) }
  })
}

const sleep = () => Promise.resolve()

const CREDS = { baseUrl: 'https://api.bot.qq.com', appId: 'APP1', appSecret: 'SEC1' }

function messageCalls() {
  return calls.filter((c) => /\/messages$/.test(c.url))
}
function apiCalls() {
  return calls.filter((c) => c.url.startsWith('https://api.bot.qq.com/'))
}
function count(suffix) {
  return calls.filter((c) => c.url.endsWith(suffix)).length
}

// ── text ──

await check('one short reply rides the passive window (msg_id + msg_seq)', async () => {
  install()
  const res = await sendText({ creds: CREDS, scope: 'c2c', peer: 'U1', text: '你好', msgId: 'MSG-1', sleep })
  assert.equal(res.sent, 1)
  assert.equal(res.passiveSent, 1)
  const body = jsonBody(messageCalls()[0])
  assert.equal(body.content, '你好')
  assert.equal(body.msg_type, 0)
  assert.equal(body.msg_id, 'MSG-1')
  assert.equal(typeof body.msg_seq, 'number')
  assert.ok(body.msg_seq >= 1)
  assert.ok(!('markdown' in body), 'content and markdown are mutually exclusive')
})

await check('long replies are chunked, msg_seq increases and chunks are paced', async () => {
  install()
  const gaps = []
  await sendText({
    creds: CREDS,
    scope: 'c2c',
    peer: 'U1',
    text: 'abcdefghij',
    msgId: 'MSG-2',
    chunkChars: 5,
    chunkDelayMs: 1200,
    sleep: (ms) => {
      gaps.push(ms)
      return Promise.resolve()
    },
  })
  const bodies = messageCalls().map(jsonBody)
  assert.equal(bodies.length, 2)
  assert.deepEqual(bodies.map((b) => b.content), ['abcde', 'fghij'])
  assert.ok(bodies[1].msg_seq > bodies[0].msg_seq, 'the same msg_id needs a fresh seq per reply')
  assert.deepEqual(gaps, [1200], 'one gap between two chunks')
})

await check('chunks beyond the passive budget go out as active messages', async () => {
  install()
  const logs = []
  await sendText({
    creds: CREDS,
    scope: 'c2c',
    peer: 'U1',
    text: 'abcdefghijklmnopqrstuvwxy',
    msgId: 'MSG-3',
    chunkChars: 5,
    sleep,
    log: (m) => logs.push(m),
  })
  const bodies = messageCalls().map(jsonBody)
  assert.equal(bodies.length, 5)
  assert.deepEqual(bodies.map((b) => Boolean(b.msg_id)), [true, true, true, true, false])
  assert.ok(logs.some((l) => l.includes('被动回复额度')), 'the downgrade is logged')
})

await check('a partial failure reports the unsent tail', async () => {
  install()
  script = (req) => {
    const body = jsonBody(req)
    if (body && body.content === 'second') return { status: 200, body: { code: 40054004, message: '无好友关系' } }
    return { status: 200, body: { id: 'OK' } }
  }
  await assert.rejects(
    sendText({ creds: CREDS, scope: 'c2c', peer: 'U1', text: 'first second', msgId: 'M', chunkChars: 6, sleep }),
    (e) => {
      assert.deepEqual(e.remaining, ['second'])
      assert.equal(e.sent, 1)
      assert.equal(e.lane, 'no-friend')
      return true
    },
  )
})

await check('an expired msg_id downgrades exactly once to an active message', async () => {
  install()
  let first = true
  script = (req) => {
    const body = jsonBody(req)
    if (first && body?.msg_id) {
      first = false
      return { status: 200, body: { code: 40034005, message: '回复消息msg_id已过期' } }
    }
    return { status: 200, body: { id: 'OK' } }
  }
  const res = await sendText({ creds: CREDS, scope: 'c2c', peer: 'U1', text: 'hi', msgId: 'STALE', sleep })
  assert.equal(res.sent, 1)
  assert.equal(res.activeSent, 1)
  const bodies = messageCalls().map(jsonBody)
  assert.equal(bodies.length, 2)
  assert.ok(bodies[0].msg_id)
  assert.equal(bodies[1].msg_id, undefined, 'the retry must not reuse the dead msg_id')
})

await check('rate limits are retried with backoff and then surface as rate-limit', async () => {
  install()
  script = () => ({ status: 200, body: { code: 40034100, message: '主动消息发送超过频控限制' } })
  const waits = []
  await assert.rejects(
    sendText({ creds: CREDS, scope: 'c2c', peer: 'U1', text: 'hi', sleep: (ms) => (waits.push(ms), Promise.resolve()) }),
    (e) => {
      assert.equal(e.code, 'rate-limit')
      return true
    },
  )
  assert.equal(messageCalls().length, 4, '1 attempt + 3 retries')
  assert.deepEqual(waits, [3000, 6000, 9000])
})

await check('an auth failure refreshes the token and retries once', async () => {
  install()
  let first = true
  script = () => {
    if (first) {
      first = false
      return { status: 401, body: { code: 11244, message: 'invalid token' } }
    }
    return { status: 200, body: { id: 'OK' } }
  }
  const res = await sendText({ creds: CREDS, scope: 'c2c', peer: 'U1', text: 'hi', sleep })
  assert.equal(res.sent, 1)
  assert.equal(count('/app/getAppAccessToken'), 2, 'the cached token is dropped and re-fetched')
})

await check('the access-token request carries no Authorization header', async () => {
  install()
  await sendText({ creds: CREDS, scope: 'c2c', peer: 'U1', text: 'hi', sleep })
  const tokenCall = calls.find((c) => c.url.endsWith('/app/getAppAccessToken'))
  assert.ok(tokenCall, 'the token endpoint was called')
  assert.deepEqual(jsonBody(tokenCall), { appId: 'APP1', clientSecret: 'SEC1' })
  const headers = tokenCall.headers || {}
  assert.equal(
    Object.keys(headers).some((k) => k.toLowerCase() === 'authorization'),
    false,
    'an empty `QQBot ` bearer must not be sent to the token endpoint (docs + Tencent client send none)',
  )
  const msg = messageCalls()[0]
  assert.equal(msg.headers.Authorization, 'QQBot TOK1', 'the API calls still carry the bearer')
})

await check('a duplicate (same msg_id + msg_seq already sent) counts as delivered', async () => {
  install()
  script = () => ({ status: 200, body: { code: 40054005, message: '消息被去重' } })
  const res = await sendText({ creds: CREDS, scope: 'c2c', peer: 'U1', text: 'hi', msgId: 'M', sleep })
  assert.equal(res.sent, 1)
  assert.equal(messageCalls().length, 1, 'dedupe must not be retried')
})

await check('terminal failures are not retried', async () => {
  install()
  script = () => ({ status: 200, body: { code: 40054013, message: '用户拒收消息' } })
  await assert.rejects(
    sendText({ creds: CREDS, scope: 'c2c', peer: 'U1', text: 'hi', sleep }),
    (e) => {
      assert.equal(e.lane, 'rejected')
      return true
    },
  )
  assert.equal(messageCalls().length, 1)
})

await check('the group endpoint is used for group rooms and gets 5 passive replies', async () => {
  install()
  await sendText({
    creds: CREDS,
    scope: 'group',
    peer: 'G1',
    text: 'abcdefghijklmnopqrstuvwxy',
    msgId: 'M',
    chunkChars: 5,
    sleep,
  })
  assert.ok(messageCalls().every((c) => c.url.includes('/v2/groups/G1/messages')))
  const withId = messageCalls().map(jsonBody).filter((b) => b.msg_id)
  assert.equal(withId.length, 5, 'groups allow 5 passive replies per message')
})

// ── typing ──

await check('typing uses msg_type 6 with input_second, and is skipped for groups', async () => {
  install()
  await sendTyping({ creds: CREDS, peer: 'U1', scope: 'c2c' })
  const body = jsonBody(messageCalls()[0])
  assert.equal(body.msg_type, 6)
  assert.equal(body.input_notify.input_type, 1)
  assert.equal(body.input_notify.input_second, 60)
  const before = messageCalls().length
  const res = await sendTyping({ creds: CREDS, peer: 'G1', scope: 'group' })
  assert.deepEqual(res, { skipped: 'group' })
  assert.equal(messageCalls().length, before, 'the platform has no group typing')
})

await check('typing never throws when the API refuses it', async () => {
  install()
  script = () => ({ status: 200, body: { code: 304061, message: '消息内容无效' } })
  const res = await sendTyping({ creds: CREDS, peer: 'U1', scope: 'c2c' })
  assert.equal(res.ok, false)
})

// ── passive window ──

await check('passiveUsable honours the documented 5 minute window', () => {
  const now = Date.now()
  assert.equal(passiveUsable({ msgId: 'M', scope: 'c2c', receivedAt: now }), true)
  assert.equal(passiveUsable({ msgId: 'M', scope: 'c2c', receivedAt: now - 4 * 60 * 1000 }), true)
  assert.equal(passiveUsable({ msgId: 'M', scope: 'c2c', receivedAt: now - 6 * 60 * 1000 }), false)
  assert.equal(passiveUsable({ msgId: '', scope: 'c2c', receivedAt: now }), false)
  assert.equal(passiveUsable({ msgId: 'M', scope: 'group', receivedAt: now - 6 * 60 * 1000 }), false)
})

// ── media ──

const dir = mkdtempSync(join(tmpdir(), 'fatiao-qq-outbound-'))
const smallFile = join(dir, 'note.txt')
writeFileSync(smallFile, 'hello media', 'utf8')

await check('small files upload as base64 and send as msg_type 7 with the caption', async () => {
  install()
  const res = await sendMediaFile({ creds: CREDS, scope: 'c2c', peer: 'U1', filePath: smallFile, caption: '看这个', msgId: 'M1', sleep })
  assert.equal(res.via, 'base64')
  const uploadReq = calls.find((c) => c.url.endsWith('/v2/users/U1/files'))
  const upload = jsonBody(uploadReq)
  assert.equal(upload.file_type, 4, 'a .txt file rides as a plain file')
  assert.equal(upload.srv_send_msg, false, 'the platform must not send it before we attach it')
  assert.equal(Buffer.from(upload.file_data, 'base64').toString('utf8'), 'hello media')
  assert.equal(upload.file_name, 'note.txt')

  const send = jsonBody(messageCalls().at(-1))
  assert.equal(send.msg_type, 7)
  assert.equal(send.media.file_info, 'FINFO-1')
  assert.equal(send.content, '看这个', 'the caption rides the same message (one passive reply)')
  assert.equal(send.msg_id, 'M1')
})

await check('images keep their own file_type', async () => {
  install()
  const png = join(dir, 'shot.png')
  writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  await sendMediaFile({ creds: CREDS, scope: 'c2c', peer: 'U1', filePath: png, sleep })
  assert.equal(jsonBody(calls.find((c) => c.url.endsWith('/files'))).file_type, 1)
})

await check('large files use the chunked flow (prepare → PUT → part_finish → complete)', async () => {
  install()
  const big = join(dir, 'big.bin')
  const buf = Buffer.alloc(6 * 1024 * 1024, 7)
  writeFileSync(big, buf)
  script = (req) => {
    if (req.url.endsWith('/upload_prepare')) {
      return {
        status: 200,
        body: {
          upload_id: 'UPL-1',
          block_size: String(5 * 1024 * 1024),
          parts: [
            { index: 1, presigned_url: 'https://cos.example/p1', block_size: String(5 * 1024 * 1024) },
            { index: 2, presigned_url: 'https://cos.example/p2', block_size: String(5 * 1024 * 1024) },
          ],
          upload_config: { concurrency: 1, retry_timeout: 300 },
        },
      }
    }
    return { status: 200, body: { file_info: 'FINFO-BIG', ttl: 300 } }
  }
  const res = await sendMediaFile({ creds: CREDS, scope: 'group', peer: 'G1', filePath: big, sleep })
  assert.equal(res.via, 'chunked')
  assert.equal(res.fileInfo, 'FINFO-BIG')

  const prepare = jsonBody(calls.find((c) => c.url.endsWith('/upload_prepare')))
  assert.equal(prepare.file_type, 4)
  assert.equal(prepare.file_size, buf.length, 'file_size is the byte count, not a string')
  assert.equal(prepare.md5, createHash('md5').update(buf).digest('hex'))
  assert.equal(prepare.sha1, createHash('sha1').update(buf).digest('hex'))
  assert.equal(prepare.md5_10m, createHash('md5').update(buf.subarray(0, 10002432)).digest('hex'))

  const puts = calls.filter((c) => c.method === 'PUT')
  assert.deepEqual(puts.map((c) => c.url), ['https://cos.example/p1', 'https://cos.example/p2'])
  assert.deepEqual(puts.map((c) => c.body.length), [5 * 1024 * 1024, 1024 * 1024], 'the tail part carries the remainder')
  assert.ok(puts.every((c) => !c.headers || !c.headers.Authorization), 'pre-signed PUTs carry no bearer header')

  const finishes = calls.filter((c) => c.url.endsWith('/upload_part_finish')).map(jsonBody)
  assert.deepEqual(finishes.map((f) => f.part_index), [1, 2], 'the server index is echoed back verbatim')
  assert.deepEqual(finishes.map((f) => f.block_size), [5 * 1024 * 1024, 1024 * 1024])
  assert.equal(finishes[1].md5, createHash('md5').update(buf.subarray(5 * 1024 * 1024)).digest('hex'))

  const complete = jsonBody(calls.find((c) => c.url.endsWith('/v2/groups/G1/files')))
  assert.equal(complete.upload_id, 'UPL-1')
  assert.equal(complete.srv_send_msg, false)
  const send = jsonBody(messageCalls().at(-1))
  assert.equal(send.msg_type, 7)
  assert.equal(send.media.file_info, 'FINFO-BIG')
})

await check('the per-bot size cap is enforced before any upload', async () => {
  install()
  const big = join(dir, 'too-big.bin')
  writeFileSync(big, Buffer.alloc(2 * 1024 * 1024, 1))
  await assert.rejects(
    sendMediaFile({ creds: CREDS, scope: 'c2c', peer: 'U1', filePath: big, maxFileMB: 1, sleep }),
    (e) => {
      assert.equal(e.code, 'E_MEDIA_TOO_LARGE')
      return true
    },
  )
  assert.equal(calls.length, 0, 'no request is made for an oversized file')
  assert.ok(statSync(big).size > 0)
})

await check('a missing file fails before any request', async () => {
  install()
  await assert.rejects(
    sendMediaFile({ creds: CREDS, scope: 'c2c', peer: 'U1', filePath: join(dir, 'nope.bin'), sleep }),
    /ENOENT|no such file/i,
  )
  assert.equal(calls.length, 0)
})

await check('a media send that lost the passive window is retried as an active message', async () => {
  install()
  let first = true
  script = (req) => {
    const body = jsonBody(req)
    if (first && body && body.msg_id) {
      first = false
      return { status: 200, body: { code: 40034005, message: '回复消息msg_id已过期' } }
    }
    return { status: 200, body: { file_info: 'FINFO-1' } }
  }
  const res = await sendMediaFile({ creds: CREDS, scope: 'c2c', peer: 'U1', filePath: smallFile, msgId: 'OLD', sleep })
  assert.equal(res.passive, false)
  const sends = messageCalls().map(jsonBody)
  assert.equal(sends.length, 2)
  assert.ok(sends[0].msg_id)
  assert.equal(sends[1].msg_id, undefined)
})

await check('upload endpoints are timeout-budgeted like file transfers', async () => {
  install()
  await sendMediaFile({ creds: CREDS, scope: 'c2c', peer: 'U1', filePath: smallFile, sleep })
  const upload = calls.find((c) => c.url.endsWith('/files'))
  assert.ok(upload.timeoutMs >= 60_000, `uploads need a long timeout (got ${upload.timeoutMs})`)
})

rmSync(dir, { recursive: true, force: true })
setTransportForTest(null)

console.log(`\noutbound.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
