// wechat-channel/backend.js — WeChat (iLink) channel pack backend (main process).
//
// Pure ESM, node builtins only, no top-level await, no npm dependencies.
// Loaded by the host's pluginRuntime.loadPackBackend via pathToFileURL, which
// calls register(bridge) once per (re)load. The host re-applies setDataRoot
// after every reload — this module state is therefore rebuilt per load.
//
// Responsibilities (the ONLY long-poller for this bot account):
//   1. setDataRoot service                — module state + optional poll start
//   2. status / loginStart / logout / sync — renderer PORT A services
//   3. QR login state machine             — get_bot_qrcode + 1s status poll
//   4. getUpdates long poll               — dedupe / DM policy / session map /
//                                           media download / host.call('agentRun')
//   5. lifecycle                          — app-ready start, before-quit /
//                                           plugin-disabled stop (single instance)
//   6. send-file native tool              — outbound media for the current peer
//
// Outbound replies during a run are NOT sent here: the pi-extension observes
// message_end / tool hooks and sends through the same stateless outbound.js.
// This backend only writes the session mapping the extension reads.

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path'

import {
  CDN_BASE_URL,
  DedupeWindow,
  ERR_RATE_LIMIT,
  ERR_SESSION_NOT_READY,
  ERR_TOKEN_EXPIRED,
  ILINK_BASE_URL,
  ITEM_FILE,
  ITEM_IMAGE,
  ITEM_TEXT,
  ITEM_VIDEO,
  ITEM_VOICE,
} from './protocol.js'
import {
  downloadAndDecryptMedia,
  getBotQrcode,
  getQrcodeStatus,
  getUpdates,
  notifyStart,
  notifyStop,
  parseAccount,
} from './ilink.js'
import { readOutbox, writeOutbox } from './outbox.js'
import { qrMatrixText } from './qr.js'
import { clearAllSessions, listSessions, readSession, sessionIdForPeer, writeSession } from './sessionmap.js'
import { sendMediaFile, sendText, sendTyping, fetchTypingTicket } from './outbound.js'

const SLUG = 'wechat-channel'

const DEFAULTS = {
  enabled: true,
  persona: '',
  botToken: '',
  accountId: '',
  baseUrl: ILINK_BASE_URL,
  dmPolicy: 'allowlist',
  allowedUserIds: '',
  replyProgress: 'verbose',
  chunkChars: 1800,
  chunkDelayMs: 1500,
  maxFileMB: 25,
  botAgent: '',
}

// Keys this backend is allowed to write through host.call('setPluginConfig').
const CONFIG_KEYS = new Set(['enabled', 'persona', 'botToken', 'accountId', 'baseUrl', 'dmPolicy', 'allowedUserIds', 'replyProgress', 'chunkChars', 'chunkDelayMs', 'maxFileMB', 'botAgent'])

const LOGIN_TTL_MS = 300_000
const LOGIN_POLL_MS = 1_000
const LOGIN_REFRESH_MAX = 3
const LONGPOLL_MS = 35_000
const POLL_GAP_MS = 250
const RATE_LIMIT_BACKOFF_MS = 5_000
/** Stale session: clear as soon as the peer talks to the bot again (see drain). */
const SESSION_NOT_READY_COOLDOWN_MS = 20_000
const ERROR_BACKOFF_MS = 2_000
const PAUSE_ON_TOKEN_EXPIRED_MS = 60 * 60 * 1000
const TYPING_TICKET_TTL_MS = 8 * 60 * 1000
// After a -2 the queue waits this long before trying again (iLink penalties are
// minutes-scale; retrying every poll tick only burns quota).
const RATE_LIMIT_COOLDOWN_MS = 3 * 60 * 1000
// A run that is still "in flight" after this long must not block the peer's
// next message forever (a wedged run would otherwise freeze the conversation).
const RUN_STALE_MS = 5 * 60 * 1000
// Keep a stale error visible for a moment even after a good cycle, so a flapping
// network does not make the card flicker between error and healthy.
const ERROR_LINGER_MS = 60_000

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ── module state ──
// Every mutation below is guarded by generation counters: a reload / disable /
// new login bumps the generation and the old async loop then exits instead of
// keeping a second poller alive against the same bot account.

let BRIDGE = null
let DATA_ROOT = ''

let pollGen = 0
let pollRunning = false
let pollAbort = null

let loginGen = 0
let loginState = null // { qrcode, url, status, startedAt, expiresAt, qr }

// In-flight dispatches (bounded) — tracked so stopPolling can settle them.
const inFlight = new Set()
const MAX_INFLIGHT_DISPATCH = 8

function trackInFlight(promise) {
  if (inFlight.size >= MAX_INFLIGHT_DISPATCH) {
    warnOnce('inflight', `too many in-flight dispatches (${inFlight.size}); dropping the cursor is avoided, the run queue still serialises per peer`)
  }
  const p = promise.finally(() => inFlight.delete(p))
  inFlight.add(p)
}

const dedupe = new DedupeWindow()
const deniedLogged = new Set()
const warnedKeys = new Set()

// ── delivered.json ──
// The poll loop hands each message to its own task and advances the cursor
// immediately (a long agent run must not stall the long poll), so the in-memory
// dedupe window alone cannot protect a crash-restart. The last N delivered
// (peer, message_id) pairs are persisted and re-seeded on boot: a redelivered
// batch inside the dedupe window is dropped instead of running twice.
const DELIVERED_MAX = 500
let deliveredIds = []
let deliveredLoaded = false
let drainInFlight = null

function deliveredPath() {
  return join(dataDir(), 'delivered.json')
}

function loadDelivered() {
  if (deliveredLoaded) return
  deliveredLoaded = true
  if (!DATA_ROOT) return
  const raw = readJsonFile(deliveredPath(), { ids: [] })
  const ids = Array.isArray(raw?.ids) ? raw.ids.filter((x) => typeof x === 'string') : []
  deliveredIds = ids.slice(-DELIVERED_MAX)
  // Seed the window so the ids count as "seen" at boot time.
  for (const key of deliveredIds) dedupe.isDuplicate(`id:${key}`)
}

function markDelivered(peer, id) {
  const key = `${peer}:${id}`
  if (deliveredIds.includes(key)) return
  deliveredIds.push(key)
  if (deliveredIds.length > DELIVERED_MAX) deliveredIds = deliveredIds.slice(-DELIVERED_MAX)
  try {
    writeJsonAtomic(deliveredPath(), { ids: deliveredIds })
  } catch (e) {
    warnOnce('delivered-write', `delivered.json write failed: ${e instanceof Error ? e.message : String(e)}`)
  }
}

// ── small helpers ──

function warnOnce(key, message) {
  if (warnedKeys.has(key)) return
  warnedKeys.add(key)
  console.warn(`[wechat] ${message}`)
}

/** Long-poll client timeouts and stop-aborts are control flow, not errors. */
function isAbortLike(e) {
  const name = e?.name || e?.constructor?.name || ''
  return (
    name === 'AbortError' ||
    name === 'TimeoutError' ||
    e?.code === 'ABORT_ERR' ||
    e?.code === 'ETIMEDOUT' ||
    e?.code === 'UND_ERR_CONNECT_TIMEOUT' ||
    e?.code === 'UND_ERR_SOCKET'
  )
}

/** `message (op)` — the failing iLink endpoint, so logs are actionable. */
function describeError(e) {
  const base = e instanceof Error ? e.message : String(e)
  const op = e && typeof e === 'object' ? e.op : undefined
  return op && !base.includes(String(op)) ? `${base} (${op})` : base
}

function slugDir() {
  return join(DATA_ROOT, 'agent', 'plugins', SLUG)
}
function configPath() {
  return join(slugDir(), 'config.json')
}
function dataDir() {
  return join(slugDir(), 'data')
}
function statePath() {
  return join(dataDir(), 'state.json')
}
function syncPath() {
  return join(dataDir(), 'sync.json')
}
function accountPath() {
  return join(dataDir(), 'account.json')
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

function numIn(v, dflt, lo, hi) {
  const n = Number(v)
  if (!Number.isFinite(n)) return dflt
  return Math.min(hi, Math.max(lo, Math.trunc(n)))
}

function str(v) {
  return typeof v === 'string' ? v : ''
}

/** Tolerant config read; never throws (fresh installs have no config.json). */
function readConfig() {
  const raw = DATA_ROOT ? readJsonFile(configPath(), {}) : {}
  return {
    // Absent key = enabled: the host-level plugin Switch is the real on/off, and
    // the pair flow turns this flag on explicitly.
    enabled: raw.enabled !== false,
    // Per-channel persona: when set, the pi-extension swaps the whole system
    // prompt for this text (WeChat sessions only).
    persona: str(raw.persona),
    botToken: str(raw.botToken),
    accountId: str(raw.accountId),
    baseUrl: str(raw.baseUrl) || ILINK_BASE_URL,
    dmPolicy: raw.dmPolicy === 'open' ? 'open' : 'allowlist',
    allowedUserIds: str(raw.allowedUserIds),
    replyProgress:
      raw.replyProgress === 'off' ? 'off' : raw.replyProgress === 'chat' ? 'chat' : 'verbose',
    chunkChars: numIn(raw.chunkChars, DEFAULTS.chunkChars, 200, 2000),
    chunkDelayMs: numIn(raw.chunkDelayMs, DEFAULTS.chunkDelayMs, 0, 60_000),
    maxFileMB: numIn(raw.maxFileMB, DEFAULTS.maxFileMB, 1, 100),
    botAgent: str(raw.botAgent),
  }
}

/**
 * Persists ONLY the declared keys present in `patch` (host setPluginConfig is
 * a merge, but we still keep the patch minimal so a concurrent renderer save
 * cannot be clobbered by stale values we did not intend to touch).
 */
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
    return Promise.reject(new Error('wechat-channel: host bridge unavailable'))
  }
  return Promise.resolve(BRIDGE.host.call(name, args))
}

function requireRoot() {
  if (!DATA_ROOT) throw new Error('wechat-channel: dataRoot not initialized')
  return DATA_ROOT
}

// ── state.json ──

function readState() {
  const s = DATA_ROOT ? readJsonFile(statePath(), {}) : {}
  return {
    pausedUntil: Number.isFinite(s.pausedUntil) ? Number(s.pausedUntil) : 0,
    lastError: str(s.lastError),
    lastErrorAt: Number.isFinite(s.lastErrorAt) ? Number(s.lastErrorAt) : 0,
    lastEventAt: Number.isFinite(s.lastEventAt) ? Number(s.lastEventAt) : 0,
    rateLimitedUntil: Number.isFinite(s.rateLimitedUntil) ? Number(s.rateLimitedUntil) : 0,
    qr: s.qr && typeof s.qr === 'object' ? s.qr : null,
  }
}

function writeState(patch) {
  if (!DATA_ROOT) return
  const next = { ...readState(), ...(patch || {}) }
  try {
    writeJsonAtomic(statePath(), next)
  } catch (e) {
    warnOnce('state-write', `state.json write failed: ${e instanceof Error ? e.message : String(e)}`)
  }
}

function recordError(err) {
  // Client-side long-poll / socket timeouts are normal control flow, not
  // failures: the QR-status poll and getUpdates both hit their client timeout
  // on an idle channel, and surfacing that as "最近错误: This operation was
  // aborted" right after pairing is pure noise.
  if (isAbortLike(err)) return
  writeState({ lastError: describeError(err), lastErrorAt: Date.now() })
}

/** Called after a healthy cycle: drop a stale error once it has lingered. */
function clearStaleError() {
  const st = readState()
  if (st.lastError && Date.now() - st.lastErrorAt > ERROR_LINGER_MS) {
    writeState({ lastError: '', lastErrorAt: 0 })
  }
}

// ── sync.json (long poll cursor) ──

function readSyncBuf() {
  const s = DATA_ROOT ? readJsonFile(syncPath(), {}) : {}
  return str(s.getUpdatesBuf)
}

function writeSyncBuf(buf) {
  if (!DATA_ROOT) return
  writeJsonAtomic(syncPath(), { getUpdatesBuf: String(buf ?? '') })
}

// ── inbound message decoding ──

function itemListOf(msg) {
  if (Array.isArray(msg?.item_list)) return msg.item_list
  if (Array.isArray(msg?.items)) return msg.items
  return []
}

function msgId(msg) {
  const v = msg?.message_id ?? msg?.msg_id ?? msg?.svr_id
  return v === undefined || v === null ? '' : String(v)
}

function msgPeer(msg) {
  return str(msg?.from_user_id || msg?.from || msg?.ilink_user_id)
}

function contextTokenOf(msg) {
  return str(msg?.context_token || msg?.contextToken)
}

function hasRef(msg, item) {
  return Boolean(
    msg?.ref_msg ||
      msg?.ref_msg_id ||
      item?.ref_msg ||
      item?.ref_msg_id ||
      item?.text_item?.ref_msg ||
      item?.text_item?.ref_msg_id,
  )
}

/** Concatenates text_item payloads; prefixes `[引用] ` when the message quotes one. */
function extractText(msg, items) {
  const parts = []
  let ref = false
  for (const it of items) {
    if (Number(it?.type) !== ITEM_TEXT) continue
    const t = it?.text_item?.text
    if (typeof t === 'string' && t !== '') parts.push(t)
    if (hasRef(msg, it)) ref = true
  }
  let text = parts.join('\n')
  if (text && ref) text = `[引用] ${text}`
  return text
}

const MEDIA_KIND_BY_ITEM = new Map([
  [ITEM_IMAGE, { kind: 'image', key: 'image_item', ext: '.jpg', label: '[图片]' }],
  [ITEM_VIDEO, { kind: 'video', key: 'video_item', ext: '.mp4', label: '[视频]' }],
  [ITEM_VOICE, { kind: 'voice', key: 'voice_item', ext: '.silk', label: '[语音]' }],
  [ITEM_FILE, { kind: 'file', key: 'file_item', ext: '.bin', label: '[文件]' }],
])

function sanitizeName(name, fallback) {
  const base = basename(String(name || '')).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim()
  const clipped = base.length > 120 ? base.slice(0, 120) : base
  return clipped || fallback
}

function uniqueName(dir, name) {
  const ext = extname(name)
  const stem = ext ? name.slice(0, -ext.length) : name
  let candidate = name
  for (let i = 2; existsSync(join(dir, candidate)); i++) {
    candidate = `${stem}-${i}${ext}`
    // Never fall back to overwriting: after 1000 collisions add a unique tail.
    if (i > 1000) {
      candidate = `${stem}-${createHash('sha1').update(`${name}:${i}`).digest('hex').slice(0, 6)}${ext}`
      break
    }
  }
  return candidate
}

/** Parses the media items of one message into download descriptors. */
function inboundMedia(items) {
  const out = []
  let n = 0
  for (const it of items) {
    const spec = MEDIA_KIND_BY_ITEM.get(Number(it?.type))
    if (!spec) continue
    const payload = it?.[spec.key]
    if (!payload) continue
    n++
    const rawName = payload.file_name || payload.fileName
    const name = sanitizeName(rawName, `${spec.kind}-${n}${spec.ext}`)
    out.push({ kind: spec.kind, label: spec.label, payload, name })
  }
  return out
}

function itemsSignature(items) {
  return items
    .map((it) => {
      const payload =
        it?.file_item || it?.image_item || it?.video_item || it?.voice_item || {}
      const media = payload?.media || {}
      const name = payload?.file_name ?? payload?.fileName ?? ''
      const size = payload?.len ?? payload?.mid_size ?? payload?.video_size ?? ''
      const key = media?.encrypt_query_param ?? ''
      return `${Number(it?.type) ?? '?'}:${name}:${size}:${key}`
    })
    .join('|')
}

/** Local `YYYYMMDDHHmmss` — title for a first message that carries no text.
 *  Same shape as the in-app file-only send (renderer `sessionStampTitle`). */
function clockTitle(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
}

function mediaGoal(media) {
  return media.map((m) => `${m.label} ${m.name}`).join('；')
}

// ── DM policy ──

/** The WeChat account that scanned the QR. Always allowed (the owner). */
function readOwnerId() {
  const a = DATA_ROOT ? readJsonFile(accountPath(), {}) : {}
  return str(a?.userId)
}

function parseAllowlist(raw) {
  return String(raw || '')
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

/** Fail-closed: an empty allowlist denies everyone (logged once per peer). */
function peerAllowed(cfg, peer) {
  if (cfg.dmPolicy === 'open') return true
  // The owner who paired this bot never needs to be listed by hand: scanning the
  // QR code IS the pairing, and the DM is the user's own chat.
  if (peer && peer === readOwnerId()) return true
  const list = parseAllowlist(cfg.allowedUserIds)
  if (list.length === 0) {
    if (!deniedLogged.has(`empty:${peer}`)) {
      deniedLogged.add(`empty:${peer}`)
      console.warn(`[wechat] allowlist is empty and dmPolicy=allowlist — denied peer ${peer}`)
    }
    return false
  }
  const ok = list.includes(peer)
  if (!ok && !deniedLogged.has(peer)) {
    deniedLogged.add(peer)
    console.warn(`[wechat] peer not in allowlist — denied ${peer}`)
  }
  return ok
}

// ── rooms (chat sessions) ──
// One fatiao session per WeChat peer by default; `/new` rotates to the next one
// so a fresh topic starts with a clean context while the old session stays in
// the fatiao sidebar untouched.

function roomsPath() {
  return join(dataDir(), 'rooms.json')
}

function readRooms() {
  const r = DATA_ROOT ? readJsonFile(roomsPath(), {}) : {}
  return r && typeof r === 'object' && !Array.isArray(r) ? r : {}
}

function roomIndex(peer) {
  const n = Number(readRooms()[peer])
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0
}

function sessionIdForRoom(peer) {
  const n = roomIndex(peer)
  return sessionIdForPeer(n > 0 ? `${peer}#${n}` : peer)
}

// ── sticky session id ──
// `ensureSessionDir` NEVER resurrects a tombstoned id: it allocates a fresh one
// and hands it back. Without remembering that, every later message would ask for
// the tombstoned id again and get yet another brand-new session (observed:
// "every dev restart the bot opens a new conversation"). So the first rebound id
// is persisted per room and reused from then on — the chat continues where it
// left off even after the original id was deleted.
function sessionIdsPath() {
  return join(dataDir(), 'session-ids.json')
}

function roomKeyFor(peer) {
  const n = roomIndex(peer)
  return n > 0 ? `${peer}#${n}` : peer
}

function readResolvedIds() {
  const r = DATA_ROOT ? readJsonFile(sessionIdsPath(), {}) : {}
  return r && typeof r === 'object' && !Array.isArray(r) ? r : {}
}

function rememberSessionId(roomKey, sessionId) {
  try {
    writeJsonAtomic(sessionIdsPath(), { ...readResolvedIds(), [roomKey]: sessionId })
  } catch (e) {
    warnOnce('session-ids-write', `session-ids.json write failed: ${describeError(e)}`)
  }
}

function forgetSessionId(roomKey) {
  const all = readResolvedIds()
  if (!(roomKey in all)) return
  delete all[roomKey]
  try {
    writeJsonAtomic(sessionIdsPath(), all)
  } catch (e) {
    warnOnce('session-ids-write', `session-ids.json write failed: ${describeError(e)}`)
  }
}

/** The session this room actually talks to (remembered rebound id, else derived). */
function activeSessionId(peer) {
  const key = roomKeyFor(peer)
  const remembered = str(readResolvedIds()[key])
  return remembered || sessionIdForRoom(peer)
}

function rotateRoom(peer) {
  const next = { ...readRooms(), [peer]: roomIndex(peer) + 1 }
  try {
    writeJsonAtomic(roomsPath(), next)
  } catch (e) {
    warnOnce('rooms-write', `rooms.json write failed: ${describeError(e)}`)
  }
  // The new room starts from a fresh derived id: drop any stale remembered one.
  forgetSessionId(roomKeyFor(peer))
  return sessionIdForRoom(peer)
}

/** Slash commands the pack answers itself (never sent to the agent). */
export const COMMANDS = ['/new', '/reset', '/status', '/stop', '/help']

/** `/new` · `/status` · `/stop` · `/help` — handled in the pack. */
async function handleCommand(cfg, peer, text) {
  const cmd = text.trim().toLowerCase().split(/\s+/)[0]
  if (!COMMANDS.includes(cmd)) return false
  const session = readSession(dataDir(), activeSessionId(peer))
  const ctx = {
    baseUrl: cfg.baseUrl,
    token: cfg.botToken,
    peer,
    contextToken: str(session?.lastContextToken) || undefined,
    chunkChars: cfg.chunkChars,
    chunkDelayMs: cfg.chunkDelayMs,
    botAgent: cfg.botAgent || undefined,
  }
  let reply = ''
  if (cmd === '/new' || cmd === '/reset') {
    rotateRoom(peer)
    reply = '已开启新会话，之前的内容还在左侧任务列表里。直接说你要做什么就行。'
  } else if (cmd === '/status') {
    const st = readState()
    const state = uiState(cfg, st)
    reply = [
      `状态：${state}`,
      `过程消息：${cfg.replyProgress === 'chat' ? '只发进度' : cfg.replyProgress === 'verbose' ? '详细（每步）' : '只发最终回复'}`,
      st.pausedUntil > Date.now() ? '登录过期，发消息给机器人不会触发运行，请在配置页重新扫码。' : '',
    ]
      .filter(Boolean)
      .join('\n')
  } else if (cmd === '/stop') {
    let stopped = false
    try {
      const res = await hostCall('agentCancel', { sessionId: activeSessionId(peer) })
      const alreadyIdle = res?.value?.alreadyIdle === true
      stopped = res?.ok !== false && !alreadyIdle
    } catch (e) {
      console.warn(`[wechat] /stop failed: ${describeError(e)}`)
    }
    reply = stopped ? '已停止当前任务。' : '当前没有在跑的任务。'
  } else {
    reply = [
      '可用命令：',
      '/new — 开启新会话',
      '/status — 查看渠道状态',
      '/stop — 停止当前任务',
      '/help — 本说明',
    ].join('\n')
  }
  await sendText({ ...ctx, text: reply }).catch((e) => {
    console.warn(`[wechat] command reply failed: ${describeError(e)}`)
  })
  return true
}

// ── typing indicator ──

/** Best-effort "typing…" in the WeChat client while the agent works. */
async function startTyping(cfg, peer, sessionId) {
  try {
    const session = readSession(dataDir(), sessionId)
    if (!session) return
    const ctx = {
      baseUrl: cfg.baseUrl,
      token: cfg.botToken,
      peer,
      contextToken: str(session.lastContextToken) || undefined,
      botAgent: cfg.botAgent || undefined,
    }
    let ticket = str(session.typingTicket)
    const at = Number(session.typingTicketAt) || 0
    if (!ticket || Date.now() - at > TYPING_TICKET_TTL_MS) {
      ticket = await fetchTypingTicket(ctx)
      if (ticket) writeSession(dataDir(), sessionId, { typingTicket: ticket, typingTicketAt: Date.now() })
    }
    if (!ticket) return
    await sendTyping({ ...ctx, ticket, status: 1 })
  } catch (e) {
    // The typing ticket is optional; never let it break a dispatch.
    console.warn(`[wechat] typing start failed: ${describeError(e)}`)
  }
}

/**
 * Drains queued outbound messages (rate-limited replies carry over from the
 * extension). Runs on the poll cadence so a burst never loses the final reply;
 * one rate limit stops the drain and the rest waits for the next cycle.
 */
async function drainOutbox(cfg) {
  // Single-flight: the poll tick and agent_settled both call this, and two
  // concurrent drains would send the same entry twice.
  if (drainInFlight) return drainInFlight
  drainInFlight = drainOutboxInner(cfg).finally(() => {
    drainInFlight = null
  })
  return drainInFlight
}

/** Identity of one queue entry (stable while the drain rewrites the file). */
function outboxKey(e) {
  return `${str(e.kind)}|${str(e.peer)}|${Number(e.ts) || 0}|${str(e.text ?? e.path)}`
}

async function drainOutboxInner(cfg) {
  if (!cfg.enabled || !cfg.botToken) return 0
  // iLink's send quota can stay exhausted for a long time; do not hammer it on
  // every poll tick (each attempt costs 3 retries server-side).
  const st = readState()
  if (st.rateLimitedUntil > Date.now()) return 0
  const entries = readOutbox(dataDir())
  if (entries.length === 0) return 0
  const deliveredKeys = new Set()
  const consumedKeys = new Set()
  const upserts = new Map()
  let delivered = 0
  let rateLimited = false
  for (const e of entries) {
    const key = outboxKey(e)
    if (rateLimited) continue
    const peer = str(e.peer)
    if (!peer) {
      consumedKeys.add(key)
      continue
    }
    const session = readSession(dataDir(), activeSessionId(peer))
    const ctx = {
      baseUrl: cfg.baseUrl,
      token: cfg.botToken,
      peer,
      chunkChars: cfg.chunkChars,
      chunkDelayMs: cfg.chunkDelayMs,
      botAgent: cfg.botAgent || undefined,
      contextToken: str(session?.lastContextToken) || undefined,
    }
    try {
      if (e.kind === 'file') {
        await sendMediaFile({ ...ctx, filePath: str(e.path), caption: str(e.caption), maxFileMB: cfg.maxFileMB })
      } else {
        await sendText({ ...ctx, text: str(e.text) })
      }
      delivered++
      deliveredKeys.add(key)
    } catch (err) {
      const isRateLimit = err?.code === ERR_RATE_LIMIT
      const notReady = err?.code === ERR_SESSION_NOT_READY
      if (isRateLimit || notReady) {
        rateLimited = true
        // Same gate, two horizons: a frequency limit needs minutes, a stale
        // session clears as soon as the peer messages the bot again.
        writeState({ rateLimitedUntil: Date.now() + (notReady ? SESSION_NOT_READY_COOLDOWN_MS : RATE_LIMIT_COOLDOWN_MS) })
      }
      // Neither is an attempt: the account is throttled / the session is stale,
      // our entry is fine — only real failures may age an entry out.
      const attempts = isRateLimit || notReady ? Number(e.attempts) || 0 : (Number(e.attempts) || 0) + 1
      if (attempts > 20) {
        console.warn(`[wechat] outbox entry dropped after ${attempts} attempts: ${describeError(err)}`)
        consumedKeys.add(key)
        continue
      }
      if (e.kind === 'text') {
        const remaining = Array.isArray(err?.remaining) && err.remaining.length ? err.remaining : [str(e.text)]
        if (remaining.length === 1 && remaining[0] === str(e.text)) {
          upserts.set(key, { ...e, attempts, lastError: describeError(err) })
        } else {
          consumedKeys.add(key)
          for (const chunk of remaining) {
            const next = { ...e, text: chunk, attempts, lastError: describeError(err) }
            upserts.set(outboxKey(next), next)
          }
        }
      } else {
        upserts.set(key, { ...e, attempts, lastError: describeError(err) })
      }
    }
  }
  // Re-read before writing: entries the extension appended while we were sending
  // must survive (a blind snapshot write would clobber them).
  const merged = []
  const seen = new Set()
  for (const e of readOutbox(dataDir())) {
    const key = outboxKey(e)
    if (deliveredKeys.has(key) || consumedKeys.has(key)) continue
    const updated = upserts.get(key)
    if (updated) {
      merged.push(updated)
      seen.add(key)
      continue
    }
    merged.push(e)
  }
  for (const [key, entry] of upserts) {
    if (!seen.has(key)) merged.push(entry)
  }
  writeOutbox(dataDir(), merged)
  if (delivered > 0 || merged.length !== entries.length) {
    console.log(`[wechat] outbox: delivered ${delivered}, pending ${merged.length}`)
  }
  return delivered
}

// ── per-peer run serialization ──
// Messages of one chat run in order, one at a time: the agent's own queue would
// otherwise swallow the second message into the first run (and the app shows it
// twice). A wedged run is skipped after RUN_STALE_MS so a chat can never freeze.
const runChains = new Map()
const runStartedAt = new Map()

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

// ── poll loop ──

async function startPolling() {
  const cfg = readConfig()
  if (!cfg.enabled || !cfg.botToken) return status()
  const st = readState()
  if (st.pausedUntil > Date.now()) return status()
  if (pollRunning) return status()
  loadDelivered()
  const gen = ++pollGen
  pollRunning = true
  pollAbort = new AbortController()
  // Best-effort lifecycle notice: the server may require a per-client-session
  // hello before it routes messages, and after a process restart we start
  // polling from a saved token with no QR confirm. Never blocks the loop.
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
      await notifyStop({ baseUrl: cfg.baseUrl, token: cfg.botToken, botAgent: cfg.botAgent || undefined, timeoutMs: 3000 }).catch(() => {})
    }
  }
}

async function pollLoop(gen, signal) {
  while (pollRunning && gen === pollGen) {
    const cfg = readConfig()
    if (!cfg.enabled || !cfg.botToken) break
    const startedAt = Date.now()
    let res
    try {
      res = await getUpdates({
        baseUrl: cfg.baseUrl,
        token: cfg.botToken,
        syncBuf: readSyncBuf(),
        timeoutMs: LONGPOLL_MS,
        signal,
        botAgent: cfg.botAgent || undefined,
      })
    } catch (e) {
      if (!pollRunning || gen !== pollGen) break
      if (e?.code === ERR_TOKEN_EXPIRED) {
        writeState({
          pausedUntil: Date.now() + PAUSE_ON_TOKEN_EXPIRED_MS,
          lastError: '登录已过期（-14）：请重新扫码登录',
          lastErrorAt: Date.now(),
        })
        console.warn('[wechat] token expired (-14): polling paused for 1h until re-login')
        break
      }
      // A client-side long-poll timeout / stop-abort is normal control flow and
      // must not surface as "最近错误: This operation was aborted" in the UI.
      if (isAbortLike(e)) continue
      recordError(e)
      await sleep(e?.code === ERR_RATE_LIMIT ? RATE_LIMIT_BACKOFF_MS : ERROR_BACKOFF_MS)
      continue
    }
    if (!pollRunning || gen !== pollGen) break

    const msgs = Array.isArray(res.msgs) ? res.msgs : []
    // Hand every message to its own task and advance the cursor immediately:
    // awaiting a full agent run here would stall the long poll for minutes and
    // a crash mid-run would re-deliver the whole batch (empty in-memory dedupe
    // on restart). Per-peer ordering is enforced by the agent's own queue.
    for (const msg of msgs) {
      if (!pollRunning || gen !== pollGen) break
      trackInFlight(dispatchMessage(msg, cfg).catch((e) => recordError(e)))
    }
    // Cursor persists ONLY after the batch has been handed off.
    if (res.get_updates_buf !== undefined && res.get_updates_buf !== null) {
      writeSyncBuf(res.get_updates_buf)
    }
    writeState({ lastEventAt: Date.now() })
    clearStaleError()
    // Retry anything the extension could not send (rate limits) on the poll cadence.
    void drainOutbox(readConfig()).catch(() => {})
    // Minimum gap between rounds. The real server holds the long poll for ~35s,
    // but a misbehaving (or fake) endpoint answering instantly must not turn
    // this loop into a CPU spin that starves the rest of the process.
    const elapsed = Date.now() - startedAt
    if (elapsed < POLL_GAP_MS) await sleep(POLL_GAP_MS - elapsed)
  }
  if (gen === pollGen) pollRunning = false
}

async function dispatchMessage(msg, cfg) {
  const peer = msgPeer(msg)
  if (!peer) return
  if (cfg.accountId && peer === cfg.accountId) return

  const items = itemListOf(msg)
  const text = extractText(msg, items)
  const id = msgId(msg)
  // Identity dedupe is primary. The content fingerprint exists only for the
  // upstream redelivery case where the same message comes back with a NEW id
  // (or none at all), so it must never run for a message that carried an id:
  // two identical "好的" replies are legitimate and both must be delivered.
  if (id) {
    if (dedupe.isDuplicate(`id:${peer}:${id}`)) return
    // Persist before the (long) dispatch: a crash mid-run must not replay it.
    markDelivered(peer, id)
  } else {
    const fingerprintSource = text || itemsSignature(items)
    const fingerprint = createHash('md5').update(fingerprintSource, 'utf8').digest('hex')
    if (dedupe.isDuplicate(`content:${peer}:${fingerprint}`)) return
  }

  if (!peerAllowed(cfg, peer)) return

  try {
    // Serialize the WHOLE delivery per peer (media download included): the agent
    // must see messages in arrival order, and a media-bearing message must not
    // overtake an earlier text one.
    await chainPerPeer(peer, () => deliverMessage(msg, cfg, peer, items, text))
  } catch (e) {
    recordError(e)
    await replyFailure(cfg, peer, e)
  }
}

// ── per-peer delivery chain ──
// One delivery at a time per chat: media download + agentRun happen in arrival
// order, so a file never overtakes the message that came before it.
const peerChains = new Map()

function chainPerPeer(peer, fn) {
  const prev = peerChains.get(peer) || Promise.resolve()
  const run = prev.then(fn, fn)
  const guard = run.catch(() => {})
  peerChains.set(peer, guard)
  void guard.then(() => {
    if (peerChains.get(peer) === guard) peerChains.delete(peer)
  })
  return run
}

function truncateReason(err) {
  const s = (err instanceof Error ? err.message : String(err ?? '')).replace(/\s+/g, ' ').trim()
  return s.length > 120 ? s.slice(0, 119) + '…' : s
}

/**
 * Best-effort "something went wrong" line so a failed turn is never silent
 * (the message has already been consumed from the cursor by the time we know).
 */
async function replyFailure(cfg, peer, err) {
  try {
    if (!cfg.enabled || !cfg.botToken) return
    const session = readSession(dataDir(), activeSessionId(peer))
    await sendText({
      baseUrl: cfg.baseUrl,
      token: cfg.botToken,
      peer,
      text: `⚠️ 处理失败，请稍后重试（${truncateReason(err)}）`,
      contextToken: str(session?.lastContextToken) || undefined,
      chunkChars: cfg.chunkChars,
      chunkDelayMs: cfg.chunkDelayMs,
      botAgent: cfg.botAgent || undefined,
    })
  } catch (e) {
    console.warn(`[wechat] failure notice failed: ${e instanceof Error ? e.message : String(e)}`)
  }
}

async function deliverMessage(msg, cfg, peer, items, text) {
  // Pack-level slash commands never reach the agent (and never touch media).
  if (String(text).trim().startsWith('/') && (await handleCommand(cfg, peer, text))) return

  const media = inboundMedia(items)
  if (!text && media.length === 0) return // nothing to deliver
  const sessionId = activeSessionId(peer)
  // A file-only first message is titled by the wall-clock stamp; later messages
  // never carry a title at all (the host stamps it write-once).
  const firstMessage = text || clockTitle()
  // The index title is write-once, but the host re-broadcasts whatever text we
  // pass here as the live row title — so only the FIRST message of a conversation
  // may carry it (otherwise the sidebar label follows every new message).
  const isNewSession = !readSession(dataDir(), sessionId)

  const ensured = await hostCall('ensureSessionDir', {
    sessionId,
    ...(isNewSession ? { firstMessage } : {}),
    permissionMode: { approvals: 'auto' },
  })
  const runSessionId = str(ensured?.sessionId) || sessionId
  if (runSessionId !== sessionId) {
    // Tombstoned id → the host allocated a fresh session. Stick to it, or every
    // later message would spawn yet another conversation.
    console.warn(`[wechat] session id rebound: ${sessionId} -> ${runSessionId} (sticking with the new one)`)
    rememberSessionId(roomKeyFor(peer), runSessionId)
  }

  const attachments = []
  const failed = []
  if (media.length > 0) {
    const sessionDir = str(ensured?.absolutePath)
    let uploads = ''
    if (sessionDir) {
      uploads = join(sessionDir, 'uploads')
      mkdirSync(uploads, { recursive: true })
    }
    for (const m of media) {
      try {
        if (!uploads) throw new Error('session directory unavailable')
        const buf = await downloadAndDecryptMedia({
          cdnBaseUrl: CDN_BASE_URL,
          media: m.payload,
          // Bounded read: an allowlisted peer must not be able to OOM the host
          // with a giant attachment.
          maxBytes: Math.max(cfg.maxFileMB, 25) * 1024 * 1024,
        })
        const name = uniqueName(uploads, m.name)
        writeFileSync(join(uploads, name), buf)
        attachments.push({ name, relPath: `uploads/${name}`, size: buf.length })
      } catch (e) {
        failed.push(m.name)
        console.warn(`[wechat] media download failed (${m.name}): ${e instanceof Error ? e.message : String(e)}`)
      }
    }
  }

  const prev = readSession(dataDir(), runSessionId)
  writeSession(dataDir(), runSessionId, {
    sessionId: runSessionId,
    peerId: peer,
    accountId: cfg.accountId,
    chatType: 'direct',
    lastContextToken: contextTokenOf(msg) || str(prev?.lastContextToken),
    lastInboundAt: Date.now(),
    })

  // Show "typing…" in the WeChat client while the agent works.
  void startTyping(cfg, peer, runSessionId)

  // When files arrived, the host appends its own `[附件] name (uploads/…) — 可用
  // read …` note to the goal, so the goal itself stays text-only (no placeholder
  // line and no duplicated file name).
  let goal = text
  if (!goal && media.length > 0 && attachments.length === 0) goal = mediaGoal(media)
  if (failed.length > 0) goal += `\n（附件下载失败：${failed.join('、')}）`

  const opts = {
    sessionId: runSessionId,
    goal,
    permissionMode: { approvals: 'auto' },
  }
  if (attachments.length > 0) opts.attachments = attachments
  const res = await runSerialized(runSessionId, () => hostCall('agentRun', opts))
  if (res && res.ok === false) {
    // Tell the user instead of failing silently in the fatiao UI only.
    await replyFailure(cfg, peer, new Error(str(res.message) || 'agent run failed'))
  }
}

// ── QR login ──

function loginActive() {
  if (!loginState) return false
  return loginState.status === 'wait' || loginState.status === 'scaned' || loginState.status === 'scaned_but_redirect'
}

function setLoginState(patch) {
  loginState = { ...loginState, ...patch }
  writeState({ qr: loginState })
}

function stopLoginPoll() {
  loginGen++
  loginState = null
}

function normalizeBase(host) {
  const s = String(host || '').trim()
  if (!s) return ILINK_BASE_URL
  return /^https?:\/\//i.test(s) ? s.replace(/\/+$/, '') : `https://${s.replace(/\/+$/, '')}`
}

async function loginStart() {
  requireRoot()
  stopLoginPoll()
  // Capture the generation BEFORE any await: an overlapping second loginStart
  // bumps loginGen synchronously, and a late capture would adopt the new one —
  // leaving two flows racing to write config and call notifyStart.
  const gen = loginGen
  const cfg = readConfig()
  const base = cfg.baseUrl || ILINK_BASE_URL
  const qr = await getBotQrcode({ baseUrl: base, localTokenList: [] })
  const content = str(qr.qrcode_img_content) || str(qr.qrcode)
  if (!content) throw new Error('登录接口没有返回二维码内容')
  if (gen !== loginGen) return status() // superseded while awaiting
  const qrcode = str(qr.qrcode)
  loginState = {
    qrcode,
    url: content,
    status: 'wait',
    startedAt: Date.now(),
    expiresAt: Date.now() + LOGIN_TTL_MS,
    qr: qrMatrixText(content),
  }
  writeState({ qr: loginState })
  void loginPollFlow(gen, base, qrcode).catch((e) => {
    recordError(e)
    if (gen === loginGen) setLoginState({ status: 'error' })
  })
  return { qr: loginState.qr, expiresInMs: LOGIN_TTL_MS }
}

async function loginPollFlow(gen, base, initialQrcode) {
  let currentQr = initialQrcode
  let pollBase = base
  let refreshes = 0
  const deadline = Date.now() + LOGIN_TTL_MS

  while (gen === loginGen && Date.now() < deadline) {
    await sleep(LOGIN_POLL_MS)
    if (gen !== loginGen) return

    let st
    try {
      st = await getQrcodeStatus({ baseUrl: pollBase, qrcode: currentQr })
    } catch (e) {
      if (gen !== loginGen) return
      recordError(e)
      continue
    }
    if (gen !== loginGen) return

    const status = str(st?.status)
    if (status === 'wait' || status === 'scaned') {
      if (loginState && loginState.status !== status) setLoginState({ status })
      continue
    }
    if (status === 'scaned_but_redirect') {
      if (str(st.redirect_host)) pollBase = normalizeBase(st.redirect_host)
      if (loginState && loginState.status !== status) setLoginState({ status })
      continue
    }
    if (status === 'expired') {
      if (refreshes >= LOGIN_REFRESH_MAX) {
        setLoginState({ status: 'expired' })
        return
      }
      refreshes++
      try {
        const fresh = await getBotQrcode({ baseUrl: base, localTokenList: [] })
        if (gen !== loginGen) return // logged out / restarted while we awaited
        currentQr = str(fresh.qrcode)
        setLoginState({
          status: 'wait',
          qrcode: currentQr,
          url: str(fresh.qrcode_img_content) || currentQr,
          qr: qrMatrixText(str(fresh.qrcode_img_content) || currentQr),
          expiresAt: Date.now() + LOGIN_TTL_MS,
        })
      } catch (e) {
        recordError(e)
      }
      continue
    }
    if (status === 'verify_code_blocked') {
      setLoginState({ status: 'error' })
      recordError(new Error('登录被验证码拦截（verify_code_blocked），请在微信里按提示操作后重试'))
      return
    }
    if (status === 'confirmed') {
      await finishLogin(gen, st, base)
      return
    }
    // Unknown status: keep waiting; the TTL bounds the loop.
  }
  if (gen === loginGen && loginState) setLoginState({ status: 'expired' })
}

/**
 * Config patch applied after a successful QR confirm (pure — unit-tested).
 * Pairing is the whole setup: turn the channel on, switch to allowlist-only and
 * record the WeChat account that scanned the QR — but never overwrite an
 * allowlist the user already curated.
 */
export function pairingPatch(cfg, acc) {
  const patch = {}
  if (acc?.token && acc.token !== cfg.botToken) patch.botToken = acc.token
  if (acc?.accountId && acc.accountId !== cfg.accountId) patch.accountId = acc.accountId
  const accountBase = normalizeBase(acc?.baseUrl)
  if (acc?.baseUrl && accountBase !== cfg.baseUrl) patch.baseUrl = accountBase
  if (cfg.enabled !== true) patch.enabled = true
  if (acc?.userId && !parseAllowlist(cfg.allowedUserIds).length) {
    patch.allowedUserIds = acc.userId
    // Only the FIRST pairing forces allowlist-only; an existing config keeps the
    // policy the user picked (e.g. open) across re-pairs.
    if (!cfg.accountId) patch.dmPolicy = 'allowlist'
  }
  return patch
}

async function finishLogin(gen, confirmed, base) {
  const acc = parseAccount(confirmed)
  const patch = pairingPatch(readConfig(), acc)
  if (Object.keys(patch).length > 0) await persistConfig(patch)

  writeJsonAtomic(accountPath(), { accountId: acc.accountId, userId: acc.userId, savedAt: Date.now() })
  writeState({ pausedUntil: 0, lastError: '' })
  // Keep the confirmed status but drop the QR payload: status() polls every 2s
  // and re-shipping the SVG data URL would be dead weight.
  if (gen === loginGen) setLoginState({ status: 'confirmed', qrcode: '', qr: null, url: '' })

  const after = readConfig()
  await notifyStart({ baseUrl: after.baseUrl, token: after.botToken, botAgent: after.botAgent || undefined }).catch((e) => {
    warnOnce('notify-start', `notifyStart failed: ${e instanceof Error ? e.message : String(e)}`)
  })
  await startPolling()
}

// ── logout ──

async function logout() {
  stopLoginPoll()
  await stopPolling({ notify: true })
  const cfg = readConfig()
  const patch = {}
  if (cfg.botToken) patch.botToken = ''
  if (cfg.accountId) patch.accountId = ''
  if (cfg.allowedUserIds) patch.allowedUserIds = ''
  if (Object.keys(patch).length > 0) await persistConfig(patch)
  // The peer map (and its context tokens) belonged to the sign-in we just
  // cleared; dropping it also makes the "conversations" count honest.
  try {
    clearAllSessions(dataDir())
  } catch (e) {
    warnOnce('clear-sessions', `clearAllSessions failed: ${describeError(e)}`)
  }
  writeState({ pausedUntil: 0, lastError: '', lastErrorAt: 0, qr: null })
  return status()
}

// ── status ──

function uiState(cfg, st) {
  if (!cfg.enabled) return 'disabled'
  if (st.pausedUntil > Date.now()) return 'paused'
  if (loginActive()) {
    if (loginState.status === 'scaned') return 'scaned'
    return 'waiting-qr'
  }
  if (loginState && loginState.status === 'expired') return 'expired'
  if (loginState && loginState.status === 'error') return 'error'
  if (cfg.botToken) return 'connected'
  return 'logged-out'
}

function peerCount() {
  if (!DATA_ROOT) return 0
  try {
    return listSessions(dataDir()).length
  } catch {
    return 0
  }
}

/**
 * Config shape for the renderer: everything the settings UI needs, with the
 * token masked the same way the host masks password-typed options. Used both by
 * the `config` service (save base) and `status` (form stays in sync with disk
 * after the backend auto-fills fields on pairing).
 */
function configForUi() {
  return { ...readConfig(), botToken: '' }
}

function status() {
  const cfg = readConfig()
  const st = readState()
  return {
    slug: SLUG,
    state: uiState(cfg, st),
    enabled: cfg.enabled,
    accountId: cfg.accountId,
    baseUrl: cfg.baseUrl,
    connected: Boolean(cfg.botToken),
    running: pollRunning,
    peerCount: cfg.botToken ? peerCount() : 0,
    pausedUntil: st.pausedUntil,
    lastError: st.lastError,
    config: configForUi(),
    qr: loginState
      ? {
          qrcode: loginState.qrcode,
          status: loginState.status,
          startedAt: loginState.startedAt,
          expiresAt: loginState.expiresAt,
          qr: loginState.qr,
        }
      : null,
  }
}

// ── sync (config re-read) ──

async function sync() {
  const cfg = readConfig()
  if (!cfg.enabled) {
    stopLoginPoll()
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

// ── send-file native tool ──

async function sendFileTool(args, ctx) {
  requireRoot()
  const cfg = readConfig()
  if (!cfg.enabled) throw new Error('微信渠道未开启，先在插件设置里打开')
  if (!cfg.botToken) throw new Error('微信渠道尚未登录，无法发送文件')

  const filePath = str(args?.path).trim()
  if (!filePath) throw new Error('path is required')
  if (!isAbsolute(filePath)) throw new Error('path 必须是绝对路径')
  const st = statSync(filePath)
  if (!st.isFile()) throw new Error('path 不是文件')
  const maxMB = numIn(cfg.maxFileMB, DEFAULTS.maxFileMB, 1, 100)
  if (st.size > maxMB * 1024 * 1024) {
    throw new Error(`文件超过 ${maxMB} MB 上限（${st.size} bytes）`)
  }
  // Jail: never ship anything under <dataRoot>/agent (auth.json, models.json,
  // every pack's config.json — including this pack's botToken).
  try {
    const real = realpathSync(filePath)
    let deniedRoot = resolve(DATA_ROOT, 'agent')
    try {
      deniedRoot = realpathSync(deniedRoot)
    } catch {
      /* not created yet */
    }
    const prefix = deniedRoot.endsWith(sep) ? deniedRoot : deniedRoot + sep
    if (real === deniedRoot || real.startsWith(prefix)) {
      throw new Error('拒绝发送 dataRoot/agent 下的文件（可能包含密钥）')
    }
  } catch (e) {
    if (e instanceof Error && e.message.startsWith('拒绝发送')) throw e
    /* realpath failed -> stat above already proved it is a readable file */
  }

  // Peer resolution is run-scoped: the native handler ctx carries the session
  // when the host supplies it. Guessing "the most recent session" would send a
  // file produced for peer A to peer B, so a missing ctx fails closed instead.
  const sid = str(ctx?.sessionId) || str(args?.sessionId)
  const session = sid ? readSession(dataDir(), sid) : null
  if (!session || !str(session.peerId)) {
    throw new Error('当前会话不是微信会话，无法确定发送对象')
  }

  const caption = str(args?.caption)
  const result = await sendMediaFile({
    baseUrl: cfg.baseUrl,
    cdnBaseUrl: CDN_BASE_URL,
    token: cfg.botToken,
    peer: session.peerId,
    filePath,
    caption,
    maxFileMB: maxMB,
    contextToken: str(session.lastContextToken) || undefined,
    botAgent: cfg.botAgent || undefined,
  })
  return { status: 'ok', sent: true, kind: result.kind, name: basename(filePath), size: st.size }
}

// ── register ──

export function register(bridge) {
  BRIDGE = bridge
  const envRoot = str(process.env['FATIAO_DATA_ROOT']).trim()
  if (envRoot) DATA_ROOT = envRoot
  if (!DATA_ROOT && bridge && typeof bridge.dataRoot === 'string') DATA_ROOT = bridge.dataRoot

  bridge.registerService('status', () => status())
  bridge.registerService('config', () => configForUi())
  // Persona is edited on its own so the page never has to round-trip the whole
  // config (which holds the token): the backend merges just this one key.
  bridge.registerService('personaGet', () => ({ text: readConfig().persona }))
  bridge.registerService('personaSet', async (args) => {
    const text = str(args && args.text).slice(0, 20_000)
    await persistConfig({ persona: text })
    return { text: readConfig().persona }
  })
  // Global on/off + progress level are edited on the pack's page as well. Like
  // persona, they must NOT round-trip the whole config (it holds the token), so
  // the backend merges just the key it was given.
  bridge.registerService('globalGet', () => {
    const cfg = readConfig()
    return { enabled: cfg.enabled, replyProgress: cfg.replyProgress }
  })
  bridge.registerService('globalSet', async (args) => {
    const patch = {}
    if (args && typeof args.enabled === 'boolean') patch.enabled = args.enabled
    if (args && (args.replyProgress === 'off' || args.replyProgress === 'chat' || args.replyProgress === 'verbose')) {
      patch.replyProgress = args.replyProgress
    }
    if (Object.keys(patch).length) await persistConfig(patch)
    // Flipping the master switch must start/stop the poll loop right away.
    if (patch.enabled !== undefined) await sync().catch((e) => recordError(e))
    const cfg = readConfig()
    return { enabled: cfg.enabled, replyProgress: cfg.replyProgress }
  })

  bridge.registerService('loginStart', () => loginStart())
  bridge.registerService('logout', () => logout())
  bridge.registerService('sync', () => sync())
  bridge.registerService('setDataRoot', async (args) => {
    const root = args && typeof args.root === 'string' ? args.root.trim() : ''
    if (root) DATA_ROOT = root
    if (DATA_ROOT) await startPolling().catch((e) => recordError(e))
    return { ok: true }
  })

  bridge.registerTool('send-file', sendFileTool)

  // Chips for inbound media: the settled hook carries the runId the chip binds
  // to (the user row of that run).
  if (typeof bridge.onAgentSettled === 'function') {
    bridge.onAgentSettled((info) => {
      const sessionId = str(info?.sessionId)
      const runId = str(info?.runId)
      if (!sessionId) return
      void drainOutbox(readConfig()).catch(() => {})
    })
  }

  if (typeof bridge.onLifecycle === 'function') {
    bridge.onLifecycle((event) => {
      const type = event && typeof event.type === 'string' ? event.type : ''
      if (type === 'app-ready' || type === 'plugin-enabled') {
        return startPolling().catch((e) => recordError(e))
      }
      if (type === 'before-quit' || type === 'plugin-disabled') {
        stopLoginPoll()
        return stopPolling({ notify: true }).catch((e) => recordError(e))
      }
      return undefined
    })
  }

  return () => {
    stopLoginPoll()
    void stopPolling({ notify: false })
  }
}
