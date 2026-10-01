// signal/outbox.js — file-backed retry queue.
//
// signal-cli answers JSON-RPC error -5 (rate limited) or dies mid-send; the
// extension (which flushes the reply) can fail while the backend still has a
// live daemon. Rather than dropping the message, the extension appends it to
// data/outbox.json and the backend drains the queue on the next cycle, pacing
// itself and backing off on the next rate limit.
//
// Same dataDir as the rest of the pack (a sandbox root), so both seats can use
// it. Writes are atomic (tmp + rename); entries are bounded by count and age.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

// 500 entries ≈ several long replies; a full queue refuses the NEWEST entry
// (with a warning) instead of silently dropping the oldest — during a rate-limit
// window the oldest entries are the ones we have been trying hardest to deliver.
const MAX_ENTRIES = 500
const MAX_AGE_MS = 24 * 60 * 60 * 1000

function outboxFile(dataDir) {
  return join(String(dataDir), 'outbox.json')
}

/** Reads the queue (best-effort: corrupt or missing file yields []). */
export function readOutbox(dataDir) {
  const file = outboxFile(dataDir)
  if (!existsSync(file)) return []
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (!Array.isArray(parsed)) return []
    const now = Date.now()
    return parsed.filter((e) => e && typeof e === 'object' && now - Number(e.ts || 0) < MAX_AGE_MS)
  } catch {
    return []
  }
}

/** Writes the queue atomically, keeping the newest MAX_ENTRIES. */
export function writeOutbox(dataDir, entries) {
  const file = outboxFile(dataDir)
  mkdirSync(dirname(file), { recursive: true })
  const list = Array.isArray(entries) ? entries : []
  const kept = list.length > MAX_ENTRIES ? list.slice(-MAX_ENTRIES) : list
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(kept), 'utf8')
  renameSync(tmp, file)
}

/** Appends one entry (`{kind:'text'|'file', botId, peer, text|path, caption?}`).
 *
 *  `botId` is REQUIRED in practice: the shared daemon serves every account, so
 *  the drain cannot choose a sender without it. An entry without one is refused
 *  by the drain (fail-closed) rather than sent through an arbitrary account. */
export function enqueueOutbox(dataDir, entry) {
  if (!entry || typeof entry !== 'object' || !entry.peer) return 0
  const now = Date.now()
  const next = readOutbox(dataDir)
  if (next.length >= MAX_ENTRIES) {
    console.warn(`[signal] outbox full (${MAX_ENTRIES}) — dropping the newest message instead of the oldest`)
    return next.length
  }
  next.push({ ...entry, ts: now, attempts: Number(entry.attempts) || 0 })
  writeOutbox(dataDir, next)
  return next.length
}

export const OUTBOX_LIMITS = { MAX_ENTRIES, MAX_AGE_MS }
