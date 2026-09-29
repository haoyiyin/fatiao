// signal/backend.js — Signal channel pack backend (main process).
//
// Pure ESM, node builtins only, no top-level await, no npm dependencies.
// Loaded by the host's pluginRuntime.loadPackBackend via pathToFileURL, which
// calls register(bridge) once per (re)load; the host re-applies setDataRoot
// after every reload, so this module state is rebuilt per load.
//
// Responsibilities (the ONLY component that owns the signal-cli process):
//   1. setDataRoot service                  — module state + daemon start
//   2. status / config / persona services   — renderer PORT A
//   3. runtime (JRE + signal-cli) lifecycle — download / delete / progress
//   4. device-link pairing                  — startLink → QR → finishLink
//   5. daemon lifecycle + `receive` handoff — inbound.js does the rest
//   6. send-file native tool                — outbound media for the agent
//
// Why the extension spools instead of sending: signal-cli takes an exclusive
// lock on the account directory, so exactly one process may hold a session. The
// pi-extension (which may run in the sandbox worker) therefore appends its reply
// to data/outbox.json and inbound.js delivers it — see pi-extension.js.

import { existsSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { basename, isAbsolute, join, resolve, sep } from 'node:path'

import { LINK_DEVICE_NAME, SLUG } from './protocol.js'
import { startRpc } from './jsonrpc.js'
import { qrMatrixText } from './qr.js'
import {
  buildArgs,
  deleteConfigDir,
  deleteRuntime,
  installRuntime,
  resolveRuntime,
  runtimeState,
  totalDownloadBytes,
} from './runtime.js'
import { clearAllSessions, readSession } from './sessionmap.js'
import { sendMediaFile } from './outbound.js'
import { createInbound } from './inbound.js'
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

// ── module state ──
// Generation counters guard every async flow: a reload / disable / new pairing
// bumps the generation and the old flow then exits instead of racing the new one.

let BRIDGE = null
let STORE = null
let INBOUND = null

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
  console.warn(`[${SLUG}] ${message}`)
}

function log(line) {
  console.log(`[${SLUG}] ${line}`)
}

function requireRoot() {
  if (!STORE) throw new Error(`${SLUG}: dataRoot not initialized`)
  return STORE
}

function hostCall(name, args) {
  if (!BRIDGE || !BRIDGE.host || typeof BRIDGE.host.call !== 'function') {
    return Promise.reject(new Error(`${SLUG}: host bridge unavailable`))
  }
  return Promise.resolve(BRIDGE.host.call(name, args))
}

function store() {
  if (!STORE) throw new Error(`${SLUG}: dataRoot not initialized`)
  return STORE
}

/** Config read that tolerates a missing store (early status calls). */
function readConfig() {
  if (!STORE) return { ...DEFAULTS }
  return STORE.readConfig()
}

function resolvedRuntime() {
  return resolveRuntime(store().root, store().runtimeEnv())
}

function maskAccount(account) {
  const s = String(account || '')
  if (s.length <= 5) return s ? '***' : ''
  return `${s.slice(0, 3)}***${s.slice(-2)}`
}

function recordError(err) {
  if (STORE) STORE.recordError(err)
  else console.warn(`[${SLUG}] ${truncateReason(err)}`)
}

// ── RPC sessions ──

function rpcLog(line) {
  console.log(`[${SLUG}] ${line}`)
}

/** Spawns one signal-cli JSON-RPC session. `account` empty = multi-account mode. */
function spawnRpc({ account, onNotification, onExit }) {
  const env = store().runtimeEnv()
  const rt = resolveRuntime(store().root, env)
  if (!rt.ready) {
    const err = new Error('运行环境未就绪（缺少 Java 或 signal-cli）')
    err.code = 'E_RUNTIME_MISSING'
    throw err
  }
  log(`spawn: ${basename(rt.java)} ${account ? `-a ${maskAccount(account)} ` : ''}jsonRpc`)
  const args = buildArgs({ runtime: rt, account })
  return startRpc({ command: rt.java, args, env, onNotification, onExit, log: rpcLog })
}

// ── pairing (device link) ──
// Linking uses signal-cli's multi-account seat (no `-a`): startLink/finishLink are
// only offered there (man/signal-cli-jsonrpc.5.adoc, "Multi-account mode"). Once
// the account exists the daemon restarts in single-account mode.

function pairing() {
  return Boolean(pairProc)
}

function pairInfo() {
  const p = pairProc || store()?.readState().pair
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
  if (STORE) STORE.writeState({ pair: null })
  if (p?.rpc) {
    try {
      p.rpc.kill()
    } catch {
      /* already gone */
    }
  }
}

/**
 * Config patch applied after a successful link (pure — unit-tested).
 * The allowlist is deliberately NOT touched: Signal tells us nothing about who
 * may talk to this account, and inventing an entry would silently widen access.
 */
export function pairingPatch(cfg, account) {
  const patch = {}
  const acc = String(account ?? '').trim()
  if (acc && acc !== cfg.account) patch.account = acc
  if (cfg.enabled !== true) patch.enabled = true
  return patch
}

async function ensureRuntime({ force = false } = {}) {
  if (runtimeInstall) return runtimeInstall
  runtimeInstall = (async () => {
    try {
      store().writeState({ progress: { phase: 'downloading', label: 'runtime', percent: 0 } })
      const res = await installRuntime({
        dataRoot: store().root,
        env: store().runtimeEnv(),
        force,
        onProgress: (p) => store().writeState({ progress: p }),
      })
      store().writeState({ progress: null, lastError: '', lastErrorAt: 0 })
      return res
    } catch (e) {
      store().writeState({ progress: null })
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
    if (Object.keys(patch).length > 0) await STORE.persistConfig(patch)
    if (gen !== pairGen) return
    stopPair()
    STORE.writeState({ lastError: '', lastErrorAt: 0 })
    log(`已关联账号 ${maskAccount(account)}`)
    await startDaemon()
  } catch (e) {
    if (gen !== pairGen) return
    stopPair()
    recordError(e)
  }
}

async function pairStart() {
  requireRoot()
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
    pairProc = { rpc, ...info }
    STORE.writeState({ pair: info })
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
    if (!INBOUND || INBOUND.pendingCount() === 0) return
    void INBOUND.drain().catch(() => {})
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
    STORE?.writeState({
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
  if (!STORE) return status()
  const cfg = readConfig()
  if (!cfg.enabled || !cfg.account) return status()
  if (daemonRunning()) return status()
  if (!resolvedRuntime().ready) return status()

  store().loadDelivered()
  const gen = ++daemonGen
  let rpc
  try {
    rpc = spawnRpc({
      account: cfg.account,
      onNotification: (msg) => INBOUND?.handleNotification(msg),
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
    store().clearStaleError()
    log(`daemon ready (account ${maskAccount(cfg.account)})`)
    // Anything the extension spooled while we were down goes out now.
    void INBOUND?.drain().catch(() => {})
  })
  return status()
}

// ── status ──

function uiState(cfg, st) {
  if (!cfg.enabled) return 'disabled'
  if (!STORE) return 'logged-out'
  const rt = runtimeState(store().root, store().runtimeEnv())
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

function status() {
  const cfg = readConfig()
  const st = STORE ? STORE.readState() : { lastError: '', lastErrorAt: 0, lastInboundAt: 0, pair: null, progress: null }
  const rt = STORE ? runtimeState(STORE.root, STORE.runtimeEnv()) : { supported: false, ready: false }
  const entries = String(cfg.allowedUserIds || '')
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  return {
    slug: SLUG,
    state: uiState(cfg, st),
    enabled: cfg.enabled,
    account: cfg.account,
    maskedAccount: maskAccount(cfg.account),
    connected: daemonRunning(),
    pairing: pairInfo(),
    allowlistCount: entries.length,
    needsAllowlist: cfg.dmPolicy === 'allowlist' && entries.length === 0,
    peerCount: STORE && cfg.account ? peerCount() : 0,
    outboxPending: INBOUND ? INBOUND.pendingCount() : 0,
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
  }
}

function peerCount() {
  try {
    const dir = join(store().dataDir(), 'sessions')
    if (!existsSync(dir)) return 0
    // Cheap: count the peer map files without parsing them.
    return readdirSync(dir).filter((n) => n.endsWith('.json')).length
  } catch {
    return 0
  }
}

async function sync() {
  const cfg = readConfig()
  if (!cfg.enabled || !cfg.account) {
    stopPair()
    stopDaemon()
    return status()
  }
  if (!daemonRunning()) await startDaemon()
  return status()
}

// ── send-file native tool ──

async function sendFileTool(args, ctx) {
  requireRoot()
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
  const real = realpathSync(filePath)
  let deniedRoot = resolve(store().root, 'agent')
  try {
    deniedRoot = realpathSync(deniedRoot)
  } catch {
    /* not created yet */
  }
  const prefix = deniedRoot.endsWith(sep) ? deniedRoot : deniedRoot + sep
  if (real === deniedRoot || real.startsWith(prefix)) {
    throw new Error('拒绝发送 dataRoot/agent 下的文件（可能包含密钥）')
  }

  // Peer resolution is run-scoped: guessing "the most recent session" would send
  // a file produced for peer A to peer B, so a missing ctx fails closed.
  const sid = String(ctx?.sessionId ?? args?.sessionId ?? '')
  const session = sid ? readSessionRecord(sid) : null
  const peer = String(session?.peerId ?? '')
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

function readSessionRecord(sessionId) {
  // Read through sessionmap so the on-disk layout stays in one place.
  return readSession(store().dataDir(), sessionId)
}

// ── unlink ──

/** Removes local account data: the phone keeps its (now stale) device entry. */
async function logout() {
  stopPair()
  stopDaemon()
  daemonGaveUp = false
  daemonRestarts = 0
  deleteConfigDir(store().root, store().runtimeEnv())
  clearAllSessions(store().dataDir())
  try {
    rmSync(join(store().dataDir(), 'delivered.json'), { force: true })
  } catch {
    /* best-effort */
  }
  INBOUND?._resetDrainCooldown()
  STORE.resetDelivered()
  STORE.writeState({ pair: null, lastError: '', lastErrorAt: 0, lastInboundAt: 0, rateLimitedUntil: 0, progress: null })
  await STORE.persistConfig({ account: '' })
  log(`已清除本地账号数据（请在手机 Signal 的已连接设备里移除 ${LINK_DEVICE_NAME}）`)
  return status()
}

// ── register ──

function buildStore(root) {
  return createStore({
    dataRoot: root,
    hostCall,
    warn: warnOnce,
  })
}

function buildInbound() {
  return createInbound({
    store: STORE,
    hostCall,
    getRpc: currentRpc,
    warn: warnOnce,
    recordError,
    log: (line) => log(line),
  })
}

export function register(bridge) {
  BRIDGE = bridge
  const envRoot = String(process.env['FATIAO_DATA_ROOT'] ?? '').trim()
  const root = envRoot || (bridge && typeof bridge.dataRoot === 'string' ? bridge.dataRoot : '')
  if (root) {
    STORE = buildStore(root)
    INBOUND = buildInbound()
  }

  bridge.registerService('status', () => status())
  bridge.registerService('config', () => readConfig())
  bridge.registerService('personaGet', () => ({ text: readConfig().persona }))
  bridge.registerService('personaSet', async (args) => {
    const text = String(args?.text ?? '').slice(0, 20_000)
    await STORE.persistConfig({ persona: text })
    return { text: readConfig().persona }
  })
  bridge.registerService('runtimeInstall', async (args) => {
    requireRoot()
    // Fire-and-forget: the caller polls `status` for progress. With an account
    // already on file the daemon starts as soon as the runtime is usable.
    void ensureRuntime({ force: args?.force === true })
      .then(() => startDaemon())
      .catch(() => {})
    return status()
  })
  bridge.registerService('runtimeDelete', () => {
    requireRoot()
    stopDaemon()
    const res = deleteRuntime(STORE.root, STORE.runtimeEnv())
    return { ...res, status: status() }
  })
  bridge.registerService('pairStart', () => pairStart().then(() => status()))
  bridge.registerService('pairCancel', () => pairCancel())
  bridge.registerService('logout', () => logout())
  bridge.registerService('sync', () => sync())
  bridge.registerService('setDataRoot', async (args) => {
    const next = args && typeof args.root === 'string' ? args.root.trim() : ''
    if (next) {
      STORE = buildStore(next)
      INBOUND = buildInbound()
    }
    if (STORE) await startDaemon().catch((e) => recordError(e))
    return { ok: true }
  })

  bridge.registerTool('send-file', sendFileTool)

  if (typeof bridge.onAgentSettled === 'function') {
    // Works for in-process runs; a sandboxed run's settled hook fires in the
    // worker, where the daemon is unreachable — the drain timer covers that path.
    bridge.onAgentSettled(() => {
      void INBOUND?.drain().catch(() => {})
    })
  }

  if (typeof bridge.onLifecycle === 'function') {
    bridge.onLifecycle((event) => {
      const type = event && typeof event.type === 'string' ? event.type : ''
      if (type === 'app-ready' || type === 'plugin-enabled') {
        if (!STORE) return undefined
        return startDaemon().catch((e) => recordError(e))
      }
      if (type === 'before-quit' || type === 'plugin-disabled') {
        stopPair()
        stopDaemon()
        return undefined
      }
      return undefined
    })
  }

  return () => {
    stopPair()
    stopDaemon()
  }
}

export const BACKEND_TIMINGS = { PAIR_TTL_MS, DAEMON_PROBE_MS, DAEMON_RESTART_MAX, DRAIN_INTERVAL_MS, SEND_TIMEOUT_MS }
export { DEFAULTS, CONFIG_KEYS }
