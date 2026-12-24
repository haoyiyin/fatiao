// Session FTS index: lazy walk dataRoot/sessions/**/transcripts/*, parse
// JSONL/JSON messages, upsert into sessions + messages + message_fts.
// Host-owned port of the legacy memory pack sessionIndex.js.
// The DB lives in the bot's memory data dir; the session tree lives under the
// bot's session root (`sessionRootForBot`). The legacy `pi-sessions` name is
// scanned too, so history written before the rename stays searchable.

import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { join, extname, dirname, resolve } from 'node:path'
import { openMemoryDb } from './memoryDb'

function sanitizeFtsQuery(query: string): string {
  let cleaned = query
    .replace(/['"]/g, ' ')
    .replace(/[^a-zA-Z0-9\u00C0-\u024F\u4E00-\u9FFF\u3040-\u309F\u30A0-\u30FF _-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return '""'
  const words = cleaned.split(/\s+/).filter(Boolean)
  if (words.length === 0) return '""'
  return words.join(' ')
}

export interface ParsedMessage {
  role: string
  text: string
  ts?: number
}

function parseTimestamp(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value)
    if (Number.isFinite(ms)) return ms
  }
  return undefined
}

export function parseMessageLine(line: string): ParsedMessage | null {
  if (!line || !line.trim()) return null
  let obj: unknown
  try {
    obj = JSON.parse(line)
  } catch {
    return null
  }

  if (!obj || typeof obj !== 'object') return null
  const rec = obj as Record<string, unknown>

  // Real Pi SDK transcript shape:
  //   { type: 'message', message: { role, content, timestamp }, timestamp? }
  // Legacy flat ({ type:'message', role, content }) and bare ({ role, content })
  // keep working.
  let inner: Record<string, unknown> = rec
  if (rec.type === 'message' && rec.message && typeof rec.message === 'object') {
    inner = rec.message as Record<string, unknown>
  }

  if (typeof inner.role !== 'string') return null

  const role = String(inner.role ?? 'unknown').toLowerCase()
  const content = inner.content

  let text: string | null = null

  if (typeof content === 'string') {
    text = content
  } else if (Array.isArray(content)) {
    const parts: string[] = []
    for (const part of content) {
      if (typeof part === 'string') {
        parts.push(part)
      } else if (typeof part === 'object' && part !== null) {
        const p = part as Record<string, unknown>
        if (p.type === 'text' && typeof p.text === 'string') {
          parts.push(p.text)
        }
      }
    }
    text = parts.join('\n')
  }

  if (!text || !text.trim()) return null

  const ts =
    parseTimestamp(inner.ts) ??
    parseTimestamp(inner.timestamp) ??
    parseTimestamp(inner.created_at) ??
    parseTimestamp(rec.timestamp) ??
    parseTimestamp(rec.created_at) ??
    undefined

  return { role, text, ts }
}

function parseJsonFile(filePath: string): ParsedMessage[] {
  try {
    const raw = readFileSync(filePath, 'utf8')
    let data: unknown
    try {
      data = JSON.parse(raw)
    } catch {
      return []
    }

    if (Array.isArray(data)) {
      const msgs: ParsedMessage[] = []
      for (const item of data) {
        const parsed = parseMessageLine(JSON.stringify(item))
        if (parsed) msgs.push(parsed)
      }
      return msgs
    }

    const parsed = parseMessageLine(JSON.stringify(data))
    return parsed ? [parsed] : []
  } catch {
    return []
  }
}

function parseJsonlFile(filePath: string): ParsedMessage[] {
  try {
    const raw = readFileSync(filePath, 'utf8')
    const lines = raw.split(/\r?\n/)
    const msgs: ParsedMessage[] = []
    for (const line of lines) {
      const parsed = parseMessageLine(line)
      if (parsed) msgs.push(parsed)
    }
    return msgs
  } catch {
    return []
  }
}

interface TranscriptFile {
  sessionId: string
  filePath: string
  mtime: number
}

function collectTranscriptFiles(
  transcriptsDir: string,
  sessionId: string,
  results: TranscriptFile[],
): void {
  try {
    const files = readdirSync(transcriptsDir)
    for (const file of files) {
      const filePath = join(transcriptsDir, file)
      let fileSt
      try {
        fileSt = statSync(filePath)
      } catch {
        continue
      }
      if (!fileSt.isFile()) continue

      results.push({ sessionId, filePath, mtime: fileSt.mtimeMs })
    }
  } catch {
    // skip unreadable transcripts dir
  }
}

const TRANSCRIPTS_DIR = 'transcripts'
const LEGACY_TRANSCRIPTS_DIR = 'pi-sessions'

/** New name first, legacy second — a folder may still hold either (or both). */
function transcriptDirCandidates(parent: string): string[] {
  return [join(parent, TRANSCRIPTS_DIR), join(parent, LEGACY_TRANSCRIPTS_DIR)]
}

function walkSessionDirs(dataRoot: string, opts: { maxFiles?: number; maxMsgs?: number }): TranscriptFile[] {
  const sessionsDir = join(dataRoot, 'sessions')
  if (!existsSync(sessionsDir)) return []

  const maxFiles = opts.maxFiles ?? 50
  const results: TranscriptFile[] = []

  try {
    const entries = readdirSync(sessionsDir)

    // Pass 1: two-level layout — date dirs (YYYYMMDD) → session folders → transcripts/
    const dateDirPattern = /^\d{8}$/
    for (const entry of entries) {
      if (!dateDirPattern.test(entry)) continue
      const dateDir = join(sessionsDir, entry)
      let dateSt
      try {
        dateSt = statSync(dateDir)
      } catch {
        continue
      }
      if (!dateSt.isDirectory()) continue

      let sessionFolders: string[]
      try {
        sessionFolders = readdirSync(dateDir)
      } catch {
        continue
      }

      for (const folderName of sessionFolders) {
        const folderPath = join(dateDir, folderName)
        let folderSt
        try {
          folderSt = statSync(folderPath)
        } catch {
          continue
        }
        if (!folderSt.isDirectory()) continue

        const sessionId = `${entry}/${folderName}`
        for (const dir of transcriptDirCandidates(folderPath)) {
          let dirSt
          try {
            dirSt = statSync(dir)
          } catch {
            continue
          }
          if (!dirSt.isDirectory()) continue
          collectTranscriptFiles(dir, sessionId, results)
        }
      }
    }

    // Pass 2: legacy one-level layout — only entries that didn't match YYYYMMDD
    for (const entry of entries) {
      if (dateDirPattern.test(entry)) continue

      const entryPath = join(sessionsDir, entry)
      let st
      try {
        st = statSync(entryPath)
      } catch {
        continue
      }
      if (!st.isDirectory()) continue

      for (const dir of transcriptDirCandidates(entryPath)) {
        let dirSt
        try {
          dirSt = statSync(dir)
        } catch {
          continue
        }
        if (!dirSt.isDirectory()) continue
        collectTranscriptFiles(dir, entry, results)
      }
    }
  } catch {
    // Directory walk failed — no sessions indexed
  }

  // Never drop recent transcripts just because an older folder sorted first.
  results.sort((a, b) => b.mtime - a.mtime)
  return results.slice(0, maxFiles)
}

interface SessionsFingerprint {
  maxMtime: number
  dirCount: number
}

let _lastFingerprint: SessionsFingerprint | null = null
const _lastFingerprints = new Map<string, SessionsFingerprint>()
let _indexing: unknown = null

function fingerprintKey(dataRoot: string, dir: string): string {
  return `${resolve(dataRoot)}\0${resolve(dir)}`
}

function getLastFingerprint(dataRoot: string, dir: string): SessionsFingerprint | null {
  const key = fingerprintKey(dataRoot, dir)
  return _lastFingerprints.get(key) ?? null
}

function setLastFingerprint(dataRoot: string, dir: string, fp: SessionsFingerprint): void {
  const key = fingerprintKey(dataRoot, dir)
  // Refresh insertion order for simple LRU eviction.
  _lastFingerprints.delete(key)
  _lastFingerprints.set(key, fp)
  while (_lastFingerprints.size > 128) {
    const oldest = _lastFingerprints.keys().next().value
    if (typeof oldest !== 'string') break
    _lastFingerprints.delete(oldest)
  }
  _lastFingerprint = fp
}

function computeSessionsFingerprint(dataRoot: string, maxFiles: number): SessionsFingerprint | null {
  const sessionsDir = join(dataRoot, 'sessions')
  if (!existsSync(sessionsDir)) return null

  let maxMtime = 0
  let dirCount = 0

  try {
    let sessionsSt
    try {
      sessionsSt = statSync(sessionsDir)
    } catch {
      return null
    }
    if (sessionsSt.mtimeMs > maxMtime) maxMtime = sessionsSt.mtimeMs

    const entries = readdirSync(sessionsDir)
    const dateDirPattern = /^\d{8}$/

    for (const entry of entries) {
      if (dirCount >= maxFiles) break

      const entryPath = join(sessionsDir, entry)
      let entrySt
      try {
        entrySt = statSync(entryPath)
      } catch {
        continue
      }
      if (!entrySt.isDirectory()) continue
      if (entrySt.mtimeMs > maxMtime) maxMtime = entrySt.mtimeMs

      if (dateDirPattern.test(entry)) {
        let sessionFolders: string[]
        try {
          sessionFolders = readdirSync(entryPath)
        } catch {
          continue
        }
        for (const folderName of sessionFolders) {
          if (dirCount >= maxFiles) break
          const folderPath = join(entryPath, folderName)
          let folderSt
          try {
            folderSt = statSync(folderPath)
          } catch {
            continue
          }
          if (!folderSt.isDirectory()) continue
          if (folderSt.mtimeMs > maxMtime) maxMtime = folderSt.mtimeMs

          const candidates = transcriptDirCandidates(folderPath)
          let found = false
          for (const dir of candidates) {
            let dirSt
            try {
              dirSt = statSync(dir)
            } catch {
              continue
            }
            if (!dirSt.isDirectory()) continue
            found = true
            if (dirSt.mtimeMs > maxMtime) maxMtime = dirSt.mtimeMs
          }
          if (!found) continue
          dirCount++
        }
      } else {
        const candidates = transcriptDirCandidates(entryPath)
        let found = false
        for (const dir of candidates) {
          let dirSt
          try {
            dirSt = statSync(dir)
          } catch {
            continue
          }
          if (!dirSt.isDirectory()) continue
          found = true
          if (dirSt.mtimeMs > maxMtime) maxMtime = dirSt.mtimeMs
        }
        if (!found) continue
        dirCount++
      }
    }
  } catch {
    return null
  }

  return { maxMtime, dirCount }
}

export interface EnsureSessionIndexOpts {
  maxFiles?: number
  maxMsgs?: number
  force?: boolean
}

export function ensureSessionIndex(dataRoot: string, dir: string, opts?: EnsureSessionIndexOpts): void {
  const maxFiles = opts?.maxFiles ?? 50
  const maxMsgs = opts?.maxMsgs ?? 5000

  if (!opts?.force) {
    const prev = getLastFingerprint(dataRoot, dir)
    if (prev) {
      const fp = computeSessionsFingerprint(dataRoot, maxFiles)
      if (fp && fp.maxMtime === prev.maxMtime && fp.dirCount === prev.dirCount) {
        return // tree unchanged
      }
    }
  }

  const db = openMemoryDb(dir)
  if (!db) return

  let totalMsgs = 0

  const sessionFiles = walkSessionDirs(dataRoot, { maxFiles, maxMsgs })

  let walkMaxMtime = 0
  let walkDirCount = 0
  const seenDirs = new Set<string>()
  const clearedSessions = new Set<string>()

  for (const { sessionId, filePath, mtime } of sessionFiles) {
    if (totalMsgs >= maxMsgs) break
    if (mtime > walkMaxMtime) walkMaxMtime = mtime

    const d = dirname(filePath)
    if (d && !seenDirs.has(d)) {
      seenDirs.add(d)
      walkDirCount++
    }

    const ext = extname(filePath).toLowerCase()

    if (!clearedSessions.has(sessionId)) {
      clearedSessions.add(sessionId)
      db.prepare('DELETE FROM messages WHERE session_id = ?').run(sessionId)
      db.prepare('DELETE FROM message_fts WHERE session_id = ?').run(sessionId)
    }

    db.prepare('INSERT OR REPLACE INTO sessions (id, path, mtime) VALUES (?, ?, ?)').run(
      sessionId,
      filePath,
      Math.floor(mtime),
    )

    let msgs: ParsedMessage[]
    if (ext === '.jsonl') {
      msgs = parseJsonlFile(filePath)
    } else if (ext === '.json') {
      msgs = parseJsonFile(filePath)
    } else {
      continue
    }

    for (const msg of msgs) {
      if (totalMsgs >= maxMsgs) break

      const ins = db.prepare('INSERT INTO messages (session_id, role, content, ts) VALUES (?, ?, ?, ?)').run(
        sessionId,
        msg.role,
        msg.text,
        msg.ts ?? null,
      )

      const msgId = Number(ins.lastInsertRowid)

      db.prepare('INSERT INTO message_fts (rowid, content, role, session_id) VALUES (?, ?, ?, ?)').run(
        msgId,
        msg.text,
        msg.role,
        sessionId,
      )

      totalMsgs++
    }
  }

  setLastFingerprint(dataRoot, dir, { maxMtime: walkMaxMtime, dirCount: walkDirCount })
}

export interface SearchSessionsOpts {
  query: string
  role?: string
  limit?: number
  snippetChars?: number
}

export interface SessionSearchRow {
  session_id: string
  session_path: string
  snippet: string
  role?: string
}

export interface SearchSessionsResult {
  ok: boolean
  results?: SessionSearchRow[]
  error?: string
}

interface RawSessionRow {
  content: string
  role?: string | null
  session_id: string
}

interface RawSessionInfo {
  path?: string
}

export function searchSessions(
  dataRoot: string,
  dir: string,
  opts: SearchSessionsOpts,
): SearchSessionsResult {
  ensureSessionIndex(dataRoot, dir)

  const db = openMemoryDb(dir)
  if (!db) return { ok: false, error: 'database unavailable' }

  try {
    const sanitized = sanitizeFtsQuery(opts.query)
    const limit = opts.limit ?? 10
    const snippetChars = opts.snippetChars ?? 1200

    const whereClauses = ['message_fts MATCH ?']
    const bindValues: unknown[] = [sanitized]

    if (opts.role) {
      whereClauses.push('message_fts.role = ?')
      bindValues.push(opts.role)
    }

    const where = whereClauses.join(' AND ')

    const rows = db.prepare(
      `SELECT content, role, session_id FROM message_fts WHERE ${where} LIMIT ?`,
    ).all(...bindValues, limit) as RawSessionRow[]

    if (rows.length === 0) {
      return { ok: true, results: [] }
    }

    const results: SessionSearchRow[] = []
    for (const row of rows) {
      const session = db.prepare('SELECT path FROM sessions WHERE id = ?').get(row.session_id) as RawSessionInfo | undefined

      const snippet = row.content.length > snippetChars ? row.content.slice(0, snippetChars) : row.content

      results.push({
        session_id: row.session_id,
        session_path: session?.path ?? '',
        snippet,
        role: row.role || undefined,
      })
    }

    return { ok: true, results }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export function isSessionIndexReady(): boolean {
  return _lastFingerprint !== null
}

export function resetSessionIndex(): void {
  _lastFingerprint = null
  _lastFingerprints.clear()
  _indexing = null
}

// ── Recent human messages (consolidation corroboration / recall) ─────────

export interface RecentHumanMessage {
  sessionId: string
  text: string
  ts: number
  dateKey: string
}

export interface ReadRecentHumanMessagesOpts {
  sinceMs?: number
  maxFiles?: number
  maxMessages?: number
}

function isAutomatedWrapperPrompt(text: string): boolean {
  const t = text.trim()
  if (!t) return true
  if (/^\[(?:cron|automation|subagent)\]/i.test(t)) return true
  if (t.includes('[OUT-OF-BAND')) return true
  if (t.includes('<external_system_instructions')) return true
  if (/^HEARTBEAT\b/i.test(t)) return true
  return false
}

function dateKeyOf(ts: number): string {
  try {
    return new Date(ts).toISOString().slice(0, 10)
  } catch {
    return '1970-01-01'
  }
}

/**
 * Read recent human (`role === 'user'`) messages from ONE bot's session root.
 * Automated wrapper prompts are filtered so consolidation/corroboration only sees
 * what the human actually said.
 */
export function readRecentHumanMessages(
  sessionRoot: string,
  opts?: ReadRecentHumanMessagesOpts,
): RecentHumanMessage[] {
  const maxFiles = opts?.maxFiles ?? 80
  const maxMessages = opts?.maxMessages ?? 200
  const sinceMs = opts?.sinceMs
  const files = walkSessionDirs(sessionRoot, { maxFiles })
  const out: Array<RecentHumanMessage & { seq: number }> = []
  let seq = 0

  for (const { sessionId, filePath, mtime } of files) {
    if (out.length >= maxMessages) break
    const ext = extname(filePath).toLowerCase()
    let msgs: ParsedMessage[]
    if (ext === '.jsonl') msgs = parseJsonlFile(filePath)
    else if (ext === '.json') msgs = parseJsonFile(filePath)
    else continue

    for (const msg of msgs) {
      if (out.length >= maxMessages) break
      if (msg.role !== 'user') continue
      if (!msg.text.trim()) continue
      if (isAutomatedWrapperPrompt(msg.text)) continue
      const ts = msg.ts ?? Math.floor(mtime)
      if (typeof sinceMs === 'number' && ts < sinceMs) continue
      out.push({ sessionId, text: msg.text, ts, dateKey: dateKeyOf(ts), seq: seq++ })
    }
  }

  out.sort((a, b) => a.ts - b.ts || a.seq - b.seq)
  return out.slice(-maxMessages).map(({ seq: _seq, ...rest }) => rest)
}
