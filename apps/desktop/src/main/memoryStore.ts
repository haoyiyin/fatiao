import { join, resolve, relative, isAbsolute } from 'path'
import { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'fs'
import { createRequire } from 'module'
import { probeBetterSqlite3 } from './agent/hermesTools'

// ── Types ──

export type MemoryTarget = 'user' | 'memory' | 'failure'

export const ENTRY_DELIMITER = '\n§\n'

const TARGET_FILE: Record<MemoryTarget, string> = {
  user: 'USER.md',
  memory: 'MEMORY.md',
  failure: 'failures.md',
}

export type MemoryEntry = {
  target: MemoryTarget
  content: string // full raw entry for delete payload
  preview: string
}

export type MemoryListResult = {
  entries: MemoryEntry[]
  counts: { user: number; memory: number; failure: number }
}

// ── Paths ──

export function memoryDir(dataRoot: string): string {
  return resolve(join(dataRoot, 'pi', 'pi-hermes-memory'))
}

// ── Path jail ──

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

function resolveTargetFile(dataRoot: string, target: MemoryTarget): string {
  const dir = memoryDir(dataRoot)
  const name = TARGET_FILE[target]
  if (!name) throw new Error('Invalid target')
  return assertInside(resolve(dir, name), dir)
}

// ── Parse ──

export function parseEntries(raw: string): string[] {
  if (!raw || !raw.trim()) return []
  return raw
    .split(ENTRY_DELIMITER)
    .map((e) => e.trim())
    .filter(Boolean)
}

/** Mirror hermes stripMetadata: drop trailing ` <!-- created=... -->` HTML comment metadata */
export function stripMetadata(text: string): string {
  return text.replace(/\s*<!--\s*created=[\s\S]*?-->\s*$/u, '').trimEnd()
}

export function previewOf(entry: string, max = 200): string {
  const s = stripMetadata(entry).replace(/\s+/g, ' ').trim()
  return s.length > max ? s.slice(0, max) + '…' : s
}

// ── List ──

export function listMemoryEntries(dataRoot: string): MemoryListResult {
  const targets: MemoryTarget[] = ['user', 'memory', 'failure']
  const entries: MemoryEntry[] = []
  const counts = { user: 0, memory: 0, failure: 0 }

  for (const target of targets) {
    try {
      const f = resolveTargetFile(dataRoot, target)
      if (!existsSync(f)) continue
      const raw = readFileSync(f, 'utf8')
      const list = parseEntries(raw)
      counts[target] = list.length
      for (const e of list) {
        entries.push({ target, content: e, preview: previewOf(e) })
      }
    } catch (err) {
      // Re-throw internal errors as generic (no path leak), skip missing files
      if (err instanceof Error && (err.message === 'Path escape' || err.message === 'Invalid target')) {
        throw err
      }
      throw new Error('Failed to read memory')
    }
  }

  return { entries, counts }
}

// ── Sqlite reconcile ──

function tryReconcileSqlite(
  memDir: string,
  target: MemoryTarget,
  content: string,
): boolean {
  try {
    const probe = probeBetterSqlite3()
    if (!probe.ok) return false
    const dbPath = resolve(memDir, 'sessions.db')
    assertInside(dbPath, memDir)
    if (!existsSync(dbPath)) return false
    const require = createRequire(__filename)
    const Database = require('better-sqlite3') as new (f: string) => {
      prepare(sql: string): { run(...args: unknown[]): { changes: number } }
      close(): void
    }
    const db = new Database(dbPath)
    try {
      const stripped = stripMetadata(content)
      // Try exact content match first
      let info = db
        .prepare(`DELETE FROM memories WHERE target = ? AND content = ?`)
        .run(target, stripped)
      if (info.changes === 0 && stripped) {
        // LIKE fallback like hermes (escape % and _)
        const esc = stripped
          .replace(/\\/g, '\\\\')
          .replace(/%/g, '\\%')
          .replace(/_/g, '\\_')
        info = db
          .prepare(
            `DELETE FROM memories WHERE target = ? AND content LIKE ? ESCAPE '\\'`,
          )
          .run(target, `%${esc}%`)
      }
      return info.changes > 0
    } finally {
      db.close()
    }
  } catch {
    return false
  }
}

// ── Remove ──

export function removeMemoryEntry(
  dataRoot: string,
  target: MemoryTarget,
  content: string,
): { removed: boolean; sqliteReconciled: boolean } {
  // Validate content length
  if (!content || content.length < 1 || content.length > 64000) {
    throw new Error('Entry content must be 1–64000 characters')
  }

  const file = resolveTargetFile(dataRoot, target)

  if (!existsSync(file)) {
    throw new Error('Memory entry not found')
  }

  const raw = readFileSync(file, 'utf8')
  const entries = parseEntries(raw)
  const idx = entries.indexOf(content)
  if (idx === -1) {
    throw new Error('Memory entry not found')
  }

  // Splice out exactly one entry
  const remaining = entries.filter((_, i) => i !== idx)
  const contentOut = remaining.length ? remaining.join(ENTRY_DELIMITER) : ''

  // Atomic write: temp in same dir → rename over target
  const tmp = join(resolve(file, '..'), `.${TARGET_FILE[target]}.tmp-${Math.random().toString(36).slice(2)}`)
  try {
    writeFileSync(tmp, contentOut, 'utf8')
    try {
      renameSync(tmp, file)
    } catch {
      // Windows: rename can fail when dest exists; force replace
      try { unlinkSync(file) } catch { /* ok */ }
      renameSync(tmp, file)
    }
  } finally {
    try { unlinkSync(tmp) } catch { /* ok */ }
  }

  const sqliteReconciled = tryReconcileSqlite(memoryDir(dataRoot), target, content)

  return { removed: true, sqliteReconciled }
}

// ── Replace (edit) ──

function atomicWriteTarget(file: string, target: MemoryTarget, contentOut: string): void {
  const tmp = join(
    resolve(file, '..'),
    `.${TARGET_FILE[target]}.tmp-${Math.random().toString(36).slice(2)}`,
  )
  try {
    writeFileSync(tmp, contentOut, 'utf8')
    try {
      renameSync(tmp, file)
    } catch {
      try {
        unlinkSync(file)
      } catch {
        /* ok */
      }
      renameSync(tmp, file)
    }
  } finally {
    try {
      unlinkSync(tmp)
    } catch {
      /* ok */
    }
  }
}

/**
 * Replace one exact raw entry with new body text.
 * Keeps trailing hermes metadata comment from the old entry when present.
 */
export function replaceMemoryEntry(
  dataRoot: string,
  target: MemoryTarget,
  content: string,
  newText: string,
): { replaced: boolean; sqliteReconciled: boolean } {
  if (!content || content.length < 1 || content.length > 64000) {
    throw new Error('Entry content must be 1–64000 characters')
  }
  const body = (newText ?? '').trim()
  if (!body || body.length > 64000) {
    throw new Error('Entry content must be 1–64000 characters')
  }

  const file = resolveTargetFile(dataRoot, target)
  if (!existsSync(file)) {
    throw new Error('Memory entry not found')
  }

  const raw = readFileSync(file, 'utf8')
  const entries = parseEntries(raw)
  const idx = entries.indexOf(content)
  if (idx === -1) {
    throw new Error('Memory entry not found')
  }

  const old = entries[idx]
  const metaMatch = old.match(/(\s*<!--\s*created=[\s\S]*?-->\s*)$/u)
  const meta = metaMatch ? metaMatch[1] : ''
  const next = meta ? `${body}${meta}` : body
  if (next.length > 64000) {
    throw new Error('Entry content must be 1–64000 characters')
  }

  const remaining = entries.slice()
  remaining[idx] = next
  const contentOut = remaining.join(ENTRY_DELIMITER)
  atomicWriteTarget(file, target, contentOut)

  // Drop old sqlite row; hermes may re-index later. Soft-fail ok.
  const sqliteReconciled = tryReconcileSqlite(memoryDir(dataRoot), target, content)

  return { replaced: true, sqliteReconciled }
}
