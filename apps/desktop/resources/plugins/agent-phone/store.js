// phone/store.js — the local record book (<dataDir>/log.json): every SMS and every call.
//
// Why a local book at all: the upstream account has no per-number conversation view we
// can trust for "what arrived while the app was closed", the UI needs a stable list to
// render, and `wait-code` must be able to look at something. Records are keyed by the
// upstream id so a poll cannot double-insert the same message.
//
// Bounded on purpose: MAX_RECORDS newest rows survive, plus a keep-days prune on boot,
// so a long-lived install cannot grow this file without bound.

import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic } from './numbers.js'

export const MAX_RECORDS = 2000

export function logFile(dataRoot) {
  return dataRoot ? join(dataRoot, 'agent', 'plugins', 'agent-phone', 'data', 'log.json') : null
}

export function recordingsDir(dataRoot) {
  return dataRoot ? join(dataRoot, 'agent', 'plugins', 'agent-phone', 'data', 'recordings') : null
}

/** Statuses that will never change again — polling skips these. */
export const TERMINAL_SMS = new Set(['delivered', 'undelivered', 'failed', 'canceled'])
export const TERMINAL_CALL = new Set(['completed', 'busy', 'failed', 'no-answer', 'canceled'])

export function emptyLog() {
  return { records: [], nextNum: 1, lastPollAt: 0 }
}

export function readLog(dataRoot) {
  const file = logFile(dataRoot)
  if (!file || !existsSync(file)) return emptyLog()
  try {
    const raw = JSON.parse(readFileSync(file, 'utf-8'))
    const records = Array.isArray(raw?.records) ? raw.records.filter((r) => r && typeof r === 'object') : []
    return {
      records,
      nextNum: Number.isFinite(raw?.nextNum) && raw.nextNum > 0 ? Math.floor(raw.nextNum) : records.length + 1,
      lastPollAt: Number.isFinite(raw?.lastPollAt) ? raw.lastPollAt : 0,
    }
  } catch {
    return emptyLog()
  }
}

function persist(dataRoot, log) {
  const records = log.records.slice(-MAX_RECORDS)
  writeJsonAtomic(logFile(dataRoot), { records, nextNum: log.nextNum, lastPollAt: log.lastPollAt })
}

export function setLastPollAt(dataRoot, ts) {
  const log = readLog(dataRoot)
  log.lastPollAt = ts
  persist(dataRoot, log)
}

export function getLastPollAt(dataRoot) {
  return readLog(dataRoot).lastPollAt
}

/**
 * Insert a record, or fold the new facts into the row that carries the same upstream id
 * (a status update must not create a second visible message).
 */
export function upsertRecord(dataRoot, row) {
  const log = readLog(dataRoot)
  const sid = row.sid ? String(row.sid) : ''
  if (sid) {
    const idx = log.records.findIndex((r) => r.sid === sid && r.kind === row.kind)
    if (idx >= 0) {
      const merged = { ...log.records[idx], ...row, id: log.records[idx].id, updatedAt: Date.now() }
      log.records[idx] = merged
      persist(dataRoot, log)
      return { record: merged, inserted: false }
    }
  }
  const record = {
    id: `r${log.nextNum}`,
    kind: row.kind,
    numberId: row.numberId ?? '',
    ourNumber: row.ourNumber ?? '',
    peer: row.peer ?? '',
    direction: row.direction === 'in' ? 'in' : 'out',
    text: typeof row.text === 'string' ? row.text : '',
    sid,
    status: row.status ?? 'queued',
    errorCode: row.errorCode ?? null,
    // Raw upstream text (a legacy record's already-localized text is kept as-is so the old
    // book still renders — it is never re-translated, only shown).
    errorRaw: row.errorRaw ?? row.errorMessage ?? '',
    price: row.price ?? null,
    segments: row.segments ?? null,
    durationSeconds: row.durationSeconds ?? null,
    recordingSid: row.recordingSid ?? '',
    createdAt: row.createdAt ?? Date.now(),
    updatedAt: Date.now(),
    read: row.read === undefined ? row.direction === 'out' : !!row.read,
  }
  log.records.push(record)
  log.nextNum += 1
  persist(dataRoot, log)
  return { record, inserted: true }
}

export function updateRecordBySid(dataRoot, kind, sid, patch) {
  const log = readLog(dataRoot)
  const idx = log.records.findIndex((r) => r.kind === kind && r.sid === String(sid ?? ''))
  if (idx < 0) return null
  log.records[idx] = { ...log.records[idx], ...patch, updatedAt: Date.now() }
  persist(dataRoot, log)
  return log.records[idx]
}

export function findRecordBySid(dataRoot, kind, sid) {
  return readLog(dataRoot).records.find((r) => r.kind === kind && r.sid === String(sid ?? '')) ?? null
}

/** Records still waiting on the upstream: what the poll tick refreshes. */
export function pendingRecords(dataRoot, kind, nowMs = Date.now(), maxAgeMs = 6 * 60 * 60 * 1000) {
  const terminal = kind === 'call' ? TERMINAL_CALL : TERMINAL_SMS
  return readLog(dataRoot).records.filter(
    (r) => r.kind === kind && r.sid && !terminal.has(r.status) && nowMs - (r.createdAt || 0) < maxAgeMs,
  )
}

export function listRecords(dataRoot, opts = {}) {
  const { kind, numberId, direction, limit, sinceMs, onlyUnread } = opts
  let rows = readLog(dataRoot).records
  if (kind) rows = rows.filter((r) => r.kind === kind)
  if (numberId) rows = rows.filter((r) => r.numberId === numberId)
  // Callers speak the tool-schema vocabulary ('inbound'/'outbound'); rows store 'in'/'out'.
  // Accept both here so the two never drift apart again.
  const want = direction === 'inbound' ? 'in' : direction === 'outbound' ? 'out' : direction
  if (want && want !== 'all') rows = rows.filter((r) => r.direction === want)
  if (sinceMs) rows = rows.filter((r) => (r.createdAt || 0) >= sinceMs)
  if (onlyUnread) rows = rows.filter((r) => !r.read)
  const max = Math.min(Math.max(Math.round(Number(limit) || 20), 1), 100)
  return rows.slice(-max).reverse()
}

/**
 * Append a batch of records in one read + one write. A history backfill can hand over a thousand
 * rows in a single check, and upserting them one by one re-reads and rewrites the whole file each
 * time. Existing sids are skipped, so a page that overlaps what we hold is harmless.
 */
export function upsertRecords(dataRoot, rows) {
  if (!Array.isArray(rows) || !rows.length) return 0
  const log = readLog(dataRoot)
  const seen = new Set(log.records.map((r) => `${r.kind}:${r.sid}`))
  let added = 0
  for (const row of rows) {
    if (!row || !row.sid) continue
    const key = `${row.kind}:${row.sid}`
    if (seen.has(key)) continue
    seen.add(key)
    log.records.push({ id: `r${log.nextNum}`, ...row })
    log.nextNum += 1
    added += 1
  }
  if (added) persist(dataRoot, log)
  return added
}

/**
 * The oldest record we already hold — the cursor the history backfill walks backwards from.
 * `numberId` null/undefined means "across every number" (the panel's progress line).
 * Returns null when the book has nothing of that kind yet.
 */
export function oldestRecordAt(dataRoot, numberId, kind = 'sms') {
  let oldest = null
  for (const r of readLog(dataRoot).records) {
    if (kind && r.kind !== kind) continue
    if (numberId != null && r.numberId !== numberId) continue
    const at = Number(r.createdAt) || 0
    if (at && (oldest === null || at < oldest)) oldest = at
  }
  return oldest
}

/** Where each number's history walk stopped: the upstream cursor plus why it stopped. */
export function backfillFile(dataRoot) {
  return dataRoot ? join(dataRoot, 'backfill.json') : ''
}

export function readBackfillState(dataRoot) {
  const file = backfillFile(dataRoot)
  if (!file || !existsSync(file)) return {}
  try {
    const raw = JSON.parse(readFileSync(file, 'utf-8'))
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  } catch {
    return {}
  }
}

export function setBackfillState(dataRoot, numberId, patch) {
  const file = backfillFile(dataRoot)
  if (!file || !numberId) return
  const state = readBackfillState(dataRoot)
  state[numberId] = { ...(state[numberId] || {}), ...patch }
  writeJsonAtomic(file, state)
}

export function markRead(dataRoot, ids) {
  const want = new Set((ids ?? []).map(String))
  if (!want.size) return 0
  const log = readLog(dataRoot)
  let n = 0
  for (const r of log.records) {
    if (want.has(r.id) && !r.read) { r.read = true; n += 1 }
  }
  if (n) persist(dataRoot, log)
  return n
}

export function unreadInboundCount(dataRoot) {
  return readLog(dataRoot).records.filter((r) => r.kind === 'sms' && r.direction === 'in' && !r.read).length
}

/**
 * Drop records older than the configured retention and report the recording files that
 * belonged to them, so the caller (which owns the filesystem) can delete them.
 */
export function pruneRecords(dataRoot, keepDays, nowMs = Date.now()) {
  const cutoff = nowMs - Math.max(1, keepDays) * 24 * 60 * 60 * 1000
  const log = readLog(dataRoot)
  const keep = []
  const dropped = []
  for (const r of log.records) {
    if ((r.createdAt || 0) >= cutoff) keep.push(r)
    else dropped.push(r)
  }
  if (dropped.length) {
    log.records = keep
    persist(dataRoot, log)
  }
  return { dropped: dropped.length, recordings: dropped.map((r) => r.recordingSid).filter(Boolean) }
}

export function removeRecordingFile(dataRoot, recordingSid) {
  const dir = recordingsDir(dataRoot)
  if (!dir || !recordingSid) return false
  for (const ext of ['.mp3', '.wav']) {
    const file = join(dir, `${recordingSid}${ext}`)
    try {
      if (existsSync(file)) { rmSync(file); return true }
    } catch {
      /* a locked file is not worth failing a prune over */
    }
  }
  return false
}

/**
 * Delete every file under the recordings directory, returning how many files were removed.
 * A missing directory (or one we cannot list) is not an error: there is simply nothing to wipe,
 * so the count is 0. Each removal is guarded on its own — one locked file must not abort the rest.
 */
export function clearRecordings(dataRoot) {
  const dir = recordingsDir(dataRoot)
  if (!dir) return 0
  let names
  try {
    names = readdirSync(dir)
  } catch {
    return 0
  }
  let removed = 0
  for (const name of names) {
    try {
      rmSync(join(dir, name))
      removed += 1
    } catch {
      /* a locked file is not worth failing the wipe over */
    }
  }
  return removed
}

/**
 * Wipe the whole local record book: every record plus every recording on disk, and reset the
 * poll cursor (`lastPollAt`) to 0 so the next tick re-checks upstream from scratch.
 * Returns the number of records dropped and the number of recording files removed.
 */
export function clearLog(dataRoot) {
  if (!dataRoot) return { dropped: 0, recordings: 0 }
  const dropped = readLog(dataRoot).records.length
  const recordings = clearRecordings(dataRoot)
  persist(dataRoot, emptyLog())
  return { dropped, recordings }
}

/**
 * Forget the history backfill cursor file. Returns true when a file was deleted, false when
 * there was nothing to delete (no dataRoot, or no file). Never throws.
 */
export function clearBackfill(dataRoot) {
  const file = backfillFile(dataRoot)
  if (!file) return false
  try {
    if (!existsSync(file)) return false
    rmSync(file)
    return true
  } catch {
    return false
  }
}
