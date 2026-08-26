import { join, resolve, relative, isAbsolute } from 'path'
import { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync, rmSync } from 'fs'
import { deleteMemory } from './agent/memory/memoryIndex'
import { closeMemoryDb } from './agent/memory/memoryDb'
import { memoryDir } from './agent/agentPaths'

// ── Types ──

export type MemoryTarget = 'user' | 'memory' | 'failure'

export const ENTRY_DELIMITER = '\n§\n'

// ── Constants (aligned with hermes) ──

export const DEFAULT_MEMORY_CHAR_LIMIT = 5000
export const DEFAULT_USER_CHAR_LIMIT = 5000

export type MemoryOverflowStrategy = 'auto-consolidate' | 'reject' | 'fifo-evict'

export type AddMemoryResult =
  | { ok: true; added: true; entry: string }
  | { ok: true; added: false; reason: 'duplicate'; message: string }
  | { ok: false; reason: 'empty' | 'over_limit' | 'scan_reject'; message: string; needsConsolidate?: boolean }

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

export { memoryDir }

/**
 * Wipe all memory data under dataRoot/agent/memory (incl. sessions.db).
 * Idempotent: missing dir is a no-op. Best-effort close of the sqlite db
 * first to release Windows file locks; paths are constant-joined, no input.
 */
export function clearMemoryData(dataRoot: string): void {
  try {
    closeMemoryDb()
  } catch {
    /* ignore close failures — rm below is still attempted */
  }
  rmSync(memoryDir(dataRoot), { recursive: true, force: true })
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

// ── Add ──

/** Return the character budget for a target (hermes-aligned). */
export function charLimitFor(target: MemoryTarget): number {
  if (target === 'failure') return DEFAULT_MEMORY_CHAR_LIMIT * 2
  if (target === 'user') return DEFAULT_USER_CHAR_LIMIT
  return DEFAULT_MEMORY_CHAR_LIMIT
}

/** Compute total chars across encoded entries for a target (reads from disk). */
export function totalCharsForTarget(dataRoot: string, target: MemoryTarget): number {
  const file = resolveTargetFile(dataRoot, target)
  if (!existsSync(file)) return 0
  const raw = readFileSync(file, 'utf8')
  const entries = parseEntries(raw)
  return entries.length ? entries.join(ENTRY_DELIMITER).length : 0
}

/**
 * Append a new memory entry to the target file under dataRoot/agent/memory.
 * Aligned with hermes _add:
 *  1. trim → empty reject
 *  2. caller scans content (tools/learn already do) — store skips re-scan
 *  3. exact-text dedup via stripMetadata on existing entries
 *  4. encode with Fatiao meta `<!-- created=ISO -->`
 *  5. char budget; overflow strategy (reject | fifo-evict; auto-consolidate → needsConsolidate)
 *
 * Returns AddMemoryResult — never throws.
 */
export function addMemoryEntry(
  dataRoot: string,
  target: MemoryTarget,
  content: string,
  opts?: { metadata?: { created: string }; overflow?: MemoryOverflowStrategy },
): AddMemoryResult {
  // 1. trim → empty reject
  const body = content.trim()
  if (!body) return { ok: false, reason: 'empty', message: 'Content cannot be empty.' }

  const dir = memoryDir(dataRoot)
  mkdirSync(dir, { recursive: true })
  const file = resolveTargetFile(dataRoot, target)

  // Encode entry (Fatiao meta)
  let entry = body
  if (opts?.metadata?.created) {
    entry = `${body} <!-- created=${opts.metadata.created} -->`
  }

  // 3. exact-text dedup: compare stripMetadata of existing entries against body
  const existing = existsSync(file) ? readFileSync(file, 'utf8').trimEnd() : ''
  const existingEntries = parseEntries(existing)
  const existingStripped = new Set(existingEntries.map((e) => stripMetadata(e)))
  if (existingStripped.has(body)) {
    return {
      ok: true,
      added: false,
      reason: 'duplicate',
      message: 'Entry already exists (no duplicate added).',
    }
  }

  // 4. check char budget
  const limit = charLimitFor(target)
  const newTotal = [...existingEntries, entry].join(ENTRY_DELIMITER).length

  if (newTotal > limit) {
    const strategy = opts?.overflow ?? 'auto-consolidate'

    if (strategy === 'fifo-evict') {
      // Drop oldest entries until the new entry fits
      if (entry.length > limit) {
        return {
          ok: false,
          reason: 'over_limit',
          message: `Entry alone (${entry.length} chars) exceeds ${target} limit (${limit} chars).`,
          needsConsolidate: true,
        }
      }
      const remaining = [...existingEntries]
      while ([...remaining, entry].join(ENTRY_DELIMITER).length > limit && remaining.length > 0) {
        remaining.shift()
      }
      remaining.push(entry)
      const contentOut = remaining.join(ENTRY_DELIMITER)
      atomicWriteTarget(file, target, contentOut)
      return { ok: true, added: true, entry }
    }

    // auto-consolidate (default) or reject: return over_limit
    return {
      ok: false,
      reason: 'over_limit',
      message: `Memory at ${totalCharsForTarget(dataRoot, target)}/${limit} chars. Adding this entry (${body.length} chars) would exceed the limit.`,
      needsConsolidate: strategy === 'auto-consolidate' ? true : undefined,
    }
  }

  // Build and write
  const newRaw = existing
    ? `${existing}${ENTRY_DELIMITER}${entry}`
    : entry
  atomicWriteTarget(file, target, newRaw)

  return { ok: true, added: true, entry }
}

// ── Find helpers (for tool remove/replace with substring/exact matching) ──

/**
 * Find a single entry in a target file by exact match on content.
 * Returns the full raw entry (including metadata comment) if found.
 */
export function findExactEntry(
  dataRoot: string,
  target: MemoryTarget,
  content: string,
): { found: true; raw: string } | { found: false } {
  const file = resolveTargetFile(dataRoot, target)
  if (!existsSync(file)) return { found: false }
  const raw = readFileSync(file, 'utf8')
  const entries = parseEntries(raw)
  const idx = entries.indexOf(content)
  if (idx === -1) return { found: false }
  return { found: true, raw: entries[idx] }
}

/**
 * Find entries whose stripped content contains `old_text` as a substring.
 * For tool remove/replace: match by substring, return all matches with target + raw.
 */
export function findEntriesBySubstring(
  dataRoot: string,
  target: MemoryTarget,
  oldText: string,
): { target: MemoryTarget; raw: string; stripped: string }[] {
  const file = resolveTargetFile(dataRoot, target)
  if (!existsSync(file)) return []
  const raw = readFileSync(file, 'utf8')
  const entries = parseEntries(raw)
  const results: { target: MemoryTarget; raw: string; stripped: string }[] = []
  for (const e of entries) {
    const s = stripMetadata(e)
    if (s.includes(oldText)) {
      results.push({ target, raw: e, stripped: s })
    }
  }
  return results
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
    // Use memoryIndex.deleteMemory — soft-fail if db unavailable
    // dataRoot is two levels up from memDir (memDir = dataRoot/agent/memory)
    const dataRoot = resolve(memDir, '..', '..')
    const result = deleteMemory(dataRoot, { target, content })
    return result.ok ? result.deleted : false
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

export function atomicWriteTarget(file: string, target: MemoryTarget, contentOut: string): void {
  const tmp = join(
    resolve(file, '..'),
    `.${TARGET_FILE[target]}.tmp-${Math.random().toString(36).slice(2)}`,
  )
  let lastErr: unknown = null
  for (let attempt = 0; attempt < 4; attempt++) {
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
      return
    } catch (e: unknown) {
      lastErr = e
      const code = (e as NodeJS.ErrnoException)?.code
      const isTransient = code === 'EPERM' || code === 'EBUSY'
      // Only retry transient Windows file locks; other errors fail fast
      if (!isTransient || attempt === 3) break
      // Sync busy-wait ~50ms (avoid async propagation from sync call sites).
      // Main-thread block is bounded to transient EPERM/EBUSY retries only.
      const until = Date.now() + 50
      while (Date.now() < until) {
        // spin
      }
      console.warn(`[memoryStore] atomicWrite retry ${attempt + 1}/4 for ${target} (${code})`)
    } finally {
      try {
        unlinkSync(tmp)
      } catch {
        /* ok */
      }
    }
  }
  throw lastErr
}

/**
 * Atomically rewrite a memory target file with a new set of entries.
 * Builds full target content → temp → rename swap (crash-safe: never leaves partial).
 * Returns the number of entries written.
 */
export function rewriteMemoryTarget(
  dataRoot: string,
  target: MemoryTarget,
  entries: string[],
): number {
  if (entries.length === 0) {
    // Write empty file (no entries)
    const file = resolveTargetFile(dataRoot, target)
    atomicWriteTarget(file, target, '')
    return 0
  }

  const contentOut = entries.join(ENTRY_DELIMITER)
  const file = resolveTargetFile(dataRoot, target)
  atomicWriteTarget(file, target, contentOut)
  return entries.length
}

/**
 * Replace one exact raw entry with new body text.
 * Keeps trailing hermes metadata comment from the old entry when present.
 * Guards against char-limit overflow (same as hermes replace).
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

  // Build test result to check char limit
  const remaining = entries.slice()
  remaining[idx] = next
  const newTotal = remaining.join(ENTRY_DELIMITER).length
  if (newTotal > charLimitFor(target)) {
    throw new Error(
      `Replacement would put memory at ${newTotal}/${charLimitFor(target)} chars. Shorten or remove other entries first.`,
    )
  }

  const contentOut = remaining.join(ENTRY_DELIMITER)
  atomicWriteTarget(file, target, contentOut)

  // Drop old sqlite row; hermes may re-index later. Soft-fail ok.
  const sqliteReconciled = tryReconcileSqlite(memoryDir(dataRoot), target, content)

  return { replaced: true, sqliteReconciled }
}
