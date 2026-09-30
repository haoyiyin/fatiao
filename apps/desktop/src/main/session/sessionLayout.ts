import { existsSync, mkdirSync, readdirSync, renameSync, rmdirSync, statSync } from 'fs'
import { join } from 'path'

/**
 * Single source of truth for the on-disk artifacts a session folder holds.
 *
 * Users browse these directories, so nothing here may carry the name of the
 * vendored agent runtime. The old names are only kept as a read fallback plus a
 * one-time silent migration, so an existing data dir keeps every transcript.
 *
 * New layout (written by everything from now on):
 *   <sessionDir>/transcripts/*.jsonl      model transcripts
 *   <sessionDir>/subagents/<agentId>/     per-subagent work dirs
 *   <sessionDir>/subagents-state.json     subagent dock snapshot
 *
 * Legacy layout (read-only fallback, migrated on first write):
 *   <sessionDir>/pi-sessions/
 *   <sessionDir>/pi-subagents/
 *   <sessionDir>/pi-subagents-state.json
 */
export const TRANSCRIPTS_DIR = 'transcripts'
export const SUBAGENTS_DIR = 'subagents'
export const SUBAGENT_STATE_FILE = 'subagents-state.json'

export const LEGACY_TRANSCRIPTS_DIR = 'pi-sessions'
export const LEGACY_SUBAGENTS_DIR = 'pi-subagents'
export const LEGACY_SUBAGENT_STATE_FILE = 'pi-subagents-state.json'

const LABEL = 'sessionLayout'

// ── helpers ────────────────────────────────────────────────────────

function statDir(path: string): { exists: boolean; entries: string[] } {
  try {
    return { exists: true, entries: readdirSync(path) }
  } catch {
    return { exists: false, entries: [] }
  }
}

function tryRename(from: string, to: string, label: string): boolean {
  try {
    renameSync(from, to)
    return true
  } catch (err) {
    console.warn(`[${LABEL}] migrate ${label}: rename failed`, (err as Error).message)
    return false
  }
}

/** Only ever removes an EMPTY dir — a failed rmdir means "still has data". */
function tryRmdir(dir: string, label: string): boolean {
  try {
    rmdirSync(dir)
    return true
  } catch (err) {
    console.warn(`[${LABEL}] migrate ${label}: rmdir failed`, (err as Error).message)
    return false
  }
}

/**
 * Move ONE entry tree child by child. Only used when the new dir already
 * exists (a half-finished migration or a raced mkdir) and the legacy dir is
 * not empty, so a plain rename cannot work. Never overwrites and never
 * deletes: a colliding name keeps whatever the new dir already had.
 */
function mergeDirInto(legacyDir: string, nextDir: string, label: string): void {
  const { entries } = statDir(legacyDir)
  for (const entry of entries) {
    const from = join(legacyDir, entry)
    const to = join(nextDir, entry)
    if (existsSync(to)) continue
    tryRename(from, to, `${label}/${entry}`)
  }
  const after = statDir(legacyDir)
  if (after.exists && after.entries.length === 0) tryRmdir(legacyDir, `${label} (empty)`)
}

function migrateDirIfNeeded(legacyDir: string, nextDir: string, label: string): void {
  if (!existsSync(legacyDir)) return
  if (!existsSync(nextDir)) {
    tryRename(legacyDir, nextDir, label)
    return
  }
  // Both exist. An empty new dir is what a racing mkdir leaves behind — drop it
  // (rmdir only succeeds when empty) and retry the atomic rename.
  const next = statDir(nextDir)
  if (next.exists && next.entries.length === 0) {
    tryRmdir(nextDir, `${label} (empty new)`)
    if (!existsSync(nextDir) && tryRename(legacyDir, nextDir, label)) return
  }
  mergeDirInto(legacyDir, nextDir, label)
}

function migrateFileIfNeeded(legacyFile: string, nextFile: string, label: string): void {
  if (!existsSync(legacyFile)) return
  if (!existsSync(nextFile)) {
    tryRename(legacyFile, nextFile, label)
    return
  }
  console.warn(`[${LABEL}] migrate ${label}: both old and new exist, keeping new (old left in place)`)
}

// ── migration ──────────────────────────────────────────────────────

/**
 * Idempotent, concurrency-safe migration of one session folder's artifacts.
 *
 * Rules (same policy as agentPaths.migrateAgentLayoutIfNeeded):
 * - old exists and new does NOT → renameSync (atomic)
 * - only an EMPTY new dir may be removed, to unblock the rename
 * - both exist with content → merge what is missing, never overwrite
 * - errors are caught and logged; this NEVER throws (a boot or a write must not
 *   die over a rename) and NEVER deletes user content
 * - safe to call many times and from several processes/seats at once: the
 *   rename is atomic, the loser of a race finds the new dir already in place
 */
export function migrateSessionLayoutIfNeeded(sessionDir: string): void {
  try {
    migrateDirIfNeeded(
      join(sessionDir, LEGACY_TRANSCRIPTS_DIR),
      join(sessionDir, TRANSCRIPTS_DIR),
      TRANSCRIPTS_DIR,
    )
    migrateDirIfNeeded(join(sessionDir, LEGACY_SUBAGENTS_DIR), join(sessionDir, SUBAGENTS_DIR), SUBAGENTS_DIR)
    migrateFileIfNeeded(
      join(sessionDir, LEGACY_SUBAGENT_STATE_FILE),
      join(sessionDir, SUBAGENT_STATE_FILE),
      SUBAGENT_STATE_FILE,
    )
  } catch (err) {
    console.warn(`[${LABEL}] migrate failed`, (err as Error).message)
  }
}

// ── resolvers ──────────────────────────────────────────────────────

/** Type-checked so a stray file at the new path can never shadow real data. */
function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/** READ: the new transcripts dir when it exists, else the legacy one, else new. */
export function resolveTranscriptDir(sessionDir: string): string {
  const next = join(sessionDir, TRANSCRIPTS_DIR)
  if (isDir(next)) return next
  const legacy = join(sessionDir, LEGACY_TRANSCRIPTS_DIR)
  if (isDir(legacy)) return legacy
  return next
}

/** WRITE: migrate, then create + return the new transcripts dir. */
export function ensureTranscriptDir(sessionDir: string): string {
  migrateSessionLayoutIfNeeded(sessionDir)
  const dir = join(sessionDir, TRANSCRIPTS_DIR)
  mkdirSync(dir, { recursive: true })
  return dir
}

/** READ: the new subagent state file when it exists, else the legacy one, else new. */
export function resolveSubagentStateFile(sessionDir: string): string {
  const next = join(sessionDir, SUBAGENT_STATE_FILE)
  if (isFile(next)) return next
  const legacy = join(sessionDir, LEGACY_SUBAGENT_STATE_FILE)
  if (isFile(legacy)) return legacy
  return next
}

/** WRITE: migrate, then create + return the new subagents work dir. */
export function ensureSubagentsDir(sessionDir: string): string {
  migrateSessionLayoutIfNeeded(sessionDir)
  const dir = join(sessionDir, SUBAGENTS_DIR)
  mkdirSync(dir, { recursive: true })
  return dir
}
