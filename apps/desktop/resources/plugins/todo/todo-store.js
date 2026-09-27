// todo/todo-store.js — pack-owned session todo store.
//
// Faithful port of src/main/agent/todo/todoStore.ts with the host ALS run
// context replaced by an explicit `hapi` per call:
//   - per-session in-memory state (same lifetime semantics as the host Map)
//   - `hapi.emit({kind:'todo',...})` snapshot (the host stamps
//     sessionId/runId/ts AFTER the pack event, so no spoofing is possible)
//   - the SAME per-session `todo-state.json` the host snapshots/restores, so
//     the UI dock rehydrates from one shape and the file also bridges the
//     in-process seat and the sandbox worker seat (separate module instances).
//
// FIX 8: the FILE is authoritative across seats, the Map is only a hot cache.
// The model tool runs in the worker (one process, one cache) while the dock
// calls ctx.host.call('todoList') → the main-process backend (another cache);
// a cache that never re-read would show a todo the other seat already cleared
// (and vice versa). readState() therefore re-hydrates whenever the snapshot on
// disk differs from the last one this store has seen: a forward `ts`, else a
// forward mtime at equal `ts`, else any change in the raw JSON payload.
// Comparing the payload is what closes the cross-seat race on NTFS, where mtime
// is quantised (~1-15ms) so two seats writing within one tick observe equal `ts`
// AND equal `mtimeMs`; it also survives a clock that steps backwards. Each store
// records the snapshot it wrote/read so its own writes don't trigger a pointless
// re-read.
//
// No host imports: node:fs / node:path only, exactly like every other pack.

import { linkSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { EMPTY_STATE } from './state-reducer.js'

/** Same file name the host writes/reads in the session dir. */
export const TODO_STATE_FILE = 'todo-state.json'

/**
 * Advisory lock file next to the snapshot. The two seats (sandbox worker +
 * main-process backend) are separate processes that do read-modify-write over
 * the SAME todo-state.json; without a lock A's read-modify-write can overwrite
 * B's concurrent update. `wx` create = atomic claim on both platforms.
 */
export const TODO_LOCK_FILE = `${TODO_STATE_FILE}.lock`

const LOCK_DEFAULTS = { waitMs: 1000, retryMs: 20, staleMs: 5000 }

/** Unique rename target for stale-lock reclaim (two calls never collide). */
let reclaimSeq = 0

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** `true` = created, `false` = held by someone else, `null` = cannot lock at all. */
function lockOwnerAlive(text) {
  try {
    const pid = Number(String(text).split(':', 1)[0])
    if (!Number.isInteger(pid) || pid <= 0) return false
    try {
      process.kill(pid, 0)
      return true
    } catch (err) {
      return err && err.code === 'EPERM'
    }
  } catch {
    return false
  }
}

function tryCreateLock(lockPath) {
  try {
    writeFileSync(lockPath, `${process.pid}:${Date.now()}`, { flag: 'wx' })
    return true
  } catch (err) {
    return err && err.code === 'EEXIST' ? false : null
  }
}

/**
 * Bounded wait for the lock. Never waits forever: a lock older than
 * `staleMs` whose owner PID is gone is reclaimed; on timeout returns null.
 *
 * Reclaim is ATOMIC: the stale file is renamed away first, so of two waiters
 * that both observed the same dead holder exactly one wins the rename. The
 * winner re-reads what it moved and puts back anything that is not the exact
 * lock it observed (i.e. a fresh lock created by another reclaimer), so a
 * fresh lock can never be silently broken by a second stale takeover.
 */
async function acquireLock(lockPath, opts) {
  const deadline = Date.now() + opts.waitMs
  for (;;) {
    const created = tryCreateLock(lockPath)
    if (created === true) return lockPath
    if (created === null) return null
    let observed = null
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
        renameSync(lockPath, victim) // atomic claim on the stale file
        if (readFileSync(victim, 'utf8') === observed) {
          unlinkSync(victim)
          continue // path is free again; next iteration creates our lock
        }
        // Moved a fresh lock that replaced the stale one: restore it untouched.
        try {
          linkSync(victim, lockPath)
        } catch {
          /* path retaken meanwhile: the moved file is already stale */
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

function freshState() {
  return { tasks: [...EMPTY_STATE.tasks], nextId: EMPTY_STATE.nextId }
}

function readSnapshot(dir) {
  try {
    const path = join(dir, TODO_STATE_FILE)
    const text = readFileSync(path, 'utf8')
    const raw = JSON.parse(text)
    if (!raw || !Array.isArray(raw.tasks)) return null
    let mtimeMs = 0
    try {
      mtimeMs = statSync(path).mtimeMs
    } catch {
      /* mtime is a best-effort tiebreaker; the raw text is the fallback */
    }
    return {
      tasks: raw.tasks,
      nextId: Number.isInteger(raw.nextId) && raw.nextId > 0 ? raw.nextId : 1,
      ts: Number.isFinite(raw.ts) ? raw.ts : 0,
      mtimeMs,
      raw: text,
    }
  } catch {
    return null
  }
}

/**
 * True when `snap` is strictly newer than what this store last observed. A
 * forward `ts`, or an equal `ts` with a forward mtime, wins up front; otherwise
 * the raw payload decides. A BACKWARDS `ts` (clock skew) therefore falls
 * through to the payload instead of being swallowed by the timestamp shortcut,
 * so any content change still converges; an identical snapshot (e.g. this
 * store's own write) stays false.
 */
function isNewer(snap, seen) {
  if (!seen) return true
  if (snap.ts > seen.ts) return true
  if (snap.ts === seen.ts && snap.mtimeMs > seen.mtimeMs) return true
  return snap.raw !== seen.raw
}

/**
 * One independent store instance. Module consumers use the default instance
 * below; tests create two instances to model two seats (worker + main) over the
 * same session file.
 *
 * Every method takes an explicit `hapi = { hostCall, log?, emit }` — the pack
 * backend builds it from the bridge (`ctx.host.call` / `ctx.log` /
 * `ctx.emitAgentEvent`). There is no module-level binding closure anymore: the
 * caller owns the run's ports for the exact duration of one call.
 */
export function createTodoStore() {
  const states = new Map() // sessionId -> TaskState (memory)
  const sessionDirs = new Map() // sessionId -> absolute session dir
  const seenSnapshots = new Map() // sessionId -> { ts, mtimeMs, raw } last observed on disk

  async function sessionDirFor(api, sessionId) {
    const cached = sessionDirs.get(sessionId)
    if (cached) return cached
    if (!api || typeof api.hostCall !== 'function') return null
    let res
    try {
      res = await api.hostCall('ensureSessionDir', { sessionId })
    } catch {
      return null
    }
    if (!res || typeof res !== 'object') return null
    // A tombstoned id makes the host allocate a FRESH session id — never write
    // this session's todo state into a different session's folder.
    if (typeof res.sessionId === 'string' && res.sessionId !== sessionId) return null
    if (typeof res.absolutePath !== 'string' || !res.absolutePath) return null
    sessionDirs.set(sessionId, res.absolutePath)
    return res.absolutePath
  }

  /**
   * Reads the session state. The file is authoritative: when it carries a
   * newer snapshot than this store has seen, it REPLACES the cache (the other
   * seat may have advanced it). Only a cache that is at least as fresh as the
   * file is returned as-is. Shape restored: {tasks,nextId,ts,runId?}; only the
   * fields the tool needs are restored (mirrors the host's `initialTodoState`
   * restore).
   */
  async function readState(sessionId, api) {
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

  function setState(sessionId, state) {
    states.set(sessionId, state)
  }

  /**
   * Drops the in-memory entry (tests / same clearTodoSession semantics). The
   * seen snapshot is dropped too, so the next read re-hydrates from disk.
   */
  function clearState(sessionId) {
    states.delete(sessionId)
    seenSnapshots.delete(sessionId)
  }

  /**
   * Best-effort persistence of the SAME snapshot the host writes from the todo
   * event. Never throws: a snapshot write must not fail a tool call.
   */
  async function persistState(sessionId, state, api) {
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

  /**
   * Runs `fn` (a full read-modify-write cycle) under the session's advisory
   * lock so two seats cannot interleave and lose an update. Contention is
   * bounded: if the lock cannot be taken, reject without running `fn`. `opts`
   * is a test seam only.
   */
  async function withStateLock(sessionId, api, fn, opts) {
    const o = { ...LOCK_DEFAULTS, ...(opts || {}) }
    const a = api
    let lockPath = null
    try {
      const dir = await sessionDirFor(a, sessionId)
      if (!dir) throw new Error(`todo session directory unavailable: ${sessionId}`)
      lockPath = await acquireLock(join(dir, TODO_LOCK_FILE), o)
      if (!lockPath) throw new Error(`todo lock unavailable: ${sessionId}`)
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('todo ')) throw err
      throw new Error(`todo lock acquisition failed: ${sessionId}`)
    }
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
    }
  }

  function emitSnapshot(sessionId, api) {
    const state = states.get(sessionId)
    if (!state) return
    // The host stamps sessionId/runId/ts after the pack event; a caller with no
    // live run (main bridge) resolves to a no-op, never an invented identity.
    if (!api || typeof api.emit !== 'function') return
    api.emit({
      kind: 'todo',
      ts: Date.now(),
      tasks: snapshotTasks(state),
      nextId: state.nextId,
    })
  }

  return { readState, setState, clearState, persistState, emitSnapshot, withStateLock }
}

/** Host emitTodoSnapshot's projection: no deleted tombstones, no rich fields. */
export function snapshotTasks(state) {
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
