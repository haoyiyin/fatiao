// sessionmap.js — file-backed Signal session registry.
//
// Lives under the pack dataDir (<dataRoot>/agent/plugins/signal-channel/data). The
// backend writes; the pi-extension (same dataDir, possibly another process)
// reads. Writing is atomic (tmp + rename) so a concurrent reader never sees a
// half-written JSON file.

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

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

/** Deterministic fatiao session id for a Signal peer key. */
export function sessionIdForPeer(peerId) {
  const hash = createHash('sha1').update(String(peerId ?? ''), 'utf8').digest('hex')
  return `plugin_sess_signal_${hash.slice(0, 16)}`
}

/** Peer id for a session id, or null when unknown. */
export function peerForSession(dataDir, sessionId) {
  return readSession(dataDir, sessionId)?.peerId ?? null
}
