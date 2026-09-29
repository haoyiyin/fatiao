// sessionmap.js — file-backed Telegram session registry (multi-bot aware).
//
// Lives under the pack dataDir (<dataRoot>/agent/plugins/telegram-channel/data). The
// backend writes; the pi-extension (same dataDir, possibly another process)
// reads. Writing is atomic (tmp + rename) so a concurrent reader never sees a
// half-written JSON file.
//
// One record per fatiao session. It carries the room identity (botId + peerKey)
// so the extension can pick the RIGHT bot's credentials and persona: two bots
// answering the same Telegram user are two different sessions and must never
// share a token.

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
 * Removes every session file belonging to one bot (or all when botId is
 * omitted). Called when a bot is deleted: its peer map belongs to a credential
 * that no longer exists, so a stale "conversations: N" must not survive. The
 * fatiao sessions themselves are untouched.
 */
export function clearAllSessions(dataDir, botId) {
  const dir = sessionsDir(dataDir)
  if (!existsSync(dir)) return 0
  let removed = 0
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json') || name.includes('.tmp')) continue
    // Without a bot filter this keeps the WeChat contract of removing EVERY
    // session file, unreadable ones included. A bot-scoped clear can only skip
    // what it cannot attribute (an unreadable record exposes no botId).
    if (botId) {
      const id = name.slice(0, -'.json'.length)
      const session = readSession(dataDir, id)
      if (!session) continue
      if (String(session.botId || '') !== String(botId)) continue
    }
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

/**
 * Deterministic fatiao session id for a room key (`<botId>|<peerKey>`).
 * The hash is what makes the mapping stable across restarts; the room key is
 * what keeps two bots apart for the same Telegram user.
 */
export function sessionIdForRoom(room) {
  const hash = createHash('sha1').update(String(room ?? ''), 'utf8').digest('hex')
  return `plugin_sess_tg_${hash.slice(0, 16)}`
}

/** Room record for a session id, or null when unknown (fail-closed routing). */
export function roomForSession(dataDir, sessionId) {
  const s = readSession(dataDir, sessionId)
  if (!s) return null
  const botId = String(s.botId || '')
  const peerKey = String(s.peerKey || '')
  if (!botId || !peerKey) return null
  return {
    botId,
    peerKey,
    chatId: String(s.chatId ?? ''),
    messageThreadId: Number(s.messageThreadId) || 0,
    chatType: String(s.chatType || 'private'),
  }
}
