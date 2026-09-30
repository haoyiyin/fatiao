// telegram/outbox.js — file-backed retry queue.
//
// Telegram answers HTTP 429 / error_code 429 with parameters.retry_after when flood control
// kicks in; the pi-extension (which flushes the reply) can fail while the backend still has a
// live poll loop. Rather than dropping the message, the extension appends it to
// data/outbox.json and the backend drains the queue on every poll cycle, pacing itself and
// backing off on the next rate limit.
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

/** Appends one entry (`{kind:'text'|'file', botId, peerKey, text|path, caption?}`). */
export function enqueueOutbox(dataDir, entry) {
  // Stricter guard than the WeChat copy: a queued reply without botId/peerKey
  // could never be routed by the drain, so refuse it at enqueue instead.
  if (!entry || typeof entry !== 'object' || !entry.peerKey || !entry.botId) return 0
  const now = Date.now()
  const next = readOutbox(dataDir)
  if (next.length >= MAX_ENTRIES) {
    console.warn(`[telegram] outbox full (${MAX_ENTRIES}) — dropping the newest message instead of the oldest`)
    return next.length
  }
  next.push({ ...entry, ts: now, attempts: Number(entry.attempts) || 0 })
  writeOutbox(dataDir, next)
  return next.length
}

export const OUTBOX_LIMITS = { MAX_ENTRIES, MAX_AGE_MS }
