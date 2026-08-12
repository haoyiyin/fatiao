/**
 * Session FTS index: lazy walk dataRoot/sessions/**\/pi-sessions/*,
 * parse JSONL/JSON messages, upsert into sessions + messages + message_fts.
 *
 * First search call triggers ensureSessionIndex if needed.
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { join, basename, extname, dirname } from 'node:path'
import { openMemoryDb, getDb } from './memoryDb'

// ── Types ───────────────────────────────────────────────────────────

export interface SessionSearchOpts {
  query: string
  role?: 'user' | 'assistant'
  limit?: number
  snippetChars?: number
}

export interface SessionSearchResult {
  session_id: string
  session_path: string
  snippet: string
  role?: string
}

export interface SessionSearchResponse {
  ok: true
  results: SessionSearchResult[]
}

export interface SessionSearchError {
  ok: false
  error: string
}

interface EnsureOpts {
  maxFiles?: number
  maxMsgs?: number
  /** Force re-index even if the sessions tree appears unchanged. */
  force?: boolean
}

// ── Index guard ────────────────────────────────────────────────────

/** Fingerprint of the sessions tree so we can detect changes without a full walk. */
interface IndexFingerprint {
  /** Max mtimeMs across sessions/ dir + date dirs + session folders + pi-sessions dirs. */
  maxMtime: number
  /** Number of pi-sessions directories found. */
  dirCount: number
}

let _lastFingerprint: IndexFingerprint | null = null
let _indexing: Promise<void> | null = null

// ── Sanitize (reuse memoryIndex export or inline) ──────────────────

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

// ── Message parsing ────────────────────────────────────────────────

interface ParsedMessage {
  role: string
  text: string
  ts?: number
}

/**
 * Extract role + text from a JSONL line.
 * Handles shapes:
 *   { type:'message', role, content: string|array }
 *   { role, content }
 *   content array with { type:'text', text } parts
 */
function parseMessageLine(line: string): ParsedMessage | null {
  if (!line || !line.trim()) return null
  let obj: Record<string, unknown>
  try {
    obj = JSON.parse(line)
  } catch {
    return null
  }

  // Unwrap { type: 'message', ... }
  let inner = obj
  if (obj.type === 'message' && typeof obj.role === 'string') {
    // inner is already good
  } else if (typeof obj.role === 'string') {
    // bare { role, content }
  } else {
    return null
  }

  const role = String(inner.role ?? 'unknown').toLowerCase()
  const content = inner.content

  let text: string | null = null

  if (typeof content === 'string') {
    text = content
  } else if (Array.isArray(content)) {
    // Content blocks: collect text parts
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

  // Extract timestamp
  let ts: number | undefined
  if (typeof inner.ts === 'number') ts = inner.ts
  else if (typeof inner.timestamp === 'number') ts = inner.timestamp
  else if (typeof inner.created_at === 'number') ts = inner.created_at

  return { role, text, ts }
}

/**
 * Parse a JSON file (array of messages or single object).
 */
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
        // Re-serialize to use existing JSONL parser
        const parsed = parseMessageLine(JSON.stringify(item))
        if (parsed) msgs.push(parsed)
      }
      return msgs
    }

    // Single object
    const parsed = parseMessageLine(JSON.stringify(data))
    return parsed ? [parsed] : []
  } catch {
    return []
  }
}

/**
 * Parse a JSONL file line by line.
 */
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

// ── Walk ────────────────────────────────────────────────────────────

/**
 * Collect files from a single pi-sessions/ directory.
 */
function collectPiSessionFiles(
  piSessionsDir: string,
  sessionId: string,
  maxFiles: number,
  results: Array<{ sessionId: string; filePath: string; mtime: number }>,
): void {
  try {
    const files = readdirSync(piSessionsDir)
    for (const file of files) {
      if (results.length >= maxFiles) return
      const filePath = join(piSessionsDir, file)
      let fileSt: ReturnType<typeof statSync>
      try {
        fileSt = statSync(filePath)
      } catch {
        continue
      }
      if (!fileSt.isFile()) continue

      results.push({
        sessionId,
        filePath,
        mtime: fileSt.mtimeMs,
      })
    }
  } catch {
    // skip unreadable pi-sessions dir
  }
}

/**
 * Walk dataRoot/sessions/<YYYYMMDD>/<folderName>/pi-sessions/*
 * (two-level layout). Falls back to legacy single-level
 * dataRoot/sessions/<entry>/pi-sessions/* if present.
 *
 * Bound by maxFiles (default 50 files) and maxMsgs (default 5000).
 */
function walkSessionDirs(
  dataRoot: string,
  opts: EnsureOpts,
): Array<{ sessionId: string; filePath: string; mtime: number }> {
  const sessionsDir = join(dataRoot, 'sessions')
  if (!existsSync(sessionsDir)) return []

  const maxFiles = opts.maxFiles ?? 50
  const results: Array<{ sessionId: string; filePath: string; mtime: number }> = []

  try {
    const entries = readdirSync(sessionsDir)

    // Pass 1: two-level layout — date dirs (YYYYMMDD) → session folders → pi-sessions/
    const dateDirPattern = /^\d{8}$/
    for (const entry of entries) {
      if (results.length >= maxFiles) break

      if (!dateDirPattern.test(entry)) continue
      const dateDir = join(sessionsDir, entry)
      let dateSt: ReturnType<typeof statSync>
      try {
        dateSt = statSync(dateDir)
      } catch {
        continue
      }
      if (!dateSt.isDirectory()) continue

      // Walk session folders inside the date dir
      let sessionFolders: string[]
      try {
        sessionFolders = readdirSync(dateDir)
      } catch {
        continue
      }

      for (const folderName of sessionFolders) {
        if (results.length >= maxFiles) break
        const folderPath = join(dateDir, folderName)
        let folderSt: ReturnType<typeof statSync>
        try {
          folderSt = statSync(folderPath)
        } catch {
          continue
        }
        if (!folderSt.isDirectory()) continue

        const piSessionsDir = join(folderPath, 'pi-sessions')
        if (!existsSync(piSessionsDir)) continue

        let piSt: ReturnType<typeof statSync>
        try {
          piSt = statSync(piSessionsDir)
        } catch {
          continue
        }
        if (!piSt.isDirectory()) continue

        // Compound sessionId: dateDir/folderName to avoid collisions across dates
        const sessionId = `${entry}/${folderName}`
        collectPiSessionFiles(piSessionsDir, sessionId, maxFiles, results)
      }
    }

    // Pass 2: legacy one-level layout — only consider entries that didn't match YYYYMMDD
    for (const entry of entries) {
      if (results.length >= maxFiles) break

      if (dateDirPattern.test(entry)) continue // already handled in pass 1

      const entryPath = join(sessionsDir, entry)
      let st: ReturnType<typeof statSync>
      try {
        st = statSync(entryPath)
      } catch {
        continue
      }
      if (!st.isDirectory()) continue

      const piSessionsDir = join(entryPath, 'pi-sessions')
      if (!existsSync(piSessionsDir)) continue

      let piSt: ReturnType<typeof statSync>
      try {
        piSt = statSync(piSessionsDir)
      } catch {
        continue
      }
      if (!piSt.isDirectory()) continue

      const sessionId = entry
      collectPiSessionFiles(piSessionsDir, sessionId, maxFiles, results)
    }
  } catch {
    // Directory walk failed — no sessions indexed
  }

  return results
}

// ── Index ──────────────────────────────────────────────────────────

// ── Fingerprint (lightweight directory-only scan) ─────────────────

/**
 * Lightweight pre-scan: stat only directories (no file reads) to detect
 * whether the sessions tree has changed since the last full index.
 *
 * Mirrors the two-level layout in walkSessionDirs but stops at the
 * pi-sessions directory level — never opens individual message files.
 */
function computeSessionsFingerprint(
  dataRoot: string,
  maxFiles: number,
): IndexFingerprint | null {
  const sessionsDir = join(dataRoot, 'sessions')
  if (!existsSync(sessionsDir)) return null

  let maxMtime = 0
  let dirCount = 0

  try {
    let sessionsSt: ReturnType<typeof statSync>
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
      let entrySt: ReturnType<typeof statSync>
      try {
        entrySt = statSync(entryPath)
      } catch {
        continue
      }
      if (!entrySt.isDirectory()) continue
      if (entrySt.mtimeMs > maxMtime) maxMtime = entrySt.mtimeMs

      if (dateDirPattern.test(entry)) {
        // Two-level: YYYYMMDD → session folders → pi-sessions/
        let sessionFolders: string[]
        try {
          sessionFolders = readdirSync(entryPath)
        } catch {
          continue
        }
        for (const folderName of sessionFolders) {
          if (dirCount >= maxFiles) break
          const folderPath = join(entryPath, folderName)
          let folderSt: ReturnType<typeof statSync>
          try {
            folderSt = statSync(folderPath)
          } catch {
            continue
          }
          if (!folderSt.isDirectory()) continue
          if (folderSt.mtimeMs > maxMtime) maxMtime = folderSt.mtimeMs

          const piSessionsDir = join(folderPath, 'pi-sessions')
          let piSt: ReturnType<typeof statSync>
          try {
            piSt = statSync(piSessionsDir)
          } catch {
            continue
          }
          if (!piSt.isDirectory()) continue
          if (piSt.mtimeMs > maxMtime) maxMtime = piSt.mtimeMs
          dirCount++
        }
      } else {
        // Legacy one-level: entry/pi-sessions/
        const piSessionsDir = join(entryPath, 'pi-sessions')
        let piSt: ReturnType<typeof statSync>
        try {
          piSt = statSync(piSessionsDir)
        } catch {
          continue
        }
        if (!piSt.isDirectory()) continue
        if (piSt.mtimeMs > maxMtime) maxMtime = piSt.mtimeMs
        dirCount++
      }
    }
  } catch {
    // walk failed — treat as changed
    return null
  }

  return { maxMtime, dirCount }
}

// ── Index ──────────────────────────────────────────────────────────

/**
 * Lazy index: walks sessions dir, parses messages, upserts.
 * Bound by maxFiles (default 50 dirs) and maxMsgs (default 5000 messages).
 *
 * Re-index policy:
 *  - On first call: always walks (no stored fingerprint).
 *  - On subsequent calls: computes a lightweight fingerprint (mtime of
 *    directory tree + pi-sessions count).  If unchanged, no-ops.
 *  - When `force: true` is passed, skips the fingerprint check and
 *    always re-walks — used by onRunEnd to pick up newly written sessions.
 */
export function ensureSessionIndex(
  dataRoot: string,
  opts?: EnsureOpts,
): void {
  const maxFiles = opts?.maxFiles ?? 50
  const maxMsgs = opts?.maxMsgs ?? 5000

  // ── fingerprint guard ────────────────────────────────────────
  if (!opts?.force && _lastFingerprint) {
    const fp = computeSessionsFingerprint(dataRoot, maxFiles)
    if (
      fp &&
      fp.maxMtime === _lastFingerprint.maxMtime &&
      fp.dirCount === _lastFingerprint.dirCount
    ) {
      return // tree unchanged
    }
  }

  const db = openMemoryDb(dataRoot)
  if (!db) return

  let totalMsgs = 0

  const sessionFiles = walkSessionDirs(dataRoot, { maxFiles, maxMsgs })

  // ── derive fingerprint from full walk results ─────────────────
  let walkMaxMtime = 0
  let walkDirCount = 0
  const seenDirs = new Set<string>()

  for (const { sessionId, filePath, mtime } of sessionFiles) {
    if (totalMsgs >= maxMsgs) break
    if (mtime > walkMaxMtime) walkMaxMtime = mtime

    // Count unique pi-sessions dirs from the file path.
    // Uses path.dirname (handles / and \ on Windows) so dirCount
    // matches computeSessionsFingerprint's count of pi-sessions dirs.
    const dir = dirname(filePath)
    if (dir && !seenDirs.has(dir)) {
      seenDirs.add(dir)
      walkDirCount++
    }

    const ext = extname(filePath).toLowerCase()

    // Delete old messages for this session (re-index)
    db.prepare('DELETE FROM messages WHERE session_id = ?').run(sessionId)
    db.prepare("DELETE FROM message_fts WHERE session_id = ?").run(sessionId)

    // Upsert session
    db.prepare(
      'INSERT OR REPLACE INTO sessions (id, path, mtime) VALUES (?, ?, ?)',
    ).run(sessionId, filePath, Math.floor(mtime))

    // Parse messages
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

      const ins = db.prepare(
        'INSERT INTO messages (session_id, role, content, ts) VALUES (?, ?, ?, ?)',
      ).run(sessionId, msg.role, msg.text, msg.ts ?? null)

      const msgId = Number(ins.lastInsertRowid)

      // Insert into FTS
      db.prepare(
        'INSERT INTO message_fts (rowid, content, role, session_id) VALUES (?, ?, ?, ?)',
      ).run(msgId, msg.text, msg.role, sessionId)

      totalMsgs++
    }
  }

  // ── store fingerprint from walk ──────────────────────────────
  _lastFingerprint = { maxMtime: walkMaxMtime, dirCount: walkDirCount }
}

// ── Search ─────────────────────────────────────────────────────────

/**
 * Full-text search sessions via message_fts FTS5.
 * First call triggers ensureSessionIndex if not yet indexed.
 */
export function searchSessions(
  dataRoot: string,
  opts: SessionSearchOpts,
): SessionSearchResponse | SessionSearchError {
  // Lazy index — ensureSessionIndex no-ops if fingerprint unchanged
  ensureSessionIndex(dataRoot)

  const db = openMemoryDb(dataRoot)
  if (!db) return { ok: false, error: 'database unavailable' }

  try {
    const sanitized = sanitizeFtsQuery(opts.query)
    const limit = opts.limit ?? 10
    const snippetChars = opts.snippetChars ?? 1200

    const whereClauses: string[] = ['message_fts MATCH ?']
    const bindValues: unknown[] = [sanitized]

    if (opts.role) {
      whereClauses.push('message_fts.role = ?')
      bindValues.push(opts.role)
    }

    const where = whereClauses.join(' AND ')

    const rows = db.prepare(
      `SELECT content, role, session_id FROM message_fts WHERE ${where} LIMIT ?`,
    ).all(...bindValues, limit) as Array<{
      content: string
      role: string
      session_id: string
    }>

    if (rows.length === 0) {
      return { ok: true, results: [] }
    }

    // Enrich with session path
    const results: SessionSearchResult[] = []
    for (const row of rows) {
      const session = db.prepare(
        'SELECT path FROM sessions WHERE id = ?',
      ).get(row.session_id) as { path: string } | undefined

      const snippet =
        row.content.length > snippetChars
          ? row.content.slice(0, snippetChars)
          : row.content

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

/**
 * Check whether the session index has been built at least once.
 */
export function isSessionIndexReady(): boolean {
  return _lastFingerprint !== null
}

/**
 * Reset the index fingerprint (for testing / re-index).
 */
export function resetSessionIndex(): void {
  _lastFingerprint = null
  _indexing = null
}
