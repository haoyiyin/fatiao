// sessionmap.js — file-backed QQ channel session registry.
//
// Copied verbatim from the WeChat channel pack (same atomic-write contract,
// same sandbox-root dataDir), with exactly two deltas:
//   1. the derived session id uses the `plugin_sess_qq_` prefix;
//   2. `sessionIdForRoom(roomKey)` hashes the MULTI-BOT room key
//      (`<botId>|<peerKey>`, shared contract §3.5) instead of a bare peer id, so
//      the same QQ user talking to two different bots gets two sessions.
//
// The room-key → id stickiness helpers at the bottom are this pack's addition:
// `ensureSessionDir` never resurrects a tombstoned id (it allocates a new one),
// and without remembering that new id every later message would ask for the dead
// id again and open yet another conversation.

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const SAFE_SESSION_ID = /^[A-Za-z0-9._-]{1,128}$/

function assertSessionId(sessionId) {
  const s = String(sessionId ?? '')
  if (!SAFE_SESSION_ID.test(s)) {
    const err = new Error(`invalid session id: ${JSON.stringify(sessionId)}`)
    err.code = 'E_INVALID_SESSION_ID'
    throw err
  }
  return s
}

function sessionsDir(dataDir) {
  return join(String(dataDir), 'sessions')
}

/** Absolute path of a session's JSON file. */
export function sessionFile(dataDir, sessionId) {
  return join(sessionsDir(dataDir), `${assertSessionId(sessionId)}.json`)
}

/** Reads a session, or null when absent / unreadable / corrupt. */
export function readSession(dataDir, sessionId) {
  const file = sessionFile(dataDir, sessionId)
  if (!existsSync(file)) return null
  try {
    const raw = readFileSync(file, 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    return parsed
  } catch {
    return null
  }
}

/** Merges `patch` into the stored session and writes atomically. */
export function writeSession(dataDir, sessionId, patch) {
  const id = assertSessionId(sessionId)
  const dir = sessionsDir(dataDir)
  mkdirSync(dir, { recursive: true })
  const prev = readSession(dataDir, id) || {}
  const next = { ...prev, ...(patch && typeof patch === 'object' ? patch : {}), sessionId: id }
  const target = join(dir, `${id}.json`)
  const tmp = `${target}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(next), 'utf8')
  renameSync(tmp, target)
  return next
}

/** Removes a session file. No-op when it does not exist. */
export function clearSession(dataDir, sessionId) {
  const file = sessionFile(dataDir, sessionId)
  if (existsSync(file)) unlinkSync(file)
}

/**
 * Removes every session file. Called on logout: the peer→session mapping and its
 * context tokens belong to a sign-in that no longer exists, so a stale
 * "conversations: N" must not survive. The fatiao sessions themselves are
 * untouched — re-pairing the same WeChat account re-derives the same session id.
 */
export function clearAllSessions(dataDir) {
  const dir = sessionsDir(dataDir)
  if (!existsSync(dir)) return 0
  let removed = 0
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json') || name.includes('.tmp')) continue
    try {
      unlinkSync(join(dir, name))
      removed++
    } catch {
      /* best-effort */
    }
  }
  return removed
}

/** Lists all sessions (best-effort; corrupt files are skipped). */
export function listSessions(dataDir) {
  const dir = sessionsDir(dataDir)
  if (!existsSync(dir)) return []
  const out = []
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json') || name.includes('.tmp')) continue
    const id = name.slice(0, -'.json'.length)
    const s = readSession(dataDir, id)
    if (s) out.push(s)
  }
  return out
}

/** Deterministic fatiao session id for a channel room key. */
export function sessionIdForRoom(roomKey) {
  const hash = createHash('sha1').update(String(roomKey ?? ''), 'utf8').digest('hex')
  return `plugin_sess_qq_${hash.slice(0, 16)}`
}

/** Peer id for a session id, or null when unknown. */
export function peerForSession(dataDir, sessionId) {
  return readSession(dataDir, sessionId)?.peerId ?? null
}

// ── room-key → live session id (sticky across tombstone rebinds) ──
// Stored in data/session-ids.json: { "<botId>|<peerKey>": "plugin_sess_qq_…" }.
// Only meaningful for rooms whose derived id was deleted in the app; the entry
// is dropped when the room rotates (a fresh /new room derives a fresh id).

function roomIdsFile(dataDir) {
  return join(String(dataDir), 'session-ids.json')
}

/** Reads the room-key → rebound-session-id map (best-effort). */
export function readRoomIds(dataDir) {
  const file = roomIdsFile(dataDir)
  if (!existsSync(file)) return {}
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** Remembers the session id a room actually talks to (atomic write). */
export function rememberRoomId(dataDir, roomKey, sessionId) {
  const file = roomIdsFile(dataDir)
  const next = { ...readRoomIds(dataDir), [String(roomKey)]: assertSessionId(sessionId) }
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(next), 'utf8')
  renameSync(tmp, file)
}

/** Forgets a remembered rebound id (called when a room rotates). */
export function forgetRoomId(dataDir, roomKey) {
  const all = readRoomIds(dataDir)
  if (!(String(roomKey) in all)) return
  delete all[String(roomKey)]
  const file = roomIdsFile(dataDir)
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(all), 'utf8')
  renameSync(tmp, file)
}

/**
 * The session id a room is actually talking to: the remembered rebound id when
 * one exists, else the deterministic id derived from the room key.
 */
export function activeSessionFor(dataDir, roomKey) {
  const remembered = readRoomIds(dataDir)[String(roomKey)]
  return typeof remembered === 'string' && remembered ? remembered : sessionIdForRoom(roomKey)
}
