// signal/pi-extension.js — PORT B agentHooks for the Signal channel.
//
// Runs in BOTH seats (in-process Electron main + sandboxed agent worker): no
// electron import, no bridge object, only the pack's own stateless modules.
//
// This extension never talks to signal-cli. signal-cli holds an exclusive lock on
// the account directory, so exactly one process may own the session — the
// backend. What the extension does instead is append its reply to data/outbox.json
// (same file format the backend already uses for retries) and the backend
// delivers it. That keeps the "the run's final answer" decision here, where the
// run state lives, and the transport in exactly one place.
//
// Every hook is wrapped in try/catch — a spool failure must never break the run.

import { readSession as defaultReadSession } from './sessionmap.js'
import { enqueueOutbox as defaultEnqueueOutbox } from './outbox.js'
import { absoluteFilePath, canonicalFilePath } from './filekey.js'

// Appended to the system prompt for channel sessions only.
export const CHANNEL_APPENDIX = [
  '你在 Signal 单聊里（不是 fatiao 桌面窗口）。规则：',
  '1. 回复短、纯文本；不要用 Markdown 表格，代码用 ``` 围栏。',
  '2. 需要用户确认或选择时，直接用「1) … 2) …」提问，不要调用结构化提问工具（对方看不到弹窗）。',
  '3. 要发文件给用户：先 artifact.import 该文件（fatiao 会话里会出现文件卡片，并自动发到 Signal）；'
    + '另外单独一行写 MEDIA:/绝对/路径 作为兜底（文件已 import 时不会重复发送）。',
  '4. 工具被阻止时，用一句话告诉用户原因。',
].join('\n')

const SESSION_CACHE_MS = 3000
const PROGRESS_COALESCE_MS = 3000
const REASON_MAX = 200

// Long tools worth a "started" line.
const LONG_TOOL_RES = [/^bash$/, /^artifact\.import$/, /^web\./, /^browser\./, /^file\./, /^plugin\.subagent\./]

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

/** Split "MEDIA:/path" lines out of an assistant reply. */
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

// ── extension state (per session, in-process only) ──

const runs = new Map()
const channelCache = new Map()

function runState(api) {
  const key = api.sessionId || 'default'
  let st = runs.get(key)
  if (!st) {
    st = { lastProgressAt: 0, todoSent: false, finalText: '', files: [], queuedFiles: new Set() }
    runs.set(key, st)
  }
  return st
}

function resetRunState(api) {
  runs.set(api.sessionId || 'default', { lastProgressAt: 0, todoSent: false, finalText: '', files: [], queuedFiles: new Set() })
}

/** Cached (3s) "is this session a Signal session?" — session object on hit. */
function cachedChannel(api, deps) {
  const sid = api.sessionId
  if (!sid) return null
  const now = Date.now()
  const c = channelCache.get(sid)
  if (c && now - c.at < SESSION_CACHE_MS) return c.session
  let session = null
  try {
    const s = deps.sessionmap.readSession(api.dataDir, sid)
    session = s && typeof s === 'object' ? s : null
  } catch {
    session = null
  }
  channelCache.set(sid, { at: now, session })
  return session
}

async function readConfig(api) {
  try {
    const cfg = await api.hostCall('getPluginConfig', {})
    return cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg : {}
  } catch (err) {
    api.log?.('[signal] getPluginConfig failed:', err instanceof Error ? err.message : String(err))
    return {}
  }
}

/** Enabled + linked gate: a disabled channel must never spool (fail-closed). */
function spoolable(config) {
  // An absent `enabled` means on (the host plugin Switch is the real on/off).
  return config?.enabled !== false && typeof config?.account === 'string' && config.account !== ''
}

function errText(err) {
  if (!err) return 'unknown error'
  const msg = err instanceof Error ? err.message : String(err)
  const op = err && typeof err === 'object' ? err.op : undefined
  return op && !msg.includes(String(op)) ? `${msg} (${op})` : msg
}

function enqueue(deps, api, entry) {
  try {
    deps.outbox.enqueue(api.dataDir, entry)
    return true
  } catch (e) {
    api.log?.('[signal] outbox enqueue failed:', errText(e))
    return false
  }
}

/** Spools one text line for the backend to deliver. Never throws. */
function queueText(api, deps, session, text, config) {
  if (!session || !text) return
  if (!spoolable(config)) return
  enqueue(deps, api, { kind: 'text', peer: session.peerId, text })
}

/** Spools one local file, at most once per run: the artifact.import handover
 * runs during the turn while a `MEDIA:` fallback line lands at agent_settled,
 * and the prompt promises the fallback will not deliver the file twice. */
function queueFile(api, deps, session, filePath, caption, config) {
  if (!session || !filePath) return
  if (!spoolable(config)) return
  const st = runState(api)
  // Canonical key: the artifact.import handover often names the file relative
  // while the MEDIA fallback names it absolute — same file, one queue entry.
  const key = canonicalFilePath(filePath, api.cwd)
  if (!key || st.queuedFiles.has(key)) return
  st.queuedFiles.add(key)
  enqueue(deps, api, { kind: 'file', peer: session.peerId, path: absoluteFilePath(filePath, api.cwd), caption: caption || '' })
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

// ── hook registration ──

function registerHooks(pi, api, deps) {
  // 1) Channel sessions get the Signal-specific prompt appendix.
  pi.on('before_agent_start', async (event) => {
    try {
      const session = cachedChannel(api, deps)
      if (!session) return
      resetRunState(api)
      const base = String(event?.systemPrompt || '')
      // Per-channel persona (optional): APPENDED to the composed prompt, so the
      // product template, plugin appendices (KB/browser/…), memory and evolution
      // notes all survive — only the channel rules come after it, because they
      // are operational constraints that must stay effective.
      const config = await readConfig(api)
      const persona = typeof config.persona === 'string' ? config.persona.trim() : ''
      const head = persona ? `${base}\n\n${persona}` : base
      return { systemPrompt: head + '\n\n' + CHANNEL_APPENDIX }
    } catch (err) {
      api.log?.('[signal] before_agent_start hook failed:', err instanceof Error ? err.message : String(err))
      return
    }
  })

  // 2) Collect — never send — assistant text here. `message_end` fires for every
  //    model turn, so only the last tool-free message is a candidate reply, and it
  //    is spooled once at agent_settled. MEDIA: lines are collected from any turn.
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
        if (config.replyProgress === 'verbose') queueText(api, deps, cachedChannel(api, deps), text, config)
      } else if (!interim && text.trim()) {
        st.finalText = text
      }
    } catch (err) {
      api.log?.('[signal] message_end hook failed:', err instanceof Error ? err.message : String(err))
    }
  })

  // 3) Spool the run's final reply + files exactly once.
  pi.on('agent_settled', async () => {
    try {
      const session = cachedChannel(api, deps)
      if (!session) return
      const st = runState(api)
      const text = st.finalText
      const files = st.files.slice()
      try {
        if (!text.trim() && files.length === 0) return
        const config = await readConfig(api)
        if (!spoolable(config)) return
        if (text.trim()) queueText(api, deps, session, text, config)
        for (const file of files) queueFile(api, deps, session, file, '', config)
      } finally {
        // Reset only after queueing: queueFile's per-run dedupe set must still
        // see the files the artifact.import handover queued during the turn.
        resetRunState(api)
      }
    } catch (err) {
      api.log?.('[signal] agent_settled hook failed:', err instanceof Error ? err.message : String(err))
    }
  })

  // 4a) Progress: one coalesced line when a long tool starts.
  pi.on('tool_execution_start', async (event) => {
    try {
      if (!cachedChannel(api, deps)) return
      const config = await readConfig(api)
      if (!spoolable(config)) return
      const verbose = config.replyProgress === 'verbose'
      if (!verbose && config.replyProgress !== 'chat') return
      const name = String(event?.toolName || '')
      if (!verbose && !isLongTool(name)) return
      const st = runState(api)
      if (!verbose) {
        const now = Date.now()
        if (now - st.lastProgressAt < PROGRESS_COALESCE_MS) return
        st.lastProgressAt = now
      }
      queueText(api, deps, cachedChannel(api, deps), `⚙ ${name} …`, config)
    } catch (err) {
      api.log?.('[signal] tool_execution_start hook failed:', err instanceof Error ? err.message : String(err))
    }
  })

  // 4b) Progress: one line when a tool genuinely failed (policy denials are left
  //     to tool_result so they never double up).
  pi.on('tool_execution_end', async (event) => {
    try {
      if (!cachedChannel(api, deps)) return
      const config = await readConfig(api)
      if (!spoolable(config)) return
      const verbose = config.replyProgress === 'verbose'
      if (!verbose && config.replyProgress !== 'chat') return
      const name = String(event?.toolName || '')
      if (!verbose && !isLongTool(name)) return
      if (!event?.isError) {
        if (verbose) queueText(api, deps, cachedChannel(api, deps), `✓ ${name}`, config)
        return
      }
      const reason = truncate(contentText(event?.result), REASON_MAX)
      if (looksDenied(reason)) return
      const st = runState(api)
      if (!verbose) {
        const now = Date.now()
        if (now - st.lastProgressAt < PROGRESS_COALESCE_MS) return
        st.lastProgressAt = now
      }
      queueText(api, deps, cachedChannel(api, deps), `✗ ${name}：${reason || '失败'}`, config)
    } catch (err) {
      api.log?.('[signal] tool_execution_end hook failed:', err instanceof Error ? err.message : String(err))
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
      const config = await readConfig(api)

      if (event?.isError === true) {
        const reason = truncate(contentText(event?.content), REASON_MAX)
        if (looksDenied(reason)) {
          queueText(api, deps, session, `已阻止 ${name || '工具'}：${denialReason(reason)}`, config)
        }
        return
      }

      if (canonical === 'artifact.import') {
        const path = artifactPath(event)
        if (path) queueFile(api, deps, session, path, '', config)
        return
      }

      if (!/todo/i.test(name)) return
      const st = runState(api)
      if (st.todoSent) return
      const line = currentTaskLine(tasksFromResult(event))
      if (!line) return
      st.todoSent = true
      queueText(api, deps, session, line, config)
    } catch (err) {
      api.log?.('[signal] tool_result hook failed:', err instanceof Error ? err.message : String(err))
    }
  })
}

/**
 * @param api   PORT B host api (slug/dataRoot/dataDir/sessionId/hostCall/log/…).
 * @param deps  optional test seam: { sessionmap, outbox } — production callers
 *              pass nothing and get the real stateless modules.
 */
export function createPiExtensions(api, deps) {
  const d = {
    sessionmap: deps?.sessionmap ?? { readSession: defaultReadSession },
    outbox: deps?.outbox ?? { enqueue: defaultEnqueueOutbox },
  }
  return {
    agentHooks: [
      (pi) => {
        try {
          registerHooks(pi, api, d)
        } catch (err) {
          api.log?.('[signal] registerHooks failed:', err instanceof Error ? err.message : String(err))
        }
      },
    ],
  }
}
