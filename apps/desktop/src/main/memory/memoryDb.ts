// SQLite FTS database for memory & session search.
// Host-owned port of resources/plugins/memory/memoryDb.js.
// The host supplies (or lazily loads) the better-sqlite3 constructor via
// setMemoryDatabase(); when absent every caller soft-fails.

import { mkdirSync } from 'node:fs'
import { resolve, relative, isAbsolute, sep } from 'node:path'

export interface MemoryDatabase {
  open?: boolean
  exec(sql: string): unknown
  prepare(sql: string): MemoryDatabaseStatement
  close(): unknown
}

export interface MemoryDatabaseStatement {
  run(...params: unknown[]): { changes?: number; lastInsertRowid?: number | bigint }
  get(...params: unknown[]): unknown
  all(...params: unknown[]): unknown[]
}

export type MemoryDatabaseConstructor = new (path: string) => MemoryDatabase

let _Database: MemoryDatabaseConstructor | null = null

/** Wire the better-sqlite3 constructor (CJS default export shape resolved by caller). */
export function setMemoryDatabase(Database: unknown): void {
  _Database = typeof Database === 'function' ? (Database as MemoryDatabaseConstructor) : null
}

export function hasMemoryDatabase(): boolean {
  return _Database !== null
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

export function dbPath(dir: string): string {
  return assertInside(resolve(dir, 'sessions.db'), dir)
}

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

// #250 — memory is partitioned per bot, so more than one database file can be
// live at once (`default` keeps the legacy dir, every other bot gets its own).
// Handles are keyed by absolute path; `_lastPath` keeps `getDb()` meaning the
// same thing it always did (the most recently opened handle).
const _dbs = new Map<string, MemoryDatabase>()
let _lastPath: string | null = null

/**
 * Open (or return existing) database. Null on any failure (no constructor, ABI,
 * path) — callers soft-fail.
 */
export function openMemoryDb(dir: string): MemoryDatabase | null {
  const targetPath = dbPath(dir)
  const existing = _dbs.get(targetPath)
  if (existing) {
    if (existing.open) {
      _lastPath = targetPath
      return existing
    }
    _dbs.delete(targetPath)
  }

  if (!_Database) return null

  try {
    mkdirSync(dir, { recursive: true })
    const db = new _Database(targetPath)
    db.exec('PRAGMA journal_mode=WAL')
    db.exec(SCHEMA_SQL)
    _dbs.set(targetPath, db)
    _lastPath = targetPath
    return db
  } catch {
    return null
  }
}

export function getDb(): MemoryDatabase | null {
  const db = _lastPath ? _dbs.get(_lastPath) : null
  return db && db.open ? db : null
}

/**
 * Close handles. No argument closes every partition (pack dispose / uninstall);
 * a directory argument closes only the databases inside it — which is what
 * `deleteBotMemory` needs before removing a bot's folder on win32 (WAL keeps
 * `-wal`/`-shm` open while the handle lives).
 */
export function closeMemoryDb(dir?: string | null): void {
  const prefix = typeof dir === 'string' && dir ? resolve(dir) : null
  for (const [path, db] of [..._dbs]) {
    if (prefix && path !== prefix && !path.startsWith(prefix + sep)) continue
    try {
      db.close()
    } catch {
      /* best-effort */
    }
    _dbs.delete(path)
    if (_lastPath === path) _lastPath = null
  }
}
