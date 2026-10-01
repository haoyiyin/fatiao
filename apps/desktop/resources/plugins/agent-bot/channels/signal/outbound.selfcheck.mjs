// outbound.selfcheck.mjs — senders, chunking, retry classification and the
// dataRoot/agent send jail. Fully offline: the RPC session is a fake object.
//   node apps/desktop/resources/plugins/agent-bot/channels/signal/outbound.selfcheck.mjs

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ERR_MEDIA_TOO_LARGE, ERR_NO_ACCOUNT, ERR_RATE_LIMIT, ERR_SIGNAL_DOWN, ERR_UNTRUSTED } from './protocol.js'
import { OUTBOUND_LIMITS, classifySendError, isDeniedSendPath, sendMediaFile, sendText, sendTyping } from './outbound.js'

/** The sender account every multi-account send must name. */
const ACC = '+491700000000'

let passed = 0
let fails = 0

function eq(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}
function assert(name, got, want) {
  const ok = eq(got, want)
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` got=${JSON.stringify(got)} want=${JSON.stringify(want)}`}`)
  if (ok) passed++
  else fails++
}
function assertTrue(name, cond) {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}`)
  if (cond) passed++
  else fails++
}

const tmpRoots = []
function tmp(prefix) {
  const dir = mkdtempSync(join(tmpdir(), `fatiao-${prefix}-`))
  tmpRoots.push(dir)
  return dir
}

/** Fake session: scripted per-call outcomes, records every request. */
function fakeRpc(script = []) {
  const calls = []
  let i = 0
  return {
    calls,
    request(method, params, opts) {
      calls.push({ method, params, timeoutMs: opts?.timeoutMs })
      const step = script[i++]
      if (step === undefined) return Promise.resolve({})
      if (typeof step === 'function') return step(method, params)
      if (step instanceof Error) return Promise.reject(step)
      return Promise.resolve(step)
    },
  }
}

function rpcError(code, message, data) {
  const err = new Error(`${message}`)
  err.rpcCode = code
  err.rpcData = data
  return err
}

function downError() {
  const err = new Error('signal-cli 未在运行')
  err.code = ERR_SIGNAL_DOWN
  return err
}

/** Records the sleep durations so timing can be asserted without waiting. */
function fakeSleep(sink) {
  return (ms) => {
    sink.push(ms)
    return Promise.resolve()
  }
}

async function main() {
  // ── sendText ──
  {
    const rpc = fakeRpc()
    const sleeps = []
    const res = await sendText({ rpc, peer: '+491711111111', account: ACC, text: 'hello', sleep: fakeSleep(sleeps) })
    assert('single chunk result', res.chunks, ['hello'])
    assert('one request', rpc.calls.length, 1)
    assert('send method + params', { m: rpc.calls[0].method, p: rpc.calls[0].params }, { m: 'send', p: { recipient: ['+491711111111'], message: 'hello', account: ACC } })
    assert('no sleep for one chunk', sleeps, [])
  }

  {
    const rpc = fakeRpc()
    const sleeps = []
    const text = 'x'.repeat(300)
    await sendText({ rpc, peer: '+49', account: ACC, text, chunkChars: 100, chunkDelayMs: 1200, sleep: fakeSleep(sleeps), timeoutMs: 60000 })
    assert('chunk count', rpc.calls.length, 3)
    assert('chunks are in order', rpc.calls.map((c) => c.params.message).join(''), text)
    assert('chunk size respected', rpc.calls.map((c) => c.params.message.length), [100, 100, 100])
    assert('gap between chunks only', sleeps.length, 2)
    assert('gap is chunkDelayMs', sleeps, [1200, 1200])
    assertTrue('the caller timeout is forwarded', rpc.calls.every((c) => c.timeoutMs === 60000))
  }

  {
    // Default delay when the caller does not pass one.
    const rpc = fakeRpc()
    const sleeps = []
    await sendText({ rpc, peer: '+49', account: ACC, text: 'y'.repeat(20000), sleep: fakeSleep(sleeps) })
    assertTrue('default chunk chars is 1800', rpc.calls.every((c) => c.params.message.length <= 1800))
    assertTrue('default gap is 1200ms', sleeps.every((ms) => ms === 1200))
  }

  {
    // Failure on the 3rd chunk must report ONLY the unsent tail.
    const rpc = fakeRpc([{}, {}, new Error('unknown recipient')])
    let caught = null
    try {
      await sendText({ rpc, peer: '+49', account: ACC, text: 'z'.repeat(250), chunkChars: 100, chunkDelayMs: 0, sleep: fakeSleep([]) })
    } catch (e) {
      caught = e
    }
    assert('partial failure surfaces', caught?.message, 'unknown recipient')
    assert('remaining holds only the undelivered chunks', caught?.remaining, ['z'.repeat(50)])
    assert('delivered chunks are not retried', rpc.calls.length, 3)
  }

  {
    // A first-chunk failure reports the whole text (nothing was delivered).
    const rpc = fakeRpc([new Error('boom')])
    let caught = null
    try {
      await sendText({ rpc, peer: '+49', account: ACC, text: 'q'.repeat(250), chunkChars: 100, sleep: fakeSleep([]) })
    } catch (e) {
      caught = e
    }
    assert('first-chunk failure keeps every chunk', caught?.remaining, ['q'.repeat(100), 'q'.repeat(100), 'q'.repeat(50)])
  }

  assert('empty text sends nothing', (await sendText({ rpc: fakeRpc(), peer: '+49', account: ACC, text: '' })).chunks, [])

  // ── rate limit handling ──
  {
    // Wire shape of a `-5`: the error `data` wraps the send result, so the
    // retry hint lives at `data.response.results[].retryAfterSeconds`.
    const rpc = fakeRpc([
      rpcError(-5, 'rate limited', { response: { timestamp: 0, results: [{ type: 'RATE_LIMIT_FAILURE', retryAfterSeconds: 1 }] } }),
      {},
    ])
    const sleeps = []
    const res = await sendText({ rpc, peer: '+49', account: ACC, text: 'hi', sleep: fakeSleep(sleeps) })
    assert('rate limit then success', res.chunks, ['hi'])
    assert('rate limit retried exactly once', rpc.calls.length, 2)
    assertTrue('in-band backoff is bounded', sleeps.length === 1 && sleeps[0] <= OUTBOUND_LIMITS.RATE_LIMIT_MAX_MS)
    assert('the server hint sets the in-band backoff', sleeps[0], 1000)
  }

  {
    const rpc = fakeRpc([rpcError(-5, 'rate limited'), rpcError(-5, 'rate limited'), rpcError(-5, 'rate limited'), rpcError(-5, 'rate limited')])
    let caught = null
    try {
      await sendText({ rpc, peer: '+49', account: ACC, text: 'hi', sleep: fakeSleep([]) })
    } catch (e) {
      caught = e
    }
    assert('persistent rate limit becomes E_RATE_LIMIT', caught?.code, ERR_RATE_LIMIT)
    assert('retries are bounded', rpc.calls.length, 1 + OUTBOUND_LIMITS.RATE_LIMIT_RETRIES)
    assertTrue('rate limit error keeps its remaining text', eq(caught?.remaining, ['hi']))
  }

  {
    const rpc = fakeRpc([rpcError(-4, 'untrusted identity')])
    let caught = null
    try {
      await sendText({ rpc, peer: '+49', account: ACC, text: 'hi', sleep: fakeSleep([]) })
    } catch (e) {
      caught = e
    }
    assert('untrusted identity is E_UNTRUSTED', caught?.code, ERR_UNTRUSTED)
    assert('untrusted identity is not retried', rpc.calls.length, 1)
    assertTrue('untrusted message tells the user what happened', String(caught?.message).includes('安全号码'))
  }

  {
    const rpc = fakeRpc([downError()])
    let caught = null
    try {
      await sendText({ rpc, peer: '+49', account: ACC, text: 'hi', sleep: fakeSleep([]) })
    } catch (e) {
      caught = e
    }
    assert('a dead daemon surfaces E_SIGNAL_DOWN', caught?.code, ERR_SIGNAL_DOWN)
    assert('a dead daemon is never retried in-band', rpc.calls.length, 1)
  }

  // ── sendMediaFile ──
  {
    const dir = tmp('sig-media')
    const file = join(dir, 'report.pdf')
    writeFileSync(file, 'PDF')
    const rpc = fakeRpc()
    const res = await sendMediaFile({ rpc, peer: '+49', account: ACC, filePath: file, caption: '这是报告' })
    assert('file result name', res.name, 'report.pdf')
    assert('file result size', res.size, 3)
    assert('file send method', rpc.calls[0].method, 'send')
    assert('file params carry the absolute path', rpc.calls[0].params, { recipient: ['+49'], message: '这是报告', attachments: [file], account: ACC })
  }

  {
    const dir = tmp('sig-media2')
    const file = join(dir, 'big.bin')
    writeFileSync(file, Buffer.alloc(2048))
    const rpc = fakeRpc()
    let caught = null
    try {
      await sendMediaFile({ rpc, peer: '+49', account: ACC, filePath: file, maxFileMB: 0.001 })
    } catch (e) {
      caught = e
    }
    assert('oversized file is rejected locally', caught?.code, ERR_MEDIA_TOO_LARGE)
    assert('oversized file never hits the wire', rpc.calls.length, 0)
    assertTrue('oversized error names the limit', String(caught?.message).includes('maxFileMB'))
  }

  {
    const dir = tmp('sig-media3')
    const rpc = fakeRpc()
    let caught = null
    try {
      await sendMediaFile({ rpc, peer: '+49', account: ACC, filePath: dir })
    } catch (e) {
      caught = e
    }
    assert('a directory is not sendable', caught?.code, 'E_MEDIA_NOT_FILE')
  }

  {
    // Caption stays in the same message; an empty caption is simply omitted.
    const dir = tmp('sig-media4')
    const file = join(dir, 'a.txt')
    writeFileSync(file, 'x')
    const rpc = fakeRpc()
    await sendMediaFile({ rpc, peer: '+49', account: ACC, filePath: file, caption: '' })
    assertTrue('empty caption is not sent as a second message', rpc.calls[0].params.message === undefined)
    assert('one message only', rpc.calls.length, 1)
  }

  // ── sendTyping ──
  {
    const rpc = fakeRpc()
    await sendTyping({ rpc, peer: '+49', account: ACC, stop: false })
    await sendTyping({ rpc, peer: '+49', account: ACC, stop: true })
    assert('typing start params', rpc.calls[0], { method: 'sendTyping', params: { recipient: ['+49'], stop: false, account: ACC }, timeoutMs: 10000 })
    assert('typing stop params', rpc.calls[1].params, { recipient: ['+49'], stop: true, account: ACC })
  }

  // ── NEGATIVE CONTROL (mutant guard): "send without account" must FAIL ──
  // The shared daemon serves every account; a send that omits `account` would
  // let signal-cli pick an arbitrary sender. If a future change drops the guard
  // and sends anyway, these assertions fail.
  {
    const rpc = fakeRpc()
    let caught = null
    try {
      await sendText({ rpc, peer: '+49', text: 'hi' })
    } catch (e) {
      caught = e
    }
    assert('sendText without an account fails closed', caught?.code, ERR_NO_ACCOUNT)
    assert('sendText without an account never hits the wire', rpc.calls.length, 0)

    let mediaErr = null
    try {
      await sendMediaFile({ rpc, peer: '+49', filePath: '/definitely/missing.bin' })
    } catch (e) {
      mediaErr = e
    }
    assert('sendMediaFile without an account fails closed (before stat)', mediaErr?.code, ERR_NO_ACCOUNT)

    let typingErr = null
    try {
      await sendTyping({ rpc, peer: '+49', stop: false })
    } catch (e) {
      typingErr = e
    }
    assert('sendTyping without an account fails closed', typingErr?.code, ERR_NO_ACCOUNT)
    assert('no account-less request reached the wire', rpc.calls.length, 0)
  }

  // ── classifySendError ──
  {
    assert('classify down', classifySendError(downError()), { code: ERR_SIGNAL_DOWN, retryable: true, agesEntry: false })
    assert('classify rate limit', classifySendError(rpcError(-5, 'x')), { code: ERR_RATE_LIMIT, retryable: true, agesEntry: false, retryAfterMs: 0 })
    assert('classify untrusted', classifySendError(rpcError(-4, 'x')), { code: ERR_UNTRUSTED, retryable: false, agesEntry: true })
    assert('classify user error', classifySendError(rpcError(-1, 'no such user')), { code: 'E_RPC', retryable: false, agesEntry: true })
    const rt = classifySendError(
      rpcError(-5, 'x', { response: { timestamp: 0, results: [{ retryAfterSeconds: 30 }] } }),
    )
    assert('classify rate limit keeps retryAfter', rt.retryAfterMs, 30000)
    // By the time the outbox drain classifies it, the error came from `sendOnce`
    // and carries the hint directly (the raw `rpcData` is already gone).
    const carried = new Error('signal rate limited: x')
    carried.code = ERR_RATE_LIMIT
    carried.rpcCode = -5
    carried.retryAfterMs = 42000
    assert('classify keeps the hint carried by the send error', classifySendError(carried).retryAfterMs, 42000)
    assertTrue('classify tolerates a null error', classifySendError(null).retryable === true)
  }

  // ── the dataRoot/agent send jail ──
  {
    const dataRoot = tmp('sig-jail')
    mkdirSync(join(dataRoot, 'agent', 'plugins', 'signal-channel'), { recursive: true })
    mkdirSync(join(dataRoot, 'sessions', 'x', 'uploads'), { recursive: true })
    mkdirSync(join(dataRoot, 'project'), { recursive: true })
    const secret = join(dataRoot, 'agent', 'plugins', 'signal-channel', 'config.json')
    writeFileSync(secret, '{"account":"+49"}')
    writeFileSync(join(dataRoot, 'agent', 'auth.json'), '{}')
    const upload = join(dataRoot, 'sessions', 'x', 'uploads', 'photo.jpg')
    writeFileSync(upload, 'jpeg')
    const deliverable = join(dataRoot, 'project', 'out.md')
    writeFileSync(deliverable, '# hi')

    assertTrue('config.json is denied', isDeniedSendPath(secret, dataRoot) === true)
    assertTrue('the agent dir itself is denied', isDeniedSendPath(join(dataRoot, 'agent'), dataRoot) === true)
    assertTrue('auth.json is denied', isDeniedSendPath(join(dataRoot, 'agent', 'auth.json'), dataRoot) === true)
    assertTrue('an upload is allowed', isDeniedSendPath(upload, dataRoot) === false)
    assertTrue('a project deliverable is allowed', isDeniedSendPath(deliverable, dataRoot) === false)
    assertTrue('without a dataRoot nothing is denied', isDeniedSendPath(secret, '') === false)
    assertTrue('a missing file is not denied (stat happens elsewhere)', isDeniedSendPath(join(dataRoot, 'nope'), dataRoot) === false)

    // A symlink out of the jail resolves to its target: the check follows it.
    const link = join(dataRoot, 'project', 'link-out')
    try {
      symlinkSync(deliverable, link)
      assertTrue('symlink to a deliverable is allowed', isDeniedSendPath(link, dataRoot) === false)
    } catch {
      console.log('SKIP symlink case (not permitted on this filesystem)')
    }
    const linkIn = join(dataRoot, 'project', 'link-in')
    try {
      symlinkSync(secret, linkIn)
      assertTrue('symlink into the jail is denied', isDeniedSendPath(linkIn, dataRoot) === true)
    } catch {
      console.log('SKIP symlink case (not permitted on this filesystem)')
    }
  }

  for (const dir of tmpRoots) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* best-effort */
    }
  }
  console.log(`\nsignal/outbound.selfcheck: ${passed} passed, ${fails} failed`)
  process.exit(fails === 0 ? 0 : 1)
}

main()
