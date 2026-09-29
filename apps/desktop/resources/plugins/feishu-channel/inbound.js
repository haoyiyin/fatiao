// feishu/inbound.js — inbound event → fatiao session pipeline for the Feishu
// channel pack (split out of backend.js: the connection owner stays in
// backend.js, everything "one message arrives" lives here).
//
// Responsibilities:
//   * event_type filter, self-message filter, dedupe (event_id + message_id,
//     persisted so a crash-restart cannot replay a delivered message)
//   * DM allowlist / group mention policy (fail-closed)
//   * slash commands (/new /reset /status /stop /help) answered by the pack
//   * inbound media → <session>/uploads/ → `agentRun({attachments})`
//   * sticky session ids (a tombstoned id rebinds to a new one, and every later
//     message keeps using it) and per-chat ordering
//   * the outbox drain (retries the replies the extension could not send)
//
// Stale-event window (30 min) matches the official Go SDK's
// `channel/types/safety_types.go DefaultStaleWindow = 30 * time.Minute`:
// a reconnect can redeliver events that are already old news.

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, extname, join } from 'node:path'

import {
  CHAT_TYPE_GROUP,
  DedupeWindow,
  atPrefix,
  clockTitle,
  fallbackMediaName,
  groupPolicyAllows,
  isBotSender,
  normalizeInbound,
  peerKeyFor,
  sanitizeFileName,
} from './protocol.js'
import { brandHosts } from './brands.js'
import { readOutbox, writeOutbox } from './outbox.js'
import { readSession, sessionIdForPeer, writeSession } from './sessionmap.js'
import { roomKey as roomKeyFor } from './bots.js'
import * as defaultOutbound from './outbound.js'
import * as defaultSessionmap from './sessionmap.js'
import * as defaultOutbox from './outbox.js'

export const COMMANDS = Object.freeze(['/new', '/reset', '/status', '/stop', '/help'])

/** Stale events (SDK default) — a reconnect must not replay old news. */
const STALE_EVENT_MS = 30 * 60 * 1000
/** Persisted dedupe ids across restarts (botId + id pairs). */
const DELIVERED_MAX = 500
/** A run that is still "in flight" after this long must not freeze the chat. */
const RUN_STALE_MS = 5 * 60 * 1000
const OUTBOX_RATE_LIMIT_COOLDOWN_MS = 15_000

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function str(v) {
  return typeof v === 'string' ? v : ''
}

function errText(e) {
  const msg = e instanceof Error ? e.message : String(e ?? 'unknown error')
  const op = e && typeof e === 'object' ? e.op : undefined
  return op && !msg.includes(String(op)) ? `${msg} (${op})` : msg
}

function truncate(text, max) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  return s.length > max ? s.slice(0, max - 1) + '…' : s
}

/** Deterministic sender check: allowlist is fail-closed and empty = deny all. */
export function senderAllowed(bot, msg) {
  if (!bot) return false
  if (bot.dmPolicy === 'open') return true
  const list = Array.isArray(bot.allowedUserIds) ? bot.allowedUserIds : []
  if (list.length === 0) return false
  const ids = [msg?.sender?.openId, msg?.sender?.userId, msg?.sender?.unionId].filter(Boolean)
  return ids.some((id) => list.includes(id))
}

/** Goal text for a message whose files could not be turned into attachments. */
export function mediaGoal(media) {
  const labels = (Array.isArray(media) ? media : []).map((m, i) =>
    m?.kind === 'image' ? `[图片] ${m.name || fallbackMediaName(m, i + 1)}` : `[文件] ${m.name || fallbackMediaName(m, i + 1)}`,
  )
  return labels.join('；')
}

export function clockTitleLocal(now = new Date()) {
  return clockTitle(now)
}

/**
 * @param deps  backend-provided closures + module seams. Production passes the
 *              real modules; selfchecks pass fakes.
 */
export function createInbound({
  dataDir,
  readConfig,
  getBotById,
  touchBotById,
  botIdentity,
  hostCall,
  log = () => {},
  isStopped = () => false,
  now = Date.now,
  modules = {},
}) {
  const outbound = modules.outbound ?? defaultOutbound
  const sessionmap = modules.sessionmap ?? defaultSessionmap
  const outbox = modules.outbox ?? defaultOutbox

  const dedupe = new DedupeWindow()
  const warned = new Set()
  const denied = new Set()
  const roomChains = new Map()
  const runChains = new Map()
  const runStartedAt = new Map()
  const inFlight = new Set()
  let drainInFlight = null

  // The caller's logger owns the pack prefix; messages here stay bare.
  const warnOnce = (key, message) => {
    if (warned.has(key)) return
    warned.add(key)
    log(message)
  }

  const dir = () => {
    if (!dataDir()) throw new Error('feishu: data directory unavailable')
    return dataDir()
  }

  // ── delivered.json (restart-safe dedupe) ──

  const deliveredPath = () => join(dir(), 'delivered.json')
  let deliveredIds = []
  let deliveredLoaded = false

  function loadDelivered() {
    if (deliveredLoaded) return
    deliveredLoaded = true
    if (!dataDir()) return
    try {
      const raw = JSON.parse(readFileSync(deliveredPath(), 'utf8'))
      const ids = Array.isArray(raw?.ids) ? raw.ids.filter((x) => typeof x === 'string') : []
      deliveredIds = ids.slice(-DELIVERED_MAX)
    } catch {
      deliveredIds = []
    }
    for (const key of deliveredIds) dedupe.isDuplicate(key)
  }

  function markDelivered(key) {
    if (deliveredIds.includes(key)) return
    deliveredIds.push(key)
    if (deliveredIds.length > DELIVERED_MAX) deliveredIds = deliveredIds.slice(-DELIVERED_MAX)
    try {
      const file = deliveredPath()
      mkdirSync(dirname(file), { recursive: true })
      const tmp = `${file}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify({ ids: deliveredIds }), 'utf8')
      renameSync(tmp, file)
    } catch (e) {
      warnOnce('delivered-write', `delivered.json write failed: ${errText(e)}`)
    }
  }

  // ── per-chat ordering ──

  function chainPerRoom(key, fn) {
    const prev = roomChains.get(key) || Promise.resolve()
    const run = prev.then(fn, fn)
    const guard = run.catch(() => {})
    roomChains.set(key, guard)
    void guard.then(() => {
      if (roomChains.get(key) === guard) roomChains.delete(key)
    })
    return run
  }

  /** One agent run at a time per fatiao session (the queue would swallow #2). */
  async function runSerialized(sessionId, fn) {
    const prev = runChains.get(sessionId)
    if (prev) {
      const startedAt = Number(runStartedAt.get(sessionId)) || 0
      if (now() - startedAt < RUN_STALE_MS) await prev.catch(() => {})
      else warnOnce(`stale:${sessionId}`, 'previous run still in flight after 5min; dispatching anyway')
    }
    const p = fn()
    runStartedAt.set(sessionId, now())
    const guard = p.catch(() => {})
    runChains.set(sessionId, guard)
    void guard.then(() => {
      if (runChains.get(sessionId) === guard) runChains.delete(sessionId)
      runStartedAt.delete(sessionId)
    })
    return p
  }

  // ── room ↔ session ids ──

  function roomsPath() {
    return join(dir(), 'rooms.json')
  }

  function readRooms() {
    try {
      const raw = JSON.parse(readFileSync(roomsPath(), 'utf8'))
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    } catch {
      return {}
    }
  }

  function writeRooms(map) {
    const file = roomsPath()
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(map), 'utf8')
    renameSync(tmp, file)
  }

  /** `/new` counter — `room#1` hashes to a different session than `room`. */
  function roomIndex(key) {
    const n = Number(readRooms()[key])
    return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0
  }

  function derivedRoomKey(botId, peerKey) {
    const base = roomKeyFor(botId, peerKey)
    const n = roomIndex(base)
    return n > 0 ? `${base}#${n}` : base
  }

  function sessionIdsPath() {
    return join(dir(), 'session-ids.json')
  }

  function readResolvedIds() {
    try {
      const raw = JSON.parse(readFileSync(sessionIdsPath(), 'utf8'))
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    } catch {
      return {}
    }
  }

  function rememberSessionId(room, sessionId) {
    const file = sessionIdsPath()
    try {
      mkdirSync(dirname(file), { recursive: true })
      const tmp = `${file}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify({ ...readResolvedIds(), [room]: sessionId }), 'utf8')
      renameSync(tmp, file)
    } catch (e) {
      warnOnce('session-ids-write', `session-ids.json write failed: ${errText(e)}`)
    }
  }

  function forgetSessionId(room) {
    const all = readResolvedIds()
    if (!(room in all)) return
    delete all[room]
    try {
      const file = sessionIdsPath()
      const tmp = `${file}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify(all), 'utf8')
      renameSync(tmp, file)
    } catch {
      /* best-effort */
    }
  }

  /**
   * `ensureSessionDir` never resurrects a tombstoned id: it hands back a fresh
   * one. Remembering that rebound id is what keeps a chat from opening a new
   * conversation on every restart.
   */
  function activeSessionId(room, brand) {
    const remembered = str(readResolvedIds()[room])
    return remembered || sessionIdForPeer(room, brand)
  }

  function rotateRoom(botId, peerKey) {
    const base = roomKeyFor(botId, peerKey)
    const map = readRooms()
    map[base] = roomIndex(base) + 1
    writeRooms(map)
    forgetSessionId(derivedRoomKey(botId, peerKey))
    return derivedRoomKey(botId, peerKey)
  }

  // ── sending (pack answers: commands, failures) ──

  function sendCtx(bot, cfg) {
    return {
      // Every request host comes from the bot's brand (brands.js).
      baseUrl: brandHosts(bot.brand).apiBase,
      appId: bot.secret.appId,
      appSecret: bot.secret.appSecret,
      chunkChars: bot.chunkChars,
      chunkDelayMs: bot.chunkDelayMs,
      // The retry path must apply the same per-bot limit as the live send:
      // without it a queued file rides out with the pack-wide default instead
      // of the user-configured cap.
      maxFileMB: bot.maxFileMB,
    }
  }

  async function sendTo(bot, cfg, chatId, text, { atOpenId = '' } = {}) {
    if (!bot || !str(text)) return false
    const prefix = atOpenId ? atPrefix(atOpenId) : ''
    await outbound.sendText({ ...sendCtx(bot, cfg), chatId, text: `${prefix}${text}` })
    return true
  }

  // ── commands ──

  async function handleCommand(bot, cfg, msg, peerKey) {
    const cmd = str(msg.text).trim().toLowerCase().split(/\s+/)[0]
    if (!COMMANDS.includes(cmd)) return false
    const at = msg.chatType === CHAT_TYPE_GROUP ? msg.sender.openId : ''
    let reply = ''
    if (cmd === '/new' || cmd === '/reset') {
      rotateRoom(bot.id, peerKey)
      reply = '已开启新会话，之前的内容还在左侧任务列表里。直接说你要做什么就行。'
    } else if (cmd === '/status') {
      const live = readSession(dir(), activeSessionId(derivedRoomKey(bot.id, peerKey), bot.brand))
      reply = [
        `机器人：${bot.label}`,
        `白名单：${bot.dmPolicy === 'open' ? '所有人' : `${(bot.allowedUserIds || []).length} 个用户`}`,
        `群聊：${bot.groupPolicy === 'mention' ? '仅 @ 时响应' : bot.groupPolicy === 'all' ? '全部消息' : '不响应'}`,
        `过程消息：${cfg.replyProgress === 'chat' ? '只发进度' : cfg.replyProgress === 'verbose' ? '详细（每步）' : '只发最终回复'}`,
        live ? `本会话最近收消息：${new Date(Number(live.lastInboundAt) || 0).toLocaleString()}` : '本会话还没有记录',
      ].join('\n')
    } else if (cmd === '/stop') {
      let stopped = false
      try {
        const res = await hostCall('agentCancel', { sessionId: activeSessionId(derivedRoomKey(bot.id, peerKey), bot.brand) })
        stopped = res?.ok !== false && res?.value?.alreadyIdle !== true
      } catch (e) {
        log(`/stop failed: ${errText(e)}`)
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
    try {
      await sendTo(bot, cfg, msg.chatId, reply, { atOpenId: at })
    } catch (e) {
      log(`command reply failed: ${errText(e)}`)
      // The reply is the user's only feedback; queue it instead of dropping it.
      enqueue({ kind: 'text', botId: bot.id, peer: peerKey, chatId: msg.chatId, text: reply, atOpenId: at })
    }
    return true
  }

  // ── outbox ──

  function enqueue(entry) {
    try {
      outbox.enqueueOutbox(dir(), entry)
    } catch (e) {
      warnOnce('outbox-enqueue', `outbox enqueue failed: ${errText(e)}`)
    }
  }

  function outboxKey(e) {
    return `${str(e.kind)}|${str(e.botId)}|${str(e.peer)}|${Number(e.ts) || 0}|${str(e.text ?? e.path)}`
  }

  /** How many queued entries belong to one bot (status card). */
  function queueLength(botId) {
    try {
      return readOutbox(dir()).filter((e) => str(e.botId) === str(botId)).length
    } catch {
      return 0
    }
  }

  /**
   * Retries everything the extension could not send. Runs on the connection
   * cadence and after every settled run; a rate limit parks only the bot that hit
   * it (the rest keeps draining) and never counts as an attempt.
   */
  async function drainOutbox() {
    if (drainInFlight) return drainInFlight
    drainInFlight = drainOutboxInner().finally(() => {
      drainInFlight = null
    })
    return drainInFlight
  }

  async function drainOutboxInner() {
    // A disabled/unloaded pack owns no connection and must not send: the
    // rate-limit cooldown timer outlives stopAll(), so this is re-checked here.
    if (isStopped()) return 0
    const cfg = readConfig()
    if (!cfg.enabled) return 0
    const entries = readOutbox(dir())
    if (entries.length === 0) return 0
    const delivered = new Set()
    const consumed = new Set()
    const upserts = new Map()
    /** botIds parked by a rate limit during THIS pass (bots stay independent). */
    const cooled = new Set()
    let sent = 0
    for (const e of entries) {
      const key = outboxKey(e)
      const bot = getBotById(str(e.botId))
      if (!bot || bot.enabled === false) continue
      if (cooled.has(bot.id)) continue
      const chatId = str(e.chatId) || str(e.peer).replace(/^chat:/, '')
      try {
        if (e.kind === 'file') {
          await outbound.sendFile({ ...sendCtx(bot, cfg), chatId, filePath: str(e.path), caption: str(e.caption) })
        } else {
          const prefix = str(e.atOpenId) ? atPrefix(e.atOpenId) : ''
          await outbound.sendText({ ...sendCtx(bot, cfg), chatId, text: `${prefix}${str(e.text)}` })
        }
        sent++
        delivered.add(key)
      } catch (err) {
        const rateLimited = err?.code === 'E_FEISHU_RATE_LIMIT'
        if (rateLimited && !cooled.has(bot.id)) {
          cooled.add(bot.id)
          // Rate limits are minutes-scale; a hot retry loop only burns quota. One
          // timer is enough: the next pass re-reads every bot's queue.
          setTimeout(() => void drainOutbox().catch(() => {}), OUTBOX_RATE_LIMIT_COOLDOWN_MS).unref?.()
        }
        const attempts = rateLimited ? Number(e.attempts) || 0 : (Number(e.attempts) || 0) + 1
        if (attempts > 20) {
          log(`outbox entry dropped after ${attempts} attempts: ${errText(err)}`)
          consumed.add(key)
          continue
        }
        if (e.kind === 'text') {
          const remaining = Array.isArray(err?.remaining) && err.remaining.length ? err.remaining : [str(e.text)]
          if (remaining.length === 1 && remaining[0] === str(e.text)) {
            upserts.set(key, { ...e, attempts, lastError: errText(err) })
          } else {
            consumed.add(key)
            for (const chunk of remaining) {
              const next = { ...e, text: chunk, attempts, lastError: errText(err) }
              upserts.set(outboxKey(next), next)
            }
          }
        } else {
          upserts.set(key, { ...e, attempts, lastError: errText(err) })
        }
      }
    }
    // Re-read before writing: entries appended while we were sending must survive.
    const merged = []
    const seen = new Set()
    for (const e of readOutbox(dir())) {
      const key = outboxKey(e)
      if (delivered.has(key) || consumed.has(key)) continue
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
    writeOutbox(dir(), merged)
    if (sent > 0) log(`outbox: delivered ${sent}, pending ${merged.length}`)
    return sent
  }

  // ── delivery ──

  async function replyFailure(bot, cfg, chatId, err) {
    try {
      await sendTo(bot, cfg, chatId, `⚠️ 处理失败，请稍后重试（${truncate(errText(err), 120)}）`)
    } catch (e) {
      log(`failure notice failed: ${errText(e)}`)
    }
  }

  async function downloadMedia(bot, cfg, msg, uploads, sink) {
    for (let i = 0; i < msg.media.length; i++) {
      const item = msg.media[i]
      const fallback = fallbackMediaName(item, i + 1)
      const name = sanitizeFileName(item.name, fallback)
      const type = item.kind === 'image' ? 'image' : 'file'
      try {
        const buf = await outbound.downloadResource({
          baseUrl: brandHosts(bot.brand).apiBase,
          appId: bot.secret.appId,
          appSecret: bot.secret.appSecret,
          messageId: msg.messageId,
          fileKey: item.fileKey,
          type,
          maxBytes: Math.max(1, Number(bot.maxFileMB) || 25) * 1024 * 1024,
        })
        const unique = uniqueName(uploads, name)
        writeFileSync(join(uploads, unique), buf)
        sink.push({ name: unique, relPath: `uploads/${unique}`, size: buf.length })
        item.name = unique
      } catch (e) {
        warnOnce(`media:${item.fileKey}`, `media download failed (${name}): ${errText(e)}`)
        item.failed = true
        item.name = name
      }
    }
  }

  function uniqueName(dirPath, name) {
    const ext = extname(name)
    const stem = ext ? name.slice(0, -ext.length) : name
    let candidate = name
    for (let i = 2; existsSync(join(dirPath, candidate)); i++) {
      candidate = `${stem}-${i}${ext}`
      if (i > 1000) {
        candidate = `${stem}-${createHash('sha1').update(`${name}:${i}`).digest('hex').slice(0, 6)}${ext}`
        break
      }
    }
    return candidate
  }

  async function deliverMessage(bot, cfg, msg) {
    const peerKey = peerKeyFor(msg.chatId)
    if (str(msg.text).trim().startsWith('/') && (await handleCommand(bot, cfg, msg, peerKey))) return

    const media = Array.isArray(msg.media) ? msg.media : []
    if (!str(msg.text) && media.length === 0) return

    const room = derivedRoomKey(bot.id, peerKey)
    const sessionId = activeSessionId(room, bot.brand)
    const isNewSession = !readSession(dir(), sessionId)
    const firstMessage = str(msg.text) || clockTitleLocal()

    const ensured = await hostCall('ensureSessionDir', {
      sessionId,
      ...(isNewSession ? { firstMessage } : {}),
      permissionMode: { approvals: 'auto' },
    })
    const runSessionId = str(ensured?.sessionId) || sessionId
    if (runSessionId !== sessionId) {
      log(`session id rebound: ${sessionId} -> ${runSessionId} (sticking with the new one)`)
      rememberSessionId(room, runSessionId)
    }

    const attachments = []
    if (media.length > 0) {
      const sessionDir = str(ensured?.absolutePath)
      if (sessionDir) {
        const uploads = join(sessionDir, 'uploads')
        mkdirSync(uploads, { recursive: true })
        await downloadMedia(bot, cfg, msg, uploads, attachments)
      } else {
        warnOnce('no-session-dir', 'ensureSessionDir returned no absolutePath; media skipped')
      }
    }

    const prev = readSession(dir(), runSessionId)
    sessionmap.writeSession(dir(), runSessionId, {
      sessionId: runSessionId,
      roomKey: room,
      botId: bot.id,
      peerId: peerKey,
      chatId: msg.chatId,
      chatType: msg.chatType,
      lastSenderOpenId: msg.sender.openId,
      lastInboundAt: now(),
      firstInboundAt: Number(prev?.firstInboundAt) || now(),
    })

    const failed = media.filter((m) => m.failed)
    let goal = str(msg.text)
    if (!goal && media.length > 0 && attachments.length === 0) goal = mediaGoal(media)
    if (failed.length > 0) goal += `\n（附件下载失败：${failed.map((m) => m.name).join('、')}）`

    const opts = { sessionId: runSessionId, goal, permissionMode: { approvals: 'auto' } }
    if (attachments.length > 0) opts.attachments = attachments
    const res = await runSerialized(runSessionId, () => hostCall('agentRun', opts))
    if (res && res.ok === false) {
      await replyFailure(bot, cfg, msg.chatId, new Error(str(res.message) || 'agent run failed'))
    }
  }

  async function handleEvent(rt, envelope) {
    loadDelivered()
    const header = envelope?.header && typeof envelope.header === 'object' ? envelope.header : {}
    if (str(header.event_type) !== 'im.message.receive_v1') return false
    const cfg = readConfig()
    if (!cfg.enabled) return false
    const bot = getBotById(rt.botId)
    if (!bot || bot.enabled === false) return false
    const identity = await botIdentity(rt).catch(() => ({ openId: '' }))
    const botOpenId = str(identity?.openId)
    const msg = normalizeInbound(envelope.event, { botOpenId })
    if (!msg) return false
    if (isBotSender(msg, botOpenId)) return false

    const eventId = str(header.event_id)
    const idKey = eventId ? `${rt.botId}|ev|${eventId}` : ''
    const msgKey = msg.messageId ? `${rt.botId}|msg|${msg.messageId}` : ''
    if ((idKey && dedupe.isDuplicate(idKey)) || (msgKey && dedupe.isDuplicate(msgKey))) return false
    if (idKey) markDelivered(idKey)
    if (msgKey) markDelivered(msgKey)

    if (msg.createTimeMs && now() - msg.createTimeMs > STALE_EVENT_MS) {
      warnOnce('stale-event', `dropped a stale event (${Math.round((now() - msg.createTimeMs) / 1000)}s old)`)
      return false
    }

    if (msg.chatType === CHAT_TYPE_GROUP) {
      if (!groupPolicyAllows(bot.groupPolicy, msg)) return false
      if (bot.dmPolicy !== 'open' && !senderAllowed(bot, msg)) {
        // A group member outside the allowlist is ignored (the bot stays silent
        // rather than leaking a "not allowed" notice to the whole group).
        if (!denied.has(msg.sender.openId)) {
          denied.add(msg.sender.openId)
          log(`group sender not in allowlist — ignored ${msg.sender.openId}`)
        }
        return false
      }
    } else if (!senderAllowed(bot, msg)) {
      if (!denied.has(msg.sender.openId)) {
        denied.add(msg.sender.openId)
        log(`sender not in allowlist — ignored ${msg.sender.openId}`)
      }
      return false
    }

    const peerKey = peerKeyFor(msg.chatId)
    const room = roomKeyFor(rt.botId, peerKey)
    const task = chainPerRoom(room, async () => {
      try {
        await deliverMessage(bot, cfg, msg)
        touchBotById(bot.id, { lastInboundAt: now() })
      } catch (e) {
        log(`delivery failed: ${errText(e)}`)
        touchBotById(bot.id, { lastError: truncate(errText(e), 200), lastErrorAt: now() })
        await replyFailure(bot, cfg, msg.chatId, e)
      }
    })
    let tracked
    tracked = task.finally(() => inFlight.delete(tracked))
    if (inFlight.size < 32) inFlight.add(tracked)
    return true
  }

  /** Waits for in-flight deliveries (used when a bot is stopped). */
  async function settle(timeoutMs = 2000) {
    const tasks = [...inFlight]
    if (tasks.length === 0) return
    await Promise.race([Promise.allSettled(tasks), sleep(timeoutMs)])
  }

  return {
    handleEvent,
    drainOutbox,
    queueLength,
    settle,
    // exposed for selfchecks / status text
    internals: { activeSessionId, derivedRoomKey, COMMANDS },
  }
}
