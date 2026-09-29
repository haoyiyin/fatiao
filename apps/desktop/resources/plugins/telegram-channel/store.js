// store.js — the Telegram pack's on-disk state, behind one small object.
//
// Split out of backend.js so each file stays readable; nothing here knows about
// the poll loops. Three stores live side by side in the pack data dir:
//
//   config.json     — global settings (enabled / baseUrl / replyProgress), the
//                     only keys the host accepts for this pack
//   data/state.json — per-bot runtime facts (rate-limit cooldown, keyed by bot id)
//   data/sync.json  — one getUpdates cursor per bot: {version:1, offsets:{<botId>}}
//   data/rooms.json — /new rotation counter per room
//   data/session-ids.json — rebound session ids (see activeSessionId below)
//
// Every write is atomic (tmp + rename) because the pi-extension reads these files
// from another module instance while the backend writes them.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { sessionIdForRoom } from './sessionmap.js'

export function str(v) {
  return typeof v === 'string' ? v : ''
}

/** Bot API ids (user/chat/update) arrive as JSON numbers — keep them as strings. */
export function idStr(v) {
  return v === undefined || v === null ? '' : String(v)
}

export function numIn(v, dflt, lo, hi) {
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

/**
 * Binds one pack directory. `slugDir` is the pack root (holds config.json) and
 * `dataDir` is `<slugDir>/data` (writable by the sandbox worker too).
 */
export function createStore({ slugDir, dataDir, defaults }) {
  const configFile = join(String(slugDir), 'config.json')
  const stateFile = join(String(dataDir), 'state.json')
  const syncFile = join(String(dataDir), 'sync.json')
  const roomsFile = join(String(dataDir), 'rooms.json')
  const sessionIdsFile = join(String(dataDir), 'session-ids.json')

  const warn = (key, message) => console.warn(`[telegram] ${message} key=${key}`)

  /** Tolerant read; never throws (fresh installs have no config.json). */
  function readConfig() {
    const raw = readJsonFile(configFile, {})
    return {
      // Absent key = off: this channel LISTENS on the internet, so the explicit
      // opt-in is the default; the settings page turns it on.
      enabled: raw.enabled === true,
      baseUrl: str(raw.baseUrl) || defaults.baseUrl,
      replyProgress:
        raw.replyProgress === 'off' ? 'off' : raw.replyProgress === 'chat' ? 'chat' : 'verbose',
    }
  }

  function readMap(file) {
    const r = readJsonFile(file, {})
    return r && typeof r === 'object' && !Array.isArray(r) ? r : {}
  }

  // ── state.json (per-bot runtime facts) ──
  // Keyed by bot id: a rate limit on one bot must never park another bot's
  // outbox (shared plan §3.5 — bots are independent).

  function readBotStates() {
    const s = readJsonFile(stateFile, {})
    const bots = s && typeof s.bots === 'object' && !Array.isArray(s.bots) ? s.bots : {}
    const out = {}
    for (const [id, v] of Object.entries(bots)) {
      if (!v || typeof v !== 'object') continue
      const n = Number(v.rateLimitedUntil)
      out[id] = { rateLimitedUntil: Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0 }
    }
    return out
  }

  function readBotState(botId) {
    return readBotStates()[String(botId)] || { rateLimitedUntil: 0 }
  }

  function writeBotState(botId, patch) {
    const id = str(botId)
    if (!id) return
    const all = readBotStates()
    const next = { ...all, [id]: { ...(all[id] || {}), ...(patch || {}) } }
    try {
      writeJsonAtomic(stateFile, { version: 1, bots: next })
    } catch (e) {
      warn('state-write', `state.json write failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  // ── sync.json (one getUpdates cursor per bot) ──

  function readOffsets() {
    const s = readJsonFile(syncFile, {})
    const o = s && typeof s.offsets === 'object' && s.offsets ? s.offsets : {}
    const out = {}
    for (const [k, v] of Object.entries(o)) {
      const n = Number(v)
      if (Number.isFinite(n) && n > 0) out[k] = Math.trunc(n)
    }
    return out
  }

  function writeOffset(botId, lastUpdateId) {
    const next = readOffsets()
    const n = Number(lastUpdateId)
    if (!Number.isFinite(n) || n <= (next[botId] || 0)) return
    next[botId] = Math.trunc(n)
    try {
      writeJsonAtomic(syncFile, { version: 1, offsets: next })
    } catch (e) {
      warn('sync-write', `sync.json write failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  // ── rooms / sticky session ids ──
  // One fatiao session per (bot, chat [+topic]); `/new` rotates to the next one so
  // a fresh topic starts with a clean context while the old session stays in the
  // fatiao sidebar untouched.

  function roomIndex(botId, peerKey) {
    const n = Number(readMap(roomsFile)[`${botId}|${peerKey}`])
    return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0
  }

  /** Derived session id for the CURRENT rotation of a room. */
  function derivedSessionId(botId, peerKey) {
    const base = `${botId}|${peerKey}`
    const n = roomIndex(botId, peerKey)
    return sessionIdForRoom(n > 0 ? `${base}#${n}` : base)
  }

  /**
   * Sticky session id. `ensureSessionDir` NEVER resurrects a tombstoned id: it
   * allocates a fresh one and hands it back. Without remembering that, every later
   * message would ask for the tombstoned id again and get yet another brand-new
   * session. The rebound id is persisted per room and reused from then on.
   */
  function activeSessionId(botId, peerKey) {
    const remembered = str(readMap(sessionIdsFile)[`${botId}|${peerKey}`])
    return remembered || derivedSessionId(botId, peerKey)
  }

  function rememberSessionId(botId, peerKey, sessionId) {
    const key = `${botId}|${peerKey}`
    try {
      writeJsonAtomic(sessionIdsFile, { ...readMap(sessionIdsFile), [key]: sessionId })
    } catch (e) {
      warn('session-ids-write', `session-ids.json write failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  function forgetSessionId(botId, peerKey) {
    const key = `${botId}|${peerKey}`
    const all = readMap(sessionIdsFile)
    if (!(key in all)) return
    delete all[key]
    try {
      writeJsonAtomic(sessionIdsFile, all)
    } catch (e) {
      warn('session-ids-write', `session-ids.json write failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  /** `/new`: bump the rotation and drop the sticky id so the next room is fresh. */
  function rotateRoom(botId, peerKey) {
    const key = `${botId}|${peerKey}`
    try {
      writeJsonAtomic(roomsFile, { ...readMap(roomsFile), [key]: roomIndex(botId, peerKey) + 1 })
    } catch (e) {
      warn('rooms-write', `rooms.json write failed: ${e instanceof Error ? e.message : String(e)}`)
    }
    forgetSessionId(botId, peerKey)
    return derivedSessionId(botId, peerKey)
  }

  return {
    slugDir: String(slugDir),
    dataDir: String(dataDir),
    configFile,
    stateFile,
    syncFile,
    readConfig,
    readBotStates,
    readBotState,
    writeBotState,
    readOffsets,
    writeOffset,
    roomIndex,
    derivedSessionId,
    activeSessionId,
    rememberSessionId,
    forgetSessionId,
    rotateRoom,
  }
}
