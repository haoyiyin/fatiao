// store.js — the Telegram channel's on-disk state, behind one small object.
//
// Split out of index.js so each file stays readable; nothing here knows about the
// poll loops. Everything lives in the channel data dir
// (<pack>/data/channels/telegram):
//
//   config.json     — channel settings (enabled / baseUrl). NOT options.json:
//                     the pack-level config holds the gateway master switch, the
//                     channel's own switch is per-channel state (contract §"Where
//                     per-channel settings live").
//   state.json      — per-bot runtime facts (rate-limit cooldown, keyed by bot id)
//   sync.json       — one getUpdates cursor per bot: {version:1, offsets:{<botId>}}
//
// Sticky room/session ids and the `/new` rotation counter live in the pack core
// (deps.sessionIdFor / rotateRoom), backed by this channel's
// session-ids.json + rooms.json.
//
// Every write is atomic (tmp + rename) because the pi-extension reads these files
// from another module instance while the backend writes them.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export function str(v) {
  return typeof v === 'string' ? v : ''
}

/** Bot API ids (user/chat/update) arrive as JSON numbers — keep them as strings. */
export function idStr(v) {
  return v === undefined || v === null ? '' : String(v)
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
 * Binds one channel data dir. `dataDir` is everything this channel owns.
 */
export function createStore({ dataDir, defaults }) {
  const dir = String(dataDir)
  const configFile = join(dir, 'config.json')
  const stateFile = join(dir, 'state.json')
  const syncFile = join(dir, 'sync.json')

  const warn = (key, message) => console.warn(`[telegram] ${message} key=${key}`)

  /** Tolerant read; never throws (fresh installs have no config.json). */
  function readConfig() {
    const raw = readJsonFile(configFile, {})
    return {
      // v4 removed the page's master switch: absent key = on, like the qq
      // channel. A bot without a token never polls (startBot requires one), so
      // the credential itself is the opt-in.
      enabled: raw.enabled !== false,
      baseUrl: str(raw.baseUrl) || defaults.baseUrl,
    }
  }

  /** Persists the declared keys only (full replacement of this file). */
  function writeConfig(patch) {
    const next = { ...readConfig(), ...(patch && typeof patch === 'object' ? patch : {}) }
    writeJsonAtomic(configFile, { enabled: next.enabled === true, baseUrl: str(next.baseUrl) || defaults.baseUrl })
    return readConfig()
  }

  function readMap(file) {
    const r = readJsonFile(file, {})
    return r && typeof r === 'object' && !Array.isArray(r) ? r : {}
  }

  // ── state.json (per-bot runtime facts) ──
  // Keyed by bot id: a rate limit on one bot must never park another bot's
  // outbox (bots are independent).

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

  return {
    dataDir: dir,
    configFile,
    stateFile,
    syncFile,
    readConfig,
    writeConfig,
    readBotStates,
    readBotState,
    writeBotState,
    readOffsets,
    writeOffset,
    readMap,
  }
}
