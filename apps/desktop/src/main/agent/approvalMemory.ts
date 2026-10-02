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
 *   * only a `recoverable` shape may ever be remembered or auto-allowed. The
 *     in-workspace test is NO LONGER a condition for remembering (C.1): a
 *     recoverable call outside the session cwd — e.g. a benign plugin fetch or a
 *     skill read whose path sits under dataRoot — used to be silently un-
 *     whitelistable, so "这类以后别问" did nothing for it. `inWorkspace` is still
 *     reported to consumers (audit, card) but no longer blocks a memory write;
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

function entryId(scope: MemoryScope, owner: string, toolName: string, shapeId?: string): string {
  return `${scope}:${owner}:${toolName}::${shapeId ?? 'none'}`
}

/** The shape portion of a stored key (`tool::<shape>` → `<shape>`; keeps the
 *  `#args=…` suffix when present so ids stay unique across arg variants). */
function shapeIdFromKey(key: string): string {
  return key.slice(key.indexOf('::') + 2)
}

/** A shape id that can key PROJECT memory: present, non-empty and not 'none'. */
function hasConcreteShapeId(shapeId: string | undefined): boolean {
  const s = (shapeId ?? '').trim()
  return s !== '' && s !== 'none'
}

/**
 * Wave 5 高-2 — a full, order-independent hash of the arguments. The old
 * `targetFingerprint` keyed a shape-less call by only the FIRST word of its
 * command (`cmd=cat`), the host of a url, or the basename of a path, so
 * `bash "cat notes.md"` and `bash "cat secrets.md"` collided on `bash::none#cmd=cat`
 * and the second rode the first's approval. Two calls with different args MUST
 * NOT share a key.
 *
 * `stableStringify` sorts object keys recursively before hashing, so arg key
 * order cannot change the key either.
 */
function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') {
    try {
      return JSON.stringify(v) ?? 'undefined'
    } catch {
      return String(v)
    }
  }
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`
  const o = v as Record<string, unknown>
  const keys = Object.keys(o).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`).join(',')}}`
}

/** sha1 over the stable serialization, first 16 hex chars (grep-friendly, collision-safe). */
function stableArgsHash(args: unknown): string {
  let raw: string
  try {
    raw = stableStringify(args ?? null)
  } catch {
    raw = String(args)
  }
  return createHash('sha1').update(raw).digest('hex').slice(0, 16)
}

/**
 * The shape key for one call, by scope.
 *
 * SESSION — an `approve` answer whitelists THIS call for the rest of the run
 * ("批准 = allow this one call", see approvalAsk.ts), so the key folds in a
 * stable hash of the FULL args. Wave 5 高-2: without it, `bash "cat notes.md"`
 * and `bash "cat secrets.md"` both keyed `bash::none#cmd=cat` (the old coarse
 * first-word fingerprint) and the second rode the first's approval.
 *
 * PROJECT — an `always` (这类以后别问) answer whitelists the KIND for the project
 * (`rememberApproval` already requires a concrete shape id there), so the key
 * stays shape-level: the same shape with different args intentionally shares.
 */
function shapeKeyFor(
  req: { toolName: string; shapeId?: string; args?: unknown },
  scope: MemoryScope,
): string {
  if (scope === 'project') return `${req.toolName}::${req.shapeId}`
  const shape = hasConcreteShapeId(req.shapeId) ? req.shapeId : 'none'
  return `${req.toolName}::${shape}#args=${stableArgsHash(req.args)}`
}

function toEntry(scope: MemoryScope, owner: string, key: string, v: StoredShape): ApprovalMemoryEntry {
  const shapeId = shapeIdFromKey(key)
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
 * Fail-closed: anything but a `recoverable` call returns null, so an irreversible
 * (or unknown-recoverability) shape can NEVER be auto-allowed even if it somehow
 * reached a store. `inWorkspace` no longer gates the consult (C.1) — only
 * recoverability does. Tiers are checked cheapest-first: call → session → project.
 *
 * Wave 5 高-2: the SESSION key folds in a stable hash of the FULL args, so a
 * session entry can never widen one command/url/file into a different one of
 * the same tool; the PROJECT key stays shape-level (a concrete shape id is
 * already required there — "这类以后别问" means the KIND).
 */
export function shouldAutoAllow(req: ApprovalMemoryRequest): ApprovalMemoryHit | null {
  if (req.recoverability !== 'recoverable') return null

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

  // (b) same call this session.
  if (req.sessionId) {
    const shape = shapeKeyFor(req, 'session')
    const cur = sessionStore.get(req.sessionId)?.get(shape)
    if (cur) return { scope: 'session', entry: toEntry('session', req.sessionId, shape, cur) }
  }

  // (c) same shape this project.
  const pathKey = normalizeProjectPath(req.projectPath)
  if (pathKey) {
    loadProjects()
    const shape = shapeKeyFor(req, 'project')
    const cur = projectStore.get(pathKey)?.get(shape)
    if (cur) return { scope: 'project', entry: toEntry('project', pathKey, shape, cur) }
  }

  return null
}

// ── Remember ──────────────────────────────────────────────────────────────────

/**
 * Record an approval. REFUSES — for EVERY scope — when the shape is not
 * `recoverable`. That is the hard constraint: an irreversible shape must never
 * enter any whitelist, so a single mistaken approval cannot persist and
 * auto-allow it later. `inWorkspace` is deliberately NOT a condition (C.1): a
 * recoverable call outside the session cwd may still be whitelisted.
 *
 * Wave 5 高-2: a SESSION entry is keyed by tool + shape + a stable hash of the
 * FULL args (the same call only). PROJECT scope ADDITIONALLY requires a concrete
 * shapeId (Wave 4) and stays shape-level (the same kind of call, any args).
 *
 *   approve once  → scope 'session'  (this call, this run)
 *   "以后别问"    → scope 'project'  (kind-level, persisted; needs a shape)
 *   same call     → scope 'call'     (delegated to the verdict cache)
 */
export function rememberApproval(req: ApprovalMemoryRequest, scope: MemoryScope): RememberResult {
  if (req.recoverability !== 'recoverable') {
    return { ok: false, reason: `not persistable: recoverability=${req.recoverability}` }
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
    const shape = shapeKeyFor(req, 'session')
    const stored: StoredShape = {
      toolName: req.toolName,
      shapeId: shapeIdFromKey(shape),
      createdAt: Date.now(),
      ...(req.label ? { label: req.label } : {}),
    }
    let map = sessionStore.get(req.sessionId)
    if (!map) {
      map = new Map()
      sessionStore.set(req.sessionId, map)
    }
    map.set(shape, stored)
    prune(map, SESSION_LIMIT)
    return { ok: true, scope: 'session', id: entryId('session', req.sessionId, req.toolName, shapeIdFromKey(shape)) }
  }

  // scope === 'project' (persisted)
  // Wave 4 高-2 — a project-scope entry must name a CONCRETE shape. Without one
  // the key is only a coarse target fingerprint, and persisting it per project
  // is exactly how an uncovered `bash: python train.py` approval auto-allowed
  // `bash: curl https://unknown-exfil/...`. Missing shapeId ⇒ session only.
  if (!hasConcreteShapeId(req.shapeId)) {
    return { ok: false, reason: 'project scope requires a concrete shape' }
  }
  const pathKey = normalizeProjectPath(req.projectPath)
  if (!pathKey) return { ok: false, reason: 'no project path for a project-scope approval' }
  const shape = shapeKeyFor(req, 'project')
  const stored: StoredShape = {
    toolName: req.toolName,
    shapeId: shapeIdFromKey(shape),
    createdAt: Date.now(),
    ...(req.label ? { label: req.label } : {}),
  }
  loadProjects()
  let map = projectStore.get(pathKey)
  if (!map) {
    map = new Map()
    projectStore.set(pathKey, map)
  }
  map.set(shape, stored)
  prune(map, PROJECT_LIMIT)
  persistProjects()
  return { ok: true, scope: 'project', id: entryId('project', pathKey, req.toolName, shapeIdFromKey(shape)) }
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
  const shapeOf = (key: string): string => shapeIdFromKey(key)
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
