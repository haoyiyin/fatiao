// store.js — this pack's disk state: config, runtime state, rooms, sessions.
//
// Every path lives under <dataRoot>/agent/plugins/signal-channel (jail-consistent with
// the rest of the app). Writes are atomic (tmp + rename) because a sandboxed
// pi-extension may be writing data/outbox.json at the same moment.
//
// `createStore` takes the dataRoot explicitly instead of reading module state:
// the backend is reloaded (with a cache buster) on every plugin update, and the
// host re-applies setDataRoot afterwards.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { DedupeWindow, parseAllowlist, peerInAllowlist, SLUG } from './protocol.js'

export const DEFAULTS = {
  enabled: true,
  account: '',
  dmPolicy: 'allowlist',
  allowedUserIds: '',
  persona: '',
  replyProgress: 'verbose',
  chunkChars: 1800,
  chunkDelayMs: 1200,
  maxFileMB: 25,
  botAgent: '',
  javaPath: '',
  cliPath: '',
}

/** Keys this pack may write through host.call('setPluginConfig'). */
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
 * @param dataRoot  absolute dataRoot (host-provided)
 * @param hostCall  bridge host call (only `setPluginConfig` is used here)
 * @param warn      warn-once logger
 */
export function createStore({ dataRoot, hostCall, warn }) {
  const root = String(dataRoot || '')
  const warnOnce = typeof warn === 'function' ? warn : () => {}

  const slugDir = () => join(root, 'agent', 'plugins', SLUG)
  const dataDir = () => join(slugDir(), 'data')
  const configPath = () => join(slugDir(), 'config.json')
  const statePath = () => join(dataDir(), 'state.json')
  const roomsPath = () => join(dataDir(), 'rooms.json')
  const sessionIdsPath = () => join(dataDir(), 'session-ids.json')
  const deliveredPath = () => join(dataDir(), 'delivered.json')

  // ── config ──

  /** Tolerant read; never throws (a fresh install has no config.json). */
  function readConfig() {
    const raw = root ? readJsonFile(configPath(), {}) : {}
    return {
      // Absent key = enabled. The host plugin Switch is the real kill switch; the
      // pack-level flag only stops the daemon from running.
      enabled: raw.enabled !== false,
      account: str(raw.account).trim(),
      dmPolicy: raw.dmPolicy === 'open' ? 'open' : 'allowlist',
      allowedUserIds: str(raw.allowedUserIds),
      persona: str(raw.persona),
      replyProgress:
        raw.replyProgress === 'off' ? 'off' : raw.replyProgress === 'chat' ? 'chat' : DEFAULTS.replyProgress,
      chunkChars: numIn(raw.chunkChars, DEFAULTS.chunkChars, 200, 2000),
      chunkDelayMs: numIn(raw.chunkDelayMs, DEFAULTS.chunkDelayMs, 0, 60_000),
      maxFileMB: numIn(raw.maxFileMB, DEFAULTS.maxFileMB, 1, 100),
      botAgent: str(raw.botAgent),
      javaPath: str(raw.javaPath).trim(),
      cliPath: str(raw.cliPath).trim(),
    }
  }

  /** Persists only the declared keys present in `patch`. */
  async function persistConfig(patch) {
    const clean = {}
    for (const [k, v] of Object.entries(patch || {})) {
      if (CONFIG_KEYS.has(k)) clean[k] = v
    }
    if (Object.keys(clean).length === 0) return readConfig()
    await hostCall('setPluginConfig', { patch: clean })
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
    const s = root ? readJsonFile(statePath(), {}) : {}
    return {
      pair: s.pair && typeof s.pair === 'object' ? s.pair : null,
      progress: s.progress && typeof s.progress === 'object' ? s.progress : null,
      lastError: str(s.lastError),
      lastErrorAt: Number.isFinite(s.lastErrorAt) ? Number(s.lastErrorAt) : 0,
      lastInboundAt: Number.isFinite(s.lastInboundAt) ? Number(s.lastInboundAt) : 0,
      rateLimitedUntil: Number.isFinite(s.rateLimitedUntil) ? Number(s.rateLimitedUntil) : 0,
    }
  }

  function writeState(patch) {
    if (!root) return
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

  // ── rooms + sticky session ids ──
  // `ensureSessionDir` never resurrects a tombstoned id: it allocates a fresh one
  // and hands it back. Without remembering that, every later message would ask
  // for the tombstoned id again and get yet another brand-new session.

  function readRooms() {
    const r = root ? readJsonFile(roomsPath(), {}) : {}
    return r && typeof r === 'object' && !Array.isArray(r) ? r : {}
  }

  function roomIndex(peer) {
    const n = Number(readRooms()[peer])
    return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0
  }

  /** Key that identifies one chat across `/new` rotations (session id input). */
  function roomKeyFor(peer) {
    const n = roomIndex(peer)
    return n > 0 ? `${peer}#${n}` : peer
  }

  function readResolvedIds() {
    const r = root ? readJsonFile(sessionIdsPath(), {}) : {}
    return r && typeof r === 'object' && !Array.isArray(r) ? r : {}
  }

  function rememberSessionId(roomKey, sessionId) {
    try {
      writeJsonAtomic(sessionIdsPath(), { ...readResolvedIds(), [roomKey]: sessionId })
    } catch (e) {
      warnOnce('session-ids-write', `session-ids.json write failed: ${describeError(e)}`)
    }
  }

  function forgetSessionId(roomKey) {
    const all = readResolvedIds()
    if (!(roomKey in all)) return
    delete all[roomKey]
    try {
      writeJsonAtomic(sessionIdsPath(), all)
    } catch (e) {
      warnOnce('session-ids-write', `session-ids.json write failed: ${describeError(e)}`)
    }
  }

  function rotateRoom(peer) {
    try {
      writeJsonAtomic(roomsPath(), { ...readRooms(), [peer]: roomIndex(peer) + 1 })
    } catch (e) {
      warnOnce('rooms-write', `rooms.json write failed: ${describeError(e)}`)
    }
    forgetSessionId(roomKeyFor(peer))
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
      }
      return false
    }
    const ok = peerInAllowlist(entries, sender)
    if (!ok && !deniedLogged.has(sender.peerKey)) {
      deniedLogged.add(sender.peerKey)
      console.warn(`[${SLUG}] peer not in allowlist — denied ${sender.peerKey}`)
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
    if (!root) return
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
    root,
    slugDir,
    dataDir,
    configPath,
    statePath,
    readConfig,
    persistConfig,
    runtimeEnv,
    readState,
    writeState,
    recordError,
    clearStaleError,
    roomKeyFor,
    rotateRoom,
    activeSessionId(peer) {
      const key = roomKeyFor(peer)
      return str(readResolvedIds()[key]) || null
    },
    rememberSessionId,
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
