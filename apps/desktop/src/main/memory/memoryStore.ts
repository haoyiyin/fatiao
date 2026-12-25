// Markdown memory store (USER.md / MEMORY.md / failures.md) + atomic writes.
// Host-owned port of the legacy memory pack memoryStore.js.
//
// Zero-migration disk compatibility:
//   default bot  -> <dataRoot>/agent/plugins/memory/data
//   custom bot   -> <dataRoot>/bots/<botId>/memory
// Every caller resolves one of those through memoryDirForBot.

import { join, resolve, relative, isAbsolute } from 'node:path'
import { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync, rmSync } from 'node:fs'

import { closeMemoryDb } from './memoryDb'

export const ENTRY_DELIMITER = '\n§\n'

export const DEFAULT_MEMORY_CHAR_LIMIT = 5000
export const DEFAULT_USER_CHAR_LIMIT = 5000

export type MemoryTarget = 'user' | 'memory' | 'failure'

const TARGET_FILE: Record<MemoryTarget, string> = {
  user: 'USER.md',
  memory: 'MEMORY.md',
  failure: 'failures.md',
}

// ── Index reconciler ───────────────────────────────────────────────

export type MemoryIndexReconciler = (dir: string, target: string, content: string) => boolean
export type MemoryIndexUpserter = (
  dir: string,
  target: string,
  content: string,
  oldContent?: string,
) => boolean

let _reconcileIndex: MemoryIndexReconciler = () => false
let _upsertIndex: MemoryIndexUpserter = () => false

export function setMemoryIndexReconciler(fn: MemoryIndexReconciler | null | undefined): void {
  _reconcileIndex = typeof fn === 'function' ? fn : () => false
}

export function setMemoryIndexUpserter(fn: MemoryIndexUpserter | null | undefined): void {
  _upsertIndex = typeof fn === 'function' ? fn : () => false
}

/** Push every Markdown entry of one bot dir into its FTS index. Returns rows synced. */
export function syncMarkdownToIndex(dir: string): number {
  let synced = 0
  for (const target of ['user', 'memory', 'failure'] as MemoryTarget[]) {
    try {
      const file = resolveTargetFile(dir, target)
      if (!existsSync(file)) continue
      for (const entry of parseEntries(readFileSync(file, 'utf8'))) {
        if (_upsertIndex(dir, target, stripMetadata(entry))) synced++
      }
    } catch {
      /* best-effort */
    }
  }
  return synced
}

// ── Bot partition (#250) ───────────────────────────────────────────
//
// Long-term memory is partitioned per bot. `default` (or an omitted id) keeps
// the directory it always had, so a pre-#250 install reads and writes the exact
// same files with nothing moved; every other bot lives under
// `<dataRoot>/bots/<botId>/memory/` — the same folder the host materializes in
// `bots/ipc.ts`. Every path that reaches the store or the FTS index comes from
// `memoryDirForBot`, so there is one place a botId becomes a path.

export const DEFAULT_BOT_ID = 'default'

/** Letters, digits, `_`, `-`, 1–64 chars: no dots ⇒ no traversal, no separators. */
const BOT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

/** Reject an id that could become a path segment or an escape. Returns it unchanged. */
export function assertSafeBotId(id: unknown): string {
  if (typeof id !== 'string') throw new Error('botId must be a string')
  if (id !== id.trim() || id.length === 0) throw new Error('botId must be a non-empty trimmed string')
  if (!BOT_ID_PATTERN.test(id)) throw new Error(`botId must match ${BOT_ID_PATTERN.source}`)
  return id
}

/**
 * The memory directory of one bot.
 * `default` → `legacyDir` (unchanged); any other bot → `<dataRoot>/bots/<id>/memory`.
 */
export function memoryDirForBot(
  dataRoot: string,
  botId?: string | null,
  legacyDir?: string | null,
): string {
  const safe = assertSafeBotId(botId === undefined || botId === null || botId === '' ? DEFAULT_BOT_ID : botId)
  if (safe === DEFAULT_BOT_ID) {
    if (!legacyDir) throw new Error('memoryDirForBot: legacyDir is required for the default bot')
    return resolve(legacyDir)
  }
  if (typeof dataRoot !== 'string' || dataRoot.trim() === '') {
    throw new Error('memoryDirForBot: dataRoot must be a non-empty string')
  }
  return join(resolve(dataRoot), 'bots', safe, 'memory')
}

/**
 * Where session transcripts of one bot live. `default` → `<dataRoot>` (its
 * sessions are `<dataRoot>/sessions`, the pre-#250 location); other bots →
 * `<dataRoot>/bots/<botId>` (their sessions are `<dataRoot>/bots/<id>/sessions`).
 */
export function sessionRootForBot(dataRoot: string, botId?: string | null): string {
  const safe = assertSafeBotId(botId === undefined || botId === null || botId === '' ? DEFAULT_BOT_ID : botId)
  if (safe === DEFAULT_BOT_ID) return resolve(dataRoot)
  return join(resolve(dataRoot), 'bots', safe)
}

/** `main` → `default`, `main_<botId>` → `<botId>`, anything else → null. */
export function botIdFromSessionId(sessionId: unknown): string | null {
  if (typeof sessionId !== 'string') return null
  if (sessionId === 'main') return DEFAULT_BOT_ID
  const m = /^main_([A-Za-z0-9_-]{1,64})$/.exec(sessionId)
  return m ? m[1] : null
}

interface SessionIndexRow {
  sessionId?: unknown
  botId?: unknown
}

/** `<dataRoot>/sessions/index.json` → the row's `botId`, or null. Soft-fails. */
export function readSessionBotId(dataRoot: string, sessionId: unknown): string | null {
  if (!dataRoot || typeof sessionId !== 'string' || !sessionId) return null
  try {
    const raw = readFileSync(join(resolve(dataRoot), 'sessions', 'index.json'), 'utf8')
    const items = (JSON.parse(raw) as { items?: unknown })?.items
    if (!Array.isArray(items)) return null
    const row = (items as SessionIndexRow[]).find((it) => it && it.sessionId === sessionId)
    return row && typeof row.botId === 'string' && row.botId ? row.botId : null
  } catch {
    return null
  }
}

/**
 * Which bot a run/session belongs to. Same precedence as the host
 * (`session/paths.ts#resolveBotId`): explicit param → session index row → the
 * `main_<botId>` id shape → `default`. Unknown/unsafe explicit ids throw rather
 * than silently reading the wrong partition.
 */
export function resolveBotId(explicit: unknown, sessionId?: unknown, dataRoot?: string): string {
  if (typeof explicit === 'string' && explicit) return assertSafeBotId(explicit)
  const fromIndex = readSessionBotId(dataRoot ?? '', sessionId)
  if (fromIndex) return assertSafeBotId(fromIndex)
  return botIdFromSessionId(sessionId) ?? DEFAULT_BOT_ID
}

/**
 * Drop one bot's memory partition: close every open sqlite handle inside it
 * FIRST (win32 cannot unlink a live WAL), then remove the directory. `default`
 * is refused unless the caller explicitly passes `force: true` (the bot-delete
 * cascade does, after it has verified another bot survives).
 */
export function deleteBotMemory(
  dataRoot: string,
  botId: string,
  opts?: { force?: boolean; legacyDir?: string | null },
): { ok: boolean; botId: string; dir?: string; error?: string; removed?: boolean } {
  const safe = assertSafeBotId(botId)
  if (safe === DEFAULT_BOT_ID) {
    if (opts?.force !== true) {
      return { ok: false, botId: safe, error: 'refusing to delete the default bot memory' }
    }
    if (typeof dataRoot !== 'string' || dataRoot.trim() === '') {
      return { ok: false, botId: safe, error: 'deleteBotMemory: dataRoot must be a non-empty string' }
    }
    const dir = resolve(opts.legacyDir ?? join(resolve(dataRoot), 'agent', 'plugins', 'memory', 'data'))
    closeMemoryDb(dir)
    try {
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
    } catch (err) {
      return { ok: false, botId: safe, dir, error: err instanceof Error ? err.message : String(err) }
    }
    return { ok: true, botId: safe, dir, removed: true }
  }
  // Throws on missing dataRoot — never let `resolve('')` (= cwd) become the
  // parent of a recursive delete.
  const dir = memoryDirForBot(dataRoot, safe, null)
  closeMemoryDb(dir)
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch (err) {
    return { ok: false, botId: safe, dir, error: err instanceof Error ? err.message : String(err) }
  }
  return { ok: true, botId: safe, dir, removed: true }
}

// ── Paths ──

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

function resolveTargetFile(dir: string, target: string): string {
  const name = TARGET_FILE[target as MemoryTarget]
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

// ── Char limits ──

export function charLimitFor(target: string): number {
  if (target === 'failure') return DEFAULT_MEMORY_CHAR_LIMIT * 2
  if (target === 'user') return DEFAULT_USER_CHAR_LIMIT
  return DEFAULT_MEMORY_CHAR_LIMIT
}

export function totalCharsForTarget(dir: string, target: string): number {
  const file = resolveTargetFile(dir, target)
  if (!existsSync(file)) return 0
  const raw = readFileSync(file, 'utf8')
  const entries = parseEntries(raw)
  return entries.length ? entries.join(ENTRY_DELIMITER).length : 0
}

export function stripMetadata(text: string): string {
  return text.replace(/\s*<!--\s*created=[\s\S]*?-->\s*$/u, '').trimEnd()
}

export function previewOf(entry: string, max = 200): string {
  const s = stripMetadata(entry).replace(/\s+/g, ' ').trim()
  return s.length > max ? s.slice(0, max) + '…' : s
}

// ── Atomic write ──

export function atomicWriteTarget(file: string, target: string, contentOut: string): void {
  const tmp = join(
    resolve(file, '..'),
    `.${TARGET_FILE[target as MemoryTarget]}.tmp-${Math.random().toString(36).slice(2)}`,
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
    } catch (e) {
      lastErr = e
      const code = (e as NodeJS.ErrnoException | null)?.code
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

export interface AddMemoryEntryOpts {
  metadata?: { created?: string }
  overflow?: 'auto-consolidate' | 'fifo-evict' | string
}

export interface AddMemoryEntryResult {
  ok: boolean
  added?: boolean
  reason?: string
  message?: string
  entry?: string
  needsConsolidate?: boolean
}

export function addMemoryEntry(
  dir: string,
  target: MemoryTarget | string,
  content: string,
  opts?: AddMemoryEntryOpts,
): AddMemoryEntryResult {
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
      _upsertIndex(dir, target, stripMetadata(entry))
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
  _upsertIndex(dir, target, stripMetadata(entry))

  return { ok: true, added: true, entry }
}

// ── Find ──

export function findExactEntry(dir: string, target: MemoryTarget | string, content: string): { found: boolean; raw?: string } {
  const file = resolveTargetFile(dir, target)
  if (!existsSync(file)) return { found: false }
  const entries = parseEntries(readFileSync(file, 'utf8'))
  const idx = entries.indexOf(content)
  if (idx === -1) return { found: false }
  return { found: true, raw: entries[idx] }
}

export interface SubstringMatch {
  target: string
  raw: string
  stripped: string
}

export function findEntriesBySubstring(dir: string, target: MemoryTarget | string, oldText: string): SubstringMatch[] {
  const file = resolveTargetFile(dir, target)
  if (!existsSync(file)) return []
  const entries = parseEntries(readFileSync(file, 'utf8'))
  const results: SubstringMatch[] = []
  for (const e of entries) {
    const s = stripMetadata(e)
    if (s.includes(oldText)) {
      results.push({ target, raw: e, stripped: s })
    }
  }
  return results
}

// ── List ──

export interface MemoryEntryView {
  target: string
  content: string
  preview: string
}

export interface ListMemoryEntriesResult {
  entries: MemoryEntryView[]
  counts: { user: number; memory: number; failure: number }
}

export function listMemoryEntries(dir: string): ListMemoryEntriesResult {
  const targets: MemoryTarget[] = ['user', 'memory', 'failure']
  const entries: MemoryEntryView[] = []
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
export function findMemoryEntryIndex(entries: string[], content: string): number {
  if (typeof content !== 'string' || content.length === 0) return -1
  let idx = entries.indexOf(content)
  if (idx !== -1) return idx
  const trimmed = content.trim()
  idx = entries.findIndex((e) => e.trim() === trimmed)
  if (idx !== -1) return idx
  const bare = stripMetadata(content).trim()
  return entries.findIndex((e) => stripMetadata(e).trim() === bare)
}

export function removeMemoryEntry(
  dir: string,
  target: MemoryTarget | string,
  content: string,
): { removed: boolean; sqliteReconciled: boolean } {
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

  const tmp = join(resolve(file, '..'), `.${TARGET_FILE[target as MemoryTarget]}.tmp-${Math.random().toString(36).slice(2)}`)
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

  const sqliteReconciled = _reconcileIndex(dir, target, matched)

  return { removed: true, sqliteReconciled }
}

// ── Rewrite / replace ──

export function rewriteMemoryTarget(dir: string, target: MemoryTarget | string, entries: string[]): number {
  if (entries.length === 0) {
    const file = resolveTargetFile(dir, target)
    atomicWriteTarget(file, target, '')
    return 0
  }
  atomicWriteTarget(resolveTargetFile(dir, target), target, entries.join(ENTRY_DELIMITER))
  return entries.length
}

export function replaceMemoryEntry(
  dir: string,
  target: MemoryTarget | string,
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
  _upsertIndex(dir, target, stripMetadata(next), stripMetadata(old))

  const sqliteReconciled = _reconcileIndex(dir, target, old)

  return { replaced: true, sqliteReconciled }
}
