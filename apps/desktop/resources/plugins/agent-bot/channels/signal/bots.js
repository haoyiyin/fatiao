// bots.js — the per-account list for the Signal channel (data/channels/signal/bots.json).
//
// Signal used to be a single-account channel: `config.json.account` held the one
// linked phone number and the adapter reported one virtual bot with the fixed id
// `default`. It is now multi-account: ONE shared signal-cli process serves every
// account registered in the channel data dir, and this file is the single source
// of truth for which accounts the pack manages.
//
//   bots.json = { version: 1, nextNum, bots: [
//     { id, label, enabled, createdAt, account, hasAccount }, … ] }
//
//   * `account` is the phone number (or the ACI for a numberless account) — the
//     credential signal-cli addresses with `account`. A draft record created by
//     the pairing flow has no account yet (`hasAccount: false`).
//   * `id` is a monotonic, never-reused slug. The account that was linked before
//     multi-account keeps the literal legacy id `default` (frozen: room keys and
//     bindings embed it); every account created afterwards gets `s2`, `s3`, ….
//   * There is no hard cap (D1: 0 = unlimited). Two records may not share a
//     phone number — the same credential cannot be driven twice.
//
// Per-account private state lives under data/channels/signal/accounts/<botId>/
// (see store.js): config.json {dmPolicy, allowedUserIds}, state.json, delivered.json.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** D2: the account linked before multi-account keeps this literal id. */
export const LEGACY_BOT_ID = 'default'
/** D1: no hard cap — `0` means unlimited (mirrored by status().maxBots). */
export const MAX_BOTS = 0

function botsFile(dataDir) {
  return join(String(dataDir), 'bots.json')
}

function str(v) {
  return typeof v === 'string' ? v : ''
}

/** The same phone mask the status payload uses (renderer-safe). */
export function maskPhone(phone) {
  const s = String(phone || '')
  if (s.length <= 5) return s ? '***' : ''
  return `${s.slice(0, 3)}***${s.slice(-2)}`
}

/** Normalizes one stored/created record. Unknown keys are dropped. */
export function normalizeBot(raw, fallbackId = '') {
  const r = raw && typeof raw === 'object' ? raw : {}
  const account = str(r.account).trim()
  const hasAccount = r.hasAccount === true || account !== ''
  return {
    id: str(r.id) || fallbackId,
    label: str(r.label).slice(0, 120),
    enabled: r.enabled === true,
    createdAt: Number(r.createdAt) || 0,
    account,
    hasAccount,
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
  const accounts = new Set()
  const bots = []
  for (const entry of list) {
    const bot = normalizeBot(entry)
    if (!bot.id || seen.has(bot.id)) continue
    // A duplicated account cannot be routed to exactly one record: keep the first.
    if (bot.account && accounts.has(bot.account)) continue
    seen.add(bot.id)
    if (bot.account) accounts.add(bot.account)
    bots.push(bot)
  }
  // Monotonic id counter: retired ids are never handed out again (a deleted
  // account's room keys must never be inherited by a different credential).
  const persisted = Math.trunc(Number(raw?.nextNum))
  const nextNum = Math.max(Number.isFinite(persisted) ? persisted : 0, highestBotNum(bots) + 1, 2)
  return { version: 1, bots, nextNum }
}

/** Numeric part of an `s<n>` id (0 for anything else, including `default`). */
function botNum(id) {
  const m = /^s(\d+)$/.exec(str(id))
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
  // only passes `bots` cannot rewind it and let a future account reuse a retired id.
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

/** The record owning one phone number (or ACI), or null. */
export function getBotByAccount(dataDir, account) {
  const acc = str(account).trim()
  if (!acc) return null
  return readBots(dataDir).bots.find((b) => b.account === acc) || null
}

/**
 * Next account id. New accounts are `s2`, `s3`, … (the legacy account keeps the
 * literal `default`); the counter only ever moves forward, so a deleted id (and
 * with it its room keys) is never recycled onto a different credential.
 */
export function nextBotId(bots, nextNum) {
  const used = new Set((Array.isArray(bots) ? bots : []).map((b) => str(b.id)))
  let n = Math.max(Math.trunc(Number(nextNum)) || 0, highestBotNum(bots) + 1, 2)
  while (used.has(`s${n}`)) n++
  return `s${n}`
}

function duplicateAccount(bots, account, exceptId) {
  const acc = str(account).trim()
  if (!acc) return false
  return (Array.isArray(bots) ? bots : []).some((b) => str(b.id) !== str(exceptId) && str(b.account) === acc)
}

function fail(message, code) {
  const err = new Error(message)
  if (code) err.code = code
  throw err
}

/**
 * Creates one account record. Validates the phone shape and refuses a duplicate
 * number; there is no cap (D1). `enabled` defaults to FALSE — a record created
 * as a pairing draft must not receive until the link is finished.
 */
export function addBot(dataDir, input) {
  const doc = readBots(dataDir)
  const label = str(input?.label).trim()
  const p = input && typeof input === 'object' ? input : {}
  const account = str(p.account).trim()
  if (account && !/^\+?[0-9a-zA-Z._-]{5,}$/.test(account)) {
    fail(`账号格式不正确：${account}`, 'E_BOT_ACCOUNT')
  }
  if (duplicateAccount(doc.bots, account, '')) {
    fail('这个手机号已经在列表里了：一个账号只能挂一个记录', 'E_BOT_ACCOUNT_DUPLICATE')
  }
  const bot = normalizeBot(
    { id: '', label, enabled: p.enabled === true, createdAt: Date.now(), account },
    '',
  )
  bot.id = nextBotId(doc.bots, doc.nextNum)
  writeBots(dataDir, { bots: [...doc.bots, bot], nextNum: botNum(bot.id) + 1 })
  return bot
}

export function updateBot(dataDir, botId, patch) {
  const doc = readBots(dataDir)
  const idx = doc.bots.findIndex((b) => b.id === str(botId))
  if (idx < 0) fail(`账号不存在：${botId}`, 'E_BOT_NOT_FOUND')
  const prev = doc.bots[idx]
  const incoming = patch && typeof patch === 'object' ? patch : {}
  const merged = normalizeBot({ ...prev, ...incoming, id: prev.id }, prev.id)
  if (duplicateAccount(doc.bots, merged.account, prev.id)) {
    fail('这个手机号已经在列表里了：一个账号只能挂一个记录', 'E_BOT_ACCOUNT_DUPLICATE')
  }
  const bots = doc.bots.slice()
  bots[idx] = merged
  writeBots(dataDir, { bots })
  return merged
}

export function removeBot(dataDir, botId) {
  const doc = readBots(dataDir)
  const idx = doc.bots.findIndex((b) => b.id === str(botId))
  if (idx < 0) fail(`账号不存在：${botId}`, 'E_BOT_NOT_FOUND')
  const [removed] = doc.bots.splice(idx, 1)
  writeBots(dataDir, { bots: doc.bots })
  return removed
}

export function setBotEnabled(dataDir, botId, enabled) {
  return updateBot(dataDir, botId, { enabled: enabled === true })
}

/** Records the linked credential on an account (after finishLink). */
export function setBotAccount(dataDir, botId, account, patch = {}) {
  const acc = str(account).trim()
  if (!acc) fail('账号标识为空', 'E_BOT_ACCOUNT')
  const doc = readBots(dataDir)
  const idx = doc.bots.findIndex((b) => b.id === str(botId))
  if (idx < 0) fail(`账号不存在：${botId}`, 'E_BOT_NOT_FOUND')
  if (duplicateAccount(doc.bots, acc, botId)) {
    fail('这个手机号已经在列表里了：一个账号只能挂一个记录', 'E_BOT_ACCOUNT_DUPLICATE')
  }
  const prev = doc.bots[idx]
  const merged = normalizeBot({
    ...prev,
    ...patch,
    id: prev.id,
    account: acc,
    hasAccount: true,
    label: prev.label || maskPhone(acc),
  }, prev.id)
  const bots = doc.bots.slice()
  bots[idx] = merged
  writeBots(dataDir, { bots })
  return merged
}

/** Renderer shape: the phone is masked (never send the raw number to the UI). */
export function botForUi(bot) {
  const b = normalizeBot(bot)
  return {
    ...b,
    phone: maskPhone(b.account),
    maskedAccount: maskPhone(b.account),
    hasToken: b.hasAccount,
  }
}

export function botsForUi(bots) {
  return {
    max: MAX_BOTS,
    bots: (Array.isArray(bots) ? bots : []).map(botForUi),
  }
}
