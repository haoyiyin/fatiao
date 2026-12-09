// shared/outbox.js — single source of truth for channel outbox.
//
// Each channel gets its own closure-scoped queue state, so tests calling
// `createChannelOutbox` in one channel NEVER leak into another.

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
function readOutbox(dataDir) {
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
function writeOutbox(dataDir, entries) {
  const file = outboxFile(dataDir)
  mkdirSync(dirname(file), { recursive: true })
  const list = Array.isArray(entries) ? entries : []
  const kept = list.length > MAX_ENTRIES ? list.slice(-MAX_ENTRIES) : list
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(kept), 'utf8')
  renameSync(tmp, file)
}



/** Creates a new isolated outbox instance with its own closure-scoped state. */
export const OUTBOX_LIMITS = { MAX_ENTRIES, MAX_AGE_MS }

export function createChannelOutbox(tag, isValidEntry) {
  return {
    readOutbox(dataDir) {
      return readOutbox(dataDir)
    },
    writeOutbox(dataDir, entries) {
      writeOutbox(dataDir, entries)
    },
    enqueueOutbox(dataDir, entry) {
      if (!entry || typeof entry !== 'object' || !isValidEntry(entry)) return 0
      const now = Date.now()
      const next = readOutbox(dataDir)
      if (next.length >= MAX_ENTRIES) {
        console.warn(`[${tag}] outbox full (${MAX_ENTRIES}) — dropping the newest message instead of the oldest`)
        return next.length
      }
      next.push({ ...entry, ts: now, attempts: Number(entry.attempts) || 0 })
      writeOutbox(dataDir, next)
      return next.length
    },
    OUTBOX_LIMITS,
  }
}
