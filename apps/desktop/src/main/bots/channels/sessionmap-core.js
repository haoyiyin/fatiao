// sessionmap-core.js — the host-level sticky session map + session context registry.
//
// (#251: moved here from the standalone `agents` pack, which is retired. The
// shape is unchanged on purpose — the legacy `agentId` IS the host bot id, so a
// migrated conversation keeps the exact roomKey and session id it always had.)
//
// Every conversation in every channel gets ONE fatiao session, keyed by a
// roomKey that embeds the owning host bot:
//
//   roomKey = <hostBotId>|<channel>|<accountId>|<peerKey>
//
// The bot id is part of the key on purpose: two bots driving two accounts of the
// same channel never share a conversation, and re-binding an account to another
// bot starts that bot's own session instead of inheriting the old one.
//
// NAMING (frozen, because five adapters and the persisted stores depend on it):
//   * a context record's `agentId` is the HOST BOT id (bots.json);
//   * a context record's `botId`    is the CHANNEL ACCOUNT id (channels/<id>/bots.json).
//   `roomKeyFor(botId, channel, accountId, peerKey)` and `deps.resolveAgentForBot`
//   keep the pack-era names so the adapters stay byte-identical.
//
// Two stores, both plain JSON, both atomic (tmp + rename) because the backend
// (main seat) writes them while the extension (both seats) reads them:
//
//   <stickyDir>/session-ids.json  { "<roomKey>": "<sessionId>" }  remembered ids
//   <stickyDir>/rooms.json        { "<roomKey>": <rotation n> }    `/new` counter
//
// Sticky memory exists because `ensureSessionDir` never resurrects a tombstoned
// session: it allocates a fresh id and hands it back. Remembering the rebound id
// is what stops every later message from spawning yet another conversation.
//
// The session CONTEXT registry (<channelsRoot>/sessions.json) is the reverse
// lookup the reply path needs: sessionId → { agentId, channel, botId, peerKey, … }.
// A session without a record is not a channel session: every hook drops it.

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const SAFE_SESSION_ID = /^[A-Za-z0-9._-]{1,128}$/
/** Cap on remembered session contexts (LRU by lastInboundAt). */
export const SESSION_CONTEXT_MAX = 2000

function str(v) {
  return typeof v === 'string' ? v : ''
}

export function readJsonMap(file) {
  try {
    if (!existsSync(file)) return {}
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  } catch {
    return {}
  }
}

export function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  renameSync(tmp, file)
}

/**
 * `<hostBotId>|<channel>|<accountId>|<peerKey>` — the only place the shape is built.
 * Positional and byte-compatible with the retired pack's `roomKeyFor(agentId, channel, botId, peerKey)`.
 */
export function roomKeyFor(botId, channel, accountId, peerKey) {
  return [str(botId), str(channel), str(accountId), str(peerKey)].join('|')
}

/** Deterministic session id for a room key (stable across restarts). */
export function newSessionId(roomKey) {
  const hash = createHash('sha1').update(String(roomKey ?? ''), 'utf8').digest('hex')
  return `plugin_sess_bot_${hash.slice(0, 16)}`
}

export function isSessionId(value) {
  return SAFE_SESSION_ID.test(str(value))
}

/**
 * File-backed sticky map for one directory. Channels use their own directory
 * (data/channels/<channel>/) so an operator can delete one channel's mapping
 * without touching the others; the pack-level default lives in the pack data dir.
 *
 * Rotation is per roomKey: `/new` bumps `rooms.json` and forgets the sticky id,
 * so the next message derives a FRESH session while the old one stays in the
 * task list. Remembered ids survive rotation-by-rebind (the tombstone case).
 */
export function createStickyStore({ sessionIdsFile, roomsFile }) {
  const idsFile = String(sessionIdsFile)
  const rotFile = String(roomsFile)

  function rotation(roomKey) {
    const n = Number(readJsonMap(rotFile)[str(roomKey)])
    return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0
  }

  function derived(roomKey) {
    const key = str(roomKey)
    const n = rotation(key)
    return newSessionId(n > 0 ? `${key}#${n}` : key)
  }

  function sessionId(roomKey) {
    const key = str(roomKey)
    const remembered = str(readJsonMap(idsFile)[key])
    return isSessionId(remembered) ? remembered : derived(key)
  }

  function remember(roomKey, sessionIdValue) {
    const key = str(roomKey)
    const sid = str(sessionIdValue)
    if (!key || !isSessionId(sid)) return
    writeJsonAtomic(idsFile, { ...readJsonMap(idsFile), [key]: sid })
  }

  function forget(roomKey) {
    const key = str(roomKey)
    const all = readJsonMap(idsFile)
    if (!(key in all)) return
    delete all[key]
    writeJsonAtomic(idsFile, all)
  }

  /** `/new`: bump the rotation, forget the sticky id, return the new session id. */
  function rotate(roomKey) {
    const key = str(roomKey)
    writeJsonAtomic(rotFile, { ...readJsonMap(rotFile), [key]: rotation(key) + 1 })
    forget(key)
    return derived(key)
  }

  return { sessionId, derived, remember, forget, rotate, rotation }
}

// ── session context registry (data/sessions.json) ──

function contextsFile(dataDir) {
  return join(String(dataDir), 'sessions.json')
}

function readContextsDoc(dataDir) {
  try {
    const raw = existsSync(contextsFile(dataDir)) ? JSON.parse(readFileSync(contextsFile(dataDir), 'utf8')) : null
    const sessions = raw && typeof raw.sessions === 'object' && !Array.isArray(raw.sessions) ? raw.sessions : {}
    return sessions
  } catch {
    return {}
  }
}

/** Session context for one session id, or null (fail-closed routing). */
export function readSessionContext(dataDir, sessionId) {
  const sid = str(sessionId)
  if (!isSessionId(sid)) return null
  const rec = readContextsDoc(dataDir)[sid]
  if (!rec || typeof rec !== 'object') return null
  if (!str(rec.channel) || !str(rec.botId) || !str(rec.agentId)) return null
  return { ...rec, sessionId: sid }
}

/**
 * Every context record that passes the SAME validity filter as
 * `readSessionContext` (safe session id + channel + botId + agentId), each
 * carrying its own `sessionId`. Backfill walks this instead of the host's
 * `sessions/index.json`: the pack registry survives seat restarts and holds the
 * routing fields (channel/botId/agentId) the title needs.
 * Order: `lastInboundAt` ascending (oldest first) — stable, not load-bearing.
 */
export function listSessionContexts(dataDir) {
  const out = []
  for (const [sid, rec] of Object.entries(readContextsDoc(dataDir))) {
    if (!isSessionId(sid) || !rec || typeof rec !== 'object') continue
    if (!str(rec.channel) || !str(rec.botId) || !str(rec.agentId)) continue
    out.push({ ...rec, sessionId: sid })
  }
  out.sort((a, b) => (Number(a.lastInboundAt) || 0) - (Number(b.lastInboundAt) || 0))
  return out
}

/** Writes/updates one session's context record (written BEFORE the run). */
export function rememberSessionContext(dataDir, record) {
  const sid = str(record?.sessionId)
  if (!isSessionId(sid)) throw new Error(`invalid session id: ${JSON.stringify(record?.sessionId)}`)
  const prev = readContextsDoc(dataDir)
  const next = {
    ...prev,
    [sid]: {
      sessionId: sid,
      roomKey: str(record.roomKey),
      agentId: str(record.agentId),
      channel: str(record.channel),
      botId: str(record.botId),
      peerKey: str(record.peerKey),
      chatId: str(record.chatId),
      messageThreadId: Number(record.messageThreadId) || 0,
      chatType: str(record.chatType),
      lastInboundAt: Number(record.lastInboundAt) || Date.now(),
    },
  }
  const entries = Object.entries(next)
  if (entries.length > SESSION_CONTEXT_MAX) {
    entries.sort((a, b) => (Number(b[1]?.lastInboundAt) || 0) - (Number(a[1]?.lastInboundAt) || 0))
    const kept = Object.fromEntries(entries.slice(0, SESSION_CONTEXT_MAX))
    writeJsonAtomic(contextsFile(dataDir), { version: 1, sessions: kept })
    return kept[sid]
  }
  writeJsonAtomic(contextsFile(dataDir), { version: 1, sessions: next })
  return next[sid]
}

/** Counts context records for one channel (optionally one bot) — status page. */
export function countSessionContextsFor(dataDir, { channel, botId } = {}) {
  const all = readContextsDoc(dataDir)
  let n = 0
  for (const rec of Object.values(all)) {
    if (!rec || typeof rec !== 'object') continue
    if (channel && str(rec.channel) !== String(channel)) continue
    if (botId && str(rec.botId) !== String(botId)) continue
    n++
  }
  return n
}

/** Drops every context record belonging to one channel (bot deleted). */
export function clearSessionContextsFor(dataDir, { channel, botId } = {}) {
  const all = readContextsDoc(dataDir)
  const next = {}
  let removed = 0
  for (const [sid, rec] of Object.entries(all)) {
    const matchChannel = !channel || str(rec?.channel) === String(channel)
    const matchBot = !botId || str(rec?.botId) === String(botId)
    if (matchChannel && matchBot) {
      removed++
      continue
    }
    next[sid] = rec
  }
  if (removed > 0) writeJsonAtomic(contextsFile(dataDir), { version: 1, sessions: next })
  return removed
}
