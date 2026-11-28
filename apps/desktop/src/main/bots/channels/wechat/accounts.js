// accounts.js — the WeChat account list (data/channels/wechat/bots.json).
//
// One channel can drive SEVERAL WeChat accounts, each with its own sign-in
// (token / accountId / baseUrl), allowlist and policy. This file is the record
// table only (identity + label + enable switch + runtime hints) — the
// account-PRIVATE state (credentials, cursor, delivered keys, sessions) lives in
// `accounts/<id>/` and is read through store.js.
//
// The record list cannot live in config.json: that file is saved by full
// replacement and cannot hold an array. `bots.json` is therefore the single
// source of truth and every mutation below is atomic (tmp + rename).
//
// LEGACY ID: the account that existed before multi-account keeps the literal id
// `account` (its room keys / session ids are hashed from it — renaming would
// orphan every conversation). New accounts get `w2`, `w3`, … monotonic and are
// NEVER reused: a deleted account's id can never inherit another account's
// room keys or credentials.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** The pre-multi-account WeChat account id (D2). Kept for migration/back-compat. */
export const LEGACY_ACCOUNT_ID = 'account'
/** Alias exported by index.js as the legacy bot id (migration + back-compat). */
export const ACCOUNT_BOT_ID = LEGACY_ACCOUNT_ID

/** Account ids are safe directory names (no traversal, no separators). */
const SAFE_ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

function accountsFile(dataDir) {
  return join(String(dataDir), 'bots.json')
}

function str(v) {
  return typeof v === 'string' ? v : ''
}

/** True when `id` may be used as an account directory name. */
export function isSafeAccountId(id) {
  const s = str(id)
  return SAFE_ACCOUNT_ID.test(s) && !s.includes('..')
}

/** Normalizes one stored/created account record. Unknown keys are dropped. */
export function normalizeAccount(raw, fallbackId = '') {
  const r = raw && typeof raw === 'object' ? raw : {}
  return {
    id: str(r.id) || fallbackId,
    label: str(r.label).slice(0, 80),
    enabled: r.enabled === true,
    createdAt: Number(r.createdAt) || 0,
    // Display identity, cached from the account's own config.json after pairing
    // (the UI shows it without opening every account directory).
    accountId: str(r.accountId),
    // The STABLE WeChat account identity (`ilink_user_id`), cached in the row so
    // pairing dedupe (and the pack's one-time self-heal) never need to open every
    // account directory. `accountId` above is `ilink_bot_id` — minted FRESH on
    // every login — so it must only ever be a secondary match.
    userId: str(r.userId),
    // The last sender the allowlist turned away: the page offers 「允许 TA」 with
    // it (an empty allowlist is fail-closed, so without this the drop is silent).
    lastDenied: r.lastDenied && typeof r.lastDenied === 'object' ? { id: str(r.lastDenied.id), at: Number(r.lastDenied.at) || 0 } : null,
    lastError: str(r.lastError).slice(0, 300),
    lastErrorAt: Number(r.lastErrorAt) || 0,
    lastInboundAt: Number(r.lastInboundAt) || 0,
  }
}

/** Numeric part of a `w<n>` id (0 for anything else — notably legacy `account`). */
function accountNum(id) {
  const m = /^w(\d+)$/.exec(str(id))
  const n = m ? Number(m[1]) : 0
  return Number.isFinite(n) && n > 0 ? n : 0
}

function highestAccountNum(bots) {
  let max = 0
  for (const b of Array.isArray(bots) ? bots : []) max = Math.max(max, accountNum(b?.id))
  return max
}

/**
 * Reads `{version:1, nextNum, bots:[...]}`; a missing/corrupt file reads as
 * empty ("no accounts yet" — a fresh install and a not-yet-migrated one both).
 * `nextNum` is floored at 2 so the first NEW account is always `w2` and the
 * legacy `account` id is never handed out again.
 */
export function readAccounts(dataDir) {
  const file = accountsFile(dataDir)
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
    const bot = normalizeAccount(entry)
    if (!bot.id || !isSafeAccountId(bot.id) || seen.has(bot.id)) continue
    seen.add(bot.id)
    bots.push(bot)
  }
  const persisted = Math.trunc(Number(raw?.nextNum))
  const nextNum = Math.max(Number.isFinite(persisted) ? persisted : 0, highestAccountNum(bots) + 1, 2)
  return { version: 1, bots, nextNum }
}

/** Atomic write of the whole list (persists the id counter too). */
export function writeAccounts(dataDir, doc) {
  const file = accountsFile(dataDir)
  mkdirSync(dirname(file), { recursive: true })
  const bots = (Array.isArray(doc?.bots) ? doc.bots : []).map((b) => normalizeAccount(b)).filter((b) => isSafeAccountId(b.id))
  // The counter may only move forward: re-read it from disk so a caller that
  // only passes `bots` cannot rewind it and let a future account reuse a retired
  // id (whose room keys are still on disk).
  const nextNum = Math.max(
    readAccounts(dataDir).nextNum,
    Math.trunc(Number(doc?.nextNum)) || 0,
    highestAccountNum(bots) + 1,
    2,
  )
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify({ version: 1, nextNum, bots }, null, 2), 'utf8')
  renameSync(tmp, file)
  return { version: 1, bots, nextNum }
}

export function listAccounts(dataDir) {
  return readAccounts(dataDir).bots
}

export function getAccount(dataDir, botId) {
  const id = str(botId)
  if (!id) return null
  return readAccounts(dataDir).bots.find((b) => b.id === id) || null
}

/**
 * The record that already owns one WeChat ACCOUNT IDENTITY, or null. The STABLE
 * key is `userId` (`ilink_user_id`, constant across re-logins); `accountId`
 * (`ilink_bot_id`) is minted fresh on EVERY login and is kept only as a
 * SECONDARY match for records written before the stable key existed. DEDUPE KEY
 * for pairing: the same WeChat account must never get a second record.
 *
 * Row-only: an older record (e.g. the pre-multi-account `account`) may hold its
 * identity ONLY in `accounts/<id>/config.json`, which index.js reads as a
 * fallback after this lookup.
 */
export function getAccountByIdentity(dataDir, identity) {
  const userId = str(identity?.userId).trim()
  const accountId = str(identity?.accountId).trim()
  if (!userId && !accountId) return null
  return (
    readAccounts(dataDir).bots.find(
      (b) => (userId && str(b.userId).trim() === userId) || (accountId && str(b.accountId).trim() === accountId),
    ) || null
  )
}

/**
 * Secondary / back-compat lookup by `accountId` alone (`ilink_bot_id`). Prefer
 * `getAccountByIdentity`, which also matches the stable `userId`.
 */
export function getAccountByAccountId(dataDir, accountId) {
  const acc = str(accountId).trim()
  if (!acc) return null
  return readAccounts(dataDir).bots.find((b) => str(b.accountId).trim() === acc) || null
}

/**
 * Next account id: `w<n>` with n >= 2, monotonic, never `account` (legacy) and
 * never a retired id.
 */
export function nextAccountId(bots, nextNum) {
  const used = new Set((Array.isArray(bots) ? bots : []).map((b) => str(b.id)))
  let n = Math.max(Math.trunc(Number(nextNum)) || 0, highestAccountNum(bots) + 1, 2)
  while (used.has(`w${n}`)) n++
  return `w${n}`
}

function fail(message, code) {
  const err = new Error(message)
  if (code) err.code = code
  throw err
}

/**
 * Creates ONE account record. `botsAdd` builds a draft (enabled:false) and
 * starts a login for it; the record exists before any credential so a failed /
 * cancelled pairing leaves a visible, deletable row instead of an orphan.
 */
export function addAccount(dataDir, input) {
  const doc = readAccounts(dataDir)
  const id = nextAccountId(doc.bots, doc.nextNum)
  const label = str(input?.label).trim() || `账号 ${accountNum(id) || doc.bots.length + 1}`
  const bot = normalizeAccount({
    id,
    label: label.slice(0, 80),
    enabled: input?.enabled === true,
    createdAt: Date.now(),
    accountId: str(input?.accountId),
  })
  writeAccounts(dataDir, { bots: [...doc.bots, bot], nextNum: accountNum(bot.id) + 1 })
  return bot
}

/** Updates one record in place; `id` is immutable. */
export function updateAccount(dataDir, botId, patch) {
  const doc = readAccounts(dataDir)
  const idx = doc.bots.findIndex((b) => b.id === str(botId))
  if (idx < 0) fail(`账号不存在：${botId}`, 'E_ACCOUNT_NOT_FOUND')
  const prev = doc.bots[idx]
  const incoming = patch && typeof patch === 'object' ? patch : {}
  const merged = normalizeAccount({ ...prev, ...incoming, id: prev.id }, prev.id)
  const bots = doc.bots.slice()
  bots[idx] = merged
  writeAccounts(dataDir, { bots })
  return merged
}

export function removeAccount(dataDir, botId) {
  const doc = readAccounts(dataDir)
  const idx = doc.bots.findIndex((b) => b.id === str(botId))
  if (idx < 0) fail(`账号不存在：${botId}`, 'E_ACCOUNT_NOT_FOUND')
  const [removed] = doc.bots.splice(idx, 1)
  writeAccounts(dataDir, { bots: doc.bots })
  return removed
}

export function setAccountEnabled(dataDir, botId, enabled) {
  return updateAccount(dataDir, botId, { enabled: enabled === true })
}

/** Records a runtime failure/fact without touching the user's settings. */
export function patchAccountRuntime(dataDir, botId, patch) {
  const doc = readAccounts(dataDir)
  const idx = doc.bots.findIndex((b) => b.id === str(botId))
  if (idx < 0) return null
  const merged = normalizeAccount({ ...doc.bots[idx], ...(patch || {}) }, doc.bots[idx].id)
  const bots = doc.bots.slice()
  bots[idx] = merged
  writeAccounts(dataDir, { bots })
  return merged
}

/** Renderer shape: adds derived facts (hasToken) without ever shipping a token. */
export function accountForUi(bot, extra = {}) {
  return { ...normalizeAccount(bot), ...(extra && typeof extra === 'object' ? extra : {}) }
}
