// store.js — the WeChat channel's on-disk state, behind one small object.
//
// Everything lives in the channel data dir (<pack>/data/channels/wechat):
//
//   config.json   — channel settings (enabled / baseUrl / dmPolicy / limits /
//                   token / accountId). NOT options.json: the pack-level config
//                   holds the gateway master switch, the channel's own switch is
//                   per-channel state (CONTRACT.md §"Where per-channel settings live").
//   state.json    — runtime facts: pause (-14), last error, rate-limit cooldown,
//                   last inbound, the live QR login snapshot.
//   account.json  — the WeChat account that scanned the QR (owner id).
//   sync.json     — the getUpdates cursor (one, single-account channel).
//
// Sticky room/session ids and the `/new` rotation live in the pack core
// (deps.sessionIdFor / rotateRoom, backed by this channel's session-ids.json +
// rooms.json).
//
// Every write is atomic (tmp + rename) because the pi-extension reads these files
// from another module instance while the runtime writes them.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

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

/**
 * Binds one channel data dir. `dataDir` is everything this channel owns.
 */
export function createStore({ dataDir, defaults } = {}) {
  const dir = String(dataDir)
  const configFile = join(dir, 'config.json')
  const stateFile = join(dir, 'state.json')
  const accountFile = join(dir, 'account.json')
  const syncFile = join(dir, 'sync.json')

  const warn = (key, message) => console.warn(`[wechat] ${message} key=${key}`)

  /** Tolerant read; never throws (fresh installs have no config.json). */
  function readConfig() {
    return readConfigFrom(readJsonFile(configFile, {}))
  }

  /** Persists the declared keys only (full replacement of this file). */
  function writeConfig(patch) {
    const prev = readJsonFile(configFile, {})
    const incoming = patch && typeof patch === 'object' ? patch : {}
    writeJsonAtomic(configFile, readConfigFrom({ ...prev, ...incoming }))
    return readConfig()
  }

  function readConfigFrom(raw) {
    const r = raw && typeof raw === 'object' ? raw : {}
    return {
      // Absent key = OFF: this channel listens on the internet, so the explicit
      // opt-in is the default; pairing (or the channel page) turns it on.
      enabled: r.enabled === true,
      botToken: str(r.botToken).trim(),
      accountId: str(r.accountId),
      baseUrl: str(r.baseUrl) || defaults?.baseUrl || ILINK_BASE_URL,
      dmPolicy: r.dmPolicy === 'open' ? 'open' : 'allowlist',
      allowedUserIds: str(r.allowedUserIds),
      chunkChars: numIn(r.chunkChars, DEFAULT_CHUNK_CHARS, CHUNK_CHARS_RANGE),
      chunkDelayMs: numIn(r.chunkDelayMs, DEFAULT_CHUNK_DELAY_MS, CHUNK_DELAY_RANGE),
      maxFileMB: numIn(r.maxFileMB, defaults?.maxFileMB || ACCOUNT_DEFAULTS.maxFileMB, MAX_FILE_RANGE),
      botAgent: str(r.botAgent),
    }
  }

  // ── state.json ──

  function readState() {
    const s = readJsonFile(stateFile, {})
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

  function writeState(patch) {
    const next = { ...readState(), ...(patch && typeof patch === 'object' ? patch : {}) }
    try {
      writeJsonAtomic(stateFile, next)
    } catch (e) {
      warn('state-write', `state.json write failed: ${e instanceof Error ? e.message : String(e)}`)
    }
    return next
  }

  // ── account.json (the WeChat account that scanned the QR) ──

  function readAccount() {
    const a = readJsonFile(accountFile, {})
    return { accountId: str(a.accountId), userId: str(a.userId), savedAt: Number(a.savedAt) || 0 }
  }

  function writeAccount(account) {
    writeJsonAtomic(accountFile, {
      accountId: str(account?.accountId),
      userId: str(account?.userId),
      savedAt: Date.now(),
    })
  }

  // ── sync.json (getUpdates cursor) ──

  function readSyncBuf() {
    return str(readJsonFile(syncFile, {}).getUpdatesBuf)
  }

  function writeSyncBuf(buf) {
    writeJsonAtomic(syncFile, { getUpdatesBuf: String(buf ?? '') })
  }

  return {
    dataDir: dir,
    configFile,
    stateFile,
    accountFile,
    syncFile,
    readConfig,
    writeConfig,
    readState,
    writeState,
    readAccount,
    writeAccount,
    readSyncBuf,
    writeSyncBuf,
    readJsonFile,
    writeJsonAtomic,
  }
}
