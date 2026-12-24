// channels/feishu/inbound.js — inbound event → fatiao session pipeline.
//
// Split out of index.js: the connection owner stays there, everything "one
// message arrives" lives here. Ported from the standalone pack; the differences
// are the adapter contract's:
//   * session ids + the reverse lookup come from the pack core (`core.*`), never
//     from a channel-local id derivation;
//   * runs go through `core.runAgent` (which records the room context the
//     extension reads and computes the agent's skillPaths);
//   * the persona / 过程消息 level were never here (they live on the agent).
// The channel's own per-chat record (chatType + last sender's open_id, needed to
// @ the person who asked in a group) is still written here, in this channel's
// data dir.
//
// Responsibilities:
//   * event_type filter, self-message filter, dedupe (event_id + message_id,
//     persisted so a crash-restart cannot replay a delivered message)
//   * DM allowlist / group mention policy (fail-closed)
//   * slash commands (/new /reset /status /stop /help) answered by the pack
//   * inbound media → <session>/uploads/ → `runAgent({attachments})`
//   * per-chat ordering + the outbox drain (retries replies the extension
//     could not send)
//   * a diagnostics event for every drop, so the status page shows WHY a message
//     was not handled instead of a silent nothing (plan §4)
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
import { isMainChatId } from '../registry.js'
import { readOutbox, writeOutbox } from './outbox.js'
import { readSession, writeSession, clearSessionsForBot } from './sessionmap.js'
import * as defaultOutbound from './outbound.js'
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

/**
 * Deterministic sender check: allowlist is fail-closed and empty = deny all.
 * v7: the BOT OWNER is allowed unconditionally — the person who paired the bot
 * can never be locked out, even when their id is missing from the allowlist
 * (records paired before the scanner-append existed). The channel heals the
 * stored list on read (bots.js healOwnerAllowlist), this is the hard gate.
 */
export function senderAllowed(bot, msg) {
  if (!bot) return false
  const ids = [msg?.sender?.openId, msg?.sender?.userId, msg?.sender?.unionId].filter(Boolean)
  const owner = str(bot.ownerOpenId).trim()
  if (owner && ids.includes(owner)) return true
  if (bot.dmPolicy === 'open') return true
  const list = Array.isArray(bot.allowedUserIds) ? bot.allowedUserIds : []
  if (list.length === 0) return false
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

/** 过程消息 level as the settings page words it (the AGENT owns the level). */
export function progressReply(level) {
  return level === 'chat' ? '只发进度' : level === 'off' ? '只发最终回复' : '详细（每步）'
}

/**
 * @param spec  index-provided closures + the pack core deps. Production passes
 *              the real `core`; selfchecks pass fakes.
 */
export function createInbound(spec) {
  const {
    channel,
    dataDir,
    readConfig,
    packEnabled = () => true,
    getBotById,
    touchBotById,
    botIdentity,
    core,
    log = () => {},
    warn = () => {},
    onInbound = () => {},
    isStopped = () => false,
    now = Date.now,
    modules = {},
  } = spec

  const outbound = modules.outbound ?? defaultOutbound
  const outbox = modules.outbox ?? defaultOutbox

  const dedupe = new DedupeWindow()
  const warnedKeys = new Set()
  const denied = new Set()
  const roomChains = new Map()
  const runChains = new Map()
  const runStartedAt = new Map()
  const inFlight = new Set()
  let drainInFlight = null
  let deliveredIds = []
  let deliveredLoaded = false

  // The caller's logger owns the pack prefix; messages here stay bare.
  const warnOnce = (key, message) => {
    if (warnedKeys.has(key)) return
    warnedKeys.add(key)
    warn(message)
  }

  const dir = () => {
    const d = dataDir()
    if (!d) throw new Error('feishu: data directory unavailable')
    return d
  }

  // ── delivered.json (restart-safe dedupe) ──

  const deliveredPath = () => join(dir(), 'delivered.json')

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

  // ── sending (pack answers: commands, failures) ──

  function sendCtx(bot) {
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

  async function sendTo(bot, chatId, text, { atOpenId = '' } = {}) {
    if (!bot || !str(text)) return false
    const prefix = atOpenId ? atPrefix(atOpenId) : ''
    await outbound.sendText({ ...sendCtx(bot), chatId, text: `${prefix}${text}` })
    return true
  }

  // ── commands ──

  async function handleCommand(bot, msg, peerKey, agent, roomKey) {
    const cmd = str(msg.text).trim().toLowerCase().split(/\s+/)[0]
    if (!COMMANDS.includes(cmd)) return false
    const at = msg.chatType === CHAT_TYPE_GROUP ? msg.sender.openId : ''
    let reply = ''
    if (cmd === '/new' || cmd === '/reset') {
      const cmdSessionId = core.sessionIdFor(roomKey, channel)
      if (isMainChatId(cmdSessionId)) {
        reply = '当前渠道与桌面端共用主会话，不会新建独立会话。'
      } else {
        core.rotateRoom(roomKey, channel)
        reply = '已开启新会话，之前的内容还在左侧任务列表里。直接说你要做什么就行。'
      }
    } else if (cmd === '/status') {
      const live = readSession(dir(), core.sessionIdFor(roomKey, channel))
      reply = [
        `Bot：${bot.label}`,
        `智能体：${agent?.name || agent?.id || '未绑定'}`,
        `白名单：${bot.dmPolicy === 'open' ? '所有人' : `${(bot.allowedUserIds || []).length} 个用户`}`,
        `群聊：${bot.groupPolicy === 'mention' ? '仅 @ 时响应' : bot.groupPolicy === 'all' ? '全部消息' : '不响应'}`,
        `过程消息：${progressReply(core.progressLevelFor(agent))}`,
        live ? `本会话最近收消息：${new Date(Number(live.lastInboundAt) || 0).toLocaleString()}` : '本会话还没有记录',
      ].join('\n')
    } else if (cmd === '/stop') {
      let stopped = false
      try {
        const res = await core.cancelAgent(core.sessionIdFor(roomKey, channel))
        stopped = res?.ok !== false && res?.value?.alreadyIdle !== true
      } catch (e) {
        warn(`/stop failed: ${errText(e)}`)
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
      await sendTo(bot, msg.chatId, reply, { atOpenId: at })
    } catch (e) {
      warn(`command reply failed: ${errText(e)}`)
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
   * cadence; a rate limit parks only the bot that hit it (the rest keeps
   * draining) and never counts as an attempt.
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
    if (!cfg.enabled || !packEnabled()) return 0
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
          await outbound.sendFile({ ...sendCtx(bot), chatId, filePath: str(e.path), caption: str(e.caption) })
        } else {
          const prefix = str(e.atOpenId) ? atPrefix(e.atOpenId) : ''
          await outbound.sendText({ ...sendCtx(bot), chatId, text: `${prefix}${str(e.text)}` })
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
          warn(`outbox entry dropped after ${attempts} attempts: ${errText(err)}`)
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

  async function replyFailure(bot, chatId, err) {
    try {
      await sendTo(bot, chatId, `处理失败，请稍后重试（${truncate(errText(err), 120)}）`)
    } catch (e) {
      warn(`failure notice failed: ${errText(e)}`)
    }
  }

  async function downloadMedia(bot, msg, uploads, sink) {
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

  async function deliverMessage(bot, msg, agent, roomKey, peerKey) {
    if (str(msg.text).trim().startsWith('/') && (await handleCommand(bot, msg, peerKey, agent, roomKey))) return

    const media = Array.isArray(msg.media) ? msg.media : []
    if (!str(msg.text) && media.length === 0) return

    const sessionId = core.sessionIdFor(roomKey, channel)
    const isNewSession = !readSession(dir(), sessionId) && !core.sessionContext(sessionId)
    const firstMessage = str(msg.text) || clockTitleLocal()

    const ensured = await core.ensureSession(sessionId, isNewSession ? firstMessage : undefined, { agent, channel, botId: bot.id, ...(bot.brand ? { brand: bot.brand } : {}) })
    const runSessionId = str(ensured?.sessionId) || sessionId
    if (runSessionId !== sessionId) {
      warn(`session id rebound: ${sessionId} -> ${runSessionId} (sticking with the new one)`)
      core.rememberSessionId(roomKey, runSessionId, channel)
    }

    const attachments = []
    if (media.length > 0) {
      const sessionDir = str(ensured?.absolutePath)
      if (sessionDir) {
        const uploads = join(sessionDir, 'uploads')
        mkdirSync(uploads, { recursive: true })
        await downloadMedia(bot, msg, uploads, attachments)
      } else {
        warnOnce('no-session-dir', 'ensureSessionDir returned no absolutePath; media skipped')
      }
    }

    const failed = media.filter((m) => m.failed)
    let goal = str(msg.text)
    if (!goal && media.length > 0 && attachments.length === 0) goal = mediaGoal(media)
    if (failed.length > 0) goal += `\n（附件下载失败：${failed.map((m) => m.name).join('、')}）`

    onInbound({ channel, kind: 'inbound', botId: bot.id, peerKey, sessionId: runSessionId, at: now() })
    const res = await runSerialized(runSessionId, async () => {
      // Written inside the per-session serialized section, right before the
      // run: peers sharing the Bot's main session must not overwrite each
      // other's reply metadata mid-run.
      const prev = readSession(dir(), runSessionId)
      const at = now()
      // The channel's own record: which chat/thread this session is and who
      // asked last (group replies @ them). Not routing: the pack core owns that.
      writeSession(dir(), runSessionId, {
        sessionId: runSessionId,
        roomKey,
        botId: bot.id,
        peerId: peerKey,
        chatId: msg.chatId,
        chatType: msg.chatType,
        lastSenderOpenId: msg.sender.openId,
        lastInboundAt: at,
        firstInboundAt: Number(prev?.firstInboundAt) || at,
      })
      return core.runAgent({
        sessionId: runSessionId,
        goal,
        attachments,
        agent,
        room: {
          roomKey,
          agentId: agent.id,
          channel,
          botId: bot.id,
          peerKey,
          chatId: msg.chatId,
          chatType: msg.chatType,
        },
      })
    })
    if (res && res.ok === false) {
      const err = new Error(str(res.message) || 'agent run failed')
      onInbound({ channel, kind: 'run-failed', reason: 'run-failed', botId: bot.id, peerKey, sessionId: runSessionId, detail: errText(err), at: now() })
      await replyFailure(bot, msg.chatId, err)
    }
  }

  /**
   * Records a not-allowed drop: the short code + the raw fact in `detail`, plus
   * the denied peer on the bot so the status row can offer "allow this one"
   * (same `denied` / `deniedPreview` shape the QQ channel exposes).
   */
  function dropNotAllowed(bot, msg) {
    const at = now()
    const id = str(msg?.sender?.openId)
    try {
      touchBotById(bot.id, { lastDenied: { id, at } })
    } catch {
      /* the ring below still carries the fact */
    }
    onInbound({
      channel,
      kind: 'dropped',
      reason: 'not-allowed',
      detail: `sender ${id || '(unknown)'} is not in the bot allowlist`,
      botId: bot.id,
      senderOpenId: id,
      at,
    })
  }

  async function handleEvent(rt, envelope) {
    loadDelivered()
    const header = envelope?.header && typeof envelope.header === 'object' ? envelope.header : {}
    if (str(header.event_type) !== 'im.message.receive_v1') return false
    const cfg = readConfig()
    if (!cfg.enabled || !packEnabled()) {
      onInbound({ channel, kind: 'dropped', reason: 'channel-off', detail: 'feishu channel or gateway switch is off', botId: rt?.botId, at: now() })
      return false
    }
    const bot = getBotById(rt.botId)
    if (!bot || bot.enabled === false) {
      onInbound({ channel, kind: 'dropped', reason: 'bot-disabled', detail: `bot ${str(rt?.botId) || '(unknown)'} is missing or disabled`, botId: rt?.botId, at: now() })
      return false
    }
    const identity = await botIdentity(rt).catch(() => ({ openId: '' }))
    const botOpenId = str(identity?.openId)
    const msg = normalizeInbound(envelope.event, { botOpenId })
    if (!msg) {
      onInbound({ channel, kind: 'dropped', reason: 'unparsable-event', detail: 'event payload could not be normalized', botId: bot.id, at: now() })
      return false
    }
    if (isBotSender(msg, botOpenId)) return false

    const eventId = str(header.event_id)
    const idKey = eventId ? `${rt.botId}|ev|${eventId}` : ''
    const msgKey = msg.messageId ? `${rt.botId}|msg|${msg.messageId}` : ''
    if ((idKey && dedupe.isDuplicate(idKey)) || (msgKey && dedupe.isDuplicate(msgKey))) return false
    if (idKey) markDelivered(idKey)
    if (msgKey) markDelivered(msgKey)

    if (msg.createTimeMs && now() - msg.createTimeMs > STALE_EVENT_MS) {
      const ageS = Math.round((now() - msg.createTimeMs) / 1000)
      warnOnce('stale-event', `dropped a stale event (${ageS}s old)`)
      onInbound({ channel, kind: 'dropped', reason: 'stale-event', detail: `event is ${ageS}s old (limit ${STALE_EVENT_MS / 60000}min)`, botId: bot.id, messageId: msg.messageId, at: now() })
      return false
    }

    if (msg.chatType === CHAT_TYPE_GROUP) {
      if (!groupPolicyAllows(bot.groupPolicy, msg)) {
        onInbound({ channel, kind: 'dropped', reason: 'group-policy', detail: `group policy '${bot.groupPolicy}' ignores this message`, botId: bot.id, messageId: msg.messageId, at: now() })
        return false
      }
      if (bot.dmPolicy !== 'open' && !senderAllowed(bot, msg)) {
        // A group member outside the allowlist is ignored (the bot stays silent
        // rather than leaking a "not allowed" notice to the whole group).
        if (!denied.has(msg.sender.openId)) {
          denied.add(msg.sender.openId)
          warn(`group sender not in allowlist — ignored ${msg.sender.openId}`)
        }
        dropNotAllowed(bot, msg)
        return false
      }
    } else if (!senderAllowed(bot, msg)) {
      if (!denied.has(msg.sender.openId)) {
        denied.add(msg.sender.openId)
        warn(`sender not in allowlist — ignored ${msg.sender.openId}`)
      }
      dropNotAllowed(bot, msg)
      return false
    }

    // Routing: this bot must belong to exactly one agent. An unbound bot drops
    // the message fail-closed (nothing is answered with a guessed identity).
    const agent = core.resolveAgentForBot(channel, bot.id)
    if (!agent) {
      warnOnce(`unbound:${bot.id}`, `bot ${bot.id} is not bound to any agent — message dropped`)
      onInbound({ channel, kind: 'dropped', reason: 'unbound-bot', detail: `bot ${bot.id} is not bound to any agent`, botId: bot.id, messageId: msg.messageId, at: now() })
      return false
    }

    const peerKey = peerKeyFor(msg.chatId)
    const roomKey = core.roomKeyFor(agent.id, channel, bot.id, peerKey)
    const task = chainPerRoom(roomKey, async () => {
      try {
        await deliverMessage(bot, msg, agent, roomKey, peerKey)
        touchBotById(bot.id, { lastInboundAt: now() })
      } catch (e) {
        warn(`delivery failed: ${errText(e)}`)
        touchBotById(bot.id, { lastError: truncate(errText(e), 200), lastErrorAt: now() })
        onInbound({ channel, kind: 'delivery-failed', botId: bot.id, messageId: msg.messageId, detail: errText(e), at: now() })
        await replyFailure(bot, msg.chatId, e)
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
    clearSessionsForBot: (botId) => clearSessionsForBot(dir(), botId),
    // exposed for selfchecks / status text
    internals: { COMMANDS, progressReply },
  }
}
