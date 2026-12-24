// channels/feishu/bots.js — the bot (custom app) list for the Feishu / Lark channel.
//
// One channel, many apps: every bot is a separate custom app (Feishu or Lark,
// chosen per bot) with its own appId/appSecret, long connection and policies.
// `options.json` can only hold scalars, so the list lives in this channel's own
// data dir (`<pack>/data/channels/feishu/bots.json`) and is reachable from the
// config page through the channel's PORT A services.
//
// Ported from the standalone pack with exactly two changes the adapter contract
// requires:
//   * the per-bot `persona` is gone — the persona belongs to the AGENT the bot is
//     bound to (bindings.js), never to the bot record;
//   * a `setupCheck` field carries the post-create self-check (is the app
//     subscribed to im.message.receive_v1 / does the long connection work), so
//     the status page shows the platform's own words instead of a silent drop.
//
// Only this module writes the file (atomic tmp + rename); the UI reads it in
// masked form. The raw appSecret never leaves the disk: `publicBot()` swaps it
// for a mask, and `normalizeBot()` keeps the stored value when the UI hands the
// mask back.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import {
  DEFAULT_CHUNK_CHARS,
  DEFAULT_CHUNK_DELAY_MS,
  DEFAULT_MAX_FILE_MB,
  MAX_FILE_MB,
} from './protocol.js'
import { DEFAULT_BRAND, normalizeBrand } from './brands.js'

/** What the UI sees instead of a stored secret (same glyph the host uses). */
export const SECRET_MASK = '••••'

export const BOT_DEFAULTS = Object.freeze({
  brand: DEFAULT_BRAND,
  dmPolicy: 'allowlist',
  groupPolicy: 'mention',
  chunkChars: DEFAULT_CHUNK_CHARS,
  chunkDelayMs: DEFAULT_CHUNK_DELAY_MS,
  maxFileMB: DEFAULT_MAX_FILE_MB,
})

export const DM_POLICIES = Object.freeze(['allowlist', 'open'])
export const GROUP_POLICIES = Object.freeze(['mention', 'all', 'off'])

/** Local `b` + 5 base36 chars — stable per bot, used inside session ids. */
export function newBotId(existingIds, rand = Math.random) {
  const used = new Set(Array.isArray(existingIds) ? existingIds : [])
  for (let i = 0; i < 200; i++) {
    const n = Math.floor(rand() * 36 ** 5)
    const id = `b${n.toString(36).padStart(5, '0')}`
    if (!used.has(id)) return id
  }
  return `b${Date.now().toString(36).slice(-5)}`
}

export function botsFile(dataDir) {
  return join(String(dataDir), 'bots.json')
}

function readJson(file, fallback) {
  try {
    if (!existsSync(file)) return fallback
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : fallback
  } catch {
    return fallback
  }
}

function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  renameSync(tmp, file)
}

const str = (v) => (typeof v === 'string' ? v : '')
const clamp = (v, dflt, lo, hi) => {
  const n = Number(v)
  if (!Number.isFinite(n)) return dflt
  return Math.min(hi, Math.max(lo, Math.trunc(n)))
}

/** Accepts an array (UI) or a newline/comma separated string (hand edits). */
export function parseAllowedUserIds(raw) {
  const list = Array.isArray(raw) ? raw : String(raw ?? '').split(/[\n,;]+/)
  const out = []
  for (const item of list) {
    const id = str(item).trim()
    if (!id || id.length > 200) continue
    if (!out.includes(id)) out.push(id)
    if (out.length >= 200) break
  }
  return out
}

/**
 * Appends one user id to an allowlist, keeping the existing entries and order.
 * Used by the scan-to-create flow: the person who scanned is the only one who
 * can be messaged, and an empty allowlist would drop their very first DM
 * (dmPolicy=allowlist is fail-closed).
 */
export function withAllowedUserId(existing, id) {
  const out = parseAllowedUserIds(existing)
  const next = str(id).trim()
  if (next && next.length <= 200 && !out.includes(next)) out.push(next)
  return out
}

/**
 * v7 self-heal: a bot paired before the scanner-append existed can carry an
 * ownerOpenId with NO allowlist entry — every DM from the owner would be
 * dropped as not-allowed and the bot would be mute forever. Whenever the
 * channel refreshes one of its bots (status / sync / inbound), a missing owner
 * is appended and persisted; when the owner is already listed NOTHING is
 * written (idempotent, no churn).
 */
export function healOwnerAllowlist(dataDir, bot) {
  if (!bot) return bot
  const owner = str(bot.ownerOpenId).trim()
  if (!owner) return bot
  const list = Array.isArray(bot.allowedUserIds) ? bot.allowedUserIds : []
  if (list.includes(owner)) return bot
  return updateBot(dataDir, bot.id, { allowedUserIds: withAllowedUserId(list, owner) })
}

/** The last peer the allowlist turned away (UI: offer "allow this one"). */
export function normalizeLastDenied(raw) {
  const r = raw && typeof raw === 'object' ? raw : null
  if (!r) return null
  const id = str(r.id).trim().slice(0, 200)
  if (!id) return null
  return { id, at: Number(r.at) || 0 }
}

/** True when a value is the mask (or empty) — i.e. "keep what is stored". */
export function isMaskedSecret(value) {
  const s = str(value)
  return s === '' || s === SECRET_MASK || /^•+$/.test(s)
}

/**
 * Normalizes the post-create self-check result (plan §4 Lark fix): the raw
 * outcome of the tenant-token fetch + long-connection handshake, so the status
 * page can print it verbatim. Never contains a secret.
 */
export function normalizeSetupCheck(raw) {
  const r = raw && typeof raw === 'object' ? raw : null
  if (!r) return null
  const steps = Array.isArray(r.steps)
    ? r.steps
        .filter((s) => s && typeof s === 'object')
        .map((s) => ({
          step: str(s.step).slice(0, 40),
          ok: s.ok === true,
          detail: str(s.detail).slice(0, 500),
        }))
    : []
  return {
    at: Number(r.at) || 0,
    ok: r.ok === true,
    steps,
    error: str(r.error).slice(0, 500),
    hint: str(r.hint).slice(0, 500),
  }
}

/**
 * Normalizes one bot for storage. `prev` (the stored bot, when updating) keeps
 * the stable id, createdAt and diagnostics; a masked/empty appSecret keeps the
 * stored secret instead of overwriting it with the mask.
 *
 * Throws on input the UI must fix (labelled messages — the service forwards
 * them to the page verbatim).
 */
export function normalizeBot(raw, prev, { now = Date.now(), id } = {}) {
  const input = raw && typeof raw === 'object' ? raw : {}
  // Update patches are partial: an omitted/blank appId keeps the stored one.
  const appId = str(input.appId).trim() || str(prev?.secret?.appId).trim()
  if (!appId) throw new Error('appId 不能为空（开放平台 → 凭证与基础信息）')
  if (appId.length > 200) throw new Error('appId 过长')
  const incomingSecret = str(input.appSecret).trim()
  const prevSecret = str(prev?.secret?.appSecret)
  const appSecret = isMaskedSecret(incomingSecret) ? prevSecret : incomingSecret
  if (!appSecret) throw new Error('appSecret 不能为空（开放平台 → 凭证与基础信息）')

  const label = str(input.label).trim() || appId
  if (label.length > 80) throw new Error('名称最长 80 个字符')

  // The user who completed the scan-to-create flow. Kept because the owner can
  // never be locked out: the inbound policy allows them unconditionally and the
  // channel heals them into the allowlist on every read (v7). Nothing is ever
  // sent proactively to this open_id. Never masked to the UI as a secret — it
  // is an id, not a credential.
  const ownerOpenId = str(input.ownerOpenId === undefined ? prev?.ownerOpenId : input.ownerOpenId).trim().slice(0, 120)

  const dmPolicy = DM_POLICIES.includes(str(input.dmPolicy)) ? str(input.dmPolicy) : BOT_DEFAULTS.dmPolicy
  const groupPolicy = GROUP_POLICIES.includes(str(input.groupPolicy)) ? str(input.groupPolicy) : BOT_DEFAULTS.groupPolicy

  return {
    id: str(prev?.id) || str(id) || '',
    label,
    // Which service this app lives on (`feishu` | `lark`); an entry written
    // before the merge has no brand and reads as the default (feishu).
    brand: normalizeBrand(input.brand === undefined ? prev?.brand : input.brand),
    enabled: input.enabled === undefined ? prev?.enabled !== false : input.enabled !== false,
    secret: { appId, appSecret },
    ownerOpenId,
    dmPolicy,
    // v7: the paired owner can never be locked out — every write re-appends the
    // owner when a patch (or a stale UI payload) left it out.
    allowedUserIds: withAllowedUserId(
      input.allowedUserIds === undefined ? prev?.allowedUserIds : input.allowedUserIds,
      ownerOpenId,
    ),
    // The peer the allowlist just turned away, so the channel status row can
    // offer "allow this one" (same `{id, at}` shape the QQ channel uses).
    lastDenied: normalizeLastDenied(input.lastDenied === undefined ? prev?.lastDenied : input.lastDenied),
    groupPolicy,
    // 4000 chars keeps the 150 KB text-message body cap comfortable for CJK;
    // the platform rate-limits per app/chat, so the chunk gap never goes below 1s.
    chunkChars: clamp(input.chunkChars, prev?.chunkChars ?? BOT_DEFAULTS.chunkChars, 200, 4000),
    chunkDelayMs: clamp(input.chunkDelayMs, prev?.chunkDelayMs ?? BOT_DEFAULTS.chunkDelayMs, 1000, 60_000),
    maxFileMB: clamp(input.maxFileMB, prev?.maxFileMB ?? BOT_DEFAULTS.maxFileMB, 1, MAX_FILE_MB),
    createdAt: Number(prev?.createdAt) || Number(now),
    lastError: str(prev?.lastError),
    lastErrorAt: Number(prev?.lastErrorAt) || 0,
    lastInboundAt: Number(prev?.lastInboundAt) || 0,
    setupCheck: input.setupCheck === undefined ? normalizeSetupCheck(prev?.setupCheck) : normalizeSetupCheck(input.setupCheck),
  }
}

/** Bot without diagnostics bookkeeping (the shape the UI edits). */
export function publicBot(bot) {
  if (!bot) return null
  return {
    id: bot.id,
    label: bot.label,
    brand: normalizeBrand(bot.brand),
    enabled: bot.enabled !== false,
    appId: bot.secret?.appId ?? '',
    // The real secret stays on disk; the page only ever sees the mask.
    appSecret: bot.secret?.appSecret ? SECRET_MASK : '',
    dmPolicy: bot.dmPolicy,
    allowedUserIds: Array.isArray(bot.allowedUserIds) ? bot.allowedUserIds : [],
    groupPolicy: bot.groupPolicy,
    chunkChars: bot.chunkChars,
    chunkDelayMs: bot.chunkDelayMs,
    maxFileMB: bot.maxFileMB,
    createdAt: bot.createdAt ?? 0,
    setupCheck: normalizeSetupCheck(bot.setupCheck),
  }
}

/** The whole store, masked (safe to hand to the renderer). */
export function readStore(dataDir) {
  const raw = readJson(botsFile(dataDir), { version: 1, bots: [] })
  const list = Array.isArray(raw?.bots) ? raw.bots : []
  return { version: 1, bots: list.filter((b) => b && typeof b === 'object' && str(b.id)) }
}

export function listBots(dataDir) {
  return readStore(dataDir).bots
}

export function listPublicBots(dataDir) {
  return listBots(dataDir).map(publicBot)
}

export function getBot(dataDir, id) {
  const wanted = str(id)
  if (!wanted) return null
  return listBots(dataDir).find((b) => b.id === wanted) || null
}

export function enabledBots(dataDir) {
  return listBots(dataDir).filter((b) => b.enabled !== false)
}

function writeStore(dataDir, bots) {
  writeJsonAtomic(botsFile(dataDir), { version: 1, bots })
}

export function addBot(dataDir, input, opts = {}) {
  const bots = listBots(dataDir)
  // The pack normally allocates the id; an explicit well-formed one is honoured
  // (callers that already have an idempotent bot id — tests, hand-built stores).
  const requested = typeof input?.id === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(input.id) ? input.id : ''
  const bot = normalizeBot(input, null, { ...opts, id: requested || opts.id || newBotId(bots.map((b) => b.id), opts.rand) })
  if (!bot.id) throw new Error('无法分配 Bot id')
  if (bots.some((b) => b.id === bot.id)) throw new Error(`Bot id 重复：${bot.id}`)
  writeStore(dataDir, [...bots, bot])
  return bot
}

export function updateBot(dataDir, id, patch) {
  const bots = listBots(dataDir)
  const index = bots.findIndex((b) => b.id === str(id))
  if (index < 0) throw new Error(`找不到 Bot：${id}`)
  // Partial patch: normalizeBot keeps every field the patch does not mention
  // (including the appSecret when the UI hands the mask back). An undefined or
  // empty label keeps the existing label instead of falling back to appId.
  const incoming = patch && typeof patch === 'object' ? patch : {}
  const next = normalizeBot(
    { ...incoming, label: str(incoming.label).trim() || bots[index].label },
    bots[index],
  )
  const merged = [...bots]
  merged[index] = { ...next, id: bots[index].id, createdAt: bots[index].createdAt }
  writeStore(dataDir, merged)
  return merged[index]
}

export function removeBot(dataDir, id) {
  const bots = listBots(dataDir)
  const next = bots.filter((b) => b.id !== str(id))
  if (next.length === bots.length) return false
  writeStore(dataDir, next)
  return true
}

export function setBotEnabled(dataDir, id, enabled) {
  const bots = listBots(dataDir)
  const index = bots.findIndex((b) => b.id === str(id))
  if (index < 0) throw new Error(`找不到 Bot：${id}`)
  const merged = [...bots]
  merged[index] = { ...bots[index], enabled: enabled !== false }
  writeStore(dataDir, merged)
  return merged[index]
}

/** Backend bookkeeping (last error / last inbound / setup check) — secrets untouched. */
export function touchBot(dataDir, id, patch) {
  const bots = listBots(dataDir)
  const index = bots.findIndex((b) => b.id === str(id))
  if (index < 0) return null
  const merged = [...bots]
  merged[index] = { ...bots[index], ...(patch || {}) }
  try {
    writeStore(dataDir, merged)
  } catch {
    // Diagnostics are best-effort; a read-only disk must not break delivery.
    return merged[index]
  }
  return merged[index]
}

/** Room key: the same chat under two bots is two conversations. */
export function roomKey(botId, peerKey) {
  return `${str(botId)}|${str(peerKey)}`
}
