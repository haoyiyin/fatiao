// qq/pi-extension.js — PORT B agentHooks for the QQ channel.
//
// Runs in BOTH seats (in-process Electron main and the sandboxed agent worker):
// no electron import, no bridge object, only this pack's stateless modules. The
// backend is a DIFFERENT module instance (loaded with a `?v=` cache-buster), so
// nothing here shares mutable state with it — the bot list, the session map and
// the config are re-read per hook.
//
// Every hook is wrapped in try/catch: a send failure must never break a run.
//
// Rules implemented here:
//   * only sessions that have a QQ session file are touched (fail-closed), and
//     the bot must still exist and be enabled — a deleted bot stops talking.
//   * the FINAL assistant text of a run is flushed once, at agent_settled. QQ
//     cannot edit an already-sent message, so intermediate narration is only
//     forwarded in `verbose` mode.
//   * `MEDIA:/abs/path` lines and successful artifact.import results are sent
//     as files.
//   * persona is per bot and APPENDED to the composed system prompt, so the
//     product template, plugin appendices, memory and evolution notes survive.

import { readSession as defaultReadSession } from './sessionmap.js'
import { enqueueOutbox as defaultEnqueueOutbox } from './outbox.js'
import { absoluteFilePath, canonicalFilePath } from './filekey.js'
import { botCreds as defaultBotCreds, botReady as defaultBotReady, botsFileMtime as defaultBotsFileMtime, findBot as defaultFindBot, readBots as defaultReadBots } from './bots.js'
import {
  sendText as defaultSendText,
  sendMediaFile as defaultSendMediaFile,
  isDeniedSendPath as defaultIsDeniedSendPath,
  passiveUsable as defaultPassiveUsable,
} from './outbound.js'

/** Appended to the system prompt for QQ sessions only. */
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

const LONG_TOOL_RES = [/^bash$/, /^artifact\.import$/, /^web\./, /^browser\./, /^file\./, /^plugin\.subagent\./]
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

// ── extension state (per session, in-process only) ──

const runs = new Map()
const channelCache = new Map()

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

/**
 * Resolves this session's QQ destination: the session file gives the bot id and
 * the peer; bots.json gives the credentials and the per-bot policies.
 * Returns null (→ nothing is sent) when the session is not a QQ session or the
 * bot has been deleted/disabled since the message arrived.
 *
 * Cached per session for a moment, but the stamp is the bots.json mtime, so an
 * edit (disable / delete / new secret) invalidates it on the very next call.
 * Misses are never cached: a bot may be added right after a message arrives.
 */
function channelTarget(api, deps) {
  const sid = api.sessionId
  if (!sid) return null
  const now = Date.now()
  const stamp = deps.bots.botsFileMtime(api.dataDir)
  const cached = channelCache.get(sid)
  if (cached && cached.stamp === stamp && now - cached.at < SESSION_CACHE_MS) return cached.target
  let target = null
  try {
    const session = deps.sessionmap.readSession(api.dataDir, sid)
    if (session && typeof session === 'object' && session.botId && session.peerId) {
      const bot = deps.bots.findBot(deps.bots.readBots(api.dataDir), session.botId)
      if (bot && deps.bots.botReady(bot)) {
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

async function readConfig(api) {
  try {
    const cfg = await api.hostCall('getPluginConfig', {})
    return cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg : {}
  } catch (err) {
    api.log?.('[qq] getPluginConfig failed:', err instanceof Error ? err.message : String(err))
    return {}
  }
}

/** Global on/off gate. An absent `enabled` means on (the host Switch governs). */
function sendable(config) {
  return config?.enabled !== false
}

function credsOf(deps, target, config) {
  return deps.bots.botCreds(target.bot, String(config?.baseUrl || ''))
}

/** Send one text line to the session's peer. Never throws. */
async function sendLine(api, deps, target, text, config) {
  if (!target || !text) return
  try {
    const cfg = config ?? (await readConfig(api))
    if (!sendable(cfg)) return
    await deps.outbound.sendText({
      creds: credsOf(deps, target, cfg),
      scope: target.scope,
      peer: target.peer,
      text,
      msgId: target.msgId,
      passive: deps.outbound.passiveUsable?.({
        msgId: target.msgId,
        scope: target.scope,
        receivedAt: target.receivedAt,
      }),
      chunkChars: target.bot.chunkChars,
      chunkDelayMs: target.bot.chunkDelayMs,
      log: (m) => api.log?.(`[qq] ${m}`),
    })
  } catch (err) {
    api.log?.('[qq] sendText failed:', errText(err))
    try {
      const remaining = Array.isArray(err?.remaining) && err.remaining.length > 0 ? err.remaining : [String(text)]
      for (const chunk of remaining) {
        deps.outbox.enqueue(api.dataDir, { kind: 'text', botId: target.bot.id, peer: target.session.peerId, text: chunk })
      }
      api.log?.(`[qq] queued ${remaining.length} unsent text chunk(s) for retry`)
    } catch (e2) {
      api.log?.('[qq] outbox enqueue failed:', errText(e2))
    }
  }
}

/** Send one local file. Never throws. Returns true on success. */
async function sendFile(api, deps, target, filePath, caption, config) {
  if (!target || !filePath) return false
  try {
    const cfg = config ?? (await readConfig(api))
    if (!sendable(cfg)) return false
    if (deps.outbound.isDeniedSendPath(filePath, api.dataRoot)) {
      api.log?.('[qq] refusing to send a path under dataRoot/agent:', filePath)
      return false
    }
    await deps.outbound.sendMediaFile({
      creds: credsOf(deps, target, cfg),
      scope: target.scope,
      peer: target.peer,
      filePath,
      caption: caption || '',
      maxFileMB: target.bot.maxFileMB,
      msgId: target.msgId,
      passive: deps.outbound.passiveUsable({
        msgId: target.msgId,
        scope: target.scope,
        receivedAt: target.receivedAt,
      }),
      log: (m) => api.log?.(`[qq] ${m}`),
    })
    return true
  } catch (err) {
    api.log?.('[qq] sendMediaFile failed:', errText(err))
    try {
      deps.outbox.enqueue(api.dataDir, {
        kind: 'file',
        botId: target.bot.id,
        peer: target.session.peerId,
        path: filePath,
        caption: caption || '',
      })
      api.log?.('[qq] queued unsent file for retry:', filePath)
    } catch (e2) {
      api.log?.('[qq] outbox enqueue failed:', errText(e2))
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
  // 1) QQ sessions get the channel rules, and the bot's persona when set.
  pi.on('before_agent_start', async (event) => {
    try {
      const target = channelTarget(api, deps)
      if (!target) return
      resetRunState(api)
      const base = String(event?.systemPrompt || '')
      const persona = typeof target.bot.persona === 'string' ? target.bot.persona.trim() : ''
      const head = persona ? `${base}\n\n${persona}` : base
      return { systemPrompt: head + '\n\n' + CHANNEL_APPENDIX }
    } catch (err) {
      api.log?.('[qq] before_agent_start hook failed:', err instanceof Error ? err.message : String(err))
      return
    }
  })

  // 2) Collect — never send — assistant text. `message_end` fires for every
  //    model turn; only the last tool-free message is a candidate reply.
  pi.on('message_end', async (event) => {
    try {
      const msg = event?.message
      if (!msg || msg.role !== 'assistant') return
      const target = channelTarget(api, deps)
      if (!target) return
      const raw = contentText(msg.content)
      if (!raw.trim()) return
      const { text, files } = extractMedia(raw)
      const st = runState(api)
      for (const f of files) if (!st.files.includes(f)) st.files.push(f)
      const interim = hasToolCall(msg)
      if (interim && text.trim()) {
        const config = await readConfig(api)
        if (config.replyProgress === 'verbose') await sendLine(api, deps, target, text, config)
      } else if (!interim && text.trim()) {
        st.finalText = text
      }
    } catch (err) {
      api.log?.('[qq] message_end hook failed:', err instanceof Error ? err.message : String(err))
    }
  })

  // 3) Flush the run's final reply + files exactly once.
  pi.on('agent_settled', async () => {
    try {
      const target = channelTarget(api, deps)
      if (!target) return
      const st = runState(api)
      const text = st.finalText
      const files = st.files.slice()
      // Keep the set reference: resetRunState below swaps the object, the flush
      // still needs the keys the artifact.import branch recorded this run.
      const sent = st.sentFiles
      resetRunState(api)
      if (!text.trim() && files.length === 0) return
      const config = await readConfig(api)
      if (!sendable(config)) return
      if (text.trim()) await sendLine(api, deps, target, text, config)
      for (const file of files) {
        const key = canonicalFilePath(file, api.cwd)
        if (!key || sent.has(key)) continue
        sent.add(key)
        await sendFile(api, deps, target, absoluteFilePath(file, api.cwd), '', config)
      }
    } catch (err) {
      api.log?.('[qq] agent_settled hook failed:', err instanceof Error ? err.message : String(err))
    }
  })

  // 4a) Progress: one coalesced line when a long tool starts.
  pi.on('tool_execution_start', async (event) => {
    try {
      const target = channelTarget(api, deps)
      if (!target) return
      const name = String(event?.toolName || '')
      const config = await readConfig(api)
      const verbose = config.replyProgress === 'verbose'
      if (!sendable(config)) return
      if (!verbose && config.replyProgress !== 'chat') return
      if (!verbose && !isLongTool(name)) return
      const st = runState(api)
      if (!verbose) {
        const now = Date.now()
        if (now - st.lastProgressAt < PROGRESS_COALESCE_MS) return
        st.lastProgressAt = now
      }
      void sendLine(api, deps, target, `⚙ ${name} …`, config)
    } catch (err) {
      api.log?.('[qq] tool_execution_start hook failed:', err instanceof Error ? err.message : String(err))
    }
  })

  // 4b) Progress: one line when a long tool failed for a real reason.
  pi.on('tool_execution_end', async (event) => {
    try {
      const target = channelTarget(api, deps)
      if (!target) return
      const name = String(event?.toolName || '')
      const config = await readConfig(api)
      if (!sendable(config)) return
      const verbose = config.replyProgress === 'verbose'
      if (!verbose && config.replyProgress !== 'chat') return
      if (!verbose && !isLongTool(name)) return
      const reason = truncate(contentText(event?.result), REASON_MAX)
      if (!event?.isError) {
        if (verbose) void sendLine(api, deps, target, `✓ ${name}`, config)
        return
      }
      if (looksDenied(reason)) return
      const st = runState(api)
      if (!verbose) {
        const now = Date.now()
        if (now - st.lastProgressAt < PROGRESS_COALESCE_MS) return
        st.lastProgressAt = now
      }
      void sendLine(api, deps, target, `✗ ${name}：${reason || '失败'}`, config)
    } catch (err) {
      api.log?.('[qq] tool_execution_end hook failed:', err instanceof Error ? err.message : String(err))
    }
  })

  // 5) approvals/denials, artifact.import delivery, todo line.
  pi.on('tool_result', async (event) => {
    try {
      const target = channelTarget(api, deps)
      if (!target) return
      const name = String(event?.toolName || '')
      const canonical = canonicalTool(name)

      if (event?.isError === true) {
        const reason = truncate(contentText(event?.content), REASON_MAX)
        if (looksDenied(reason)) await sendLine(api, deps, target, `已阻止 ${name || '工具'}：${denialReason(reason)}`)
        return
      }

      if (canonical === 'artifact.import') {
        const path = artifactPath(event)
        const st = runState(api)
        const key = canonicalFilePath(path, api.cwd)
        if (path && key && !st.sentFiles.has(key)) {
          st.sentFiles.add(key)
          await sendFile(api, deps, target, absoluteFilePath(path, api.cwd), '')
        }
        return
      }

      if (!/todo/i.test(name)) return
      const st = runState(api)
      if (st.todoSent) return
      const line = currentTaskLine(tasksFromResult(event))
      if (!line) return
      st.todoSent = true
      await sendLine(api, deps, target, line)
    } catch (err) {
      api.log?.('[qq] tool_result hook failed:', err instanceof Error ? err.message : String(err))
    }
  })
}

/**
 * @param api   PORT B host api (slug/dataRoot/dataDir/sessionId/hostCall/log/...).
 * @param deps  optional test seam; production callers pass nothing.
 */
export function createPiExtensions(api, deps) {
  const d = {
    sessionmap: deps?.sessionmap ?? { readSession: defaultReadSession },
    bots: deps?.bots ?? {
      readBots: defaultReadBots,
      findBot: defaultFindBot,
      botReady: defaultBotReady,
      botCreds: defaultBotCreds,
      botsFileMtime: defaultBotsFileMtime,
    },
    outbox: deps?.outbox ?? { enqueue: defaultEnqueueOutbox },
    outbound: deps?.outbound ?? {
      sendText: defaultSendText,
      sendMediaFile: defaultSendMediaFile,
      isDeniedSendPath: defaultIsDeniedSendPath,
      passiveUsable: defaultPassiveUsable,
    },
  }
  return {
    agentHooks: [
      (pi) => {
        try {
          registerHooks(pi, api, d)
        } catch (err) {
          api.log?.('[qq] registerHooks failed:', err instanceof Error ? err.message : String(err))
        }
      },
    ],
  }
}
