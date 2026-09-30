// store.js — this channel's disk state, all of it inside the channel data dir
// (<pack>/data/channels/signal, i.e. deps.dataDir('signal')).
//
//   config.json     — channel settings (enabled / account / dmPolicy / …).
//                     NOT options.json: the pack's options hold the gateway
//                     master switch; the channel's own switch is per-channel
//                     state (CONTRACT.md §"Where per-channel settings live").
//   state.json      — pairing info, download progress, last error, rate limit.
//   delivered.json  — the last N handled inbound envelope ids (restart dedupe).
//
// Persona and 过程消息 used to live here — they now belong to the AGENT record
// (bindings → agent) and are read by the pack's pi-extension.
//
// Sticky session ids and the `/new` rotation counter are owned by the pack core
// (deps.sessionIdFor / rotateRoom, backed by this channel's session-ids.json +
// rooms.json) — nothing here builds session keys.
//
// Every write is atomic (tmp + rename) because the pack's pi-extension may run
// in another process while this store writes.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { DedupeWindow, parseAllowlist, peerInAllowlist, SLUG } from './protocol.js'

export const DEFAULTS = {
  // Explicit opt-in: this channel links a messaging account and spawns a JVM.
  enabled: false,
  account: '',
  dmPolicy: 'allowlist',
  allowedUserIds: '',
  chunkChars: 1800,
  chunkDelayMs: 1200,
  maxFileMB: 25,
  javaPath: '',
  cliPath: '',
}

/** Keys this channel's config.json may carry. */
export const CONFIG_KEYS = new Set(Object.keys(DEFAULTS))

/** Keep a stale error visible for a moment even after a good cycle. */
const ERROR_LINGER_MS = 60_000
const DELIVERED_MAX = 500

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
 */
export function createStore({ dataDir, warn, onDenied } = {}) {
  const dir = String(dataDir || '')
  const warnOnce = typeof warn === 'function' ? warn : () => {}

  const configPath = () => join(dir, 'config.json')
  const statePath = () => join(dir, 'state.json')
  const deliveredPath = () => join(dir, 'delivered.json')

  // ── config ──

  /** Tolerant read; never throws (a fresh install has no config.json). */
  function readConfig() {
    const raw = dir ? readJsonFile(configPath(), {}) : {}
    return {
      enabled: raw.enabled === true,
      account: str(raw.account).trim(),
      dmPolicy: raw.dmPolicy === 'open' ? 'open' : 'allowlist',
      allowedUserIds: str(raw.allowedUserIds),
      chunkChars: numIn(raw.chunkChars, DEFAULTS.chunkChars, 200, 2000),
      chunkDelayMs: numIn(raw.chunkDelayMs, DEFAULTS.chunkDelayMs, 0, 60_000),
      maxFileMB: numIn(raw.maxFileMB, DEFAULTS.maxFileMB, 1, 100),
      javaPath: str(raw.javaPath).trim(),
      cliPath: str(raw.cliPath).trim(),
    }
  }

  /** Persists only the declared keys present in `patch` (full replacement). */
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

  // ── state.json ──

  function readState() {
    const s = dir ? readJsonFile(statePath(), {}) : {}
    return {
      pair: s.pair && typeof s.pair === 'object' ? s.pair : null,
      progress: s.progress && typeof s.progress === 'object' ? s.progress : null,
      lastError: str(s.lastError),
      lastErrorAt: Number.isFinite(s.lastErrorAt) ? Number(s.lastErrorAt) : 0,
      lastInboundAt: Number.isFinite(s.lastInboundAt) ? Number(s.lastInboundAt) : 0,
      rateLimitedUntil: Number.isFinite(s.rateLimitedUntil) ? Number(s.rateLimitedUntil) : 0,
      // The last sender the allowlist turned away (the page offers 「允许 TA」);
      // readState whitelists keys, so a new field must be named here or it is
      // silently dropped on every read.
      lastDenied: s.lastDenied && typeof s.lastDenied === 'object' ? { id: str(s.lastDenied.id), at: Number(s.lastDenied.at) || 0 } : null,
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

  // ── DM policy ──

  const deniedLogged = new Set()

  /** Fail-closed: an empty allowlist denies everyone (logged once per peer). */
  function peerAllowed(cfg, sender) {
    if (cfg.dmPolicy === 'open') return true
    const entries = parseAllowlist(cfg.allowedUserIds)
    if (entries.length === 0) {
      const key = `empty:${sender.peerKey}`
      if (!deniedLogged.has(key)) {
        deniedLogged.add(key)
        console.warn(`[${SLUG}] allowlist is empty and dmPolicy=allowlist — denied ${sender.peerKey}`)
        // An empty allowlist is fail-closed; the page needs the sender so it can
        // offer 「允许 TA」 instead of leaving the user with a mute bot.
        if (typeof onDenied === 'function') onDenied({ peerKey: sender.peerKey, reason: 'not-allowed' })
      }
      return false
    }
    const ok = peerInAllowlist(entries, sender)
    if (!ok && !deniedLogged.has(sender.peerKey)) {
      deniedLogged.add(sender.peerKey)
      console.warn(`[${SLUG}] peer not in allowlist — denied ${sender.peerKey}`)
      if (typeof onDenied === 'function') onDenied({ peerKey: sender.peerKey, reason: 'not-allowed' })
    }
    return ok
  }

  // ── delivered ids ──
  // Inbound dispatch is fire-and-forget per peer (a long agent run must not block
  // the stream), so the in-memory window alone cannot survive a restart: the last
  // N delivered ids are persisted and re-seeded on boot.

  let deliveredIds = []
  let deliveredLoaded = false
  const dedupe = new DedupeWindow()

  function loadDelivered() {
    if (deliveredLoaded) return
    deliveredLoaded = true
    if (!dir) return
    const raw = readJsonFile(deliveredPath(), { ids: [] })
    const ids = Array.isArray(raw?.ids) ? raw.ids.filter((x) => typeof x === 'string') : []
    deliveredIds = ids.slice(-DELIVERED_MAX)
    for (const key of deliveredIds) dedupe.isDuplicate(`id:${key}`)
  }

  function markDelivered(key) {
    if (deliveredIds.includes(key)) return
    deliveredIds.push(key)
    if (deliveredIds.length > DELIVERED_MAX) deliveredIds = deliveredIds.slice(-DELIVERED_MAX)
    try {
      writeJsonAtomic(deliveredPath(), { ids: deliveredIds })
    } catch (e) {
      warnOnce('delivered-write', `delivered.json write failed: ${describeError(e)}`)
    }
  }

  /** Forgets every remembered inbound message (called when the account unlinks). */
  function resetDelivered() {
    deliveredIds = []
    deliveredLoaded = false
    dedupe.clear()
  }

  return {
    dataDir: dir,
    configPath,
    statePath,
    readConfig,
    writeConfig,
    runtimeEnv,
    readState,
    writeState,
    recordError,
    clearStaleError,
    peerAllowed,
    dedupe,
    loadDelivered,
    markDelivered,
    resetDelivered,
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
