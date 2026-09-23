// FTS5 memory index: upsert, delete, search. Faithful port of
// src/main/agent/memory/memoryIndex.ts. Null db → soft fail.

import { openMemoryDb } from './memoryDb.js'

// Inlined from memoryStore to avoid circular dependency (mirrors the host).
function stripMetadata(text) {
  return text.replace(/\s*<!--\s*created=[\s\S]*?-->\s*$/u, '').trimEnd()
}

export function sanitizeFtsQuery(query) {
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

export function upsertMemory(dir, opts) {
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

export function deleteMemory(dir, opts) {
  const db = openMemoryDb(dir)
  if (!db) return { ok: false, error: 'database unavailable' }

  try {
    const stripped = stripMetadata(opts.content)

    let info = db.prepare('DELETE FROM memories WHERE target = ? AND content = ?').run(opts.target, stripped)

    if (info.changes === 0) {
      const escaped = stripped.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')
      info = db.prepare("DELETE FROM memories WHERE target = ? AND content LIKE ? ESCAPE '\\'").run(opts.target, `%${escaped}%`)
    }

    db.prepare('DELETE FROM memory_fts WHERE target = ? AND content = ?').run(opts.target, stripped)

    if (info.changes === 0) {
      const escaped = stripped.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')
      db.prepare("DELETE FROM memory_fts WHERE target = ? AND content LIKE ? ESCAPE '\\'").run(opts.target, `%${escaped}%`)
    }

    return { ok: true, deleted: info.changes > 0 }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export function searchMemories(dir, opts) {
  const db = openMemoryDb(dir)
  if (!db) return { ok: false, error: 'database unavailable' }

  try {
    const sanitized = sanitizeFtsQuery(opts.query)
    const limit = opts.limit ?? 10

    const whereClauses = []
    const bindValues = []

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
    ).all(...bindValues, limit)

    if (rows.length === 0) {
      const likePattern = `%${sanitized.replace(/\s+/g, '%')}%`
      const likeClauses = ['content LIKE ?']
      const likeBinds = [likePattern]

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
      ).all(...likeBinds, limit)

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
