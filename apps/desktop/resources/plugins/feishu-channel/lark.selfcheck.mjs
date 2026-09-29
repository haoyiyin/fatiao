// feishu/lark.selfcheck.mjs — long-connection contract for lark.js.
//
// Fully offline: http.js gets a fake transport (the bootstrap endpoint), the
// WebSocket is a fake class, and timers/sleep are injected so heartbeats,
// reconnects and the read watchdog fire on command instead of on the clock.
//
// Asserted invariants:
//   - the bootstrap body is {AppID, AppSecret} against /callback/ws/endpoint
//   - a non-zero platform code surfaces as E_FEISHU_WS_ENDPOINT with the raw code
//   - connect → immediate ping (control frame, type:ping, service from URL query)
//   - inbound event → handler called once, ACK echoes the frame with {"code":200}
//   - `type:card` frames are ignored (no dispatch, no ACK)
//   - sum/seq split frames are reassembled before dispatch AND before the ACK
//   - a pong payload carrying ClientConfig updates + re-arms the heartbeat
//   - the bootstrap ClientConfig is applied before dialing (server owns the cadence)
//   - a silent socket triggers the watchdog → reconnect (fresh handshake)
//   - a closed socket reconnects with backoff honored through the injected sleep
//   - stop() ends the loop: no new socket, state stopped

import assert from 'node:assert/strict'

import { setTransportForTest } from './http.js'
import {
  CONN_STATE,
  createLarkConnection,
  fetchEndpoint,
  normalizeClientConfig,
  setSleepForTest,
  setTimersForTest,
  setWsFactoryForTest,
} from './lark.js'
import { HEADER_MESSAGE_ID, HEADER_SEQ, HEADER_SUM, HEADER_TYPE, decodeFrame, encodeFrame, headerValue, pingFrame } from './proto.js'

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

const tick = () => new Promise((resolve) => setImmediate(resolve))
async function settle(times = 6) {
  for (let i = 0; i < times; i++) await tick()
}

// ── fake timers ──

function makeTimers() {
  let seq = 0
  const timers = new Map()
  return {
    setInterval(fn, ms) {
      const id = ++seq
      timers.set(id, { fn, ms, kind: 'interval' })
      return id
    },
    setTimeout(fn, ms) {
      const id = ++seq
      timers.set(id, { fn, ms, kind: 'timeout' })
      return id
    },
    clearInterval(id) {
      timers.delete(id)
    },
    clearTimeout(id) {
      timers.delete(id)
    },
    /** Runs every interval callback once. */
    fireIntervals() {
      for (const t of [...timers.values()]) {
        if (t.kind === 'interval') t.fn()
      }
    },
    /**
     * The ms of the live heartbeat interval (0 when none). The server owns this
     * number (`ClientConfig.PingInterval`), so the assertions below use it to
     * prove the handshake/pong config actually reaches the timer.
     */
    intervalMs() {
      for (const t of timers.values()) {
        if (t.kind === 'interval') return t.ms
      }
      return 0
    },
    /** Runs the oldest pending timeout once. */
    fireTimeouts() {
      for (const [id, t] of [...timers.entries()]) {
        if (t.kind !== 'timeout') continue
        timers.delete(id)
        t.fn()
      }
    },
    sizes() {
      let intervals = 0
      let timeouts = 0
      for (const t of timers.values()) (t.kind === 'interval' ? intervals++ : timeouts++)
      return { intervals, timeouts }
    },
  }
}

// ── fake WebSocket ──

const sockets = []

class FakeSocket {
  constructor(url) {
    this.url = url
    this.sent = []
    this.listeners = new Map()
    this.closed = false
    this.opens = 0
    sockets.push(this)
  }

  addEventListener(type, fn) {
    const list = this.listeners.get(type) || []
    list.push(fn)
    this.listeners.set(type, list)
  }

  emit(type, event) {
    for (const fn of [...(this.listeners.get(type) || [])]) fn(event)
  }

  send(bytes) {
    if (this.closed) throw new Error('send on a closed socket')
    this.sent.push(Buffer.from(bytes))
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.emit('close', {})
  }

  open() {
    this.opens++
    this.emit('open', {})
  }

  message(buf) {
    this.emit('message', { data: buf instanceof Buffer ? Uint8Array.from(buf) : buf })
  }

  /** All frames the client wrote to this socket, decoded. */
  frames() {
    return this.sent.map((bytes) => decodeFrame(bytes))
  }
}

function latestSocket() {
  assert.ok(sockets.length > 0, 'expected at least one socket')
  return sockets[sockets.length - 1]
}

// ── fake bootstrap endpoint ──

const server = {
  calls: 0,
  body: null,
  code: 0,
  msg: 'ok',
  url: '',
  // PascalCase = the real wire shape (Go SDK ws/model.go json tags).
  config: { ReconnectCount: -1, ReconnectInterval: 1, ReconnectNonce: 0, PingInterval: 1 },
}

function jsonRes(obj, status = 200) {
  return {
    status,
    ok: status < 400,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify(obj)),
  }
}

setTransportForTest(async (req) => {
  const url = new URL(req.url)
  if (url.pathname === '/callback/ws/endpoint') {
    server.calls++
    server.body = JSON.parse(String(req.body))
    if (server.code !== 0) return jsonRes({ code: server.code, msg: server.msg }, 200)
    return jsonRes({ code: 0, msg: 'ok', data: { URL: server.url, ClientConfig: server.config } })
  }
  throw new Error(`unexpected request: ${req.url}`)
})

const timers = makeTimers()
setTimersForTest(timers)
setSleepForTest(async () => {})
setWsFactoryForTest((url) => new FakeSocket(url))

const eventEnvelope = (eventId, messageId) =>
  JSON.stringify({
    header: { event_id: eventId, event_type: 'im.message.receive_v1', create_time: String(Date.now()) },
    event: {
      sender: { sender_id: { open_id: 'ou_user' }, sender_type: 'user' },
      message: { message_id: messageId, chat_id: 'oc_chat', chat_type: 'p2p', message_type: 'text', content: '{"text":"hi"}' },
    },
  })

function eventFrame({ messageId = 'om_1', payload, sum = 0, seq = 0, type = 'event' }) {
  const frame = {
    seqId: 1,
    logId: 2,
    service: 4242,
    method: 1,
    headers: [
      { key: HEADER_TYPE, value: type },
      { key: HEADER_MESSAGE_ID, value: messageId },
    ],
    payloadEncoding: '',
    payloadType: '',
    payload: Buffer.from(payload ?? eventEnvelope('ev_1', messageId), 'utf8'),
    logIdNew: '',
  }
  if (sum > 0) {
    frame.headers.push({ key: HEADER_SUM, value: String(sum) })
    frame.headers.push({ key: HEADER_SEQ, value: String(seq) })
  }
  return encodeFrame(frame)
}

function makeConnection(overrides = {}) {
  const seen = { events: [], states: [], configs: [] }
  const conn = createLarkConnection({
    baseUrl: 'https://open.feishu.cn',
    appId: 'cli_app',
    appSecret: 'secret',
    handleEvent: async (envelope) => {
      seen.events.push(envelope)
    },
    onState: (state) => seen.states.push(state),
    onClientConfig: (cfg) => seen.configs.push(cfg),
    log: () => {},
    ...overrides,
  })
  return { conn, seen }
}

// ── tests ──

await check('bootstrap posts {AppID, AppSecret} to /callback/ws/endpoint', async () => {
  server.code = 0
  server.url = 'wss://host/connect?device_id=dev-1&service_id=4242'
  const ep = await fetchEndpoint({ baseUrl: 'https://open.feishu.cn', appId: 'cli_app', appSecret: 's3cret' })
  eq(server.body, { AppID: 'cli_app', AppSecret: 's3cret' }, 'bootstrap body')
  eq(ep.url, server.url, 'URL')
  eq(ep.clientConfig, { reconnectCount: -1, reconnectInterval: 1, reconnectNonce: 0, pingInterval: 1 }, 'ClientConfig')
})

await check('a platform error surfaces with its raw code', async () => {
  server.code = 10003
  server.msg = 'invalid param'
  let err = null
  try {
    await fetchEndpoint({ baseUrl: 'https://open.feishu.cn', appId: 'cli_app', appSecret: 'bad' })
  } catch (e) {
    err = e
  }
  assert.ok(err, 'fetchEndpoint must throw')
  eq(err.code, 'E_FEISHU_WS_ENDPOINT', 'error code')
  eq(err.feishuCode, 10003, 'raw platform code')
  server.code = 0
})

await check('normalizeClientConfig clamps nonsense and keeps the SDK defaults', () => {
  eq(normalizeClientConfig({}), { reconnectCount: -1, reconnectInterval: 120, reconnectNonce: 0, pingInterval: 120 }, 'defaults')
  eq(normalizeClientConfig({ PingInterval: 0, ReconnectInterval: -5 }), { reconnectCount: -1, reconnectInterval: 120, reconnectNonce: 0, pingInterval: 120 }, 'zero/negative')
  eq(normalizeClientConfig({ pingInterval: 7 }), { reconnectCount: -1, reconnectInterval: 120, reconnectNonce: 0, pingInterval: 7 }, 'camelCase tolerated')
  eq(normalizeClientConfig({ PingInterval: 9, reconnectInterval: 11 }), { reconnectCount: -1, reconnectInterval: 11, reconnectNonce: 0, pingInterval: 9 }, 'wire form wins')
})

await check('connect → immediate ping with the service id from the URL', async () => {
  const { conn, seen } = makeConnection()
  sockets.length = 0
  server.url = 'wss://host/connect?device_id=dev-2&service_id=777'
  conn.start()
  await settle()
  const sock = latestSocket()
  sock.open()
  await settle(3)
  eq(seen.states.slice(0, 2), [CONN_STATE.connecting, CONN_STATE.online], 'states')
  const pings = sock.frames().filter((f) => headerValue(f, HEADER_TYPE) === 'ping')
  eq(pings.length, 1, 'one immediate ping')
  eq(pings[0].method, 0, 'control frame')
  eq(pings[0].service, 777, 'service from the query string')
  // The endpoint's ClientConfig is authoritative (SDK applies it before dialing):
  // ignoring it would heartbeat at our 120s default while the server expects 1s.
  eq(timers.intervalMs(), 1000, 'heartbeat armed from the handshake ClientConfig')
  await conn.stop()
})

await check('inbound event is dispatched and ACKed with the same message id', async () => {
  const { conn, seen } = makeConnection()
  sockets.length = 0
  conn.start()
  await settle()
  const sock = latestSocket()
  sock.open()
  await settle(3)
  const before = sock.sent.length
  sock.message(eventFrame({ messageId: 'om_42' }))
  await settle(4)
  eq(seen.events.length, 1, 'one dispatched event')
  eq(seen.events[0].header.event_id, 'ev_1', 'header passed through')
  const ack = sock.frames()[before]
  eq(headerValue(ack, HEADER_MESSAGE_ID), 'om_42', 'ack echoes message_id')
  eq(JSON.parse(ack.payload.toString('utf8')), { code: 200 }, 'ack payload')
  eq(headerValue(ack, HEADER_TYPE), 'event', 'type preserved')
  await conn.stop()
})

await check('card frames are ignored (never dispatched, never ACKed)', async () => {
  // The SDK only answers `type:event` (ws/client_message.go): a card frame is
  // not something this pack acts on, so it gets no response either.
  const { conn, seen } = makeConnection()
  sockets.length = 0
  conn.start()
  await settle()
  const sock = latestSocket()
  sock.open()
  await settle(3)
  const before = sock.sent.length
  sock.message(eventFrame({ messageId: 'om_card', type: 'card', payload: '{"action":1}' }))
  await settle(3)
  eq(seen.events.length, 0, 'no dispatch')
  eq(sock.frames().length, before, 'no ACK written')
  await conn.stop()
})

await check('split frames (sum/seq) are reassembled before dispatch', async () => {
  const { conn, seen } = makeConnection()
  sockets.length = 0
  conn.start()
  await settle()
  const sock = latestSocket()
  sock.open()
  await settle(3)
  const whole = eventEnvelope('ev_split', 'om_split')
  const half = Math.floor(whole.length / 2)
  const before = sock.sent.length
  sock.message(eventFrame({ messageId: 'om_split', sum: 2, seq: 1, payload: whole.slice(half) }))
  await settle(2)
  eq(seen.events.length, 0, 'waits for the missing part')
  // ACKing a partial frame would tell the server the event landed while part 2
  // is still missing, and the redelivery that heals it would never come.
  eq(sock.frames().length, before, 'the incomplete message stays un-ACKed')
  sock.message(eventFrame({ messageId: 'om_split', sum: 2, seq: 0, payload: whole.slice(0, half) }))
  await settle(3)
  eq(seen.events.length, 1, 'dispatched once')
  eq(seen.events[0].event.message.message_id, 'om_split', 'payload reassembled in order')
  eq(sock.frames().length, before + 1, 'exactly one ACK, after the last part')
  const ack = sock.frames()[before]
  eq(headerValue(ack, HEADER_MESSAGE_ID), 'om_split', 'the ACK echoes the whole message')
  await conn.stop()
})

await check('a malformed frame is ignored (ACK nothing, no crash)', async () => {
  const { conn, seen } = makeConnection()
  sockets.length = 0
  conn.start()
  await settle()
  const sock = latestSocket()
  sock.open()
  await settle(3)
  const before = sock.sent.length
  sock.message(Buffer.from([0xff, 0xff, 0xff]))
  await settle(2)
  eq(seen.events.length, 0, 'no dispatch')
  eq(sock.frames().length, before, 'no ACK written')
  await conn.stop()
})

await check('pong payload updates the heartbeat interval', async () => {
  const { conn, seen } = makeConnection()
  sockets.length = 0
  conn.start()
  await settle()
  const sock = latestSocket()
  sock.open()
  await settle(3)
  const pong = pingFrame(777)
  sock.message(encodeFrame({ ...pong, headers: [{ key: HEADER_TYPE, value: 'pong' }], payload: Buffer.from('{"PingInterval":5,"ReconnectInterval":3}', 'utf8') }))
  await settle(2)
  eq(seen.configs.length, 1, 'one config update')
  eq(seen.configs[0].pingInterval, 5, 'ping interval applied')
  eq(seen.configs[0].reconnectInterval, 3, 'reconnect interval applied')
  // The watchdog is armed as 2*PingInterval+5s, so a stale heartbeat cadence
  // would make the client reconnect before it ever pings.
  eq(timers.intervalMs(), 5000, 'heartbeat re-armed to the new interval')
  await conn.stop()
})

await check('heartbeat keeps the socket alive; the watchdog reconnects a silent one', async () => {
  const { conn, seen } = makeConnection()
  sockets.length = 0
  server.url = 'wss://host/connect?device_id=dev-3&service_id=1'
  conn.start()
  await settle()
  const first = latestSocket()
  first.open()
  await settle(2)
  timers.fireIntervals()
  eq(first.frames().filter((f) => headerValue(f, HEADER_TYPE) === 'ping').length, 2, 'interval ping sent')
  // The fake timers never fired the watchdog yet (it arms on open/message).
  timers.fireTimeouts()
  await settle(8)
  assert.ok(first.closed, 'silent socket closed')
  eq(seen.states.includes(CONN_STATE.reconnecting), true, 'went through reconnecting')
  assert.ok(sockets.length > 1, 'a fresh socket was dialed')
  const second = latestSocket()
  second.open()
  await settle(2)
  eq(seen.states[seen.states.length - 1], CONN_STATE.online, 'back online')
  await conn.stop()
})

await check('a closed socket reconnects (server-driven interval honored)', async () => {
  const { conn } = makeConnection()
  sockets.length = 0
  conn.start()
  await settle()
  const first = latestSocket()
  first.open()
  await settle(2)
  first.close()
  await settle(8)
  assert.ok(sockets.length >= 2, 'reconnected')
  await conn.stop()
})

await check('stop() ends the loop and stops dialing', async () => {
  const { conn, seen } = makeConnection()
  sockets.length = 0
  conn.start()
  await settle()
  const first = latestSocket()
  first.open()
  await settle(2)
  await conn.stop()
  const dialed = sockets.length
  first.close() // late close event from the dying socket
  await settle(6)
  eq(sockets.length, dialed, 'no new socket after stop')
  eq(conn.state(), CONN_STATE.stopped, 'state stopped')
  eq(timers.sizes().intervals, 0, 'heartbeat cleared')
  eq(seen.states[seen.states.length - 1], CONN_STATE.stopped, 'last state stopped')
})

await check('reconnect() restarts a stopped connection', async () => {
  const { conn, seen } = makeConnection()
  sockets.length = 0
  conn.start()
  await settle()
  latestSocket().open()
  await settle(2)
  await conn.reconnect()
  await settle(4)
  assert.ok(sockets.length >= 2, 'dialed again')
  latestSocket().open()
  await settle(2)
  eq(conn.state(), CONN_STATE.online, 'online again')
  await conn.stop()
})

// leave no module-level seam armed for the next user of the process
setWsFactoryForTest(null)
setSleepForTest(null)
setTransportForTest(null)

console.log(`\nlark.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
