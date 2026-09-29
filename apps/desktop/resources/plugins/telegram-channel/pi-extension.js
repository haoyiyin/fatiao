// telegram/pi-extension.js — PORT B agentHooks: L0 text downgrade for the
// Telegram channel.
//
// Runs in BOTH seats (inproc Electron main + sandboxed agent worker): no electron
// import, no bridge object, only the pack's own stateless modules. The backend is
// a DIFFERENT module instance (loaded with a ?v= cache-buster), so nothing here
// shares mutable state with it: everything is read from disk / hostCall each time.
//
// Multi-bot rule: the session record (<dataDir>/sessions/<sessionId>.json) names
// the owning bot, and BOTH the credentials and the persona come from that bot's
// record in <dataDir>/bots.json. A session without a record, or whose bot is
// disabled/deleted, emits nothing (fail-closed) — a token must never leak across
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
//   * progress / denial / todo lines
//   * nothing is sent unless the channel is ON and the session belongs to an
//     enabled bot with a token

import { readSession as defaultReadSession } from './sessionmap.js'
import { getBot as defaultGetBot } from './bots.js'
import { enqueueOutbox as defaultEnqueueOutbox } from './outbox.js'
import { absoluteFilePath, canonicalFilePath } from './filekey.js'
import {
  isDeniedSendPath as defaultIsDeniedSendPath,
  sendMediaFile as defaultSendMediaFile,
  sendText as defaultSendText,
} from './outbound.js'

// Appended to the system prompt for channel sessions only.
export const CHANNEL_APPENDIX = [
  '你在 Telegram 里（不是 fatiao 桌面窗口）。规则：',
  '1. 回复短、纯文本；不要用 Markdown 表格，代码用 ``` 围栏。',
  '2. 需要用户确认或选择时，直接用「1) … 2) …」提问，不要调用结构化提问工具（对方看不到弹窗）。',
  '3. 要发文件给用户：先 artifact.import 该文件（fatiao 会话里会出现文件卡片，并自动发到 Telegram）；'
    + '另外单独一行写 MEDIA:/绝对/路径 作为兜底（同一次运行里同一个文件只会发一次）。',
  '4. 工具被阻止时，用一句话告诉用户原因。',
].join('\n')

const SESSION_CACHE_MS = 3000 // session/bot existence check cache
const PROGRESS_COALESCE_MS = 3000 // at most one progress line per 3s
const REASON_MAX = 200 // truncate failure/denial reasons

// Long tools worth a "started" line.
const LONG_TOOL_RES = [/^bash$/, /^artifact\.import$/, /^web\./, /^browser\./, /^file\./, /^plugin\.subagent\./]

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

// ── extension state (per session, in-process only) ─────────────────

const runs = new Map() // sessionId -> run state
const channelCache = new Map() // sessionId -> { at, session }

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

/** Fresh read of this session's channel record; null when this is not our session. */
function readChannelSession(api, deps) {
  const sid = api.sessionId
  if (!sid) return null
  try {
    const session = deps.sessionmap.readSession(api.dataDir, sid)
    if (!session || typeof session !== 'object') return null
    if (typeof session.botId !== 'string' || !session.botId) return null
    return session
  } catch {
    return null
  }
}

/**
 * Session record (cached for 3s — three hooks fire per assistant turn) plus its
 * bot read FRESH on every call: disabling or deleting a bot must stop sends
 * immediately, so the enable flag may never come from a cache.
 */
function channelContext(api, deps) {
  const sid = api.sessionId
  if (!sid) return null
  const now = Date.now()
  const cached = channelCache.get(sid)
  let session
  if (cached && now - cached.at < SESSION_CACHE_MS) {
    session = cached.session
  } else {
    session = readChannelSession(api, deps)
    channelCache.set(sid, { at: now, session })
  }
  if (!session) return null
  try {
    const bot = deps.bots.getBot(api.dataDir, session.botId)
    return bot ? { session, bot } : null
  } catch {
    return null
  }
}

/** Alias kept for readability at the call sites below. */
function cachedChannel(api, deps) {
  return channelContext(api, deps)
}

async function readConfig(api) {
  try {
    const cfg = await api.hostCall('getPluginConfig', {})
    return cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg : {}
  } catch (err) {
    api.log?.('[telegram] getPluginConfig failed:', err instanceof Error ? err.message : String(err))
    return {}
  }
}

/**
 * Channel ON + this bot enabled with a token. The global switch defaults to OFF
 * for this channel, so only an explicit `enabled: true` may emit.
 */
function sendable(config, bot) {
  return (
    config?.enabled === true &&
    Boolean(bot) &&
    bot.enabled === true &&
    typeof bot.secret?.token === 'string' &&
    bot.secret.token !== ''
  )
}

/** Context object expected by outbound.js (single-destructured-arg contract). */
function sendCtx(config, bot, session) {
  const ctx = {
    baseUrl: typeof config.baseUrl === 'string' && config.baseUrl ? config.baseUrl : 'https://api.telegram.org',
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
function queueOutbox(api, deps, ctx, pieces) {
  let accepted = 0
  try {
    for (const piece of pieces) {
      const n = deps.outbox.enqueue(api.dataDir, { botId: ctx.botId, peerKey: ctx.peerKey, ...piece })
      if (Number(n) > 0) accepted++
    }
    if (accepted < pieces.length) {
      // Never claim a piece was queued when the outbox refused it (missing
      // botId/peerKey): that is the only silent-loss path left in the flush.
      api.log?.(`[telegram] outbox refused ${pieces.length - accepted} unsent piece(s)`)
    }
    if (accepted > 0) api.log?.(`[telegram] queued ${accepted} unsent piece(s) for retry`)
  } catch (e2) {
    api.log?.('[telegram] outbox enqueue failed:', errText(e2))
  }
}

/** Send one text to the session's chat. Never throws. */
async function sendLine(api, deps, value, text, config) {
  if (!value || !text) return
  try {
    const cfg = config ?? (await readConfig(api))
    if (!sendable(cfg, value.bot)) return
    await deps.outbound.sendText({ ...sendCtx(cfg, value.bot, value.session), text })
  } catch (err) {
    api.log?.('[telegram] sendText failed:', errText(err))
    const ctx = { botId: value.bot.id, peerKey: String(value.session.peerKey || '') }
    const remaining = Array.isArray(err?.remaining) && err.remaining.length > 0 ? err.remaining : [String(text)]
    queueOutbox(api, deps, ctx, remaining.map((chunk) => ({ kind: 'text', text: chunk })))
  }
}

/** Send one local file to the session's chat. Never throws. Returns true on success. */
async function sendFile(api, deps, value, filePath, caption, config) {
  if (!value || !filePath) return false
  const ctx = { botId: value.bot.id, peerKey: String(value.session.peerKey || '') }
  try {
    const cfg = config ?? (await readConfig(api))
    if (!sendable(cfg, value.bot)) return false
    if (deps.outbound.isDeniedSendPath(filePath, api.dataRoot)) {
      api.log?.('[telegram] refusing to send a path under dataRoot/agent:', filePath)
      return false
    }
    await deps.outbound.sendMediaFile({
      ...sendCtx(cfg, value.bot, value.session),
      filePath,
      caption: caption || '',
    })
    return true
  } catch (err) {
    api.log?.('[telegram] sendMediaFile failed:', errText(err))
    queueOutbox(api, deps, ctx, [{ kind: 'file', path: filePath, caption: caption || '' }])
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

// ── hook registration ──────────────────────────────────────────────

function registerHooks(pi, api, deps) {
  // 1) Channel sessions get the Telegram-specific prompt appendix + the bot's
  //    own persona. Both are APPENDED, so the product template, plugin
  //    appendices, memory and evolution notes all survive; the channel rules go
  //    last because they are operational constraints that must stay effective.
  pi.on('before_agent_start', async (event) => {
    try {
      const value = cachedChannel(api, deps)
      if (!value) return
      resetRunState(api)
      const base = String(event?.systemPrompt || '')
      const persona = typeof value.bot.persona === 'string' ? value.bot.persona.trim() : ''
      const head = persona ? `${base}\n\n${persona}` : base
      return { systemPrompt: head + '\n\n' + CHANNEL_APPENDIX }
    } catch (err) {
      api.log?.('[telegram] before_agent_start hook failed:', err instanceof Error ? err.message : String(err))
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
          await sendLine(api, deps, channelContext(api, deps), text, config)
        }
      } else if (!interim && text.trim()) {
        st.finalText = text
      }
    } catch (err) {
      api.log?.('[telegram] message_end hook failed:', err instanceof Error ? err.message : String(err))
    }
  })

  // 3) Flush the run's final reply + files exactly once.
  pi.on('agent_settled', async () => {
    try {
      const value = cachedChannel(api, deps)
      if (!value) return
      const st = runState(api)
      const text = st.finalText
      const files = st.files.slice()
      const sent = st.sentFiles
      resetRunState(api)
      if (!text.trim() && files.length === 0) return
      const config = await readConfig(api)
      if (!sendable(config, value.bot)) return
      if (text.trim()) await sendLine(api, deps, value, text, config)
      for (const file of files) {
        const key = canonicalFilePath(file, api.cwd)
        if (!key || sent.has(key)) continue
        sent.add(key)
        await sendFile(api, deps, value, absoluteFilePath(file, api.cwd), '', config)
      }
    } catch (err) {
      api.log?.('[telegram] agent_settled hook failed:', err instanceof Error ? err.message : String(err))
    }
  })

  // 4a) Progress: one coalesced line when a long tool starts.
  pi.on('tool_execution_start', async (event) => {
    try {
      if (!cachedChannel(api, deps)) return
      const name = String(event?.toolName || '')
      const config = await readConfig(api)
      const verbose = config.replyProgress === 'verbose'
      if (!sendable(config, cachedChannel(api, deps)?.bot)) return
      if (!verbose && config.replyProgress !== 'chat') return
      if (!verbose && !isLongTool(name)) return
      const st = runState(api)
      const now = Date.now()
      if (!verbose) {
        if (now - st.lastProgressAt < PROGRESS_COALESCE_MS) return
        st.lastProgressAt = now
      }
      // Fire-and-forget: a rate-limited progress line must not stall the turn.
      void sendLine(api, deps, channelContext(api, deps), `⚙ ${name} …`, config)
    } catch (err) {
      api.log?.('[telegram] tool_execution_start hook failed:', err instanceof Error ? err.message : String(err))
    }
  })

  // 4b) Progress: nothing on success; one line when a long tool genuinely failed
  //     (policy denials are left to tool_result so they never double up).
  pi.on('tool_execution_end', async (event) => {
    try {
      if (!cachedChannel(api, deps)) return
      const name = String(event?.toolName || '')
      const config = await readConfig(api)
      if (!sendable(config, cachedChannel(api, deps)?.bot)) return
      const verbose = config.replyProgress === 'verbose'
      if (!verbose && config.replyProgress !== 'chat') return
      if (!verbose && !isLongTool(name)) return
      const reason = truncate(contentText(event?.result), REASON_MAX)
      if (!event?.isError) {
        if (verbose) void sendLine(api, deps, channelContext(api, deps), `✓ ${name}`, config)
        return
      }
      if (looksDenied(reason)) return
      const st = runState(api)
      const now = Date.now()
      if (!verbose) {
        if (now - st.lastProgressAt < PROGRESS_COALESCE_MS) return
        st.lastProgressAt = now
      }
      void sendLine(api, deps, channelContext(api, deps), `✗ ${name}：${reason || '失败'}`, config)
    } catch (err) {
      api.log?.('[telegram] tool_execution_end hook failed:', err instanceof Error ? err.message : String(err))
    }
  })

  // 5) Approval / sandbox denial → one plain-text line.
  // 6) artifact.import success → forward the file (product-standard delivery).
  // 7) Todo tool result → one "current item" line per run.
  pi.on('tool_result', async (event) => {
    try {
      const value = cachedChannel(api, deps)
      if (!value) return
      const name = String(event?.toolName || '')
      const canonical = canonicalTool(name)

      if (event?.isError === true) {
        const reason = truncate(contentText(event?.content), REASON_MAX)
        if (looksDenied(reason)) await sendLine(api, deps, value, `已阻止 ${name || '工具'}：${denialReason(reason)}`)
        return
      }

      if (canonical === 'artifact.import') {
        const path = artifactPath(event)
        const st = runState(api)
        // Canonical key: the MEDIA flush at agent_settled names the same file
        // with an absolute path while this branch often sees it relative.
        const key = canonicalFilePath(path, api.cwd)
        if (path && key && !st.sentFiles.has(key)) {
          st.sentFiles.add(key)
          await sendFile(api, deps, value, absoluteFilePath(path, api.cwd), '')
        }
        return
      }

      if (!/todo/i.test(name)) return
      const st = runState(api)
      if (st.todoSent) return
      const line = currentTaskLine(tasksFromResult(event))
      if (!line) return
      st.todoSent = true
      await sendLine(api, deps, value, line)
    } catch (err) {
      api.log?.('[telegram] tool_result hook failed:', err instanceof Error ? err.message : String(err))
    }
  })
}

/**
 * @param api   PORT B host api (slug/dataRoot/dataDir/sessionId/hostCall/log/...).
 * @param deps  optional test seam: { sessionmap, bots, outbox, outbound } — the
 *              production callers pass nothing and get the real stateless modules.
 */
export function createPiExtensions(api, deps) {
  const d = {
    sessionmap: deps?.sessionmap ?? { readSession: defaultReadSession },
    bots: deps?.bots ?? { getBot: defaultGetBot },
    outbox: deps?.outbox ?? { enqueue: defaultEnqueueOutbox },
    outbound: deps?.outbound ?? {
      sendText: defaultSendText,
      sendMediaFile: defaultSendMediaFile,
      isDeniedSendPath: defaultIsDeniedSendPath,
    },
  }
  return {
    agentHooks: [
      (pi) => {
        try {
          registerHooks(pi, api, d)
        } catch (err) {
          api.log?.('[telegram] registerHooks failed:', err instanceof Error ? err.message : String(err))
        }
      },
    ],
  }
}
