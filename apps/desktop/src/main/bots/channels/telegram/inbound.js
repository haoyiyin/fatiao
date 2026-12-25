// inbound.js — the inbound side of the Telegram channel.
//
// Two concerns, both about a message ARRIVING:
//   1. durable state: the delivered-key store (the poll loop hands each update to
//      its own task and advances the cursor immediately, so a crash restart must
//      not re-run a message) and media landing into `<session>/uploads`.
//   2. the delivery pipeline: bot → binding → agent → session → media → runAgent.
//
// Everything effectful is injected by index.js (`deps`): the host calls, the
// session map, the senders — so the channel stays unit-testable and the routing
// rules live in exactly one place.

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'

import {
  callbackQueryOf,
  clockTitle,
  entitiesOf,
  inboundMedia,
  isBotAddressed,
  mediaGoalLabel,
  messageOf,
  parseCommand,
  peerKeyForChat,
  stripBotMention,
  textOf,
} from './protocol.js'
import {
  answerCallbackQuery as defaultAnswerCallbackQuery,
  downloadFile as defaultDownloadFile,
  editMessageReplyMarkup as defaultEditMessageReplyMarkup,
  editMessageText as defaultEditMessageText,
  getFile as defaultGetFile,
} from './outbound.js'
import { isMainChatId } from '../registry.js'
import { formatChannelFailureNotice, formatSharedMainSessionNotice } from '../channelCopy.js'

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
 *   channel: string,                       // 'telegram'
 *   readConfig: () => object,              // channel config (enabled / baseUrl)
 *   dataDir: string,
 *   resolveAgentForBot: (channel, botId) => object|null,
 *   roomKeyFor: (agentId, channel, botId, peerKey) => string,
 *   sessionIdFor: (roomKey, channel) => string,
 *   rememberSessionId: (roomKey, sessionId, channel) => void,
 *   rememberSession: (record) => void,
 *   sessionContext: (sessionId) => object|null,
 *   ensureSession: (sessionId, firstMessage?, target?) => Promise<{sessionId, absolutePath}>, // target = {agent, channel, botId} for the titler
 *   runAgent: (args) => Promise<any>,
 *   listBots: () => object[],
 *   allowedUser: (bot, who) => boolean,
 *   patchBotRuntime: (botId, patch) => void,
 *   startTyping: (bot, room) => () => void,
 *   runSerialized: (sessionId, fn) => Promise<any>,
 *   chainPerPeer: (key, fn) => Promise<any>,
 *   sendText: (args) => Promise<any>,
 *   handleCommand: (bot, room, parsed, msg) => Promise<boolean>,
 *   denied?: (botId, who) => void,
 *   onInbound?: (event) => void,
 *   warn?: (message) => void,
 * }}
 */
export function createInboundPipeline(deps) {
  const {
    channel,
    readConfig,
    dataDir,
    resolveAgentForBot,
    roomKeyFor,
    sessionIdFor,
    rememberSessionId,
    rememberSession,
    sessionContext,
    ensureSession,
    runAgent,
    patchBotRuntime,
    startTyping,
    runSerialized,
    sendText,
    denied = () => {},
    onInbound = () => {},
    warn = () => {},
  } = deps

  const answerCallbackQueryFn =
    typeof deps.answerCallbackQuery === 'function'
      ? deps.answerCallbackQuery
      : defaultAnswerCallbackQuery
  const editMessageReplyMarkupFn =
    typeof deps.editMessageReplyMarkup === 'function'
      ? deps.editMessageReplyMarkup
      : defaultEditMessageReplyMarkup
  const editMessageTextFn =
    typeof deps.editMessageText === 'function' ? deps.editMessageText : defaultEditMessageText

  async function answerCallback(bot, callbackQueryId, text = '') {
    if (callbackQueryId === undefined || callbackQueryId === null || callbackQueryId === '') return
    if (!bot?.secret?.token) return
    try {
      const cfg = readConfig()
      await answerCallbackQueryFn({
        baseUrl: cfg.baseUrl,
        token: bot.secret.token,
        callbackQueryId,
        text: String(text || ''),
        showAlert: false,
      })
    } catch (e) {
      warn(`answerCallbackQuery failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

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
        text: formatChannelFailureNotice(truncateReason(err)),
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
    const cq = callbackQueryOf(update)
    if (cq) {
      const from = cq.from || {}
      const msg = cq.message || {}
      const chat = msg.chat || {}
      const data = String(cq.data || '')
      if (from.is_bot === true) return
      if (chat.id === undefined || chat.id === null) return
      const chatType = String(chat.type || 'private')
      if (chatType === 'private') {
        const isOwner =
          bot.dmPolicy === 'open' ||
          deps.allowedUser(bot, { userId: from.id, username: from.username })
        if (!isOwner) {
          denied(bot.id, String(from.id ?? from.username ?? 'unknown'))
          await answerCallback(bot, cq.id, '')
          return
        }
      } else {
        if (typeof deps.resolveAgentForBot !== 'function') {
          await answerCallback(bot, cq.id, '')
          return
        }
        if (bot.groupPolicy === 'disabled' || bot.groupPolicy === 'off') {
          await answerCallback(bot, cq.id, '')
          return
        }
      }
      const agent = resolveAgentForBot(channel, bot.id)
      if (!agent) {
        await answerCallback(bot, cq.id, '')
        return
      }
      const peerKey = peerKeyForChat({
        chatType,
        chatId: chat.id,
        messageThreadId: msg.message_thread_id,
      })
      const roomKey = roomKeyFor(agent.id, channel, bot.id, peerKey)
      const sessionId = sessionIdFor(roomKey, channel)
      const res =
        deps.handleApprovalAction?.({
          sessionId,
          channel,
          botId: bot.id,
          peerKey,
          callbackData: data,
        }) ?? { handled: false }
      await answerCallback(bot, cq.id, res.replyText || '')
      if (res.handled) {
        const cfg = readConfig()
        if (cfg.enabled && bot.secret?.token) {
          const originalText = String(msg.text || msg.caption || '')
          const replyText = String(res.replyText || '')
          const chatId = String(chat.id)
          const messageId = Number(msg.message_id) || 0
          const base = { baseUrl: cfg.baseUrl, token: bot.secret.token, chatId }
          // Only the callback that actually resolved the approval may rewrite
          // the card text. A duplicate/late callback (already resolved or
          // expired) must not overwrite the winner's approved copy with the
          // expired notice; it only clears any leftover buttons.
          if (res.resolved === true && replyText && messageId) {
            let newText = originalText ? `${originalText}\n\n${replyText}` : replyText
            if (newText.length > 3999) newText = `${newText.slice(0, 3998)}…`
            try {
              await editMessageTextFn({
                ...base,
                messageId,
                text: newText,
                replyMarkup: { inline_keyboard: [] },
              })
            } catch (e) {
              warn(`editMessageText failed: ${e instanceof Error ? e.message : String(e)}`)
              try {
                await editMessageReplyMarkupFn({
                  ...base,
                  messageId,
                  replyMarkup: { inline_keyboard: [] },
                })
              } catch (e2) {
                warn(`editMessageReplyMarkup failed: ${e2 instanceof Error ? e2.message : String(e2)}`)
              }
              try {
                await sendText({
                  ...base,
                  messageThreadId: Number(msg.message_thread_id) || 0,
                  text: replyText,
                  chunkChars: bot.chunkChars,
                  chunkDelayMs: bot.chunkDelayMs,
                })
              } catch (e3) {
                warn(`approval reply send failed: ${e3 instanceof Error ? e3.message : String(e3)}`)
              }
            }
          } else if (messageId) {
            try {
              await editMessageReplyMarkupFn({
                ...base,
                messageId,
                replyMarkup: { inline_keyboard: [] },
              })
            } catch (e) {
              warn(`editMessageReplyMarkup failed: ${e instanceof Error ? e.message : String(e)}`)
            }
          }
        }
        return
      }
      return
    }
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

    // Routing: this bot must belong to exactly one agent. An unbound bot drops
    // the message fail-closed (nothing is answered with a guessed identity).
    const agent = resolveAgentForBot(channel, bot.id)
    if (!agent) {
      warn(`bot ${bot.id} is not bound to any agent — message dropped`)
      return
    }
    const roomKey = roomKeyFor(agent.id, channel, bot.id, peerKey)

    const text = textOf(msg)
    const entities = entitiesOf(msg)
    const clean =
      room.chatType === 'private'
        ? text
        : stripBotMention(text, { botUsername: bot.botUsername, botUserId: bot.botUserId, entities })
    const sessionId = sessionIdFor(roomKey, channel)
    const parsed = parseCommand(clean)
    if (parsed?.command === '/stop') {
      await deps.handleCommand(bot, room, parsed, msg, agent, roomKey)
      return
    }
    const approval = deps.handleApprovalReply?.({
      sessionId,
      channel,
      botId: bot.id,
      peerKey: room.peerKey,
      text: clean,
    })
    if (approval?.handled) {
      if (approval.replyText) {
        try {
          const cfg = readConfig()
          if (cfg.enabled && bot.secret?.token && typeof sendText === 'function') {
            await sendText({
              baseUrl: cfg.baseUrl,
              token: bot.secret.token,
              chatId: room.chatId,
              messageThreadId: room.messageThreadId,
              text: approval.replyText,
              replyToMessageId: Number(msg?.message_id) || 0,
              chunkChars: bot.chunkChars,
              chunkDelayMs: bot.chunkDelayMs,
            })
          }
        } catch (e) {
          warn(`approval reply failed: ${e instanceof Error ? e.message : String(e)}`)
        }
      }
      return
    }

    await deps.chainPerPeer(roomKey, () => deliverMessage(runner, bot, room, msg, agent, roomKey))
  }

  async function deliverMessage(runner, bot, room, msg, agent, roomKey) {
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
      if (parsed.command === '/new' || parsed.command === '/reset') {
        const cmdSessionId = sessionIdFor(roomKey, channel)
        if (isMainChatId(cmdSessionId)) {
          // Shared with the desktop surface: do not rotate or claim a new session.
          const cfg = readConfig()
          if (cfg.enabled && bot.secret?.token && typeof sendText === 'function') {
            try {
              await sendText({
                baseUrl: cfg.baseUrl,
                token: bot.secret.token,
                chatId: room.chatId,
                messageThreadId: room.messageThreadId,
                text: formatSharedMainSessionNotice(),
                replyToMessageId: Number(msg?.message_id) || 0,
                chunkChars: bot.chunkChars,
                chunkDelayMs: bot.chunkDelayMs,
              })
            } catch (e) {
              warn(`command reply failed: ${e instanceof Error ? e.message : String(e)}`)
            }
          }
          return
        }
      }
      await deps.handleCommand(bot, room, parsed, msg, agent, roomKey)
      return
    }

    const media = inboundMedia(msg)
    if (!clean.trim() && media.length === 0) return // nothing to deliver

    const sessionId = sessionIdFor(roomKey, channel)
    // A file-only first message is titled by the wall-clock stamp; later messages
    // never carry a title at all (the host stamps the index title write-once).
    const firstMessage = clean.trim() || clockTitle()
    const isNewSession = !sessionContext(sessionId)
    const ensured = await ensureSession(sessionId, isNewSession ? firstMessage : undefined, { agent, channel, botId: bot.id })
    const runSessionId = typeof ensured?.sessionId === 'string' && ensured.sessionId ? ensured.sessionId : sessionId
    if (runSessionId !== sessionId) {
      // Tombstoned id → the host allocated a fresh session. Stick to it, or every
      // later message would spawn yet another conversation.
      warn(`session id rebound: ${sessionId} -> ${runSessionId} (sticking with the new one)`)
      rememberSessionId(roomKey, runSessionId, channel)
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

    const now = Date.now()
    if (runner) runner.lastInboundAt = now
    patchBotRuntime(bot.id, { lastInboundAt: now })
    onInbound({ channel, kind: 'inbound', botId: bot.id, peerKey: room.peerKey, sessionId: runSessionId })

    const stopTyping = startTyping(bot, room)
    try {
      const goal = buildGoal({ text: clean, media, attachments, failed, mediaLabel: mediaGoalLabel(media) })
      const res = await runSerialized(runSessionId, async () => {
        // Written inside the serialized section right before the run: peers
        // sharing the Bot's main session must not clobber each other's reply
        // metadata mid-run.
        rememberSession({
          sessionId: runSessionId,
          roomKey,
          agentId: agent.id,
          channel,
          botId: bot.id,
          peerKey: room.peerKey,
          chatId: room.chatId,
          messageThreadId: room.messageThreadId,
          chatType: room.chatType,
          lastInboundAt: now,
        })
        return runAgent({
          sessionId: runSessionId,
          goal,
          attachments,
          agent,
          room: {
            roomKey,
            agentId: agent.id,
            channel,
            botId: bot.id,
            peerKey: room.peerKey,
            chatId: room.chatId,
            messageThreadId: room.messageThreadId,
            chatType: room.chatType,
          },
        })
      })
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
