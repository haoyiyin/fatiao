/**
 * SQLite FTS database for native fatiao memory & session search.
 *
 * Opens a DB at dataRoot/pi/pi-hermes-memory/sessions.db using better-sqlite3
 * (probed before open).  Schema is fatiao-owned: minimal, CREATE IF NOT EXISTS.
 *
 * No pi-hermes-memory import; no pi session wiring; no background-review.
 */
import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve, relative, isAbsolute } from 'node:path'
import { createRequire } from 'node:module'
import { probeBetterSqlite3 } from '../hermesTools'

// ── Re-export the probe so callers can guard ───────────────────────
export { probeBetterSqlite3 }

// ── Typed wrapper for better-sqlite3 ───────────────────────────────
// Keep shapes loose — we only use a handful of methods.
export interface MemoryDatabase {
  exec(sql: string): void
  prepare(sql: string): {
    run(...args: unknown[]): { changes: number; lastInsertRowid: number | bigint }
    get(...args: unknown[]): Record<string, unknown> | undefined
    all(...args: unknown[]): Record<string, unknown>[]
  }
  close(): void
  readonly open: boolean
}

// ── Path helpers ───────────────────────────────────────────────────

export function memoryDir(dataRoot: string): string {
  return resolve(join(dataRoot, 'pi', 'pi-hermes-memory'))
}

function assertInside(absPath: string, root: string): string {
  const abs = resolve(absPath)
  const rootAbs = resolve(root)
  if (abs === rootAbs) return abs
  const rel = relative(rootAbs, abs)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('Path escape')
  }
  return abs
}

export function dbPath(dataRoot: string): string {
  const dir = memoryDir(dataRoot)
  return assertInside(resolve(dir, 'sessions.db'), dir)
}

// ── Schema ─────────────────────────────────────────────────────────
// Standalone FTS5 tables (no content= external content table).
// Simpler than content-rowid triggers — fewer failure modes.

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS memories (
  id INTEGER PRIMARY KEY,
  target TEXT NOT NULL,
  content TEXT NOT NULL,
  category TEXT,
  updated_at INTEGER NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  content,
  target,
  category
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  mtime INTEGER
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL,
  role TEXT,
  content TEXT NOT NULL,
  ts INTEGER
);

CREATE VIRTUAL TABLE IF NOT EXISTS message_fts USING fts5(
  content,
  role,
  session_id
);

-- Index for session_id → messages lookups
CREATE INDEX IF NOT EXISTS idx_messages_session_id ON messages(session_id);
`.trim()

// ── Open / close ───────────────────────────────────────────────────

let _db: MemoryDatabase | null = null
let _dbPath: string | null = null

/**
 * Open (or return existing) database.
 * Returns null on any failure (ABI, path, missing dep) — caller must soft-fail.
 */
export function openMemoryDb(dataRoot: string): MemoryDatabase | null {
  // If already open for a different dataRoot, close and reopen.
  const targetPath = dbPath(dataRoot)
  if (_db && _db.open) {
    if (_dbPath === targetPath) return _db
    // Path changed — close old handle
    closeMemoryDb()
  }

  const probe = probeBetterSqlite3()
  if (!probe.ok) return null

  try {
    const _require = createRequire(__filename)
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const Database = _require('better-sqlite3') as new (
      file: string,
      opts?: { readonly?: boolean },
    ) => MemoryDatabase

    const dir = memoryDir(dataRoot)
    mkdirSync(dir, { recursive: true })

    const db = new Database(targetPath)
    // WAL mode for concurrent reads + writes from different connections
    db.exec('PRAGMA journal_mode=WAL')
    db.exec(SCHEMA_SQL)

    _db = db
    _dbPath = targetPath
    return db
  } catch {
    return null
  }
}

/** Return the currently open db (null if never opened or already closed). */
export function getDb(): MemoryDatabase | null {
  return _db && _db.open ? _db : null
}

/** Close and null out the singleton.  Safe to call multiple times. */
export function closeMemoryDb(): void {
  if (_db) {
    try {
      _db.close()
    } catch {
      /* best-effort */
    }
    _db = null
    _dbPath = null
  }
}
