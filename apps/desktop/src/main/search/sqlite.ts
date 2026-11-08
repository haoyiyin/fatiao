/**
 * search/sqlite.ts — the one place better-sqlite3 is loaded for host search.
 *
 * `app/desktop` already ships better-sqlite3 (the memory pack uses it), so no new
 * dependency is added. The module is loaded with `createRequire(__filename)` the
 * same way `agent/hermesTools.ts` does: it follows the bundled main tree and keeps
 * the native module external. Any load failure is raised to the caller, which
 * soft-fails the whole search surface rather than crashing boot.
 */
import { createRequire } from 'node:module'

export interface SqliteStatement {
  run(...params: unknown[]): unknown
  get(...params: unknown[]): unknown
  all(...params: unknown[]): unknown[]
}

export interface SqliteDatabase {
  exec(sql: string): void
  prepare(sql: string): SqliteStatement
  transaction<T extends (...args: never[]) => unknown>(fn: T): T
  close(): void
}

export interface SqliteCtor {
  new (file: string): SqliteDatabase
}

const _require = createRequire(__filename)

/** Constructor for better-sqlite3, or null when the native module cannot load. */
export function loadSqlite(): SqliteCtor | null {
  try {
    return _require('better-sqlite3') as SqliteCtor
  } catch {
    return null
  }
}
