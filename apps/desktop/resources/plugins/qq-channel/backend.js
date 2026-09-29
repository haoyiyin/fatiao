// qq/backend.js — QQ channel pack backend (main process).
//
// Pure ESM, node builtins only, no top-level await, no npm dependencies.
// Loaded by the host via pathToFileURL, which calls register(bridge) once per
// (re)load; the host replays setDataRoot afterwards, so all module state below
// is rebuilt per load.
//
// Responsibilities:
//   1. setDataRoot                    — module state + start every enabled bot
//   2. PORT A services                — status / botsList/botsAdd/... (CRUD, masked secrets)
//   2b. scan-to-bind (扫码绑定)      — pair.js protocol; a completed scan creates
//                                       and connects a brand-new bot (no typing)
//   3. ONE gateway connection per bot — the only long-lived consumer of the
//                                       QQ WebSocket (the pi-extension never
//                                       opens a second one; shared plan §3.9)
//   4. inbound → fatiao run           — delegated to inbound.js
//   5. pack-level commands            — /new /reset /status /stop /help
//   6. outbox drain                   — retry replies the extension could not send
//   7. send-file native tool          — outbound file for the current room
//   8. lifecycle                      — app-ready start / before-quit stop
//
// Sources for every protocol constant live in protocol.js; this file only wires
// them to the host.

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'

import { DedupeWindow, QQ_DEFAULT_BASE_URL } from './protocol.js'
import { createPairer } from './pairbind.js'
// The pairer's cadence constant (used by the test-only FATIAO_QQ_PAIR_POLL_MS seam).
import { PAIR_POLL_MS } from './pair.js'
import { createDrainer } from './drain.js'
import { createGateway } from './qqbot.js'
import {
  clearTokenCache,
  downloadAttachment,
  getAccessToken,
  getGatewayUrl as fetchGatewayUrl,
} from './openapi.js'
import { describeSendError, isDeniedSendPath, passiveUsable, sendMediaFile, sendText, sendTyping } from './outbound.js'
import { readOutbox, writeOutbox } from './outbox.js'
import {
  activeSessionFor as activeSessionForRoom,
  forgetRoomId,
  readRoomIds,
  readSession,
  rememberRoomId,
  sessionIdForRoom,
  writeSession,
} from './sessionmap.js'
import { allowPeer, botCreds, botReady, findBot, maskBots, maskBot, readBots, removeBot, setBotEnabled, addBot, updateBot } from './bots.js'
import { handleEvent } from './inbound.js'

const SLUG = 'qq-channel'

const DEFAULTS = Object.freeze({ enabled: true, baseUrl: QQ_DEFAULT_BASE_URL, replyProgress: 'verbose' })
const CONFIG_KEYS = new Set(['enabled', 'baseUrl', 'replyProgress'])

const DELIVERED_MAX = 500
const ERROR_LINGER_MS = 60_000

/** Offline selfcheck seam: the real cadence is 2s (pair.js). Production never
 *  sets this; tests would otherwise sit through second-long waits per poll. */
const PAIR_POLL_MS_OVERRIDE = Number(process.env['FATIAO_QQ_PAIR_POLL_MS'])
function pairPollMs() {
  return Number.isFinite(PAIR_POLL_MS_OVERRIDE) && PAIR_POLL_MS_OVERRIDE > 0
    ? Math.trunc(PAIR_POLL_MS_OVERRIDE)
    : PAIR_POLL_MS
}
/** A wedged run must not freeze a conversation forever. */
const RUN_STALE_MS = 5 * 60 * 1000
const DRAIN_INTERVAL_MS = 60_000

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ── module state ──

let BRIDGE = null
let DATA_ROOT = ''

/** botId → { bot, gateway } — one gateway connection per enabled bot. */
const connections = new Map()
/** botId → last observed connection state (mirrors gateway.state()). */
const connStates = new Map()
let drainTimer = null
let drainInFlight = null

const dedupe = new DedupeWindow()
const warnedKeys = new Set()
const deniedLogged = new Set()
const runChains = new Map()
const runStartedAt = new Map()

let deliveredIds = []
let deliveredLoaded = false

// ── paths / io helpers ──

function slugDir() {
  return join(DATA_ROOT, 'agent', 'plugins', SLUG)
}
function dataDir() {
  return join(slugDir(), 'data')
}
function configPath() {
  return join(slugDir(), 'config.json')
}
function statePath() {
  return join(dataDir(), 'state.json')
}
function deliveredPath() {
  return join(dataDir(), 'delivered.json')
}
function roomsPath() {
  return join(dataDir(), 'rooms.json')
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

function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  renameSync(tmp, file)
}

function warnOnce(key, message) {
  if (warnedKeys.has(key)) return
  warnedKeys.add(key)
  console.warn(`[qq] ${message}`)
}

function str(v) {
  return typeof v === 'string' ? v : ''
}

function readConfig() {
  const raw = DATA_ROOT ? readJsonFile(configPath(), {}) : {}
  return {
    enabled: raw.enabled !== false,
    baseUrl: str(raw.baseUrl) || QQ_DEFAULT_BASE_URL,
    replyProgress: raw.replyProgress === 'off' ? 'off' : raw.replyProgress === 'chat' ? 'chat' : 'verbose',
  }
}

function hostCall(name, args) {
  if (!BRIDGE || !BRIDGE.host || typeof BRIDGE.host.call !== 'function') {
    return Promise.reject(new Error('qq: host bridge unavailable'))
  }
  return Promise.resolve(BRIDGE.host.call(name, args))
}

function requireRoot() {
  if (!DATA_ROOT) throw new Error('qq: dataRoot not initialized')
  return DATA_ROOT
}

// ── persisted runtime state (errors + rate-limit cooldown per bot) ──

function readState() {
  const s = DATA_ROOT ? readJsonFile(statePath(), {}) : {}
  const bots = s.bots && typeof s.bots === 'object' ? s.bots : {}
  return { bots }
}

function botState(id) {
  const entry = readState().bots[String(id)] || {}
  return {
    lastError: str(entry.lastError),
    lastErrorAt: Number(entry.lastErrorAt) || 0,
    lastInboundAt: Number(entry.lastInboundAt) || 0,
    lastDenied: entry.lastDenied && typeof entry.lastDenied === 'object' ? entry.lastDenied : null,
  }
}

function patchBotState(id, patch) {
  if (!DATA_ROOT) return
  const st = readState()
  const next = { ...st, bots: { ...st.bots, [String(id)]: { ...(st.bots[String(id)] || {}), ...(patch || {}) } } }
  try {
    writeJsonAtomic(statePath(), next)
  } catch (e) {
    warnOnce('state-write', `state.json write failed: ${e instanceof Error ? e.message : String(e)}`)
  }
}

function recordBotError(id, message) {
  patchBotState(id, { lastError: String(message).slice(0, 300), lastErrorAt: Date.now() })
}

function clearStaleError(id) {
  const st = botState(id)
  if (st.lastError && Date.now() - st.lastErrorAt > ERROR_LINGER_MS) patchBotState(id, { lastError: '', lastErrorAt: 0 })
}

// ── crash-safe dedupe (delivered.json) ──

function loadDelivered() {
  if (deliveredLoaded) return
  deliveredLoaded = true
  if (!DATA_ROOT) return
  const raw = readJsonFile(deliveredPath(), { ids: [] })
  const ids = Array.isArray(raw?.ids) ? raw.ids.filter((x) => typeof x === 'string') : []
  deliveredIds = ids.slice(-DELIVERED_MAX)
  for (const key of deliveredIds) dedupe.isDuplicate(`id:${key}`)
}

function markDelivered(key) {
  if (!key || deliveredIds.includes(key)) return
  deliveredIds.push(key)
  if (deliveredIds.length > DELIVERED_MAX) deliveredIds = deliveredIds.slice(-DELIVERED_MAX)
  try {
    writeJsonAtomic(deliveredPath(), { ids: deliveredIds })
  } catch (e) {
    warnOnce('delivered-write', `delivered.json write failed: ${e instanceof Error ? e.message : String(e)}`)
  }
}

// ── rooms / sticky session ids ──

function readRooms() {
  const r = DATA_ROOT ? readJsonFile(roomsPath(), {}) : {}
  return r && typeof r === 'object' && !Array.isArray(r) ? r : {}
}

function roomIndex(baseKey) {
  const n = Number(readRooms()[baseKey])
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0
}

/** Rotation suffix is part of the key so `/new` derives a different session id. */
function roomKeyFor(baseKey) {
  const n = roomIndex(baseKey)
  return n > 0 ? `${baseKey}#${n}` : baseKey
}

function rotateRoom(baseKey) {
  try {
    writeJsonAtomic(roomsPath(), { ...readRooms(), [baseKey]: roomIndex(baseKey) + 1 })
  } catch (e) {
    warnOnce('rooms-write', `rooms.json write failed: ${e instanceof Error ? e.message : String(e)}`)
  }
  const key = roomKeyFor(baseKey)
  try {
    forgetRoomId(dataDir(), key)
  } catch {
    /* best-effort */
  }
  return key
}

/** Resolves the live session id for a room and reports whether it is brand new. */
async function resolveSession(baseKey) {
  const key = roomKeyFor(baseKey)
  const remembered = str(readRoomIds(dataDir())[key])
  const sessionId = remembered || sessionIdForRoom(key)
  const record = readSession(dataDir(), sessionId)
  return { sessionId, isNew: !record, roomKey: key }
}

async function rememberSession(roomKey, sessionId) {
  try {
    rememberRoomId(dataDir(), roomKey, sessionId)
  } catch (e) {
    warnOnce('session-ids-write', `session-ids.json write failed: ${e instanceof Error ? e.message : String(e)}`)
  }
}

/** Session id a run is currently bound to (needed by /stop and typing). */
function activeSession(baseKey) {
  const key = roomKeyFor(baseKey)
  return activeSessionForRoom(dataDir(), key)
}

// ── per-room run serialization ──

async function runSerialized(sessionId, fn) {
  const prev = runChains.get(sessionId)
  if (prev) {
    const startedAt = Number(runStartedAt.get(sessionId)) || 0
    if (Date.now() - startedAt < RUN_STALE_MS) await prev.catch(() => {})
    else warnOnce(`stale:${sessionId}`, 'previous run still in flight after 5min; dispatching anyway')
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

// ── gateway connections ──

function botCredentials(bot) {
  return botCreds(bot, readConfig().baseUrl)
}

function startBot(bot) {
  if (!bot || !botReady(bot)) return null
  const existing = connections.get(bot.id)
  if (existing) return existing.gateway
  const gateway = createGateway({
    id: bot.id,
    log: (m) => console.log(`[qq:${bot.id}] ${m}`),
    getAccessToken: async () => getAccessToken({ ...botCredentials(bot), appId: bot.appId, appSecret: bot.appSecret }),
    getGatewayUrl: async (token) =>
      fetchGatewayUrl({ baseUrl: readConfig().baseUrl, token, botAgent: bot.botAgent }),
    clearToken: () => clearTokenCache(bot.appId),
    onEvent: (type, data) => {
      void onGatewayEvent(bot.id, type, data)
    },
    onState: (state) => {
      connStates.set(bot.id, state)
      if (state.status === 'online') clearStaleError(bot.id)
      if (state.lastError) recordBotError(bot.id, state.lastError)
    },
  })
  connections.set(bot.id, { bot, gateway })
  connStates.set(bot.id, gateway.state())
  gateway.start()
  return gateway
}

function stopBot(id, { silent = false } = {}) {
  const entry = connections.get(id)
  if (!entry) return
  connections.delete(id)
  try {
    entry.gateway.stop()
  } catch (e) {
    if (!silent) warnOnce(`stop:${id}`, `gateway stop failed: ${e instanceof Error ? e.message : String(e)}`)
  }
  connStates.set(id, entry.gateway.state())
}

/** Starts/stops/restarts connections so they match config + bots.json. */
function syncConnections() {
  const cfg = readConfig()
  const bots = DATA_ROOT ? readBots(dataDir()) : []
  if (!cfg.enabled) {
    for (const id of [...connections.keys()]) stopBot(id)
    return bots
  }
  const wanted = new Set()
  for (const bot of bots) {
    if (!botReady(bot)) {
      stopBot(bot.id)
      continue
    }
    wanted.add(bot.id)
    const entry = connections.get(bot.id)
    if (!entry) {
      startBot(bot)
      continue
    }
    // Credentials or policy changed under a live connection: reconnect so the
    // new AppID/secret is used (a token fetched with the old app is dead).
    const changed =
      entry.bot.appId !== bot.appId ||
      entry.bot.appSecret !== bot.appSecret ||
      entry.bot.botAgent !== bot.botAgent ||
      entry.bot.enabled !== bot.enabled
    if (changed) {
      stopBot(bot.id)
      startBot(bot)
    } else {
      entry.bot = bot
    }
  }
  for (const id of [...connections.keys()]) {
    if (!wanted.has(id)) stopBot(id)
  }
  return bots
}

async function onGatewayEvent(botId, type, data) {
  const bots = DATA_ROOT ? readBots(dataDir()) : []
  const bot = findBot(bots, botId)
  const cfg = readConfig()
  if (!bot || !cfg.enabled || !botReady(bot)) return
  if (type !== 'READY' && !/MESSAGE_CREATE/.test(String(type))) return
  if (type !== 'READY') {
    patchBotState(botId, { lastInboundAt: Date.now() })
    void drainOutbox().catch(() => {})
  }
  if (type === 'READY') return

  const env = inboundEnv()
  try {
    await handleEvent(env, bot, type, data)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    recordBotError(botId, msg)
    console.warn(`[qq:${botId}] inbound failed: ${msg}`)
  }
}

// ── inbound environment (what inbound.js needs from the host) ──

function noteDenied(bot, ev) {
  patchBotState(bot.id, { lastDenied: { id: ev.authorId, at: Date.now(), scope: ev.scope, peer: ev.peer } })
  const key = `denied:${bot.id}:${ev.authorId}`
  if (!deniedLogged.has(key)) {
    deniedLogged.add(key)
    console.warn(`[qq:${bot.id}] sender not allowed — denied ${ev.authorId} (${ev.scope})`)
  }
}

function inboundEnv() {
  return {
    dataDir: dataDir(),
    hostCall,
    dedupe,
    markDelivered,
    log: (m) => console.log(`[qq] ${m}`),
    resolveSession,
    rememberSession,
    writeSession: async (sessionId, patch) => writeSession(dataDir(), sessionId, patch),
    download: ({ url, maxBytes }) => downloadAttachment({ url, maxBytes }),
    runSerialized,
    noteDenied,
    startTyping: (bot, ev) => {
      // input_notify is a C2C-only feature (the group send API has no msg_type 6).
      if (ev.scope !== 'c2c') return
      void sendTyping({ creds: botCredentials(bot), peer: peerOf(ev), scope: 'c2c', log: () => {} })
    },
    handleCommand: (env, bot, ev) => handleCommand(bot, ev),
  }
}

function peerOf(ev) {
  // `peer` already carries the `u:`/`g:` prefix; the API needs the bare openid.
  return String(ev.peer || '').replace(/^[ug]:/, '')
}

// ── pack-level commands ──

export const COMMANDS = ['/new', '/reset', '/status', '/stop', '/help']

async function handleCommand(bot, ev) {
  const cmd = String(ev.text).trim().toLowerCase().split(/\s+/)[0]
  if (!COMMANDS.includes(cmd)) return false
  const baseKey = `${bot.id}|${ev.peer}`
  const sessionId = activeSession(baseKey)
  const cfg = readConfig()
  const session = readSession(dataDir(), sessionId)
  const send = (text) =>
    sendText({
      creds: botCredentials(bot),
      scope: ev.scope,
      peer: peerOf(ev),
      text,
      msgId: ev.msgId,
      passive: passiveUsable({ msgId: ev.msgId, scope: ev.scope, receivedAt: ev.receivedAt }),
      chunkChars: bot.chunkChars,
      chunkDelayMs: bot.chunkDelayMs,
      log: () => {},
    }).catch((e) => console.warn(`[qq:${bot.id}] command reply failed: ${describeSendError(e)}`))

  if (cmd === '/new' || cmd === '/reset') {
    rotateRoom(baseKey)
    await send('已开启新会话，之前的内容还在左侧任务列表里。直接说你要做什么就行。')
    return true
  }
  if (cmd === '/status') {
    const st = connStates.get(bot.id) || {}
    const queue = readOutbox(dataDir()).filter((e) => e.botId === bot.id).length
    await send(
      [
        `机器人：${bot.label || bot.id}`,
        `连接：${st.status === 'online' ? '在线' : st.status === 'connecting' ? '连接中' : st.status === 'retrying' ? '重连中' : st.status || '未启动'}`,
        `过程消息：${cfg.replyProgress === 'chat' ? '只发进度' : cfg.replyProgress === 'verbose' ? '详细（每步）' : '只发最终回复'}`,
        queue > 0 ? `待发送：${queue} 条（对方发消息或稍后会自动补发）` : '',
        session ? '' : '本会话还没有消息记录',
      ].filter(Boolean).join('\n'),
    )
    return true
  }
  if (cmd === '/stop') {
    let stopped = false
    try {
      const res = await hostCall('agentCancel', { sessionId })
      const alreadyIdle = res?.value?.alreadyIdle === true
      stopped = res?.ok !== false && !alreadyIdle
    } catch (e) {
      console.warn(`[qq:${bot.id}] /stop failed: ${e instanceof Error ? e.message : String(e)}`)
    }
    await send(stopped ? '已停止当前任务。' : '当前没有在跑的任务。')
    return true
  }
  await send(['可用命令：', '/new — 开启新会话', '/status — 查看渠道状态', '/stop — 停止当前任务', '/help — 本说明'].join('\n'))
  return true
}

// ── outbox drain ──

const drainer = createDrainer({
  dataDir,
  config: readConfig,
  bots: { list: () => (DATA_ROOT ? readBots(dataDir()) : []), find: findBot, ready: botReady, creds: botCredentials },
  // `active` takes the BASE room key (`<botId>|<peerKey>`); the `/new` rotation
  // suffix is applied here, exactly like the inbound path, so a reply queued
  // after /new rides the CURRENT room's passive window instead of the old one.
  sessions: { active: (baseKey) => activeSession(baseKey), read: (sessionId) => readSession(dataDir(), sessionId) },
  state: {
    read: readState,
    patchBot: patchBotState,
  },
  outbox: { read: () => readOutbox(dataDir()), write: (entries) => writeOutbox(dataDir(), entries) },
  log: (m) => console.log(`[qq] ${m}`),
})

const drainOutbox = () => drainer.drain()

function startDrainTimer() {
  if (drainTimer) return
  drainTimer = setInterval(() => {
    void drainOutbox().catch(() => {})
  }, DRAIN_INTERVAL_MS)
  if (typeof drainTimer.unref === 'function') drainTimer.unref()
}

function stopDrainTimer() {
  if (!drainTimer) return
  clearInterval(drainTimer)
  drainTimer = null
}

// ── status for the UI ──

function maskPeer(peer) {
  const s = String(peer || '')
  if (s.length <= 6) return s
  return `${s.slice(0, 3)}***${s.slice(-3)}`
}

function botsStatus() {
  const bots = DATA_ROOT ? readBots(dataDir()) : []
  const queued = DATA_ROOT ? readOutbox(dataDir()) : []
  return bots.map((bot) => {
    const conn = connStates.get(bot.id) || { status: 'idle', lastError: '', lastErrorAt: 0, lastEventAt: 0, lastReadyAt: 0 }
    const st = botState(bot.id)
    return {
      ...maskBot(bot),
      state: !readConfig().enabled ? 'disabled' : !bot.enabled ? 'disabled' : !botReady(bot) ? 'incomplete' : conn.status,
      online: conn.status === 'online',
      lastError: st.lastError || conn.lastError || '',
      lastErrorAt: st.lastErrorAt || conn.lastErrorAt || 0,
      lastInboundAt: st.lastInboundAt || bot.lastInboundAt || 0,
      pending: queued.filter((e) => e.botId === bot.id).length,
      denied: st.lastDenied || null,
      deniedPreview: st.lastDenied ? maskPeer(st.lastDenied.id) : '',
    }
  })
}

function status() {
  const cfg = readConfig()
  const bots = botsStatus()
  return {
    slug: SLUG,
    enabled: cfg.enabled,
    baseUrl: cfg.baseUrl,
    replyProgress: cfg.replyProgress,
    botCount: bots.length,
    maxBots: 5,
    bots,
    config: { ...cfg },
  }
}

// ── scan-to-bind (扫码绑定) wiring ──
//
// The protocol + state machine live in pair.js / pairbind.js; this section only
// supplies the QQ-specific side effect: provision the bot and connect it. The
// scanning user's user_openid joins the new bot's allowlist (the channel is
// fail-closed by default — shared channel contract §3.7).
const pairer = createPairer({
  pollMs: pairPollMs,
  onBound: (outcome) => {
    const bot = addBot(requireDataRoot(), {
      label: 'QQ 机器人',
      enabled: true,
      appId: outcome.appId,
      appSecret: outcome.appSecret,
      dmPolicy: 'allowlist',
      allowedUserIds: outcome.userOpenid ? [outcome.userOpenid] : [],
    })
    syncConnections()
    return bot
  },
  log: (m) => console.log(`[qq] ${m}`),
  warn: (m) => console.warn(`[qq] ${m}`),
})

// ── PORT A services ──

function requireDataRoot() {
  requireRoot()
  return dataDir()
}

/** Official bot-creation page (the "sign in by scanning with phone QQ" entry).
 *  Source: https://bot.q.qq.com/wiki/agent-qqbot/ links here. */
export const QQ_PLATFORM_URL = 'https://q.qq.com/qqbot/openclaw/'

const services = {
  status: () => status(),
  config: () => readConfig(),
  // Opens the platform page in the user's real browser. The renderer has no
  // generic openExternal port, so the pack does it through electron's shell.
  openPlatform: async () => {
    const electron = await BRIDGE.require('electron')
    await electron.shell.openExternal(QQ_PLATFORM_URL)
    return { ok: true, url: QQ_PLATFORM_URL }
  },
  // Scan-to-bind (primary way to add a bot).
  pairStart: () => pairer.start(),
  pairPoll: () => {
    requireDataRoot()
    return pairer.poll()
  },
  pairCancel: () => pairer.cancel(),
  sync: async () => {
    syncConnections()
    return status()
  },
  botsList: () => ({ bots: maskBots(readBots(requireDataRoot())), maxBots: 5 }),
  botsAdd: async (args) => {
    const dir = requireDataRoot()
    const bot = addBot(dir, args || {})
    syncConnections()
    return { bot: maskBot(bot) }
  },
  botsUpdate: async (args) => {
    const dir = requireDataRoot()
    const patch = args && typeof args.patch === 'object' ? args.patch : args || {}
    const bot = updateBot(dir, args?.id, patch)
    syncConnections()
    return { bot: maskBot(bot) }
  },
  botsRemove: async (args) => {
    const dir = requireDataRoot()
    removeBot(dir, args?.id)
    stopBot(String(args?.id || ''))
    return { ok: true }
  },
  botsSetEnabled: async (args) => {
    const dir = requireDataRoot()
    const bot = setBotEnabled(dir, args?.id, args?.enabled)
    syncConnections()
    return { bot: maskBot(bot) }
  },
  botsReconnect: async (args) => {
    requireDataRoot()
    const id = String(args?.id || '')
    stopBot(id)
    const bot = findBot(readBots(requireDataRoot()), id)
    if (bot) startBot(bot)
    return { ok: true }
  },
  botsAllowPeer: async (args) => {
    const dir = requireDataRoot()
    const id = String(args?.id || '')
    if (args?.peer) {
      const bot = allowPeer(dir, id, args.peer)
      syncConnections()
      patchBotState(id, { lastDenied: null })
      return { bot: maskBot(bot) }
    }
    // No explicit peer: use the last denied one recorded by the inbound path.
    const st = botState(id)
    if (!st.lastDenied?.id) return { ok: false, message: '没有可添加的发送者' }
    const bot = allowPeer(dir, id, st.lastDenied.id)
    patchBotState(id, { lastDenied: null })
    syncConnections()
    return { bot: maskBot(bot) }
  },
  setDataRoot: async (args) => {
    const root = str(args?.root || args?.dataRoot).trim()
    if (root) DATA_ROOT = root
    if (DATA_ROOT) {
      loadDelivered()
      syncConnections()
      startDrainTimer()
    }
    return { ok: true }
  },
}

// ── send-file native tool ──

export async function sendFileTool(args, ctx) {
  requireRoot()
  const cfg = readConfig()
  if (!cfg.enabled) throw new Error('QQ 渠道未开启，先在配置页里打开')
  const filePath = str(args?.path).trim()
  if (!filePath) throw new Error('path is required')
  if (!isAbsolute(filePath)) throw new Error('path 必须是绝对路径')
  const st = statSync(filePath)
  if (!st.isFile()) throw new Error('path 不是文件')

  // Jail: never ship anything under <dataRoot>/agent (auth.json, every pack's
  // config.json — including this pack's AppSecrets).
  if (isDeniedSendPath(filePath, DATA_ROOT)) {
    throw new Error('拒绝发送 dataRoot/agent 下的文件（可能包含密钥）')
  }

  // The destination is resolved from the RUN, never guessed: sending "the most
  // recent room" would hand a file produced for peer A to peer B.
  const sid = str(ctx?.sessionId) || str(args?.sessionId)
  const session = sid ? readSession(dataDir(), sid) : null
  if (!session || !str(session.peerId) || !str(session.botId)) {
    throw new Error('当前会话不是 QQ 会话，无法确定发送对象')
  }
  const bot = findBot(readBots(dataDir()), session.botId)
  if (!bot || !botReady(bot)) throw new Error('该机器人已被删除或未启用，无法发送文件')

  const res = await sendMediaFile({
    creds: botCredentials(bot),
    scope: session.scope === 'group' ? 'group' : 'c2c',
    peer: String(session.peerId).replace(/^[ug]:/, ''),
    filePath,
    caption: str(args?.caption),
    maxFileMB: bot.maxFileMB,
    msgId: session.lastMsgId,
    passive: passiveUsable({ msgId: session.lastMsgId, scope: session.scope, receivedAt: session.lastInboundAt }),
    log: () => {},
  })
  return { status: 'ok', sent: true, via: res.via, name: filePath.split(/[\\/]/).pop(), size: st.size }
}

// ── register ──

export function register(bridge) {
  BRIDGE = bridge
  const envRoot = str(process.env['FATIAO_DATA_ROOT']).trim()
  if (envRoot) DATA_ROOT = envRoot
  if (!DATA_ROOT && bridge && typeof bridge.dataRoot === 'string') DATA_ROOT = bridge.dataRoot

  for (const [name, fn] of Object.entries(services)) bridge.registerService(name, fn)
  bridge.registerTool('send-file', sendFileTool)

  if (typeof bridge.onAgentSettled === 'function') {
    bridge.onAgentSettled(() => {
      void drainOutbox().catch(() => {})
    })
  }

  if (typeof bridge.onLifecycle === 'function') {
    bridge.onLifecycle((event) => {
      const type = event && typeof event.type === 'string' ? event.type : ''
      if (type === 'app-ready' || type === 'plugin-enabled') {
        if (!DATA_ROOT) return undefined
        loadDelivered()
        syncConnections()
        startDrainTimer()
        return undefined
      }
      if (type === 'before-quit' || type === 'plugin-disabled') {
        pairer.stop()
        stopDrainTimer()
        for (const id of [...connections.keys()]) stopBot(id, { silent: type === 'before-quit' })
        return undefined
      }
      return undefined
    })
  }

  if (DATA_ROOT) {
    loadDelivered()
    syncConnections()
    startDrainTimer()
  }

  return () => {
    pairer.stop()
    stopDrainTimer()
    for (const id of [...connections.keys()]) stopBot(id, { silent: true })
    BRIDGE = null
  }
}

