/**
 * FTS5 memory index: upsert, delete, search.
 * Uses openMemoryDb from memoryDb.ts — null db → soft fail.
 */
import { openMemoryDb, getDb, type MemoryDatabase } from './memoryDb'

// Inlined from memoryStore to avoid circular dependency
function stripMetadata(text: string): string {
  return text.replace(/\s*<!--\s*created=[\s\S]*?-->\s*$/u, '').trimEnd()
}

// ── FTS query sanitize ──────────────────────────────────────────────

/**
 * Sanitize a user query for FTS5.
 * FTS5 has its own syntax; we strip dangerous characters and
 * turn the remainder into a simple AND query (each term).
 * Falls back to a safe substring-match query if empty after sanitize.
 */
export function sanitizeFtsQuery(query: string): string {
  // Strip characters that could break FTS5 syntax
  let cleaned = query
    .replace(/['"]/g, ' ')       // quotes → spaces
    .replace(/[^a-zA-Z0-9\u00C0-\u024F\u4E00-\u9FFF\u3040-\u309F\u30A0-\u30FF _-]/g, ' ') // keep alphanumeric, CJK, spaces, underscores, hyphens
    .replace(/\s+/g, ' ')
    .trim()

  if (!cleaned) return '""' // empty safe query

  // Tokenize into words; join with AND for precision
  const words = cleaned.split(/\s+/).filter(Boolean)
  if (words.length === 0) return '""'

  // Escape FTS5 special: wrap each term in double quotes for exact match,
  // or join with implicit AND (space-separated bare words). We use bare words.
  // Bare-word AND: just space-join them
  return words.join(' ')
}

// ── Upsert ──────────────────────────────────────────────────────────

export interface UpsertOpts {
  target: string
  content: string
  category?: string
}

/**
 * Insert into memories + memory_fts.
 * First deletes any existing row with matching content+target (re-index).
 * Returns { ok: true, changes: number } or { ok: false, error: string }.
 */
export function upsertMemory(
  dataRoot: string,
  opts: UpsertOpts,
): { ok: true; changes: number } | { ok: false; error: string } {
  const db = openMemoryDb(dataRoot)
  if (!db) return { ok: false, error: 'database unavailable' }

  try {
    const stripped = stripMetadata(opts.content)
    const now = Date.now()

    // Delete existing match first (re-index)
    db.prepare(
      'DELETE FROM memories WHERE target = ? AND content = ?',
    ).run(opts.target, stripped)

    // Also delete stale FTS entries for this content+target
    db.prepare(
      "DELETE FROM memory_fts WHERE content = ? AND target = ?",
    ).run(stripped, opts.target)

    // Insert into memories
    const ins = db.prepare(
      'INSERT INTO memories (target, content, category, updated_at) VALUES (?, ?, ?, ?)',
    ).run(opts.target, stripped, opts.category ?? null, now)

    // Insert into memory_fts
    db.prepare(
      "INSERT INTO memory_fts (content, target, category) VALUES (?, ?, ?)",
    ).run(stripped, opts.target, opts.category ?? '')

    return { ok: true, changes: ins.changes }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

// ── Delete ──────────────────────────────────────────────────────────

export interface DeleteOpts {
  target: string
  content: string
}

/**
 * Delete from memories + memory_fts by target + content match.
 * Tries exact match first, then stripped-content fallback.
 * Returns { ok: true, deleted: boolean } or { ok: false, error: string }.
 */
export function deleteMemory(
  dataRoot: string,
  opts: DeleteOpts,
): { ok: true; deleted: boolean } | { ok: false; error: string } {
  const db = openMemoryDb(dataRoot)
  if (!db) return { ok: false, error: 'database unavailable' }

  try {
    const stripped = stripMetadata(opts.content)

    // Exact content match
    let info = db.prepare(
      'DELETE FROM memories WHERE target = ? AND content = ?',
    ).run(opts.target, stripped)

    if (info.changes === 0) {
      // LIKE fallback
      const escaped = stripped
        .replace(/\\/g, '\\\\')
        .replace(/%/g, '\\%')
        .replace(/_/g, '\\_')
      info = db.prepare(
        "DELETE FROM memories WHERE target = ? AND content LIKE ? ESCAPE '\\'",
      ).run(opts.target, `%${escaped}%`)
    }

    // Also delete FTS entries
    db.prepare(
      "DELETE FROM memory_fts WHERE target = ? AND content = ?",
    ).run(opts.target, stripped)

    if (info.changes === 0) {
      // LIKE fallback on FTS too
      const escaped = stripped
        .replace(/\\/g, '\\\\')
        .replace(/%/g, '\\%')
        .replace(/_/g, '\\_')
      db.prepare(
        "DELETE FROM memory_fts WHERE target = ? AND content LIKE ? ESCAPE '\\'",
      ).run(opts.target, `%${escaped}%`)
    }

    return { ok: true, deleted: info.changes > 0 }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

// ── Search ──────────────────────────────────────────────────────────

export interface SearchOpts {
  query: string
  target?: string
  category?: string
  limit?: number
}

export interface SearchResult {
  target: string
  content: string
  category?: string
}

export interface SearchResponse {
  ok: true
  results: SearchResult[]
}

export interface SearchError {
  ok: false
  error: string
}

/**
 * Full-text search memories via FTS5.
 * Falls back to LIKE scan if FTS returns nothing unusual.
 * Returns { ok: true, results } or { ok: false, error }.
 */
export function searchMemories(
  dataRoot: string,
  opts: SearchOpts,
): SearchResponse | SearchError {
  const db = openMemoryDb(dataRoot)
  if (!db) return { ok: false, error: 'database unavailable' }

  try {
    const sanitized = sanitizeFtsQuery(opts.query)
    const limit = opts.limit ?? 10

    // Build WHERE clauses for target/category filter on the FTS table
    const whereClauses: string[] = []
    const bindValues: unknown[] = []

    // FTS match: memory_fts MATCH ?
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
    ).all(...bindValues, limit) as Array<{ content: string; target: string; category: string }>

    if (rows.length === 0) {
      // Fallback: LIKE scan on memories table
      const likePattern = `%${sanitized.replace(/\s+/g, '%')}%`
      const likeClauses: string[] = ['content LIKE ?']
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
      ).all(...likeBinds, limit) as Array<{ content: string; target: string; category: string }>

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
