// wechat-channel/pi-extension.js — PORT B agentHooks: L0 text downgrade for the
// WeChat / iLink channel (plan §4.1 / §4.2).
//
// Runs in BOTH seats (inproc Electron main + sandboxed agent worker): no electron
// import, no bridge object, only the pack's own stateless modules. The backend is
// a DIFFERENT module instance (loaded with a ?v= cache-buster), so nothing here
// shares mutable state with it: everything is read from disk / hostCall each time.
//
// Every hook is wrapped in try/catch — a send failure must never break the run.
//
// L0 rules implemented here:
//   * the FINAL assistant text of a run is flushed once, at agent_settled
//     (intermediate "let me check…" turns and tool-carrying messages are NOT
//     forwarded — WeChat cannot edit messages, so chatter would be permanent)
//   * `MEDIA:/abs/path` lines in any assistant message are collected and sent
//     after the text; artifact.import successes are forwarded the same way
//   * progress / denial / todo lines (plan §4.1 table)
//   * nothing is sent unless the channel is enabled AND the session is a
//     channel session (fail-closed)

import { readSession as defaultReadSession } from './sessionmap.js'
import { enqueueOutbox as defaultEnqueueOutbox } from './outbox.js'
import { absoluteFilePath, canonicalFilePath } from './filekey.js'
import {
  sendText as defaultSendText,
  sendMediaFile as defaultSendMediaFile,
  sendTyping as defaultSendTyping,
  fetchTypingTicket as defaultFetchTypingTicket,
  isDeniedSendPath as defaultIsDeniedSendPath,
} from './outbound.js'

// Plan §4.2 — appended to the system prompt for channel sessions only.
export const CHANNEL_APPENDIX = [
  '你在微信单聊里（不是 fatiao 桌面窗口）。规则：',
  '1. 回复短、纯文本；不要用 Markdown 表格，代码用 ``` 围栏。',
  '2. 需要用户确认或选择时，直接用「1) … 2) …」提问，不要调用结构化提问工具（对方看不到弹窗）。',
  '3. 要发文件给用户：先 artifact.import 该文件（fatiao 会话里会出现文件卡片，并自动发到微信）；'
    + '另外单独一行写 MEDIA:/绝对/路径 作为兜底（文件已 import 时不会重复发送）。',
  '4. 工具被阻止时，用一句话告诉用户原因。',
].join('\n')

const SESSION_CACHE_MS = 3000 // session-file existence check cache
const PROGRESS_COALESCE_MS = 3000 // at most one progress line per 3s
const REASON_MAX = 200 // truncate failure/denial reasons
const TYPING_TICKET_TTL_MS = 8 * 60 * 1000

// Long tools worth a "started" line (plan §4.1 progress row).
const LONG_TOOL_RES = [
  /^bash$/,
  /^artifact\.import$/,
  /^web\./,
  /^browser\./,
  /^file\./,
  /^plugin\.subagent\./,
]

// Denial-looking error text (plan §4.1 approval-denied row).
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

// ── extension state (per session, in-process only) ─────────────────

const runs = new Map() // sessionId -> run state
const channelCache = new Map() // sessionId -> { at, session|null }

function runState(api) {
  const key = api.sessionId || 'default'
  let st = runs.get(key)
  if (!st) {
    st = { lastProgressAt: 0, todoSent: false, finalText: '', files: [], sentFiles: new Set() }
    runs.set(key, st)
  }
  return st
}

function resetRunState(api) {
  runs.set(api.sessionId || 'default', {
    lastProgressAt: 0,
    todoSent: false,
    finalText: '',
    files: [],
    sentFiles: new Set(),
  })
}

/** Fresh read of this session's channel file; null when not a channel session. */
function channelSession(api, deps) {
  const sid = api.sessionId
  if (!sid) return null
  try {
    const s = deps.sessionmap.readSession(api.dataDir, sid)
    return s && typeof s === 'object' ? s : null
  } catch {
    return null
  }
}

/** Cached (3s) "is this session a channel session?" — session object on hit. */
function cachedChannel(api, deps) {
  const sid = api.sessionId
  if (!sid) return null
  const now = Date.now()
  const c = channelCache.get(sid)
  if (c && now - c.at < SESSION_CACHE_MS) return c.session
  const session = channelSession(api, deps)
  channelCache.set(sid, { at: now, session })
  return session
}

async function readConfig(api) {
  try {
    const cfg = await api.hostCall('getPluginConfig', {})
    return cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg : {}
  } catch (err) {
    api.log?.('[wechat] getPluginConfig failed:', err instanceof Error ? err.message : String(err))
    return {}
  }
}

/** Enabled + logged-in gate: a disabled channel must never emit (fail-closed). */
function sendable(config) {
  // An absent `enabled` means on (the host plugin Switch is the real on/off and
  // pairing writes true explicitly) — a missing key must not silence replies.
  return (
    config?.enabled !== false &&
    typeof config?.botToken === 'string' &&
    config.botToken !== ''
  )
}

// Context object expected by outbound.js (single-destructured-arg contract).
function sendCtx(config, session) {
  const ctx = {
    baseUrl:
      typeof config.baseUrl === 'string' && config.baseUrl
        ? config.baseUrl
        : 'https://ilinkai.weixin.qq.com',
    token: typeof config.botToken === 'string' ? config.botToken : '',
    peer: session.peerId,
    contextToken: session.lastContextToken,
  }
  const chars = Number(config.chunkChars)
  if (Number.isFinite(chars) && chars > 0) ctx.chunkChars = chars
  const delay = Number(config.chunkDelayMs)
  if (Number.isFinite(delay) && delay >= 0) ctx.chunkDelayMs = delay
  const maxMB = Number(config.maxFileMB)
  if (Number.isFinite(maxMB) && maxMB > 0) ctx.maxFileMB = maxMB
  if (typeof config.botAgent === 'string' && config.botAgent) ctx.botAgent = config.botAgent
  return ctx
}

function errText(err) {
  if (!err) return 'unknown error'
  const msg = err instanceof Error ? err.message : String(err)
  const op = err && typeof err === 'object' ? err.op : undefined
  return op && !msg.includes(String(op)) ? `${msg} (${op})` : msg
}

/** Send one text line to the session's peer. Never throws. */
async function sendLine(api, deps, session, text, config) {
  if (!session || !text) return
  try {
    const cfg = config ?? (await readConfig(api))
    if (!sendable(cfg)) return
    await deps.outbound.sendText({ ...sendCtx(cfg, session), text })
  } catch (err) {
    api.log?.('[wechat] sendText failed:', errText(err))
    // Rate limits / transient network: queue instead of dropping the reply.
    try {
      const remaining = Array.isArray(err?.remaining) && err.remaining.length > 0 ? err.remaining : [String(text)]
      for (const chunk of remaining) {
        deps.outbox.enqueue(api.dataDir, { kind: 'text', peer: session.peerId, text: chunk })
      }
      api.log?.(`[wechat] queued ${remaining.length} unsent text chunk(s) for retry`)
    } catch (e2) {
      api.log?.('[wechat] outbox enqueue failed:', errText(e2))
    }
  }
}

/** Send one local file to the session's peer. Never throws. Returns true on success. */
async function sendFile(api, deps, session, filePath, caption, config) {
  if (!session || !filePath) return false
  try {
    const cfg = config ?? (await readConfig(api))
    if (!sendable(cfg)) return false
    if (deps.outbound.isDeniedSendPath(filePath, api.dataRoot)) {
      api.log?.('[wechat] refusing to send a path under dataRoot/agent:', filePath)
      return false
    }
    const ctx = sendCtx(cfg, session)
    await deps.outbound.sendMediaFile({ ...ctx, filePath, caption: caption || '' })
    return true
  } catch (err) {
    api.log?.('[wechat] sendMediaFile failed:', errText(err))
    try {
      deps.outbox.enqueue(api.dataDir, { kind: 'file', peer: session.peerId, path: filePath, caption: caption || '' })
      api.log?.('[wechat] queued unsent file for retry:', filePath)
    } catch (e2) {
      api.log?.('[wechat] outbox enqueue failed:', errText(e2))
    }
    return false
  }
}

/** Best-effort "typing…" stop so the WeChat client does not keep the dots. */
async function stopTyping(api, deps, session, config) {
  try {
    if (!session?.peerId) return
    const baseUrl = typeof config.baseUrl === 'string' && config.baseUrl ? config.baseUrl : 'https://ilinkai.weixin.qq.com'
    const token = typeof config.botToken === 'string' ? config.botToken : ''
    let ticket = session.typingTicket
    const at = Number(session.typingTicketAt) || 0
    if (!ticket || Date.now() - at > TYPING_TICKET_TTL_MS) {
      ticket = await deps.outbound.fetchTypingTicket({
        baseUrl,
        token,
        peer: session.peerId,
        contextToken: session.lastContextToken,
        botAgent: config.botAgent || undefined,
      })
    }
    if (!ticket) return
    await deps.outbound.sendTyping({
      baseUrl,
      token,
      peer: session.peerId,
      ticket,
      status: 0,
      botAgent: config.botAgent || undefined,
    })
  } catch (err) {
    api.log?.('[wechat] stopTyping failed:', err instanceof Error ? err.message : String(err))
  }
}

function liveTasks(tasks) {
  if (!Array.isArray(tasks)) return null
  return tasks.filter((t) => t && t.status && t.status !== 'deleted')
}

function currentTaskLine(tasks) {
  const live = liveTasks(tasks)
  if (!live || live.length === 0) return null
  const cur =
    live.find((t) => t.status === 'in_progress') ||
    live.find((t) => t.status === 'pending') ||
    live[0]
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

// ── hook registration ──────────────────────────────────────────────

function registerHooks(pi, api, deps) {
  // 1) Channel sessions get the WeChat-specific prompt appendix.
  pi.on('before_agent_start', async (event) => {
    try {
      const session = cachedChannel(api, deps)
      if (!session) return
      resetRunState(api)
      const base = String(event?.systemPrompt || '')
      // Per-channel persona (optional): APPENDED to the composed prompt, so the
      // product template, plugin appendices (KB/browser/…), memory and evolution
      // notes all survive — only the channel rules are appended after it, because
      // they are operational constraints that must stay effective.
      const config = await readConfig(api)
      const persona = typeof config.persona === 'string' ? config.persona.trim() : ''
      const head = persona ? `${base}\n\n${persona}` : base
      return { systemPrompt: head + '\n\n' + CHANNEL_APPENDIX }
    } catch (err) {
      api.log?.('[wechat] before_agent_start hook failed:', err instanceof Error ? err.message : String(err))
      return
    }
  })

  // 2) Collect — never send — assistant text here. `message_end` fires for every
  //    model turn, so only the last tool-free message is a candidate reply, and
  //    it is flushed once at agent_settled. MEDIA: lines are collected from any
  //    turn (a file directive may ride along with a tool call).
  pi.on('message_end', async (event) => {
    try {
      const msg = event?.message
      if (!msg || msg.role !== 'assistant') return
      if (!cachedChannel(api, deps)) return
      const raw = contentText(msg.content)
      if (!raw.trim()) return
      const { text, files } = extractMedia(raw)
      const st = runState(api)
      for (const f of files) {
        if (!st.files.includes(f)) st.files.push(f)
      }
      const interim = hasToolCall(msg)
      if (interim && text.trim()) {
        // verbose mode mirrors the run live (narration turns included).
        const config = await readConfig(api)
        if (config.replyProgress === 'verbose') {
          await sendLine(api, deps, channelSession(api, deps), text, config)
        }
      } else if (!interim && text.trim()) {
        st.finalText = text
      }
    } catch (err) {
      api.log?.('[wechat] message_end hook failed:', err instanceof Error ? err.message : String(err))
    }
  })

  // 3) Flush the run's final reply + files exactly once.
  pi.on('agent_settled', async () => {
    try {
      const session = cachedChannel(api, deps)
      if (!session) return
      const st = runState(api)
      const text = st.finalText
      const files = st.files.slice()
      // Keep the set reference: resetRunState below swaps the object, the flush
      // still needs the keys the artifact.import branch recorded this run.
      const sent = st.sentFiles
      resetRunState(api)
      const config = await readConfig(api)
      // Both are end-of-run side effects and must run even for a silent run.
      await stopTyping(api, deps, session, config)
      if (!text.trim() && files.length === 0) return
      if (!sendable(config)) return
      if (text.trim()) await sendLine(api, deps, session, text, config)
      for (const file of files) {
        // Canonical key: an artifact.import during the turn may have named the
        // same file relative while this MEDIA line names it absolute.
        const key = canonicalFilePath(file, api.cwd)
        if (!key || sent.has(key)) continue
        sent.add(key)
        await sendFile(api, deps, session, absoluteFilePath(file, api.cwd), '', config)
      }
    } catch (err) {
      api.log?.('[wechat] agent_settled hook failed:', err instanceof Error ? err.message : String(err))
    }
  })

  // 4a) Progress: one coalesced line when a long tool starts.
  pi.on('tool_execution_start', async (event) => {
    try {
      if (!cachedChannel(api, deps)) return
      const name = String(event?.toolName || '')
      const config = await readConfig(api)
      const verbose = config.replyProgress === 'verbose'
      if (!sendable(config)) return
      if (!verbose && config.replyProgress !== 'chat') return
      if (!verbose && !isLongTool(name)) return
      const st = runState(api)
      const now = Date.now()
      if (!verbose) {
        if (now - st.lastProgressAt < PROGRESS_COALESCE_MS) return
        st.lastProgressAt = now
      }
      // Fire-and-forget: a rate-limited progress line must not stall the turn.
      void sendLine(api, deps, channelSession(api, deps), `⚙ ${name} …`, config)
    } catch (err) {
      api.log?.('[wechat] tool_execution_start hook failed:', err instanceof Error ? err.message : String(err))
    }
  })

  // 4b) Progress: nothing on success; one line when a tool genuinely failed
  //     (policy denials are left to tool_result so they never double up).
  pi.on('tool_execution_end', async (event) => {
    try {
      if (!cachedChannel(api, deps)) return
      const name = String(event?.toolName || '')
      const config = await readConfig(api)
      if (!sendable(config)) return
      const verbose = config.replyProgress === 'verbose'
      if (!verbose && config.replyProgress !== 'chat') return
      if (!verbose && !isLongTool(name)) return
      const reason = truncate(contentText(event?.result), REASON_MAX)
      if (!event?.isError) {
        if (verbose) void sendLine(api, deps, channelSession(api, deps), `✓ ${name}`, config)
        return
      }
      // Policy denials are reported by tool_result so they never double up.
      if (looksDenied(reason)) return
      const st = runState(api)
      const now = Date.now()
      if (!verbose) {
        if (now - st.lastProgressAt < PROGRESS_COALESCE_MS) return
        st.lastProgressAt = now
      }
      void sendLine(api, deps, channelSession(api, deps), `✗ ${name}：${reason || '失败'}`, config)
    } catch (err) {
      api.log?.('[wechat] tool_execution_end hook failed:', err instanceof Error ? err.message : String(err))
    }
  })

  // 5) Approval / sandbox denial → one plain-text line.
  // 6) artifact.import success → forward the file (product-standard delivery).
  // 7) Todo tool result → one "current item" line per run.
  pi.on('tool_result', async (event) => {
    try {
      const session = cachedChannel(api, deps)
      if (!session) return
      const name = String(event?.toolName || '')
      const canonical = canonicalTool(name)

      if (event?.isError === true) {
        const reason = truncate(contentText(event?.content), REASON_MAX)
        if (looksDenied(reason)) {
          await sendLine(api, deps, session, `已阻止 ${name || '工具'}：${denialReason(reason)}`)
        }
        return
      }

      if (canonical === 'artifact.import') {
        const path = artifactPath(event)
        const st = runState(api)
        const key = canonicalFilePath(path, api.cwd)
        if (path && key && !st.sentFiles.has(key)) {
          st.sentFiles.add(key)
          await sendFile(api, deps, session, absoluteFilePath(path, api.cwd), '')
        }
        return
      }

      if (!/todo/i.test(name)) return
      const st = runState(api)
      if (st.todoSent) return
      const line = currentTaskLine(tasksFromResult(event))
      if (!line) return
      st.todoSent = true
      await sendLine(api, deps, session, line)
    } catch (err) {
      api.log?.('[wechat] tool_result hook failed:', err instanceof Error ? err.message : String(err))
    }
  })
}

/**
 * @param api   PORT B host api (slug/dataRoot/dataDir/sessionId/hostCall/log/...).
 * @param deps  optional test seam: { sessionmap, outbound } — production callers
 *              pass nothing and get the real stateless modules.
 */
export function createPiExtensions(api, deps) {
  const d = {
    sessionmap: deps?.sessionmap ?? { readSession: defaultReadSession },
    outbox: deps?.outbox ?? { enqueue: defaultEnqueueOutbox },
    outbound: deps?.outbound ?? {
      sendText: defaultSendText,
      sendMediaFile: defaultSendMediaFile,
      sendTyping: defaultSendTyping,
      fetchTypingTicket: defaultFetchTypingTicket,
      isDeniedSendPath: defaultIsDeniedSendPath,
    },
  }
  return {
    agentHooks: [
      (pi) => {
        try {
          registerHooks(pi, api, d)
        } catch (err) {
          api.log?.('[wechat] registerHooks failed:', err instanceof Error ? err.message : String(err))
        }
      },
    ],
  }
}
