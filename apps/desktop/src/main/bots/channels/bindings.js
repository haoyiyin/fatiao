// bindings.js — which host BOT answers which channel account (bindings.json).
//
// Contract (frozen, v3 — the #251 merge of the standalone `agents` pack):
// ONE host bot owns at most ONE channel account, and one (channel, accountId)
// belongs to exactly ONE host bot. There are no routing rules, no priorities and
// no catch-all: binding a bot again REPLACES its previous channel, and binding an
// account again MOVES that account to the new bot (transfer-on-rebind).
//
//   [{ botId: 'bot-1ab', channel: 'telegram', accountId: 'default' }]
//
// The vocabulary changed with the merge and only that:
//   * `botId`   — the host `bots.json` record id (bots/types.ts `assertSafeBotId`)
//   * `accountId` — the id of the record INSIDE the channel's own `bots.json`
//                   (`default`, `account`, a wechat userId, …)
// The pack's `agentId` was a bot id in every way that mattered; the old
// `botId` was always a channel account id. Renaming both is what stops a future
// reader from conflating "the bot the user sees" with "the account on Telegram".
//
// The list is small (one row per bot), so it is stored as one atomic JSON file
// and read fresh by the routing path — a runtime in another seat must never
// trust a module cache.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Mirror of bots/types.ts `BOT_ID_PATTERN` + `SAFE_SLUG`; kept in sync by the selfcheck. */
const SAFE_BOT_ID = /^[A-Za-z0-9_-]{1,64}$/
const SAFE_CHANNEL = /^[a-z0-9]+(-[a-z0-9]+)*$/
const ACCOUNT_ID_MAX = 128

function str(v) {
  return typeof v === 'string' ? v : ''
}

/** A channel account id: no separators, no NUL, no `..` — it becomes a path segment. */
export function isSafeAccountId(value) {
  const id = str(value)
  if (id === '' || id.length > ACCOUNT_ID_MAX) return false
  if (id !== id.trim()) return false
  if (id.includes('..') || /[/\\\0]/.test(id)) return false
  if (id === '.' || id === '..') return false
  return true
}

export function isSafeBotId(value) {
  return SAFE_BOT_ID.test(str(value))
}

function bindingsFile(channelsRoot) {
  return join(String(channelsRoot), 'bindings.json')
}

export function isValidBinding(b) {
  return (
    b &&
    typeof b === 'object' &&
    isSafeBotId(b.botId) &&
    SAFE_CHANNEL.test(str(b.channel)) &&
    isSafeAccountId(b.accountId)
  )
}

/**
 * Collapses a hand-edited/corrupt list onto the v3 invariant. First row wins for
 * both unique keys: the first row of a bot keeps its channel, and the first row
 * of an account keeps its bot.
 */
function collapse(list) {
  const out = []
  const seenAccount = new Set()
  const seenBot = new Set()
  for (const entry of Array.isArray(list) ? list : []) {
    const b = { botId: str(entry?.botId), channel: str(entry?.channel), accountId: str(entry?.accountId) }
    if (!isValidBinding(b)) continue
    const accountKey = `${b.channel}::${b.accountId}`
    if (seenAccount.has(accountKey)) continue // one account, one bot
    if (seenBot.has(b.botId)) continue // one bot, one account
    seenAccount.add(accountKey)
    seenBot.add(b.botId)
    out.push(b)
  }
  return out
}

export function readBindings(channelsRoot) {
  const file = bindingsFile(channelsRoot)
  let raw = null
  try {
    raw = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
  } catch {
    raw = null
  }
  return collapse(raw?.bindings)
}

export function writeBindings(channelsRoot, bindings) {
  const file = bindingsFile(channelsRoot)
  mkdirSync(dirname(file), { recursive: true })
  const out = collapse(bindings)
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify({ version: 1, bindings: out }, null, 2), 'utf8')
  renameSync(tmp, file)
  return out
}

export function listBindings(channelsRoot) {
  return readBindings(channelsRoot)
}

/** The host bot that owns one channel account, or null (fail-closed routing). */
export function bindingForAccount(channelsRoot, channel, accountId) {
  const c = str(channel)
  const id = str(accountId)
  if (!SAFE_CHANNEL.test(c) || !isSafeAccountId(id)) return null
  return readBindings(channelsRoot).find((b) => b.channel === c && b.accountId === id) || null
}

/** The single channel account of one host bot, or null. */
export function bindingForBot(channelsRoot, botId) {
  const id = str(botId)
  if (!isSafeBotId(id)) return null
  return readBindings(channelsRoot).find((b) => b.botId === id) || null
}

/** The bot's channel rows as a list (0 or 1 row under the v3 invariant). */
export function bindingsForBot(channelsRoot, botId) {
  const row = bindingForBot(channelsRoot, botId)
  return row ? [row] : []
}

/**
 * Binds one channel account to a host bot. Any previous row of that bot is
 * dropped (one account per bot) and any other bot's claim on that account is
 * MOVED here (transfer-on-rebind). Returns the resulting binding list.
 */
export function bind(channelsRoot, { botId, channel, accountId }) {
  const b = { botId: str(botId), channel: str(channel), accountId: str(accountId) }
  if (!isValidBinding(b)) {
    throw new Error('绑定参数不合法（需要合法的 botId / channel / accountId）')
  }
  const rest = readBindings(channelsRoot).filter(
    (x) => x.botId !== b.botId && !(x.channel === b.channel && x.accountId === b.accountId),
  )
  return writeBindings(channelsRoot, [...rest, b])
}

/** Removes one binding; a no-op when the account was not bound. */
export function unbind(channelsRoot, { botId, channel, accountId }) {
  const c = str(channel)
  const id = str(accountId)
  const wanted = str(botId)
  return writeBindings(
    channelsRoot,
    readBindings(channelsRoot).filter(
      (b) => !(b.channel === c && b.accountId === id && (!wanted || b.botId === wanted)),
    ),
  )
}

/** Removes every binding of one host bot (bot deletion / channel switch). */
export function unbindBot(channelsRoot, botId) {
  const id = str(botId)
  return writeBindings(channelsRoot, readBindings(channelsRoot).filter((b) => b.botId !== id))
}