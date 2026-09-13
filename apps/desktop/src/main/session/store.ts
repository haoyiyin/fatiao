import { randomUUID } from 'crypto'
import { join, resolve, relative, isAbsolute } from 'path'
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync, renameSync } from 'fs'
import {
  dateStampLocal,
  sessionFolderName,
  allocateFolder,
  assertSafeSessionId,
} from './paths'

/** Reject paths that escape root (poisoned index relativeDir). */
function assertPathInside(absPath: string, root: string): string {
  const abs = resolve(absPath)
  const rootAbs = resolve(root)
  if (abs === rootAbs) throw new Error('Path escapes session root')
  const rel = relative(rootAbs, abs)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('Path escapes session root')
  }
  return abs
}

/** relativeDir is under dataRoot/sessions only (no .. / absolute). */
function resolveSessionDirAbs(relativeDir: string): string {
  if (typeof relativeDir !== 'string' || !relativeDir) {
    throw new Error('Invalid relativeDir')
  }
  const norm = relativeDir.replace(/\\/g, '/')
  if (norm.startsWith('/') || /^[A-Za-z]:/.test(norm)) {
    throw new Error('Invalid relativeDir')
  }
  const parts = norm.split('/').filter((p) => p.length > 0)
  if (parts.length === 0 || parts.some((p) => p === '.' || p === '..')) {
    throw new Error('Invalid relativeDir')
  }
  const root = sessionsDir()
  return assertPathInside(resolve(root, ...parts), root)
}

// ── Types ──

export interface SessionIndexEntry {
  sessionId: string
  /** Relative to dataRoot/sessions/, e.g. "20260805/143052" (legacy may still be Chinese short name) */
  relativeDir: string
  createdDate: string
  folderName: string
  createdAt: number
}

// ── Index ──

const INDEX_VERSION = 1

interface SessionIndex {
  version: number
  items: SessionIndexEntry[]
  /** Tombstoned sessionIds — deleted sessions must never be resurrected (delete is final). */
  deleted: string[]
}

// ── Internal state ──

let dataRoot: string | null = null

/**
 * Set the sessions dataRoot and run startup reconciliation. Returns the
 * sessionIds of ghost entries dropped (folders no longer exist on disk) so the
 * broadcast layer (sessionIpc.ts) can tell the renderer to prune them from its
 * own localStorage list. Idempotent and fail-safe.
 */
export function setSessionsDataRoot(root: string): string[] {
  dataRoot = root
  return reconcileIndex().droppedIds
}

export function getSessionsDataRoot(): string {
  return ensureDataRoot()
}

function ensureDataRoot(): string {
  if (!dataRoot) throw new Error('Sessions dataRoot not initialized')
  return dataRoot
}

function sessionsDir(): string {
  return join(ensureDataRoot(), 'sessions')
}

function indexPath(): string {
  return join(sessionsDir(), 'index.json')
}

// ── Index helpers ──

function loadIndex(): SessionIndex {
  const fp = indexPath()
  try {
    if (!existsSync(fp)) return { version: INDEX_VERSION, items: [], deleted: [] }
    const raw = readFileSync(fp, 'utf-8')
    const json = JSON.parse(raw)
    return {
      version: json.version ?? INDEX_VERSION,
      items: Array.isArray(json.items) ? json.items : [],
      deleted: Array.isArray(json.deleted) ? json.deleted : [],
    }
  } catch {
    return { version: INDEX_VERSION, items: [], deleted: [] }
  }
}

/** crash-atomic: write tmp then renameSync (same dir, pid suffix avoids cross-process clash) */
function atomicWriteFileSync(target: string, data: string): void {
  const tmp = `${target}.tmp-${process.pid}`
  writeFileSync(tmp, data, 'utf-8')
  renameSync(tmp, target)
}

function saveIndex(idx: SessionIndex): void {
  const dir = sessionsDir()
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  atomicWriteFileSync(indexPath(), JSON.stringify(idx, null, 2))
}

function appendIndexEntry(entry: SessionIndexEntry): void {
  const idx = loadIndex()
  idx.items.push(entry)
  saveIndex(idx)
}

/** Atomically drop the entry and record the tombstone in a single save (crash-safe). */
function markDeleted(sessionId: string): void {
  const idx = loadIndex()
  idx.items = idx.items.filter((it) => it.sessionId !== sessionId)
  const deleted = new Set(idx.deleted ?? [])
  deleted.add(sessionId)
  idx.deleted = [...deleted]
  saveIndex(idx)
}

// ── Public API ──

/** Look up an existing session by id. */
/** Absolute session folder under dataRoot/sessions, or null if missing/poisoned. */
export function resolveSessionAbsolutePath(sessionId: string): string | null {
  try {
    const entry = getSessionEntry(sessionId)
    if (!entry) return null
    return resolveSessionDirAbs(entry.relativeDir)
  } catch {
    return null
  }
}

export function getSessionEntry(sessionId: string): SessionIndexEntry | null {
  const safe = assertSafeSessionId(sessionId)
  const idx = loadIndex()
  return idx.items.find((it) => it.sessionId === safe) ?? null
}

/** True when a relativeDir resolves to an existing folder (ghost-safe). */
function sessionFolderExists(relativeDir: string): boolean {
  try {
    return existsSync(resolveSessionDirAbs(relativeDir))
  } catch {
    return false // poisoned/invalid relativeDir → treated as missing
  }
}

/**
 * Read-only set of session ids whose index entry still has a folder on disk.
 * Used by the mount-time pull reconcile (`session:reconcile`): the renderer
 * sends its list, main answers with the ids from this set so the renderer can
 * prune ghosts without relying on push-broadcast timing. Never mutates disk.
 */
export function listExistingSessionIds(): Set<string> {
  const idx = loadIndex()
  const existing = new Set<string>()
  for (const item of idx.items) {
    if (sessionFolderExists(item.relativeDir)) existing.add(item.sessionId)
  }
  return existing
}

export function listIndexEntries(): SessionIndexEntry[] {
  return [...loadIndex().items]
}

export function listDeletedIds(): Set<string> {
  return new Set(loadIndex().deleted ?? [])
}

/** True when the sessionId has been tombstoned by a previous delete. */
export function isSessionDeleted(sessionId: string): boolean {
  const safe = assertSafeSessionId(sessionId)
  const idx = loadIndex()
  return (idx.deleted ?? []).includes(safe)
}

/**
 * Idempotent: create or retrieve a per-session folder on disk.
 * - sessionId already in index → return existing (mkdir in case dir was lost)
 * - sessionId tombstoned → NEVER resurrect it; allocate a fresh sessionId and
 *   return it with `recreated: true` so callers can run visibly without
 *   falling back to the legacy workspace.
 * - Otherwise → sessionFolderName (YYYYMMDDHHmmss) → allocateFolder at
 *   sessionsDir() → mkdir → append index → return
 * firstMessage kept for IPC back-compat; ignored for naming.
 */
export interface EnsureSessionResult {
  sessionId: string
  relativeDir: string
  createdDate: string
  folderName: string
  absolutePath: string
  /** true when the requested id was tombstoned and a fresh id was allocated instead */
  recreated: boolean
}

export function ensureSessionDir(
  sessionId: string,
  _firstMessage?: string,
): EnsureSessionResult {
  const safe = assertSafeSessionId(sessionId)

  // Existing entry → idempotent
  const existing = getSessionEntry(safe)
  if (existing) {
    const absPath = resolveSessionDirAbs(existing.relativeDir)
    if (!existsSync(absPath)) mkdirSync(absPath, { recursive: true })
    return {
      sessionId: existing.sessionId,
      relativeDir: existing.relativeDir,
      createdDate: existing.createdDate,
      folderName: existing.folderName,
      absolutePath: absPath,
      recreated: false,
    }
  }

  // Tombstoned id → never resurrect. Allocate a fresh session id so the caller
  // still gets a real, visible session (no legacy-workspace fallback).
  if (isSessionDeleted(safe)) {
    const fresh = randomUUID()
    const result = ensureSessionDir(fresh)
    return { ...result, recreated: true }
  }

  const now = new Date()
  const createdDate = dateStampLocal(now)
  const folderName = sessionFolderName(now)

  const allocated = allocateFolder(sessionsDir(), folderName)
  const sessionDirAbs = join(sessionsDir(), allocated)
  mkdirSync(sessionDirAbs, { recursive: true })

  const relativeDir = allocated

  const entry: SessionIndexEntry = {
    sessionId: safe,
    relativeDir,
    createdDate,
    folderName: allocated,
    createdAt: Date.now(),
  }
  appendIndexEntry(entry)

  return {
    sessionId: safe,
    relativeDir,
    createdDate,
    folderName: allocated,
    absolutePath: sessionDirAbs,
    recreated: false,
  }
}

/**
 * Resolve the cwd for a pi agent session.
 * - sessionId with index entry → per-session folder under dataRoot/sessions/
 * - no entry (legacy) → shared dataRoot/workspace
 * Always ensures the directory exists.
 */
export function resolveSessionCwd(sessionId: string, dataRoot: string): string {
  const entry = getSessionEntry(sessionId)
  if (entry) {
    try {
      const abs = resolveSessionDirAbs(entry.relativeDir)
      if (!existsSync(abs)) mkdirSync(abs, { recursive: true })
      return abs
    } catch {
      // poisoned relativeDir → fall through to shared workspace
    }
  }
  // legacy fallback: sessions without index entry share dataRoot/workspace
  const legacy = join(dataRoot, 'workspace')
  if (!existsSync(legacy)) mkdirSync(legacy, { recursive: true })
  return legacy
}

/**
 * Delete a session folder (recursive) and remove its index entry.
 * Returns { removed: true } if anything was deleted, { removed: false } otherwise.
 */
export function deleteSessionDir(sessionId: string): { removed: boolean; relativeDir?: string } {
  const safe = assertSafeSessionId(sessionId)
  const existing = getSessionEntry(safe)

  if (existing) {
    try {
      const absPath = resolveSessionDirAbs(existing.relativeDir)
      if (existsSync(absPath)) rmSync(absPath, { recursive: true, force: true })
    } catch {
      // poisoned path or fs error — still drop index entry + tombstone
    }
    markDeleted(safe)
    return { removed: true, relativeDir: existing.relativeDir }
  }

  // No entry — still tombstone so a future ensureSessionDir can't resurrect an
  // already-deleted id (delete is final, idempotent).
  if (!isSessionDeleted(safe)) {
    const idx = loadIndex()
    idx.deleted = [...(idx.deleted ?? []), safe]
    saveIndex(idx)
  }
  return { removed: false }
}

export interface ReconcileResult {
  dropped: number
  kept: number
  /** sessionIds dropped as ghosts (folders missing) — consumed by the broadcast layer. */
  droppedIds: string[]
}

/**
 * Startup reconciliation: drop ghost index entries whose session folders no
 * longer exist on disk (e.g. a crash removed the folder but not the entry).
 * Never adopts orphan folders — those are user history left untouched.
 * Idempotent and fail-safe: an unreadable/missing sessions dir never drops data.
 */
export function reconcileIndex(): ReconcileResult {
  const idx = loadIndex()
  if (idx.items.length === 0) return { dropped: 0, kept: 0, droppedIds: [] }

  const dir = sessionsDir()
  if (!existsSync(dir)) return { dropped: 0, kept: idx.items.length, droppedIds: [] }

  const kept: SessionIndexEntry[] = []
  const droppedIds: string[] = []
  for (const item of idx.items) {
    if (sessionFolderExists(item.relativeDir)) kept.push(item)
    else droppedIds.push(item.sessionId)
  }

  if (droppedIds.length === 0) return { dropped: 0, kept: kept.length, droppedIds: [] }
  idx.items = kept
  saveIndex(idx)
  return { dropped: droppedIds.length, kept: kept.length, droppedIds }
}
