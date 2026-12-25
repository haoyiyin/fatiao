// hooks.js — the WeChat channel's PORT B bodies.
//
// Runs in BOTH seats (inproc Electron main + sandboxed agent worker) through the
// pack's single extension.js: the extension resolves sessionId →
// { agent, channel, peer, botId } and calls the owning channel's hooks with a
// hookCtx. Nothing here opens a listener or starts a timer beyond the run — the
// long polls live in index.js (main seat only).
//
// Multi-account rule: the session context names the owning ACCOUNT (`botId`); the
// credentials come from that account's own config.json and the peer/context
// token from that account's own sessions/<sessionId>.json. A session without a
// context, a deleted/disabled account, a disabled channel or a missing token
// emits nothing (fail-closed) — a token must never leak across accounts or into
// a non-channel session. The queued fallback entry carries the botId too, so a
// retry can never be sent with another account's credentials.
//
// Persona and 过程消息 level come from the HOST bot and were already applied
// by the pack extension (base + persona + progress rules + this channel's
// promptAppendix); this module only implements the message shaping:
//   * the FINAL assistant text of a run is flushed once, at agent_settled
//     (WeChat cannot edit a message, so intermediate chatter would be permanent)
//   * `MEDIA:/abs/path` lines in any assistant message are collected and sent
//     after the text; artifact.import successes are forwarded the same way (each
//     path at most once per run — `filekey.js` is the canonical key)
//   * progress / denial / todo lines, gated by the bot's 过程消息 level
//   * typing stop + an outbox drain kick, so a rate-limited reply does not wait
//     for the next poll round
//
// Nothing is sent unless the gateway and this channel are ON and the owning
// account is enabled with a token. Every hook is wrapped in try/catch — a send
// failure must never break a run.

import { absoluteFilePath, canonicalFilePath } from '../filekey.js'
import { readSession as defaultReadSession } from './sessionmap.js'
import { enqueueOutbox as defaultEnqueueOutbox } from './outbox.js'
import {
  isDeniedSendPath as defaultIsDeniedSendPath,
  sendMediaFile as defaultSendMediaFile,
  sendText as defaultSendText,
  sendTyping as defaultSendTyping,
  fetchTypingTicket as defaultFetchTypingTicket,
} from './outbound.js'

// Appended to the system prompt for this channel's sessions only.
export const CHANNEL_APPENDIX = [
  '你在微信单聊里（不是 fatiao 桌面窗口）。规则：',
  '1. 回复短、纯文本；不要用 Markdown 表格，代码用 ``` 围栏。',
  '2. 需要用户确认或选择时，直接用「1) … 2) …」提问，不要调用结构化提问工具（对方看不到弹窗）。',
  '3. 要发文件给用户：先 artifact.import 该文件（fatiao 会话里会出现文件卡片，并自动发到微信）；'
    + '另外单独一行写 MEDIA:/绝对/路径 作为兜底（文件已 import 时不会重复发送）。',
  '4. 工具被阻止时，用一句话告诉用户原因。',
].join('\n')

const PROGRESS_COALESCE_MS = 3000 // at most one progress line per 3s
const REASON_MAX = 200 // truncate failure/denial reasons
const TYPING_TICKET_TTL_MS = 8 * 60 * 1000

// Long tools worth a "started" line.
const LONG_TOOL_RES = [/^bash$/, /^artifact\.import$/, /^web\./, /^browser\./, /^file\./, /^(?:plugin\.)?subagent[._]/]

// Denial-looking error text.
const DENY_HINTS = ['阻止', '拒绝', 'denied', 'blocked', 'not allowed', 'E_ACCESS']

const MEDIA_LINE = /^\s*MEDIA:\s*(.+?)\s*$/

// ── small helpers ──────────────────────────────────────────────────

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

/** Split "MEDIA:/path" lines out of an assistant reply. */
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

/**
 * @param host {{
 *   dataRoot: string,
 *   dataDir: string,                            // this channel's data dir
 *   readPackConfig: () => object,               // gateway master switch
 *   readChannelConfig: () => object,            // enabled / chunk* / maxFileMB / botAgent
 *   readAccountConfig: (botId) => object,       // botToken / accountId / baseUrl / dmPolicy / allowedUserIds
 *   readAccountRecord: (botId) => object|null,  // bots.json record (enabled switch)
 *   sessionDir: (botId) => string,              // accounts/<botId> (transport session files)
 *   log?: (message: string) => void,
 *   drain?: () => Promise<number>,              // outbox drain kick (settle), optional
 *   // test seams (production callers pass nothing)
 *   sessionmap?: { readSession }, outbox?: { enqueue }, outbound?: {...},
 * }}
 */
export function createHooks(host) {
  const sessionmap = host.sessionmap ?? { readSession: defaultReadSession }
  const outbox = host.outbox ?? { enqueue: defaultEnqueueOutbox }
  const outbound = host.outbound ?? {
    sendText: defaultSendText,
    sendMediaFile: defaultSendMediaFile,
    sendTyping: defaultSendTyping,
    fetchTypingTicket: defaultFetchTypingTicket,
    isDeniedSendPath: defaultIsDeniedSendPath,
  }
  const log = host.log ?? (() => {})
  const readAccountConfig = host.readAccountConfig ?? (() => ({}))
  const readAccountRecord = host.readAccountRecord ?? (() => null)
  const sessionDir = host.sessionDir ?? (() => host.dataDir)

  // ── per-run state (in-process only; the run lives in one extension instance) ──

  const runs = new Map() // sessionId -> run state

  function keyOf(hookCtx) {
    return String(hookCtx?.api?.sessionId || hookCtx?.session?.sessionId || 'default')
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

  /** The channel session record (peer + context token), read fresh each call. */
  function channelSession(hookCtx) {
    const sid = keyOf(hookCtx)
    const botId = str(hookCtx?.session?.botId)
    if (!sid || sid === 'default' || !botId) return null
    try {
      const s = sessionmap.readSession(sessionDir(botId), sid)
      return s && typeof s === 'object' ? s : null
    } catch {
      return null
    }
  }

  /**
   * The account that owns this run, read FRESH on every call: disabling an
   * account must stop sends now, and the credentials are ALWAYS this account's.
   */
  function accountOf(hookCtx) {
    const botId = str(hookCtx?.session?.botId)
    if (!botId) return null
    try {
      const rec = readAccountRecord(botId)
      if (!rec) return null
      return { botId, rec, cfg: readAccountConfig(botId) || {} }
    } catch {
      return null
    }
  }

  /**
   * Gateway ON + channel ON + this account enabled with a token. All switches are
   * explicit; an unsigned account can never send.
   */
  function sendable(acc) {
    const pack = host.readPackConfig()
    const channel = host.readChannelConfig()
    return (
      pack?.enabled !== false &&
      channel?.enabled === true &&
      Boolean(acc) &&
      acc.rec.enabled === true &&
      typeof acc.cfg.botToken === 'string' &&
      acc.cfg.botToken !== ''
    )
  }

  /** Context object expected by outbound.js (single-destructured-arg contract). */
  function sendCtx(hookCtx, acc) {
    const channel = host.readChannelConfig()
    const session = channelSession(hookCtx)
    const peer = String(session?.peerId || hookCtx?.session?.peerKey || '')
    const ctx = {
      baseUrl: acc.cfg.baseUrl,
      token: acc.cfg.botToken,
      peer,
      chunkChars: channel?.chunkChars,
      chunkDelayMs: channel?.chunkDelayMs,
    }
    if (session?.lastContextToken) ctx.contextToken = session.lastContextToken
    if (channel?.botAgent) ctx.botAgent = channel.botAgent
    return ctx
  }

  function errText(err) {
    if (!err) return 'unknown error'
    const msg = err instanceof Error ? err.message : String(err)
    const op = err && typeof err === 'object' ? err.op : undefined
    return op && !msg.includes(String(op)) ? `${msg} (${op})` : msg
  }

  /** Enqueue unsent chunks/files for THIS account so the drain can retry them. */
  function queueOutbox(acc, peer, pieces) {
    try {
      for (const piece of pieces) outbound && outbox.enqueue(host.dataDir, { botId: acc?.botId, peer, ...piece })
    } catch (e2) {
      log(`outbox enqueue failed: ${errText(e2)}`)
    }
  }

  /** Send one text line to the session's peer. Never throws. */
  async function sendLine(hookCtx, acc, text) {
    if (!acc || !text) return
    const session = channelSession(hookCtx)
    const peer = String(session?.peerId || hookCtx?.session?.peerKey || '')
    if (!peer) return
    try {
      if (!sendable(acc)) return
      await outbound.sendText({ ...sendCtx(hookCtx, acc), text })
    } catch (err) {
      log(`sendText failed: ${errText(err)}`)
      const remaining = Array.isArray(err?.remaining) && err.remaining.length > 0 ? err.remaining : [String(text)]
      queueOutbox(acc, peer, remaining.map((chunk) => ({ kind: 'text', text: chunk })))
    }
  }

  /** Send one local file to the session's peer. Never throws. Returns true on success. */
  async function sendFile(hookCtx, acc, filePath, caption) {
    if (!acc || !filePath) return false
    const session = channelSession(hookCtx)
    const peer = String(session?.peerId || hookCtx?.session?.peerKey || '')
    if (!peer) return false
    try {
      if (!sendable(acc)) return false
      if (outbound.isDeniedSendPath(filePath, host.dataRoot)) {
        log(`refusing to send a path under dataRoot/agent: ${filePath}`)
        return false
      }
      await outbound.sendMediaFile({ ...sendCtx(hookCtx, acc), filePath, caption: caption || '' })
      return true
    } catch (err) {
      log(`sendMediaFile failed: ${errText(err)}`)
      queueOutbox(acc, peer, [{ kind: 'file', path: filePath, caption: caption || '' }])
      return false
    }
  }

  /** Best-effort "typing…" stop so the WeChat client does not keep the dots. */
  async function stopTyping(hookCtx, acc) {
    try {
      const session = channelSession(hookCtx)
      if (!session?.peerId || !acc) return
      let ticket = session.typingTicket
      const at = Number(session.typingTicketAt) || 0
      if (!ticket || Date.now() - at > TYPING_TICKET_TTL_MS) {
        ticket = await outbound.fetchTypingTicket({
          baseUrl: acc.cfg.baseUrl,
          token: acc.cfg.botToken,
          peer: session.peerId,
          contextToken: session.lastContextToken,
          botAgent: acc.cfg.botAgent || undefined,
        })
      }
      if (!ticket) return
      await outbound.sendTyping({
        baseUrl: acc.cfg.baseUrl,
        token: acc.cfg.botToken,
        peer: session.peerId,
        ticket,
        status: 0,
        botAgent: acc.cfg.botAgent || undefined,
      })
    } catch (err) {
      log(`stopTyping failed: ${errText(err)}`)
    }
  }

  /** 过程消息 level comes from the host port (`progressLevelFor`). */
  function progressLevel(hookCtx) {
    const level = hookCtx?.progress
    return level === 'off' || level === 'chat' || level === 'verbose' ? level : 'verbose'
  }

  // ── hooks ──────────────────────────────────────────────────────────

  return {
    /**
     * The channel appendix + persona are assembled by the pack extension; here we
     * only reset the per-run bookkeeping for the session's new turn.
     */
    beforeAgentStart(hookCtx) {
      try {
        if (!accountOf(hookCtx) || !channelSession(hookCtx)) return undefined
        resetRunState(hookCtx)
        return undefined
      } catch (err) {
        log(`beforeAgentStart hook failed: ${errText(err)}`)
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
        if (!channelSession(hookCtx)) return
        const acc = accountOf(hookCtx)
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
          if (progressLevel(hookCtx) === 'verbose') await sendLine(hookCtx, acc, text)
        } else if (!interim && text.trim()) {
          st.finalText = text
        }
      } catch (err) {
        log(`messageEnd hook failed: ${errText(err)}`)
      }
    },

    /** Progress: one coalesced line when a long tool starts. */
    async toolStart(hookCtx) {
      try {
        if (!channelSession(hookCtx)) return
        const acc = accountOf(hookCtx)
        if (!sendable(acc)) return
        const name = String(hookCtx?.event?.toolName || '')
        const level = progressLevel(hookCtx)
        if (level === 'off') return
        if (level === 'chat' && !isLongTool(name)) return
        const st = runState(hookCtx)
        const now = Date.now()
        if (level === 'chat') {
          if (now - st.lastProgressAt < PROGRESS_COALESCE_MS) return
          st.lastProgressAt = now
        }
        // Fire-and-forget: a rate-limited progress line must not stall the turn.
        void sendLine(hookCtx, acc, `▸ ${name} …`)
      } catch (err) {
        log(`toolStart hook failed: ${errText(err)}`)
      }
    },

    /**
     * Progress: nothing on success; one line when a long tool genuinely failed
     * (policy denials are left to toolResult so they never double up).
     */
    async toolEnd(hookCtx) {
      try {
        if (!channelSession(hookCtx)) return
        const acc = accountOf(hookCtx)
        if (!sendable(acc)) return
        const name = String(hookCtx?.event?.toolName || '')
        const level = progressLevel(hookCtx)
        if (level === 'off') return
        if (level === 'chat' && !isLongTool(name)) return
        const reason = truncate(contentText(hookCtx?.event?.result), REASON_MAX)
        if (!hookCtx?.event?.isError) {
          if (level === 'verbose') void sendLine(hookCtx, acc, `✓ ${name}`)
          return
        }
        if (looksDenied(reason)) return
        const st = runState(hookCtx)
        const now = Date.now()
        if (level === 'chat') {
          if (now - st.lastProgressAt < PROGRESS_COALESCE_MS) return
          st.lastProgressAt = now
        }
        void sendLine(hookCtx, acc, `✗ ${name}：${reason || '失败'}`)
      } catch (err) {
        log(`toolEnd hook failed: ${errText(err)}`)
      }
    },

    /**
     * Denial line / artifact.import file / todo line.
     */
    async toolResult(hookCtx) {
      try {
        if (!channelSession(hookCtx)) return
        const acc = accountOf(hookCtx)
        const event = hookCtx?.event
        const name = String(event?.toolName || '')
        const canonical = canonicalTool(name)

        if (event?.isError === true) {
          const reason = truncate(contentText(event?.content), REASON_MAX)
          if (progressLevel(hookCtx) !== 'off' && looksDenied(reason)) {
            await sendLine(hookCtx, acc, `已阻止 ${name || '工具'}：${denialReason(reason)}`)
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
            await sendFile(hookCtx, acc, absoluteFilePath(path, hookCtx.api?.cwd), '')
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
        await sendLine(hookCtx, acc, line)
      } catch (err) {
        log(`toolResult hook failed: ${errText(err)}`)
      }
    },

    /** Flush the run's final reply + files exactly once, then kick the outbox drain. */
    async agentSettled(hookCtx) {
      try {
        if (!channelSession(hookCtx)) return
        const acc = accountOf(hookCtx)
        const st = runState(hookCtx)
        const text = st.finalText
        const files = st.files.slice()
        // Keep the set reference: resetRunState below swaps the object, the flush
        // still needs the keys the artifact.import branch recorded this run.
        const sent = st.sentFiles
        resetRunState(hookCtx)
        // Both are end-of-run side effects and must run even for a silent run.
        await stopTyping(hookCtx, acc)
        // Kick the queue drain immediately so a rate-limited reply does not wait
        // for the next long-poll round. Inproc seat only: there the drain shares
        // its single-flight with the runtime's poll loop. In the worker seat the
        // main process owns the poll (and would drain the same entry
        // concurrently — a cross-process double send).
        if (hookCtx?.api?.seat !== 'worker' && typeof host.drain === 'function') {
          void Promise.resolve(host.drain()).catch(() => {})
        }
        if (!text.trim() && files.length === 0) return
        if (!sendable(acc)) return
        if (text.trim()) await sendLine(hookCtx, acc, text)
        for (const file of files) {
          // Canonical key: an artifact.import during the turn may have named the
          // same file relative while this MEDIA line names it absolute.
          const key = canonicalFilePath(file, hookCtx.api?.cwd)
          if (!key || sent.has(key)) continue
          sent.add(key)
          await sendFile(hookCtx, acc, absoluteFilePath(file, hookCtx.api?.cwd), '')
        }
      } catch (err) {
        log(`agentSettled hook failed: ${errText(err)}`)
      }
    },

    /** Approval prompt / desktop-side resolution: always delivered, even at level off. */
    async approvalPrompt(hookCtx) {
      try {
        if (!channelSession(hookCtx)) return
        const acc = accountOf(hookCtx)
        if (!sendable(acc)) return
        const text = String(hookCtx?.event?.text || '')
        if (!text.trim()) return
        await sendLine(hookCtx, acc, text)
      } catch (err) {
        log(`approvalPrompt hook failed: ${errText(err)}`)
      }
    },

    async approvalResolved(hookCtx) {
      try {
        if (!channelSession(hookCtx)) return
        const acc = accountOf(hookCtx)
        if (!sendable(acc)) return
        const text = String(hookCtx?.event?.text || '')
        if (!text.trim()) return
        await sendLine(hookCtx, acc, text)
      } catch (err) {
        log(`approvalResolved hook failed: ${errText(err)}`)
      }
    },
  }
}
