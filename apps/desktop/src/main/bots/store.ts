// bots/store.ts — the bot registry (#248).
//
// Single source of truth: `<dataRoot>/bots/bots.json`
//
//   { "version": 1, "bots": [ { id, name, avatar?, soul?, defaultModel, createdAt, updatedAt } ] }
//
// Backward compatibility is the whole point of this file. Data written before
// #248 lives directly under `<dataRoot>/sessions`, `<dataRoot>/memory`, … with no
// bot anywhere in the path. Instead of moving it on boot (a move can crash
// halfway and then the user has nothing), we *declare* it to belong to the
// `default` bot:
//
//   * `ensureDefaultBot()` runs on every read and adds the immutable `default`
//     record when it is missing (empty data root, legacy data root, or a
//     hand-edited `bots.json` that lost the line). It never touches any other
//     file, never removes a record, and never renames anything;
//   * `botSessionsDir(dataRoot, 'default')` is the LEGACY `<dataRoot>/sessions`.
//     The one bot that existed before this issue resolves to exactly the
//     directory it used before, so zero user data has to move.
//
// Writes are crash-atomic (same-dir `wx` temp + rename), like `mcp/store.ts`:
// a failed write leaves the previous `bots.json` byte-identical.
//
// ELECTRON-FREE on purpose: plain node fs, so `bots.selfcheck.mjs` can prove
// every rule without an app instance.

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  BOT_AVATAR_MAX_CHARS,
  BOT_NAME_MAX_CHARS,
  BOT_SOUL_MAX_CHARS,
  DEFAULT_BOT_ID,
  IMMUTABLE_BOT_IDS,
  type BotRecord,
  type CreateBotInput,
  type UpdateBotInput,
  assertSafeBotId,
} from './types'

export { DEFAULT_BOT_ID }

/** On-disk schema version. Bump only with a real migration. */
export const BOTS_STORE_VERSION = 1

export const BOTS_DIR_NAME = 'bots'
export const BOTS_FILE_NAME = 'bots.json'

/** Name the legacy install shows for its one and only bot. */
export const DEFAULT_BOT_NAME = 'Fatiao'

/**
 * #264 — the built-in vector avatar the `default` bot is born with.
 *
 * Mirrors `BOT_AVATAR_PRESETS[0].key` in `renderer/src/bots/BotAvatar.tsx` (main
 * cannot import renderer). `BOT_AVATAR_PRESETS[0]` must stay a preset the store
 * accepts: no data URL, well under `BOT_AVATAR_MAX_CHARS`. `bots.selfcheck.mjs`
 * pins that shape; an unknown id here degrades to the letters, not to text.
 */
export const DEFAULT_BOT_AVATAR = 'preset:code'

/** Bound on the registry itself — a hand-edited file must not cost unbounded memory. */
const MAX_BOTS = 200
const FILE_MAX_BYTES = 1024 * 1024

// ── Paths ───────────────────────────────────────────────────────────────────

function assertDataRoot(dataRoot: string): string {
  if (typeof dataRoot !== 'string' || dataRoot.trim() === '') {
    throw new Error('bots store: dataRoot must be a non-empty string')
  }
  return resolve(dataRoot)
}

/** `<dataRoot>/bots` — registry metadata only. */
export function botsRootDir(dataRoot: string): string {
  return join(assertDataRoot(dataRoot), BOTS_DIR_NAME)
}

export function botsFilePath(dataRoot: string): string {
  return join(botsRootDir(dataRoot), BOTS_FILE_NAME)
}

/**
 * The bot's own private folder. `id` is validated HERE, not by the caller: this
 * is the single place a botId becomes a path, so it is the single place a
 * `..`/separator/empty id can be stopped.
 */
export function botDir(dataRoot: string, botId: string): string {
  return join(botsRootDir(dataRoot), assertSafeBotId(botId))
}

export function botMemoryDir(dataRoot: string, botId: string): string {
  return join(botDir(dataRoot, botId), 'memory')
}

export function botSkillsDir(dataRoot: string, botId: string): string {
  return join(botDir(dataRoot, botId), 'skills')
}

/**
 * Where a bot's sessions live.
 *
 * `default` → `<dataRoot>/sessions`, the pre-#248 location, so the bot that
 * already existed keeps reading and writing the exact same directory it always
 * had (zero-loss bootstrap: nothing is moved, copied or recreated).
 * every other bot → `<dataRoot>/bots/<id>/sessions`.
 */
export function botSessionsDir(dataRoot: string, botId: string): string {
  if (botId === DEFAULT_BOT_ID) return join(assertDataRoot(dataRoot), 'sessions')
  return join(botDir(dataRoot, botId), 'sessions')
}

export function isReservedBotId(botId: string): boolean {
  return IMMUTABLE_BOT_IDS.includes(botId)
}

// ── Validation ──────────────────────────────────────────────────────────────

function cleanText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string') throw new Error(`bots store: ${field} must be a string`)
  const text = value.trim()
  if (text === '') throw new Error(`bots store: ${field} must not be empty`)
  if (text.length > max) throw new Error(`bots store: ${field} is longer than ${max} characters`)
  if (text.includes('\0')) throw new Error(`bots store: ${field} must not contain NUL`)
  return text
}

function cleanOptional(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error(`bots store: ${field} must be a string`)
  const text = value.trim()
  if (text === '') return undefined
  if (text.length > max) throw new Error(`bots store: ${field} is longer than ${max} characters`)
  return text
}

function cleanModel(value: unknown): { providerId: string; modelId: string } | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'object') throw new Error('bots store: defaultModel must be an object or null')
  const rec = value as { providerId?: unknown; modelId?: unknown }
  if (typeof rec.providerId !== 'string' || rec.providerId.trim() === '') {
    throw new Error('bots store: defaultModel.providerId must be a non-empty string')
  }
  if (typeof rec.modelId !== 'string' || rec.modelId.trim() === '') {
    throw new Error('bots store: defaultModel.modelId must be a non-empty string')
  }
  return { providerId: rec.providerId.trim(), modelId: rec.modelId.trim() }
}

function cleanId(value: unknown): string {
  if (typeof value !== 'string') throw new Error('bots store: id must be a string')
  return assertSafeBotId(value)
}

// ── Record I/O ───────────────────────────────────────────────────────────────

function normalize(raw: unknown): BotRecord | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Record<string, unknown>
  if (typeof rec.id !== 'string' || typeof rec.name !== 'string') return null
  let id: string
  try {
    id = assertSafeBotId(rec.id)
  } catch {
    return null
  }
  const createdAt = typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt) ? rec.createdAt : 0
  const updatedAt = typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : createdAt
  const out: BotRecord = { id, name: rec.name, defaultModel: null, createdAt, updatedAt }
  try {
    const avatar = cleanOptional(rec.avatar, 'avatar', BOT_AVATAR_MAX_CHARS)
    const soul = cleanOptional(rec.soul, 'soul', BOT_SOUL_MAX_CHARS)
    const model = cleanModel(rec.defaultModel)
    if (avatar !== undefined) out.avatar = avatar
    if (soul !== undefined) out.soul = soul
    if (model) out.defaultModel = model
  } catch {
    return null
  }
  return out
}

/** Parse `bots.json`. Missing ⇒ empty list. Corrupt ⇒ keep the file untouched, report nothing. */
function readRaw(dataRoot: string): BotRecord[] {
  const file = botsFilePath(dataRoot)
  let text: string
  try {
    if (statSync(file).size > FILE_MAX_BYTES) return []
    text = readFileSync(file, 'utf-8')
  } catch {
    return []
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return []
  }
  const list = (parsed as { bots?: unknown })?.bots
  if (!Array.isArray(list)) return []
  const seen = new Set<string>()
  const out: BotRecord[] = []
  for (const item of list.slice(0, MAX_BOTS)) {
    const rec = normalize(item)
    if (!rec || seen.has(rec.id)) continue
    seen.add(rec.id)
    out.push(rec)
  }
  return out
}

let writeCounter = 0

/** Same-dir `wx` temp + rename: a crash mid-write can never leave a half document behind. */
function writeAtomic(file: string, data: string): void {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${++writeCounter}`
  try {
    writeFileSync(tmp, data, { encoding: 'utf-8', mode: 0o600, flag: 'wx' })
    renameSync(tmp, file)
    try {
      chmodSync(file, 0o600)
    } catch {
      /* win32: the ACL inherits from the parent dir */
    }
  } catch (error) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* best-effort */
    }
    throw error
  }
}

function writeAll(dataRoot: string, bots: BotRecord[]): void {
  writeAtomic(botsFilePath(dataRoot), `${JSON.stringify({ version: BOTS_STORE_VERSION, bots }, null, 2)}\n`)
}

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * Read the registry, declaring the `default` bot if it is absent.
 *
 * Zero-loss: when `default` is missing it is APPENDED and the other records keep
 * their order and bytes. Nothing under the data root is moved or deleted — the
 * legacy `sessions/` tree the default bot is responsible for is left exactly
 * where it is (see `botSessionsDir`).
 */
export function listBots(dataRoot: string): BotRecord[] {
  const bots = readRaw(dataRoot)
  let changed = false

  // `default` is DECLARED, not migrated: nothing on disk is moved, renamed or
  // rewritten, so the legacy `<dataRoot>/sessions` tree stays where the default
  // bot already reads it (`botSessionsDir`). A hand-edited file that lost the
  // line gets it back at the end; existing records keep their order.
  const idx = bots.findIndex((b) => b.id === DEFAULT_BOT_ID)
  if (idx === -1) {
    const now = Date.now()
    bots.push({
      id: DEFAULT_BOT_ID,
      name: DEFAULT_BOT_NAME,
      avatar: DEFAULT_BOT_AVATAR,
      defaultModel: null,
      createdAt: now,
      updatedAt: now,
    })
    changed = true
  }

  if (changed) {
    try {
      mkdirSync(botsRootDir(dataRoot), { recursive: true })
      writeAll(dataRoot, bots)
    } catch (error) {
      // Reading must still work on a read-only data root: report the record we
      // computed (the default bot still owns the legacy `sessions/` dir); log
      // so a real disk problem is not silent.
      console.error('[bots] failed to persist registry:', error instanceof Error ? error.message : error)
    }
  }
  return bots
}

/** The default bot, materialized (this is the bootstrap entry point). */
export function ensureDefaultBot(dataRoot: string): BotRecord {
  return getBot(dataRoot, DEFAULT_BOT_ID) as BotRecord
}

export function getBot(dataRoot: string, botId: string): BotRecord | undefined {
  const id = assertSafeBotId(botId)
  return listBots(dataRoot).find((b) => b.id === id)
}

export function createBot(dataRoot: string, input: CreateBotInput): BotRecord {
  const name = cleanText(input?.name, 'name', BOT_NAME_MAX_CHARS)
  const botId = input?.id === undefined ? `bot-${randomUUID()}` : cleanId(input.id)
  if (isReservedBotId(botId)) throw new Error(`bots store: "${botId}" is reserved and cannot be created`)
  const avatar = cleanOptional(input.avatar, 'avatar', BOT_AVATAR_MAX_CHARS)
  const soul = cleanOptional(input.soul, 'soul', BOT_SOUL_MAX_CHARS)
  const defaultModel = cleanModel(input.defaultModel)

  const bots = listBots(dataRoot)
  if (bots.some((b) => b.id === botId)) throw new Error(`bots store: bot "${botId}" already exists`)
  if (bots.length >= MAX_BOTS) throw new Error(`bots store: at most ${MAX_BOTS} bots are supported`)

  const now = Date.now()
  const record: BotRecord = { id: botId, name, defaultModel, createdAt: now, updatedAt: now }
  if (avatar !== undefined) record.avatar = avatar
  if (soul !== undefined) record.soul = soul
  writeAll(dataRoot, [...bots, record])
  mkdirSync(botDir(dataRoot, botId), { recursive: true })
  return record
}

export function updateBot(dataRoot: string, botId: string, patch: UpdateBotInput): BotRecord {
  const id = assertSafeBotId(botId)
  const bots = listBots(dataRoot)
  const at = bots.findIndex((b) => b.id === id)
  if (at === -1) throw new Error(`bots store: bot "${id}" does not exist`)
  const prev = bots[at]
  const next: BotRecord = { ...prev }

  if (patch.name !== undefined) {
    next.name = cleanText(patch.name, 'name', BOT_NAME_MAX_CHARS)
    next.updatedAt = Date.now()
  }
  if (patch.avatar !== undefined) {
    const avatar = cleanOptional(patch.avatar, 'avatar', BOT_AVATAR_MAX_CHARS)
    if (avatar === undefined) delete next.avatar
    else next.avatar = avatar
  }
  if (patch.soul !== undefined) {
    const soul = cleanOptional(patch.soul, 'soul', BOT_SOUL_MAX_CHARS)
    if (soul === undefined) delete next.soul
    else next.soul = soul
  }
  if (patch.defaultModel !== undefined) next.defaultModel = cleanModel(patch.defaultModel)
  if (patch.touch === true) next.updatedAt = Date.now()

  bots[at] = next
  writeAll(dataRoot, bots)
  return next
}

/**
 * Drop the record from `bots.json`. Does NOT touch any directory — cascade
 * deletion owns that and must do it through `lifecycle.deleteBot()` so the
 * ordered steps stay in one place.
 */
export function removeBotRecord(dataRoot: string, botId: string): { removed: boolean } {
  const id = assertSafeBotId(botId)
  if (id === DEFAULT_BOT_ID) throw new Error('bots store: the default bot cannot be removed')
  const bots = listBots(dataRoot)
  const kept = bots.filter((b) => b.id !== id)
  if (kept.length === bots.length) return { removed: false }
  writeAll(dataRoot, kept)
  return { removed: true }
}
