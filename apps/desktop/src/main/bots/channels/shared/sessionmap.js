// shared/sessionmap.js — unified session record interface for feishu/qq/wechat.
// All exported functions match exact semantics from each channel's original file.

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
 * Removes session records for one bot (its credentials/chat bindings are gone).
 * The fatiao sessions themselves are untouched — the conversations stay in the
 * task list.
 */
export function clearSessionsForBot(dataDir, botId) {
  let removed = 0
  for (const session of listSessions(dataDir)) {
    if (session.botId !== botId) continue
    try {
      clearSession(dataDir, session.sessionId)
      removed++
    } catch {
      /* best-effort */
    }
  }
  return removed
}

/** Lists all session records (best-effort; corrupt files are skipped). */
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

/**
 * Removes every session file. Called on logout: the peer→session mapping and its
 * context tokens belong to a sign-in that no longer exists. The fatiao sessions
 * themselves are untouched.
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
