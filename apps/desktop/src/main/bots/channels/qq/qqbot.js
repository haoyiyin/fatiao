// qqbot.js — WebSocket gateway client for one QQ bot (one open-platform app).
//
// Pure ESM, node builtins + the global WebSocket only. One instance per bot:
// the multi-bot contract (shared plan §3.5) requires each bot to own its own
// connection, token cache and backoff state, so nothing here is module-level
// except the injectable WebSocket factory used by the selfchecks.
//
// Lifecycle: get token → GET /gateway → connect → wait for op 10 Hello →
// Identify (op 2) → heartbeats (op 1) → dispatch events (op 0); op 7 forces a
// reconnect, op 9 (invalid session) also drops the cached access token first.
// Resume (op 6) is deliberately NOT implemented: this pack re-identifies on
// every reconnect and lets the platform redeliver — it de-duplicates by msg_id
// anyway, and resume would add session-id/seq persistence for no user-visible
// gain (explicit trade-off, see the plan §2.2).
//
// Sources: https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/interface-framework/event-emit.html
//          https://bot.q.qq.com/wiki/develop/api-v2/openapi/wss/url_get.html
// Cross-checked against tencent-connect/qqbot-nodejs dist/protocol/gateway/*.

import { GatewayCloseCode, GatewayOp, INTENT_GROUP_AND_C2C } from './protocol.js'

let wsFactory = (url) => new WebSocket(url)

/** Installs a fake WebSocket constructor (pass null to restore the real one). */
export function setWsFactoryForTest(fn) {
  wsFactory = typeof fn === 'function' ? fn : (url) => new WebSocket(url)
}

/** Backoff for repeated connection failures (mirrors Tencent's client list). */
export const RECONNECT_DELAYS = [1000, 2000, 5000, 15000, 30000]
/** A connection that dies this fast is a config/permission problem, not a blip. */
export const QUICK_DISCONNECT_MS = 5000
const QUICK_DISCONNECT_MAX = 3
/** Gateway URL cache TTL: `/gateway` is limited to 2 QPM / 10 QPM burst. */
const GATEWAY_URL_TTL_MS = 5 * 60 * 1000
const HELLO_TIMEOUT_MS = 15_000

/**
 * Creates a gateway client for one bot.
 *
 * @param deps.id             stable bot id (logs + state)
 * @param deps.getAccessToken async () => access token (cached upstream)
 * @param deps.getGatewayUrl  async (token) => wss url
 * @param deps.clearToken     optional () => void, drops the cached token
 * @param deps.onEvent        (type, data) => void for op 0 dispatches
 * @param deps.onState        optional (state) => void whenever the state changes
 * @param deps.intents        defaults to GROUP_AND_C2C
 * @param deps.userAgent      optional UA for the handshake
 */
export function createGateway(deps) {
  const id = String(deps?.id || 'bot')
  const log = typeof deps?.log === 'function' ? deps.log : () => {}
  const intents = Number.isFinite(Number(deps?.intents)) ? Number(deps.intents) : INTENT_GROUP_AND_C2C

  let gen = 0
  let stopped = false
  let ws = null
  let heartbeatTimer = null
  let watchdogTimer = null
  let reconnectTimer = null
  let helloTimer = null
  let lastSeq = null
  let lastFrameAt = 0
  let unackedHeartbeats = 0
  let connectedAt = 0
  let attempts = 0
  let quickDisconnects = 0
  let gatewayUrl = ''
  let gatewayUrlAt = 0
  let refreshTokenNext = false

  const state = {
    status: 'idle', // idle | connecting | online | retrying | stopped | error
    lastError: '',
    lastErrorAt: 0,
    lastEventAt: 0,
    lastReadyAt: 0,
    connectedAt: 0,
    attempts: 0,
  }

  function setState(patch) {
    Object.assign(state, patch)
    try {
      deps?.onState?.({ ...state })
    } catch (e) {
      log(`state hook failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  function noteError(e) {
    setState({ lastError: describe(e), lastErrorAt: Date.now() })
  }

  function clearTimers() {
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null }
    if (watchdogTimer) { clearInterval(watchdogTimer); watchdogTimer = null }
    // The Hello watchdog also lives here so a stop()/dispose cannot leave a
    // pending 15s timer behind (it would keep the event loop alive after quit).
    if (helloTimer) { clearTimeout(helloTimer); helloTimer = null }
  }

  function closeSocket() {
    const sock = ws
    ws = null
    if (!sock) return
    try {
      sock.onopen = null
      sock.onmessage = null
      sock.onclose = null
      sock.onerror = null
      sock.close()
    } catch {
      /* already gone */
    }
  }

  async function gatewayUrlFor(token) {
    if (gatewayUrl && Date.now() - gatewayUrlAt < GATEWAY_URL_TTL_MS) return gatewayUrl
    const url = String((await deps.getGatewayUrl(token)) || '')
    if (!/^wss?:\/\//i.test(url)) throw new Error(`gateway returned a non-websocket url: ${url || '(empty)'}`)
    gatewayUrl = url
    gatewayUrlAt = Date.now()
    return url
  }

  async function connect() {
    if (stopped) return
    const myGen = ++gen
    clearTimers()
    closeSocket()
    setState({ status: 'connecting' })
    let token = ''
    try {
      if (refreshTokenNext) {
        refreshTokenNext = false
        try { deps.clearToken?.() } catch { /* cache is best-effort */ }
      }
      token = String((await deps.getAccessToken()) || '')
      if (!token) throw new Error('empty access token')
      const url = await gatewayUrlFor(token)
      if (stopped || myGen !== gen) return
      log(`connecting to ${url}`)
      const sock = wsFactory(url)
      ws = sock
      connectSocket(sock, myGen, token, url)
    } catch (e) {
      if (stopped || myGen !== gen) return
      noteError(e)
      scheduleReconnect(myGen)
    }
  }

  function connectSocket(sock, myGen, token, url) {
    clearTimeout(helloTimer)
    helloTimer = setTimeout(() => {
      helloTimer = null
      if (stopped || myGen !== gen) return
      noteError(new Error('gateway did not send Hello within 15s'))
      forceReconnect(myGen)
    }, HELLO_TIMEOUT_MS)

    sock.onopen = () => {
      if (stopped || myGen !== gen) return
      connectedAt = Date.now()
      lastFrameAt = Date.now()
      setState({ status: 'connecting', connectedAt })
    }

    sock.onmessage = (event) => {
      if (stopped || myGen !== gen) return
      lastFrameAt = Date.now()
      let payload = null
      try {
        const raw = typeof event?.data === 'string' ? event.data : String(event?.data ?? '')
        payload = JSON.parse(raw)
      } catch (e) {
        log(`bad gateway frame: ${e instanceof Error ? e.message : String(e)}`)
        return
      }
      const op = Number(payload?.op)
      if (Number.isFinite(Number(payload?.s))) lastSeq = Number(payload.s)
      switch (op) {
        case GatewayOp.HELLO: {
          clearTimeout(helloTimer)
          helloTimer = null
          const intervalMs = Number(payload?.d?.heartbeat_interval)
          sendFrame(sock, {
            op: GatewayOp.IDENTIFY,
            d: {
              // The token MUST carry the `QQBot ` prefix here (docs: 格式为 "QQBot {AccessToken}").
              token: `QQBot ${token}`,
              intents,
              shard: [0, 1],
              properties: { $os: process.platform, $browser: 'fatiao', $device: 'fatiao' },
            },
          })
          startHeartbeat(sock, Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : 45_000)
          break
        }
        case GatewayOp.DISPATCH: {
          const type = String(payload?.t || '')
          if (type === 'READY') {
            attempts = 0
            quickDisconnects = 0
            setState({ status: 'online', lastReadyAt: Date.now(), lastError: '', attempts: 0 })
          }
          setState({ lastEventAt: Date.now() })
          try {
            deps.onEvent?.(type, payload?.d)
          } catch (e) {
            log(`event handler failed (${type}): ${e instanceof Error ? e.message : String(e)}`)
          }
          break
        }
        case GatewayOp.HEARTBEAT_ACK:
          unackedHeartbeats = 0
          break
        case GatewayOp.RECONNECT:
          log('gateway asked for a reconnect (op 7)')
          forceReconnect(myGen)
          break
        case GatewayOp.INVALID_SESSION:
          // `d` is the resume-ability flag; this pack always re-identifies, and a
          // failed session also means the access token may be stale — refresh it.
          log(`invalid session (op 9, resumable=${Boolean(payload?.d)}) — re-identifying with a fresh token`)
          refreshTokenNext = true
          forceReconnect(myGen)
          break
        default:
          break
      }
    }

    sock.onerror = (event) => {
      if (stopped || myGen !== gen) return
      // An error is always followed by close; just record it for the UI.
      noteError(new Error(`websocket error${event?.message ? `: ${event.message}` : ''} (${url})`))
    }

    sock.onclose = (event) => {
      if (stopped || myGen !== gen) return
      if (helloTimer) { clearTimeout(helloTimer); helloTimer = null }
      const code = Number(event?.code) || 0
      handleClose(myGen, code)
    }
  }

  function handleClose(myGen, code) {
    clearTimers()
    closeSocket()
    const lived = connectedAt ? Date.now() - connectedAt : 0
    connectedAt = 0
    setState({ status: 'retrying', connectedAt: 0 })

    if (code === GatewayCloseCode.INSUFFICIENT_INTENTS || code === GatewayCloseCode.DISALLOWED_INTENTS) {
      // 4914 = the bot is offline / sandbox-only, 4915 = it was banned. Retrying
      // cannot fix either, so stop and surface it (the UI shows lastError).
      setState({
        status: 'error',
        lastError:
          code === GatewayCloseCode.INSUFFICIENT_INTENTS
            ? 'Bot 未上线或仅沙箱可用（网关拒绝 intents，4914）— 请在 QQ 开放平台完成上线/配置'
            : 'Bot 被平台限制（4915）— 请在 QQ 开放平台检查 Bot 状态',
        lastErrorAt: Date.now(),
      })
      return
    }
    if (code === GatewayCloseCode.AUTH_FAILED) {
      refreshTokenNext = true
      log('gateway rejected the token (4004) — refreshing it')
    } else if (
      code === GatewayCloseCode.INVALID_SESSION ||
      code === GatewayCloseCode.SEQ_OUT_OF_RANGE ||
      code === GatewayCloseCode.SESSION_TIMEOUT
    ) {
      refreshTokenNext = true
    }

    if (lived > 0 && lived < QUICK_DISCONNECT_MS) {
      quickDisconnects++
      if (quickDisconnects >= QUICK_DISCONNECT_MAX) {
        quickDisconnects = 0
        log('too many quick disconnects — backing off a full minute')
        scheduleReconnect(myGen, 60_000)
        return
      }
    } else if (lived > 0) {
      quickDisconnects = 0
    }
    scheduleReconnect(myGen, code === GatewayCloseCode.RATE_LIMITED ? 60_000 : undefined)
  }

  function scheduleReconnect(myGen, delayMs) {
    if (stopped || myGen !== gen) return
    const delay = Number.isFinite(delayMs)
      ? Number(delayMs)
      : RECONNECT_DELAYS[Math.min(attempts, RECONNECT_DELAYS.length - 1)]
    attempts++
    setState({ status: 'retrying', attempts })
    if (reconnectTimer) clearTimeout(reconnectTimer)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      if (!stopped && myGen === gen) void connect()
    }, delay)
    log(`reconnect in ${delay}ms (attempt ${attempts})`)
  }

  function forceReconnect(myGen) {
    if (stopped || myGen !== gen) return
    clearTimers()
    closeSocket()
    scheduleReconnect(myGen)
  }

  function startHeartbeat(sock, intervalMs) {
    if (heartbeatTimer) clearInterval(heartbeatTimer)
    unackedHeartbeats = 0
    heartbeatTimer = setInterval(() => {
      if (ws !== sock) return
      unackedHeartbeats++
      // `d` is the last seq seen (null before the first dispatch).
      sendFrame(sock, { op: GatewayOp.HEARTBEAT, d: lastSeq })
      if (unackedHeartbeats >= 3) {
        noteError(new Error('gateway stopped acknowledging heartbeats'))
        forceReconnect(gen)
      }
    }, intervalMs)

    // Watchdog: no frame at all for two heartbeat periods (min 60s) means the
    // socket is a zombie — TCP keeps it open while nothing arrives.
    const idleLimit = Math.max(intervalMs * 2, 60_000)
    if (watchdogTimer) clearInterval(watchdogTimer)
    watchdogTimer = setInterval(() => {
      if (ws !== sock) return
      if (Date.now() - lastFrameAt > idleLimit) {
        noteError(new Error(`gateway silent for ${idleLimit}ms`))
        forceReconnect(gen)
      }
    }, Math.max(5_000, Math.floor(idleLimit / 4)))
  }

  function sendFrame(sock, frame) {
    try {
      sock.send(JSON.stringify(frame))
    } catch (e) {
      noteError(new Error(`send failed: ${e instanceof Error ? e.message : String(e)}`))
    }
  }

  function describe(e) {
    if (!e) return 'unknown error'
    const msg = e instanceof Error ? e.message : String(e)
    const status = Number(e?.status)
    return Number.isFinite(status) ? `${msg} (HTTP ${status})` : msg
  }

  return {
    id,
    start() {
      if (stopped) return
      void connect()
    },
    stop() {
      stopped = true
      gen++
      refreshTokenNext = false
      clearTimers()
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
      closeSocket()
      setState({ status: 'stopped', connectedAt: 0 })
    },
    /** Forces a reconnect now (the UI's "reconnect" button). */
    reconnect() {
      if (stopped) return
      attempts = 0
      forceReconnect(gen)
    },
    /** Drops the cached gateway URL (used when the user edits credentials). */
    invalidate() {
      gatewayUrl = ''
      gatewayUrlAt = 0
      refreshTokenNext = true
    },
    state() {
      return { ...state, online: state.status === 'online' }
    },
  }
}
