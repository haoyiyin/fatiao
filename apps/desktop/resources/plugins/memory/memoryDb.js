// SQLite FTS database for memory & session search. Faithful port of
// src/main/agent/memory/memoryDb.ts. The pack supplies the better-sqlite3
// constructor via setMemoryDatabase(); when absent every caller soft-fails.

import { mkdirSync } from 'node:fs'
import { resolve, relative, isAbsolute } from 'node:path'

let _Database = null

/** Wire the better-sqlite3 constructor (CJS default export shape resolved by caller). */
export function setMemoryDatabase(Database) {
  _Database = typeof Database === 'function' ? Database : null
}

export function hasMemoryDatabase() {
  return _Database !== null
}

function assertInside(absPath, root) {
  const abs = resolve(absPath)
  const rootAbs = resolve(root)
  if (abs === rootAbs) return abs
  const rel = relative(rootAbs, abs)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('Path escape')
  }
  return abs
}

export function dbPath(dir) {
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

let _db = null
let _dbPath = null

/**
 * Open (or return existing) database. Null on any failure (no constructor, ABI,
 * path) — callers soft-fail.
 */
export function openMemoryDb(dir) {
  const targetPath = dbPath(dir)
  if (_db && _db.open) {
    if (_dbPath === targetPath) return _db
    closeMemoryDb()
  }

  if (!_Database) return null

  try {
    mkdirSync(dir, { recursive: true })
    const db = new _Database(targetPath)
    db.exec('PRAGMA journal_mode=WAL')
    db.exec(SCHEMA_SQL)
    _db = db
    _dbPath = targetPath
    return db
  } catch {
    return null
  }
}

export function getDb() {
  return _db && _db.open ? _db : null
}

export function closeMemoryDb() {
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
