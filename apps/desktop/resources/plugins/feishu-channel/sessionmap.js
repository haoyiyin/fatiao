// feishu/sessionmap.js — file-backed session registry (copied from the WeChat
// pack; only the id prefix and the pack name in comments changed).
//
// Lives under the pack dataDir (<dataRoot>/agent/plugins/feishu-channel/data). The
// backend writes; the pi-extension (same dataDir, possibly another process)
// reads. Writing is atomic (tmp + rename) so a concurrent reader never sees a
// half-written JSON file.
//
// Records are written by the backend and carry `{botId, peerId, chatId,
// chatType, lastSenderOpenId, lastInboundAt}` — the extension resolves "which
// bot answers this session" from `botId`, which is why the key must include it:
// the same chat under two bots is two conversations.

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { DEFAULT_BRAND, normalizeBrand } from './brands.js'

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
 * task list; re-adding the same app re-derives the same session id.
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
 * Deterministic fatiao session id for a room key (`<botId>|<peerKey>`).
 * The bot id is part of the hash, so the same chat under two apps is two
 * independent conversations. The PREFIX is per brand so a Feishu room and a
 * Lark room of the same pack stay distinguishable in the task list; existing
 * rooms keep their history because their id was derived when the pack was
 * live and is remembered in session-ids.json.
 * Name kept as `sessionIdForPeer` from the WeChat copy so the copied call sites
 * and tests stay aligned; the argument is a room key, not a bare peer id.
 */
export function sessionIdForPeer(roomKey, brand = DEFAULT_BRAND) {
  const hash = createHash('sha1').update(String(roomKey ?? ''), 'utf8').digest('hex')
  return `plugin_sess_${normalizeBrand(brand)}_${hash.slice(0, 16)}`
}

/** The room key a session id belongs to, or null when unknown. */
export function peerForSession(dataDir, sessionId) {
  const session = readSession(dataDir, sessionId)
  if (!session) return null
  if (typeof session.roomKey === 'string' && session.roomKey) return session.roomKey
  if (typeof session.botId === 'string' && typeof session.peerId === 'string') {
    return `${session.botId}|${session.peerId}`
  }
  return null
}
