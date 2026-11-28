// store.js — this channel's disk state, all of it inside the channel data dir
// (<pack>/data/channels/signal, i.e. deps.dataDir('signal')).
//
// Multi-account layout:
//
//   config.json                        — CHANNEL-WIDE settings: enabled, chunk*,
//                                        maxFileMB, javaPath, cliPath. NOT options.json:
//                                        the pack's options hold the gateway master switch.
//   state.json                         — channel-wide runtime facts (download progress,
//                                        the shared daemon's last error).
//   bots.json                          — the account records (see bots.js).
//   accounts/<botId>/config.json       — ACCOUNT-PRIVATE settings: dmPolicy, allowedUserIds
//   accounts/<botId>/state.json        — ACCOUNT-PRIVATE runtime: pair / lastError /
//                                        lastInboundAt / rateLimitedUntil / lastDenied
//   accounts/<botId>/delivered.json    — that account's inbound envelope ids (restart dedupe)
//
// The allowlist and the DM policy are per account on purpose: every phone number
// has its own set of contacts and sharing one list would mis-route access.
//
// Sticky session ids and the `/new` rotation counter are owned by the pack core
// (deps.sessionIdFor / rotateRoom, backed by this channel's session-ids.json +
// rooms.json) — nothing here builds session keys.
//
// Every write is atomic (tmp + rename) because the pack's extension may run in
// another process while this store writes.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { DedupeWindow, parseAllowlist, peerInAllowlist, SLUG } from './protocol.js'
import { LEGACY_BOT_ID } from './bots.js'

export const DEFAULTS = {
  // Explicit opt-in: this channel links a messaging account and spawns a JVM.
  enabled: false,
  chunkChars: 1800,
  chunkDelayMs: 1200,
  maxFileMB: 25,
  javaPath: '',
  cliPath: '',
}

/** Keys the channel-level config.json may carry (account state is per account). */
export const CONFIG_KEYS = new Set(Object.keys(DEFAULTS))

/** Keys one accounts/<botId>/config.json may carry. */
export const ACCOUNT_DEFAULTS = { dmPolicy: 'allowlist', allowedUserIds: '' }
export const ACCOUNT_CONFIG_KEYS = new Set(Object.keys(ACCOUNT_DEFAULTS))

/** Keep a stale error visible for a moment even after a good cycle. */
const ERROR_LINGER_MS = 60_000
const DELIVERED_MAX = 500

export { LEGACY_BOT_ID }

function readJsonFile(file, fallback) {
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

function numIn(v, dflt, lo, hi) {
  const n = Number(v)
  if (!Number.isFinite(n)) return dflt
  return Math.min(hi, Math.max(lo, Math.trunc(n)))
}

function str(v) {
  return typeof v === 'string' ? v : ''
}

/**
 * @param dataDir  deps.dataDir('signal') — everything this channel owns.
 * @param warn     warn-once logger
 * @param onDenied ({botId, peerKey, reason}) — the page offers 「允许 TA」 with it.
 */
export function createStore({ dataDir, warn, onDenied } = {}) {
  const dir = String(dataDir || '')
  const warnOnce = typeof warn === 'function' ? warn : () => {}

  const configPath = () => join(dir, 'config.json')
  const statePath = () => join(dir, 'state.json')

  // ── per-account paths ──

  const accountDir = (botId) => join(dir, 'accounts', String(botId))
  const accountConfigPath = (botId) => join(accountDir(botId), 'config.json')
  const accountStatePath = (botId) => join(accountDir(botId), 'state.json')
  const accountDeliveredPath = (botId) => join(accountDir(botId), 'delivered.json')

  // ── channel config ──

  /** Tolerant read; never throws (a fresh install has no config.json). */
  function readConfig() {
    const raw = dir ? readJsonFile(configPath(), {}) : {}
    return {
      enabled: raw.enabled === true,
      chunkChars: numIn(raw.chunkChars, DEFAULTS.chunkChars, 200, 2000),
      chunkDelayMs: numIn(raw.chunkDelayMs, DEFAULTS.chunkDelayMs, 0, 60_000),
      maxFileMB: numIn(raw.maxFileMB, DEFAULTS.maxFileMB, 1, 100),
      javaPath: str(raw.javaPath).trim(),
      cliPath: str(raw.cliPath).trim(),
    }
  }

  /** Persists only the declared channel keys present in `patch` (full replacement). */
  function writeConfig(patch) {
    const clean = {}
    for (const key of CONFIG_KEYS) {
      if (patch && typeof patch === 'object' && key in patch) clean[key] = patch[key]
    }
    if (Object.keys(clean).length === 0) return readConfig()
    writeJsonAtomic(configPath(), { ...readConfig(), ...clean })
    return readConfig()
  }

  /**
   * Environment for runtime.js: the settings-page paths fold into the same
   * variables the env escape hatches use, so there is one resolution path.
   */
  function runtimeEnv() {
    const cfg = readConfig()
    const env = { ...process.env }
    if (cfg.javaPath) env.FATIAO_SIGNAL_JAVA = cfg.javaPath
    if (cfg.cliPath) env.FATIAO_SIGNAL_CLI = cfg.cliPath
    return env
  }

  // ── channel state.json (progress + the shared daemon's error) ──

  function readState() {
    const s = dir ? readJsonFile(statePath(), {}) : {}
    return {
      progress: s.progress && typeof s.progress === 'object' ? s.progress : null,
      lastError: str(s.lastError),
      lastErrorAt: Number.isFinite(s.lastErrorAt) ? Number(s.lastErrorAt) : 0,
    }
  }

  function writeState(patch) {
    if (!dir) return
    const next = { ...readState(), ...(patch || {}) }
    try {
      writeJsonAtomic(statePath(), next)
    } catch (e) {
      warnOnce('state-write', `state.json write failed: ${describeError(e)}`)
    }
  }

  function recordError(err) {
    writeState({ lastError: describeError(err), lastErrorAt: Date.now() })
  }

  /** Drops a stale error once it has lingered (a flapping link must not flicker). */
  function clearStaleError() {
    const st = readState()
    if (st.lastError && Date.now() - st.lastErrorAt > ERROR_LINGER_MS) {
      writeState({ lastError: '', lastErrorAt: 0 })
    }
  }

  // ── per-account config ──

  function readAccountConfig(botId) {
    const raw = dir ? readJsonFile(accountConfigPath(botId), {}) : {}
    return {
      dmPolicy: raw.dmPolicy === 'open' ? 'open' : 'allowlist',
      allowedUserIds: str(raw.allowedUserIds),
    }
  }

  function writeAccountConfig(botId, patch) {
    const clean = {}
    for (const key of ACCOUNT_CONFIG_KEYS) {
      if (patch && typeof patch === 'object' && key in patch) clean[key] = patch[key]
    }
    if (Object.keys(clean).length === 0) return readAccountConfig(botId)
    writeJsonAtomic(accountConfigPath(botId), { ...readAccountConfig(botId), ...clean })
    return readAccountConfig(botId)
  }

  // ── per-account state ──

  function readAccountState(botId) {
    const s = dir ? readJsonFile(accountStatePath(botId), {}) : {}
    return {
      pair: s.pair && typeof s.pair === 'object' ? s.pair : null,
      lastError: str(s.lastError),
      lastErrorAt: Number.isFinite(s.lastErrorAt) ? Number(s.lastErrorAt) : 0,
      lastInboundAt: Number.isFinite(s.lastInboundAt) ? Number(s.lastInboundAt) : 0,
      rateLimitedUntil: Number.isFinite(s.rateLimitedUntil) ? Number(s.rateLimitedUntil) : 0,
      pausedUntil: Number.isFinite(s.pausedUntil) ? Number(s.pausedUntil) : 0,
      lastDenied: s.lastDenied && typeof s.lastDenied === 'object'
        ? { id: str(s.lastDenied.id), at: Number(s.lastDenied.at) || 0 }
        : null,
    }
  }

  function writeAccountState(botId, patch) {
    if (!dir || !botId) return
    const next = { ...readAccountState(botId), ...(patch || {}) }
    try {
      writeJsonAtomic(accountStatePath(botId), next)
    } catch (e) {
      warnOnce('account-state-write', `accounts/${botId}/state.json write failed: ${describeError(e)}`)
    }
  }

  function recordAccountError(botId, err) {
    writeAccountState(botId, { lastError: describeError(err), lastErrorAt: Date.now() })
  }

  function clearStaleAccountError(botId) {
    const st = readAccountState(botId)
    if (st.lastError && Date.now() - st.lastErrorAt > ERROR_LINGER_MS) {
      writeAccountState(botId, { lastError: '', lastErrorAt: 0 })
    }
  }

  function clearAccountState(botId) {
    if (!dir || !botId) return
    try {
      rmSync(accountStatePath(botId), { force: true })
    } catch {
      /* best-effort */
    }
  }

  // ── DM policy (per account) ──

  const deniedLogged = new Set()

  /** Fail-closed: an empty allowlist denies everyone (logged once per account+peer). */
  function peerAllowed(botId, cfg, sender) {
    if (cfg.dmPolicy === 'open') return true
    const entries = parseAllowlist(cfg.allowedUserIds)
    if (entries.length === 0) {
      const key = `${botId}:empty:${sender.peerKey}`
      if (!deniedLogged.has(key)) {
        deniedLogged.add(key)
        console.warn(`[${SLUG}] account ${botId}: allowlist is empty and dmPolicy=allowlist — denied ${sender.peerKey}`)
        if (typeof onDenied === 'function') onDenied({ botId, peerKey: sender.peerKey, reason: 'not-allowed' })
      }
      return false
    }
    const ok = peerInAllowlist(entries, sender)
    if (!ok && !deniedLogged.has(`${botId}:${sender.peerKey}`)) {
      deniedLogged.add(`${botId}:${sender.peerKey}`)
      console.warn(`[${SLUG}] account ${botId}: peer not in allowlist — denied ${sender.peerKey}`)
      if (typeof onDenied === 'function') onDenied({ botId, peerKey: sender.peerKey, reason: 'not-allowed' })
    }
    return ok
  }

  // ── delivered ids (per account) ──
  // Inbound dispatch is fire-and-forget per peer (a long agent run must not block
  // the stream), so the in-memory window alone cannot survive a restart: the last
  // N delivered ids are persisted per account and re-seeded on boot. The dedupe
  // WINDOW keys are prefixed with the botId so the same peer/message on two
  // accounts can never collide.

  const deliveredByBot = new Map()
  const deliveredLoaded = new Set()
  const dedupe = new DedupeWindow()

  function loadDelivered(botId) {
    const id = String(botId || '')
    if (!id || deliveredLoaded.has(id)) return
    deliveredLoaded.add(id)
    if (!dir) return
    const raw = readJsonFile(accountDeliveredPath(id), { ids: [] })
    const ids = Array.isArray(raw?.ids) ? raw.ids.filter((x) => typeof x === 'string') : []
    const kept = ids.slice(-DELIVERED_MAX)
    deliveredByBot.set(id, kept)
    for (const key of kept) dedupe.isDuplicate(`id:${id}:${key}`)
  }

  function markDelivered(botId, key) {
    const id = String(botId || '')
    if (!id) return
    const list = deliveredByBot.get(id) || []
    if (list.includes(key)) return
    list.push(key)
    deliveredByBot.set(id, list.length > DELIVERED_MAX ? list.slice(-DELIVERED_MAX) : list)
    try {
      writeJsonAtomic(accountDeliveredPath(id), { ids: deliveredByBot.get(id) })
    } catch (e) {
      warnOnce('delivered-write', `accounts/${id}/delivered.json write failed: ${describeError(e)}`)
    }
  }

  /** Forgets one account's remembered inbound messages (called when it unlinks). */
  function resetDelivered(botId) {
    const id = String(botId || '')
    if (!id) return
    deliveredByBot.delete(id)
    deliveredLoaded.delete(id)
    try {
      rmSync(accountDeliveredPath(id), { force: true })
    } catch {
      /* best-effort */
    }
    // The shared window is left alone: its keys carry the botId, so a retired
    // account's ids can never suppress a different account's traffic.
  }

  /** Forgets every account's delivered ids (channel-wide reset). */
  function resetAllDelivered() {
    for (const id of [...deliveredByBot.keys()]) resetDelivered(id)
    dedupe.clear()
  }

  return {
    dataDir: dir,
    configPath,
    statePath,
    accountDir,
    accountConfigPath,
    accountStatePath,
    accountDeliveredPath,
    readConfig,
    writeConfig,
    runtimeEnv,
    readState,
    writeState,
    recordError,
    clearStaleError,
    readAccountConfig,
    writeAccountConfig,
    readAccountState,
    writeAccountState,
    recordAccountError,
    clearStaleAccountError,
    clearAccountState,
    peerAllowed,
    dedupe,
    loadDelivered,
    markDelivered,
    resetDelivered,
    resetAllDelivered,
  }
}

/** `message (op)` — the failing operation, so logs are actionable. */
export function describeError(e) {
  const base = e instanceof Error ? e.message : String(e)
  const op = e && typeof e === 'object' ? e.op : undefined
  return op && !base.includes(String(op)) ? `${base} (${op})` : base
}

/** Trims an error to one short line for a user-facing notice. */
export function truncateReason(err) {
  const s = (err instanceof Error ? err.message : String(err ?? '')).replace(/\s+/g, ' ').trim()
  return s.length > 120 ? s.slice(0, 119) + '…' : s
}

export const STORE_LIMITS = { DELIVERED_MAX, ERROR_LINGER_MS }
