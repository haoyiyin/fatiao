// FTS5 memory index: upsert, delete, search.
// Host-owned port of the legacy memory pack memoryIndex.js.
// Null db → soft fail.

import { openMemoryDb } from './memoryDb'

// Inlined from memoryStore to avoid circular dependency.
function stripMetadata(text: string): string {
  return text.replace(/\s*<!--\s*created=[\s\S]*?-->\s*$/u, '').trimEnd()
}

export interface MemoryIndexResult {
  ok: boolean
  error?: string
}

export function sanitizeFtsQuery(query: string): string {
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

export interface UpsertMemoryOpts {
  target: string
  content: string
  category?: string
}

export interface UpsertMemoryResult {
  ok: boolean
  changes?: number
  error?: string
}

export function upsertMemory(dir: string, opts: UpsertMemoryOpts): UpsertMemoryResult {
  const db = openMemoryDb(dir)
  if (!db) return { ok: false, error: 'database unavailable' }

  try {
    const stripped = stripMetadata(opts.content)
    const now = Date.now()

    db.prepare('DELETE FROM memories WHERE target = ? AND content = ?').run(opts.target, stripped)
    db.prepare('DELETE FROM memory_fts WHERE content = ? AND target = ?').run(stripped, opts.target)

    const ins = db.prepare(
      'INSERT INTO memories (target, content, category, updated_at) VALUES (?, ?, ?, ?)',
    ).run(opts.target, stripped, opts.category ?? null, now)

    db.prepare('INSERT INTO memory_fts (content, target, category) VALUES (?, ?, ?)').run(
      stripped,
      opts.target,
      opts.category ?? '',
    )

    return { ok: true, changes: ins.changes }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export interface DeleteMemoryOpts {
  target: string
  content: string
}

export interface DeleteMemoryResult {
  ok: boolean
  deleted?: boolean
  error?: string
}

export function deleteMemory(dir: string, opts: DeleteMemoryOpts): DeleteMemoryResult {
  const db = openMemoryDb(dir)
  if (!db) return { ok: false, error: 'database unavailable' }

  try {
    const stripped = stripMetadata(opts.content)
    const escapeLike = (s: string) => s.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')

    let info = db.prepare('DELETE FROM memories WHERE target = ? AND content = ?').run(opts.target, stripped)
    const tableChanges = info.changes ?? 0
    if (tableChanges === 0) {
      const escaped = escapeLike(stripped)
      info = db.prepare("DELETE FROM memories WHERE target = ? AND content LIKE ? ESCAPE '\\'").run(opts.target, `%${escaped}%`)
    }

    // Preserve the table change count BEFORE the FTS deletes — the exact FTS
    // delete overwrites `info.changes` with 0 when the row was stored via
    // memories but absent from memory_fts, which previously skipped the LIKE
    // fallback and left stale FTS rows behind.
    const ftsExact = db.prepare('DELETE FROM memory_fts WHERE target = ? AND content = ?').run(opts.target, stripped)
    let likeChanges = 0

    if ((ftsExact.changes ?? 0) === 0) {
      const escaped = escapeLike(stripped)
      const ftsLike = db.prepare("DELETE FROM memory_fts WHERE target = ? AND content LIKE ? ESCAPE '\\'").run(opts.target, `%${escaped}%`)
      likeChanges = ftsLike.changes ?? 0
    }

    return { ok: true, deleted: tableChanges > 0 || (ftsExact.changes ?? 0) > 0 || likeChanges > 0 }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export interface SearchMemoriesOpts {
  query: string
  target?: string
  category?: string
  limit?: number
}

export interface MemorySearchRow {
  target: string
  content: string
  category?: string
}

export interface SearchMemoriesResult {
  ok: boolean
  results?: MemorySearchRow[]
  error?: string
}

interface RawMemoryRow {
  content: string
  target: string
  category?: string | null
}

export function searchMemories(dir: string, opts: SearchMemoriesOpts): SearchMemoriesResult {
  const db = openMemoryDb(dir)
  if (!db) return { ok: false, error: 'database unavailable' }

  try {
    const sanitized = sanitizeFtsQuery(opts.query)
    const limit = opts.limit ?? 10

    const whereClauses: string[] = []
    const bindValues: unknown[] = []

    whereClauses.push('memory_fts MATCH ?')
    bindValues.push(sanitized)

    if (opts.target) {
      whereClauses.push('memory_fts.target = ?')
      bindValues.push(opts.target)
    }

    if (opts.category) {
      whereClauses.push('memory_fts.category = ?')
      bindValues.push(opts.category)
    }

    const where = whereClauses.join(' AND ')

    const rows = db.prepare(
      `SELECT content, target, category FROM memory_fts WHERE ${where} LIMIT ?`,
    ).all(...bindValues, limit) as RawMemoryRow[]

    if (rows.length === 0) {
      const likePattern = `%${sanitized.replace(/\s+/g, '%')}%`
      const likeClauses = ['content LIKE ?']
      const likeBinds: unknown[] = [likePattern]

      if (opts.target) {
        likeClauses.push('target = ?')
        likeBinds.push(opts.target)
      }
      if (opts.category) {
        likeClauses.push('category = ?')
        likeBinds.push(opts.category)
      }

      const fallbackRows = db.prepare(
        `SELECT content, target, category FROM memories WHERE ${likeClauses.join(' AND ')} LIMIT ?`,
      ).all(...likeBinds, limit) as RawMemoryRow[]

      return {
        ok: true,
        results: fallbackRows.map((r) => ({
          target: r.target,
          content: r.content,
          category: r.category || undefined,
        })),
      }
    }

    return {
      ok: true,
      results: rows.map((r) => ({
        target: r.target,
        content: r.content,
        category: r.category || undefined,
      })),
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}
