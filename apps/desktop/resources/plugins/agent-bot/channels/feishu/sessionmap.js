// channels/feishu/sessionmap.js — the channel's per-chat record (ported from the
// standalone feishu pack; the sticky session ids moved to the pack core).
//
// The pack core owns routing: roomKey → sessionId (deps.sessionIdFor) and the
// reverse lookup the pi-extension reads (deps.sessionContext). What stays HERE
// is the chat-specific detail the Feishu hooks need and the core record does not
// carry: the group `@` target (`chatType` + the asker's open_id, so a group reply
// actually notifies the person who asked).
//
// Records live under this channel's own data dir:
//   <pack>/data/channels/feishu/sessions/<sessionId>.json
// Written by inbound before the run, read by hooks.js (same dataDir, possibly a
// different process/seat). Writes are atomic (tmp + rename).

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
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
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
