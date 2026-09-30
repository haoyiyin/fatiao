// feishu/lark.js — the Feishu event long-connection client (one per bot).
//
// Verified against the official Go SDK (MIT), files ws/client.go,
// ws/client_transport.go, ws/client_session.go, ws/client_message.go,
// ws/model.go, ws/const.go:
//   https://github.com/larksuite/oapi-sdk-go/tree/v3_main/ws
//
// Flow (no public IP, no webhook — the app only needs "long connection" mode):
//   1. POST {baseUrl}/callback/ws/endpoint {AppID, AppSecret}
//      → {code:0, data:{URL, ClientConfig:{ReconnectCount, ReconnectInterval,
//        ReconnectNonce, PingInterval}}}. ClientConfig is applied BEFORE dialing
//      (the SDK does the same — see ws/client_transport.go): the server owns the
//      heartbeat, so ignoring it would ping on our default while the watchdog
//      measured the server's interval.
//   2. dial data.URL with the global WebSocket; the URL query carries
//      `device_id` (conn id, logs only) and `service_id` (needed in ping frames).
//   3. every PingInterval seconds send a control frame {method:0, headers:{type:ping}};
//      the server answers {method:0, headers:{type:pong}} (its payload may carry a
//      fresh ClientConfig — the Go SDK applies it, and the cadence is re-armed).
//   4. inbound binary frames are pbbp2.Frame; data frames whose `type` header is
//      `event` are the events. Frames with `sum` > 1 are reassembled by
//      `message_id`/`seq` first (5s window, same as the SDK).
    //  5. every COMPLETE `type:event` data frame is ACKed by echoing it with a
//      `{"code":200}` payload and a `biz_rt` header (the SDK ACKs nothing else,
//      and a split message only after its last part). Deviation: the SDK ACKs
//      after its handler returns (500 on handler failure). Our handler is an
//      agent run that takes minutes, so the ACK goes out immediately and
//      delivery is protected by our own dedupe instead of by holding the socket
//      open (a minutes-late ACK would be redelivered anyway).
//   6. a dead socket is detected by close/error, by the read watchdog
//      (2×PingInterval + grace, the SDK's `pongWait`), or by a failed ping write;
//      then we back off and re-handshake. `ReconnectCount` is parsed but deliberately
//      not enforced: a desktop channel must survive a night offline, so the retry is
//      bounded by the (capped) backoff instead of by a count.
//
// Only this module owns a socket. The pi-extension sends over plain REST.
//
// Fallback (plan §2.2, deliberately NOT taken in v1): if a future server revision
// ever rejects this hand-rolled client, the official `@larksuiteoapi/node-sdk`
// can be bundled at build time into `vendor/lark-sdk.mjs` (esbuild, no host
// change) and loaded with `await import(pathToFileURL(join(dirname(
// fileURLToPath(import.meta.url)), 'vendor', 'lark-sdk.mjs')))`. The wire facts
// above are what that SDK does too, so the switch is a drop-in.

import { postJson } from './http.js'
import {
  FRAME_TYPE_CONTROL,
  FRAME_TYPE_DATA,
  HEADER_MESSAGE_ID,
  HEADER_SEQ,
  HEADER_SUM,
  HEADER_TYPE,
  MSG_TYPE_EVENT,
  MSG_TYPE_PONG,
  ackFrame,
  decodeFrame,
  encodeFrame,
  headerValue,
  pingFrame,
} from './proto.js'
import { EP_WS_ENDPOINT } from './protocol.js'

export const CONN_STATE = Object.freeze({
  connecting: 'connecting',
  online: 'online',
  reconnecting: 'reconnecting',
  error: 'error',
  stopped: 'stopped',
})

const defaultWsFactory = (url) => new WebSocket(url)
let wsFactory = defaultWsFactory

/** Test seam: install a fake WebSocket class (`new fn(url)`). */
export function setWsFactoryForTest(fn) {
  wsFactory = typeof fn === 'function' ? fn : defaultWsFactory
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let sleepImpl = defaultSleep

/** Test seam: install a fake sleep (used only for reconnect backoff). */
export function setSleepForTest(fn) {
  sleepImpl = typeof fn === 'function' ? fn : defaultSleep
}

const defaultTimers = {
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (t) => clearInterval(t),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (t) => clearTimeout(t),
}
let timers = defaultTimers

/** Test seam: install fake interval/timeout implementations. */
export function setTimersForTest(fake) {
  timers = fake && typeof fake.setInterval === 'function' ? fake : defaultTimers
}

const DEFAULT_CLIENT_CONFIG = Object.freeze({
  reconnectCount: -1,
  reconnectInterval: 120,
  reconnectNonce: 30,
  pingInterval: 120,
})

function describeError(e) {
  if (e instanceof Error) return e.message
  return String(e ?? 'unknown error')
}

function clampSeconds(value, fallback, lo, hi) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(hi, Math.max(lo, Math.trunc(n)))
}

/**
 * Normalizes the server-provided ClientConfig (all values are seconds).
 * The wire uses the Go struct's PascalCase tags (`ws/model.go`: `PingInterval`,
 * `ReconnectInterval`, `ReconnectNonce`, `ReconnectCount`); camelCase is
 * accepted too so a future server revision cannot silently break heartbeats.
 */
export function normalizeClientConfig(config) {
  const c = config && typeof config === 'object' ? config : {}
  const pick = (pascal, camel) => (c[pascal] !== undefined ? c[pascal] : c[camel])
  return {
    // -1 / 0 / missing = keep trying (the desktop app must survive a whole night offline).
    reconnectCount: Number.isFinite(Number(pick('ReconnectCount', 'reconnectCount')))
      ? Math.trunc(Number(pick('ReconnectCount', 'reconnectCount')))
      : DEFAULT_CLIENT_CONFIG.reconnectCount,
    reconnectInterval: clampSeconds(pick('ReconnectInterval', 'reconnectInterval'), DEFAULT_CLIENT_CONFIG.reconnectInterval, 1, 300),
    reconnectNonce: clampSeconds(pick('ReconnectNonce', 'reconnectNonce'), 0, 0, 300),
    pingInterval: clampSeconds(pick('PingInterval', 'pingInterval'), DEFAULT_CLIENT_CONFIG.pingInterval, 1, 3600),
  }
}

/**
 * Fetches a connection URL. Throws an Error with `code = 'E_FEISHU_WS_ENDPOINT'`
 * and the platform's raw `code`/`msg` attached — the status card prints them
 * verbatim so "invalid app secret" is not reported as "cannot connect".
 */
export async function fetchEndpoint({ baseUrl, appId, appSecret, timeoutMs = 15_000, signal } = {}) {
  const base = String(baseUrl || '').replace(/\/+$/, '')
  const res = await postJson({
    url: `${base}${EP_WS_ENDPOINT}`,
    headers: { 'Content-Type': 'application/json' },
    body: { AppID: String(appId ?? ''), AppSecret: String(appSecret ?? '') },
    timeoutMs,
    signal,
  })
  const json = res.json
  const code = Number(json?.code)
  const msg = String(json?.msg ?? '')
  if (!json || !Number.isFinite(code) || code !== 0) {
    const err = new Error(`长连接握手失败：code=${Number.isFinite(code) ? code : '?'} ${msg || 'no body'}`)
    err.code = 'E_FEISHU_WS_ENDPOINT'
    err.feishuCode = Number.isFinite(code) ? code : undefined
    err.feishuMsg = msg
    throw err
  }
  const url = String(json?.data?.URL ?? '')
  if (!url) {
    const err = new Error('长连接握手失败：返回里没有 URL')
    err.code = 'E_FEISHU_WS_ENDPOINT'
    throw err
  }
  return { url, clientConfig: normalizeClientConfig(json?.data?.ClientConfig), raw: json }
}

function paramOf(url, name) {
  const q = String(url).indexOf('?')
  if (q < 0) return ''
  const params = new URLSearchParams(String(url).slice(q + 1))
  return params.get(name) || ''
}

/**
 * Creates one long connection. `handleEvent(envelope, frame)` is called for
 * every `type:event` data frame with the parsed `{header, event}` body; it may
 * be async (the ACK does not wait for it).
 */
export function createLarkConnection({
  baseUrl,
  appId,
  appSecret,
  handleEvent,
  onState,
  onClientConfig,
  log,
  probeAuth,
  timeoutMs = 15_000,
  watchdogGraceMs = 5000,
  deps = {},
} = {}) {
  const wsCreate = deps.wsFactory || wsFactory
  const sleep = deps.sleep || ((ms) => sleepImpl(ms))
  const t = deps.timers || timers

  let running = false
  let gen = 0
  let socket = null
  let pingTimer = null
  // Teardown of the socket currently owning `pingTimer`; the heartbeat calls it
  // when a write fails. Kept at connection scope (not per runSocket) so a pong
  // that changes PingInterval can re-arm the cadence without a new socket.
  let endSocket = null
  let state = CONN_STATE.stopped
  let lastError = ''
  let lastErrorAt = 0
  let config = { ...DEFAULT_CLIENT_CONFIG }
  let info = { connId: '', serviceId: '', endpoint: '' }
  let connectedAt = 0

  const warn = (message) => {
    if (typeof log === 'function') log(`[feishu] ${message}`)
  }

  function setState(next) {
    if (state === next) return
    state = next
    if (typeof onState === 'function') {
      try {
        onState(next, snapshot())
      } catch {
        /* UI callbacks must never break the connection */
      }
    }
  }

  function snapshot() {
    return {
      state,
      lastError,
      lastErrorAt,
      connectedAt,
      connId: info.connId,
      serviceId: info.serviceId,
      endpoint: info.endpoint,
      appId: String(appId ?? ''),
    }
  }

  function setError(err) {
    lastError = describeError(err)
    lastErrorAt = Date.now()
  }

  function send(obj, bytes) {
    if (!socket) return false
    try {
      socket.send(bytes)
      return true
    } catch (e) {
      setError(e)
      // A failed write means the socket is gone; the close handler (or the
      // watchdog) will tear it down.
      try {
        socket.close()
      } catch {
        /* already closed */
      }
      return false
    }
  }

  function sendPingFrame() {
    const service = Number(info.serviceId)
    const frame = pingFrame(Number.isFinite(service) ? service : 0)
    return send(frame, encodeFrame(frame))
  }

  function stopPingTimer() {
    if (pingTimer) t.clearInterval(pingTimer)
    pingTimer = null
  }

  /**
   * (Re)arms the heartbeat to the CURRENT config interval. Called on open and
   * whenever a pong changes PingInterval: the read watchdog is armed from the
   * same value, so a cadence that lags behind it would reconnect in a loop
   * (the Go SDK re-reads the interval on every ping).
   */
  function startPingTimer() {
    stopPingTimer()
    if (!socket) return
    pingTimer = t.setInterval(() => {
      if (!sendPingFrame()) endSocket?.()
    }, config.pingInterval * 1000)
  }

  async function deliverFrame(frame) {
    let envelope = null
    try {
      envelope = JSON.parse(frame.payload.toString('utf8'))
    } catch {
      warn('event payload is not JSON; ACK 200 and ignore')
    }
    if (!envelope) return
    try {
      await handleEvent?.(envelope, frame)
    } catch (e) {
      warn(`event handler failed: ${describeError(e)}`)
    }
  }

  /** Reassembles split frames (sum > 1) by message_id; returns payload or null. */
  const partials = new Map()
  function combine(frame) {
    const sum = Number(headerValue(frame, HEADER_SUM)) || 0
    if (sum <= 1) return frame.payload
    const id = headerValue(frame, HEADER_MESSAGE_ID)
    const seq = Number(headerValue(frame, HEADER_SEQ)) || 0
    let entry = partials.get(id)
    if (!entry || entry.expiresAt < Date.now()) {
      entry = { parts: new Array(sum).fill(null), expiresAt: Date.now() + 5000 }
      partials.set(id, entry)
    }
    if (seq < 0 || seq >= sum) return null
    entry.parts[seq] = frame.payload
    if (entry.parts.some((p) => p === null)) return null
    partials.delete(id)
    return Buffer.concat(entry.parts)
  }

  function onFrame(bytes) {
    let frame
    try {
      frame = decodeFrame(bytes)
    } catch (e) {
      warn(`frame decode failed: ${describeError(e)}`)
      return
    }
    const type = headerValue(frame, HEADER_TYPE)
    const startedAt = Date.now()
    if (frame.method === FRAME_TYPE_CONTROL) {
      if (type === MSG_TYPE_PONG && frame.payload.length > 0) {
        // The pong may carry a refreshed ClientConfig (SDK handleControlFrame).
        try {
          const next = JSON.parse(frame.payload.toString('utf8'))
          const before = config.pingInterval
          config = normalizeClientConfig({ ...config, ...next })
          onClientConfig?.(config)
          if (config.pingInterval !== before) startPingTimer()
        } catch {
          /* malformed pong payload: keep the previous config */
        }
      }
      return
    }
    if (frame.method !== FRAME_TYPE_DATA) return
    if (type !== MSG_TYPE_EVENT) return // cards etc. carry nothing we act on (the SDK ignores them)
    // Reassemble first: the SDK ACKs a split message only once, after its last
    // part arrives (ws/client_message.go). ACKing part 1 immediately would tell
    // the server the event landed while we are still missing part 2 — and the
    // redelivery that would heal it would never come.
    const payload = combine(frame)
    if (!payload) return
    // ACK before the handler (deviation, see the file header): our handler is an
    // agent run that takes minutes and the server must not wait for it.
    const ack = ackFrame(frame, { code: 200, bizRtMs: Date.now() - startedAt })
    send(ack, encodeFrame(ack))
    const ready = { ...frame, payload }
    void deliverFrame(ready)
  }

  /** Runs one socket until it closes. Resolves 'closed' | 'stopped'. */
  function runSocket(myGen, endpoint) {
    return new Promise((resolve) => {
      let settled = false
      let watchdogTimer = null
      let sock
      try {
        sock = wsCreate(endpoint.url)
      } catch (e) {
        setError(e)
        resolve('closed')
        return
      }
      socket = sock
      info = {
        connId: paramOf(endpoint.url, 'device_id'),
        serviceId: paramOf(endpoint.url, 'service_id'),
        endpoint: endpoint.url,
      }
      try {
        // Node's WebSocket hands binary frames to `message` as Blob unless this
        // is set; we need bytes to decode the protobuf frame.
        sock.binaryType = 'arraybuffer'
      } catch {
        /* fake sockets in tests need not support it */
      }

      const armWatchdog = () => {
        if (watchdogTimer) t.clearTimeout(watchdogTimer)
        watchdogTimer = t.setTimeout(() => {
          setError(new Error('长连接无心跳响应，正在重连'))
          finish()
        }, (config.pingInterval * 2 + 5) * 1000 + Math.max(0, watchdogGraceMs))
      }

      const finish = () => {
        if (settled) return
        settled = true
        stopPingTimer()
        if (endSocket === finish) endSocket = null
        if (watchdogTimer) t.clearTimeout(watchdogTimer)
        watchdogTimer = null
        if (socket === sock) socket = null
        try {
          sock.close()
        } catch {
          /* already closed */
        }
        resolve(running && myGen === gen ? 'closed' : 'stopped')
      }
      endSocket = finish

      sock.addEventListener('open', () => {
        if (!running || myGen !== gen) {
          finish()
          return
        }
        connectedAt = Date.now()
        lastError = ''
        setState(CONN_STATE.online)
        armWatchdog()
        // The SDK pings immediately and then on every interval.
        sendPingFrame()
        startPingTimer()
      })

      sock.addEventListener('message', (event) => {
        armWatchdog()
        const data = event?.data
        if (typeof data === 'string') {
          // Text frames never carry pbbp2 messages; ignore instead of failing.
          return
        }
        if (data instanceof ArrayBuffer) onFrame(Buffer.from(data))
        else if (ArrayBuffer.isView(data)) onFrame(Buffer.from(data.buffer, data.byteOffset, data.byteLength))
        else if (data && typeof data.arrayBuffer === 'function') {
          data.arrayBuffer().then((buf) => onFrame(Buffer.from(buf))).catch((e) => warn(describeError(e)))
        }
      })

      sock.addEventListener('error', (event) => {
        setError(event?.error || event?.message || 'websocket error')
      })

      sock.addEventListener('close', () => finish())
    })
  }

  async function waitBackoff(attempt) {
    const base = config.reconnectInterval * 1000
    // Exponential-ish escalation on repeated failures, capped at 5 minutes.
    const escalated = Math.min(base * Math.min(8, Math.max(1, attempt)), 300_000)
    const nonce = config.reconnectNonce * 1000
    const jitter = nonce > 0 ? Math.floor(Math.random() * nonce) : 0
    await sleep(escalated + jitter)
  }

  async function loop(myGen) {
    let handshakeFailures = 0
    let closes = 0
    while (running && myGen === gen) {
      setState(closes === 0 && handshakeFailures === 0 ? CONN_STATE.connecting : CONN_STATE.reconnecting)
      let endpoint
      try {
        endpoint = await fetchEndpoint({ baseUrl, appId, appSecret, timeoutMs })
        // The server's ClientConfig is authoritative: the Go SDK applies it
        // before dialing (ws/client_transport.go establishConnectionOnce), so
        // the first ping, the watchdog and the backoff all use ITS values
        // instead of our defaults.
        config = endpoint.clientConfig
        handshakeFailures = 0
      } catch (e) {
        if (!running || myGen !== gen) return
        handshakeFailures++
        setError(e)
        // A bad app credential also fails the WebSocket upgrade with no detail;
        // probing the REST auth endpoint surfaces the platform's real message.
        if (typeof probeAuth === 'function') {
          try {
            await probeAuth()
          } catch (authErr) {
            setError(authErr)
          }
        }
        setState(CONN_STATE.error)
        await waitBackoff(handshakeFailures)
        continue
      }
      const outcome = await runSocket(myGen, endpoint)
      if (outcome === 'stopped' || !running || myGen !== gen) return
      closes++
      setState(CONN_STATE.reconnecting)
      await waitBackoff(closes)
    }
  }

  return {
    start() {
      if (running) return
      running = true
      const myGen = ++gen
      setState(CONN_STATE.connecting)
      void loop(myGen).catch((e) => {
        setError(e)
        setState(CONN_STATE.error)
      })
    },

    async stop() {
      if (!running) {
        setState(CONN_STATE.stopped)
        return
      }
      running = false
      gen++
      const sock = socket
      socket = null
      if (sock) {
        try {
          sock.close()
        } catch {
          /* already closed */
        }
      }
      connectedAt = 0
      setState(CONN_STATE.stopped)
    },

    /** Force a reconnect (the UI's "重连" action). */
    async reconnect() {
      const wasRunning = running
      await this.stop()
      if (wasRunning) this.start()
    },

    state: () => state,
    snapshot,
    isRunning: () => running,
  }
}
