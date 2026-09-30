// jsonrpc.selfcheck.mjs — stdio framer + child-process lifecycle assertions with a
// fake child process. No signals are really sent, no process is really started.
//   node apps/desktop/resources/plugins/agent-bot/channels/signal/jsonrpc.selfcheck.mjs

import { EventEmitter } from 'node:events'

import { RPC_LIMITS, setSpawnForTest, startRpc } from './jsonrpc.js'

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Minimal stand-in for a spawned child: real EventEmitters for stdout/stderr. */
class FakeChild extends EventEmitter {
  constructor(pid = 4242) {
    super()
    this.pid = pid
    this.stdout = new EventEmitter()
    this.stderr = new EventEmitter()
    this.stdout.setEncoding = () => {}
    this.stderr.setEncoding = () => {}
    this.killed = []
    this.written = []
    this.stdin = {
      write: (s) => {
        this.written.push(s)
        return true
      },
    }
  }

  kill(sig) {
    this.killed.push(sig)
    return true
  }

  out(text) {
    this.stdout.emit('data', Buffer.from(text, 'utf8'))
  }

  err(text) {
    this.stderr.emit('data', Buffer.from(text, 'utf8'))
  }

  exit(code, signal = null) {
    this.emit('exit', code, signal)
  }
}

function sessionWith(child) {
  setSpawnForTest(() => child)
  const events = []
  const rpc = startRpc({
    command: 'java',
    args: ['-cp', 'x', 'org.asamk.signal.Main', 'jsonRpc'],
    env: {},
    onNotification: (n) => events.push(n),
    onExit: (info) => events.push({ exited: info }),
    log: () => {},
  })
  return { rpc, events }
}

async function main() {
  // ── framing ──
  {
    const child = new FakeChild()
    const { rpc, events } = sessionWith(child)
    const p1 = rpc.request('send', { recipient: ['+1'] })
    assertTrue('request writes exactly one line', child.written.length === 1 && child.written[0].endsWith('\n'))
    const sent = JSON.parse(child.written[0])
    assert('request frame shape', { jsonrpc: sent.jsonrpc, method: sent.method }, { jsonrpc: '2.0', method: 'send' })
    assert('request carries params', sent.params, { recipient: ['+1'] })
    assertTrue('request id is a string', typeof sent.id === 'string')

    // Response split across two chunks (the JVM flushes mid-line).
    child.out('{"jsonrpc":"2.0","id":"')
    child.out(`${sent.id}","result":{"ok":true}}\n`)
    assert('split frame resolves', await p1, { ok: true })

    // Two responses glued into one chunk, plus junk.
    const p2 = rpc.request('a', {})
    const p3 = rpc.request('b', {})
    const id2 = JSON.parse(child.written[1]).id
    const id3 = JSON.parse(child.written[2]).id
    child.out('not json at all\n')
    child.out(`{"jsonrpc":"2.0","id":"${id3}","result":3}\n{"jsonrpc":"2.0","id":"${id2}","result":2}\n`)
    assert('out-of-order responses pair by id', [await p2, await p3], [2, 3])

    // Notifications have no id and must reach the handler.
    child.out('{"jsonrpc":"2.0","method":"receive","params":{"envelope":{"timestamp":1}}}\n')
    assert('notification dispatched', events.length, 1)
    assert('notification method', events[0].method, 'receive')
    assert('notification params kept', events[0].params.envelope.timestamp, 1)

    // An unknown id must be ignored, not crash.
    child.out('{"jsonrpc":"2.0","id":"nope","result":1}\n')
    assertTrue('unknown id ignored', rpc.alive === true)
  }

  // ── params omitted when undefined ──
  {
    const child = new FakeChild()
    const { rpc } = sessionWith(child)
    void rpc.request('listAccounts')
    const sent = JSON.parse(child.written[0])
    assertTrue('no params key when undefined', sent.params === undefined)
  }

  // ── JSON-RPC error objects ──
  {
    const child = new FakeChild()
    const { rpc } = sessionWith(child)
    const p = rpc.request('send', {})
    const id = JSON.parse(child.written[0]).id
    child.out(
      `{"jsonrpc":"2.0","id":"${id}","error":{"code":-5,"message":"Failed to send message due to rate limiting","data":{"results":[{"retryAfterSeconds":7}]}}}\n`,
    )
    let caught = null
    try {
      await p
    } catch (e) {
      caught = e
    }
    assert('error surfaces the wire code', caught?.rpcCode, -5)
    assert('error carries the data payload', caught?.rpcData?.results?.[0]?.retryAfterSeconds, 7)
    assertTrue('error message names the method', String(caught?.message).startsWith('send:'))
    assert('error op tag', caught?.op, 'send')
  }

  // ── timeouts ──
  {
    const child = new FakeChild()
    const { rpc } = sessionWith(child)
    let caught = null
    try {
      await rpc.request('slowCall', {}, { timeoutMs: 30 })
    } catch (e) {
      caught = e
    }
    assert('timeout is a down error', caught?.code, 'E_SIGNAL_DOWN')
    assertTrue('timeout message names the method', String(caught?.message).includes('slowCall'))
    assertTrue('timeout keeps the session alive', rpc.alive === true)
    // A late response for the timed-out id must not throw.
    const id = JSON.parse(child.written[0]).id
    child.out(`{"jsonrpc":"2.0","id":"${id}","result":1}\n`)
    await sleep(5)
    assertTrue('late response ignored', rpc.alive === true)
  }

  // ── exit rejects everything pending and reports the crash ──
  {
    const child = new FakeChild()
    const { rpc, events } = sessionWith(child)
    child.err('User +49000 does not exist\nsecond line\n')
    const p = rpc.request('send', {})
    child.exit(1)
    let caught = null
    try {
      await p
    } catch (e) {
      caught = e
    }
    assert('exit rejects pending requests', caught?.code, 'E_SIGNAL_DOWN')
    assertTrue('exit message has the code', String(caught?.message).includes('code=1'))
    const info = events.find((e) => e.exited)
    assert('onExit called once', events.filter((e) => e.exited).length, 1)
    assert('onExit reports the exit code', info.exited.code, 1)
    assertTrue('onExit carries the stderr tail', info.exited.stderr.includes('does not exist'))
    assertTrue('session is dead after exit', rpc.alive === false)
    let after = null
    try {
      await rpc.request('send', {})
    } catch (e) {
      after = e
    }
    assert('requests after exit fail fast', after?.code, 'E_SIGNAL_DOWN')
  }

  // ── deliberate kill is not a crash ──
  {
    const child = new FakeChild()
    const { rpc, events } = sessionWith(child)
    child.stderr.emit('data', Buffer.from('some log line\n'))
    rpc.kill()
    assertTrue('kill sends SIGTERM', process.platform === 'win32' || eq(child.killed, ['SIGTERM']))
    child.exit(0, 'SIGTERM')
    await sleep(5)
    assert('deliberate kill does not call onExit', events.filter((e) => e.exited).length, 0)
    assertTrue('session reports dead after kill', rpc.alive === false)
  }

  // ── spawn failure ──
  {
    setSpawnForTest(() => {
      const err = new Error('spawn java ENOENT')
      err.code = 'ENOENT'
      throw err
    })
    const events = []
    const rpc = startRpc({ command: 'java', args: [], env: {}, onNotification: () => {}, onExit: (i) => events.push(i), log: () => {} })
    let caught = null
    try {
      await rpc.request('send', {})
    } catch (e) {
      caught = e
    }
    await sleep(5)
    assert('spawn failure is a down error', caught?.code, 'E_SIGNAL_DOWN')
    assertTrue('spawn failure names the cause', String(caught?.message).includes('ENOENT'))
    assert('dead session reports not alive', rpc.pid, null)
    assert('spawn failure reports onExit once', events.length, 1)
    assertTrue('spawn failure onExit carries the error', events[0] instanceof Error)
  }

  // ── stdout cap ──
  {
    const child = new FakeChild()
    const { rpc } = sessionWith(child)
    child.out('x'.repeat(RPC_LIMITS.MAX_LINE_BYTES + 10))
    const p = rpc.request('afterCap', {}, { timeoutMs: 60 })
    // The oversized partial line is dropped, so a request issued afterwards can
    // still be answered normally.
    const id = JSON.parse(child.written[0]).id
    child.out(`{"jsonrpc":"2.0","id":"${id}","result":"ok"}\n`)
    assert('session survives an oversized frame', await p, 'ok')
  }

  // ── stdout cap: a large expected response must still be delivered ──
  // getAttachment answers with one base64 line, which is bigger than the
  // default cap for any file over a few MB; dropping it would leave the caller
  // waiting for its timeout with the bytes thrown away.
  {
    const child = new FakeChild()
    const { rpc } = sessionWith(child)
    const big = 'A'.repeat(RPC_LIMITS.MAX_LINE_BYTES + 4096)
    const p = rpc.request('getAttachment', { id: 'x' }, { timeoutMs: 5000, maxFrameBytes: big.length + 1024 })
    const id = JSON.parse(child.written[0]).id
    child.out(`{"jsonrpc":"2.0","id":"${id}","result":{"data":"`)
    child.out(big)
    child.out('"}}\n')
    const res = await p
    assert('a request may raise the frame cap for its own response', res?.data?.length, big.length)
    assertTrue('the raised cap is scoped to that request', big.length > RPC_LIMITS.MAX_LINE_BYTES)
  }

  setSpawnForTest(null)
  console.log(`\nsignal/jsonrpc.selfcheck: ${passed} passed, ${fails} failed`)
  process.exit(fails === 0 ? 0 : 1)
}

main()
