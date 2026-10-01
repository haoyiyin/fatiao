// store.js — the WeChat channel's on-disk state, behind one small object.
//
// The channel is MULTI-ACCOUNT. State is split in two layers:
//
//   channel level (data/channels/wechat/)
//     config.json   — CHANNEL-WIDE settings only: enabled, chunkChars,
//                     chunkDelayMs, maxFileMB, botAgent. NOT options.json
//                     (CONTRACT.md §"Where per-channel settings live").
//     bots.json     — the account record table (accounts.js).
//     outbox.json   — the retry queue; entries carry `botId` (drain.js).
//     session-ids.json / rooms.json — pack-core sticky maps (keyed by roomKey,
//                     which itself carries the bot id).
//
//   account level (data/channels/wechat/accounts/<botId>/)
//     config.json   — { botToken, accountId, baseUrl, dmPolicy, allowedUserIds,
//                       userId } — THIS account's credentials + policy.
//     state.json    — { pausedUntil, lastError, lastErrorAt, rateLimitedUntil,
//                       lastInboundAt, qr } — THIS account's runtime facts.
//     account.json  — { accountId, userId, savedAt } (owner id, legacy readable)
//     sync.json     — THIS account's getUpdates cursor.
//     delivered.json / sessions/ — THIS account's message identity + transport.
//
// Every account path is namespaced by botId, so the same peer on two accounts
// can never collide or inherit the wrong credentials.
//
// Every write is atomic (tmp + rename) because the extension reads these files
// from another module instance while the runtime writes them.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { isSafeAccountId } from './accounts.js'
import {
  DEFAULT_CHUNK_CHARS,
  DEFAULT_CHUNK_DELAY_MS,
  ILINK_BASE_URL,
} from './protocol.js'

export const CHUNK_CHARS_RANGE = [200, 2000]
export const CHUNK_DELAY_RANGE = [0, 60_000]
export const MAX_FILE_RANGE = [1, 100]
export const ACCOUNT_DEFAULTS = { maxFileMB: 25 }

export function str(v) {
  return typeof v === 'string' ? v : ''
}

export function numIn(v, dflt, [lo, hi]) {
  const n = Number(v)
  if (!Number.isFinite(n)) return dflt
  return Math.min(hi, Math.max(lo, Math.trunc(n)))
}

export function readJsonFile(file, fallback) {
  try {
    if (!existsSync(file)) return fallback
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : fallback
  } catch {
    return fallback
  }
}

export function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  renameSync(tmp, file)
}

/** Splits a textarea value into allowlist entries (newlines / commas / semicolons). */
export function parseAllowlist(raw) {
  return String(raw || '')
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

/** Formats an allowlist array back into the textarea shape. */
export function formatAllowlist(list) {
  return (Array.isArray(list) ? list : []).map((s) => str(s).trim()).filter(Boolean).join('\n')
}

/**
 * Binds one channel data dir. `dataDir` is everything this channel owns; every
 * per-account path below is namespaced under `accounts/<botId>/`.
 */
export function createStore({ dataDir, defaults } = {}) {
  const dir = String(dataDir)
  const configFile = join(dir, 'config.json')

  const warn = (key, message) => console.warn(`[wechat] ${message} key=${key}`)

  function accountDir(botId) {
    const id = str(botId)
    if (!isSafeAccountId(id)) throw new Error(`wechat: unsafe account id: ${JSON.stringify(botId)}`)
    return join(dir, 'accounts', id)
  }
  const accountConfigFile = (botId) => join(accountDir(botId), 'config.json')
  const accountStateFile = (botId) => join(accountDir(botId), 'state.json')
  const accountJsonFile = (botId) => join(accountDir(botId), 'account.json')
  const accountSyncFile = (botId) => join(accountDir(botId), 'sync.json')

  // ── channel-level config (enabled / chunk* / maxFileMB / botAgent) ──

  function readConfig() {
    return readChannelConfigFrom(readJsonFile(configFile, {}))
  }

  /** Persists the declared channel-wide keys only (full replacement of this file). */
  function writeConfig(patch) {
    const prev = readJsonFile(configFile, {})
    const incoming = patch && typeof patch === 'object' ? patch : {}
    writeJsonAtomic(configFile, readChannelConfigFrom({ ...prev, ...incoming }))
    return readConfig()
  }

  function readChannelConfigFrom(raw) {
    const r = raw && typeof raw === 'object' ? raw : {}
    return {
      // Absent key = OFF: this channel listens on the internet, so the explicit
      // opt-in is the default; pairing (or the channel page) turns it on.
      enabled: r.enabled === true,
      chunkChars: numIn(r.chunkChars, DEFAULT_CHUNK_CHARS, CHUNK_CHARS_RANGE),
      chunkDelayMs: numIn(r.chunkDelayMs, DEFAULT_CHUNK_DELAY_MS, CHUNK_DELAY_RANGE),
      maxFileMB: numIn(r.maxFileMB, defaults?.maxFileMB || ACCOUNT_DEFAULTS.maxFileMB, MAX_FILE_RANGE),
      botAgent: str(r.botAgent),
    }
  }

  // ── per-account config (credentials + policy) ──

  function readAccountConfig(botId) {
    return readAccountConfigFrom(readJsonFile(accountConfigFile(botId), {}))
  }

  function writeAccountConfig(botId, patch) {
    const prev = readJsonFile(accountConfigFile(botId), {})
    const incoming = patch && typeof patch === 'object' ? patch : {}
    writeJsonAtomic(accountConfigFile(botId), readAccountConfigFrom({ ...prev, ...incoming }))
    return readAccountConfig(botId)
  }

  function readAccountConfigFrom(raw) {
    const r = raw && typeof raw === 'object' ? raw : {}
    return {
      botToken: str(r.botToken).trim(),
      accountId: str(r.accountId),
      baseUrl: str(r.baseUrl) || defaults?.baseUrl || ILINK_BASE_URL,
      dmPolicy: r.dmPolicy === 'open' ? 'open' : 'allowlist',
      allowedUserIds: str(r.allowedUserIds),
      userId: str(r.userId),
    }
  }

  // ── per-account state.json ──

  function readAccountState(botId) {
    const s = readJsonFile(accountStateFile(botId), {})
    const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)
    return {
      pausedUntil: num(s.pausedUntil),
      lastError: str(s.lastError),
      lastErrorAt: num(s.lastErrorAt),
      lastEventAt: num(s.lastEventAt),
      rateLimitedUntil: num(s.rateLimitedUntil),
      lastInboundAt: num(s.lastInboundAt),
      qr: s.qr && typeof s.qr === 'object' ? s.qr : null,
    }
  }

  function writeAccountState(botId, patch) {
    const next = { ...readAccountState(botId), ...(patch && typeof patch === 'object' ? patch : {}) }
    try {
      writeJsonAtomic(accountStateFile(botId), next)
    } catch (e) {
      warn('state-write', `account ${botId} state.json write failed: ${e instanceof Error ? e.message : String(e)}`)
    }
    return next
  }

  // ── per-account account.json (the WeChat account that scanned the QR) ──

  function readAccount(botId) {
    const a = readJsonFile(accountJsonFile(botId), {})
    const cfg = readAccountConfigFrom(readJsonFile(accountConfigFile(botId), {}))
    return {
      accountId: cfg.accountId || str(a.accountId),
      userId: cfg.userId || str(a.userId),
      savedAt: Number(a.savedAt) || 0,
    }
  }

  function writeAccount(botId, account) {
    const patch = {}
    if (account?.accountId !== undefined) patch.accountId = str(account.accountId)
    if (account?.userId !== undefined) patch.userId = str(account.userId)
    if (Object.keys(patch).length > 0) writeAccountConfig(botId, patch)
    writeJsonAtomic(accountJsonFile(botId), {
      accountId: str(account?.accountId),
      userId: str(account?.userId),
      savedAt: Date.now(),
    })
  }

  // ── per-account sync.json (getUpdates cursor) ──

  function readSyncBuf(botId) {
    return str(readJsonFile(accountSyncFile(botId), {}).getUpdatesBuf)
  }

  function writeSyncBuf(botId, buf) {
    writeJsonAtomic(accountSyncFile(botId), { getUpdatesBuf: String(buf ?? '') })
  }

  return {
    dataDir: dir,
    configFile,
    accountDir,
    accountConfigFile,
    accountStateFile,
    accountJsonFile,
    accountSyncFile,
    readConfig,
    writeConfig,
    readAccountConfig,
    writeAccountConfig,
    readAccountState,
    writeAccountState,
    readAccount,
    writeAccount,
    readSyncBuf,
    writeSyncBuf,
    readJsonFile,
    writeJsonAtomic,
  }
}
