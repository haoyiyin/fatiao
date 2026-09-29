// feishu/backend.js — Feishu / Lark channel pack backend (main process).
//
// Pure ESM, node builtins only, no top-level await, no npm dependencies.
// Loaded by the host's pluginRuntime.loadPackBackend via pathToFileURL, which
// calls register(bridge) once per (re)load; the host re-applies setDataRoot
// after every reload, so module state here is rebuilt per load.
//
// This module is the ONLY owner of the pack's sockets (one long connection per
// enabled bot — see §3.5 of the channel pack contract: several apps in one pack,
// each with its own credentials, brand, connection, persona and policies).
//
// Responsibilities:
//   1. setDataRoot service           — module state + start every enabled bot
//   2. PORT A services               — status / config / bots CRUD / test / sync
//   3. connection lifecycle          — start on app-ready/enable, stop on
//                                      before-quit/disable, reconnect per bot
//   4. send-file native tool         — outbound media for the current chat
//   5. outbox drain cadence          — retries replies the extension could not send
//
// Every request host is derived from the bot's brand (brands.js); nothing here
// names a service host.
//
// Inbound message handling lives in inbound.js; the outbound reply path during a
// run lives in pi-extension.js (which reads the same session files).

import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'

import { MAX_FILE_MB } from './protocol.js'
import { brandHosts, consoleUrl, normalizeBrand } from './brands.js'
import { CONN_STATE, createLarkConnection } from './lark.js'
import { createPairing } from './pair.js'
import {
  getTenantToken,
  isDeniedSendPath,
  sendFile as sendMediaFile,
  verifyBot,
} from './outbound.js'
import {
  addBot,
  getBot,
  listBots,
  listPublicBots,
  publicBot,
  removeBot,
  setBotEnabled,
  touchBot,
  updateBot,
} from './bots.js'
import { readOutbox } from './outbox.js'
import { readSession } from './sessionmap.js'
import { createInbound } from './inbound.js'

const SLUG = 'feishu-channel'

// A bot lives on exactly one service; every host below is derived from that
// bot's brand (brands.js) and config.json cannot move it anywhere else.

const DEFAULTS = Object.freeze({
  // Off until the user adds an app and turns the channel on: unlike a QR-paired
  // channel there is nothing to connect with on a fresh install.
  enabled: false,
  replyProgress: 'verbose',
})

/** Keys this backend is allowed to write through host.call('setPluginConfig'). */
const CONFIG_KEYS = new Set(['enabled', 'replyProgress'])

const DRAIN_INTERVAL_MS = 30_000
const IDENTITY_TTL_MS = 10 * 60 * 1000
const ERROR_LINGER_MS = 60_000

function str(v) {
  return typeof v === 'string' ? v : ''
}

function describeError(e) {
  return e instanceof Error ? e.message : String(e ?? 'unknown error')
}

// ── module state ──
// Every mutation is guarded by a generation counter: a reload / disable / new
// bot set bumps the generation and the old async work then exits instead of
// keeping a second connection alive against the same app.

let BRIDGE = null
let DATA_ROOT = ''
let drainTimer = null
let inbound = null
// The one live scan-to-create session (undefined until pairStart).
let pairing = null
// True between a stop (disable / quit / disposer) and the next sync(). A stopped
// pack must not send anything, and the outbox cooldown timer fires up to 15s
// after the stop, so the drain checks this before touching the network.
let stopped = false

const runtimes = new Map() // botId → runtime
const warned = new Set()

function logLine(message) {
  console.log(`[feishu] ${message}`)
}

function warnOnce(key, message) {
  if (warned.has(key)) return
  warned.add(key)
  logLine(message)
}

function requireRoot() {
  if (!DATA_ROOT) throw new Error('feishu: dataRoot not initialized')
  return DATA_ROOT
}

function dataDir() {
  return join(requireRoot(), 'agent', 'plugins', SLUG, 'data')
}

function configPath() {
  return join(requireRoot(), 'agent', 'plugins', SLUG, 'config.json')
}

function readJsonFile(file, fallback) {
  try {
    if (!existsSync(file)) return fallback
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : fallback
  } catch {
    return fallback
  }
}

/** Tolerant config read; never throws (fresh installs have no config.json). */
function readConfig() {
  const raw = DATA_ROOT ? readJsonFile(configPath(), {}) : {}
  return {
    enabled: raw.enabled === true,
    replyProgress:
      raw.replyProgress === 'off' ? 'off' : raw.replyProgress === 'chat' ? 'chat' : DEFAULTS.replyProgress,
  }
}

async function persistConfig(patch) {
  const clean = {}
  for (const [k, v] of Object.entries(patch || {})) {
    if (CONFIG_KEYS.has(k)) clean[k] = v
  }
  if (Object.keys(clean).length === 0) return readConfig()
  await hostCall('setPluginConfig', { patch: clean })
  return readConfig()
}

function hostCall(name, args) {
  if (!BRIDGE || !BRIDGE.host || typeof BRIDGE.host.call !== 'function') {
    return Promise.reject(new Error('feishu: host bridge unavailable'))
  }
  return Promise.resolve(BRIDGE.host.call(name, args))
}

function outboxCount() {
  try {
    return readOutbox(dataDir()).length
  } catch {
    return 0
  }
}

// ── bot runtimes (one long connection each) ──

function getRuntime(botId) {
  return runtimes.get(str(botId)) || null
}

/** Cached bot identity (app name + the bot's own open_id, needed for @-detection). */
async function ensureIdentity(rt, { force = false } = {}) {
  if (!force && rt.identity && Date.now() - rt.identityAt < IDENTITY_TTL_MS) return rt.identity
  const bot = getBot(dataDir(), rt.botId)
  if (!bot) throw new Error(`找不到机器人：${rt.botId}`)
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

function recordRuntimeError(botId, err) {
  const rt = getRuntime(botId)
  const message = describeError(err)
  if (rt) {
    rt.lastError = message
    rt.lastErrorAt = Date.now()
  }
  try {
    touchBot(dataDir(), botId, { lastError: message, lastErrorAt: Date.now() })
  } catch {
    /* diagnostics are best-effort */
  }
}

function startBot(botId) {
  const bot = getBot(dataDir(), botId)
  if (!bot || bot.enabled === false) return null
  const existing = getRuntime(bot.id)
  if (existing) return existing
  // The service host of THIS bot (brands.js); one pack, both services.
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
  }
  runtimes.set(bot.id, rt)
  try {
    const conn = createLarkConnection({
      baseUrl,
      appId: bot.secret.appId,
      appSecret: bot.secret.appSecret,
      log: (m) => logLine(`${bot.label} ${m.replace(/^\[feishu\]\s*/, '')}`),
      probeAuth: () =>
        getTenantToken({
          baseUrl,
          appId: bot.secret.appId,
          appSecret: bot.secret.appSecret,
          force: true,
        }),
      handleEvent: (envelope) => inbound.handleEvent(rt, envelope),
      onState: (state, snap) => {
        rt.state = state
        rt.lastError = str(snap?.lastError)
        rt.lastErrorAt = Number(snap?.lastErrorAt) || 0
        if (state === CONN_STATE.online) {
          touchBot(dataDir(), bot.id, { lastError: '', lastErrorAt: 0 })
          void inbound.drainOutbox().catch(() => {})
        } else if (state === CONN_STATE.error && rt.lastError) {
          touchBot(dataDir(), bot.id, { lastError: rt.lastError, lastErrorAt: rt.lastErrorAt || Date.now() })
        }
      },
    })
    rt.conn = conn
    conn.start()
  } catch (e) {
    recordRuntimeError(bot.id, e)
    logLine(`bot ${bot.id} failed to start: ${describeError(e)}`)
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
    logLine(`bot ${botId} stop failed: ${describeError(e)}`)
  }
}

async function stopAll() {
  const ids = [...runtimes.keys()]
  await Promise.all(ids.map((id) => stopBot(id)))
  if (ids.length > 0) await inbound?.settle(1000)
}

/** Starts every enabled bot, stops the connections of disabled/removed ones. */
async function sync() {
  requireRoot()
  stopped = false
  const cfg = readConfig()
  const bots = listBots(dataDir())
  const wanted = new Set(cfg.enabled ? bots.filter((b) => b.enabled !== false).map((b) => b.id) : [])
  for (const rt of [...runtimes.keys()]) {
    if (!wanted.has(rt)) await stopBot(rt)
  }
  if (!cfg.enabled) {
    stopDrain()
    return status()
  }
  for (const id of wanted) startBot(id)
  startDrain()
  void inbound.drainOutbox().catch(() => {})
  return status()
}

function startDrain() {
  if (drainTimer) return
  drainTimer = setInterval(() => {
    void inbound?.drainOutbox().catch(() => {})
  }, DRAIN_INTERVAL_MS)
  drainTimer.unref?.()
}

function stopDrain() {
  if (!drainTimer) return
  clearInterval(drainTimer)
  drainTimer = null
}

// ── status ──

function botStatus(bot) {
  const rt = getRuntime(bot.id)
  const state = rt ? rt.state : 'off'
  const lastError = str(rt?.lastError) || (Date.now() - Number(bot.lastErrorAt || 0) < ERROR_LINGER_MS * 10 ? str(bot.lastError) : '')
  return {
    ...publicBot(bot),
    state: bot.enabled === false ? 'disabled' : state,
    online: state === CONN_STATE.online,
    running: Boolean(rt),
    appName: str(rt?.identity?.appName),
    botOpenId: str(rt?.identity?.openId),
    lastError,
    lastErrorAt: Number(rt?.lastErrorAt) || Number(bot.lastErrorAt) || 0,
    lastInboundAt: Number(bot.lastInboundAt) || 0,
    queue: inbound ? inbound.queueLength(bot.id) : 0,
  }
}

/**
 * Everything the config page renders. Deliberately not a kitchen sink: an unused
 * field rots silently, and every field here is consumed by ui/client.js.
 */
function status() {
  const cfg = readConfig()
  const bots = DATA_ROOT ? listBots(dataDir()) : []
  return {
    enabled: cfg.enabled,
    replyProgress: cfg.replyProgress,
    queue: DATA_ROOT ? outboxCount() : 0,
    bots: bots.map(botStatus),
  }
}

// ── PORT A services ──

async function configSet(patch) {
  const before = readConfig()
  // Unknown keys (including a legacy baseUrl) are ignored by persistConfig;
  // which service a bot talks to comes from its brand, not from config.json.
  const saved = await persistConfig({ ...patch })
  if (saved.enabled !== before.enabled) {
    // The switch decides which connections may exist (and to whom).
    await stopAll()
  }
  await sync()
  return saved
}

async function botsAdd(input) {
  const bot = addBot(dataDir(), input)
  // Adding the first app is the setup step: turn the channel on for the user
  // (they can still switch it off).
  if (!readConfig().enabled) await persistConfig({ enabled: true })
  await sync()
  return { bot: publicBot(bot), status: status() }
}

async function botsUpdate(input) {
  if (!input || typeof input !== 'object' || !str(input.id)) throw new Error('缺少机器人 id')
  const bot = updateBot(dataDir(), input.id, input)
  // Secrets, label or enablement may have changed: rebuild that connection.
  await stopBot(bot.id)
  await sync()
  return { bot: publicBot(bot), status: status() }
}

async function botsRemove(id) {
  const botId = str(id)
  await stopBot(botId)
  const removed = removeBot(dataDir(), botId)
  if (!removed) throw new Error(`找不到机器人：${botId}`)
  await sync()
  return { removed: botId, status: status() }
}

async function botsSetEnabled(id, enabled) {
  const bot = setBotEnabled(dataDir(), id, enabled !== false)
  if (bot.enabled === false) await stopBot(bot.id)
  await sync()
  return { bot: publicBot(bot), status: status() }
}

async function botsReconnect(id) {
  const botId = str(id)
  const bot = getBot(dataDir(), botId)
  if (!bot) throw new Error(`找不到机器人：${botId}`)
  const rt = getRuntime(botId)
  if (rt) {
    await rt.conn?.reconnect()
    // A reconnect re-reads credentials/identity as well.
    rt.identity = null
    void ensureIdentity(rt, { force: true }).catch((e) => recordRuntimeError(botId, e))
  } else if (readConfig().enabled) {
    startBot(botId)
  }
  return status()
}

/**
 * "测试连接" — one tenant-token fetch + bot/v3/info. Never returns the token or
 * the secret; the app name + open_id are what the user needs to see (the open_id
 * is also what the group @-mention check compares against).
 */
async function testConnection(input) {
  const incoming = input && typeof input === 'object' ? input : {}
  const botId = str(incoming.id)
  const stored = botId ? getBot(dataDir(), botId) : null
  // A stored bot keeps its brand; a not-yet-saved form uses the selected one.
  const brand = stored ? normalizeBrand(stored.brand) : normalizeBrand(incoming.brand)
  const appId = str(incoming.appId).trim() || str(stored?.secret?.appId)
  const rawSecret = str(incoming.appSecret).trim()
  const appSecret = rawSecret && !/^•+$/.test(rawSecret) ? rawSecret : str(stored?.secret?.appSecret)
  if (!appId) throw new Error('请先填 appId')
  if (!appSecret) throw new Error('请先填 appSecret')
  const info = await verifyBot({ baseUrl: brandHosts(brand).apiBase, appId, appSecret })
  return {
    ok: true,
    brand,
    appName: str(info.appName),
    openId: str(info.openId),
    activateStatus: Number(info.activateStatus) || 0,
    hint: str(info.openId)
      ? `群聊里 @ 判定用这个 open_id：${info.openId}`
      : '服务没有返回 open_id（应用可能还没启用机器人能力）',
  }
}

/**
 * Opens one of the two fixed help links in the system browser (main seat only).
 * The URL is chosen here, never taken from the renderer.
 */
async function openConsole(args) {
  const what = str(args?.what)
  const brand = normalizeBrand(args?.brand)
  const url = what === 'subscribe' ? brandHosts(brand).receiveDocUrl : consoleUrl(brand)
  let shell = null
  try {
    const mod = await BRIDGE?.require?.('electron')
    const electron = mod && mod.default ? mod.default : mod
    shell = electron ? electron.shell : null
  } catch {
    shell = null
  }
  if (!shell || typeof shell.openExternal !== 'function') {
    throw new Error('当前环境打不开系统浏览器')
  }
  await shell.openExternal(url)
  return { ok: true, url }
}

// ── one-click app creation (scan-to-create) ──

/** Default label for a bot created by the scan flow; numbered when repeated. */
function pairBotLabel(brand) {
  const base = brandHosts(brand).botLabel
  const used = new Set((DATA_ROOT ? listBots(dataDir()) : []).map((b) => b.label))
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
 * Begins a device-authorization session and returns the QR data. The poll loop
 * keeps running in the backend (pair.js) even if the page is left; on success
 * the app becomes a new bot and is connected right away.
 */
async function pairStart(args) {
  requireRoot()
  pairing?.cancel()
  // The brand the page selected drives the labels and the saved bot record;
  // the registration itself always begins on the Feishu accounts host (pair.js).
  const requested = normalizeBrand(args?.brand)
  const p = createPairing({
    openHost: brandHosts(requested).apiBase,
    expectedBrand: requested,
    source: 'fatiao-feishu-channel',
    log: logLine,
    onSuccess: async ({ clientId, clientSecret, brand }) => {
      // The platform may answer with the other service's tenant; the bot record
      // must follow the platform (that is where the credentials work).
      const effective = normalizeBrand(brand || requested)
      const bot = addBot(dataDir(), {
        label: pairBotLabel(effective),
        brand: effective,
        appId: clientId,
        appSecret: clientSecret,
        enabled: true,
      })
      if (!readConfig().enabled) await persistConfig({ enabled: true })
      await sync()
      logLine(`scan-to-create added bot ${bot.id} (brand=${effective})`)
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

// ── send-file native tool ──

async function sendFileTool(args, ctx) {
  requireRoot()
  const cfg = readConfig()
  if (!cfg.enabled) throw new Error('渠道未开启，先在渠道页面打开')
  const filePath = str(args?.path).trim()
  if (!filePath) throw new Error('path is required')
  if (!isAbsolute(filePath)) throw new Error('path 必须是绝对路径')
  const st = statSync(filePath)
  if (!st.isFile()) throw new Error('path 不是文件')

  // Peer resolution is run-scoped: guessing "the most recent chat" would send a
  // file produced for chat A to chat B, so a missing ctx fails closed.
  const sid = str(ctx?.sessionId) || str(args?.sessionId)
  const session = sid ? readSession(dataDir(), sid) : null
  if (!session || !str(session.botId) || !str(session.chatId)) {
    throw new Error('当前会话不是本渠道的会话，无法确定发送对象')
  }
  const bot = getBot(dataDir(), session.botId)
  if (!bot || bot.enabled === false) throw new Error('该会话所属的机器人已停用')
  if (isDeniedSendPath(filePath, DATA_ROOT)) {
    throw new Error('拒绝发送 dataRoot/agent 下的文件（可能包含密钥）')
  }
  const maxMB = Math.min(MAX_FILE_MB, Number(bot.maxFileMB) || MAX_FILE_MB)
  if (st.size > maxMB * 1024 * 1024) {
    throw new Error(`文件超过 ${maxMB} MB 上限（${st.size} bytes）`)
  }
  const caption = str(args?.caption)
  const result = await sendMediaFile({
    baseUrl: brandHosts(bot.brand).apiBase,
    appId: bot.secret.appId,
    appSecret: bot.secret.appSecret,
    chatId: str(session.chatId),
    filePath,
    caption,
    maxFileMB: maxMB,
  })
  return { status: 'ok', sent: true, kind: result.kind, name: basename(filePath), size: st.size }
}

// ── register ──

export function register(bridge) {
  BRIDGE = bridge
  const envRoot = str(process.env['FATIAO_DATA_ROOT']).trim()
  if (envRoot) DATA_ROOT = envRoot
  if (!DATA_ROOT && bridge && typeof bridge.dataRoot === 'string') DATA_ROOT = bridge.dataRoot

  inbound = createInbound({
    dataDir,
    readConfig,
    getBotById: (id) => (DATA_ROOT ? getBot(dataDir(), id) : null),
    touchBotById: (id, patch) => {
      try {
        touchBot(dataDir(), id, patch)
      } catch {
        /* diagnostics are best-effort */
      }
    },
    botIdentity: (rt) => ensureIdentity(rt),
    hostCall,
    isStopped: () => stopped,
    log: logLine,
  })

  bridge.registerService('status', () => status())
  bridge.registerService('configGet', () => readConfig())
  bridge.registerService('configSet', (args) => configSet(args && typeof args === 'object' ? args : {}))
  bridge.registerService('botsList', () => ({ bots: listPublicBots(dataDir()), status: status() }))
  bridge.registerService('botsAdd', (args) => botsAdd(args))
  bridge.registerService('botsUpdate', (args) => botsUpdate(args))
  bridge.registerService('botsRemove', (args) => botsRemove(args?.id))
  bridge.registerService('botsSetEnabled', (args) => botsSetEnabled(args?.id, args?.enabled !== false))
  bridge.registerService('botsReconnect', (args) => botsReconnect(args?.id))
  bridge.registerService('testConnection', (args) => testConnection(args))
  bridge.registerService('openConsole', (args) => openConsole(args))
  bridge.registerService('pairStart', (args) => pairStart(args))
  bridge.registerService('pairPoll', () => pairSnapshot())
  bridge.registerService('pairCancel', () => pairCancel())
  bridge.registerService('sync', () => sync())
  bridge.registerService('drainOutbox', () => inbound.drainOutbox())
  bridge.registerService('setDataRoot', async (args) => {
    const root = args && typeof args.root === 'string' ? args.root.trim() : ''
    if (root) DATA_ROOT = root
    if (DATA_ROOT) await sync().catch((e) => logLine(`sync failed: ${describeError(e)}`))
    return { ok: true }
  })

  bridge.registerTool('send-file', sendFileTool)

  // Replies the extension could not send wait in the outbox; a finished run is
  // the moment the rate-limit window is most likely to have passed.
  if (typeof bridge.onAgentSettled === 'function') {
    bridge.onAgentSettled(() => {
      void inbound.drainOutbox().catch(() => {})
    })
  }

  if (typeof bridge.onLifecycle === 'function') {
    bridge.onLifecycle((event) => {
      const type = event && typeof event.type === 'string' ? event.type : ''
      if (type === 'app-ready' || type === 'plugin-enabled') {
        return sync().catch((e) => logLine(`lifecycle start failed: ${describeError(e)}`))
      }
      if (type === 'before-quit' || type === 'plugin-disabled') {
        stopped = true
        stopDrain()
        pairing?.cancel()
        pairing = null
        return stopAll().catch((e) => logLine(`lifecycle stop failed: ${describeError(e)}`))
      }
      return undefined
    })
  }

  return () => {
    stopped = true
    stopDrain()
    pairing?.cancel()
    pairing = null
    void stopAll()
  }
}
