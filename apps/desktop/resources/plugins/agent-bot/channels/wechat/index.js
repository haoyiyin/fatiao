// channels/wechat/index.js — WeChat (iLink) channel adapter.
//
// Ported from the standalone `wechat-channel` pack; the differences are exactly
// the ones the adapter contract requires:
//   * one runtime instance per load (no module-level mutable state) built by
//     createRuntime(deps) — start()/stop() own the long poll and the QR login;
//   * host calls go through deps (ensureSession / runAgent / cancelAgent);
//   * persona + 过程消息 come from the AGENT record (bindings), not the channel
//     config (the per-bot persona / replyProgress keys are gone);
//   * channel settings live in data/channels/wechat/config.json;
//   * session ids come from the pack's sticky map (core owns the roomKey).
//
// Single-account channel: the WeChat bot IS the account, so there is no bot
// list. For bindings (and the migrated history) it is exposed as one synthetic
// bot with the constant id `account` — see CONTRACT.md §"Single-account channels".
//
// Responsibilities (the ONLY long-poller for this account):
//   1. start()/stop()        — bring up / tear down the poll loop and login flow
//   2. status() / service()  — PORT A surface for the pack UI (login, logout…)
//   3. QR login state machine (login.js)
//   4. inbound pipeline (inbound.js) — dedupe → policy → binding → session →
//      media landing → deps.runAgent
//   5. outbox drain (drain.js) on the poll cadence
//   6. send-file tool (sendfile.js)
//
// Outbound replies during a run are NOT sent here: hooks.js observes the run in
// the pi seat and sends through the same stateless outbound.js. This runtime only
// writes the room mapping the hooks read.

import {
  ERR_RATE_LIMIT,
  ERR_TOKEN_EXPIRED,
  ILINK_BASE_URL,
} from './protocol.js'
import { getUpdates, notifyStart, notifyStop } from './ilink.js'
import { sendMediaFile, sendText, sendTyping, fetchTypingTicket } from './outbound.js'
import { createStore, parseAllowlist } from './store.js'
import { createCommands } from './commands.js'
import { createDrainer } from './drain.js'
import { createHooks, CHANNEL_APPENDIX } from './hooks.js'
import { createInboundPipeline } from './inbound.js'
import { createLoginFlow, isAbortLike } from './login.js'
import { createSendFileTool } from './sendfile.js'
import { clearAllSessions } from './sessionmap.js'

export const id = 'wechat'
export const label = { zh: '微信', en: 'WeChat' }
export const caps = { bots: false, pair: true, brands: false, multiAccount: false }
export const promptAppendix = CHANNEL_APPENDIX
/** Single-account channel: the synthetic bot id bindings use. */
export const ACCOUNT_BOT_ID = 'account'

const LONGPOLL_MS = 35_000
const POLL_GAP_MS = 250
const RATE_LIMIT_BACKOFF_MS = 5_000
const ERROR_BACKOFF_MS = 2_000
const PAUSE_ON_TOKEN_EXPIRED_MS = 60 * 60 * 1000
const ERROR_LINGER_MS = 60_000
const RUN_STALE_MS = 5 * 60 * 1000
const MAX_INFLIGHT_DISPATCH = 8

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function str(v) {
  return typeof v === 'string' ? v : ''
}

function describeError(e) {
  const base = e instanceof Error ? e.message : String(e)
  const op = e && typeof e === 'object' ? e.op : undefined
  return op && !base.includes(String(op)) ? `${base} (${op})` : base
}

export function createRuntime(deps) {
  const channel = id
  const store = createStore({ dataDir: deps.dataDir(channel), defaults: { baseUrl: ILINK_BASE_URL, maxFileMB: 25 } })

  // ── per-runtime state (every mutation guarded by the poll generation) ──
  let pollGen = 0
  let pollRunning = false
  let pollAbort = null
  const inFlight = new Set()
  const warnedKeys = new Set()

  function warnOnce(key, message) {
    if (warnedKeys.has(key)) return
    warnedKeys.add(key)
    deps.warn(message)
  }

  const readConfig = () => store.readConfig()

  function trackInFlight(promise) {
    if (inFlight.size >= MAX_INFLIGHT_DISPATCH) {
      warnOnce('inflight', `too many in-flight dispatches (${inFlight.size}); per-peer ordering still holds`)
    }
    const p = promise.finally(() => inFlight.delete(p))
    inFlight.add(p)
  }

  function recordError(err) {
    // Client-side long-poll / socket timeouts are normal control flow, not
    // failures: surfacing them as "最近错误" on an idle channel is pure noise.
    if (isAbortLike(err)) return
    warnOnce(`error:${describeError(err).slice(0, 60)}`, describeError(err))
    store.writeState({ lastError: describeError(err), lastErrorAt: Date.now() })
  }

  /** Called after a healthy cycle: drop a stale error once it has lingered. */
  function clearStaleError() {
    const st = store.readState()
    if (st.lastError && Date.now() - st.lastErrorAt > ERROR_LINGER_MS) {
      store.writeState({ lastError: '', lastErrorAt: 0 })
    }
  }

  // ── per-peer and per-session serialization ──
  // Messages of one chat run in order, one at a time: the agent's own queue would
  // otherwise swallow the second message into the first run. Media download is
  // inside the chain, so a file never overtakes the message before it.

  const peerChains = new Map()
  const runChains = new Map()
  const runStartedAt = new Map()

  function chainPerPeer(key, fn) {
    const prev = peerChains.get(key) || Promise.resolve()
    const run = prev.then(fn, fn)
    const guard = run.catch(() => {})
    peerChains.set(key, guard)
    void guard.then(() => {
      if (peerChains.get(key) === guard) peerChains.delete(key)
    })
    return run
  }

  async function runSerialized(sessionId, fn) {
    const prev = runChains.get(sessionId)
    if (prev) {
      const startedAt = Number(runStartedAt.get(sessionId)) || 0
      if (Date.now() - startedAt < RUN_STALE_MS) {
        await prev.catch(() => {})
      } else {
        warnOnce(`stale:${sessionId}`, 'previous run still in flight after 5min; dispatching anyway')
      }
    }
    const p = fn()
    runStartedAt.set(sessionId, Date.now())
    const guard = p.catch(() => {})
    runChains.set(sessionId, guard)
    void guard.then(() => {
      if (runChains.get(sessionId) === guard) runChains.delete(sessionId)
      runStartedAt.delete(sessionId)
    })
    return p
  }

  // ── outbox drain ──

  const drainer = createDrainer({
    dataDir: () => store.dataDir,
    readConfig,
    readState: () => store.readState(),
    writeState: (patch) => store.writeState(patch),
    log: (message) => deps.log(message),
    warn: (message) => deps.warn(message),
    describe: describeError,
  })

  // ── pack-answered commands + typing ──

  const commands = createCommands({
    channel,
    dataDir: store.dataDir,
    sessionIdFor: (roomKey, ch) => deps.sessionIdFor(roomKey, ch),
    rotateRoom: (roomKey, ch) => deps.rotateRoom(roomKey, ch),
    stateLabel: () => uiState(),
    progressLevelFor: (agent) => deps.progressLevelFor(agent),
    cancelAgent: (sessionId) => deps.cancelAgent(sessionId),
    sendText,
    sendTyping,
    fetchTypingTicket,
    warn: (message) => deps.warn(message),
  })

  // ── inbound pipeline ──

  const inbound = createInboundPipeline({
    channel,
    botId: ACCOUNT_BOT_ID,
    dataDir: store.dataDir,
    readConfig,
    readAccount: () => store.readAccount(),
    resolveAgentForBot: (ch, botId) => deps.resolveAgentForBot(ch, botId),
    roomKeyFor: (agentId, ch, botId, peerKey) => deps.roomKeyFor(agentId, ch, botId, peerKey),
    sessionIdFor: (roomKey, ch) => deps.sessionIdFor(roomKey, ch),
    rememberSessionId: (roomKey, sessionId, ch) => deps.rememberSessionId(roomKey, sessionId, ch),
    rememberSession: (record) => deps.rememberSession(record),
    sessionContext: (sessionId) => deps.sessionContext(sessionId),
    ensureSession: (sessionId, firstMessage) => deps.ensureSession(sessionId, firstMessage),
    runAgent: (args) => deps.runAgent(args),
    handleCommand: (args) => commands.handleCommand(args),
    startTyping: (args) => commands.startTyping(args),
    runSerialized,
    chainPerPeer,
    sendText,
    noteInbound: () => store.writeState({ lastInboundAt: Date.now() }),
    onInbound: (event) => deps.onInbound(event),
    warn: (message) => deps.warn(message),
  })

  // ── hooks (PORT B bodies; the pack extension calls these in the agent seat) ──

  const hooks = createHooks({
    dataRoot: deps.dataRoot,
    dataDir: store.dataDir,
    readPackConfig: () => deps.readConfig(),
    readChannelConfig: () => store.readConfig(),
    log: (message) => deps.log(message),
    drain: () => drainer.drain(),
  })

  // ── QR login ──

  const login = createLoginFlow({
    store,
    startPolling: () => startPolling(),
    warn: (message) => deps.warn(message),
  })

  // ── poll loop ──

  function active() {
    const cfg = readConfig()
    return deps.readConfig()?.enabled !== false && cfg.enabled === true && Boolean(cfg.botToken)
  }

  async function startPolling() {
    const cfg = readConfig()
    if (!active()) return status()
    const st = store.readState()
    if (st.pausedUntil > Date.now()) return status()
    if (pollRunning) return status()
    const gen = ++pollGen
    pollRunning = true
    pollAbort = new AbortController()
    // Best-effort lifecycle notice: after a process restart we start polling from
    // a saved token with no QR confirm. Never blocks the loop.
    void notifyStart({ baseUrl: cfg.baseUrl, token: cfg.botToken, botAgent: cfg.botAgent || undefined }).catch(
      (e) => warnOnce('notify-start', `notifyStart failed: ${e instanceof Error ? e.message : String(e)}`),
    )
    void pollLoop(gen, pollAbort.signal).catch((e) => recordError(e))
    return status()
  }

  async function stopPolling({ notify = true } = {}) {
    pollGen++
    pollRunning = false
    if (pollAbort) {
      try {
        pollAbort.abort()
      } catch {
        /* already aborted */
      }
      pollAbort = null
    }
    if (notify) {
      const cfg = readConfig()
      if (cfg.botToken) {
        await notifyStop({
          baseUrl: cfg.baseUrl,
          token: cfg.botToken,
          botAgent: cfg.botAgent || undefined,
          timeoutMs: 3000,
        }).catch(() => {})
      }
    }
  }

  async function pollLoop(gen, signal) {
    while (pollRunning && gen === pollGen) {
      const cfg = readConfig()
      if (!cfg.enabled || !cfg.botToken || deps.readConfig()?.enabled === false) break
      const startedAt = Date.now()
      let res
      try {
        res = await getUpdates({
          baseUrl: cfg.baseUrl,
          token: cfg.botToken,
          syncBuf: store.readSyncBuf(),
          timeoutMs: LONGPOLL_MS,
          signal,
          botAgent: cfg.botAgent || undefined,
        })
      } catch (e) {
        if (!pollRunning || gen !== pollGen) break
        if (e?.code === ERR_TOKEN_EXPIRED) {
          store.writeState({
            pausedUntil: Date.now() + PAUSE_ON_TOKEN_EXPIRED_MS,
            lastError: '登录已过期（-14）：请重新扫码登录',
            lastErrorAt: Date.now(),
          })
          deps.warn('token expired (-14): polling paused for 1h until re-login')
          break
        }
        // A client-side long-poll timeout / stop-abort is control flow and must
        // not surface as "最近错误: This operation was aborted" in the UI.
        if (isAbortLike(e)) continue
        recordError(e)
        await sleep(e?.code === ERR_RATE_LIMIT ? RATE_LIMIT_BACKOFF_MS : ERROR_BACKOFF_MS)
        continue
      }
      if (!pollRunning || gen !== pollGen) break

      const msgs = Array.isArray(res.msgs) ? res.msgs : []
      // Hand every message to its own task and advance the cursor immediately:
      // awaiting a full agent run here would stall the long poll for minutes, and
      // a crash mid-run would re-deliver the whole batch (delivered.json absorbs
      // that on restart). Per-peer ordering is enforced by chainPerPeer.
      for (const msg of msgs) {
        if (!pollRunning || gen !== pollGen) break
        trackInFlight(inbound.dispatchMessage(msg, cfg).catch((e) => recordError(e)))
      }
      // Cursor persists ONLY after the batch has been handed off.
      if (res.get_updates_buf !== undefined && res.get_updates_buf !== null) {
        store.writeSyncBuf(res.get_updates_buf)
      }
      store.writeState({ lastEventAt: Date.now() })
      clearStaleError()
      // Retry anything the extension could not send (rate limits) on the poll
      // cadence; the settle hook kicks the same drain immediately.
      void drainer.drain().catch(() => {})
      // Minimum gap between rounds: a misbehaving endpoint answering instantly
      // must not turn this loop into a CPU spin.
      const elapsed = Date.now() - startedAt
      if (elapsed < POLL_GAP_MS) await sleep(POLL_GAP_MS - elapsed)
    }
    if (gen === pollGen) pollRunning = false
  }

  // ── status ──

  function uiState() {
    const cfg = readConfig()
    const st = store.readState()
    if (!cfg.enabled) return 'disabled'
    if (st.pausedUntil > Date.now()) return 'paused'
    if (login.loginActive()) {
      if (login.snapshot()?.status === 'scaned') return 'scaned'
      return 'waiting-qr'
    }
    const snap = login.snapshot()
    if (snap && snap.status === 'expired') return 'expired'
    if (snap && snap.status === 'error') return 'error'
    if (cfg.botToken) return 'connected'
    return 'logged-out'
  }

  function peerCount() {
    try {
      return deps.sessionCount(channel, ACCOUNT_BOT_ID)
    } catch {
      return 0
    }
  }

  /** Config shape for the renderer: token masked, never shipped. */
  function configForUi() {
    const cfg = readConfig()
    return { ...cfg, botToken: '', hasToken: Boolean(cfg.botToken) }
  }

  function botStatus() {
    const cfg = readConfig()
    const st = store.readState()
    const state = uiState()
    return {
      id: ACCOUNT_BOT_ID,
      label: '微信',
      enabled: cfg.enabled,
      state,
      running: pollRunning,
      connected: Boolean(cfg.botToken),
      queue: drainer.queueDepth(),
      peerCount: cfg.botToken ? peerCount() : 0,
      hasToken: Boolean(cfg.botToken),
      accountId: cfg.accountId,
      lastError: st.lastError,
      lastErrorAt: st.lastErrorAt,
      lastInboundAt: st.lastInboundAt,
    }
  }

  function status() {
    const cfg = readConfig()
    const st = store.readState()
    const bot = botStatus()
    return {
      slug: channel,
      label,
      state: bot.state,
      enabled: cfg.enabled && deps.readConfig()?.enabled !== false,
      connected: Boolean(cfg.botToken),
      running: pollRunning,
      accountId: cfg.accountId,
      baseUrl: cfg.baseUrl,
      pausedUntil: st.pausedUntil,
      lastError: st.lastError,
      lastErrorAt: st.lastErrorAt,
      lastInboundAt: st.lastInboundAt,
      peerCount: bot.peerCount,
      config: configForUi(),
      qr: login.snapshot(),
      bots: [bot],
      botCount: 1,
      maxBots: 1,
      totalPeers: bot.peerCount,
      outbox: bot.queue,
    }
  }

  // ── sync / logout ──

  async function sync() {
    const cfg = readConfig()
    if (!cfg.enabled) {
      login.stop()
      await stopPolling({ notify: true })
      return status()
    }
    if (!cfg.botToken) {
      await stopPolling({ notify: false })
      return status()
    }
    await startPolling()
    return status()
  }

  async function logout() {
    login.stop()
    await stopPolling({ notify: true })
    const patch = {}
    const cfg = readConfig()
    if (cfg.botToken) patch.botToken = ''
    if (cfg.accountId) patch.accountId = ''
    if (cfg.allowedUserIds) patch.allowedUserIds = ''
    if (Object.keys(patch).length > 0) store.writeConfig(patch)
    // The peer map (and its context tokens) belonged to the sign-in we just
    // cleared; dropping it also makes the "conversations" count honest.
    try {
      clearAllSessions(store.dataDir)
    } catch (e) {
      warnOnce('clear-sessions', `clearAllSessions failed: ${describeError(e)}`)
    }
    store.writeState({ pausedUntil: 0, lastError: '', lastErrorAt: 0, qr: null })
    return status()
  }

  // ── send-file tool ──

  const sendFileTool = createSendFileTool({
    dataRoot: () => deps.dataRoot,
    dataDir: () => store.dataDir,
    sessionContext: (sessionId) => deps.sessionContext(sessionId),
    readConfig,
  })

  // ── PORT A services ──

  const services = {
    status: () => status(),
    globalGet: () => ({ ...configForUi(), enabled: readConfig().enabled }),
    globalSet: async (args) => {
      const a = args && typeof args === 'object' ? args : {}
      const patch = a.patch && typeof a.patch === 'object' ? a.patch : a
      const clean = {}
      if ('enabled' in patch) clean.enabled = patch.enabled === true
      if ('baseUrl' in patch) clean.baseUrl = str(patch.baseUrl).trim()
      if ('dmPolicy' in patch) clean.dmPolicy = patch.dmPolicy === 'open' ? 'open' : 'allowlist'
      if ('allowedUserIds' in patch) clean.allowedUserIds = str(patch.allowedUserIds)
      if ('chunkChars' in patch) clean.chunkChars = Number(patch.chunkChars)
      if ('chunkDelayMs' in patch) clean.chunkDelayMs = Number(patch.chunkDelayMs)
      if ('maxFileMB' in patch) clean.maxFileMB = Number(patch.maxFileMB)
      if ('botAgent' in patch) clean.botAgent = str(patch.botAgent)
      if (Object.keys(clean).length > 0) store.writeConfig(clean)
      if ('enabled' in clean) await sync()
      return status()
    },
    /** Server (renderer) allowlist as text — the settings textarea shape. */
    allowlistText: () => ({ text: parseAllowlist(readConfig().allowedUserIds).join('\n') }),
    loginStart: () => login.loginStart(),
    logout: () => logout(),
    sync: () => sync(),
    // On-demand flush of this channel's own outbox.
    drainOutbox: () => drainer.drain(),
    botsList: () => ({ max: 1, bots: [botStatus()] }),
    openLoginUrl: async () => {
      const snap = login.snapshot()
      if (!snap?.url) throw new Error('没有可打开的登录链接')
      const electron = await deps.hostRequire('electron')
      const shell = electron?.shell
      if (!shell || typeof shell.openExternal !== 'function') throw new Error('无法打开浏览器')
      await shell.openExternal(snap.url)
      return { ok: true }
    },
  }

  function service(method, args) {
    const fn = services[str(method)]
    if (typeof fn !== 'function') throw new Error(`wechat: unknown channel method: ${String(method)}`)
    return fn(args)
  }

  return {
    start: () => sync(),
    stop: async () => {
      login.stop()
      await stopPolling({ notify: true })
    },
    status,
    service,
    agentIdForBot: (botId) => (str(botId) === ACCOUNT_BOT_ID ? deps.resolveAgentForBot(channel, botId)?.id || null : null),
    hooks,
    tools: {
      'send-file': (args, ctx) => sendFileTool(args, ctx),
    },
  }
}
