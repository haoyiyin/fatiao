// bots.js — the bot list for the Telegram channel (data/bots.json).
//
// One channel can drive SEVERAL Telegram bots, each with its own token,
// allowlist and policy. The list cannot live in config.json: that file is saved
// by full replacement and cannot hold an array. data/channels/telegram/bots.json
// is therefore the single source of truth and every mutation below is atomic
// (tmp + rename).
//
// Secrets: the token is written in clear text on disk (only the backend reads
// it) and is masked on the way to the renderer. A save that echoes the mask back
// keeps the stored value — see mergeSecret.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { DEFAULT_CHUNK_CHARS, DEFAULT_CHUNK_DELAY_MS, isTelegramToken, maskToken } from './protocol.js'

/** Mask sent to the renderer in place of a stored secret. */
export const MASK = '••••'

export const CHUNK_CHARS_RANGE = [200, 4000]
export const CHUNK_DELAY_RANGE = [0, 60_000]
export const MAX_FILE_RANGE = [1, 500]

const GROUP_POLICIES = ['mention', 'all', 'off']
const DM_POLICIES = ['allowlist', 'open']

function botsFile(dataDir) {
  return join(String(dataDir), 'bots.json')
}

function str(v) {
  return typeof v === 'string' ? v : ''
}

function numIn(v, dflt, [lo, hi]) {
  const n = Number(v)
  if (!Number.isFinite(n)) return dflt
  return Math.min(hi, Math.max(lo, Math.trunc(n)))
}

/** Splits a textarea value into allowlist entries (newlines / commas / semicolons). */
export function parseAllowList(input) {
  if (Array.isArray(input)) return input.map((s) => str(s).trim()).filter(Boolean)
  return String(input ?? '')
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

/** One entry per line, the shape the settings textarea renders. */
export function formatAllowList(list) {
  return (Array.isArray(list) ? list : []).map((s) => str(s).trim()).filter(Boolean).join('\n')
}

/**
 * Allowlist match: numeric Telegram user id, `@username`, or the bare username.
 * Fail-closed — an empty list allows nobody (the owner lists themselves).
 */
export function allowedUser(bot, { userId, username } = {}) {
  const list = parseAllowList(bot?.allowedUserIds)
  if (list.length === 0) return false
  const id = String(userId ?? '')
  const name = String(username ?? '').replace(/^@/, '').toLowerCase()
  for (const entry of list) {
    const e = entry.trim()
    if (!e) continue
    if (id && e === id) return true
    const bare = e.replace(/^@/, '').toLowerCase()
    if (name && bare === name) return true
  }
  return false
}

/** Normalizes one stored/created bot record. Unknown keys are dropped. */
export function normalizeBot(raw, fallbackId = '') {
  const r = raw && typeof raw === 'object' ? raw : {}
  const secret = r.secret && typeof r.secret === 'object' ? r.secret : {}
  return {
    id: str(r.id) || fallbackId,
    label: str(r.label).slice(0, 80),
    enabled: r.enabled === true,
    secret: { token: str(secret.token).trim() },
    dmPolicy: DM_POLICIES.includes(str(r.dmPolicy)) ? str(r.dmPolicy) : 'allowlist',
    allowedUserIds: parseAllowList(r.allowedUserIds),
    groupPolicy: GROUP_POLICIES.includes(str(r.groupPolicy)) ? str(r.groupPolicy) : 'mention',
    chunkChars: numIn(r.chunkChars, DEFAULT_CHUNK_CHARS, CHUNK_CHARS_RANGE),
    chunkDelayMs: numIn(r.chunkDelayMs, DEFAULT_CHUNK_DELAY_MS, CHUNK_DELAY_RANGE),
    maxFileMB: numIn(r.maxFileMB, 25, MAX_FILE_RANGE),
    // Runtime facts discovered by getMe; cached so the UI can show @username and
    // restart does not need a network round-trip before answering mentions.
    botUserId: str(r.botUserId),
    botUsername: str(r.botUsername).replace(/^@/, ''),
    createdAt: Number(r.createdAt) || 0,
    // The last sender the allowlist turned away: the page offers 「允许 TA」 with
    // it (an empty allowlist is fail-closed, so without this the drop is silent).
    lastDenied: r.lastDenied && typeof r.lastDenied === 'object' ? { id: str(r.lastDenied.id), at: Number(r.lastDenied.at) || 0 } : null,
    lastError: str(r.lastError).slice(0, 300),
    lastErrorAt: Number(r.lastErrorAt) || 0,
    lastInboundAt: Number(r.lastInboundAt) || 0,
  }
}

/** Reads `{version:1, nextNum, bots:[...]}`; a missing/corrupt file reads as empty. */
export function readBots(dataDir) {
  const file = botsFile(dataDir)
  let raw = null
  try {
    raw = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
  } catch {
    raw = null
  }
  const list = Array.isArray(raw?.bots) ? raw.bots : []
  const seen = new Set()
  const bots = []
  for (const entry of list) {
    const bot = normalizeBot(entry)
    if (!bot.id || seen.has(bot.id)) continue
    seen.add(bot.id)
    bots.push(bot)
  }
  // Monotonic id counter: retired ids are never handed out again, so a bot that
  // is deleted and re-added can never inherit the old bot's session map. The
  // fallback keeps legacy files working.
  const persisted = Math.trunc(Number(raw?.nextNum))
  const nextNum = Math.max(Number.isFinite(persisted) ? persisted : 0, highestBotNum(bots) + 1)
  return { version: 1, bots, nextNum }
}

/** Numeric part of a `b<n>` id (0 for anything else). */
function botNum(id) {
  const m = /^b(\d+)$/.exec(str(id))
  const n = m ? Number(m[1]) : 0
  return Number.isFinite(n) && n > 0 ? n : 0
}

function highestBotNum(bots) {
  let max = 0
  for (const b of Array.isArray(bots) ? bots : []) max = Math.max(max, botNum(b?.id))
  return max
}

/** Atomic write of the whole list (persists the id counter too). */
export function writeBots(dataDir, doc) {
  const file = botsFile(dataDir)
  mkdirSync(dirname(file), { recursive: true })
  const bots = (Array.isArray(doc?.bots) ? doc.bots : []).map((b) => normalizeBot(b))
  // The counter may only move forward: re-read it from disk so a caller that
  // only passes `bots` (update/remove/runtime patch) cannot rewind it and let a
  // future bot reuse a retired id.
  const nextNum = Math.max(
    readBots(dataDir).nextNum,
    Math.trunc(Number(doc?.nextNum)) || 0,
    highestBotNum(bots) + 1,
  )
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify({ version: 1, nextNum, bots }, null, 2), 'utf8')
  renameSync(tmp, file)
  return { version: 1, bots, nextNum }
}

export function listBots(dataDir) {
  return readBots(dataDir).bots
}

export function getBot(dataDir, botId) {
  const id = str(botId)
  if (!id) return null
  return readBots(dataDir).bots.find((b) => b.id === id) || null
}

/**
 * Next bot id. Ids are `b<n>` and the counter only ever moves forward, so a
 * deleted bot's id (and with it its room keys: `<botId>|<peer>`) is never
 * recycled onto a different credential.
 */
export function nextBotId(bots, nextNum) {
  const used = new Set((Array.isArray(bots) ? bots : []).map((b) => str(b.id)))
  let n = Math.max(Math.trunc(Number(nextNum)) || 0, highestBotNum(bots) + 1)
  while (used.has(`b${n}`)) n++
  return `b${n}`
}

/** Two rows must not poll with the same token: Telegram answers one of them 409. */
function duplicateToken(bots, token, exceptId) {
  const t = str(token)
  if (!t) return false
  return (Array.isArray(bots) ? bots : []).some((b) => str(b.id) !== str(exceptId) && str(b?.secret?.token) === t)
}

/**
 * A code-bearing rejection (#199).
 *
 * The MESSAGE stays human and stays Chinese on purpose: a log line, the agent's
 * own tool output or any non-UI caller must still read something meaningful.
 * The leading `[CODE]` / `[CODE:arg]` marker is the part the settings page
 * resolves against its locale table (`channel.err.<CODE>` in locales.json) —
 * the host forwards a pack throw to the renderer as its message ONLY
 * (pluginCallIpc: `{ ok:false, message }`), so the code has to ride in the
 * message or the English UI is stuck with a Chinese sentence.
 *
 * `err.code` is set too, for callers that see the Error object itself.
 */
function fail(message, code, arg) {
  const marked = code ? `[${code}${arg === undefined ? '' : `:${String(arg)}`}] ${message}` : message
  const err = new Error(marked)
  if (code) err.code = code
  throw err
}

/**
 * Turns a mask echo into the stored value. The settings page round-trips the
 * whole record, so a field it did not touch arrives as MASK — writing that would
 * replace a real token with four dots. An absent key means "not touched" and
 * keeps the stored token; an explicit empty string clears it.
 */
export function mergeSecret(incoming, existing) {
  const next = incoming && typeof incoming === 'object' ? incoming : {}
  const prev = existing && typeof existing === 'object' ? existing : {}
  const raw = next.token
  if (raw === undefined || raw === null) return { token: str(prev.token) }
  const token = str(raw).trim()
  return { token: token === MASK ? str(prev.token) : token }
}

/** Creates a bot; validates the token shape. The account count is unlimited. */
export function addBot(dataDir, input) {
  const doc = readBots(dataDir)
  const label = str(input?.label).trim()
  if (!label) fail('请先给这个 Bot 起个名字', 'E_BOT_LABEL')
  const bot = normalizeBot({ ...input, id: '', enabled: input?.enabled !== false, createdAt: Date.now() }, '')
  if (duplicateToken(doc.bots, bot.secret.token, '')) {
    fail('这个令牌已经在列表里了：同一个 Bot 只能挂一个连接', 'E_BOT_TOKEN_DUPLICATE')
  }
  bot.id = nextBotId(doc.bots, doc.nextNum)
  if (!isTelegramToken(bot.secret.token)) {
    fail('Bot 令牌格式不对，应该像 123456789:AA… （在 @BotFather 里复制）', 'E_BOT_TOKEN')
  }
  writeBots(dataDir, { bots: [...doc.bots, bot], nextNum: botNum(bot.id) + 1 })
  return bot
}

/** Updates one bot in place; `id` is immutable, mask echoes keep secrets. */
/** Appends one sender to the allowlist (dedupe) and clears the denied mark. */
export function allowPeer(dataDir, botId, peerId) {
  const bot = getBot(dataDir, botId)
  if (!bot) fail(`Bot 不存在：${botId}`, 'E_BOT_NOT_FOUND', botId)
  const peer = str(peerId).trim()
  if (!peer) return bot
  const list = bot.allowedUserIds.includes(peer) ? bot.allowedUserIds : [...bot.allowedUserIds, peer]
  return updateBot(dataDir, botId, { allowedUserIds: list, lastDenied: null })
}

export function updateBot(dataDir, botId, patch) {
  const doc = readBots(dataDir)
  const idx = doc.bots.findIndex((b) => b.id === str(botId))
  if (idx < 0) fail(`Bot 不存在：${botId}`, 'E_BOT_NOT_FOUND', botId)
  const prev = doc.bots[idx]
  const incoming = patch && typeof patch === 'object' ? patch : {}
  const label = incoming.label === undefined ? prev.label : str(incoming.label).trim()
  if (!label) fail('请先给这个 Bot 起个名字', 'E_BOT_LABEL')
  const incomingSecret = {
    ...(incoming.secret && typeof incoming.secret === 'object' ? incoming.secret : {}),
  }
  if (incomingSecret.token === undefined && incoming.token !== undefined) {
    incomingSecret.token = incoming.token
  }
  const merged = normalizeBot(
    {
      ...prev,
      ...incoming,
      id: prev.id,
      label,
      secret: mergeSecret({ ...prev.secret, ...incomingSecret }, prev.secret),
      allowedUserIds:
        incoming.allowedUserIds === undefined ? prev.allowedUserIds : parseAllowList(incoming.allowedUserIds),
      lastDenied: 'lastDenied' in incoming ? incoming.lastDenied : prev.lastDenied,
    },
    prev.id,
  )
  if (merged.enabled === true && !str(merged.secret.token).trim()) {
    fail('请先填写有效的 Bot 令牌', 'E_BOT_TOKEN')
  }
  // An empty token is allowed while editing (the UI keeps the old one via MASK);
  // a non-empty one must look like a token and must not duplicate another row.
  if (merged.secret.token && !isTelegramToken(merged.secret.token)) {
    fail('Bot 令牌格式不对，应该像 123456789:AA… （在 @BotFather 里复制）', 'E_BOT_TOKEN')
  }
  if (duplicateToken(doc.bots, merged.secret.token, prev.id)) {
    fail('这个令牌已经在列表里了：同一个 Bot 只能挂一个连接', 'E_BOT_TOKEN_DUPLICATE')
  }
  const bots = doc.bots.slice()
  bots[idx] = merged
  writeBots(dataDir, { bots })
  return merged
}

export function removeBot(dataDir, botId) {
  const doc = readBots(dataDir)
  const idx = doc.bots.findIndex((b) => b.id === str(botId))
  if (idx < 0) fail(`Bot 不存在：${botId}`, 'E_BOT_NOT_FOUND', botId)
  const [removed] = doc.bots.splice(idx, 1)
  writeBots(dataDir, { bots: doc.bots })
  return removed
}

export function setBotEnabled(dataDir, botId, enabled) {
  if (enabled === true) {
    const bot = getBot(dataDir, botId)
    if (!bot) fail(`Bot 不存在：${botId}`, 'E_BOT_NOT_FOUND', botId)
    if (!str(bot.secret.token).trim()) fail('请先填写有效的 Bot 令牌', 'E_BOT_TOKEN')
  }
  return updateBot(dataDir, botId, { enabled: enabled === true })
}

/** Records a runtime failure/fact without touching the user's settings. */
export function patchBotRuntime(dataDir, botId, patch) {
  const doc = readBots(dataDir)
  const idx = doc.bots.findIndex((b) => b.id === str(botId))
  if (idx < 0) return null
  const merged = normalizeBot({ ...doc.bots[idx], ...(patch || {}) }, doc.bots[idx].id)
  const bots = doc.bots.slice()
  bots[idx] = merged
  writeBots(dataDir, { bots })
  return merged
}

/** Renderer shape: every secret becomes a mask (never send a token to the UI). */
export function botForUi(bot) {
  const b = normalizeBot(bot)
  return {
    ...b,
    secret: { token: b.secret.token ? MASK : '' },
    tokenHint: maskToken(b.secret.token),
    hasToken: Boolean(b.secret.token),
  }
}

export function botsForUi(bots) {
  return {
    // 0 = no cap (D1): every channel accepts an unbounded number of accounts.
    max: 0,
    bots: (Array.isArray(bots) ? bots : []).map(botForUi),
    ranges: { chunkChars: CHUNK_CHARS_RANGE, chunkDelayMs: CHUNK_DELAY_RANGE, maxFileMB: MAX_FILE_RANGE },
  }
}
