// channels/feishu/index.js — the Feishu / Lark channel adapter.
//
// Ported from the standalone `feishu-channel` pack; the differences are exactly
// the ones the adapter contract requires:
//   * one runtime instance per load built by createRuntime(deps) — start()/stop()
//     own the long connections and the outbox drain cadence;
//   * host calls go through deps (ensureSession / runAgent / cancelAgent);
//   * persona + 过程消息 come from the AGENT record (bindings), not the bot;
//   * session ids + the roomKey come from the pack core (deps.sessionIdFor);
//   * channel settings (the on/off switch) live in
//     data/channels/feishu/config.json, never in options.json.
//
// Responsibilities (the ONLY long-connection owner for these apps in the main
// seat):
//   1. start()/stop()            — bring up every enabled bot, tear them down
//   2. status() / service(…)     — PORT A surface for the pack UI
//   3. one lark.js long connection per enabled bot (multi-bot, cap 5)
//   4. inbound pipeline          — inbound.js (dedupe → policy → binding →
//                                  session → media → deps.runAgent)
//   5. outbox drain cadence      — retries replies the hooks could not send
//   6. send-file tool            — outbound media for the current chat
//   7. the scan-to-create flow   — pair.js + the post-create self-check that
//                                  reports whether the app can receive events
//                                  (plan §4 Lark must-fix)
//
// Outbound replies during a run are NOT sent here: hooks.js observes the run in
// the pi seat and sends through the same stateless outbound.js.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { CONN_STATE, createLarkConnection, fetchEndpoint } from './lark.js'
import { MAX_FILE_MB } from './protocol.js'
import { brandHosts, brandLabel, consoleUrl, normalizeBrand } from './brands.js'
import { getTenantToken, verifyBot } from './outbound.js'
import { readOutbox } from './outbox.js'
import { createInbound } from './inbound.js'
import { createPairing } from './pair.js'
import { CHANNEL_APPENDIX, createHooks } from './hooks.js'
import { createSendFileTool } from './sendfile.js'
import { addBot, getBot, healOwnerAllowlist, listBots, listPublicBots, publicBot, removeBot, setBotEnabled, touchBot, updateBot, withAllowedUserId } from './bots.js'

export const id = 'feishu'
export const label = { zh: '飞书 / Lark', en: 'Feishu / Lark' }
export const caps = { bots: true, pair: true, brands: true, multiAccount: true }
export const promptAppendix = CHANNEL_APPENDIX

/** Brand-aware label for the v7 default agent name (飞书 agent / Lark agent). */
export function labelForBrand(brand, lang) {
  return brandLabel(brand, lang)
}

/** Outbox retry cadence (the channel has no poll loop; the socket pushes). */
const DRAIN_INTERVAL_MS = 30_000
const IDENTITY_TTL_MS = 10 * 60 * 1000
const ERROR_LINGER_MS = 60_000
/** Connected this long without a single inbound event ⇒ likely not subscribed. */
const NO_EVENTS_HINT_MS = 10 * 60 * 1000

function str(v) {
  return typeof v === 'string' ? v : ''
}

function describeError(e) {
  return e instanceof Error ? e.message : String(e ?? 'unknown error')
}

// ── channel config (this channel's own switch) ──

function readJsonFile(file, fallback) {
  try {
    if (!existsSync(file)) return fallback
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : fallback
  } catch {
    return fallback
  }
}

function writeConfigFile(dir, patch) {
  const file = join(dir, 'config.json')
  const prev = readJsonFile(file, {})
  const next = { ...prev, ...(patch && typeof patch === 'object' ? patch : {}) }
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify({ enabled: next.enabled === true }, null, 2), 'utf8')
  renameSync(tmp, file)
  return { enabled: next.enabled === true }
}

/**
 * `status` payload and selfchecks both need this shape. Modern QR scan-to-create
 * sets up bot capability + subscriptions automatically, so no manual
 * event-subscription hint is surfaced here anymore (kept for back-compat).
 */
export function hintFor(_opts = {}) {
  return ''
}

export function createRuntime(deps) {
  const channel = id
  const dataDir = () => deps.dataDir(channel)
  const readConfig = () => {
    const raw = readJsonFile(join(dataDir(), 'config.json'), {})
    return { enabled: raw.enabled === true }
  }
  const packEnabled = () => deps.readConfig()?.enabled !== false

  /** botId → runtime */
  const runtimes = new Map()
  const warned = new Set()
  let drainTimer = null
  let stopped = false
  /** The one live scan-to-create session (undefined until pairStart). */
  let pairing = null

  const warnOnce = (key, message) => {
    if (warned.has(key)) return
    warned.add(key)
    deps.warn(message)
  }

  const inbound = createInbound({
    channel,
    dataDir,
    readConfig,
    packEnabled,
    // v7: the record is healed on every inbound read — a paired owner missing
    // from the allowlist is appended before the policy check runs.
    getBotById: (botId) => healOwnerAllowlist(dataDir(), getBot(dataDir(), botId)),
    touchBotById: (botId, patch) => {
      try {
        touchBot(dataDir(), botId, patch)
      } catch {
        /* diagnostics are best-effort */
      }
    },
    botIdentity: (rt) => ensureIdentity(rt),
    core: deps,
    log: (message) => deps.log(message),
    warn: (message) => deps.warn(message),
    onInbound: (event) => deps.onInbound(event),
    isStopped: () => stopped,
    modules: {},
  })

  // ── bot runtimes (one long connection each) ──

  const getRuntime = (botId) => runtimes.get(str(botId)) || null

  /** Cached bot identity (app name + the bot's own open_id, for @-detection). */
  async function ensureIdentity(rt, { force = false } = {}) {
    if (!force && rt.identity && Date.now() - rt.identityAt < IDENTITY_TTL_MS) return rt.identity
    const bot = getBot(dataDir(), rt.botId)
    if (!bot) throw new Error(`找不到 Bot：${rt.botId}`)
    const info = await verifyBot({
      baseUrl: brandHosts(bot.brand).apiBase,
      appId: bot.secret.appId,
      appSecret: bot.secret.appSecret,
    })
    rt.identity = { openId: str(info.openId), appName: str(info.appName), activateStatus: Number(info.activateStatus) || 0 }
    rt.identityAt = Date.now()
    if (rt.identity.openId || rt.identity.appName) {
      touchBot(dataDir(), rt.botId, { lastError: '', lastErrorAt: 0 })
    }
    return rt.identity
  }

  // The diagnostics ring the status page shows. Driver/API errors land here as
  // well, so a failed handshake or a rejected token is visible next to the
  // inbound/dropped events (a mute bot used to leave the ring completely empty).
  // Deduped per bot: a reconnect loop must not flush the ring with one line.
  const lastRingError = new Map()
  function ringError(botId, message) {
    const text = str(message)
    const id = str(botId)
    if (!text || lastRingError.get(id) === text) return
    lastRingError.set(id, text)
    try {
      deps.onInbound({ channel, kind: 'error', botId: id, detail: text, at: Date.now() })
    } catch {
      /* diagnostics are best-effort */
    }
  }

  function recordRuntimeError(botId, err) {
    const rt = getRuntime(botId)
    const message = describeError(err)
    if (rt) {
      rt.lastError = message
      rt.lastErrorAt = Date.now()
    }
    ringError(botId, message)
    try {
      touchBot(dataDir(), botId, { lastError: message, lastErrorAt: Date.now() })
    } catch {
      /* diagnostics are best-effort */
    }
  }

  /** The gateway + this channel must be ON for any connection to exist. */
  function active() {
    return packEnabled() && readConfig().enabled
  }

  function startBot(botId) {
    const bot = getBot(dataDir(), botId)
    if (!bot || bot.enabled === false) return null
    if (!active() || !str(bot.secret.appId) || !str(bot.secret.appSecret)) return null
    const existing = getRuntime(bot.id)
    if (existing) return existing
    // The service host of THIS bot (brands.js); one channel, both services.
    const baseUrl = brandHosts(bot.brand).apiBase
    const rt = {
      botId: bot.id,
      label: bot.label,
      state: CONN_STATE.connecting,
      lastError: '',
      lastErrorAt: 0,
      identity: null,
      identityAt: 0,
      conn: null,
      connectedAt: 0,
      lastInboundAt: Number(bot.lastInboundAt) || 0,
    }
    runtimes.set(bot.id, rt)
    try {
      const conn = createLarkConnection({
        baseUrl,
        appId: bot.secret.appId,
        appSecret: bot.secret.appSecret,
        log: (m) => deps.log(`${bot.label} ${m.replace(/^\[feishu\]\s*/, '')}`),
        probeAuth: () =>
          getTenantToken({
            baseUrl,
            appId: bot.secret.appId,
            appSecret: bot.secret.appSecret,
            force: true,
          }),
        handleEvent: (envelope) => inbound.handleEvent(rt, envelope),
        onState: (state, snap) => {
          const prevState = rt.state
          rt.state = state
          rt.lastError = str(snap?.lastError)
          rt.lastErrorAt = Number(snap?.lastErrorAt) || 0
          rt.connectedAt = state === CONN_STATE.online ? Number(snap?.connectedAt) || Date.now() : 0
          if (prevState !== state) deps.notifyChange?.({ channel, kind: 'connection', botId: bot.id })
          if (state === CONN_STATE.online) {
            touchBot(dataDir(), bot.id, { lastError: '', lastErrorAt: 0 })
            void inbound.drainOutbox().catch(() => {})
          } else if (state === CONN_STATE.error && rt.lastError) {
            ringError(bot.id, rt.lastError)
            touchBot(dataDir(), bot.id, { lastError: rt.lastError, lastErrorAt: rt.lastErrorAt || Date.now() })
          }
        },
      })
      rt.conn = conn
      conn.start()
    } catch (e) {
      recordRuntimeError(bot.id, e)
      deps.warn(`bot ${bot.id} failed to start: ${describeError(e)}`)
      return rt
    }
    // Validate the credentials right away so the status card shows "invalid app
    // secret" instead of a silent offline dot.
    void ensureIdentity(rt).catch((e) => recordRuntimeError(bot.id, e))
    return rt
  }

  async function stopBot(botId) {
    const rt = getRuntime(botId)
    if (!rt) return
    runtimes.delete(str(botId))
    try {
      await rt.conn?.stop()
    } catch (e) {
      deps.warn(`bot ${botId} stop failed: ${describeError(e)}`)
    }
  }

  async function stopAll() {
    const ids = [...runtimes.keys()]
    await Promise.all(ids.map((botId) => stopBot(botId)))
    if (ids.length > 0) await inbound.settle(1000)
  }

  /** Every stored bot, with the v7 owner-allowlist self-heal applied. */
  function healOwnerBots() {
    let bots = []
    try {
      bots = listBots(dataDir())
    } catch (e) {
      deps.warn(`bots.json unreadable: ${describeError(e)}`)
      return bots
    }
    return bots.map((bot) => {
      try {
        return healOwnerAllowlist(dataDir(), bot)
      } catch {
        return bot /* the next read retries; a heal must never break status */
      }
    })
  }

  /** Starts every enabled bot, stops the connections of disabled/removed ones. */
  async function sync() {
    stopped = false
    const on = active()
    const bots = healOwnerBots()
    const wanted = new Set(on ? bots.filter((b) => b.enabled !== false).map((b) => b.id) : [])
    for (const botId of [...runtimes.keys()]) {
      if (!wanted.has(botId)) await stopBot(botId)
    }
    if (!on) {
      stopDrain()
      return status()
    }
    for (const botId of wanted) startBot(botId)
    startDrain()
    void inbound.drainOutbox().catch(() => {})
    return status()
  }

  function startDrain() {
    if (drainTimer) return
    drainTimer = setInterval(() => {
      void inbound.drainOutbox().catch(() => {})
    }, DRAIN_INTERVAL_MS)
    drainTimer.unref?.()
  }

  function stopDrain() {
    if (!drainTimer) return
    clearInterval(drainTimer)
    drainTimer = null
  }

  // ── status ──

  function peerCount(botId) {
    try {
      return deps.sessionCount(channel, botId)
    } catch {
      return 0
    }
  }

  function botStatus(bot) {
    const rt = getRuntime(bot.id)
    const state = rt ? rt.state : 'off'
    const lastError =
      str(rt?.lastError) || (Date.now() - Number(bot.lastErrorAt || 0) < ERROR_LINGER_MS * 10 ? str(bot.lastError) : '')
    const connected = state === CONN_STATE.online
    // The last peer the allowlist turned away (same shape the QQ channel row
    // exposes): the UI can offer "allow this one". Cleared once that id is on
    // the allowlist or the bot is open to everyone.
    const allowed = bot.dmPolicy === 'open' || (Array.isArray(bot.allowedUserIds) && bot.allowedUserIds.includes(bot.lastDenied?.id))
    const denied = bot.lastDenied && !allowed ? bot.lastDenied : null
    return {
      ...publicBot(bot),
      state: bot.enabled === false ? 'disabled' : state,
      online: connected,
      connected,
      running: Boolean(rt),
      appName: str(rt?.identity?.appName),
      botOpenId: str(rt?.identity?.openId),
      agentId: deps.resolveAgentForBot(channel, bot.id)?.id || null,
      lastError,
      lastErrorAt: Number(rt?.lastErrorAt) || Number(bot.lastErrorAt) || 0,
      lastInboundAt: Number(rt?.lastInboundAt) || Number(bot.lastInboundAt) || 0,
      queue: inbound.queueLength(bot.id),
      peerCount: peerCount(bot.id),
      denied,
      deniedPreview: denied ? maskPeer(denied.id) : '',
      hint: hintFor({ connected, connectedAt: rt?.connectedAt, lastInboundAt: rt?.lastInboundAt || bot.lastInboundAt }),
    }
  }

  /** First 3 + last 3 characters, same masking the QQ status row applies. */
  function maskPeer(peer) {
    const s = str(peer)
    if (s.length <= 6) return s
    return `${s.slice(0, 3)}***${s.slice(-3)}`
  }

  /** Everything the channel page renders; never throws. */
  function status() {
    const cfg = readConfig()
    const bots = healOwnerBots()
    let outbox = 0
    try {
      outbox = readOutbox(dataDir()).length
    } catch {
      /* diagnostics only */
    }
    return {
      slug: channel,
      enabled: cfg.enabled && packEnabled(),
      config: { ...cfg },
      bots: bots.map(botStatus),
      botCount: bots.length,
      maxBots: 0, // 0 = no cap (D1)
      maxFileMB: MAX_FILE_MB,
      totalPeers: bots.reduce((n, bot) => n + peerCount(bot.id), 0),
      outbox,
      queue: outbox,
    }
  }

  // ── one-click app creation (scan-to-create) ──

  /** Default label for a bot created by the scan flow; numbered when repeated. */
  function pairBotLabel(brand) {
    const base = brandHosts(brand).botLabel
    const used = new Set(listBots(dataDir()).map((b) => b.label))
    if (!used.has(base)) return base
    for (let i = 2; ; i++) {
      const next = `${base} ${i}`
      if (!used.has(next)) return next
    }
  }

  /** What the config page polls while the QR flow is up (never the device_code). */
  function pairSnapshot() {
    const s = pairing ? pairing.snapshot() : null
    if (!s) return { status: 'idle' }
    return {
      status: s.status,
      brand: s.brand,
      mismatch: s.mismatch,
      message: s.message,
      userCode: s.userCode,
      intervalMs: s.intervalMs,
      expiresInMs: Math.max(0, s.expiresAt - Date.now()),
      botId: s.botId,
      botLabel: s.botLabel,
    }
  }

  /**
   * Begins a device-authorization session and returns the QR matrix. The poll
   * loop keeps running in the runtime (pair.js) even if the page is left; on
   * success the app becomes a new bot, is connected, and the post-create
   * self-check runs so the page can say whether it can receive events.
   */
  async function pairStart(args) {
    pairing?.cancel()
    // The brand the page selected drives the labels and the saved bot record;
    // the registration itself always begins on the Feishu accounts host (pair.js).
    const requested = normalizeBrand(args?.brand)
    const targetBotId = str(args?.botId)
    const p = createPairing({
      openHost: brandHosts(requested).apiBase,
      expectedBrand: requested,
      source: 'fatiao-feishu-channel',
      log: (m) => deps.log(m),
      onExpired: (info) => {
        // The status page must say WHY the QR stopped working instead of the
        // scan silently doing nothing (short code + the platform text).
        deps.onInbound({
          channel,
          kind: 'dropped',
          reason: 'pair-expired',
          detail: str(info?.message) || 'the device code expired before the scan completed',
          at: Date.now(),
        })
      },
      onTerminal: (status, _message, snapshot) => {
        deps.notifyChange?.({
          channel,
          kind: `pairing:${status}`,
          botId: str(snapshot?.botId) || targetBotId,
        })
      },
      onSuccess: async ({ clientId, clientSecret, brand, openId }) => {
        // The platform may answer with the other service's tenant; the bot record
        // must follow the platform (that is where the credentials work).
        const effective = normalizeBrand(brand || requested)
        // v7: adopt the pairing record the page created BEFORE the agent existed
        // (the scan may now run with no target id at all and add a fresh bot).
        const shell = targetBotId ? getBot(dataDir(), targetBotId) : null
        const creds = {
          label: shell && str(shell.label).trim() ? shell.label : pairBotLabel(effective),
          brand: effective,
          appId: clientId,
          appSecret: clientSecret,
          // The authorizing user's open_id: the owner can never be locked out by
          // the allowlist (v7 heal-on-read + inbound gate; nothing is ever sent
          // proactively to this address any more).
          ownerOpenId: str(openId),
          // dmPolicy defaults to allowlist (fail-closed), so WITHOUT this the
          // very first DM from the person who scanned would be dropped as
          // not-allowed. Append the scanner, keeping any list already there.
          allowedUserIds: withAllowedUserId(shell?.allowedUserIds, openId),
          enabled: true,
        }
        const bot = shell ? updateBot(dataDir(), shell.id, creds) : addBot(dataDir(), creds)
        writeConfigFile(dataDir(), { enabled: true })
        deps.log(`scan-to-create ${shell ? 'adopted' : 'added'} bot ${bot.id} (brand=${effective})`)
        deps.notifyChange?.({ channel, kind: 'paired', botId: bot.id })
        // Connect in the background: the pairing flow must complete immediately
        // instead of waiting for the long-connection handshake.
        void sync().catch((e) => deps.warn(`scan-to-create sync failed: ${describeError(e)}`))
        // Post-create self-check (plan §4): report what the platform said instead
        // of leaving the user with a silent mute bot.
        void diagnose(bot.id).catch((e) => deps.warn(`setup check failed: ${describeError(e)}`))
        return { botId: bot.id, botLabel: bot.label }
      },
    })
    pairing = p
    const snap = await p.start()
    return {
      status: snap.status,
      userCode: snap.userCode,
      qr: snap.qr,
      verificationUrl: snap.verificationUrl,
      fallbackUrl: snap.fallbackUrl,
      intervalMs: snap.intervalMs,
      expiresInMs: Math.max(0, snap.expiresAt - Date.now()),
    }
  }

  function pairCancel() {
    if (!pairing) return { status: 'idle' }
    pairing.cancel()
    pairing = null
    return { status: 'cancelled' }
  }

  // ── diagnostics (the Lark "no events arrive" must-fix) ──

  /**
   * Post-create / on-demand self-check. Faces the platform and records the RAW
   * error text of every step:
   *   credentials     — tenant_access_token + bot/v3/info (invalid app secret…)
   *   long-connection — /callback/ws/endpoint (the handshake this runtime needs)
   * What cannot be queried from the app side (the event subscription itself) is
   * stated as a console checklist in `hint` instead of being guessed.
   */
  async function diagnose(botId) {
    const id = str(botId)
    const bot = getBot(dataDir(), id)
    if (!bot) throw new Error(`找不到 Bot：${id}`)
    const baseUrl = brandHosts(bot.brand).apiBase
    const steps = []
    try {
      const info = await verifyBot({ baseUrl, appId: bot.secret.appId, appSecret: bot.secret.appSecret })
      const who = str(info.appName) || str(info.openId) || 'bot'
      steps.push({ step: 'credentials', ok: true, detail: `Bot「${who}」已就绪（tenant_access_token + bot/v3/info 正常）` })
    } catch (e) {
      steps.push({ step: 'credentials', ok: false, detail: describeError(e) })
    }
    try {
      const ep = await fetchEndpoint({ baseUrl, appId: bot.secret.appId, appSecret: bot.secret.appSecret })
      steps.push({ step: 'long-connection', ok: true, detail: `握手成功（心跳 ${ep.clientConfig.pingInterval}s）` })
    } catch (e) {
      steps.push({ step: 'long-connection', ok: false, detail: describeError(e) })
    }
    const failed = steps.find((s) => !s.ok)
    // The post-create self-check is the other place the platform's raw answer
    // must land in the ring: a scan-created app that cannot authenticate would
    // otherwise fail silently between the pairing screen and the status page.
    if (failed) ringError(bot.id, failed.detail)
    const setup = {
      at: Date.now(),
      ok: !failed,
      steps,
      error: failed ? failed.detail : '',
      hint: '',
    }
    try {
      touchBot(dataDir(), bot.id, {
        setupCheck: setup,
        ...(failed ? { lastError: failed.detail, lastErrorAt: Date.now() } : { lastError: '', lastErrorAt: 0 }),
      })
    } catch (e) {
      deps.warn(`setup check persist failed: ${describeError(e)}`)
    }
    return setup
  }

  /**
   * "测试连接" — one tenant-token fetch + bot/v3/info + the long-connection
   * handshake. Never returns the token or the secret.
   */
  async function testConnection(input) {
    const incoming = input && typeof input === 'object' ? input : {}
    const botId = str(incoming.id || incoming.botId)
    const stored = botId ? getBot(dataDir(), botId) : null
    // A stored bot keeps its brand; a not-yet-saved form uses the selected one.
    const brand = stored ? normalizeBrand(stored.brand) : normalizeBrand(incoming.brand)
    const appId = str(incoming.appId).trim() || str(stored?.secret?.appId)
    const rawSecret = str(incoming.appSecret).trim()
    const appSecret = rawSecret && !/^•+$/.test(rawSecret) ? rawSecret : str(stored?.secret?.appSecret)
    if (!appId) throw new Error('请先填 appId')
    if (!appSecret) throw new Error('请先填 appSecret')
    const baseUrl = brandHosts(brand).apiBase
    const info = await verifyBot({ baseUrl, appId, appSecret })
    let ws = null
    try {
      const ep = await fetchEndpoint({ baseUrl, appId, appSecret })
      ws = { ok: true, detail: `长连接握手成功（心跳 ${ep.clientConfig.pingInterval}s）` }
    } catch (e) {
      ws = { ok: false, detail: describeError(e) }
    }
    return {
      ok: true,
      brand,
      appName: str(info.appName),
      openId: str(info.openId),
      activateStatus: Number(info.activateStatus) || 0,
      ws,
      hint: str(info.openId)
        ? `群聊里 @ 判定用这个 open_id：${info.openId}`
        : '服务没有返回 open_id（应用可能还没启用 Bot 能力）',
      setupHint: '',
    }
  }

  /**
   * Opens one of the two fixed help links in the system browser. The URL is
   * chosen here, never taken from the renderer.
   */
  async function openConsole(args) {
    const what = str(args?.what)
    const brand = normalizeBrand(args?.brand)
    const url = what === 'subscribe' ? brandHosts(brand).receiveDocUrl : consoleUrl(brand)
    const electron = await deps.hostRequire('electron')
    const shell = electron?.shell
    if (!shell || typeof shell.openExternal !== 'function') throw new Error('当前环境打不开系统浏览器')
    await shell.openExternal(url)
    return { ok: true, url }
  }

  // ── PORT A services ──

  async function botsAdd(input) {
    const bot = addBot(dataDir(), input)
    // Adding the first app is the setup step: turn the channel on for the user
    // (they can still switch it off).
    if (!readConfig().enabled) writeConfigFile(dataDir(), { enabled: true })
    await sync()
    return { bot: publicBot(bot), status: status() }
  }

  async function botsUpdate(input) {
    if (!input || typeof input !== 'object' || !(input.id || input.botId)) throw new Error('缺少 Bot id')
    const botId = str(input.id || input.botId)
    // Two call shapes are accepted: the ported flat input `{id, appId, …}` and
    // the merged pack UI's envelope `{botId, patch:{…}}`.
    const patch = input.patch && typeof input.patch === 'object' ? { ...input, ...input.patch } : input
    const bot = updateBot(dataDir(), botId, patch)
    // Secrets, label or enablement may have changed: rebuild that connection.
    await stopBot(bot.id)
    // Saving credentials on a bound shell is the setup step: turn the channel on
    // so the updated connection actually starts.
    if (
      str(bot?.secret?.appId).trim() &&
      str(bot?.secret?.appSecret).trim() &&
      bot.enabled !== false &&
      !readConfig().enabled
    ) {
      writeConfigFile(dataDir(), { enabled: true })
    }
    await sync()
    return { bot: publicBot(bot), status: status() }
  }

  async function botsRemove(args) {
    const botId = str(args?.id || args?.botId)
    await stopBot(botId)
    const removed = removeBot(dataDir(), botId)
    if (!removed) throw new Error(`找不到 Bot：${botId}`)
    // The peer map belonged to a credential that no longer exists.
    try {
      deps.clearSessionContexts({ channel, botId })
      inbound.clearSessionsForBot(botId)
    } catch (e) {
      warnOnce('clear-sessions', `clearSessionContexts failed: ${describeError(e)}`)
    }
    await sync()
    return { removed: botId, status: status() }
  }

  async function botsSetEnabled(args) {
    const bot = setBotEnabled(dataDir(), str(args?.id || args?.botId), args?.enabled !== false)
    if (bot.enabled === false) await stopBot(bot.id)
    await sync()
    return { bot: publicBot(bot), status: status() }
  }

  /**
   * Appends the last denied sender to the allowlist (the UI's 允许 TA). No
   * explicit peer → use the bot's recorded `lastDenied.id`; nothing recorded →
   * fail closed with a message instead of updating "someone". Same PORT A
   * method the QQ adapter exposes, so the shared channel panel works for both.
   */
  async function botsAllowPeer(args) {
    const botId = str(args?.id || args?.botId)
    const bot = getBot(dataDir(), botId)
    if (!bot) throw new Error(`找不到 Bot：${botId}`)
    const peer = str(args?.peer).trim() || str(bot.lastDenied?.id)
    if (!peer) throw new Error('没有可添加的发送者')
    const updated = updateBot(dataDir(), bot.id, {
      // normalizeBot falls back to DEFAULTS for fields a partial patch omits:
      // carry the current label/policies so "allow this one" never resets them.
      label: bot.label,
      dmPolicy: bot.dmPolicy,
      groupPolicy: bot.groupPolicy,
      allowedUserIds: withAllowedUserId(bot.allowedUserIds, peer),
      lastDenied: null,
    })
    // The allowlist is read from the store on every inbound, so no reconnect.
    return { bot: publicBot(updated), status: status() }
  }

  async function botsReconnect(args) {
    const botId = str(args?.id || args?.botId)
    const bot = getBot(dataDir(), botId)
    if (!bot) throw new Error(`找不到 Bot：${botId}`)
    const rt = getRuntime(botId)
    if (rt) {
      await rt.conn?.reconnect()
      // A reconnect re-reads credentials/identity as well.
      rt.identity = null
      void ensureIdentity(rt, { force: true }).catch((e) => recordRuntimeError(botId, e))
    } else if (active()) {
      startBot(botId)
    }
    return status()
  }

  const services = {
    status: () => status(),
    configGet: () => ({ ...readConfig() }),
    configSet: async (args) => {
      const patch = args && typeof args === 'object' ? args : {}
      const before = readConfig()
      const saved = writeConfigFile(dataDir(), { enabled: patch.enabled === undefined ? before.enabled : patch.enabled === true })
      if (saved.enabled !== before.enabled) await stopAll()
      await sync()
      return { ...saved, status: status() }
    },
    botsList: () => ({ bots: listPublicBots(dataDir()), status: status() }),
    botsAdd: (args) => botsAdd(args),
    botsUpdate: (args) => botsUpdate(args),
    botsRemove: (args) => botsRemove(args),
    botsSetEnabled: (args) => botsSetEnabled(args),
    botsAllowPeer: (args) => botsAllowPeer(args),
    botsReconnect: (args) => botsReconnect(args),
    testConnection: (args) => testConnection(args),
    diagnose: (args) => diagnose(str(args?.id || args?.botId)),
    openConsole: (args) => openConsole(args),
    pairStart: (args) => pairStart(args),
    pairPoll: () => pairSnapshot(),
    pairCancel: () => pairCancel(),
    sync: () => sync(),
    drainOutbox: () => inbound.drainOutbox(),
  }

  function service(method, args) {
    const fn = services[str(method)]
    if (typeof fn !== 'function') throw new Error(`feishu: unknown channel method: ${String(method)}`)
    return fn(args)
  }

  // ── send-file tool ──

  const sendFileTool = createSendFileTool({
    dataRoot: () => deps.dataRoot,
    listBots: () => listBots(dataDir()),
    sessionContext: (sessionId) => deps.sessionContext(sessionId),
    readConfig,
  })

  return {
    start: () => sync(),
    stop: async () => {
      stopped = true
      stopDrain()
      pairing?.cancel()
      pairing = null
      await stopAll()
    },
    status,
    service,
    agentIdForBot: (botId) => deps.resolveAgentForBot(channel, botId)?.id || null,
    hooks: createHooks({
      dataRoot: deps.dataRoot,
      dataDir: dataDir(),
      readPackConfig: () => deps.readConfig(),
      readChannelConfig: readConfig,
      log: (message) => deps.log(message),
    }),
    tools: {
      'send-file': (args, ctx) => sendFileTool({ ...args, sessionId: str(ctx?.sessionId) || str(args?.sessionId) }),
    },
  }
}
