// hooks.js — the Telegram channel's PORT B bodies (reference port).
//
// Runs in BOTH seats (inproc Electron main + sandboxed agent worker) through the
// pack's single extension.js: the extension resolves sessionId →
// { agent, channel, peer } and calls the owning channel's hooks with a hookCtx.
// Nothing here opens a listener or starts a timer beyond the run — the poll loop
// lives in index.js (main seat only).
//
// Multi-bot rule: the session context names the owning bot; the credentials come
// from that bot's record in this channel's bots.json, the persona from the AGENT
// record. A session without a context, a deleted/disabled bot, a disabled channel
// or missing token emits nothing (fail-closed) — a token must never leak across
// bots or into a non-channel session.
//
// Every hook is wrapped in try/catch — a send failure must never break the run.
//
// L0 rules implemented here:
//   * the FINAL assistant text of a run is flushed once, at agent_settled
//     (intermediate "let me check…" turns and tool-carrying messages are NOT
//     forwarded — Telegram cannot edit a message, so chatter would be permanent)
//   * `MEDIA:/abs/path` lines in any assistant message are collected and sent
//     after the text; artifact.import successes are forwarded the same way (each
//     path at most once per run)
//   * progress / denial / todo lines, gated by the bot's 过程消息 level
//   * nothing is sent unless the gateway and this channel are ON and the session
//     belongs to an enabled bot with a token

import { getBot as defaultGetBot } from './bots.js'
import { enqueueOutbox as defaultEnqueueOutbox } from './outbox.js'
import { absoluteFilePath, canonicalFilePath } from '../filekey.js'
import {
  editMessageReplyMarkup as defaultEditMessageReplyMarkup,
  editMessageText as defaultEditMessageText,
  isDeniedSendPath as defaultIsDeniedSendPath,
  sendMediaFile as defaultSendMediaFile,
  sendText as defaultSendText,
} from './outbound.js'

// Appended to the system prompt for this channel's sessions only.
export const CHANNEL_APPENDIX = [
  '你在 Telegram 里（不是 fatiao 桌面窗口）。规则：',
  '1. 回复短、纯文本；不要用 Markdown 表格，代码用 ``` 围栏。',
  '2. 需要用户确认或选择时，直接用「1) … 2) …」提问，不要调用结构化提问工具（对方看不到弹窗）。',
  '3. 要发文件给用户：先 artifact.import 该文件（fatiao 会话里会出现文件卡片，并自动发到 Telegram）；'
    + '另外单独一行写 MEDIA:/绝对/路径 作为兜底（同一次运行里同一个文件只会发一次）。',
  '4. 工具被阻止时，用一句话告诉用户原因。',
].join('\n')

const PROGRESS_COALESCE_MS = 3000 // at most one progress line per 3s
const REASON_MAX = 200 // truncate failure/denial reasons

// Long tools worth a "started" line.
const LONG_TOOL_RES = [/^bash$/, /^artifact\.import$/, /^web\./, /^browser\./, /^file\./, /^(?:plugin\.)?subagent[._]/]

// Denial-looking error text.
const DENY_HINTS = ['阻止', '拒绝', 'denied', 'blocked', 'not allowed', 'E_ACCESS']

const MEDIA_LINE = /^\s*MEDIA:\s*(.+?)\s*$/

// ── small helpers ──────────────────────────────────────────────────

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

/** pi API tool name (`artifact_import`) → canonical dotted form (`artifact.import`). */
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

/** True when the message still carries tool calls (i.e. it is not the final answer). */
function hasToolCall(msg) {
  if (Array.isArray(msg?.toolCalls) && msg.toolCalls.length > 0) return true
  const blocks = Array.isArray(msg?.content) ? msg.content : []
  return blocks.some((b) => {
    const t = String(b?.type || '')
    return t === 'toolCall' || t === 'tool_call' || t === 'tool-use' || t === 'toolUse'
  })
}

/** Split "MEDIA:/path" lines out of an assistant reply (Chinese / spaced paths OK). */
function extractMedia(text) {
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
  return { text: kept.join('\n'), files }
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

/**
 * @param host {{
 *   dataRoot: string,
 *   dataDir: string,
 *   readPackConfig: () => object,      // pack-level (gateway master switch)
 *   readChannelConfig: () => object,   // this channel's enabled / baseUrl
 *   log?: (message: string) => void,
 *   // test seams (production callers pass nothing)
 *   bots?: { getBot }, outbox?: { enqueue }, outbound?: { sendText, sendMediaFile, isDeniedSendPath },
 * }}
 */
export function createHooks(host) {
  const bots = host.bots ?? { getBot: defaultGetBot }
  const outbox = host.outbox ?? { enqueue: defaultEnqueueOutbox }
  const outbound = host.outbound ?? {
    sendText: defaultSendText,
    sendMediaFile: defaultSendMediaFile,
    isDeniedSendPath: defaultIsDeniedSendPath,
    editMessageReplyMarkup: defaultEditMessageReplyMarkup,
    editMessageText: defaultEditMessageText,
  }
  const editMessageReplyMarkup =
    host.editMessageReplyMarkup ?? outbound.editMessageReplyMarkup ?? defaultEditMessageReplyMarkup
  const editMessageText =
    host.editMessageText ?? outbound.editMessageText ?? defaultEditMessageText
  const setApprovalMessageMeta =
    typeof host.setApprovalMessageMeta === 'function' ? host.setApprovalMessageMeta : () => {}
  const log = host.log ?? (() => {})

  // ── per-run state (in-process only; the run lives in one extension instance) ──

  const runs = new Map() // sessionId -> run state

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

  /** The bot record, read FRESH on every call: disabling a bot must stop sends now. */
  function botOf(hookCtx) {
    const botId = String(hookCtx?.session?.botId || '')
    if (!botId) return null
    try {
      return bots.getBot(host.dataDir, botId)
    } catch {
      return null
    }
  }

  /**
   * Gateway ON + channel ON + this bot enabled with a token. Both switches
   * default OFF for a channel that listens on the internet.
   */
  function sendable(bot) {
    const pack = host.readPackConfig()
    const channel = host.readChannelConfig()
    return (
      pack?.enabled !== false &&
      channel?.enabled === true &&
      Boolean(bot) &&
      bot.enabled === true &&
      typeof bot.secret?.token === 'string' &&
      bot.secret.token !== ''
    )
  }

  /** Context object expected by outbound.js (single-destructured-arg contract). */
  function sendCtx(hookCtx, bot) {
    const channel = host.readChannelConfig()
    const session = hookCtx.session
    const ctx = {
      baseUrl: typeof channel?.baseUrl === 'string' && channel.baseUrl ? channel.baseUrl : 'https://api.telegram.org',
      token: bot.secret.token,
      chatId: String(session.chatId ?? ''),
      messageThreadId: Number(session.messageThreadId) || 0,
    }
    const chars = Number(bot.chunkChars)
    if (Number.isFinite(chars) && chars > 0) ctx.chunkChars = chars
    const delay = Number(bot.chunkDelayMs)
    if (Number.isFinite(delay) && delay >= 0) ctx.chunkDelayMs = delay
    const maxMB = Number(bot.maxFileMB)
    if (Number.isFinite(maxMB) && maxMB > 0) ctx.maxFileMB = maxMB
    return ctx
  }

  function errText(err) {
    if (!err) return 'unknown error'
    const msg = err instanceof Error ? err.message : String(err)
    const op = err && typeof err === 'object' ? err.op : undefined
    return op && !msg.includes(String(op)) ? `${msg} (${op})` : msg
  }

  /** Enqueue unsent pieces so the backend can retry them on the next poll. */
  function queueOutbox(hookCtx, ctx, pieces) {
    let accepted = 0
    try {
      for (const piece of pieces) {
        const n = outbox.enqueue(host.dataDir, { botId: ctx.botId, peerKey: ctx.peerKey, ...piece })
        if (Number(n) > 0) accepted++
      }
      if (accepted < pieces.length) {
        // Never claim a piece was queued when the outbox refused it (missing
        // botId/peerKey): that is the only silent-loss path left in the flush.
        log(`outbox refused ${pieces.length - accepted} unsent piece(s)`)
      }
      if (accepted > 0) log(`queued ${accepted} unsent piece(s) for retry`)
    } catch (e2) {
      log(`outbox enqueue failed: ${errText(e2)}`)
    }
  }

  /** Send one text to the session's chat. Never throws. */
  async function sendLine(hookCtx, bot, text) {
    if (!bot || !text) return
    try {
      if (!sendable(bot)) return
      await outbound.sendText({ ...sendCtx(hookCtx, bot), text })
    } catch (err) {
      log(`sendText failed: ${errText(err)}`)
      const ctx = { botId: bot.id, peerKey: String(hookCtx.session.peerKey || '') }
      const remaining = Array.isArray(err?.remaining) && err.remaining.length > 0 ? err.remaining : [String(text)]
      queueOutbox(hookCtx, ctx, remaining.map((chunk) => ({ kind: 'text', text: chunk })))
    }
  }

  /** Send one local file to the session's chat. Never throws. Returns true on success. */
  async function sendFile(hookCtx, bot, filePath, caption) {
    if (!bot || !filePath) return false
    const ctx = { botId: bot.id, peerKey: String(hookCtx.session.peerKey || '') }
    try {
      if (!sendable(bot)) return false
      if (outbound.isDeniedSendPath(filePath, host.dataRoot)) {
        log(`refusing to send a path under dataRoot/agent: ${filePath}`)
        return false
      }
      await outbound.sendMediaFile({ ...sendCtx(hookCtx, bot), filePath, caption: caption || '' })
      return true
    } catch (err) {
      log(`sendMediaFile failed: ${errText(err)}`)
      queueOutbox(hookCtx, ctx, [{ kind: 'file', path: filePath, caption: caption || '' }])
      return false
    }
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

  /** Best-effort extraction of a task list from a todo tool result. */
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

  /** Path of a successful artifact.import call, when the result carries one. */
  function artifactPath(event) {
    const input = event?.input && typeof event.input === 'object' ? event.input : null
    const fromInput = input && typeof input.path === 'string' ? input.path : ''
    if (fromInput) return fromInput.trim()
    const text = contentText(event?.content)
    const json = tryJson(text)
    if (json) {
      for (const key of ['path', 'absolutePath', 'sourcePath']) {
        if (typeof json[key] === 'string' && json[key].trim()) return json[key].trim()
      }
    }
    return ''
  }

  function progressLevel(hookCtx) {
    const level = hookCtx?.progress
    return level === 'off' || level === 'chat' || level === 'verbose' ? level : 'verbose'
  }

  // ── hooks ──────────────────────────────────────────────────────────

  return {
    /**
     * Channel sessions get this channel's own 过程消息 framing on top of the
     * persona and progress rules the pack's extension already appended.
     */
    beforeAgentStart(hookCtx) {
      try {
        if (!botOf(hookCtx) || !sendable(botOf(hookCtx))) return undefined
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
        const bot = botOf(hookCtx)
        if (!bot || !sendable(bot)) return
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
          if (progressLevel(hookCtx) === 'verbose') await sendLine(hookCtx, bot, text)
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
        const bot = botOf(hookCtx)
        if (!bot || !sendable(bot)) return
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
        // Fire-and-forget: a rate-limited progress line must not stall the turn.
        void sendLine(hookCtx, bot, `▸ ${name} …`)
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
        const bot = botOf(hookCtx)
        if (!bot || !sendable(bot)) return
        const name = String(hookCtx?.event?.toolName || '')
        const verbose = progressLevel(hookCtx) === 'verbose'
        const chatty = progressLevel(hookCtx) === 'chat'
        if (!verbose && !chatty) return
        if (!verbose && !isLongTool(name)) return
        const reason = truncate(contentText(hookCtx?.event?.result), REASON_MAX)
        if (!hookCtx?.event?.isError) {
          if (verbose) void sendLine(hookCtx, bot, `✓ ${name}`)
          return
        }
        if (looksDenied(reason)) return
        const st = runState(hookCtx)
        const now = Date.now()
        if (!verbose) {
          if (now - st.lastProgressAt < PROGRESS_COALESCE_MS) return
          st.lastProgressAt = now
        }
        void sendLine(hookCtx, bot, `✗ ${name}：${reason || '失败'}`)
      } catch (err) {
        log(`toolEnd hook failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    },

    /**
     * Denial line / artifact.import file / todo line.
     */
    async toolResult(hookCtx) {
      try {
        const bot = botOf(hookCtx)
        if (!bot || !sendable(bot)) return
        const event = hookCtx?.event
        const name = String(event?.toolName || '')
        const canonical = canonicalTool(name)

        if (event?.isError === true) {
          const reason = truncate(contentText(event?.content), REASON_MAX)
          if (progressLevel(hookCtx) !== 'off' && looksDenied(reason)) {
            await sendLine(hookCtx, bot, `已阻止 ${name || '工具'}：${denialReason(reason)}`)
          }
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
            await sendFile(hookCtx, bot, absoluteFilePath(path, hookCtx.api?.cwd), '')
          }
          return
        }

        if (!/todo/i.test(name)) return
        if (progressLevel(hookCtx) === 'off') return
        const st = runState(hookCtx)
        if (st.todoSent) return
        const line = currentTaskLine(tasksFromResult(event))
        if (!line) return
        st.todoSent = true
        await sendLine(hookCtx, bot, line)
      } catch (err) {
        log(`toolResult hook failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    },

    /** Flush the run's final reply + files exactly once. */
    async agentSettled(hookCtx) {
      try {
        const bot = botOf(hookCtx)
        if (!bot) return
        const st = runState(hookCtx)
        const text = st.finalText
        const files = st.files.slice()
        const sent = st.sentFiles
        resetRunState(hookCtx)
        if (!text.trim() && files.length === 0) return
        if (!sendable(bot)) return
        if (text.trim()) await sendLine(hookCtx, bot, text)
        for (const file of files) {
          const key = canonicalFilePath(file, hookCtx.api?.cwd)
          if (!key || sent.has(key)) continue
          sent.add(key)
          await sendFile(hookCtx, bot, absoluteFilePath(file, hookCtx.api?.cwd), '')
        }
      } catch (err) {
        log(`agentSettled hook failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    },

    /** Approval prompt / desktop-side resolution: always delivered, even at level off. */
    async approvalPrompt(hookCtx) {
      try {
        const bot = botOf(hookCtx)
        if (!bot || !sendable(bot)) return
        const event = hookCtx?.event || {}
        const text = String(event.text || '')
        const buttons = Array.isArray(event.buttons) ? event.buttons.filter(Boolean) : []
        if (buttons.length > 0) {
          const byChoice = (choice) => buttons.find((b) => b && b.choice === choice)
          const once = byChoice('once')
          const deny = byChoice('deny')
          const session = byChoice('session')
          const always = byChoice('always')
          const rows = []
          const row1 = []
          if (once) row1.push({ text: once.label, callback_data: once.callbackData })
          if (deny) row1.push({ text: deny.label, callback_data: deny.callbackData })
          if (row1.length > 0) rows.push(row1)
          const row2 = []
          if (session) row2.push({ text: session.label, callback_data: session.callbackData })
          if (always) row2.push({ text: always.label, callback_data: always.callbackData })
          if (row2.length > 0) rows.push(row2)
          const promptText = String(event.interactiveText || text || '')
          if (!promptText.trim()) return
          try {
            const res = await outbound.sendText({
              ...sendCtx(hookCtx, bot),
              text: promptText,
              replyMarkup: { inline_keyboard: rows },
            })
            const requestId = hookCtx?.event?.request?.requestId
            if (res?.lastMessageId && requestId) {
              setApprovalMessageMeta(String(requestId), {
                chatId: String(hookCtx.session.chatId ?? ''),
                messageThreadId: Number(hookCtx.session.messageThreadId) || 0,
                messageId: res.lastMessageId,
                promptText,
              })
            }
            return
          } catch (err) {
            log(`approval prompt with buttons failed: ${errText(err)}; falling back to plain text`)
            await sendLine(hookCtx, bot, text)
            return
          }
        }
        if (!text.trim()) return
        await sendLine(hookCtx, bot, text)
      } catch (err) {
        log(`approvalPrompt hook failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    },

    async approvalResolved(hookCtx) {
      try {
        const bot = botOf(hookCtx)
        if (!bot || !sendable(bot)) return
        const event = hookCtx?.event || {}
        const meta = event.meta || {}
        if (meta.messageId && typeof editMessageReplyMarkup === 'function') {
          try {
            await editMessageReplyMarkup({
              ...sendCtx(hookCtx, bot),
              chatId: String(meta.chatId || hookCtx.session.chatId || ''),
              messageId: meta.messageId,
              replyMarkup: { inline_keyboard: [] },
            })
          } catch (err) {
            log(`clearing approval buttons failed: ${errText(err)}`)
          }
        }
        const text = String(event.text || '')
        if (!event.answeredFromChannel && text.trim()) {
          await sendLine(hookCtx, bot, text)
        }
      } catch (err) {
        log(`approvalResolved hook failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    },
  }
}
