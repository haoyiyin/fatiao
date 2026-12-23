// todo/store.ts — host-owned session todo store (port of the pack's
// todo-store.js). The per-session `todo-state.json` shape stays byte-compatible
// with existing sessions; the file is authoritative across seats.

import {
  linkSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { EMPTY_STATE } from './reducer'
import { pluginEvents } from '../pluginEvents'
import type { Task, TaskState } from './types'

export const TODO_STATE_FILE = 'todo-state.json'
export const TODO_LOCK_FILE = `${TODO_STATE_FILE}.lock`

export interface TodoStoreApi {
  hostCall?: (name: string, args: unknown) => unknown | Promise<unknown>
  ensureSessionDir?: (sessionId: string) => unknown | Promise<unknown>
  log?: (message: string) => void
  emit?: (event: unknown) => void
  maxHoldMs?: number
}

type LockOpts = { waitMs: number; retryMs: number; staleMs: number }

const LOCK_DEFAULTS: LockOpts = { waitMs: 1000, retryMs: 20, staleMs: 5000 }

let reclaimSeq = 0
let holdingMaxMs = 0

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function lockOwnerAlive(text: string): boolean {
  try {
    const pid = Number(String(text).split(':', 1)[0])
    if (!Number.isInteger(pid) || pid <= 0) return false
    try {
      process.kill(pid, 0)
      return true
    } catch (err) {
      return Boolean(err && (err as { code?: string }).code === 'EPERM')
    }
  } catch {
    return false
  }
}

function tryCreateLock(lockPath: string): boolean | null {
  try {
    writeFileSync(lockPath, `${process.pid}:${Date.now()}`, { flag: 'wx' })
    return true
  } catch (err) {
    return err && (err as { code?: string }).code === 'EEXIST' ? false : null
  }
}

async function acquireLock(lockPath: string, opts: LockOpts): Promise<string | null> {
  const deadline = Date.now() + opts.waitMs
  for (;;) {
    const created = tryCreateLock(lockPath)
    if (created === true) return lockPath
    if (created === null) return null
    let observed: string | null = null
    try {
      const text = readFileSync(lockPath, 'utf8')
      if (Date.now() - statSync(lockPath).mtimeMs > opts.staleMs && !lockOwnerAlive(text)) {
        observed = text
      }
    } catch {
      /* released between create and stat → retry below */
    }
    if (observed !== null) {
      const victim = `${lockPath}.reclaim-${process.pid}-${++reclaimSeq}`
      try {
        renameSync(lockPath, victim)
        if (readFileSync(victim, 'utf8') === observed) {
          unlinkSync(victim)
          continue
        }
        try {
          linkSync(victim, lockPath)
        } catch {
          /* path retaken meanwhile */
        }
        unlinkSync(victim)
      } catch {
        /* ENOENT: another waiter claimed the stale lock first */
      }
    }
    if (Date.now() >= deadline) return null
    await sleepMs(opts.retryMs)
  }
}

function freshState(): TaskState {
  return { tasks: [...EMPTY_STATE.tasks], nextId: EMPTY_STATE.nextId }
}

interface Snapshot {
  tasks: Task[]
  nextId: number
  ts: number
  mtimeMs: number
  raw: string
}

function readSnapshot(dir: string): Snapshot | null {
  try {
    const path = join(dir, TODO_STATE_FILE)
    const text = readFileSync(path, 'utf8')
    const raw = JSON.parse(text) as { tasks?: unknown; nextId?: unknown; ts?: unknown }
    if (!raw || !Array.isArray(raw.tasks)) return null
    let mtimeMs = 0
    try {
      mtimeMs = statSync(path).mtimeMs
    } catch {
      /* mtime is a best-effort tiebreaker */
    }
    return {
      tasks: raw.tasks as Task[],
      nextId: Number.isInteger(raw.nextId) && (raw.nextId as number) > 0 ? (raw.nextId as number) : 1,
      ts: Number.isFinite(raw.ts) ? (raw.ts as number) : 0,
      mtimeMs,
      raw: text,
    }
  } catch {
    return null
  }
}

function isNewer(snap: Snapshot, seen: { ts: number; mtimeMs: number; raw: string } | undefined): boolean {
  if (!seen) return true
  if (snap.ts > seen.ts) return true
  if (snap.ts === seen.ts && snap.mtimeMs > seen.mtimeMs) return true
  return snap.raw !== seen.raw
}

export function createTodoStore() {
  const states = new Map<string, TaskState>()
  const sessionDirs = new Map<string, string>()
  const seenSnapshots = new Map<string, { ts: number; mtimeMs: number; raw: string }>()

  async function sessionDirFor(api: TodoStoreApi | null | undefined, sessionId: string): Promise<string | null> {
    const cached = sessionDirs.get(sessionId)
    if (cached) return cached
    if (!api) return null
    let res: unknown
    try {
      if (typeof api.hostCall === 'function') {
        res = await api.hostCall('ensureSessionDir', { sessionId })
      } else if (typeof api.ensureSessionDir === 'function') {
        res = await api.ensureSessionDir(sessionId)
      } else {
        return null
      }
    } catch {
      return null
    }
    if (!res || typeof res !== 'object') return null
    const out = res as { sessionId?: unknown; absolutePath?: unknown }
    if (typeof out.sessionId === 'string' && out.sessionId !== sessionId) return null
    if (typeof out.absolutePath !== 'string' || !out.absolutePath) return null
    sessionDirs.set(sessionId, out.absolutePath)
    return out.absolutePath
  }

  async function readState(sessionId: string, api: TodoStoreApi): Promise<TaskState> {
    const cached = states.get(sessionId)
    const dir = await sessionDirFor(api, sessionId)
    if (dir) {
      const snap = readSnapshot(dir)
      if (snap && isNewer(snap, seenSnapshots.get(sessionId))) {
        const state = freshState()
        state.tasks = snap.tasks.map((t) => ({ ...t }))
        state.nextId = snap.nextId
        states.set(sessionId, state)
        seenSnapshots.set(sessionId, { ts: snap.ts, mtimeMs: snap.mtimeMs, raw: snap.raw })
        return state
      }
    }
    if (cached) return cached
    const state = freshState()
    states.set(sessionId, state)
    return state
  }

  function setState(sessionId: string, state: TaskState): void {
    states.set(sessionId, state)
  }

  function clearState(sessionId: string): void {
    states.delete(sessionId)
    seenSnapshots.delete(sessionId)
  }

  async function persistState(sessionId: string, state: TaskState, api: TodoStoreApi): Promise<void> {
    try {
      const dir = await sessionDirFor(api, sessionId)
      if (!dir) return
      const path = join(dir, TODO_STATE_FILE)
      const ts = Date.now()
      const text = JSON.stringify({
        tasks: snapshotTasks(state),
        nextId: state.nextId,
        ts,
      })
      writeFileSync(path, text)
      let mtimeMs = 0
      try {
        mtimeMs = statSync(path).mtimeMs
      } catch {
        /* tiebreaker only */
      }
      seenSnapshots.set(sessionId, { ts, mtimeMs, raw: text })
    } catch {
      /* best-effort persistence */
    }
  }

  async function withStateLock<T>(
    sessionId: string,
    api: TodoStoreApi,
    fn: () => Promise<T> | T,
    opts?: Partial<LockOpts>,
  ): Promise<T> {
    const o: LockOpts = { ...LOCK_DEFAULTS, ...(opts || {}) }
    const a = api
    let lockPath: string | null = null
    try {
      const dir = await sessionDirFor(a, sessionId)
      if (!dir) throw new Error(`todo session directory unavailable: ${sessionId}`)
      lockPath = await acquireLock(join(dir, TODO_LOCK_FILE), o)
      if (!lockPath) throw new Error(`todo lock unavailable: ${sessionId}`)
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('todo ')) throw err
      throw new Error(`todo lock acquisition failed: ${sessionId}`)
    }
    holdingMaxMs = Math.max(holdingMaxMs, Date.now())
    try {
      return await fn()
    } finally {
      if (lockPath) {
        try {
          unlinkSync(lockPath)
        } catch {
          /* stale-broken or already released */
        }
      }
      void holdingMaxMs
    }
  }

  function emitSnapshot(sessionId: string, api: TodoStoreApi): void {
    const state = states.get(sessionId)
    if (!state) return
    const tasks = snapshotTasks(state)
    const nextId = state.nextId
    const ts = Date.now()
    // Keep the AgentEvent payload free of sessionId/runId/ts identity so the
    // host seat stamps it (matches the legacy pack loader contract).
    if (api && typeof api.emit === 'function') {
      api.emit({
        kind: 'todo',
        ts,
        tasks,
        nextId,
      })
    }
    try {
      pluginEvents.emit('todo:updated', { sessionId, tasks, nextId })
    } catch {
      /* event emission must never fail a todo operation */
    }
  }

  return { readState, setState, clearState, persistState, emitSnapshot, withStateLock }
}

export function snapshotTasks(state: TaskState): Array<{
  id: number
  subject: string
  status: Task['status']
  activeForm?: string
  blockedBy?: number[]
}> {
  return state.tasks
    .filter((t) => t.status !== 'deleted')
    .map((t) => ({
      id: t.id,
      subject: t.subject,
      status: t.status,
      ...(t.activeForm ? { activeForm: t.activeForm } : {}),
      ...(t.blockedBy?.length ? { blockedBy: t.blockedBy } : {}),
    }))
}

const defaultStore = createTodoStore()

export const readState = defaultStore.readState
export const setState = defaultStore.setState
export const clearState = defaultStore.clearState
export const persistState = defaultStore.persistState
export const emitSnapshot = defaultStore.emitSnapshot
export const withStateLock = defaultStore.withStateLock
