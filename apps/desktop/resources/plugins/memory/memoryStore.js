// Markdown memory store (USER.md / MEMORY.md / failures.md) + atomic writes.
// Faithful port of src/main/memoryStore.ts. The pack owns its data dir, so every
// function that took `dataRoot` now takes `dir` (= api.dataDir).
//
// The FTS reconcile on remove/replace used to call memoryIndex.deleteMemory
// directly from the host store. Here the reconciler is injected (the pack wires
// it once better-sqlite3 resolved) to avoid an import cycle.

import { join, resolve, relative, isAbsolute } from 'node:path'
import { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync } from 'node:fs'

export const ENTRY_DELIMITER = '\n§\n'

export const DEFAULT_MEMORY_CHAR_LIMIT = 5000
export const DEFAULT_USER_CHAR_LIMIT = 5000

const TARGET_FILE = {
  user: 'USER.md',
  memory: 'MEMORY.md',
  failure: 'failures.md',
}

// ── Index reconciler (wired by extension.js / backend.js) ───────

let _reconcileIndex = () => false

export function setMemoryIndexReconciler(fn) {
  _reconcileIndex = typeof fn === 'function' ? fn : () => false
}

// ── Paths ──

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

function resolveTargetFile(dir, target) {
  const name = TARGET_FILE[target]
  if (!name) throw new Error('Invalid target')
  return assertInside(resolve(dir, name), dir)
}

// ── Parse ──

export function parseEntries(raw) {
  if (!raw || !raw.trim()) return []
  return raw
    .split(ENTRY_DELIMITER)
    .map((e) => e.trim())
    .filter(Boolean)
}

// ── Char limits ──

export function charLimitFor(target) {
  if (target === 'failure') return DEFAULT_MEMORY_CHAR_LIMIT * 2
  if (target === 'user') return DEFAULT_USER_CHAR_LIMIT
  return DEFAULT_MEMORY_CHAR_LIMIT
}

export function totalCharsForTarget(dir, target) {
  const file = resolveTargetFile(dir, target)
  if (!existsSync(file)) return 0
  const raw = readFileSync(file, 'utf8')
  const entries = parseEntries(raw)
  return entries.length ? entries.join(ENTRY_DELIMITER).length : 0
}

export function stripMetadata(text) {
  return text.replace(/\s*<!--\s*created=[\s\S]*?-->\s*$/u, '').trimEnd()
}

export function previewOf(entry, max = 200) {
  const s = stripMetadata(entry).replace(/\s+/g, ' ').trim()
  return s.length > max ? s.slice(0, max) + '…' : s
}

// ── Atomic write ──

export function atomicWriteTarget(file, target, contentOut) {
  const tmp = join(
    resolve(file, '..'),
    `.${TARGET_FILE[target]}.tmp-${Math.random().toString(36).slice(2)}`,
  )
  let lastErr = null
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
    } catch (e) {
      lastErr = e
      const code = e?.code
      const isTransient = code === 'EPERM' || code === 'EBUSY'
      if (!isTransient || attempt === 3) break
      const until = Date.now() + 50
      while (Date.now() < until) {
        // spin — bounded 50ms retry for transient Windows file locks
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

// ── Add ──

export function addMemoryEntry(dir, target, content, opts) {
  const body = content.trim()
  if (!body) return { ok: false, reason: 'empty', message: 'Content cannot be empty.' }

  mkdirSync(dir, { recursive: true })
  const file = resolveTargetFile(dir, target)

  let entry = body
  if (opts?.metadata?.created) {
    entry = `${body} <!-- created=${opts.metadata.created} -->`
  }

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

  const limit = charLimitFor(target)
  const newTotal = [...existingEntries, entry].join(ENTRY_DELIMITER).length

  if (newTotal > limit) {
    const strategy = opts?.overflow ?? 'auto-consolidate'

    if (strategy === 'fifo-evict') {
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
      atomicWriteTarget(file, target, remaining.join(ENTRY_DELIMITER))
      return { ok: true, added: true, entry }
    }

    return {
      ok: false,
      reason: 'over_limit',
      message: `Memory at ${totalCharsForTarget(dir, target)}/${limit} chars. Adding this entry (${body.length} chars) would exceed the limit.`,
      needsConsolidate: strategy === 'auto-consolidate' ? true : undefined,
    }
  }

  const newRaw = existing ? `${existing}${ENTRY_DELIMITER}${entry}` : entry
  atomicWriteTarget(file, target, newRaw)

  return { ok: true, added: true, entry }
}

// ── Find ──

export function findExactEntry(dir, target, content) {
  const file = resolveTargetFile(dir, target)
  if (!existsSync(file)) return { found: false }
  const entries = parseEntries(readFileSync(file, 'utf8'))
  const idx = entries.indexOf(content)
  if (idx === -1) return { found: false }
  return { found: true, raw: entries[idx] }
}

export function findEntriesBySubstring(dir, target, oldText) {
  const file = resolveTargetFile(dir, target)
  if (!existsSync(file)) return []
  const entries = parseEntries(readFileSync(file, 'utf8'))
  const results = []
  for (const e of entries) {
    const s = stripMetadata(e)
    if (s.includes(oldText)) {
      results.push({ target, raw: e, stripped: s })
    }
  }
  return results
}

// ── List ──

export function listMemoryEntries(dir) {
  const targets = ['user', 'memory', 'failure']
  const entries = []
  const counts = { user: 0, memory: 0, failure: 0 }

  for (const target of targets) {
    try {
      const f = resolveTargetFile(dir, target)
      if (!existsSync(f)) continue
      const list = parseEntries(readFileSync(f, 'utf8'))
      counts[target] = list.length
      for (const e of list) {
        entries.push({ target, content: e, preview: previewOf(e) })
      }
    } catch (err) {
      if (err instanceof Error && (err.message === 'Path escape' || err.message === 'Invalid target')) {
        throw err
      }
      throw new Error('Failed to read memory')
    }
  }

  return { entries, counts }
}

// ── Remove ──

/**
 * Locate an entry from the text a caller has. UI/agent callers naturally pass
 * the bare memory body, while the stored entry carries a trailing
 * `<!-- created=… -->` marker. Match in increasing tolerance:
 *   1. the exact stored entry (previous behaviour),
 *   2. the same text with surrounding whitespace ignored,
 *   3. the metadata-stripped body (a bare content string).
 * Returns -1 when nothing matches so callers keep the explicit not-found error.
 */
export function findMemoryEntryIndex(entries, content) {
  if (typeof content !== 'string' || content.length === 0) return -1
  let idx = entries.indexOf(content)
  if (idx !== -1) return idx
  const trimmed = content.trim()
  idx = entries.findIndex((e) => e.trim() === trimmed)
  if (idx !== -1) return idx
  const bare = stripMetadata(content).trim()
  return entries.findIndex((e) => stripMetadata(e).trim() === bare)
}

export function removeMemoryEntry(dir, target, content) {
  if (!content || content.length < 1 || content.length > 64000) {
    throw new Error('Entry content must be 1–64000 characters')
  }

  const file = resolveTargetFile(dir, target)

  if (!existsSync(file)) {
    throw new Error('Memory entry not found')
  }

  const entries = parseEntries(readFileSync(file, 'utf8'))
  const idx = findMemoryEntryIndex(entries, content)
  if (idx === -1) {
    throw new Error('Memory entry not found')
  }
  const matched = entries[idx]

  const remaining = entries.filter((_, i) => i !== idx)
  const contentOut = remaining.length ? remaining.join(ENTRY_DELIMITER) : ''

  const tmp = join(resolve(file, '..'), `.${TARGET_FILE[target]}.tmp-${Math.random().toString(36).slice(2)}`)
  try {
    writeFileSync(tmp, contentOut, 'utf8')
    try {
      renameSync(tmp, file)
    } catch {
      try { unlinkSync(file) } catch { /* ok */ }
      renameSync(tmp, file)
    }
  } finally {
    try { unlinkSync(tmp) } catch { /* ok */ }
  }

  const sqliteReconciled = _reconcileIndex(target, matched)

  return { removed: true, sqliteReconciled }
}

// ── Rewrite / replace ──

export function rewriteMemoryTarget(dir, target, entries) {
  if (entries.length === 0) {
    const file = resolveTargetFile(dir, target)
    atomicWriteTarget(file, target, '')
    return 0
  }
  atomicWriteTarget(resolveTargetFile(dir, target), target, entries.join(ENTRY_DELIMITER))
  return entries.length
}

export function replaceMemoryEntry(dir, target, content, newText) {
  if (!content || content.length < 1 || content.length > 64000) {
    throw new Error('Entry content must be 1–64000 characters')
  }
  const body = (newText ?? '').trim()
  if (!body || body.length > 64000) {
    throw new Error('Entry content must be 1–64000 characters')
  }

  const file = resolveTargetFile(dir, target)
  if (!existsSync(file)) {
    throw new Error('Memory entry not found')
  }

  const entries = parseEntries(readFileSync(file, 'utf8'))
  const idx = findMemoryEntryIndex(entries, content)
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
  const newTotal = remaining.join(ENTRY_DELIMITER).length
  if (newTotal > charLimitFor(target)) {
    throw new Error(
      `Replacement would put memory at ${newTotal}/${charLimitFor(target)} chars. Shorten or remove other entries first.`,
    )
  }

  atomicWriteTarget(file, target, remaining.join(ENTRY_DELIMITER))

  const sqliteReconciled = _reconcileIndex(target, old)

  return { replaced: true, sqliteReconciled }
}
