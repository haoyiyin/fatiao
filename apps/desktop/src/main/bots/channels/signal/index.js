// channels/signal/index.js — Signal channel adapter for the agents pack.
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
// MULTI-ACCOUNT (frozen):
//   * ONE signal-cli `jsonRpc` child for the whole channel, launched without
//     `-a` (multi-account mode) against the single `--data-dir` — its exclusive
//     lock is unchanged. Per-account enable/disable is enforced at the app layer
//     (routing / refusing), never by spawning a daemon per account.
//   * accounts live in data/channels/signal/bots.json (bots.js); account-private
//     state under data/channels/signal/accounts/<botId>/ (store.js).
//   * inbound is routed by the notification's `account`; outbound always names
//     the sender `account`. The legacy linked account keeps the id `default`.
//
// Responsibilities (the ONLY owner of the signal-cli process):
//   1. start()/stop()           — daemon lifecycle + outbox drain timer
//   2. status() / service(…)    — PORT A surface for the pack UI
//   3. device-link pairing      — per account: startLink → QR matrix → finishLink
//   4. inbound handoff          — daemon `receive` → inbound.js → deps.runAgent
//   5. runtime (JRE + signal-cli) install/delete services
//   6. send-file tool           — outbound media for the current chat
//
// Outbound replies during a run are NOT sent here: hooks.js spools them into
// data/outbox.json (signal-cli locks the account dir, so the extension must
// never hold a second session) and this runtime's drain delivers them.

import { rmSync, statSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'

import { BOT_ID, CHANNEL, createInbound } from './inbound.js'
import { CHANNEL_APPENDIX, createHooks } from './hooks.js'
import { LINK_DEVICE_NAME, parseAllowlist } from './protocol.js'
import { startRpc } from './jsonrpc.js'
import { qrMatrixText } from '../qr.js'
import {
  buildArgs,
  deleteRuntime,
  installRuntime,
  resolveRuntime,
  runtimeState,
  totalDownloadBytes,
} from './runtime.js'
import { isDeniedSendPath, sendMediaFile } from './outbound.js'
import { ACCOUNT_CONFIG_KEYS, CONFIG_KEYS, DEFAULTS, createStore, truncateReason } from './store.js'
import { readOutbox } from './outbox.js'
import {
  MAX_BOTS,
  addBot,
  getBot,
  getBotByAccount,
  listBots as listBotsOnDisk,
  maskPhone,
  removeBot,
  setBotAccount,
  setBotEnabled,
} from './bots.js'

/** The linking URI is short-lived; signal-cli refuses a stale one on its own. */
const PAIR_TTL_MS = 180_000
/** How long a resolved pairing (adopted id) stays visible in `status.pairing`. */
const PAIR_RESOLUTION_TTL_MS = 120_000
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
export const caps = { bots: true, pair: true, brands: false, multiAccount: true }
export const promptAppendix = CHANNEL_APPENDIX

function maskPeer(peer) {
  const s = String(peer || '')
  if (s.length <= 6) return s
  return `${s.slice(0, 3)}***${s.slice(-3)}`
}

const maskAccount = maskPhone

export function createRuntime(deps) {
  const channel = id
  const store = createStore({
    dataDir: deps.dataDir(channel),
    warn: (line) => warnOnce('store', line),
    // A denied sender is remembered on the ACCOUNT state so the page can offer
    // 「允许 TA」, and the drop lands in the diagnostics ring with a short code.
    onDenied: (info) => {
      const botId = String(info?.botId || '').trim()
      const peer = String(info?.peerKey || '').trim() || 'unknown'
      if (botId) {
        try {
          store.writeAccountState(botId, { lastDenied: { id: peer, at: Date.now() } })
        } catch (e) {
          warnOnce('denied', `could not record the denied sender: ${e instanceof Error ? e.message : String(e)}`)
        }
      }
      deps.onInbound?.({ channel, kind: 'dropped', reason: 'not-allowed', detail: `sender ${peer} is not in the allowlist`, botId: botId || BOT_ID, at: Date.now() })
    },
  })

  function listBots() {
    try {
      return listBotsOnDisk(store.dataDir)
    } catch (e) {
      warnOnce('bots-read', `bots.json read failed: ${truncateReason(e)}`)
      return []
    }
  }

  function botById(botId) {
    return getBot(store.dataDir, botId)
  }

  /** Records that carry a linked phone number (the daemon serves these). */
  function botsWithAccount() {
    return listBots().filter((b) => b.hasAccount && b.account)
  }

  // ── per-runtime state ──
  // Generation counters guard every async flow: a reload / stop / new pairing
  // bumps the generation and the old flow then exits instead of racing the new one.

  let pairGen = 0
  /** botId -> { rpc, uri, qr, startedAt, expiresAt } — pairing state is per account. */
  const pairSessions = new Map()
  /** The bot currently holding the single pairing process (signal-cli's lock). */
  let activePairBotId = null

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

  /**
   * Spawns one signal-cli JSON-RPC session in MULTI-ACCOUNT mode (never `-a`):
   * the single process serves every account in the channel data dir.
   */
  function spawnRpc({ onNotification, onExit }) {
    const env = store.runtimeEnv()
    const rt = resolveRuntime(deps.dataRoot, env)
    if (!rt.ready) {
      const err = new Error('运行环境未就绪（缺少 Java 或 signal-cli）')
      err.code = 'E_RUNTIME_MISSING'
      throw err
    }
    log('spawn: signal-cli jsonRpc (multi-account, no -a)')
    const args = buildArgs({ runtime: rt })
    return startRpc({ command: rt.java, args, env, onNotification, onExit, log })
  }

  // ── pairing (device link, per account) ──
  // Linking uses signal-cli's multi-account seat (no `-a`): startLink/finishLink
  // are only offered there (man/signal-cli-jsonrpc.5.adoc, "Multi-account mode").
  // Pairing state is kept PER DRAFT BOT so one account's link can never clobber
  // another's record or QR. The process itself is shared (exclusive lock): a
  // second link while one is pending is refused instead of stealing the slot.

  function pairInfo(botId) {
    const id = String(botId || '')
    const p = (id && pairSessions.get(id)) || (id ? store.readAccountState(id).pair : null)
    if (!p) return null
    return {
      botId: id,
      uri: typeof p.uri === 'string' ? p.uri : '',
      qr: p.qr && typeof p.qr === 'object' ? p.qr : null,
      startedAt: Number(p.startedAt) || 0,
      expiresAt: Number(p.expiresAt) || 0,
    }
  }

  function activePairInfo() {
    return activePairBotId ? pairInfo(activePairBotId) : null
  }

  function killPairProcess(botId) {
    const session = pairSessions.get(String(botId))
    if (session?.rpc) {
      try {
        session.rpc.kill()
      } catch {
        /* already gone */
      }
    }
  }

  function cancelPair(botId) {
    const id = String(botId || '')
    if (!id) return
    pairGen++
    const session = pairSessions.get(id)
    pairSessions.delete(id)
    if (activePairBotId === id) activePairBotId = null
    if (session?.rpc) {
      try {
        session.rpc.kill()
      } catch {
        /* already gone */
      }
    }
    store.writeAccountState(id, { pair: null })
  }

  /** Last resolved pairing (draft id → the account record that actually owns it). */
  let pairResolution = null

  /**
   * Retires ONE draft account record: kills its link process/state, drops the
   * record and deletes its private store dir + session contexts. Used by
   * cancellation (an unlinked draft leaving nothing behind) and by an adopted
   * link (the phone already belongs to an existing record).
   */
  function retireDraftBot(botId) {
    const id = String(botId || '')
    if (!id) return
    const session = pairSessions.get(id)
    pairSessions.delete(id)
    if (activePairBotId === id) activePairBotId = null
    if (session?.rpc) {
      try {
        session.rpc.kill()
      } catch {
        /* already gone */
      }
    }
    try {
      removeBot(store.dataDir, id)
    } catch (e) {
      if (e?.code !== 'E_BOT_NOT_FOUND') warnOnce(`retire-record:${id}`, `removing the draft ${id} failed: ${truncateReason(e)}`)
    }
    try {
      rmSync(join(store.dataDir, 'accounts', id), { recursive: true, force: true })
    } catch {
      /* best-effort */
    }
    try {
      deps.clearSessionContexts({ channel, botId: id })
    } catch {
      /* best-effort */
    }
    store.resetDelivered(id)
    inbound._resetDrainCooldown?.()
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
        deps.notifyChange?.({ channel, kind: 'runtime' })
        return res
      } catch (e) {
        store.writeState({ progress: null })
        recordError(e)
        deps.notifyChange?.({ channel, kind: 'runtime' })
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
      return numbers.length === 1 ? numbers[0] : ''
    } catch {
      return ''
    }
  }

  async function finishLinkFlow(gen, botId, uri) {
    const rpc = pairSessions.get(botId)?.rpc
    if (!rpc) return
    try {
      // Blocks until the phone confirms or signal-cli gives up.
      const res = await rpc.request(
        'finishLink',
        { deviceLinkUri: uri, deviceName: LINK_DEVICE_NAME },
        { timeoutMs: PAIR_TTL_MS + 30_000 },
      )
      if (gen !== pairGen) return
      // A numberless account links to an ACI (man page: `finishLink` may return
      // a null `number`); the ACI is still a valid `account` for signal-cli.
      const account = String(res?.number ?? '') || String(res?.aci ?? '') || (await accountFromList(rpc))
      if (gen !== pairGen) return
      if (!account) throw new Error('已关联但未取得账号标识')
      // DEDUPE BY PHONE NUMBER (frozen): this account may already own a record
      // (linked by an older agent). Never register a second record — adopt the
      // EXISTING id and retire the draft; the create flow then binds that id and
      // the account MOVES off its previous agent (old agent goes offline).
      const existing = getBotByAccount(store.dataDir, account)
      if (existing && existing.id !== botId) {
        killPairProcess(botId)
        pairSessions.delete(botId)
        activePairBotId = null
        setBotEnabled(store.dataDir, existing.id, true)
        store.writeAccountState(existing.id, { pair: null, lastError: '', lastErrorAt: 0 })
        store.loadDelivered(existing.id)
        retireDraftBot(botId)
        pairResolution = { draftId: botId, botId: existing.id, adopted: true, at: Date.now() }
        log(`已关联账号 ${maskAccount(account)}（并入既有记录 ${existing.id}）`)
        if (!store.readConfig().enabled) store.writeConfig({ enabled: true })
        deps.notifyChange?.({ channel, kind: 'paired', botId: existing.id })
        await startDaemon()
        return
      }
      setBotAccount(store.dataDir, botId, account)
      store.writeAccountState(botId, { pair: null, lastError: '', lastErrorAt: 0 })
      log(`已关联账号 ${maskAccount(account)}（${botId}）`)
      killPairProcess(botId)
      pairSessions.delete(botId)
      activePairBotId = null
      if (!store.readConfig().enabled) store.writeConfig({ enabled: true })
      deps.notifyChange?.({ channel, kind: 'paired', botId })
      await startDaemon()
    } catch (e) {
      if (gen !== pairGen) return
      cancelPair(botId)
      store.recordAccountError(botId, e)
      // The draft record survives a failed link (a later pairStart retries it),
      // and the shared daemon is restored for the other accounts.
      await startDaemon().catch(() => {})
    }
  }

  async function pairStart(args) {
    const a = args && typeof args === 'object' ? args : {}
    const botId = String(a.botId || a.id || '').trim()
    if (!botId) {
      const err = new Error('缺少 botId')
      err.code = 'E_BOT_ID'
      throw err
    }
    const bot = botById(botId)
    if (!bot) {
      const err = new Error(`账号不存在：${botId}`)
      err.code = 'E_BOT_NOT_FOUND'
      throw err
    }
    // Idempotent for the same draft; refuse (never steal) another draft's slot.
    if (pairSessions.has(botId) && pairSessions.get(botId).rpc?.alive !== false) return pairInfo(botId)
    if (activePairBotId && activePairBotId !== botId && pairSessions.get(activePairBotId)?.rpc?.alive !== false) {
      const err = new Error('已有一个账号正在配对，请先完成或取消它')
      err.code = 'E_PAIR_BUSY'
      throw err
    }
    // signal-cli takes an exclusive lock on the account directory, so a running
    // daemon would make the pairing attempt fail with a confusing error.
    stopDaemon()
    // The runtime may still be missing: install first (the UI polls `status` for
    // the progress) because pairing is impossible without signal-cli.
    if (!resolvedRuntime().ready) await ensureRuntime()
    const gen = ++pairGen
    let rpc
    try {
      rpc = spawnRpc({ onNotification: () => {}, onExit: (info) => onPairExit(gen, info) })
    } catch (e) {
      store.recordAccountError(botId, e)
      throw e
    }
    pairSessions.set(botId, { rpc, uri: '', qr: null, startedAt: Date.now(), expiresAt: 0 })
    activePairBotId = botId
    try {
      const res = await rpc.request('startLink', {}, { timeoutMs: 30_000 })
      if (gen !== pairGen) return pairInfo(botId)
      const uri = typeof res?.deviceLinkUri === 'string' ? res.deviceLinkUri : ''
      if (!uri) throw new Error('signal-cli 未返回配对链接')
      const info = { uri, qr: qrMatrixText(uri), startedAt: Date.now(), expiresAt: Date.now() + PAIR_TTL_MS }
      // The wire carries the compact matrix only; the renderer draws the QR.
      pairSessions.set(botId, { rpc, ...info })
      store.writeAccountState(botId, { pair: info })
      void finishLinkFlow(gen, botId, uri)
      return pairInfo(botId)
    } catch (e) {
      cancelPair(botId)
      store.recordAccountError(botId, e)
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

  async function pairCancel(args) {
    const a = args && typeof args === 'object' ? args : {}
    const botId = String(a.botId || a.id || activePairBotId || '').trim()
    if (botId) {
      cancelPair(botId)
      // CANCEL CLEANUP (frozen): a cancelled pairing must leave NOTHING behind.
      // An UNLINKED draft (hasAccount false) is removed — record + its private
      // store dir + session contexts. A LINKED account keeps its record and
      // credential: cancelling a re-link is not a delete.
      const bot = botById(botId)
      if (a.keepDraft !== true && bot && bot.hasAccount !== true) {
        retireDraftBot(botId)
        log(`已取消配对并清除草稿 ${botId}`)
      }
    }
    // The daemon was stopped to take the lock: bring it back for the accounts
    // that are still linked (no accounts ⇒ startDaemon is a no-op).
    await startDaemon().catch(() => {})
    return status()
  }

  /** The resolved pairing target, live or recently confirmed (adopted id wins). */
  function recentPairResolution() {
    if (!pairResolution) return null
    if (Date.now() - pairResolution.at >= PAIR_RESOLUTION_TTL_MS) return null
    return { ...pairResolution, status: 'confirmed' }
  }

  // ── daemon lifecycle (ONE shared process) ──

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

  /** The daemon runs while the channel is on AND at least one account is linked. */
  function shouldRunDaemon() {
    return enabledNow() && botsWithAccount().length > 0
  }

  async function startDaemon() {
    if (!shouldRunDaemon()) return status()
    if (daemonRunning()) return status()
    if (!resolvedRuntime().ready) return status()

    for (const bot of botsWithAccount()) store.loadDelivered(bot.id)
    const gen = ++daemonGen
    let rpc
    try {
      rpc = spawnRpc({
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
      log(`daemon ready (${botsWithAccount().length} account(s))`)
      // Anything the extension spooled while we were down goes out now.
      void inbound.drain().catch(() => {})
    })
    return status()
  }

  async function restartDaemon() {
    stopDaemon()
    return startDaemon()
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

  function uiStateForBot(bot, st) {
    const cfg = readConfig()
    if (!cfg.enabled) return 'disabled'
    if (deps.readConfig()?.enabled === false) return 'disabled'
    if (!bot.enabled) return 'disabled'
    const rt = runtimeState(deps.dataRoot, store.runtimeEnv())
    if (!rt.supported) return 'unsupported'
    if (st.progress) return 'downloading'
    if (pairSessions.has(bot.id)) return 'waiting-link'
    if (!rt.ready) return 'need-runtime'
    if (!bot.hasAccount) return 'logged-out'
    if (daemonGaveUp) return 'error'
    if (daemonRunning()) return 'connected'
    return 'starting'
  }

  function channelState() {
    const cfg = readConfig()
    const st = store.readState()
    if (!cfg.enabled || deps.readConfig()?.enabled === false) return 'disabled'
    const rt = runtimeState(deps.dataRoot, store.runtimeEnv())
    if (!rt.supported) return 'unsupported'
    if (st.progress) return 'downloading'
    if (activePairBotId) return 'waiting-link'
    if (!rt.ready) return 'need-runtime'
    if (botsWithAccount().length === 0) return 'logged-out'
    if (daemonGaveUp) return 'error'
    if (daemonRunning()) return 'connected'
    return 'starting'
  }

  function peerCount(botId) {
    try {
      return deps.sessionCount(channel, botId)
    } catch {
      return 0
    }
  }

  function outboxCountFor(botId) {
    try {
      return readOutbox(store.dataDir).filter((e) => String(e.botId || '') === String(botId)).length
    } catch {
      return 0
    }
  }

  function botStatus(bot, index) {
    const st = store.readAccountState(bot.id)
    const accCfg = store.readAccountConfig(bot.id)
    const agent = deps.resolveAgentForBot(channel, bot.id)
    return {
      id: bot.id,
      label: bot.label || maskAccount(bot.account) || `账号 ${index + 1}`,
      enabled: bot.enabled,
      agentId: agent?.id || null,
      state: uiStateForBot(bot, st),
      running: daemonRunning() && bot.hasAccount,
      connected: daemonRunning() && bot.hasAccount,
      queue: outboxCountFor(bot.id),
      peerCount: bot.hasAccount ? peerCount(bot.id) : 0,
      phone: maskAccount(bot.account),
      maskedAccount: maskAccount(bot.account),
      hasAccount: bot.hasAccount,
      hasToken: bot.hasAccount,
      createdAt: bot.createdAt,
      lastError: st.lastError,
      lastErrorAt: st.lastErrorAt,
      lastInboundAt: st.lastInboundAt,
      rateLimitedUntil: st.rateLimitedUntil,
      pausedUntil: st.pausedUntil,
      denied: st.lastDenied || null,
      deniedPreview: st.lastDenied ? maskPeer(st.lastDenied.id) : '',
      dmPolicy: accCfg.dmPolicy,
      allowedUserIds: parseAllowlist(accCfg.allowedUserIds),
    }
  }

  function status() {
    const cfg = readConfig()
    const st = store.readState()
    const rt = runtimeState(deps.dataRoot, store.runtimeEnv())
    const bots = listBots()
    const rows = bots.map((bot, i) => botStatus(bot, i))
    const accountStates = bots.map((bot) => store.readAccountState(bot.id))
    const primary = bots.find((b) => b.id === BOT_ID) || bots[0] || null
    const allowlists = bots.map((bot) => store.readAccountConfig(bot.id))
    const allowlistCount = allowlists.reduce((n, c) => n + parseAllowlist(c.allowedUserIds).length, 0)
    const needsAllowlist = bots.some((bot, i) => allowlists[i].dmPolicy === 'allowlist' && parseAllowlist(allowlists[i].allowedUserIds).length === 0)
    const pairing = activePairInfo() || recentPairResolution()
    return {
      slug: channel,
      label: label.zh,
      state: channelState(),
      enabled: cfg.enabled && deps.readConfig()?.enabled !== false,
      connected: daemonRunning(),
      running: daemonRunning(),
      pausedUntil: accountStates.reduce((n, s) => Math.max(n, Number(s.pausedUntil) || 0), 0),
      lastError: st.lastError,
      lastErrorAt: st.lastErrorAt,
      lastInboundAt: accountStates.reduce((n, s) => Math.max(n, Number(s.lastInboundAt) || 0), 0),
      account: primary?.account || '',
      maskedAccount: primary ? maskAccount(primary.account) : '',
      pairing,
      qr: pairing?.qr || null,
      allowlistCount,
      needsAllowlist,
      peerCount: bots.reduce((n, bot) => n + (bot.hasAccount ? peerCount(bot.id) : 0), 0),
      outbox: inbound.pendingCount(),
      outboxPending: inbound.pendingCount(),
      rateLimitedUntil: accountStates.reduce((n, s) => Math.max(n, Number(s.rateLimitedUntil) || 0), 0),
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
      bots: rows,
      botCount: rows.length,
      maxBots: MAX_BOTS,
      totalPeers: bots.reduce((n, bot) => n + (bot.hasAccount ? peerCount(bot.id) : 0), 0),
      ranges: { chunkChars: [200, 2000], chunkDelayMs: [0, 60_000], maxFileMB: [1, 100] },
    }
  }

  // ── readiness / lifecycle ──

  /** Gateway + channel ON. */
  function enabledNow() {
    const cfg = readConfig()
    return deps.readConfig()?.enabled !== false && cfg.enabled === true
  }

  async function sync() {
    if (!shouldRunDaemon()) {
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

    // Peer AND account are run-scoped: guessing would send a file produced for
    // peer A to peer B, or through the wrong account.
    const sid = String(ctx?.sessionId ?? args?.sessionId ?? '')
    const session = sid ? deps.sessionContext(sid) : null
    const peer = String(session?.peerKey ?? '')
    if (!peer) throw new Error('当前会话不是 Signal 会话，无法确定发送对象')
    const botId = String(session?.botId ?? '')
    const bot = botId ? botById(botId) : null
    if (!bot || !bot.hasAccount) throw new Error('当前会话的 Signal 账号已不可用')
    if (!bot.enabled) throw new Error('当前会话的 Signal 账号已停用')

    const filePath = String(args?.path ?? '').trim()
    if (!filePath) throw new Error('path is required')
    if (!isAbsolute(filePath)) throw new Error('path 必须是绝对路径')
    const st = statSync(filePath)
    if (!st.isFile()) throw new Error('path 不是文件')
    const maxMB = cfg.maxFileMB
    if (st.size > maxMB * 1024 * 1024) throw new Error(`文件超过 ${maxMB} MB 上限（${st.size} bytes）`)
    // Jail: never ship anything under agent / bots(channels, credentials).
    if (isDeniedSendPath(filePath, deps.dataRoot)) {
      throw new Error('拒绝发送包含密钥或渠道凭据目录下的文件')
    }

    const result = await sendMediaFile({
      rpc: currentRpc(),
      account: bot.account,
      peer,
      filePath,
      caption: String(args?.caption ?? ''),
      maxFileMB: maxMB,
      timeoutMs: SEND_TIMEOUT_MS,
    })
    return { status: 'ok', sent: true, name: result.name, size: result.size }
  }

  // ── unlink (one account) ──

  /**
   * Removes ONE account: the app record, its private state dir and the linked
   * device entry in signal-cli's store (best effort). Other accounts and the
   * shared daemon are untouched unless this was the last linked account.
   */
  async function logoutAccount(botId) {
    const id = String(botId || '').trim()
    if (!id) {
      const err = new Error('缺少 botId')
      err.code = 'E_BOT_ID'
      throw err
    }
    const bot = botById(id)
    if (pairSessions.has(id)) cancelPair(id)
    // Forget the account in signal-cli's own store so a re-link is clean. Best
    // effort: the shared daemon holds the lock but answers RPC.
    const live = currentRpc()
    if (bot?.hasAccount && live) {
      try {
        await live.request('deleteLocalAccountData', { account: bot.account }, { timeoutMs: 15_000 })
      } catch (e) {
        warnOnce(`unlink:${id}`, `signal-cli deleteLocalAccountData failed: ${truncateReason(e)}`)
      }
    }
    if (bot) {
      try {
        removeBot(store.dataDir, id)
      } catch (e) {
        warnOnce(`unlink-record:${id}`, `removing the account record failed: ${truncateReason(e)}`)
      }
    }
    try {
      rmSync(join(store.dataDir, 'accounts', id), { recursive: true, force: true })
    } catch {
      /* best-effort */
    }
    try {
      deps.clearSessionContexts({ channel, botId: id })
    } catch (e) {
      warnOnce('clear-sessions', `clearSessionContexts failed: ${truncateReason(e)}`)
    }
    store.resetDelivered(id)
    inbound._resetDrainCooldown()
    log(`已清除账号 ${id} 的本地数据（请在手机 Signal 的已连接设备里移除 ${LINK_DEVICE_NAME}）`)
    if (botsWithAccount().length === 0) stopDaemon()
    return status()
  }

  // ── PORT A services ──

  const services = {
    status: () => status(),
    globalGet: (args) => {
      const a = args && typeof args === 'object' ? args : {}
      const base = { ...readConfig() }
      const explicit = String(a.botId || a.id || '').trim()
      const bots = listBots()
      let botId = explicit
      if (!botId && bots.length === 1) botId = bots[0].id
      if (botId && botById(botId)) {
        const accCfg = store.readAccountConfig(botId)
        return { ...base, botId, dmPolicy: accCfg.dmPolicy, allowedUserIds: accCfg.allowedUserIds }
      }
      return base
    },
    config: () => ({ ...readConfig() }),
    globalSet: async (args) => {
      const a = args && typeof args === 'object' ? args : {}
      const patch = a.patch && typeof a.patch === 'object' ? a.patch : a
      const clean = {}
      for (const key of CONFIG_KEYS) {
        if (key in patch) clean[key] = patch[key]
      }
      if (Object.keys(clean).length > 0) store.writeConfig(clean)
      const accountPatch = {}
      for (const key of ACCOUNT_CONFIG_KEYS) {
        if (!(key in patch)) continue
        if (key === 'allowedUserIds') {
          const raw = patch.allowedUserIds
          accountPatch.allowedUserIds = Array.isArray(raw) ? raw.join('\n') : String(raw ?? '')
        } else {
          accountPatch[key] = patch[key] === 'open' ? 'open' : 'allowlist'
        }
      }
      if (Object.keys(accountPatch).length > 0) {
        const bots = listBots()
        let botId = String(a.botId || a.id || patch.botId || patch.id || '').trim()
        if (!botId && bots.length === 1) botId = bots[0].id
        if (botId && botById(botId)) store.writeAccountConfig(botId, accountPatch)
      }
      await sync()
      return status()
    },
    botsList: () => ({ bots: status().bots, botCount: status().bots.length, maxBots: MAX_BOTS }),
    botsAdd: async (args) => {
      const a = args && typeof args === 'object' ? args : {}
      const input = a.bot && typeof a.bot === 'object' ? { ...a.bot, ...a } : a
      const bot = addBot(store.dataDir, { label: input.label, account: input.account, enabled: false })
      // Binding only allocates the record: never download/start the runtime or
      // spawn a pairing process whose QR would be discarded.
      if (a.skipPair === true) return { ...status(), botId: bot.id }
      // Signal's botsAdd starts ONE link for the new draft and returns its QR.
      try {
        await pairStart({ botId: bot.id })
      } catch (e) {
        // The draft stays (enabled:false) so the user can retry later; the
        // reason is visible on the record.
        store.recordAccountError(bot.id, e)
      }
      return { ...status(), botId: bot.id }
    },
    botsRemove: async (args) => {
      const a = args && typeof args === 'object' ? args : {}
      return logoutAccount(a.botId || a.id)
    },
    botsSetEnabled: async (args) => {
      const a = args && typeof args === 'object' ? args : {}
      const botId = String(a.botId || a.id || '').trim()
      setBotEnabled(store.dataDir, botId, a.enabled === true)
      // The daemon is shared: an account toggle only changes routing. A sync
      // still makes sure it is up if this was the first enabled account.
      await sync()
      return status()
    },
    botsReconnect: async (args) => {
      const a = args && typeof args === 'object' ? args : {}
      const botId = String(a.botId || a.id || '').trim()
      if (botId && !botById(botId)) {
        const err = new Error(`账号不存在：${botId}`)
        err.code = 'E_BOT_NOT_FOUND'
        throw err
      }
      await restartDaemon()
      return status()
    },
    botsAllowPeer: async (args) => {
      const a = args && typeof args === 'object' ? args : {}
      const botId = String(a.botId || a.id || listBots()[0]?.id || '').trim()
      const bot = botId ? botById(botId) : null
      if (!bot) {
        const err = new Error(`账号不存在：${botId}`)
        err.code = 'E_BOT_NOT_FOUND'
        throw err
      }
      const st = store.readAccountState(botId)
      const peer = String(a.peer || st.lastDenied?.id || '').trim()
      if (peer) {
        const accCfg = store.readAccountConfig(botId)
        const list = parseAllowlist(accCfg.allowedUserIds)
        if (!list.includes(peer)) list.push(peer)
        store.writeAccountConfig(botId, { allowedUserIds: list.join('\n') })
        store.writeAccountState(botId, { lastDenied: null })
      }
      return { ok: true, botId, peer, status: status() }
    },
    allowlistText: async (args) => {
      const a = args && typeof args === 'object' ? args : {}
      const botId = String(a.botId || a.id || listBots()[0]?.id || '').trim()
      const cfg = store.readAccountConfig(botId)
      return { botId, text: cfg.allowedUserIds || '', dmPolicy: cfg.dmPolicy }
    },
    pairStart: (args) => pairStart(args).then(() => status()),
    pairCancel: (args) => pairCancel(args),
    /** The resolved pairing target (draft id vs the record that owns it). */
    pairingResult: () => activePairInfo() || recentPairResolution(),
    logout: async (args) => {
      const a = args && typeof args === 'object' ? args : {}
      const only = listBots()
      const botId = String(a.botId || a.id || (only.length === 1 ? only[0].id : '')).trim()
      return logoutAccount(botId)
    },
    runtimeInstall: (args) => {
      // Fire-and-forget: the caller polls `status` for progress. With an account
      // already on file the daemon starts as soon as the runtime is usable.
      void ensureRuntime({ force: args?.force === true })
        .then(() => startDaemon())
        .catch(() => {})
      return status()
    },
    runtimeDelete: () => {
      if (listBots().length > 0) {
        const err = new Error('仍有账号在线，先删除所有账号再删除运行环境')
        err.code = 'E_ACCOUNTS_EXIST'
        throw err
      }
      stopDaemon()
      const res = deleteRuntime(deps.dataRoot, store.runtimeEnv())
      return { ...res, status: status() }
    },
    sync: () => sync(),
    // On-demand flush of this channel's own outbox (replies spooled by hooks).
    // No daemon yet → the entry stays queued and the drain timer picks it up.
    drainOutbox: async () => {
      if (daemonRunning()) await inbound.drain().catch(() => {})
      return status()
    },
  }

  function service(method, args) {
    const fn = services[String(method)]
    if (typeof fn !== 'function') throw new Error(`signal: unknown channel method: ${String(method)}`)
    return fn(args)
  }

  return {
    start: () => sync(),
    stop: () => {
      for (const id of [...pairSessions.keys()]) cancelPair(id)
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
      drain: () => {
        if (daemonRunning()) void inbound.drain().catch(() => {})
      },
    }),
    tools: {
      'send-file': (args, ctx) => sendFileTool(args, ctx),
    },
  }
}

export { BOT_ID, DEFAULTS, CONFIG_KEYS }
