// store.js — the QQ channel's on-disk state, behind one small object.
//
// Everything lives in the channel data dir (<pack>/data/channels/qq):
//
//   config.json     — channel settings (enabled / baseUrl). NOT options.json:
//                     the pack-level config holds the gateway master switch, the
//                     channel's own switch is per-channel state.
//   state.json      — per-bot runtime facts (lastError, lastInboundAt,
//                     lastDenied, rateLimitedUntil), keyed by bot id
//   delivered.json  — dedupe keys of already-dispatched gateway messages
//
// Sticky room/session ids and the `/new` rotation counter live in the pack core
// (deps.sessionIdFor / rotateRoom), backed by this channel's
// session-ids.json + rooms.json.
//
// Every write is atomic (tmp + rename) because the pi-extension runs in another
// module instance while the backend writes.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export function str(v) {
  return typeof v === 'string' ? v : ''
}

/** Reads a JSON object (which may be null); never throws. */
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
  const deliveredFile = join(dir, 'delivered.json')

  const warn = (key, message) => console.warn(`[qq] ${message} key=${key}`)

  /** Tolerant read; never throws (fresh installs have no config.json). */
  function readConfig() {
    const raw = readJsonFile(configFile, {})
    return {
      // Absent key keeps the channel's historical default (on): every send path
      // additionally requires a bot with credentials, and policy is fail-closed.
      enabled: raw.enabled !== false,
      baseUrl: str(raw.baseUrl) || defaults.baseUrl,
    }
  }

  /** Persists the declared keys only (full replacement of this file). */
  function writeConfig(patch) {
    const next = { ...readConfig(), ...(patch && typeof patch === 'object' ? patch : {}) }
    writeJsonAtomic(configFile, { enabled: next.enabled !== false, baseUrl: str(next.baseUrl) || defaults.baseUrl })
    return readConfig()
  }

  // ── state.json (per-bot runtime facts) ──

  function readState() {
    const s = readJsonFile(stateFile, {})
    const bots = s && typeof s.bots === 'object' && !Array.isArray(s.bots) ? s.bots : {}
    return { bots }
  }

  function botState(id) {
    const entry = readState().bots[String(id)] || {}
    return {
      lastError: str(entry.lastError),
      lastErrorAt: Number(entry.lastErrorAt) || 0,
      lastInboundAt: Number(entry.lastInboundAt) || 0,
      rateLimitedUntil: Number(entry.rateLimitedUntil) || 0,
      lastDenied: entry.lastDenied && typeof entry.lastDenied === 'object' ? entry.lastDenied : null,
    }
  }

  function patchBotState(id, patch) {
    const next = readState()
    const bots = { ...next.bots, [String(id)]: { ...(next.bots[String(id)] || {}), ...(patch || {}) } }
    try {
      writeJsonAtomic(stateFile, { version: 1, ...next, bots })
    } catch (e) {
      warn('state-write', `state.json write failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  // ── delivered.json (crash-safe dedupe) ──

  function readDeliveredIds(max) {
    const raw = readJsonFile(deliveredFile, { ids: [] })
    const ids = Array.isArray(raw?.ids) ? raw.ids.filter((x) => typeof x === 'string') : []
    return ids.slice(-max)
  }

  function writeDeliveredIds(ids) {
    try {
      writeJsonAtomic(deliveredFile, { ids })
    } catch (e) {
      warn('delivered-write', `delivered.json write failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  return {
    dataDir: dir,
    configFile,
    stateFile,
    deliveredFile,
    readConfig,
    writeConfig,
    readState,
    botState,
    patchBotState,
    readDeliveredIds,
    writeDeliveredIds,
  }
}
