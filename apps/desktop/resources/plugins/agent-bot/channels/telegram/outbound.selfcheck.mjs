// telegram/outbound.selfcheck.mjs — sender contract for outbound.js.
//
// Pure node: no network. The shared http.js transport is replaced by a scripted
// fake (setTransportForTest), so every assertion is about the WIRE SHAPE the pack
// produces and the retry policy it applies — never about a live Bot API.
//
// Covered (plan §7.2):
//   - text chunk order + the delay between chunks
//   - sendChatAction shape (action 'typing', message_thread_id passthrough)
//   - 429 + parameters.retry_after is honoured and retried ONCE
//   - 403 / 400 (bot kicked, chat not found) is NEVER retried
//   - 5xx is retried with backoff, then surfaces
//   - multipart field names: photo / document / caption / chat_id
//   - a failed chunk reports `remaining` and never re-sends the delivered ones

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setTransportForTest } from './http.js'
import {
  callApi,
  downloadFile,
  getFile,
  getMe,
  getUpdates,
  isDeniedSendPath,
  sendChatAction,
  sendMediaFile,
  sendText,
  withRetry,
} from './outbound.js'
import { E_MEDIA_TOO_LARGE, E_PERMANENT, E_RATE_LIMITED } from './protocol.js'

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

const json = (value, status = 200) => ({ status, headers: {}, ok: status < 400, body: Buffer.from(JSON.stringify(value)) })
const tmp = mkdtempSync(join(tmpdir(), 'fatiao-tg-outbound-'))
const noSleep = async () => {}

/** Records every request and answers from a queue of scripted responses. */
function scripted(responses) {
  const calls = []
  let i = 0
  setTransportForTest(async (req) => {
    calls.push(req)
    const next = responses[Math.min(i, responses.length - 1)]
    i++
    if (typeof next === 'function') return next(req)
    if (next instanceof Error) throw next
    return next
  })
  return calls
}

// ── text ──

await check('sendText splits in order with the configured gap', async () => {
  const calls = scripted([json({ ok: true, result: { message_id: 1 } })])
  const waits = []
  const text = 'a'.repeat(10) + '\n' + 'b'.repeat(10)
  await sendText({
    baseUrl: 'https://api.telegram.org',
    token: '1:tok',
    chatId: 777,
    text,
    chunkChars: 11,
    chunkDelayMs: 1200,
    sleep: async (ms) => waits.push(ms),
  })
  assert.equal(calls.length, 2)
  const bodies = calls.map((c) => JSON.parse(String(c.body)))
  assert.equal(bodies[0].text, 'a'.repeat(10) + '\n')
  assert.equal(bodies[1].text, 'b'.repeat(10))
  assert.deepEqual(waits, [1200])
  for (const b of bodies) {
    assert.equal(b.chat_id, '777')
    // Verified against https://core.telegram.org/bots/api#linkpreviewoptions
    assert.deepEqual(b.link_preview_options, { is_disabled: true })
  }
  assert.equal(calls[0].url, 'https://api.telegram.org/bot1:tok/sendMessage')
})

await check('sendText passes message_thread_id only when present', async () => {
  const calls = scripted([json({ ok: true, result: true })])
  await sendText({ baseUrl: 'https://api.telegram.org', token: '1:tok', chatId: -100, messageThreadId: 42, text: 'hi', sleep: noSleep })
  assert.equal(JSON.parse(String(calls[0].body)).message_thread_id, 42)
  const calls2 = scripted([json({ ok: true, result: true })])
  await sendText({ baseUrl: 'https://api.telegram.org', token: '1:tok', chatId: 7, text: 'hi', sleep: noSleep })
  assert.equal('message_thread_id' in JSON.parse(String(calls2[0].body)), false)
})

await check('sendText reports `remaining` and never re-sends delivered chunks', async () => {
  let n = 0
  const calls = scripted([
    () => {
      n++
      if (n <= 2) return json({ ok: true, result: true })
      return json({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }, 403)
    },
  ])
  const text = 'chunk-one\nchunk-two\nchunk-three'
  await assert.rejects(
    () =>
      sendText({
        baseUrl: 'https://api.telegram.org',
        token: '1:tok',
        chatId: 1,
        text,
        chunkChars: 10,
        chunkDelayMs: 0,
        sleep: noSleep,
      }),
    (e) => e.code === E_PERMANENT && Array.isArray(e.remaining) && e.remaining.join('') === 'chunk-three',
  )
  // 2 delivered + 1 failed; the 403 is not retried.
  assert.equal(calls.length, 3)
})

// ── typing ──

await check('sendChatAction sends action=typing with the thread', async () => {
  const calls = scripted([json({ ok: true, result: true })])
  await sendChatAction({ baseUrl: 'https://api.telegram.org', token: '1:tok', chatId: 5, messageThreadId: 9, sleep: noSleep })
  const body = JSON.parse(String(calls[0].body))
  assert.deepEqual(body, { chat_id: '5', action: 'typing', message_thread_id: 9 })
  assert.equal(calls[0].url.endsWith('/sendChatAction'), true)
})

// ── retry policy ──

await check('429 honours parameters.retry_after and retries exactly once', async () => {
  let n = 0
  const calls = scripted([
    () => {
      n++
      return json({ ok: false, error_code: 429, description: 'Too Many Requests: retry after 3', parameters: { retry_after: 3 } }, 429)
    },
  ])
  await assert.rejects(
    () => sendText({ baseUrl: 'https://api.telegram.org', token: '1:tok', chatId: 1, text: 'hi', sleep: noSleep }),
    (e) => e.code === E_RATE_LIMITED && e.retryAfter === 3,
  )
  assert.equal(n, 2, 'one original + one retry')
  assert.equal(calls.length, 2)
})

await check('429 that recovers within the retry sends once', async () => {
  let n = 0
  const calls = scripted([
    () => {
      n++
      return n === 1
        ? json({ ok: false, error_code: 429, description: 'slow down', parameters: { retry_after: 1 } }, 429)
        : json({ ok: true, result: { message_id: 5 } })
    },
  ])
  const waits = []
  await sendText({
    baseUrl: 'https://api.telegram.org',
    token: '1:tok',
    chatId: 1,
    text: 'hi',
    sleep: async (ms) => waits.push(ms),
  })
  assert.equal(calls.length, 2)
  assert.deepEqual(waits, [1000], 'retry_after seconds → ms')
})

await check('5xx is retried with backoff and then surfaces as transient', async () => {
  let n = 0
  const calls = scripted([
    () => {
      n++
      return json({ ok: false, error_code: 502, description: 'Bad Gateway' }, 502)
    },
  ])
  const waits = []
  await assert.rejects(
    () =>
      callApi({
        baseUrl: 'https://api.telegram.org',
        token: '1:tok',
        method: 'sendMessage',
        payload: { chat_id: '1', text: 'hi' },
        sleep: async (ms) => waits.push(ms),
      }),
    (e) => e.op === 'sendMessage',
  )
  assert.equal(calls.length, 4, 'one attempt + three retries')
  assert.deepEqual(waits, [1000, 2000, 4000])
  assert.equal(n, 4)
})

await check('4xx is never retried', async () => {
  const calls = scripted([json({ ok: false, error_code: 400, description: 'chat not found' }, 400)])
  await assert.rejects(
    () => sendChatAction({ baseUrl: 'https://api.telegram.org', token: '1:tok', chatId: 1, sleep: noSleep }),
    (e) => e.tgCode === 400 && e.code === E_PERMANENT,
  )
  assert.equal(calls.length, 1)
})

await check('a bad token (401) is permanent and reported once', async () => {
  const calls = scripted([json({ ok: false, error_code: 401, description: 'Unauthorized' }, 401)])
  await assert.rejects(() => getMe({ baseUrl: 'https://api.telegram.org', token: 'bad', sleep: noSleep }), (e) => e.tgCode === 401)
  assert.equal(calls.length, 1)
})

await check('withRetry never retries an aborted call', async () => {
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(
    () => withRetry(async () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }) }, { op: 'x', signal: ac.signal, sleep: noSleep }),
    (e) => e.name === 'AbortError',
  )
})

// ── getUpdates shape ──

await check('getUpdates sends timeout + allowed_updates and only offsets >= 1', async () => {
  const calls = scripted([json({ ok: true, result: [] })])
  await getUpdates({ baseUrl: 'https://api.telegram.org', token: '1:tok', offset: 10, sleep: noSleep })
  const body = JSON.parse(String(calls[0].body))
  assert.equal(body.timeout, 30)
  assert.equal(body.offset, 10)
  assert.deepEqual(body.allowed_updates, ['message', 'edited_message'])
  const calls2 = scripted([json({ ok: true, result: [] })])
  await getUpdates({ baseUrl: 'https://api.telegram.org', token: '1:tok', offset: 0, sleep: noSleep })
  assert.equal('offset' in JSON.parse(String(calls2[0].body)), false)
})

await check('getFile + downloadFile use the documented path', async () => {
  const calls = scripted([
    json({ ok: true, result: { file_id: 'f', file_path: 'photos/file_9.jpg' } }),
    { status: 200, headers: {}, ok: true, body: Buffer.from('BYTES') },
  ])
  const info = await getFile({ baseUrl: 'https://api.telegram.org', token: '1:tok', fileId: 'f', sleep: noSleep })
  const buf = await downloadFile({ baseUrl: 'https://api.telegram.org', token: '1:tok', filePath: info.file_path, maxBytes: 1024 })
  assert.equal(buf.toString(), 'BYTES')
  assert.equal(calls[1].url, 'https://api.telegram.org/file/bot1:tok/photos/file_9.jpg')
  assert.equal(calls[1].method, 'GET')
  assert.equal(calls[1].maxBytes, 1024, 'the size cap reaches the transport, not just a post-hoc check')
})

// ── multipart upload ──

await check('sendMediaFile: small image → sendPhoto multipart with caption', async () => {
  const file = join(tmp, '照片 one.png')
  writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  const calls = scripted([json({ ok: true, result: { message_id: 3 } })])
  const out = await sendMediaFile({
    baseUrl: 'https://api.telegram.org',
    token: '1:tok',
    chatId: 777,
    messageThreadId: 42,
    filePath: file,
    caption: '这是图',
    sleep: noSleep,
  })
  assert.equal(out.kind, 'photo')
  assert.equal(calls[0].url.endsWith('/sendPhoto'), true)
  const body = calls[0].body.toString('utf8')
  assert.ok(body.includes('name="photo"; filename="照片 one.png"'))
  assert.ok(body.includes('Content-Type: image/png'))
  assert.ok(body.includes('name="caption"'))
  assert.ok(body.includes('这是图'))
  assert.ok(body.includes('name="message_thread_id"'))
  assert.match(String(calls[0].headers['content-type']), /^multipart\/form-data; boundary=/)
})

await check('sendMediaFile: animated / unknown image formats go out as documents', async () => {
  for (const [name, bytes] of [
    ['anim.gif', Buffer.from('GIF89a')],
    ['pic.bmp', Buffer.from('BM')],
  ]) {
    const file = join(tmp, name)
    writeFileSync(file, bytes)
    const calls = scripted([json({ ok: true, result: { message_id: 5 } })])
    const out = await sendMediaFile({ baseUrl: 'https://api.telegram.org', token: '1:tok', chatId: 1, filePath: file, sleep: noSleep })
    assert.equal(out.kind, 'document', `${name} must not be uploaded as a photo`)
    assert.equal(calls[0].url.endsWith('/sendDocument'), true)
  }
})

await check('sendMediaFile: non-image → sendDocument with the `document` field', async () => {
  const file = join(tmp, 'report.txt')
  writeFileSync(file, 'hello')
  const calls = scripted([json({ ok: true, result: { message_id: 4 } })])
  const out = await sendMediaFile({ baseUrl: 'https://api.telegram.org', token: '1:tok', chatId: 1, filePath: file, sleep: noSleep })
  assert.equal(out.kind, 'document')
  assert.equal(calls[0].url.endsWith('/sendDocument'), true)
  const body = calls[0].body.toString('utf8')
  assert.ok(body.includes('name="document"; filename="report.txt"'))
  assert.ok(!body.includes('name="photo"'))
  assert.ok(!body.includes('name="caption"'), 'no empty caption part')
})

await check('sendMediaFile enforces maxFileMB before uploading', async () => {
  const file = join(tmp, 'big.bin')
  writeFileSync(file, Buffer.alloc(2 * 1024 * 1024))
  const calls = scripted([json({ ok: true, result: true })])
  await assert.rejects(
    () => sendMediaFile({ baseUrl: 'https://api.telegram.org', token: '1:tok', chatId: 1, filePath: file, maxFileMB: 1, sleep: noSleep }),
    (e) => e.code === E_MEDIA_TOO_LARGE,
  )
  assert.equal(calls.length, 0, 'refused before any request')
})

await check('sendMediaFile rejects a directory and a missing file', async () => {
  await assert.rejects(
    () => sendMediaFile({ baseUrl: 'https://api.telegram.org', token: '1:tok', chatId: 1, filePath: tmp, sleep: noSleep }),
    (e) => e.code === 'E_MEDIA_NOT_FILE',
  )
  await assert.rejects(() => sendMediaFile({ baseUrl: 'https://api.telegram.org', token: '1:tok', chatId: 1, filePath: join(tmp, 'nope'), sleep: noSleep }))
})

// ── the dataRoot/agent jail ──

await check('isDeniedSendPath blocks dataRoot/agent but allows the session cwd', () => {
  const root = mkdtempSync(join(tmpdir(), 'fatiao-tg-jail-'))
  writeFileSync(join(root, 'auth.json'), '{}')
  assert.equal(isDeniedSendPath(join(root, ''), root), false)
  assert.equal(isDeniedSendPath(join(root, 'auth.json'), root), false, 'a file directly under dataRoot is not under agent/')
  const agentDir = join(root, 'agent')
  writeFileSync(join(root, 'note.txt'), 'x')
  mkdirSync(agentDir, { recursive: true })
  writeFileSync(join(agentDir, 'auth.json'), '{}')
  assert.equal(isDeniedSendPath(join(agentDir, 'auth.json'), root), true)
  assert.equal(isDeniedSendPath(join(root, 'note.txt'), root), false)
  assert.equal(isDeniedSendPath('', root), false)
  assert.equal(isDeniedSendPath('/whatever', ''), false)
  rmSync(root, { recursive: true, force: true })
})

setTransportForTest(null)
rmSync(tmp, { recursive: true, force: true })

console.log(`\noutbound.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
