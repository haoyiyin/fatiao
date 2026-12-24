// SQLite FTS database for memory & session search.
// Host-owned port of the legacy memory pack memoryDb.js.
// The host supplies (or lazily loads) the better-sqlite3 constructor via
// setMemoryDatabase(); when absent every caller soft-fails.

import { mkdirSync } from 'node:fs'
import { resolve, relative, isAbsolute, sep } from 'node:path'
import { createRequire } from 'node:module'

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
let _explicitlyCleared = false

/** Wire the better-sqlite3 constructor (CJS default export shape resolved by caller). */
export function setMemoryDatabase(Database: unknown): void {
  if (typeof Database === 'function') {
    _Database = Database as MemoryDatabaseConstructor
    _explicitlyCleared = false
  } else {
    _Database = null
    _explicitlyCleared = true
  }
}

export function hasMemoryDatabase(): boolean {
  return _Database !== null
}

/**
 * Lazily resolve better-sqlite3 when the host has not injected a constructor.
 * An explicit `setMemoryDatabase(null)` acts as a hard opt-out (preserving the
 * "soft-fail without db" contracts) until a real constructor is provided or
 * `force` is passed. Returns true when a constructor is available.
 */
export function ensureMemoryDatabaseLoaded(force = false): boolean {
  if (_Database) return true
  if (_explicitlyCleared && !force) return false
  try {
    const req = createRequire(import.meta.url)
    const mod: unknown = req('better-sqlite3')
    const ctor = (mod as { default?: unknown } | null)?.default ?? mod
    if (typeof ctor === 'function') {
      _Database = ctor as MemoryDatabaseConstructor
      _explicitlyCleared = false
      return true
    }
  } catch {
    // unavailable — callers soft-fail
  }
  return false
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

-- Structured fact store — additive, per-bot because the DB file is per-bot.
CREATE TABLE IF NOT EXISTS facts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  content TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'general',
  origin TEXT NOT NULL DEFAULT 'unknown',
  trust REAL NOT NULL DEFAULT 0.6,
  keywords TEXT NOT NULL DEFAULT '[]',
  entities TEXT NOT NULL DEFAULT '[]',
  tags TEXT NOT NULL DEFAULT '',
  valid_from TEXT,
  valid_to TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  merged_into INTEGER,
  version_id INTEGER NOT NULL DEFAULT 1,
  retrieval_count INTEGER NOT NULL DEFAULT 0,
  helpful_count INTEGER NOT NULL DEFAULT 0,
  unhelpful_count INTEGER NOT NULL DEFAULT 0,
  last_recalled_at INTEGER,
  phase_vec BLOB,
  content_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS facts_fts USING fts5(
  content,
  keywords,
  entities,
  category,
  tags
);

CREATE TABLE IF NOT EXISTS fact_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  fact_id INTEGER NOT NULL,
  version_id INTEGER NOT NULL,
  action TEXT NOT NULL,
  content TEXT NOT NULL,
  origin TEXT NOT NULL,
  valid_from TEXT,
  valid_to TEXT,
  keywords TEXT NOT NULL DEFAULT '[]',
  entities TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_fact_versions_fact_id ON fact_versions(fact_id, version_id);

CREATE TABLE IF NOT EXISTS fact_entities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  normalized TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'provisional',
  aliases TEXT NOT NULL DEFAULT '[]',
  deleted INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_fact_entities_norm ON fact_entities(normalized);

CREATE TABLE IF NOT EXISTS fact_tombstones (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  content_hash TEXT NOT NULL,
  normalized_text TEXT NOT NULL,
  tokens_json TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT 'forget',
  created_at INTEGER NOT NULL,
  expires_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_fact_tombstones_hash ON fact_tombstones(content_hash);

CREATE TABLE IF NOT EXISTS memory_suggestions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  score REAL NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_memory_suggestions_status ON memory_suggestions(status, kind);

CREATE TABLE IF NOT EXISTS consolidation_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trigger TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER NOT NULL,
  summary TEXT NOT NULL,
  stats_json TEXT NOT NULL DEFAULT '{}',
  used_llm INTEGER NOT NULL DEFAULT 0
);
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

  if (!_Database) ensureMemoryDatabaseLoaded()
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
