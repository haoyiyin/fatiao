// hooks.js — the Signal channel's PORT B bodies.
//
// Runs in BOTH seats (inproc Electron main + sandboxed agent worker) through the
// pack's single extension.js: the extension resolves sessionId → { agent,
// channel, peer } and calls the owning channel's hooks with a hookCtx.
//
// This file NEVER talks to signal-cli: signal-cli takes an exclusive lock on the
// account directory, so exactly one process may own the session — the backend
// runtime. What the hooks do instead is append replies to this channel's
// data/outbox.json (the same file format the backend drains) and the backend
// delivers them. That keeps "what the run's final answer is" here, where the run
// state lives, and the transport in exactly one place.
//
// Persona and 过程消息 come from the AGENT record (hookCtx.agent) — the pack's
// extension already appended both to the system prompt before calling
// beforeAgentStart. Per-bot persona / per-pack reply level no longer exist.
//
// Every hook is wrapped in try/catch — a spool failure must never break the run.

import { enqueueOutbox as defaultEnqueueOutbox } from './outbox.js'
import { getBot } from './bots.js'
import { absoluteFilePath, canonicalFilePath } from '../filekey.js'

// Appended to the system prompt for this channel's sessions only.
export const CHANNEL_APPENDIX = [
  '你在 Signal 单聊里（不是 fatiao 桌面窗口）。规则：',
  '1. 回复短、纯文本；不要用 Markdown 表格，代码用 ``` 围栏。',
  '2. 需要用户确认或选择时，直接用「1) … 2) …」提问，不要调用结构化提问工具（对方看不到弹窗）。',
  '3. 要发文件给用户：先 artifact.import 该文件（fatiao 会话里会出现文件卡片，并自动发到 Signal）；'
    + '另外单独一行写 MEDIA:/绝对/路径 作为兜底（同一次运行里同一个文件只会发一次）。',
  '4. 工具被阻止时，用一句话告诉用户原因。',
].join('\n')

const PROGRESS_COALESCE_MS = 3000
const REASON_MAX = 200

// Long tools worth a "started" line.
const LONG_TOOL_RES = [/^bash$/, /^artifact\.import$/, /^web\./, /^browser\./, /^file\./, /^(?:plugin\.)?subagent[._]/]

// Denial-looking error text.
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

/** Split "MEDIA:/path" lines out of an assistant reply (spaced / CJK paths OK). */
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

/**
 * @param host {{
 *   dataDir: string,
 *   readPackConfig: () => object,      // pack-level gateway master switch
 *   readChannelConfig: () => object,   // this channel's enabled / account
 *   log?: (message: string) => void,
 *   // test seams (production callers pass nothing)
 *   outbox?: { enqueue }, 
 * }}
 */
export function createHooks(host) {
  const outbox = host.outbox ?? { enqueue: defaultEnqueueOutbox }
  const log = host.log ?? (() => {})

  // ── per-run state (in-process only; a run lives in one extension instance) ──

  const runs = new Map() // sessionId -> run state

  function keyOf(hookCtx) {
    return String(hookCtx?.session?.sessionId || 'default')
  }

  function runState(hookCtx) {
    const key = keyOf(hookCtx)
    let st = runs.get(key)
    if (!st) {
      st = { lastProgressAt: 0, todoSent: false, finalText: '', files: [], queuedFiles: new Set() }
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
      queuedFiles: new Set(),
    })
  }

  /** The room record the senders need (peer id / destination). */
  function sessionOf(hookCtx) {
    const s = hookCtx?.session
    return s && typeof s === 'object' && s.peerKey ? s : null
  }

  /** One log line per (bot, sender) — never a user-visible surface. */
  const warnedOnce = new Set()
  function warnOnce(key, message) {
    if (warnedOnce.has(key)) return
    warnedOnce.add(key)
    log(message)
  }

  /**
   * Gateway ON + channel ON + the SESSION's account is linked and enabled. The
   * reply belongs to ONE account now: spooling for an unknown/disabled/unlinked
   * bot must fail closed, or a reply could leave through the wrong identity.
   */
  function spoolable(hookCtx) {
    const session = sessionOf(hookCtx)
    if (!session) return false
    const pack = host.readPackConfig()
    const channel = host.readChannelConfig()
    if (pack?.enabled === false || channel?.enabled !== true) return false
    const botId = String(session.botId || '')
    if (!botId) return false
    const bot = getBot(host.dataDir, botId)
    return Boolean(bot && bot.enabled === true && bot.hasAccount === true)
  }

  /** 过程消息 level — from the AGENT record via the pack extension. */
  function progressLevel(hookCtx) {
    const level = hookCtx?.progress
    return level === 'off' || level === 'chat' || level === 'verbose' ? level : 'verbose'
  }

  function errText(err) {
    if (!err) return 'unknown error'
    const msg = err instanceof Error ? err.message : String(err)
    const op = err && typeof err === 'object' ? err.op : undefined
    return op && !msg.includes(String(op)) ? `${msg} (${op})` : msg
  }

  function enqueue(hookCtx, entry) {
    try {
      const session = sessionOf(hookCtx)
      // The account is part of the entry: the drain picks the sender from it.
      outbox.enqueue(host.dataDir, { botId: session?.botId ? String(session.botId) : '', ...entry })
      return true
    } catch (e) {
      log(`outbox enqueue failed: ${errText(e)}`)
      return false
    }
  }

  /** Spools one text line for the backend to deliver. Never throws. */
  function queueText(hookCtx, text) {
    const session = sessionOf(hookCtx)
    if (!session || !text) return
    if (!spoolable(hookCtx)) return
    enqueue(hookCtx, { kind: 'text', peer: session.peerKey, text })
  }

  /** Spools one local file, at most once per run: the artifact.import handover
   * runs during the turn while a `MEDIA:` fallback line lands at agent_settled,
   * and the prompt promises the fallback will not deliver the file twice. */
  function queueFile(hookCtx, filePath, caption) {
    const session = sessionOf(hookCtx)
    if (!session || !filePath) return
    if (!spoolable(hookCtx)) return
    const st = runState(hookCtx)
    // Canonical key: the artifact.import handover often names the file relative
    // while the MEDIA fallback names it absolute — same file, one queue entry.
    const key = canonicalFilePath(filePath, hookCtx.api?.cwd)
    if (!key || st.queuedFiles.has(key)) return
    st.queuedFiles.add(key)
    enqueue(hookCtx, { kind: 'file', peer: session.peerKey, path: absoluteFilePath(filePath, hookCtx.api?.cwd), caption: caption || '' })
  }

  return {
    /** Run start: reset the per-run collection state (prompt is the pack's job). */
    beforeAgentStart(hookCtx) {
      try {
        if (!spoolable(hookCtx)) return undefined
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
     * is spooled once at agent_settled. MEDIA: lines are collected from any turn.
     */
    async messageEnd(hookCtx) {
      try {
        const msg = hookCtx?.event?.message
        if (!msg || msg.role !== 'assistant') return
        if (!spoolable(hookCtx)) return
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
          if (progressLevel(hookCtx) === 'verbose') queueText(hookCtx, text)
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
        if (!spoolable(hookCtx)) return
        const level = progressLevel(hookCtx)
        if (level === 'off') return
        const name = String(hookCtx?.event?.toolName || '')
        const verbose = level === 'verbose'
        if (!verbose && !isLongTool(name)) return
        const st = runState(hookCtx)
        if (!verbose) {
          const now = Date.now()
          if (now - st.lastProgressAt < PROGRESS_COALESCE_MS) return
          st.lastProgressAt = now
        }
        queueText(hookCtx, `▸ ${name} …`)
      } catch (err) {
        log(`toolStart hook failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    },

    /**
     * Progress: nothing on success (except verbose's ✓); one line when a long
     * tool genuinely failed (policy denials are left to toolResult so they never
     * double up).
     */
    async toolEnd(hookCtx) {
      try {
        if (!spoolable(hookCtx)) return
        const level = progressLevel(hookCtx)
        if (level === 'off') return
        const name = String(hookCtx?.event?.toolName || '')
        const verbose = level === 'verbose'
        if (!verbose && !isLongTool(name)) return
        if (!hookCtx?.event?.isError) {
          if (verbose) queueText(hookCtx, `✓ ${name}`)
          return
        }
        const reason = truncate(contentText(hookCtx?.event?.result), REASON_MAX)
        if (looksDenied(reason)) return
        const st = runState(hookCtx)
        if (!verbose) {
          const now = Date.now()
          if (now - st.lastProgressAt < PROGRESS_COALESCE_MS) return
          st.lastProgressAt = now
        }
        queueText(hookCtx, `✗ ${name}：${reason || '失败'}`)
      } catch (err) {
        log(`toolEnd hook failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    },

    /** Denial line / artifact.import file / todo line. */
    async toolResult(hookCtx) {
      try {
        const session = sessionOf(hookCtx)
        if (!session || !spoolable(hookCtx)) return
        const event = hookCtx?.event
        const name = String(event?.toolName || '')
        const canonical = canonicalTool(name)

        if (event?.isError === true) {
          const reason = truncate(contentText(event?.content), REASON_MAX)
          if (progressLevel(hookCtx) !== 'off' && looksDenied(reason)) {
            queueText(hookCtx, `已阻止 ${name || '工具'}：${denialReason(reason)}`)
          }
          return
        }

        if (canonical === 'artifact.import') {
          const path = artifactPath(event)
          if (path) queueFile(hookCtx, path, '')
          return
        }

        if (!/todo/i.test(name)) return
        if (progressLevel(hookCtx) === 'off') return
        const st = runState(hookCtx)
        if (st.todoSent) return
        const line = currentTaskLine(tasksFromResult(event))
        if (!line) return
        st.todoSent = true
        queueText(hookCtx, line)
      } catch (err) {
        log(`toolResult hook failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    },

    /** Flush the run's final reply + files exactly once. */
    async agentSettled(hookCtx) {
      try {
        const session = sessionOf(hookCtx)
        if (!session) return
        const st = runState(hookCtx)
        const text = st.finalText
        const files = st.files.slice()
        try {
          if (!text.trim() && files.length === 0) return
          if (!spoolable(hookCtx)) return
          if (text.trim()) queueText(hookCtx, text)
          for (const file of files) queueFile(hookCtx, file, '')
        } finally {
          // Reset only after queueing: queueFile's per-run dedupe set must still
          // see the files the artifact.import handover queued during the turn.
          resetRunState(hookCtx)
        }
      } catch (err) {
        log(`agentSettled hook failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    },

    /** Approval prompt / desktop-side resolution: always queued and drained, even at level off. */
    async approvalPrompt(hookCtx) {
      try {
        if (!spoolable(hookCtx)) return
        const text = String(hookCtx?.event?.text || '')
        if (!text.trim()) return
        queueText(hookCtx, text)
        void host.drain?.()
      } catch (err) {
        log(`approvalPrompt hook failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    },

    async approvalResolved(hookCtx) {
      try {
        if (!spoolable(hookCtx)) return
        const text = String(hookCtx?.event?.text || '')
        if (!text.trim()) return
        queueText(hookCtx, text)
        void host.drain?.()
      } catch (err) {
        log(`approvalResolved hook failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    },
  }
}
