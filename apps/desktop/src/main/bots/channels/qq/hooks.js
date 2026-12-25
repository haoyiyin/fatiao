// hooks.js — the QQ channel's PORT B bodies.
//
// Runs in BOTH seats (inproc Electron main + sandboxed agent worker) through the
// pack's single extension.js: the extension resolves sessionId →
// { agent, channel, botId, peerKey } and calls the owning channel's hooks with a
// hookCtx. Nothing here opens a listener or starts a long timer beyond the run —
// the gateway loop lives in index.js (main seat only).
//
// Persona and 过程消息 come from the AGENT record (the pack extension already
// appended them to the system prompt); this module only frames the channel's own
// outbound behaviour.
//
// Multi-bot rule: the session context names the owning bot; the credentials come
// from that bot's record in this channel's bots.json, the policies from the bot.
// A session without a context, a deleted/disabled bot, a disabled channel or
// missing credentials emits nothing (fail-closed).
//
// Every hook is wrapped in try/catch — a send failure must never break the run.
//
// Rules implemented here:
//   * the FINAL assistant text of a run is flushed once, at agent_settled. QQ
//     cannot edit a sent message, so intermediate narration is only forwarded in
//     `verbose` mode.
//   * `MEDIA:/abs/path` lines and successful artifact.import results are sent as
//     files (one file once per run — canonical key + resolved send path).
//   * progress / denial / todo lines, gated by the AGENT's 过程消息 level.
//   * nothing is sent unless the gateway and this channel are ON and the session
//     belongs to an enabled bot with credentials.

import { enqueueOutbox as defaultEnqueueOutbox } from './outbox.js'
import { absoluteFilePath, canonicalFilePath } from '../filekey.js'
import { botsFileMtime as defaultBotsFileMtime, findBot as defaultFindBot, readBots as defaultReadBots } from './bots.js'
import { readSession as defaultReadSession } from './sessionmap.js'
import {
  isDeniedSendPath as defaultIsDeniedSendPath,
  passiveUsable as defaultPassiveUsable,
  sendMarkdownWithKeyboard as defaultSendMarkdownWithKeyboard,
  sendMediaFile as defaultSendMediaFile,
  sendText as defaultSendText,
} from './outbound.js'

// Appended to the system prompt for QQ sessions only.
export const CHANNEL_APPENDIX = [
  '你在 QQ 里和用户对话（不是发条桌面窗口）。规则：',
  '1. 回复短、纯文本；不要用 Markdown 表格（QQ 里显示不出来），代码用 ``` 围栏。',
  '2. 需要用户确认或选择时，直接用「1) … 2) …」提问，不要调用结构化提问工具（对方看不到弹窗）。',
  '3. 要发文件给用户：先 artifact.import 该文件（发条会话里会出现文件卡片，并自动发到 QQ）；'
    + '另外可以单独一行写 MEDIA:/绝对/路径 作为兜底（文件已 import 时不会重复发送）。',
  '4. 消息会被分成多条发送；把最重要的结论放在最前面，不要依赖「上一条消息」。',
  '5. 工具被阻止时，用一句话告诉用户原因。',
].join('\n')

const SESSION_CACHE_MS = 3000
const PROGRESS_COALESCE_MS = 3000
const REASON_MAX = 200

const LONG_TOOL_RES = [/^bash$/, /^artifact\.import$/, /^web\./, /^browser\./, /^file\./, /^(?:plugin\.)?subagent[._]/]
const DENY_HINTS = ['阻止', '拒绝', 'denied', 'blocked', 'not allowed', 'E_ACCESS']
const MEDIA_LINE = /^\s*MEDIA:\s*(.+?)\s*$/

// ── small helpers ──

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

/** pi API tool name (`artifact_import`) → canonical dotted form. */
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

function errText(err) {
  if (!err) return 'unknown error'
  const msg = err instanceof Error ? err.message : String(err)
  const path = err && typeof err === 'object' ? err.path : undefined
  return path && !msg.includes(String(path)) ? `${msg} (${path})` : msg
}

/**
 * @param host {{
 *   channel: string,
 *   dataDir: string,
 *   dataRoot: string,
 *   readPackConfig: () => object,      // pack-level (gateway master switch)
 *   readChannelConfig: () => object,   // this channel's enabled / baseUrl
 *   drain?: () => Promise<any>,        // outbox drain on settle (index.js owns it)
 *   log?: (message: string) => void,
 *   // test seams (production callers pass nothing)
 *   bots?: { readBots, findBot, botsFileMtime }, sessionmap?: { readSession },
 *   outbox?: { enqueue }, outbound?: { sendText, sendMediaFile, isDeniedSendPath, passiveUsable },
 * }}
 */
export function createHooks(host) {
  const bots = host.bots ?? {
    readBots: defaultReadBots,
    findBot: defaultFindBot,
    botsFileMtime: defaultBotsFileMtime,
  }
  const sessionmap = host.sessionmap ?? { readSession: defaultReadSession }
  const outbox = host.outbox ?? { enqueue: defaultEnqueueOutbox }
  const outbound = host.outbound ?? {
    sendText: defaultSendText,
    sendMarkdownWithKeyboard: defaultSendMarkdownWithKeyboard,
    sendMediaFile: defaultSendMediaFile,
    isDeniedSendPath: defaultIsDeniedSendPath,
    passiveUsable: defaultPassiveUsable,
  }
  const sendMarkdownWithKeyboard =
    typeof outbound.sendMarkdownWithKeyboard === 'function'
      ? outbound.sendMarkdownWithKeyboard
      : null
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

  const channelCache = new Map()

  /**
   * Resolves this session's QQ destination: the session record gives the bot id
   * and the peer; bots.json gives the credentials and the per-bot policies.
   * Returns null (→ nothing is sent) when the session is not a QQ session or the
   * bot has been deleted/disabled since the message arrived.
   *
   * Cached per session for a moment, but the stamp is the bots.json mtime, so an
   * edit (disable / delete / new secret) invalidates it on the very next call.
   * Misses are never cached: a bot may be added right after a message arrives.
   */
  function channelTarget(hookCtx) {
    const sid = hookCtx?.session?.sessionId
    if (!sid) return null
    const now = Date.now()
    const stamp = bots.botsFileMtime(host.dataDir)
    const cached = channelCache.get(sid)
    if (cached && cached.stamp === stamp && now - cached.at < SESSION_CACHE_MS) return cached.target
    let target = null
    try {
      const session = sessionmap.readSession(host.dataDir, sid)
      if (session && typeof session === 'object' && session.botId && session.peerId) {
        const bot = bots.findBot(bots.readBots(host.dataDir), session.botId)
        if (bot && bot.enabled !== false) {
          target = {
            session,
            bot,
            scope: session.scope === 'group' ? 'group' : 'c2c',
            peer: String(session.peerId).replace(/^[ug]:/, ''),
            msgId: String(session.lastMsgId || ''),
            receivedAt: Number(session.lastInboundAt) || 0,
          }
        }
      }
    } catch {
      target = null
    }
    channelCache.set(sid, { at: now, stamp, target })
    return target
  }

  /** Gateway ON + channel ON + this bot enabled with credentials. */
  function sendable(bot) {
    const pack = host.readPackConfig()
    const channel = host.readChannelConfig()
    return (
      pack?.enabled !== false &&
      channel?.enabled !== false &&
      Boolean(bot) &&
      bot.enabled !== false &&
      typeof bot.appId === 'string' &&
      bot.appId.trim() !== '' &&
      typeof bot.appSecret === 'string' &&
      bot.appSecret !== ''
    )
  }

  /** Context object expected by outbound.js (one destructured-arg contract). */
  function sendCtx(target) {
    const channel = host.readChannelConfig()
    return {
      creds: { baseUrl: String(channel?.baseUrl || ''), appId: target.bot.appId, appSecret: target.bot.appSecret, botAgent: target.bot.botAgent },
      scope: target.scope,
      peer: target.peer,
      msgId: target.msgId,
      passive: outbound.passiveUsable({ msgId: target.msgId, scope: target.scope, receivedAt: target.receivedAt }),
      chunkChars: target.bot.chunkChars,
      chunkDelayMs: target.bot.chunkDelayMs,
    }
  }

  /** Enqueue unsent pieces so the backend can retry them on the next drain. */
  function queueOutbox(target, pieces) {
    try {
      for (const piece of pieces) {
        outbox.enqueue(host.dataDir, {
          botId: target.bot.id,
          peer: target.session.peerId,
          sessionId: target.session.sessionId,
          ...piece,
        })
      }
      log(`queued ${pieces.length} unsent piece(s) for retry`)
    } catch (e2) {
      log(`outbox enqueue failed: ${errText(e2)}`)
    }
  }

  /** Send one text to the session's peer. Never throws. */
  async function sendLine(hookCtx, target, text) {
    if (!target || !text) return
    try {
      if (!sendable(target.bot)) return
      await outbound.sendText({ ...sendCtx(target), text, log: (m) => log(m) })
    } catch (err) {
      log(`sendText failed: ${errText(err)}`)
      const remaining = Array.isArray(err?.remaining) && err.remaining.length > 0 ? err.remaining : [String(text)]
      queueOutbox(target, remaining.map((chunk) => ({ kind: 'text', text: chunk })))
    }
  }

  /** Send one local file to the session's peer. Never throws. Returns true on success. */
  async function sendFile(hookCtx, target, filePath, caption) {
    if (!target || !filePath) return false
    try {
      if (!sendable(target.bot)) return false
      if (outbound.isDeniedSendPath(filePath, host.dataRoot)) {
        log(`refusing to send a path under dataRoot/agent: ${filePath}`)
        return false
      }
      await outbound.sendMediaFile({
        ...sendCtx(target),
        filePath,
        caption: caption || '',
        maxFileMB: target.bot.maxFileMB,
        log: (m) => log(m),
      })
      return true
    } catch (err) {
      log(`sendMediaFile failed: ${errText(err)}`)
      queueOutbox(target, [{ kind: 'file', path: filePath, caption: caption || '' }])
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
    return `☐ ${live.indexOf(cur) + 1}/${live.length} ${subject}`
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
    const json = tryJson(contentText(event?.content))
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
    /** Reset the per-run buffer; the pack extension already appended persona. */
    beforeAgentStart(hookCtx) {
      try {
        const target = channelTarget(hookCtx)
        if (!target || !sendable(target.bot)) return undefined
        resetRunState(hookCtx)
        return undefined
      } catch (err) {
        log(`beforeAgentStart hook failed: ${err instanceof Error ? err.message : String(err)}`)
        return undefined
      }
    },

    /**
     * Collect — never send — assistant text here. `message_end` fires for every
     * model turn; only the last tool-free message is the reply, flushed once at
     * agent_settled. MEDIA: lines are collected from any turn.
     */
    async messageEnd(hookCtx) {
      try {
        const msg = hookCtx?.event?.message
        if (!msg || msg.role !== 'assistant') return
        const target = channelTarget(hookCtx)
        if (!target || !sendable(target.bot)) return
        const raw = contentText(msg.content)
        if (!raw.trim()) return
        const { text, files } = extractMedia(raw)
        const st = runState(hookCtx)
        for (const f of files) if (!st.files.includes(f)) st.files.push(f)
        const interim = hasToolCall(msg)
        if (interim && text.trim()) {
          if (progressLevel(hookCtx) === 'verbose') await sendLine(hookCtx, target, text)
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
        const target = channelTarget(hookCtx)
        if (!target || !sendable(target.bot)) return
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
        void sendLine(hookCtx, target, `▸ ${name} …`)
      } catch (err) {
        log(`toolStart hook failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    },

    /** Progress: nothing on success; one line when a long tool genuinely failed. */
    async toolEnd(hookCtx) {
      try {
        const target = channelTarget(hookCtx)
        if (!target || !sendable(target.bot)) return
        const name = String(hookCtx?.event?.toolName || '')
        const verbose = progressLevel(hookCtx) === 'verbose'
        const chatty = progressLevel(hookCtx) === 'chat'
        if (!verbose && !chatty) return
        if (!verbose && !isLongTool(name)) return
        const reason = truncate(contentText(hookCtx?.event?.result), REASON_MAX)
        if (!hookCtx?.event?.isError) {
          if (verbose) void sendLine(hookCtx, target, `✓ ${name}`)
          return
        }
        if (looksDenied(reason)) return
        const st = runState(hookCtx)
        const now = Date.now()
        if (!verbose) {
          if (now - st.lastProgressAt < PROGRESS_COALESCE_MS) return
          st.lastProgressAt = now
        }
        void sendLine(hookCtx, target, `✗ ${name}：${reason || '失败'}`)
      } catch (err) {
        log(`toolEnd hook failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    },

    /** Denial line / artifact.import file / todo line. */
    async toolResult(hookCtx) {
      try {
        const target = channelTarget(hookCtx)
        if (!target || !sendable(target.bot)) return
        const event = hookCtx?.event
        const name = String(event?.toolName || '')
        const canonical = canonicalTool(name)

        if (event?.isError === true) {
          const reason = truncate(contentText(event?.content), REASON_MAX)
          if (progressLevel(hookCtx) !== 'off' && looksDenied(reason)) {
            await sendLine(hookCtx, target, `已阻止 ${name || '工具'}：${denialReason(reason)}`)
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
            await sendFile(hookCtx, target, absoluteFilePath(path, hookCtx.api?.cwd), '')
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
        await sendLine(hookCtx, target, line)
      } catch (err) {
        log(`toolResult hook failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    },

    /** Flush the run's final reply + files exactly once, then drain the outbox. */
    async agentSettled(hookCtx) {
      try {
        // Inproc seat only: the main process owns the drain timer and the poll
        // loop, so a worker-seat kick would drain the same shared outbox file
        // concurrently (cross-process duplicate delivery). Pending entries in
        // the worker still go out on the main timer / the next inbound.
        if (hookCtx?.api?.seat !== 'worker') void host.drain?.()
        const target = channelTarget(hookCtx)
        if (!target) return
        const st = runState(hookCtx)
        const text = st.finalText
        const files = st.files.slice()
        // Keep the set reference: resetRunState below swaps the object, the flush
        // still needs the keys the artifact.import branch recorded this run.
        const sent = st.sentFiles
        resetRunState(hookCtx)
        if (sendable(target.bot) && (text.trim() || files.length > 0)) {
          if (text.trim()) await sendLine(hookCtx, target, text)
          for (const file of files) {
            const key = canonicalFilePath(file, hookCtx.api?.cwd)
            if (!key || sent.has(key)) continue
            sent.add(key)
            await sendFile(hookCtx, target, absoluteFilePath(file, hookCtx.api?.cwd), '')
          }
        }
      } catch (err) {
        log(`agentSettled hook failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    },

    /** Approval prompt / desktop-side resolution: always delivered, even at level off. */
    async approvalPrompt(hookCtx) {
      try {
        const target = channelTarget(hookCtx)
        if (!target || !sendable(target.bot)) return
        const event = hookCtx?.event || {}
        const text = String(event.text || '')
        const buttons = Array.isArray(event.buttons) ? event.buttons.filter(Boolean) : []
        if (buttons.length > 0) {
          const byChoice = (choice) => buttons.find((b) => b && b.choice === choice)
          const toQQButton = (btn) => ({
            id: `ap_${btn.choice}`,
            render_data: {
              label: btn.label,
              visited_label: btn.visitedLabel,
              style: btn.style === 'primary' ? 1 : 0,
            },
            action: {
              type: 2,
              permission: { type: 2 },
              data: btn.replyCommand,
              enter: target.scope === 'c2c',
              unsupport_tips: btn.unsupportTips,
            },
          })
          const rows = []
          const once = byChoice('once')
          const deny = byChoice('deny')
          const session = byChoice('session')
          const always = byChoice('always')
          if (once || deny) {
            const row = []
            if (once) row.push(toQQButton(once))
            if (deny) row.push(toQQButton(deny))
            rows.push({ buttons: row })
          }
          if (session || always) {
            const row = []
            if (session) row.push(toQQButton(session))
            if (always) row.push(toQQButton(always))
            rows.push({ buttons: row })
          }
          const markdown = String(event.markdownText || text || '')
          if (rows.length === 0 || (!markdown.trim() && !text.trim())) return
          try {
            if (typeof sendMarkdownWithKeyboard !== 'function') {
              throw new Error('sendMarkdownWithKeyboard unavailable')
            }
            await sendMarkdownWithKeyboard({
              ...sendCtx(target),
              markdown,
              keyboard: { content: { rows } },
              log: (m) => log(m),
            })
            return
          } catch (err) {
            log(`approval markdown keyboard failed: ${errText(err)}; falling back to plain text`)
            await sendLine(hookCtx, target, text)
            return
          }
        }
        if (!text.trim()) return
        await sendLine(hookCtx, target, text)
      } catch (err) {
        log(`approvalPrompt hook failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    },

    async approvalResolved(hookCtx) {
      try {
        const target = channelTarget(hookCtx)
        if (!target || !sendable(target.bot)) return
        const text = String(hookCtx?.event?.text || '')
        if (!text.trim()) return
        await sendLine(hookCtx, target, text)
      } catch (err) {
        log(`approvalResolved hook failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    },
  }
}
