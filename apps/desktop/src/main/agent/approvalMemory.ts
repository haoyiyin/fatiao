/**
 * approvalMemory — the three-tier approval memory for auto-mode (M1b).
 *
 * WHY THIS EXISTS
 * Layer 0 (`approvalRules.ts`) escalates a call to `ask` when its SHAPE cannot
 * be decided deterministically. Without memory every occurrence of the same
 * shape is asked again — even seconds after the user approved it. This module
 * remembers an approval so the same shape is not asked twice, WITHOUT ever
 * widening what may run unreviewed.
 *
 * THREE TIERS (matching the product spec)
 *   (a) call    — the same call (tool + normalized args). NOT re-implemented:
 *                 the gate's existing 5-minute verdict cache IS the store. This
 *                 module reaches it through `setCallTierStore`, so the process
 *                 keeps exactly one per-call cache (no second TTL map).
 *   (b) session — the same SHAPE (tool + rule id) for the rest of the session.
 *                 In-memory only; gone when the process exits.
 *   (c) project — the same SHAPE for this project, persisted under the USER DATA
 *                 DIR (`<dataRoot>/agent/approval-memory.json`). NEVER written
 *                 into the repository — the key is the normalized project path
 *                 plus the shape, and the file lives beside the app's own data.
 *
 * HARD RULES (user-set, non-negotiable)
 *   * only a `recoverable` shape inside the session workspace may ever be
 *     remembered or auto-allowed;
 *   * a non-`recoverable` shape (irreversible OR unknown) is NEVER written to
 *     any tier — one mistaken approval must not auto-allow it forever;
 *   * `recoverability !== 'recoverable'` ⇒ every write is refused (selfchecked).
 *
 * SWITCH / SAFE BY DEFAULT
 * Nothing here runs unless Layer 0 is enabled (it is ON by default; roll it back
 * with `FATIAO_APPROVAL_RULES=0`): the wiring in `toolApproval.ts` only consults
 * it inside the rules block.
 * `FATIAO_APPROVAL_MEMORY=0` additionally disables the consult. With the rules
 * layer rolled back (`FATIAO_APPROVAL_RULES=0`) the gate is byte-for-byte unchanged.
 *
 * NO ELECTRON / NO NETWORK. Only node builtins, so plain-node selfchecks load it.
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, normalize, resolve, sep } from 'node:path'

// ── Types ─────────────────────────────────────────────────────────────────────

/** Same union as `approvalRules.Recoverability`; re-declared so this module
 *  imports nothing from the rules layer (no coupling, no import cycle). */
export type MemoryRecoverability = 'recoverable' | 'irreversible' | 'unknown'

/** `call` reuses the gate's verdict cache; `session` / `project` live here. */
export type MemoryScope = 'call' | 'session' | 'project'

export interface ApprovalMemoryRequest {
  toolName: string
  args?: unknown
  /** Layer-0 rule id that matched (the "shape"); a call with no rule uses 'none'. */
  shapeId?: string
  /** Human label for the shape (audit / list()). */
  label?: string
  recoverability: MemoryRecoverability
  /** True when the call's effects stay inside the session cwd. */
  inWorkspace?: boolean
  sessionId?: string
  /** Absolute session working directory = the project key (tier c). */
  projectPath?: string
}

export interface ApprovalMemoryEntry {
  /** Stable id used by revoke(): `<scope>:<owner>:<toolName>::<shapeId>`. */
  id: string
  scope: MemoryScope
  toolName: string
  shapeId: string
  label?: string
  sessionId?: string
  projectPath?: string
  createdAt: number
}

export interface ApprovalMemoryHit {
  scope: MemoryScope
  entry: ApprovalMemoryEntry
}

export type RememberResult =
  | { ok: true; scope: MemoryScope; id: string }
  | { ok: false; reason: string }

/**
 * The per-call tier bridge. `toolApproval.ts` injects its own verdict cache so
 * tier (a) is literally the existing 5-minute cache — this module never keeps a
 * second one. Absent a bridge, tier (a) simply never hits (no duplication).
 */
export interface CallTierStore {
  lookup(key: string): boolean
  remember(key: string): void
}

// ── State ─────────────────────────────────────────────────────────────────────

const MEMORY_VERSION = 1
const SESSION_LIMIT = 500
const PROJECT_LIMIT = 2_000

type StoredShape = { toolName: string; shapeId: string; label?: string; createdAt: number }

/** sessionId → (shapeKey → entry). In-memory only (tier b). */
const sessionStore = new Map<string, Map<string, StoredShape>>()
/** projectPathKey → (shapeKey → entry). Persisted (tier c). */
const projectStore = new Map<string, Map<string, StoredShape>>()
let projectLoaded = false
let callTierStore: CallTierStore | null = null
/** Test seam: point the persisted file at a temp dir. `null` = real dataRoot. */
let memoryDirOverride: string | null = null

// ── Switch ────────────────────────────────────────────────────────────────────

/**
 * Memory consult is ON by default, but only ever reached when Layer 0 is on.
 * `FATIAO_APPROVAL_MEMORY=0` turns it off independently for a fast rollback.
 */
export function approvalMemoryEnabled(): boolean {
  return process.env['FATIAO_APPROVAL_MEMORY'] !== '0'
}

// ── Paths / keys (pure) ───────────────────────────────────────────────────────

function dataRootDir(): string {
  const env = process.env['FATIAO_DATA_ROOT']?.trim()
  if (env) return env
  if (process.platform === 'win32') {
    return join(process.env['APPDATA'] || join(homedir(), 'AppData', 'Roaming'), 'Fatiao')
  }
  return join(homedir(), '.fatiao')
}

/** The persisted file lives under the USER DATA DIR, never in the repo. */
export function approvalMemoryFilePath(): string {
  const root = memoryDirOverride ?? join(dataRootDir(), 'agent')
  return join(root, 'approval-memory.json')
}

/** Normalize a project path into a stable key (case-insensitive on win32). */
export function normalizeProjectPath(p: string | undefined): string | null {
  const raw = String(p ?? '').trim()
  if (!raw) return null
  let abs = normalize(resolve(raw))
  if (abs.length > 1 && abs.endsWith(sep)) abs = abs.slice(0, -1)
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

function argsHash(args: unknown): string {
  let raw: string
  try {
    raw = JSON.stringify(args ?? null)
  } catch {
    raw = String(args)
  }
  return createHash('sha1').update(raw).digest('hex').slice(0, 16)
}

/**
 * The per-call key — IDENTICAL to the gate's verdict-cache key so tier (a) can
 * delegate to that cache. Kept here (and re-used by toolApproval) so the two
 * can never drift apart.
 */
export function callKeyFor(req: { sessionId?: string; toolName: string; args?: unknown }): string {
  return `${req.sessionId ?? '-'}|${req.toolName}|${argsHash(req.args)}`
}

function shapeKeyFor(req: { toolName: string; shapeId?: string }): string {
  return `${req.toolName}::${req.shapeId ?? 'none'}`
}

function entryId(scope: MemoryScope, owner: string, toolName: string, shapeId?: string): string {
  return `${scope}:${owner}:${toolName}::${shapeId ?? 'none'}`
}

function toEntry(scope: MemoryScope, owner: string, key: string, v: StoredShape): ApprovalMemoryEntry {
  const shapeId = key.slice(key.indexOf('::') + 2)
  const base: ApprovalMemoryEntry = {
    id: entryId(scope, owner, v.toolName, shapeId),
    scope,
    toolName: v.toolName,
    shapeId,
    createdAt: v.createdAt,
  }
  if (v.label !== undefined) base.label = v.label
  if (scope === 'session') base.sessionId = owner
  if (scope === 'project') base.projectPath = owner
  return base
}

// ── Persistence ───────────────────────────────────────────────────────────────

type MemoryFile = {
  version: number
  projects: Record<string, Record<string, StoredShape>>
}

function loadProjects(): void {
  if (projectLoaded) return
  projectLoaded = true
  const p = approvalMemoryFilePath()
  if (!existsSync(p)) return
  try {
    const doc = JSON.parse(readFileSync(p, 'utf8')) as unknown
    if (!doc || typeof doc !== 'object') return
    const projects = (doc as MemoryFile).projects
    if (!projects || typeof projects !== 'object') return
    for (const [pathKey, shapes] of Object.entries(projects)) {
      if (!shapes || typeof shapes !== 'object') continue
      const map = new Map<string, StoredShape>()
      for (const [shapeKey, v] of Object.entries(shapes)) {
        if (v && typeof v === 'object' && typeof (v as StoredShape).toolName === 'string') {
          map.set(shapeKey, v as StoredShape)
        }
      }
      projectStore.set(pathKey, map)
    }
  } catch {
    /* a corrupt file must not break a tool call — start empty */
    projectStore.clear()
  }
}

/** Write the project tier back to disk (best-effort; never throws). */
function persistProjects(): void {
  const p = approvalMemoryFilePath()
  const projects: Record<string, Record<string, StoredShape>> = {}
  for (const [pathKey, map] of projectStore) {
    const shapes: Record<string, StoredShape> = {}
    for (const [k, v] of map) shapes[k] = v
    projects[pathKey] = shapes
  }
  const doc: MemoryFile = { version: MEMORY_VERSION, projects }
  try {
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
  } catch {
    /* read-only disk / permission error: memory is a convenience, not a gate */
  }
}

function prune(map: Map<string, StoredShape>, limit: number): void {
  while (map.size > limit) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

// ── Call-tier bridge (tier a) ─────────────────────────────────────────────────

/** Wire tier (a) to the caller's own per-call store (toolApproval's cache). */
export function setCallTierStore(store: CallTierStore | null): void {
  callTierStore = store
}

// ── Check ─────────────────────────────────────────────────────────────────────

/**
 * May this call run without asking again? Returns the matching tier, or null.
 *
 * Fail-closed: anything but a `recoverable`, in-workspace call returns null, so
 * an irreversible shape can NEVER be auto-allowed even if it somehow reached a
 * store. Tiers are checked cheapest-first: call → session → project.
 */
export function shouldAutoAllow(req: ApprovalMemoryRequest): ApprovalMemoryHit | null {
  if (req.recoverability !== 'recoverable') return null
  if (req.inWorkspace !== true) return null

  const shape = shapeKeyFor(req)

  // (a) same call — delegate to the gate's existing 5-minute verdict cache.
  if (callTierStore) {
    const callKey = callKeyFor(req)
    try {
      if (callTierStore.lookup(callKey)) {
        return {
          scope: 'call',
          entry: {
            id: entryId('call', req.sessionId ?? req.toolName, req.toolName, req.shapeId),
            scope: 'call',
            toolName: req.toolName,
            shapeId: req.shapeId ?? 'none',
            createdAt: 0,
            ...(req.sessionId ? { sessionId: req.sessionId } : {}),
          },
        }
      }
    } catch {
      /* a broken bridge must never widen a decision */
    }
  }

  // (b) same shape this session.
  if (req.sessionId) {
    const cur = sessionStore.get(req.sessionId)?.get(shape)
    if (cur) return { scope: 'session', entry: toEntry('session', req.sessionId, shape, cur) }
  }

  // (c) same shape this project.
  const pathKey = normalizeProjectPath(req.projectPath)
  if (pathKey) {
    loadProjects()
    const cur = projectStore.get(pathKey)?.get(shape)
    if (cur) return { scope: 'project', entry: toEntry('project', pathKey, shape, cur) }
  }

  return null
}

// ── Remember ──────────────────────────────────────────────────────────────────

/**
 * Record an approval. REFUSES — for EVERY scope — when the shape is not
 * `recoverable` or is not inside the workspace. That is the hard constraint:
 * an irreversible shape must never enter any whitelist, so a single mistaken
 * approval cannot persist and auto-allow it later.
 *
 *   approve once  → scope 'session'  (this run only)
 *   "以后别问"    → scope 'project'  (persisted under the user data dir)
 *   same call     → scope 'call'     (delegated to the verdict cache)
 */
export function rememberApproval(req: ApprovalMemoryRequest, scope: MemoryScope): RememberResult {
  if (req.recoverability !== 'recoverable') {
    return { ok: false, reason: `not persistable: recoverability=${req.recoverability}` }
  }
  if (req.inWorkspace !== true) {
    return { ok: false, reason: 'not persistable: outside the session workspace' }
  }
  const shape = shapeKeyFor(req)
  const stored: StoredShape = {
    toolName: req.toolName,
    shapeId: req.shapeId ?? 'none',
    createdAt: Date.now(),
    ...(req.label ? { label: req.label } : {}),
  }

  if (scope === 'call') {
    if (!callTierStore) return { ok: false, reason: 'no call-tier store wired' }
    try {
      callTierStore.remember(callKeyFor(req))
    } catch {
      return { ok: false, reason: 'call-tier store failed' }
    }
    return { ok: true, scope: 'call', id: entryId('call', req.sessionId ?? req.toolName, req.toolName, req.shapeId) }
  }

  if (scope === 'session') {
    if (!req.sessionId) return { ok: false, reason: 'no session id for a session-scope approval' }
    let map = sessionStore.get(req.sessionId)
    if (!map) {
      map = new Map()
      sessionStore.set(req.sessionId, map)
    }
    map.set(shape, stored)
    prune(map, SESSION_LIMIT)
    return { ok: true, scope: 'session', id: entryId('session', req.sessionId, req.toolName, req.shapeId) }
  }

  // scope === 'project' (persisted)
  const pathKey = normalizeProjectPath(req.projectPath)
  if (!pathKey) return { ok: false, reason: 'no project path for a project-scope approval' }
  loadProjects()
  let map = projectStore.get(pathKey)
  if (!map) {
    map = new Map()
    projectStore.set(pathKey, map)
  }
  map.set(shape, stored)
  prune(map, PROJECT_LIMIT)
  persistProjects()
  return { ok: true, scope: 'project', id: entryId('project', pathKey, req.toolName, req.shapeId) }
}

// ── Inspect / revoke / clear ──────────────────────────────────────────────────

/** Every remembered entry, across both persisted and in-memory tiers. */
export function list(): ApprovalMemoryEntry[] {
  const out: ApprovalMemoryEntry[] = []
  for (const [sessionId, map] of sessionStore) {
    for (const [key, v] of map) out.push(toEntry('session', sessionId, key, v))
  }
  loadProjects()
  for (const [pathKey, map] of projectStore) {
    for (const [key, v] of map) out.push(toEntry('project', pathKey, key, v))
  }
  return out
}

/**
 * Remove one entry by the id returned from rememberApproval()/list().
 *
 * Matches by the COMPUTED id rather than splitting the string, because a
 * project-path owner is an absolute path that can itself contain the separator
 * (Windows `C:\…`). O(entries), and the stores are small by construction.
 */
export function revoke(id: string): boolean {
  const target = String(id ?? '')
  if (!target) return false
  const shapeOf = (key: string): string => key.slice(key.indexOf('::') + 2)
  for (const [sessionId, map] of sessionStore) {
    for (const [key, v] of map) {
      if (entryId('session', sessionId, v.toolName, shapeOf(key)) === target) {
        map.delete(key)
        if (map.size === 0) sessionStore.delete(sessionId)
        return true
      }
    }
  }
  loadProjects()
  for (const [pathKey, map] of projectStore) {
    for (const [key, v] of map) {
      if (entryId('project', pathKey, v.toolName, shapeOf(key)) === target) {
        map.delete(key)
        if (map.size === 0) projectStore.delete(pathKey)
        persistProjects()
        return true
      }
    }
  }
  return false
}

/** Forget everything (session + project). */
export function clear(): void {
  sessionStore.clear()
  projectStore.clear()
  projectLoaded = true
  persistProjects()
}

// ── Test seams ────────────────────────────────────────────────────────────────

/** Point the persisted file at a temp dir (null = the real user data dir). */
export function setApprovalMemoryDirForTest(dir: string | null): void {
  memoryDirOverride = dir
}

/** Drop in-memory state + the loaded flag. Does NOT touch the call-tier bridge. */
export function __resetApprovalMemoryForTest(): void {
  sessionStore.clear()
  projectStore.clear()
  projectLoaded = false
}
