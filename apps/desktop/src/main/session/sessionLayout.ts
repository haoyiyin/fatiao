import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from 'fs'
import { createHash } from 'crypto'
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  win32 as pathWin32,
} from 'path'

interface PathApi {
  resolve(...paths: string[]): string
  relative(from: string, to: string): string
  dirname(p: string): string
  basename(p: string): string
  join(...paths: string[]): string
  isAbsolute(p: string): boolean
}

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
 * Relocated layout (Windows sandbox fallback only, see ARTIFACT_ROOT_FILE): the
 * same three artifacts under an app-owned base, recorded in a marker file so
 * every reader resolves them without knowing why they moved.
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

// ── relocated artifacts (sandbox fallback) ─────────────────────────
//
// The sandboxed worker runs with a Low-integrity token, so it may only write
// inside directories carrying the Low mandatory label. The host applies that
// label itself — but `icacls /setintegritylevel` needs WRITE_OWNER on the target,
// which the non-elevated host only has inside folders it owns. On a data root
// created by another account (installer, admin shell) the label silently fails
// and the worker dies flushing its transcript (EPERM, reported as a model error).
//
// For exactly that case the session's worker-writable artifacts move under an
// app-owned base — which the host always owns, so the label always applies — and
// ARTIFACT_ROOT_FILE records where. The classic in-session layout stays the
// default: no base configured, no marker written ⇒ nothing changes.

export const ARTIFACT_ROOT_FILE = '.artifact-root'

let artifactBase: string | undefined

/** Configure the app-owned relocation base (main process boot). */
export function setSessionArtifactBase(dir: string | undefined): void {
  artifactBase = dir ? dir.replace(/[\\/]+$/, '') : undefined
}

export function getSessionArtifactBase(): string | undefined {
  return artifactBase
}

const pathPosix = { resolve, relative, dirname, basename, join, isAbsolute }

function isWindowsAbsolutePath(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p) || /^\\\\/.test(p)
}

/**
 * Resolve symlinks for a path, falling back to the nearest existing ancestor
 * plus the remaining segments when the leaf does not exist yet. Mirrors what
 * the OS would resolve if the path were created at that location.
 */
function resolveRealPath(absPath: string, api: PathApi): string {
  try {
    return realpathSync.native(absPath)
  } catch {
    // Walk up until an existing ancestor resolves, then re-append the tail.
  }
  const tail: string[] = []
  let current = absPath
  while (true) {
    const parent = api.dirname(current)
    if (parent === current) break
    tail.unshift(api.basename(current))
    current = parent
    try {
      return api.join(realpathSync.native(current), ...tail)
    } catch {
      // keep walking up
    }
  }
  return absPath
}

interface ResolvedPathPair {
  rel: string
  api: PathApi
  absParent: string
  absCandidate: string
  useFs: boolean
}

/** Resolve both sides + symlinks, then compute the platform-relative path. */
function resolvePathPair(parent: string, candidate: string): ResolvedPathPair {
  const winStyle = isWindowsAbsolutePath(parent) && isWindowsAbsolutePath(candidate)
  const api: PathApi = winStyle ? pathWin32 : pathPosix
  const caseFold = winStyle || process.platform === 'win32' || process.platform === 'darwin'
  const absParent = api.resolve(parent)
  const absCandidate = api.resolve(candidate)
  const useFs = !winStyle || process.platform === 'win32'
  const realParent = useFs ? resolveRealPath(absParent, api) : absParent
  const realCandidate = useFs ? resolveRealPath(absCandidate, api) : absCandidate
  const fold = (value: string): string => (caseFold ? value.toLowerCase() : value)
  const rel = api.relative(fold(realParent), fold(realCandidate))
  return { rel, api, absParent, absCandidate, useFs }
}

function isChildRelative(rel: string, api: PathApi): boolean {
  return rel !== '' && !rel.startsWith('..') && !api.isAbsolute(rel)
}

/** Keep a marker from pointing the app at anywhere but the configured base. */
export function pathIsInside(parent: string, candidate: string): boolean {
  if (!parent.trim() || !candidate.trim()) return false
  const { rel, api } = resolvePathPair(parent, candidate)
  return rel === '' || isChildRelative(rel, api)
}

/** A dangling final symlink needs an explicit readlink check (realpath fails ENOENT). */
function symlinkTargetEscapesBase(
  baseAbs: string,
  candidateAbs: string,
  api: PathApi,
  caseFold: boolean,
): boolean {
  try {
    if (!lstatSync(candidateAbs).isSymbolicLink()) return false
    const link = readlinkSync(candidateAbs)
    const target = api.resolve(api.dirname(candidateAbs), link)
    const realBase = resolveRealPath(baseAbs, api)
    const realTarget = resolveRealPath(target, api)
    const fold = (value: string): string => (caseFold ? value.toLowerCase() : value)
    const rel = api.relative(fold(realBase), fold(realTarget))
    return !isChildRelative(rel, api)
  } catch {
    return false
  }
}

function isInsideBase(base: string, candidate: string): boolean {
  if (!base.trim() || !candidate.trim()) return false
  const winStyle = isWindowsAbsolutePath(base) && isWindowsAbsolutePath(candidate)
  const caseFold = winStyle || process.platform === 'win32' || process.platform === 'darwin'
  const { rel, api, absParent, absCandidate, useFs } = resolvePathPair(base, candidate)
  if (!isChildRelative(rel, api)) return false
  if (useFs && symlinkTargetEscapesBase(absParent, absCandidate, api, caseFold)) return false
  return true
}

/**
 * Pick the sandbox fallback base out of `candidates` (first that exists as a
 * string wins), skipping any that lives INSIDE the data root: a base there
 * inherits exactly the ownership problem it is supposed to dodge — the host
 * could not label the data root, so it cannot label a subfolder of it either.
 * Returns undefined when every candidate is unusable ⇒ no relocation.
 */
export function pickSessionArtifactBase(
  dataRoot: string,
  candidates: (string | undefined)[],
): string | undefined {
  for (const candidate of candidates) {
    const trimmed = candidate?.trim()
    if (!trimmed) continue
    const clean = trimmed.replace(/[\\/]+$/, '')
    if (dataRoot.trim() && pathIsInside(dataRoot, clean)) continue
    return clean
  }
  return undefined
}

/** Stable, human-browsable folder name for a session's relocated artifacts. */
function relocationName(sessionDir: string): string {
  const key = createHash('sha1').update(sessionDir.toLowerCase()).digest('hex').slice(0, 8)
  const leaf = basename(sessionDir).replace(/[^A-Za-z0-9._-]+/g, '_') || 'session'
  return `${leaf}-${key}`
}

/**
 * READ: the relocation root recorded for this session, when it is configured,
 * inside the base, and still on disk. A stale marker (folder deleted) or a
 * marker pointing outside the base resolves to undefined ⇒ classic layout.
 */
export function readSessionArtifactRoot(sessionDir: string): string | undefined {
  if (!artifactBase) return undefined
  try {
    const recorded = readFileSync(join(sessionDir, ARTIFACT_ROOT_FILE), 'utf8').trim()
    if (!recorded || !isInsideBase(artifactBase, recorded)) return undefined
    return isDir(recorded) ? recorded : undefined
  } catch {
    return undefined
  }
}

/**
 * WRITE: move one session's existing artifacts under the app-owned base and
 * record it in the session folder. Copies (never moves) so the classic location
 * keeps working as a read fallback, and never overwrites what is already there.
 * Returns the root, or undefined when relocation is not configured / failed —
 * in which case callers keep the classic layout.
 */
export function relocateSessionArtifacts(sessionDir: string): string | undefined {
  if (!artifactBase) return undefined
  try {
    const existing = readSessionArtifactRoot(sessionDir)
    const root = existing ?? join(artifactBase, relocationName(sessionDir))
    mkdirSync(root, { recursive: true })
    for (const name of [TRANSCRIPTS_DIR, LEGACY_TRANSCRIPTS_DIR, SUBAGENTS_DIR]) {
      const from = join(sessionDir, name)
      if (existsSync(from)) {
        cpSync(from, join(root, name), { recursive: true, force: false, errorOnExist: false })
      }
    }
    for (const name of [SUBAGENT_STATE_FILE, LEGACY_SUBAGENT_STATE_FILE]) {
      const from = join(sessionDir, name)
      const to = join(root, name)
      if (existsSync(from) && !existsSync(to)) {
        cpSync(from, to, { force: false, errorOnExist: false })
      }
    }
    writeFileSync(join(sessionDir, ARTIFACT_ROOT_FILE), `${root}\n`)
    return root
  } catch (err) {
    console.warn(`[${LABEL}] relocate failed`, (err as Error).message)
    return undefined
  }
}

/** The most recently recorded root for a session, when there is one. */
export function removeRelocatedArtifacts(sessionDir: string, recorded?: string): void {
  let root: string | undefined
  if (recorded !== undefined) {
    // Never trust a caller-supplied path: it must still live strictly inside
    // the configured relocation base (the marker is untrusted disk input).
    if (!artifactBase || !isInsideBase(artifactBase, recorded)) return
    root = recorded
  } else {
    root = readSessionArtifactRoot(sessionDir)
  }
  if (!root) return
  try {
    rmSync(root, { recursive: true, force: true })
  } catch (err) {
    console.warn(`[${LABEL}] remove relocated artifacts failed`, (err as Error).message)
  }
}

/** Where a session's artifacts live: the relocation root, else the session dir. */
function artifactBaseDir(sessionDir: string): string {
  return readSessionArtifactRoot(sessionDir) ?? sessionDir
}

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
    const base = artifactBaseDir(sessionDir)
    migrateDirIfNeeded(
      join(base, LEGACY_TRANSCRIPTS_DIR),
      join(base, TRANSCRIPTS_DIR),
      TRANSCRIPTS_DIR,
    )
    migrateDirIfNeeded(join(base, LEGACY_SUBAGENTS_DIR), join(base, SUBAGENTS_DIR), SUBAGENTS_DIR)
    migrateFileIfNeeded(
      join(base, LEGACY_SUBAGENT_STATE_FILE),
      join(base, SUBAGENT_STATE_FILE),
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
  const base = artifactBaseDir(sessionDir)
  const next = join(base, TRANSCRIPTS_DIR)
  if (isDir(next)) return next
  const legacy = join(base, LEGACY_TRANSCRIPTS_DIR)
  if (isDir(legacy)) return legacy
  return next
}

/** WRITE: migrate, then create + return the new transcripts dir. */
export function ensureTranscriptDir(sessionDir: string): string {
  const base = artifactBaseDir(sessionDir)
  migrateSessionLayoutIfNeeded(sessionDir)
  const dir = join(base, TRANSCRIPTS_DIR)
  mkdirSync(dir, { recursive: true })
  return dir
}

/** READ: the new subagent state file when it exists, else the legacy one, else new. */
export function resolveSubagentStateFile(sessionDir: string): string {
  const base = artifactBaseDir(sessionDir)
  const next = join(base, SUBAGENT_STATE_FILE)
  if (isFile(next)) return next
  const legacy = join(base, LEGACY_SUBAGENT_STATE_FILE)
  if (isFile(legacy)) return legacy
  return next
}

/** WRITE: migrate, then create + return the new subagents work dir. */
export function ensureSubagentsDir(sessionDir: string): string {
  const base = artifactBaseDir(sessionDir)
  migrateSessionLayoutIfNeeded(sessionDir)
  const dir = join(base, SUBAGENTS_DIR)
  mkdirSync(dir, { recursive: true })
  return dir
}
