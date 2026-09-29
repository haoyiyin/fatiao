// feishu/pi-extension.js — PORT B agentHooks for the Feishu / Lark channel.
//
// Runs in BOTH seats (inproc Electron main + sandboxed agent worker): no electron
// import, no bridge object, only the pack's own stateless modules. The backend is
// a DIFFERENT module instance (loaded with a ?v= cache-buster), so nothing here
// shares mutable state with it: every fact is read from disk / hostCall.
//
// Multi-bot: the session record written by the backend carries `botId`; the
// persona, brand (brands.js) and credentials of THAT bot are the ones used. A
// session without a record (or whose bot was deleted/disabled) is not a channel
// session → nothing is sent.
//
// Rules implemented here:
//   * the FINAL assistant text of a run is flushed once, at agent_settled
//     (intermediate "let me check…" turns are not forwarded — chat messages
//     cannot be edited, so chatter would be permanent)
//   * `MEDIA:/abs/path` lines in any assistant message are collected and sent
//     after the text; artifact.import successes are forwarded the same way
//   * progress / denial / todo lines
//   * group chats get a real @ of the person who asked (otherwise the platform
//     does not notify them)
//   * nothing is sent unless the channel AND the bot are enabled (fail-closed)
//
// Every hook is wrapped in try/catch — a send failure must never break the run.

import { readSession as defaultReadSession } from './sessionmap.js'
import { enqueueOutbox as defaultEnqueueOutbox } from './outbox.js'
import { absoluteFilePath, canonicalFilePath } from './filekey.js'
import { atPrefix, CHAT_TYPE_GROUP } from './protocol.js'
import { brandHosts } from './brands.js'
import { getBot as defaultGetBot } from './bots.js'
import {
  sendText as defaultSendText,
  sendFile as defaultSendFile,
  isDeniedSendPath as defaultIsDeniedSendPath,
} from './outbound.js'

/** Appended to the system prompt for channel sessions (English-only copy). */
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
const CONFIG_CACHE_MS = 2000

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

// ── per-instance state (one instance per pack load per seat) ──
// Deliberately NOT module-level: two instances must not share a run's text or a
// cached config, and the module is imported in more than one seat.

function makeState() {
  return {
    runs: new Map(), // sessionId -> run state
    cache: new Map(), // sessionId -> {at, session, bot}; 'config' -> {at, value}
  }
}

function runState(state, api) {
  const key = api.sessionId || 'default'
  let st = state.runs.get(key)
  if (!st) {
    st = { lastProgressAt: 0, todoSent: false, finalText: '', files: [], sentFiles: new Set() }
    state.runs.set(key, st)
  }
  return st
}

function resetRunState(state, api) {
  state.runs.set(api.sessionId || 'default', {
    lastProgressAt: 0,
    todoSent: false,
    finalText: '',
    files: [],
    sentFiles: new Set(),
  })
}

/**
 * Fresh read of this session's record + the bot it belongs to. Returns null for
 * anything that must not send: unknown session, bot deleted, bot disabled.
 */
function channelOf(state, api, deps, { fresh = false } = {}) {
  const sid = api.sessionId
  if (!sid) return null
  const now = Date.now()
  if (!fresh) {
    const hit = state.cache.get(sid)
    if (hit && now - hit.at < SESSION_CACHE_MS) return hit.session ? hit : null
  }
  let session = null
  try {
    session = deps.sessionmap.readSession(api.dataDir, sid)
  } catch {
    session = null
  }
  let bot = null
  if (session && typeof session.botId === 'string' && session.botId) {
    try {
      bot = deps.bots.getBot(api.dataDir, session.botId)
    } catch {
      bot = null
    }
  }
  if (!bot || bot.enabled === false) {
    state.cache.set(sid, { at: now, session: null, bot: null })
    return null
  }
  state.cache.set(sid, { at: now, session, bot })
  return { session, bot }
}

/**
 * Global config (enabled switch / replyProgress), cached 2s within a run.
 * `fresh` is used at run boundaries so flipping the channel switch takes
 * effect on the next run instead of up to 2s later. Hosts are NOT config: they
 * come from the bot's brand (see sendCtx).
 */
async function readConfig(state, api, { fresh = false } = {}) {
  const key = 'config'
  const now = Date.now()
  const hit = fresh ? null : state.cache.get(key)
  if (hit && now - hit.at < CONFIG_CACHE_MS) return hit.value
  let value = {}
  try {
    const cfg = await api.hostCall('getPluginConfig', {})
    value = cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg : {}
  } catch (err) {
    api.log?.(`[feishu] getPluginConfig failed: ${errText(err)}`)
    value = {}
  }
  state.cache.set(key, { at: now, value })
  return value
}

/** A channel session is sendable only when the pack is on and the bot is enabled. */
function sendable(config, bot) {
  return Boolean(bot) && config?.enabled === true
}

function baseUrlOf(bot) {
  return brandHosts(bot.brand).apiBase
}

/** Outbound context for outbound.js (single destructured-arg contract). */
function sendCtx(config, session, bot) {
  const ctx = {
    // Every request host comes from the bot's brand (brands.js).
    baseUrl: baseUrlOf(bot),
    appId: bot.secret.appId,
    appSecret: bot.secret.appSecret,
    chatId: session.chatId,
  }
  const chars = Number(bot.chunkChars)
  if (Number.isFinite(chars) && chars > 0) ctx.chunkChars = chars
  const delay = Number(bot.chunkDelayMs)
  if (Number.isFinite(delay) && delay >= 0) ctx.chunkDelayMs = delay
  const maxMB = Number(bot.maxFileMB)
  if (Number.isFinite(maxMB) && maxMB > 0) ctx.maxFileMB = maxMB
  return ctx
}

/** A group reply must @ the person who asked or the platform will not notify them. */
function withAt(session, text) {
  if (!text) return text
  if (session?.chatType !== CHAT_TYPE_GROUP) return text
  const who = typeof session.lastSenderOpenId === 'string' ? session.lastSenderOpenId : ''
  return `${atPrefix(who)}${text}`
}

/** Send one text line to the session's chat. Never throws. */
async function sendLine(api, deps, found, text, config) {
  if (!found || !text) return
  const { session, bot } = found
  try {
    if (!sendable(config, bot)) return
    await deps.outbound.sendText({ ...sendCtx(config, session, bot), text: withAt(session, text) })
  } catch (err) {
    api.log?.(`[feishu] sendText failed: ${errText(err)}`)
    try {
      const remaining = Array.isArray(err?.remaining) && err.remaining.length > 0 ? err.remaining : [String(text)]
      for (const chunk of remaining) {
        deps.outbox.enqueue(api.dataDir, {
          kind: 'text',
          botId: bot.id,
          peer: session.peerId,
          chatId: session.chatId,
          atOpenId: session.chatType === CHAT_TYPE_GROUP ? session.lastSenderOpenId : '',
          text: chunk,
        })
      }
      api.log?.(`[feishu] queued ${remaining.length} unsent text chunk(s) for retry`)
    } catch (e2) {
      api.log?.(`[feishu] outbox enqueue failed: ${errText(e2)}`)
    }
  }
}

/** Send one local file. Never throws. */
async function sendFile(api, deps, found, filePath, caption, config) {
  if (!found || !filePath) return false
  const { session, bot } = found
  try {
    if (!sendable(config, bot)) return false
    if (deps.outbound.isDeniedSendPath(filePath, api.dataRoot)) {
      api.log?.('[feishu] refusing to send a path under dataRoot/agent:', filePath)
      return false
    }
    await deps.outbound.sendFile({ ...sendCtx(config, session, bot), filePath, caption: caption || '' })
    return true
  } catch (err) {
    api.log?.(`[feishu] sendFile failed: ${errText(err)}`)
    try {
      deps.outbox.enqueue(api.dataDir, {
        kind: 'file',
        botId: bot.id,
        peer: session.peerId,
        chatId: session.chatId,
        path: filePath,
        caption: caption || '',
      })
      api.log?.(`[feishu] queued unsent file for retry: ${filePath}`)
    } catch (e2) {
      api.log?.(`[feishu] outbox enqueue failed: ${errText(e2)}`)
    }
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
  const cur =
    live.find((t) => t.status === 'in_progress') || live.find((t) => t.status === 'pending') || live[0]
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

// ── hook registration ──

function registerHooks(pi, api, deps, state) {
  // 1) Channel sessions get this bot's persona + the channel appendix.
  pi.on('before_agent_start', async (event) => {
    try {
      const found = channelOf(state, api, deps, { fresh: true })
      if (!found) return
      const config = await readConfig(state, api, { fresh: true })
      if (config?.enabled !== true) return
      resetRunState(state, api)
      const base = String(event?.systemPrompt || '')
      // APPENDED (not replaced): the product template, the other plugin
      // appendices, memory and evolution notes all survive; the channel rules go
      // last because they are operational constraints.
      const persona = typeof found.bot.persona === 'string' ? found.bot.persona.trim() : ''
      const head = persona ? `${base}\n\n${persona}` : base
      return { systemPrompt: `${head}\n\n${CHANNEL_APPENDIX}` }
    } catch (err) {
      api.log?.(`[feishu] before_agent_start hook failed: ${errText(err)}`)
      return
    }
  })

  // 2) Collect — never send — assistant text; flush once at agent_settled.
  pi.on('message_end', async (event) => {
    try {
      const msg = event?.message
      if (!msg || msg.role !== 'assistant') return
      const found = channelOf(state, api, deps)
      if (!found) return
      const raw = contentText(msg.content)
      if (!raw.trim()) return
      const { text, files } = extractMedia(raw)
      const st = runState(state, api)
      for (const f of files) {
        if (!st.files.includes(f)) st.files.push(f)
      }
      const interim = hasToolCall(msg)
      if (interim && text.trim()) {
        const config = await readConfig(state, api)
        if (config.replyProgress === 'verbose') await sendLine(api, deps, found, text, config)
      } else if (!interim && text.trim()) {
        st.finalText = text
      }
    } catch (err) {
      api.log?.(`[feishu] message_end hook failed: ${errText(err)}`)
    }
  })

  // 3) Flush the run's final reply + files exactly once.
  pi.on('agent_settled', async () => {
    try {
      const found = channelOf(state, api, deps, { fresh: true })
      if (!found) return
      const st = runState(state, api)
      const text = st.finalText
      const files = st.files.slice()
      // Keep the set reference: resetRunState below swaps the object, the flush
      // still needs the keys the artifact.import branch recorded this run.
      const sent = st.sentFiles
      resetRunState(state, api)
      const config = await readConfig(state, api, { fresh: true })
      if (!text.trim() && files.length === 0) return
      if (!sendable(config, found.bot)) return
      if (text.trim()) await sendLine(api, deps, found, text, config)
      for (const file of files) {
        const key = canonicalFilePath(file, api.cwd)
        if (!key || sent.has(key)) continue
        sent.add(key)
        await sendFile(api, deps, found, absoluteFilePath(file, api.cwd), '', config)
      }
    } catch (err) {
      api.log?.(`[feishu] agent_settled hook failed: ${errText(err)}`)
    }
  })

  // 4a) Progress: one coalesced line when a long tool starts.
  pi.on('tool_execution_start', async (event) => {
    try {
      const found = channelOf(state, api, deps)
      if (!found) return
      const name = String(event?.toolName || '')
      const config = await readConfig(state, api)
      const verbose = config.replyProgress === 'verbose'
      if (!sendable(config, found.bot)) return
      if (!verbose && config.replyProgress !== 'chat') return
      if (!verbose && !isLongTool(name)) return
      const st = runState(state, api)
      const now = Date.now()
      if (!verbose) {
        if (now - st.lastProgressAt < PROGRESS_COALESCE_MS) return
        st.lastProgressAt = now
      }
      void sendLine(api, deps, found, `⚙ ${name} …`, config)
    } catch (err) {
      api.log?.(`[feishu] tool_execution_start hook failed: ${errText(err)}`)
    }
  })

  // 4b) Progress: one line when a long tool genuinely failed.
  pi.on('tool_execution_end', async (event) => {
    try {
      const found = channelOf(state, api, deps)
      if (!found) return
      const name = String(event?.toolName || '')
      const config = await readConfig(state, api)
      if (!sendable(config, found.bot)) return
      const verbose = config.replyProgress === 'verbose'
      if (!verbose && config.replyProgress !== 'chat') return
      if (!verbose && !isLongTool(name)) return
      const reason = truncate(contentText(event?.result), REASON_MAX)
      if (!event?.isError) {
        if (verbose) void sendLine(api, deps, found, `✓ ${name}`, config)
        return
      }
      if (looksDenied(reason)) return // reported by tool_result, never twice
      const st = runState(state, api)
      const now = Date.now()
      if (!verbose) {
        if (now - st.lastProgressAt < PROGRESS_COALESCE_MS) return
        st.lastProgressAt = now
      }
      void sendLine(api, deps, found, `✗ ${name}：${reason || '失败'}`, config)
    } catch (err) {
      api.log?.(`[feishu] tool_execution_end hook failed: ${errText(err)}`)
    }
  })

  // 5) Denial → one plain-text line; artifact.import → send the file;
  //    todo tool → one "current item" line per run.
  pi.on('tool_result', async (event) => {
    try {
      const found = channelOf(state, api, deps, { fresh: true })
      if (!found) return
      const name = String(event?.toolName || '')
      const canonical = canonicalTool(name)
      const config = await readConfig(state, api)

      if (event?.isError === true) {
        const reason = truncate(contentText(event?.content), REASON_MAX)
        if (looksDenied(reason)) await sendLine(api, deps, found, `已阻止 ${name || '工具'}：${denialReason(reason)}`, config)
        return
      }

      if (canonical === 'artifact.import') {
        const path = artifactPath(event)
        const st = runState(state, api)
        const key = canonicalFilePath(path, api.cwd)
        if (path && key && !st.sentFiles.has(key)) {
          st.sentFiles.add(key)
          await sendFile(api, deps, found, absoluteFilePath(path, api.cwd), '', config)
        }
        return
      }

      if (!/todo/i.test(name)) return
      const st = runState(state, api)
      if (st.todoSent) return
      const line = currentTaskLine(tasksFromResult(event))
      if (!line) return
      st.todoSent = true
      await sendLine(api, deps, found, line, config)
    } catch (err) {
      api.log?.(`[feishu] tool_result hook failed: ${errText(err)}`)
    }
  })
}

/**
 * @param api   PORT B host api (slug/dataDir/dataRoot/sessionId/hostCall/log/…).
 * @param deps  optional test seam: {sessionmap, outbox, outbound, bots} —
 *              production callers pass nothing and get the real modules.
 */
export function createPiExtensions(api, deps) {
  const d = {
    sessionmap: deps?.sessionmap ?? { readSession: defaultReadSession },
    outbox: deps?.outbox ?? { enqueue: defaultEnqueueOutbox },
    bots: deps?.bots ?? { getBot: defaultGetBot },
    outbound: deps?.outbound ?? {
      sendText: defaultSendText,
      sendFile: defaultSendFile,
      isDeniedSendPath: defaultIsDeniedSendPath,
    },
  }
  const state = makeState()
  return {
    agentHooks: [
      (pi) => {
        try {
          registerHooks(pi, api, d, state)
        } catch (err) {
          api.log?.(`[feishu] registerHooks failed: ${errText(err)}`)
        }
      },
    ],
  }
}
