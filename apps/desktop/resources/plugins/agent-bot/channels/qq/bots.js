// bots.js — the multi-bot store for the QQ channel.
//
// One channel can host up to MAX_BOTS open-platform apps; each bot has its own
// AppID/AppSecret, policies and gateway connection. The list lives in
// `data/channels/qq/bots.json` (atomic write) and is NEVER part of `config.json`:
// that file is saved by full replacement and cannot hold an array. Persona and
// 过程消息 live on the AGENT record (agents.json), not here.
//
// Secrets: the file holds them in plain text (it is inside the dataRoot, only
// the backend and the pi-extension read it). Everything that leaves this module
// towards the renderer is masked by `maskBot`, and `updateBot` keeps the stored
// value whenever it receives a mask back — the UI never round-trips a secret.

import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const MAX_BOTS = 5
export const MASK = '••••'

// Bot ids are opaque here; generated ones look like `b3f9c`, but the pack core
// binds one bot per agent and needs `id` to be the AGENT id (a1, a2, …) — the
// same shape telegram/feishu already store. Widened to the pack-wide slug rule
// so a caller-provided id survives normalizeBot instead of being dropped.
const SAFE_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/

export const DM_POLICIES = ['allowlist', 'open']
export const GROUP_POLICIES = ['mention', 'all', 'off']

const DEFAULTS = Object.freeze({
  label: '',
  enabled: true,
  appId: '',
  appSecret: '',
  dmPolicy: 'allowlist',
  allowedUserIds: [],
  groupPolicy: 'mention',
  chunkChars: 1500,
  chunkDelayMs: 1200,
  maxFileMB: 20,
  botAgent: '',
})

function botsFile(dataDir) {
  return join(String(dataDir), 'bots.json')
}

/**
 * mtime of the bot list, 0 when it does not exist yet.
 * Used as a cheap cache stamp: every mutation of data/bots.json changes it, so a
 * reader (the pi-extension) can drop its cache immediately after an edit
 * instead of waiting for a TTL — that is what makes "disable a bot" take effect
 * on the very next send.
 */
export function botsFileMtime(dataDir) {
  try {
    return statSync(botsFile(dataDir)).mtimeMs
  } catch {
    return 0
  }
}

function clampInt(v, dflt, lo, hi) {
  const n = Number(v)
  if (!Number.isFinite(n)) return dflt
  return Math.min(hi, Math.max(lo, Math.trunc(n)))
}

function str(v) {
  return typeof v === 'string' ? v : ''
}

/** Allowlist is stored as an array; the UI edits one id per line. */
export function parseAllowedIds(raw) {
  if (Array.isArray(raw)) return raw.map((s) => String(s).trim()).filter(Boolean)
  return String(raw || '')
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

/** True when a value is a mask rather than a real secret. */
export function isMasked(value) {
  const s = String(value ?? '')
  return s === '' ? false : /^[*•·]+$/.test(s)
}

/** Normalizes one bot record (unknown keys dropped, numbers clamped). */
export function normalizeBot(raw) {
  const r = raw && typeof raw === 'object' ? raw : {}
  return {
    id: SAFE_ID.test(str(r.id)) ? str(r.id) : '',
    label: str(r.label).trim().slice(0, 80),
    enabled: r.enabled !== false,
    appId: str(r.appId).trim(),
    appSecret: str(r.appSecret),
    dmPolicy: DM_POLICIES.includes(str(r.dmPolicy)) ? str(r.dmPolicy) : DEFAULTS.dmPolicy,
    allowedUserIds: parseAllowedIds(r.allowedUserIds),
    groupPolicy: GROUP_POLICIES.includes(str(r.groupPolicy)) ? str(r.groupPolicy) : DEFAULTS.groupPolicy,
    chunkChars: clampInt(r.chunkChars, DEFAULTS.chunkChars, 200, 2000),
    chunkDelayMs: clampInt(r.chunkDelayMs, DEFAULTS.chunkDelayMs, 0, 60_000),
    maxFileMB: clampInt(r.maxFileMB, DEFAULTS.maxFileMB, 1, 100),
    botAgent: str(r.botAgent).trim().slice(0, 64),
    createdAt: Number(r.createdAt) || 0,
    lastError: str(r.lastError).slice(0, 300),
    lastErrorAt: Number(r.lastErrorAt) || 0,
    lastInboundAt: Number(r.lastInboundAt) || 0,
    // Last peer the allowlist turned away — powers the UI's "allow this one".
    lastDenied: r.lastDenied && typeof r.lastDenied === 'object'
      ? { id: str(r.lastDenied.id), at: Number(r.lastDenied.at) || 0 }
      : null,
  }
}

/** Reads the stored list (missing/corrupt file → empty list). */
export function readBots(dataDir) {
  const file = botsFile(dataDir)
  if (!existsSync(file)) return []
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.bots) ? parsed.bots : []
    return list.map(normalizeBot).filter((b) => b.id)
  } catch {
    return []
  }
}

/** Writes the list atomically (tmp + rename; readers never see a half file). */
export function writeBots(dataDir, bots) {
  const file = botsFile(dataDir)
  mkdirSync(dirname(file), { recursive: true })
  const list = (Array.isArray(bots) ? bots : []).map(normalizeBot).filter((b) => b.id)
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify({ version: 1, bots: list }, null, 2), 'utf8')
  renameSync(tmp, file)
  return list
}

export function findBot(bots, id) {
  const want = String(id || '')
  return (Array.isArray(bots) ? bots : []).find((b) => b.id === want) || null
}

/** Stable id: `b` + 4 hex. Never reused after a delete (removed bots keep their
 *  session mapping out of the pool, so a fresh id must not collide with it). */
function newBotId(existing) {
  for (let i = 0; i < 50; i++) {
    const id = `b${randomBytes(3).toString('hex').slice(0, 5)}`
    if (!existing.some((b) => b.id === id)) return id
  }
  return `b${Date.now().toString(36).slice(-5)}`
}

/**
 * Adds a bot. Enforces the MAX_BOTS cap here (not only in the UI) so the limit
 * holds for any caller, including a hand-edited script.
 */
export function addBot(dataDir, input) {
  const existing = readBots(dataDir)
  if (existing.length >= MAX_BOTS) {
    const err = new Error(`最多只能添加 ${MAX_BOTS} 个机器人（当前 ${existing.length} 个）`)
    err.code = 'E_BOT_LIMIT'
    throw err
  }
  // A caller-provided SAFE id wins (the pack core binds one bot per agent and
  // needs the id to be the agent id, or a repeated channelSet would allocate a
  // second record and leak the first one). Absent/taken ids keep allocating.
  const wanted = str(input?.id)
  const id = SAFE_ID.test(wanted) && !existing.some((b) => b.id === wanted) ? wanted : newBotId(existing)
  const bot = normalizeBot({ ...DEFAULTS, ...(input || {}), id, createdAt: Date.now() })
  writeBots(dataDir, [...existing, bot])
  return bot
}

/**
 * Patches one bot. Masked secrets (`••••`) keep the stored value; an empty
 * string clears them explicitly. Returns the updated record (unmasked).
 */
export function updateBot(dataDir, id, patch) {
  const bots = readBots(dataDir)
  const prev = findBot(bots, id)
  if (!prev) {
    const err = new Error(`找不到机器人：${id}`)
    err.code = 'E_BOT_NOT_FOUND'
    throw err
  }
  const p = patch && typeof patch === 'object' ? patch : {}
  const merged = { ...prev }
  for (const key of Object.keys(DEFAULTS)) {
    if (!(key in p)) continue
    if (key === 'appId' || key === 'appSecret') {
      // A masked value means "leave it as it is"; the UI shows the mask.
      if (isMasked(p[key])) continue
      merged[key] = str(p[key])
      continue
    }
    merged[key] = p[key]
  }
  if ('enabled' in p) merged.enabled = p.enabled !== false
  if ('lastDenied' in p) merged.lastDenied = p.lastDenied
  if ('lastError' in p) merged.lastError = p.lastError
  if ('lastErrorAt' in p) merged.lastErrorAt = p.lastErrorAt
  if ('lastInboundAt' in p) merged.lastInboundAt = p.lastInboundAt
  const next = normalizeBot({ ...merged, id: prev.id, createdAt: prev.createdAt })
  writeBots(dataDir, bots.map((b) => (b.id === prev.id ? next : b)))
  return next
}

/** Removes a bot and returns the updated list. */
export function removeBot(dataDir, id) {
  const bots = readBots(dataDir)
  const next = bots.filter((b) => b.id !== String(id || ''))
  if (next.length === bots.length) {
    const err = new Error(`找不到机器人：${id}`)
    err.code = 'E_BOT_NOT_FOUND'
    throw err
  }
  writeBots(dataDir, next)
  return next
}

/** Flips one bot's enabled flag (starts/stops its connection). */
export function setBotEnabled(dataDir, id, enabled) {
  return updateBot(dataDir, id, { enabled: enabled !== false })
}

/** Masks one bot for the renderer. `appIdHint` lets the user recognize the app
 *  without ever shipping the identifier or the secret. */
export function maskBot(bot) {
  const appId = str(bot?.appId)
  return {
    ...bot,
    appId: MASK,
    appSecret: MASK,
    appIdHint: appId ? `${appId.slice(0, 4)}…${appId.slice(-2)}` : '',
    hasSecret: Boolean(bot?.appSecret),
  }
}

/** Masks a whole list (what `bots.list` returns). */
export function maskBots(bots) {
  return (Array.isArray(bots) ? bots : []).map(maskBot)
}

/** Credentials in the shape outbound.js/openapi.js expect. */
export function botCreds(bot, baseUrl) {
  return {
    baseUrl: String(baseUrl || ''),
    appId: str(bot?.appId),
    appSecret: str(bot?.appSecret),
    botAgent: str(bot?.botAgent),
  }
}

/** True when a bot has everything needed to open a gateway connection. */
export function botReady(bot) {
  return Boolean(bot && bot.enabled !== false && str(bot?.appId).trim() && str(bot?.appSecret))
}

/** Appends a peer to the allowlist if it is not there already (UI helper). */
export function allowPeer(dataDir, id, peerId) {
  const bot = findBot(readBots(dataDir), id)
  if (!bot) {
    const err = new Error(`找不到机器人：${id}`)
    err.code = 'E_BOT_NOT_FOUND'
    throw err
  }
  const peer = String(peerId || '').trim()
  if (!peer) return bot
  const list = bot.allowedUserIds.includes(peer) ? bot.allowedUserIds : [...bot.allowedUserIds, peer]
  return updateBot(dataDir, id, { allowedUserIds: list, lastDenied: null })
}
