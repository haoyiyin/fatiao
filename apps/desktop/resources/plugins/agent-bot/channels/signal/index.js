// channels/signal/index.js — Signal channel adapter for the agent-bot pack.
//
// Ported from the standalone `signal-channel` pack; the differences are exactly
// the ones the adapter contract requires:
//   * one runtime instance per load (no module-level mutable state) built by
//     createRuntime(deps) — start()/stop() own the JVM (signal-cli) lifecycle;
//   * host calls go through deps (ensureSession / runAgent / cancelAgent);
//   * persona + 过程消息 come from the AGENT record (hooks.js), not the channel;
//   * channel settings live in deps.dataDir('signal')/config.json;
//   * session ids come from the pack's sticky map (core owns the roomKey).
//
// Responsibilities (the ONLY owner of the signal-cli process):
//   1. start()/stop()           — daemon lifecycle + outbox drain timer
//   2. status() / service(…)    — PORT A surface for the pack UI
//   3. device-link pairing      — startLink → QR matrix → finishLink
//   4. inbound handoff          — daemon `receive` → inbound.js → deps.runAgent
//   5. runtime (JRE + signal-cli) install/delete services
//   6. send-file tool           — outbound media for the current chat
//
// Single-account channel: the account IS the bot. Its fixed bot id is `default`
// (CONTRACT.md): bindings and agentIdForBot use it, and the UI's bot list shows
// exactly one row. There is no bots.json — a second account is out of scope.
//
// Outbound replies during a run are NOT sent here: hooks.js spools them into
// data/outbox.json (signal-cli locks the account dir, so the pi-extension must
// never hold a second session) and this runtime's drain delivers them.

import { rmSync, statSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'

import { BOT_ID, CHANNEL, createInbound } from './inbound.js'
import { CHANNEL_APPENDIX, createHooks } from './hooks.js'
import { LINK_DEVICE_NAME, parseAllowlist } from './protocol.js'
import { startRpc } from './jsonrpc.js'
import { qrMatrixText } from '../../qr.js'
import {
  buildArgs,
  deleteConfigDir,
  deleteRuntime,
  installRuntime,
  resolveRuntime,
  runtimeState,
  totalDownloadBytes,
} from './runtime.js'
import { isDeniedSendPath, sendMediaFile } from './outbound.js'
import { CONFIG_KEYS, DEFAULTS, createStore, truncateReason } from './store.js'

/** The linking URI is short-lived; signal-cli refuses a stale one on its own. */
const PAIR_TTL_MS = 180_000
/** A bad account makes the JVM exit almost immediately — the cheapest health check. */
const DAEMON_PROBE_MS = 1500
const DAEMON_RESTART_MAX = 5
const DAEMON_RESTART_BASE_MS = 2000
const DAEMON_RESTART_MAX_MS = 60_000
/** Outbox retry cadence — the timer only runs while the daemon is up. */
const DRAIN_INTERVAL_MS = 3000
const SEND_TIMEOUT_MS = 60_000

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))

export const id = CHANNEL
export const label = { zh: 'Signal', en: 'Signal' }
export const caps = { bots: false, pair: true, brands: false, multiAccount: false }
export const promptAppendix = CHANNEL_APPENDIX

function maskPeer(peer) {
  const s = String(peer || '')
  if (s.length <= 6) return s
  return `${s.slice(0, 3)}***${s.slice(-3)}`
}

function maskAccount(account) {
  const s = String(account || '')
  if (s.length <= 5) return s ? '***' : ''
  return `${s.slice(0, 3)}***${s.slice(-2)}`
}

/** Config patch applied after a successful link (pure). The allowlist is
 *  deliberately NOT touched: Signal tells us nothing about who may talk to this
 *  account, and inventing an entry would silently widen access. */
export function pairingPatch(cfg, account) {
  const patch = {}
  const acc = String(account ?? '').trim()
  if (acc && acc !== cfg.account) patch.account = acc
  if (cfg.enabled !== true) patch.enabled = true
  return patch
}

export function createRuntime(deps) {
  const channel = id
  const store = createStore({
    dataDir: deps.dataDir(channel),
    warn: (line) => warnOnce('store', line),
    // A denied sender is remembered on the account state so the page can offer
    // 「允许 TA」, and the drop lands in the diagnostics ring with a short code.
    onDenied: (info) => {
      const id = String(info?.peerKey || '').trim() || 'unknown'
      try {
        store.writeState({ lastDenied: { id, at: Date.now() } })
      } catch (e) {
        warnOnce('denied', `could not record the denied sender: ${e instanceof Error ? e.message : String(e)}`)
      }
      deps.onInbound?.({ channel, kind: 'dropped', reason: 'not-allowed', detail: `sender ${id} is not in the allowlist`, botId: BOT_ID, at: Date.now() })
    },
  })

  // ── per-runtime state ──
  // Generation counters guard every async flow: a reload / stop / new pairing
  // bumps the generation and the old flow then exits instead of racing the new one.

  let pairGen = 0
  let pairProc = null // { rpc, uri, qr, startedAt, expiresAt }

  let daemonGen = 0
  let daemon = null // { rpc, startedAt }
  let daemonRestartTimer = null
  let daemonRestarts = 0
  let daemonGaveUp = false

  let drainTimer = null
  let runtimeInstall = null
  const warnedKeys = new Set()

  function warnOnce(key, message) {
    if (warnedKeys.has(key)) return
    warnedKeys.add(key)
    deps.warn(message)
  }

  function log(line) {
    deps.log(line)
  }

  function readConfig() {
    return store.readConfig()
  }

  function resolvedRuntime() {
    return resolveRuntime(deps.dataRoot, store.runtimeEnv())
  }

  function recordError(err) {
    store.recordError(err)
  }

  // ── RPC sessions ──

  /** Spawns one signal-cli JSON-RPC session. `account` empty = multi-account mode. */
  function spawnRpc({ account, onNotification, onExit }) {
    const env = store.runtimeEnv()
    const rt = resolveRuntime(deps.dataRoot, env)
    if (!rt.ready) {
      const err = new Error('运行环境未就绪（缺少 Java 或 signal-cli）')
      err.code = 'E_RUNTIME_MISSING'
      throw err
    }
    log(`spawn: ${basename(rt.java)} ${account ? `-a ${maskAccount(account)} ` : ''}jsonRpc`)
    const args = buildArgs({ runtime: rt, account })
    return startRpc({ command: rt.java, args, env, onNotification, onExit, log })
  }

  // ── pairing (device link) ──
  // Linking uses signal-cli's multi-account seat (no `-a`): startLink/finishLink
  // are only offered there (man/signal-cli-jsonrpc.5.adoc, "Multi-account mode").
  // Once the account exists the daemon restarts in single-account mode.

  function pairing() {
    return Boolean(pairProc)
  }

  function pairInfo() {
    const p = pairProc || store.readState().pair
    if (!p) return null
    return {
      uri: typeof p.uri === 'string' ? p.uri : '',
      qr: p.qr && typeof p.qr === 'object' ? p.qr : null,
      startedAt: Number(p.startedAt) || 0,
      expiresAt: Number(p.expiresAt) || 0,
    }
  }

  function stopPair() {
    pairGen++
    const p = pairProc
    pairProc = null
    store.writeState({ pair: null })
    if (p?.rpc) {
      try {
        p.rpc.kill()
      } catch {
        /* already gone */
      }
    }
  }

  async function ensureRuntime({ force = false } = {}) {
    if (runtimeInstall) return runtimeInstall
    runtimeInstall = (async () => {
      try {
        store.writeState({ progress: { phase: 'downloading', label: 'runtime', percent: 0 } })
        const res = await installRuntime({
          dataRoot: deps.dataRoot,
          env: store.runtimeEnv(),
          force,
          onProgress: (p) => store.writeState({ progress: p }),
        })
        store.writeState({ progress: null, lastError: '', lastErrorAt: 0 })
        return res
      } catch (e) {
        store.writeState({ progress: null })
        recordError(e)
        throw e
      } finally {
        runtimeInstall = null
      }
    })()
    return runtimeInstall
  }

  /** First account identifier we can trust after a link: `number`, else one account. */
  async function accountFromList(rpc) {
    try {
      const list = await rpc.request('listAccounts', {}, { timeoutMs: 15_000 })
      const entries = Array.isArray(list) ? list : []
      const numbers = entries.map((a) => String(a?.number ?? '')).filter(Boolean)
      // A numberless (username-only) account cannot be addressed with `-a`, and
      // with more than one candidate we would be guessing. TODO(verify): expose the
      // ACI once signal-cli reports it here (the master-branch man page says it will).
      return numbers.length === 1 ? numbers[0] : ''
    } catch {
      return ''
    }
  }

  async function finishLinkFlow(gen, uri) {
    const rpc = pairProc?.rpc
    if (!rpc) return
    try {
      // Blocks until the phone confirms or signal-cli gives up.
      const res = await rpc.request(
        'finishLink',
        { deviceLinkUri: uri, deviceName: LINK_DEVICE_NAME },
        { timeoutMs: PAIR_TTL_MS + 30_000 },
      )
      if (gen !== pairGen) return
      const account = String(res?.number ?? '') || (await accountFromList(rpc))
      if (gen !== pairGen) return
      if (!account) throw new Error('已关联但未取得账号标识（无手机号的账号暂不支持）')
      const patch = pairingPatch(readConfig(), account)
      if (Object.keys(patch).length > 0) store.writeConfig(patch)
      if (gen !== pairGen) return
      stopPair()
      store.writeState({ lastError: '', lastErrorAt: 0 })
      log(`已关联账号 ${maskAccount(account)}`)
      await startDaemon()
    } catch (e) {
      if (gen !== pairGen) return
      stopPair()
      recordError(e)
    }
  }

  async function pairStart() {
    if (pairing()) return pairInfo()
    // signal-cli takes an exclusive lock on the account directory, so a running
    // daemon would make the pairing attempt fail with a confusing error.
    stopDaemon()
    // The runtime may still be missing: install first (the UI polls `status` for
    // the progress) because pairing is impossible without signal-cli.
    if (!resolvedRuntime().ready) await ensureRuntime()
    const gen = ++pairGen
    let rpc
    try {
      rpc = spawnRpc({ account: '', onNotification: () => {}, onExit: (info) => onPairExit(gen, info) })
    } catch (e) {
      recordError(e)
      throw e
    }
    pairProc = { rpc, uri: '', qr: null, startedAt: Date.now(), expiresAt: 0 }
    try {
      const res = await rpc.request('startLink', {}, { timeoutMs: 30_000 })
      if (gen !== pairGen) return pairInfo()
      const uri = typeof res?.deviceLinkUri === 'string' ? res.deviceLinkUri : ''
      if (!uri) throw new Error('signal-cli 未返回配对链接')
      const info = { uri, qr: qrMatrixText(uri), startedAt: Date.now(), expiresAt: Date.now() + PAIR_TTL_MS }
      // The wire carries the compact matrix only; the renderer draws the QR.
      pairProc = { rpc, ...info }
      store.writeState({ pair: info })
      void finishLinkFlow(gen, uri)
      return info
    } catch (e) {
      stopPair()
      recordError(e)
      throw e
    }
  }

  function onPairExit(gen, info) {
    if (gen !== pairGen) return
    // The in-flight request rejects on exit and the flow reports the real reason;
    // keep the stderr tail so a JVM-side failure is diagnosable from the app log.
    const tail = String(info?.stderr || '').trim().split('\n').slice(-3).join(' | ')
    warnOnce(`pair-exit:${gen}`, `signal-cli (pairing) exited code=${info?.code} ${tail ? `stderr: ${tail}` : ''}`)
  }

  async function pairCancel() {
    stopPair()
    return status()
  }

  // ── daemon lifecycle ──

  function daemonRunning() {
    return Boolean(daemon && daemon.rpc?.alive)
  }

  function currentRpc() {
    return daemonRunning() ? daemon.rpc : null
  }

  function clearDaemonRestart() {
    if (daemonRestartTimer) {
      clearTimeout(daemonRestartTimer)
      daemonRestartTimer = null
    }
  }

  function stopDrainTimer() {
    if (drainTimer) {
      clearInterval(drainTimer)
      drainTimer = null
    }
  }

  function stopDaemon() {
    clearDaemonRestart()
    daemonGen++
    const d = daemon
    daemon = null
    stopDrainTimer()
    if (d?.rpc) {
      try {
        d.rpc.kill()
      } catch {
        /* already gone */
      }
    }
  }

  function startDrainTimer() {
    if (drainTimer) return
    drainTimer = setInterval(() => {
      if (!daemonRunning()) return
      if (inbound.pendingCount() === 0) return
      void inbound.drain().catch(() => {})
    }, DRAIN_INTERVAL_MS)
    drainTimer.unref?.()
  }

  function onDaemonExit(gen, info) {
    if (gen !== daemonGen) return
    daemon = null
    stopDrainTimer()
    const tail = String(info?.stderr || '').trim().split('\n').slice(-3).join(' | ')
    recordError(new Error(`signal-cli 已退出 (code=${info?.code ?? 'null'})${tail ? `：${tail}` : ''}`))
    scheduleDaemonRestart()
  }

  function scheduleDaemonRestart() {
    if (daemonGaveUp) return
    if (daemonRestarts >= DAEMON_RESTART_MAX) {
      daemonGaveUp = true
      store.writeState({
        lastError: `signal-cli 连续退出 ${DAEMON_RESTART_MAX} 次，已停止自动重连（请检查运行环境或重新配对）`,
        lastErrorAt: Date.now(),
      })
      return
    }
    const delay = Math.min(DAEMON_RESTART_MAX_MS, DAEMON_RESTART_BASE_MS * 2 ** daemonRestarts)
    daemonRestarts++
    log(`signal-cli restart ${daemonRestarts}/${DAEMON_RESTART_MAX} in ${delay}ms`)
    clearDaemonRestart()
    daemonRestartTimer = setTimeout(() => {
      daemonRestartTimer = null
      void startDaemon().catch((e) => recordError(e))
    }, delay)
    daemonRestartTimer.unref?.()
  }

  async function startDaemon() {
    const cfg = readConfig()
    if (!cfg.enabled || !cfg.account) return status()
    if (daemonRunning()) return status()
    if (!resolvedRuntime().ready) return status()

    store.loadDelivered()
    const gen = ++daemonGen
    let rpc
    try {
      rpc = spawnRpc({
        account: cfg.account,
        onNotification: (msg) => inbound.handleNotification(msg),
        onExit: (info) => onDaemonExit(gen, info),
      })
    } catch (e) {
      recordError(e)
      throw e
    }
    daemon = { rpc, startedAt: Date.now() }
    startDrainTimer()
    // A bad account / unusable runtime makes the JVM exit almost immediately and
    // that is the only readiness signal we need: requests sent before it is up are
    // buffered on stdin and answered when it is ready.
    void sleep(DAEMON_PROBE_MS).then(() => {
      if (gen !== daemonGen) return
      if (!daemonRunning()) return
      daemonRestarts = 0
      daemonGaveUp = false
      store.clearStaleError()
      log(`daemon ready (account ${maskAccount(cfg.account)})`)
      // Anything the extension spooled while we were down goes out now.
      void inbound.drain().catch(() => {})
    })
    return status()
  }

  // ── inbound (the pipeline needs the live daemon session) ──

  const inbound = createInbound({
    deps,
    store,
    getRpc: () => currentRpc(),
    warn: warnOnce,
    recordError,
    log: (line) => log(line),
  })

  // ── status ──

  function uiState(cfg, st) {
    if (!cfg.enabled) return 'disabled'
    if (deps.readConfig()?.enabled === false) return 'disabled'
    const rt = runtimeState(deps.dataRoot, store.runtimeEnv())
    if (!rt.supported) return 'unsupported'
    if (st.progress) return 'downloading'
    if (pairing()) return 'waiting-link'
    // Pairing itself needs signal-cli, so a missing runtime is always the first
    // thing to fix — with or without an account on file.
    if (!rt.ready) return 'need-runtime'
    if (!cfg.account) return 'logged-out'
    if (daemonGaveUp) return 'error'
    if (daemonRunning()) return 'connected'
    return 'starting'
  }

  function peerCount() {
    try {
      return deps.sessionCount(channel, BOT_ID)
    } catch {
      return 0
    }
  }

  function virtualBot(cfg, st) {
    const agent = deps.resolveAgentForBot(channel, BOT_ID)
    return {
      id: BOT_ID,
      label: cfg.account ? maskAccount(cfg.account) : 'Signal',
      enabled: cfg.enabled,
      agentId: agent?.id || null,
      state: uiState(cfg, st),
      running: daemonRunning(),
      connected: daemonRunning(),
      queue: inbound.pendingCount(),
      peerCount: cfg.account ? peerCount() : 0,
      lastError: st.lastError,
      lastErrorAt: st.lastErrorAt,
      lastInboundAt: st.lastInboundAt,
      rateLimitedUntil: st.rateLimitedUntil,
      denied: st.lastDenied || null,
      deniedPreview: st.lastDenied ? maskPeer(st.lastDenied.id) : '',
    }
  }

  function status() {
    const cfg = readConfig()
    const st = store.readState()
    const rt = runtimeState(deps.dataRoot, store.runtimeEnv())
    const entries = String(cfg.allowedUserIds || '')
      .split(/[\n,;]+/)
      .map((s) => s.trim())
      .filter(Boolean)
    return {
      slug: channel,
      state: uiState(cfg, st),
      enabled: cfg.enabled && deps.readConfig()?.enabled !== false,
      account: cfg.account,
      maskedAccount: maskAccount(cfg.account),
      connected: daemonRunning(),
      pairing: pairInfo(),
      allowlistCount: entries.length,
      needsAllowlist: cfg.dmPolicy === 'allowlist' && entries.length === 0,
      peerCount: cfg.account ? peerCount() : 0,
      outboxPending: inbound.pendingCount(),
      lastError: st.lastError,
      lastErrorAt: st.lastErrorAt,
      lastInboundAt: st.lastInboundAt,
      runtime: {
        platform: rt.platform || '',
        supported: Boolean(rt.supported),
        ready: Boolean(rt.ready),
        hasJre: Boolean(rt.hasJre),
        hasApp: Boolean(rt.hasApp),
        jreVersion: rt.jreVersion || '',
        cliVersion: rt.cliVersion || '',
        downloadBytes: totalDownloadBytes(),
        progress: st.progress,
      },
      config: cfg,
      bots: [virtualBot(cfg, st)],
      botCount: 1,
      maxBots: 1,
      totalPeers: cfg.account ? peerCount() : 0,
    }
  }

  // ── readiness / lifecycle ──

  /** Gateway + channel ON and a linked account ⇒ the daemon may run. */
  function enabledNow() {
    const cfg = readConfig()
    return deps.readConfig()?.enabled !== false && cfg.enabled && Boolean(cfg.account)
  }

  async function sync() {
    if (!enabledNow()) {
      stopPair()
      stopDaemon()
      return status()
    }
    if (!daemonRunning()) {
      try {
        await startDaemon()
      } catch (e) {
        recordError(e)
      }
    }
    // Same cadence as the drain timer, but on demand: a sync triggered by the UI
    // (or by the test) must not wait up to DRAIN_INTERVAL_MS for spooled replies.
    if (daemonRunning()) void inbound.drain().catch(() => {})
    return status()
  }

  // ── send-file native tool (routed here by the pack backend by session) ──

  async function sendFileTool(args, ctx) {
    const cfg = readConfig()
    if (!cfg.enabled) throw new Error('Signal 渠道未开启，先在设置里打开')
    if (!daemonRunning()) throw new Error('Signal 未连接，无法发送文件')

    const filePath = String(args?.path ?? '').trim()
    if (!filePath) throw new Error('path is required')
    if (!isAbsolute(filePath)) throw new Error('path 必须是绝对路径')
    const st = statSync(filePath)
    if (!st.isFile()) throw new Error('path 不是文件')
    const maxMB = cfg.maxFileMB
    if (st.size > maxMB * 1024 * 1024) throw new Error(`文件超过 ${maxMB} MB 上限（${st.size} bytes）`)
    // Jail: never ship anything under <dataRoot>/agent (auth.json, models.json,
    // every pack's config.json).
    if (isDeniedSendPath(filePath, deps.dataRoot)) {
      throw new Error('拒绝发送 dataRoot/agent 下的文件（可能包含密钥）')
    }

    // Peer resolution is run-scoped: guessing "the most recent session" would send
    // a file produced for peer A to peer B, so a missing ctx fails closed.
    const sid = String(ctx?.sessionId ?? args?.sessionId ?? '')
    const session = sid ? deps.sessionContext(sid) : null
    const peer = String(session?.peerKey ?? '')
    if (!peer) throw new Error('当前会话不是 Signal 会话，无法确定发送对象')

    const result = await sendMediaFile({
      rpc: currentRpc(),
      peer,
      filePath,
      caption: String(args?.caption ?? ''),
      maxFileMB: maxMB,
      timeoutMs: SEND_TIMEOUT_MS,
    })
    return { status: 'ok', sent: true, name: result.name, size: result.size }
  }

  // ── unlink ──

  /** Removes local account data: the phone keeps its (now stale) device entry. */
  async function logout() {
    stopPair()
    stopDaemon()
    daemonGaveUp = false
    daemonRestarts = 0
    deleteConfigDir(deps.dataRoot, store.runtimeEnv())
    try {
      deps.clearSessionContexts({ channel, botId: BOT_ID })
    } catch (e) {
      warnOnce('clear-sessions', `clearSessionContexts failed: ${truncateReason(e)}`)
    }
    inbound._resetDrainCooldown()
    // The delivered ids belonged to the sign-in that no longer exists: drop the
    // file too, or a re-pair in the same process would replay nothing at all.
    try {
      rmSync(join(store.dataDir, 'delivered.json'), { force: true })
    } catch {
      /* best-effort */
    }
    store.resetDelivered()
    store.writeState({ pair: null, lastError: '', lastErrorAt: 0, lastInboundAt: 0, rateLimitedUntil: 0, progress: null })
    store.writeConfig({ account: '' })
    log(`已清除本地账号数据（请在手机 Signal 的已连接设备里移除 ${LINK_DEVICE_NAME}）`)
    return status()
  }

  // ── PORT A services ──

  const services = {
    status: () => status(),
    globalGet: () => ({ ...readConfig() }),
    config: () => ({ ...readConfig() }),
    globalSet: async (args) => {
      const patch = args && typeof args === 'object' ? args.patch || args : {}
      const clean = {}
      for (const key of CONFIG_KEYS) {
        if (key in patch) clean[key] = patch[key]
      }
      if (Object.keys(clean).length > 0) store.writeConfig(clean)
      await sync()
      return status()
    },
    botsAllowPeer: async (args) => {
      const state = store.readState()
      const peer = String(args?.peer || state.lastDenied?.id || '').trim()
      if (peer) {
        const cfg = store.readConfig()
        const list = parseAllowlist(cfg.allowedUserIds)
        if (!list.includes(peer)) list.push(peer)
        store.writeConfig({ allowedUserIds: list.join('\n') })
        store.writeState({ lastDenied: null })
      }
      return { ok: true, status: status() }
    },
    botsList: () => ({ bots: [virtualBot(readConfig(), store.readState())] }),
    botsSetEnabled: async (args) => {
      const a = args && typeof args === 'object' ? args : {}
      store.writeConfig({ enabled: a.enabled === true })
      await sync()
      return status()
    },
    pairStart: () => pairStart().then(() => status()),
    pairCancel: () => pairCancel(),
    logout: () => logout(),
    runtimeInstall: (args) => {
      // Fire-and-forget: the caller polls `status` for progress. With an account
      // already on file the daemon starts as soon as the runtime is usable.
      void ensureRuntime({ force: args?.force === true })
        .then(() => startDaemon())
        .catch(() => {})
      return status()
    },
    runtimeDelete: () => {
      stopDaemon()
      const res = deleteRuntime(deps.dataRoot, store.runtimeEnv())
      return { ...res, status: status() }
    },
    sync: () => sync(),
    // On-demand flush of this channel's own outbox (pack-core onboarding spool).
    // No daemon yet → the entry stays queued and the drain timer picks it up.
    drainOutbox: () => (daemonRunning() ? inbound.drain() : undefined),
  }

  function service(method, args) {
    const fn = services[String(method)]
    if (typeof fn !== 'function') throw new Error(`signal: unknown channel method: ${String(method)}`)
    return fn(args)
  }

  return {
    start: () => sync(),
    stop: () => {
      stopPair()
      stopDaemon()
    },
    status,
    service,
    agentIdForBot: (botId) => deps.resolveAgentForBot(channel, botId)?.id || null,
    hooks: createHooks({
      dataDir: store.dataDir,
      readPackConfig: () => deps.readConfig(),
      readChannelConfig: () => store.readConfig(),
      log: (line) => log(line),
    }),
    tools: {
      'send-file': (args, ctx) => sendFileTool(args, ctx),
    },
  }
}

export { BOT_ID, DEFAULTS, CONFIG_KEYS }
