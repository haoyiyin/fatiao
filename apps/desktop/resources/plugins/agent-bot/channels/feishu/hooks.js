// channels/feishu/hooks.js — the Feishu / Lark channel's PORT B bodies.
//
// Runs in BOTH seats (inproc Electron main + sandboxed agent worker) through the
// pack's single pi-extension.js: the extension resolves sessionId →
// { agent, channel } and calls the owning channel's hooks with a hookCtx.
// Nothing here opens a socket or a listener beyond the run — the long connection
// lives in index.js (main seat only).
//
// Ported from the standalone pack's pi-extension.js with the adapter contract's
// changes:
//   * the persona and the 过程消息 level come from the AGENT (hookCtx.agent /
//     hookCtx.progress) — the per-bot `persona` and the pack-level replyProgress
//     are gone;
//   * the system prompt itself is assembled by the pack's pi-extension (base +
//     persona + progress rules + this module's promptAppendix), so the only job
//     left here is the run state.
//
// Every hook is wrapped in try/catch — a send failure must never break the run.

import { getBot as defaultGetBot } from './bots.js'
import { enqueueOutbox as defaultEnqueueOutbox } from './outbox.js'
import { readSession as defaultReadSession } from './sessionmap.js'
import { absoluteFilePath, canonicalFilePath } from '../../filekey.js'
import { brandHosts } from './brands.js'
import { atPrefix, CHAT_TYPE_GROUP } from './protocol.js'
import {
  isDeniedSendPath as defaultIsDeniedSendPath,
  sendFile as defaultSendFile,
  sendText as defaultSendText,
} from './outbound.js'

/** Appended to the system prompt for this channel's sessions (English-only copy). */
export const CHANNEL_APPENDIX = [
  'You are answering inside a Feishu/Lark chat (not the Fatiao desktop window). Rules:',
  '1. Keep replies short and plain; no Markdown tables, use ``` fences for code.',
  '2. When you need a decision from the user, ask with plain "1) … 2) …" text — never call the structured question tool (the other side cannot see the dialog).',
  '3. To deliver a local file: run artifact.import on it first (it is sent to Feishu automatically), and/or write a separate line `MEDIA:/absolute/path` as a fallback. Files are only sent when asked for or produced by the task.',
  '4. If a tool was blocked, say why in one sentence.',
].join('\n')

const SESSION_CACHE_MS = 3000 // session-file / bots.json existence check cache
const PROGRESS_COALESCE_MS = 3000 // at most one progress line per 3s
const REASON_MAX = 200

const LONG_TOOL_RES = [
  /^bash$/,
  /^artifact\.import$/,
  /^web\./,
  /^browser\./,
  /^file\./,
  /^plugin\.subagent\./,
]

const DENY_HINTS = ['阻止', '拒绝', 'denied', 'blocked', 'not allowed', 'E_ACCESS']
const MEDIA_LINE = /^\s*MEDIA:\s*(.+?)\s*$/

// ── small helpers ──

function str(v) {
  return typeof v === 'string' ? v : ''
}

function contentText(content) {
  if (Array.isArray(content)) {
    return content
      .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text)
      .join('\n')
  }
  if (typeof content === 'string') return content
  if (content && typeof content === 'object') return contentText(content.content)
  return ''
}

function truncate(text, max) {
  const s = String(text == null ? '' : text).replace(/\s+/g, ' ').trim()
  return s.length > max ? s.slice(0, max - 1) + '…' : s
}

function canonicalTool(name) {
  return String(name || '').replace(/_/g, '.')
}

function isLongTool(name) {
  return LONG_TOOL_RES.some((re) => re.test(canonicalTool(name)))
}

function looksDenied(text) {
  return Boolean(text) && DENY_HINTS.some((h) => text.includes(h))
}

/**
 * A blocked tool result already starts with `已被阻止：…`; embedding it in our own
 * `已阻止 <tool>：…` line would show the prefix twice. Strip the host's prefix so
 * the user reads exactly one.
 */
function denialReason(reason) {
  const cleaned = String(reason || '').replace(/^\s*已(?:被)?阻止\s*[：:]\s*/, '')
  return cleaned || '工具被阻止'
}

function hasToolCall(msg) {
  if (Array.isArray(msg?.toolCalls) && msg.toolCalls.length > 0) return true
  const blocks = Array.isArray(msg?.content) ? msg.content : []
  return blocks.some((b) => {
    const t = String(b?.type || '')
    return t === 'toolCall' || t === 'tool_call' || t === 'tool-use' || t === 'toolUse'
  })
}

/** Splits "MEDIA:/path" lines out of an assistant reply. */
export function extractMedia(text) {
  const files = []
  const kept = []
  for (const line of String(text).split('\n')) {
    const m = line.match(MEDIA_LINE)
    if (m && m[1]) {
      files.push(m[1])
      continue
    }
    kept.push(line)
  }
  return { text: kept.join('\n').trim(), files }
}

function tryJson(text) {
  const s = String(text || '').trim()
  if (!s) return null
  try {
    return JSON.parse(s)
  } catch {
    return null
  }
}

function errText(err) {
  if (!err) return 'unknown error'
  const msg = err instanceof Error ? err.message : String(err)
  const op = err && typeof err === 'object' ? err.op : undefined
  return op && !msg.includes(String(op)) ? `${msg} (${op})` : msg
}

function liveTasks(tasks) {
  if (!Array.isArray(tasks)) return null
  return tasks.filter((t) => t && t.status && t.status !== 'deleted')
}

function currentTaskLine(tasks) {
  const live = liveTasks(tasks)
  if (!live || live.length === 0) return null
  const cur = live.find((t) => t.status === 'in_progress') || live.find((t) => t.status === 'pending') || live[0]
  const subject = String(cur.subject || cur.title || '').trim()
  if (!subject) return null
  const idx = live.indexOf(cur) + 1
  return `☐ ${idx}/${live.length} ${subject}`
}

function tasksFromResult(event) {
  const d = event?.details
  if (d && Array.isArray(d.tasks)) return d.tasks
  if (event?.result && event.result.details && Array.isArray(event.result.details.tasks)) {
    return event.result.details.tasks
  }
  const txt = contentText(event?.content) || contentText(event?.result)
  const json = tryJson(txt)
  if (json && Array.isArray(json.tasks)) return json.tasks
  const parsed = []
  for (const line of String(txt || '').split('\n')) {
    const m = line.trim().match(/^\[([a-z_]+)\]\s*#(\d+)\s+(.+)$/)
    if (m) parsed.push({ id: Number(m[2]), status: m[1], subject: m[3] })
  }
  return parsed.length ? parsed : null
}

function artifactPath(event) {
  const input = event?.input && typeof event.input === 'object' ? event.input : null
  const fromInput = input && typeof input.path === 'string' ? input.path : ''
  if (fromInput) return fromInput.trim()
  const json = tryJson(contentText(event?.content))
  if (json) {
    for (const key of ['path', 'absolutePath', 'sourcePath']) {
      if (typeof json[key] === 'string' && json[key].trim()) return json[key].trim()
    }
  }
  return ''
}

/**
 * @param host {{
 *   dataRoot: string,
 *   dataDir: string,                   // this channel's data dir
 *   readPackConfig: () => object,      // pack-level (gateway master switch)
 *   readChannelConfig: () => object,   // this channel's enabled switch
 *   log?: (message: string) => void,
 *   // test seams (production callers pass nothing)
 *   bots?: { getBot }, sessionmap?: { readSession },
 *   outbox?: { enqueue }, outbound?: { sendText, sendFile, isDeniedSendPath },
 * }}
 */
export function createHooks(host) {
  const bots = host.bots ?? { getBot: defaultGetBot }
  const sessionmap = host.sessionmap ?? { readSession: defaultReadSession }
  const outbox = host.outbox ?? { enqueue: defaultEnqueueOutbox }
  const outbound = host.outbound ?? {
    sendText: defaultSendText,
    sendFile: defaultSendFile,
    isDeniedSendPath: defaultIsDeniedSendPath,
  }
  const log = host.log ?? (() => {})

  // ── per-run state (in-process only; the run lives in one extension instance) ──

  const runs = new Map() // sessionId -> run state
  const cache = new Map() // sessionId -> { at, bot, thread }

  function keyOf(hookCtx) {
    return String(hookCtx?.session?.sessionId || 'default')
  }

  function runState(hookCtx) {
    const key = keyOf(hookCtx)
    let st = runs.get(key)
    if (!st) {
      st = { lastProgressAt: 0, todoSent: false, finalText: '', files: [], sentFiles: new Set() }
      runs.set(key, st)
    }
    return st
  }

  function resetRunState(hookCtx) {
    runs.set(keyOf(hookCtx), {
      lastProgressAt: 0,
      todoSent: false,
      finalText: '',
      files: [],
      sentFiles: new Set(),
    })
  }

  /**
   * Fresh read of this session's channel record + the bot it belongs to. Returns
   * null for anything that must not send: unknown session, bot deleted, bot
   * disabled. The pack's pi-extension already proved the session belongs to this
   * channel and to an existing agent.
   */
  function channelOf(hookCtx, { fresh = false } = {}) {
    const sid = keyOf(hookCtx)
    const now = Date.now()
    if (!fresh) {
      const hit = cache.get(sid)
      if (hit && now - hit.at < SESSION_CACHE_MS) return hit.bot || hit.thread ? hit : null
    }
    let thread = null
    try {
      thread = sessionmap.readSession(host.dataDir, sid)
    } catch {
      thread = null
    }
    const botId = str(thread?.botId) || str(hookCtx?.session?.botId)
    let bot = null
    if (botId) {
      try {
        bot = bots.getBot(host.dataDir, botId)
      } catch {
        bot = null
      }
    }
    if (!bot || bot.enabled === false) {
      cache.set(sid, { at: now, bot: null, thread: null })
      return null
    }
    const found = { bot, thread }
    cache.set(sid, { at: now, ...found })
    return found
  }

  /** Gateway ON + channel ON + this bot enabled and complete (fail-closed). */
  function sendable(bot) {
    const pack = host.readPackConfig()
    const channel = host.readChannelConfig()
    return (
      pack?.enabled !== false &&
      channel?.enabled === true &&
      Boolean(bot) &&
      bot.enabled === true &&
      str(bot.secret?.appId) !== '' &&
      str(bot.secret?.appSecret) !== ''
    )
  }

  /** Outbound context for outbound.js (single destructured-arg contract). */
  function sendCtx(found, hookCtx) {
    const { bot, thread } = found
    const ctx = {
      // Every request host comes from the bot's brand (brands.js).
      baseUrl: brandHosts(bot.brand).apiBase,
      appId: bot.secret.appId,
      appSecret: bot.secret.appSecret,
      chatId: str(thread?.chatId) || str(hookCtx?.session?.chatId),
    }
    const chars = Number(bot.chunkChars)
    if (Number.isFinite(chars) && chars > 0) ctx.chunkChars = chars
    const delay = Number(bot.chunkDelayMs)
    if (Number.isFinite(delay) && delay >= 0) ctx.chunkDelayMs = delay
    const maxMB = Number(bot.maxFileMB)
    if (Number.isFinite(maxMB) && maxMB > 0) ctx.maxFileMB = maxMB
    return ctx
  }

  function threadOf(found, hookCtx) {
    return {
      chatId: str(found.thread?.chatId) || str(hookCtx?.session?.chatId),
      peerKey: String(hookCtx?.session?.peerKey || found.thread?.peerId || ''),
      chatType: str(found.thread?.chatType) || str(hookCtx?.session?.chatType),
      lastSenderOpenId: str(found.thread?.lastSenderOpenId),
      botId: found.bot.id,
    }
  }

  /** A group reply must @ the person who asked or the platform will not notify them. */
  function withAt(room, text) {
    if (!text) return text
    if (room.chatType !== CHAT_TYPE_GROUP) return text
    return `${atPrefix(room.lastSenderOpenId)}${text}`
  }

  /** Enqueue unsent pieces so the backend can retry them on the next cycle. */
  function queueOutbox(room, pieces) {
    let accepted = 0
    try {
      for (const piece of pieces) {
        const n = outbox.enqueue(host.dataDir, { botId: room.botId, peer: room.peerKey, ...piece })
        if (Number(n) > 0) accepted++
      }
      if (accepted < pieces.length) {
        // Never claim a piece was queued when the outbox refused it (missing
        // botId/peer): that is the only silent-loss path left in the flush.
        log(`outbox refused ${pieces.length - accepted} unsent piece(s)`)
      }
      if (accepted > 0) log(`queued ${accepted} unsent piece(s) for retry`)
    } catch (e2) {
      log(`outbox enqueue failed: ${errText(e2)}`)
    }
  }

  /** Send one text line to the session's chat. Never throws. */
  async function sendLine(found, hookCtx, text) {
    if (!found || !text) return
    const { bot } = found
    const room = threadOf(found, hookCtx)
    try {
      if (!sendable(bot)) return
      await outbound.sendText({ ...sendCtx(found, hookCtx), text: withAt(room, text) })
    } catch (err) {
      log(`sendText failed: ${errText(err)}`)
      const remaining = Array.isArray(err?.remaining) && err.remaining.length > 0 ? err.remaining : [String(text)]
      const atOpenId = room.chatType === CHAT_TYPE_GROUP ? room.lastSenderOpenId : ''
      queueOutbox(
        room,
        remaining.map((chunk) => ({ kind: 'text', text: chunk, chatId: room.chatId, atOpenId })),
      )
    }
  }

  /** Send one local file. Never throws. */
  async function sendFileTo(found, hookCtx, filePath, caption) {
    if (!found || !filePath) return false
    const { bot } = found
    const room = threadOf(found, hookCtx)
    try {
      if (!sendable(bot)) return false
      if (outbound.isDeniedSendPath(filePath, host.dataRoot)) {
        log(`refusing to send a path under dataRoot/agent: ${filePath}`)
        return false
      }
      await outbound.sendFile({ ...sendCtx(found, hookCtx), filePath, caption: caption || '' })
      return true
    } catch (err) {
      log(`sendFile failed: ${errText(err)}`)
      queueOutbox(room, [{ kind: 'file', path: filePath, caption: caption || '', chatId: room.chatId }])
      return false
    }
  }

  /** The 过程消息 level of the AGENT running this session. */
  function progressLevel(hookCtx) {
    const level = hookCtx?.progress ?? hookCtx?.agent?.replyProgress
    return level === 'off' || level === 'chat' || level === 'verbose' ? level : 'verbose'
  }

  // ── hooks ──────────────────────────────────────────────────────────

  return {
    /**
     * Pure state reset: the pack's pi-extension already appended the agent
     * persona, the progress rules and this channel's appendix to the prompt.
     */
    beforeAgentStart(hookCtx) {
      try {
        const found = channelOf(hookCtx, { fresh: true })
        if (!found || !sendable(found.bot)) return undefined
        resetRunState(hookCtx)
        return undefined
      } catch (err) {
        log(`beforeAgentStart hook failed: ${err instanceof Error ? err.message : String(err)}`)
        return undefined
      }
    },

    /**
     * Collect — never send — assistant text here. `message_end` fires for every
     * model turn, so only the last tool-free message is a candidate reply, and it
     * is flushed once at agent_settled. MEDIA: lines are collected from any turn
     * (a file directive may ride along with a tool call).
     */
    async messageEnd(hookCtx) {
      try {
        const msg = hookCtx?.event?.message
        if (!msg || msg.role !== 'assistant') return
        const found = channelOf(hookCtx)
        if (!found || !sendable(found.bot)) return
        const raw = contentText(msg.content)
        if (!raw.trim()) return
        const { text, files } = extractMedia(raw)
        const st = runState(hookCtx)
        for (const f of files) {
          if (!st.files.includes(f)) st.files.push(f)
        }
        const interim = hasToolCall(msg)
        if (interim && text.trim()) {
          // verbose mode mirrors the run live (narration turns included).
          if (progressLevel(hookCtx) === 'verbose') await sendLine(found, hookCtx, text)
        } else if (!interim && text.trim()) {
          st.finalText = text
        }
      } catch (err) {
        log(`messageEnd hook failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    },

    /** Progress: one coalesced line when a long tool starts. */
    async toolStart(hookCtx) {
      try {
        const found = channelOf(hookCtx)
        if (!found || !sendable(found.bot)) return
        const name = String(hookCtx?.event?.toolName || '')
        const verbose = progressLevel(hookCtx) === 'verbose'
        const chatty = progressLevel(hookCtx) === 'chat'
        if (!verbose && !chatty) return
        if (!verbose && !isLongTool(name)) return
        const st = runState(hookCtx)
        const now = Date.now()
        if (!verbose) {
          if (now - st.lastProgressAt < PROGRESS_COALESCE_MS) return
          st.lastProgressAt = now
        }
        void sendLine(found, hookCtx, `▸ ${name} …`)
      } catch (err) {
        log(`toolStart hook failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    },

    /**
     * Progress: nothing on success; one line when a long tool genuinely failed
     * (policy denials are left to toolResult so they never double up).
     */
    async toolEnd(hookCtx) {
      try {
        const found = channelOf(hookCtx)
        if (!found || !sendable(found.bot)) return
        const name = String(hookCtx?.event?.toolName || '')
        const verbose = progressLevel(hookCtx) === 'verbose'
        const chatty = progressLevel(hookCtx) === 'chat'
        if (!verbose && !chatty) return
        if (!verbose && !isLongTool(name)) return
        const reason = truncate(contentText(hookCtx?.event?.result), REASON_MAX)
        if (!hookCtx?.event?.isError) {
          if (verbose) void sendLine(found, hookCtx, `✓ ${name}`)
          return
        }
        if (looksDenied(reason)) return
        const st = runState(hookCtx)
        const now = Date.now()
        if (!verbose) {
          if (now - st.lastProgressAt < PROGRESS_COALESCE_MS) return
          st.lastProgressAt = now
        }
        void sendLine(found, hookCtx, `✗ ${name}：${reason || '失败'}`)
      } catch (err) {
        log(`toolEnd hook failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    },

    /**
     * Denial line / artifact.import file / todo line.
     */
    async toolResult(hookCtx) {
      try {
        const found = channelOf(hookCtx, { fresh: true })
        if (!found || !sendable(found.bot)) return
        const event = hookCtx?.event
        const name = String(event?.toolName || '')
        const canonical = canonicalTool(name)

        if (event?.isError === true) {
          const reason = truncate(contentText(event?.content), REASON_MAX)
          if (looksDenied(reason)) await sendLine(found, hookCtx, `已阻止 ${name || '工具'}：${denialReason(reason)}`)
          return
        }

        if (canonical === 'artifact.import') {
          const path = artifactPath(event)
          const st = runState(hookCtx)
          // Canonical key: the MEDIA flush at agent_settled names the same file
          // with an absolute path while this branch often sees it relative.
          const key = canonicalFilePath(path, hookCtx.api?.cwd)
          if (path && key && !st.sentFiles.has(key)) {
            st.sentFiles.add(key)
            await sendFileTo(found, hookCtx, absoluteFilePath(path, hookCtx.api?.cwd), '')
          }
          return
        }

        if (!/todo/i.test(name)) return
        const st = runState(hookCtx)
        if (st.todoSent) return
        const line = currentTaskLine(tasksFromResult(event))
        if (!line) return
        st.todoSent = true
        await sendLine(found, hookCtx, line)
      } catch (err) {
        log(`toolResult hook failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    },

    /** Flush the run's final reply + files exactly once. */
    async agentSettled(hookCtx) {
      try {
        const found = channelOf(hookCtx, { fresh: true })
        if (!found) return
        const st = runState(hookCtx)
        const text = st.finalText
        const files = st.files.slice()
        // Keep the set reference: resetRunState below swaps the object, the flush
        // still needs the keys the artifact.import branch recorded this run.
        const sent = st.sentFiles
        resetRunState(hookCtx)
        if (!text.trim() && files.length === 0) return
        if (!sendable(found.bot)) return
        if (text.trim()) await sendLine(found, hookCtx, text)
        for (const file of files) {
          const key = canonicalFilePath(file, hookCtx.api?.cwd)
          if (!key || sent.has(key)) continue
          sent.add(key)
          await sendFileTo(found, hookCtx, absoluteFilePath(file, hookCtx.api?.cwd), '')
        }
      } catch (err) {
        log(`agentSettled hook failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    },
  }
}
