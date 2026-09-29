// inbound.js — the inbound side of the Telegram channel.
//
// Two concerns, both about a message ARRIVING:
//   1. durable state: the delivered-key store (the poll loop hands each update to
//      its own task and advances the cursor immediately, so a crash restart must
//      not re-run a message) and media landing into `<session>/uploads`.
//   2. the delivery pipeline: policy gate → session → media → agentRun.
//
// The pipeline is a factory so every effect (host calls, senders, the session
// store) is injected and backend.js stays about the connection.

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'

import {
  clockTitle,
  entitiesOf,
  inboundMedia,
  isBotAddressed,
  mediaGoalLabel,
  messageOf,
  parseCommand,
  peerKeyForChat,
  roomKey,
  stripBotMention,
  textOf,
} from './protocol.js'
import { readSession, writeSession } from './sessionmap.js'
import { downloadFile as defaultDownloadFile, getFile as defaultGetFile } from './outbound.js'

export const DELIVERED_MAX = 500

function file(dataDir) {
  return join(String(dataDir), 'delivered.json')
}

function writeJsonAtomic(target, value) {
  mkdirSync(dirname(target), { recursive: true })
  const tmp = `${target}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(value), 'utf8')
  renameSync(tmp, target)
}

/**
 * File-backed set of already-handled update keys (`<botId>:<updateId>`).
 * Best-effort: a write failure only costs a possible re-run after a crash, so it
 * never throws into the poll loop.
 */
export class DeliveredStore {
  constructor(dataDir, max = DELIVERED_MAX) {
    this.dataDir = String(dataDir)
    this.max = Number(max) > 0 ? Number(max) : DELIVERED_MAX
    this.keys = []
    this.set = new Set()
    this.loaded = false
  }

  load() {
    if (this.loaded) return this
    this.loaded = true
    try {
      const raw = existsSync(file(this.dataDir)) ? JSON.parse(readFileSync(file(this.dataDir), 'utf8')) : null
      const keys = Array.isArray(raw?.keys) ? raw.keys.filter((k) => typeof k === 'string') : []
      this.keys = keys.slice(-this.max)
      this.set = new Set(this.keys)
    } catch {
      this.keys = []
      this.set = new Set()
    }
    return this
  }

  has(key) {
    this.load()
    return this.set.has(String(key))
  }

  remember(key) {
    this.load()
    const k = String(key)
    if (this.set.has(k)) return false
    this.set.add(k)
    this.keys.push(k)
    if (this.keys.length > this.max) {
      const dropped = this.keys.splice(0, this.keys.length - this.max)
      for (const d of dropped) this.set.delete(d)
    }
    try {
      writeJsonAtomic(file(this.dataDir), { keys: this.keys })
    } catch (e) {
      console.warn(`[telegram] delivered.json write failed: ${e instanceof Error ? e.message : String(e)}`)
    }
    return true
  }

  /** Forgets everything (used by tests and bot deletion). */
  clear() {
    this.keys = []
    this.set = new Set()
    try {
      if (existsSync(file(this.dataDir))) writeJsonAtomic(file(this.dataDir), { keys: [] })
    } catch {
      /* best-effort */
    }
  }
}

// ── media landing ──

/** Strips path separators and control characters from a peer-supplied name. */
export function sanitizeName(name, fallback) {
  const base = basename(String(name || ''))
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .trim()
  const clipped = base.length > 120 ? base.slice(0, 120) : base
  return clipped || fallback
}

/** Never overwrite an existing upload: add `-2`, `-3`, … (then a hash tail). */
export function uniqueName(dir, name) {
  const ext = extname(name)
  const stem = ext ? name.slice(0, -ext.length) : name
  let candidate = name
  for (let i = 2; existsSync(join(dir, candidate)); i++) {
    candidate = `${stem}-${i}${ext}`
    if (i > 1000) {
      candidate = `${stem}-${createHash('sha1').update(`${name}:${i}`).digest('hex').slice(0, 6)}${ext}`
      break
    }
  }
  return candidate
}

/**
 * Downloads every inbound attachment into `<sessionDir>/uploads` and returns the
 * `agentRun` attachment descriptors. A failed download is reported (never
 * silently skipped) and the rest of the message still runs.
 */
export async function landMedia({
  baseUrl,
  token,
  sessionDir,
  media,
  maxBytes,
  signal,
  deps = {},
} = {}) {
  const getFileFn = deps.getFile || defaultGetFile
  const downloadFileFn = deps.downloadFile || defaultDownloadFile
  const attachments = []
  const failed = []
  const list = Array.isArray(media) ? media : []
  if (list.length === 0) return { attachments, failed }
  let uploads = ''
  if (sessionDir) {
    try {
      uploads = join(String(sessionDir), 'uploads')
      mkdirSync(uploads, { recursive: true })
    } catch (e) {
      // A broken session dir must not swallow the whole message: fall through to
      // the per-item failure path so the peer still gets an answer.
      uploads = ''
      console.warn(`[telegram] cannot create ${join(String(sessionDir), 'uploads')}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  const cap = Number(maxBytes) > 0 ? Number(maxBytes) : 20 * 1024 * 1024
  for (const item of list) {
    try {
      if (!uploads) throw new Error('session directory unavailable')
      const info = await getFileFn({ baseUrl, token, fileId: item.fileId, signal })
      const filePath = String(info?.file_path || '')
      if (!filePath) throw new Error('getFile returned no file_path')
      const buf = await downloadFileFn({ baseUrl, token, filePath, maxBytes: cap, signal })
      const name = uniqueName(uploads, sanitizeName(item.name, `${item.kind || 'file'}${extname(filePath) || ''}`))
      writeFileSync(join(uploads, name), buf)
      attachments.push({ name, relPath: `uploads/${name}`, size: buf.length })
    } catch (e) {
      failed.push(item.name || item.kind || 'attachment')
      console.warn(
        `[telegram] media download failed (${item.name || item.kind}): ${e instanceof Error ? e.message : String(e)}`,
      )
    }
  }
  return { attachments, failed }
}

/**
 * Goal text handed to the agent. The host appends its own description for every
 * attachment, so a message that produced attachments sends only the text — and a
 * media-only message whose downloads all failed still says what arrived.
 */
export function buildGoal({ text, media, attachments, failed, mediaLabel }) {
  let goal = String(text || '')
  const have = Array.isArray(attachments) ? attachments.length : 0
  if (!goal && have === 0 && Array.isArray(media) && media.length > 0) {
    goal = typeof mediaLabel === 'string' ? mediaLabel : ''
  }
  if (Array.isArray(failed) && failed.length > 0) {
    goal += `${goal ? '\n' : ''}（附件下载失败：${failed.join('、')}）`
  }
  return goal
}

// ── delivery pipeline ──

function truncateReason(err) {
  const s = (err instanceof Error ? err.message : String(err ?? '')).replace(/\s+/g, ' ').trim()
  return s.length > 120 ? s.slice(0, 119) + '…' : s
}

/**
 * @param deps {{
 *   readConfig: () => object,
 *   hostCall: (name: string, args?: object) => Promise<any>,
 *   store: { activeSessionId, rememberSessionId, dataDir },
 *   listBots: () => object[],
 *   allowedUser: (bot: object, who: object) => boolean,
 *   patchBotRuntime: (botId: string, patch: object) => void,
 *   startTyping: (bot: object, room: object) => () => void,
 *   runSerialized: (sessionId: string, fn: () => Promise<any>) => Promise<any>,
 *   sendText: (args: object) => Promise<any>,
 *   denied: (botId: string, who: string) => void,
 *   warn?: (message: string) => void,
 * }}
 */
export function createInboundPipeline(deps) {
  const {
    readConfig,
    hostCall,
    store,
    patchBotRuntime,
    startTyping,
    runSerialized,
    sendText,
    denied = () => {},
    warn = () => {},
  } = deps

  /** Best-effort notice so a failed turn is never silent. */
  async function replyFailure(bot, room, err, replyTo) {
    try {
      const cfg = readConfig()
      if (!cfg.enabled || !bot.secret.token) return
      await sendText({
        baseUrl: cfg.baseUrl,
        token: bot.secret.token,
        chatId: room.chatId,
        messageThreadId: room.messageThreadId,
        text: `⚠️ 处理失败，请稍后重试（${truncateReason(err)}）`,
        replyToMessageId: replyTo,
        chunkChars: bot.chunkChars,
        chunkDelayMs: bot.chunkDelayMs,
      })
    } catch (e) {
      warn(`failure notice failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  /**
   * Policy gate + delivery for one update. The caller (the poll loop) owns the
   * update-id dedupe and the cursor; this function must not touch either.
   */
  async function dispatchUpdate(runner, bot, update) {
    const msg = messageOf(update)
    if (!msg) return
    const chat = msg.chat || {}
    const from = msg.from || {}
    // Never answer another bot: that is how two bots end up in an infinite echo.
    if (from.is_bot === true) return
    if (chat.id === undefined || chat.id === null) return
    const chatType = String(chat.type || 'private')
    const peerKey = peerKeyForChat({
      chatType,
      chatId: chat.id,
      messageThreadId: msg.message_thread_id,
    })
    const room = {
      botId: bot.id,
      peerKey,
      chatId: String(chat.id),
      messageThreadId: Number(msg.message_thread_id) || 0,
      chatType,
    }

    if (chatType === 'private') {
      const isOwner = bot.dmPolicy === 'open' || deps.allowedUser(bot, { userId: from.id, username: from.username })
      if (!isOwner) {
        denied(bot.id, String(from.id ?? from.username ?? 'unknown'))
        return
      }
    } else if (
      !isBotAddressed(msg, {
        botUsername: bot.botUsername,
        botUserId: bot.botUserId,
        groupPolicy: bot.groupPolicy,
      })
    ) {
      return
    }

    await deps.chainPerPeer(roomKey(bot.id, peerKey), () => deliverMessage(runner, bot, room, msg))
  }

  async function deliverMessage(runner, bot, room, msg) {
    const cfg = readConfig()
    const text = textOf(msg)
    const entities = entitiesOf(msg)
    const clean =
      room.chatType === 'private'
        ? text
        : stripBotMention(text, { botUsername: bot.botUsername, botUserId: bot.botUserId, entities })

    // Pack-level slash commands never reach the agent (and never touch media).
    const parsed = parseCommand(clean)
    if (parsed) {
      await deps.handleCommand(bot, room, parsed, msg)
      return
    }

    const media = inboundMedia(msg)
    if (!clean.trim() && media.length === 0) return // nothing to deliver

    const sessionId = store.activeSessionId(bot.id, room.peerKey)
    // A file-only first message is titled by the wall-clock stamp; later messages
    // never carry a title at all (the host stamps the index title write-once).
    const firstMessage = clean.trim() || clockTitle()
    const isNewSession = !readSession(store.dataDir, sessionId)
    const ensured = await hostCall('ensureSessionDir', {
      sessionId,
      ...(isNewSession ? { firstMessage } : {}),
      permissionMode: { approvals: 'auto' },
    })
    const runSessionId = typeof ensured?.sessionId === 'string' && ensured.sessionId ? ensured.sessionId : sessionId
    if (runSessionId !== sessionId) {
      // Tombstoned id → the host allocated a fresh session. Stick to it, or every
      // later message would spawn yet another conversation.
      warn(`session id rebound: ${sessionId} -> ${runSessionId} (sticking with the new one)`)
      store.rememberSessionId(bot.id, room.peerKey, runSessionId)
    }

    const cap = Math.max(1, Math.min(bot.maxFileMB, deps.downloadMaxMB)) * 1024 * 1024
    const { attachments, failed } = await landMedia({
      baseUrl: cfg.baseUrl,
      token: bot.secret.token,
      sessionDir: typeof ensured?.absolutePath === 'string' ? ensured.absolutePath : '',
      media,
      maxBytes: cap,
      signal: runner?.abort?.signal,
    })

    // Written BEFORE the run: the pi-extension reads this record to learn which
    // bot (and therefore which token/persona) owns the session.
    writeSession(store.dataDir, runSessionId, {
      botId: bot.id,
      peerKey: room.peerKey,
      chatId: room.chatId,
      messageThreadId: room.messageThreadId,
      chatType: room.chatType,
      lastInboundAt: Date.now(),
    })
    const now = Date.now()
    if (runner) runner.lastInboundAt = now
    patchBotRuntime(bot.id, { lastInboundAt: now })

    const stopTyping = startTyping(bot, room)
    try {
      const goal = buildGoal({ text: clean, media, attachments, failed, mediaLabel: mediaGoalLabel(media) })
      const opts = {
        sessionId: runSessionId,
        goal,
        permissionMode: { approvals: 'auto' },
      }
      if (attachments.length > 0) opts.attachments = attachments
      const res = await runSerialized(runSessionId, () => hostCall('agentRun', opts))
      if (res && res.ok === false) {
        // Tell the user instead of failing silently in the fatiao UI only.
        await replyFailure(bot, room, new Error(String(res.message || 'agent run failed')))
      }
    } finally {
      stopTyping()
    }
  }

  return { dispatchUpdate, deliverMessage, replyFailure, truncateReason }
}
