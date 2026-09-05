import { join, resolve, relative, isAbsolute } from 'path'
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync, renameSync } from 'fs'
import {
  folderNameFromTime,
  dateStampLocal,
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
}

// ── Internal state ──

let dataRoot: string | null = null

export function setSessionsDataRoot(root: string): void {
  dataRoot = root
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
    if (!existsSync(fp)) return { version: INDEX_VERSION, items: [] }
    const raw = readFileSync(fp, 'utf-8')
    const json = JSON.parse(raw)
    return { version: json.version ?? INDEX_VERSION, items: Array.isArray(json.items) ? json.items : [] }
  } catch {
    return { version: INDEX_VERSION, items: [] }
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

function removeIndexEntry(sessionId: string): void {
  const idx = loadIndex()
  idx.items = idx.items.filter((it) => it.sessionId !== sessionId)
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

/**
 * Idempotent: create or retrieve a per-session folder on disk.
 * - sessionId already in index → return existing (mkdir in case dir was lost)
 * - Otherwise → shared Date → dateStampLocal + folderNameFromTime (HHmmss) →
 *   allocateFolder → mkdir session dir → append index → return
 * firstMessage kept for IPC back-compat; ignored for naming.
 */
export function ensureSessionDir(
  sessionId: string,
  _firstMessage?: string,
): {
  sessionId: string
  relativeDir: string
  createdDate: string
  folderName: string
  absolutePath: string
} {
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
    }
  }

  const now = new Date()
  const createdDate = dateStampLocal(now)
  const folderName = folderNameFromTime(now)

  const dateDirAbs = join(sessionsDir(), createdDate)
  if (!existsSync(dateDirAbs)) mkdirSync(dateDirAbs, { recursive: true })

  const allocated = allocateFolder(dateDirAbs, folderName)
  const sessionDirAbs = join(dateDirAbs, allocated)
  mkdirSync(sessionDirAbs, { recursive: true })

  const relativeDir = relative(sessionsDir(), sessionDirAbs)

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
      // poisoned path or fs error — still drop index entry
    }
    removeIndexEntry(safe)
    return { removed: true, relativeDir: existing.relativeDir }
  }

  return { removed: false }
}
