// todo/todo-store.js — pack-owned session todo store.
//
// Faithful port of src/main/agent/todo/todoStore.ts with the host ALS run
// context replaced by the loader-bound `api.sessionId`:
//   - per-session in-memory state (same lifetime semantics as the host Map)
//   - `api.emitEvent({kind:'todo',...})` snapshot (the host stamps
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

import { readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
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

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** `true` = created, `false` = held by someone else, `null` = cannot lock at all. */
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
 * `staleMs` is treated as a dead holder and broken; on timeout returns null
 * (caller then falls back to the old unlocked write).
 */
async function acquireLock(lockPath, opts) {
  const deadline = Date.now() + opts.waitMs
  for (;;) {
    const created = tryCreateLock(lockPath)
    if (created === true) return lockPath
    if (created === null) return null
    try {
      if (Date.now() - statSync(lockPath).mtimeMs > opts.staleMs) {
        unlinkSync(lockPath)
        continue
      }
    } catch {
      /* released between create and stat → retry below */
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
 */
export function createTodoStore() {
  const states = new Map() // sessionId -> TaskState (memory)
  const sessionDirs = new Map() // sessionId -> absolute session dir
  const apis = new Map() // sessionId -> latest bound pack api
  const seenSnapshots = new Map() // sessionId -> { ts, mtimeMs, raw } last observed on disk
  let lastApi = null

  /**
   * Called from createPiExtensions on EVERY run (the loader re-invokes it even
   * when a resident session is reused), so `apiFor` always resolves the run's
   * current session-bound api — including its fresh emitEvent/runId stamping.
   */
  function bindApi(api) {
    if (!api || typeof api !== 'object') return
    lastApi = api
    if (typeof api.sessionId === 'string' && api.sessionId) {
      apis.set(api.sessionId, api)
    }
  }

  function apiFor(sessionId) {
    return apis.get(sessionId) ?? lastApi
  }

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
    const dir = await sessionDirFor(api ?? apiFor(sessionId), sessionId)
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
      const dir = await sessionDirFor(api ?? apiFor(sessionId), sessionId)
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
   * bounded: if the lock cannot be taken within `waitMs`, `fn` still runs
   * unprotected — the caller's old behaviour — after a log line. `opts` is a
   * test seam only.
   */
  async function withStateLock(sessionId, api, fn, opts) {
    const o = { ...LOCK_DEFAULTS, ...(opts || {}) }
    const a = api ?? apiFor(sessionId)
    let lockPath = null
    try {
      const dir = await sessionDirFor(a, sessionId)
      if (dir) {
        lockPath = await acquireLock(join(dir, TODO_LOCK_FILE), o)
        if (!lockPath) {
          const msg = `todo lock unavailable for ${sessionId}; writing unlocked`
          if (typeof a?.log === 'function') a.log(msg)
          else console.warn(`[todo] ${msg}`)
        }
      }
    } catch {
      /* locking is best-effort: fall through to the unlocked cycle */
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
    const a = api ?? apiFor(sessionId)
    // Never emit another session's snapshot through a stale loader binding.
    if (!a || a.sessionId !== sessionId || typeof a.emitEvent !== 'function') return
    a.emitEvent({
      kind: 'todo',
      ts: Date.now(),
      tasks: snapshotTasks(state),
      nextId: state.nextId,
    })
  }

  return { bindApi, apiFor, readState, setState, clearState, persistState, emitSnapshot, withStateLock }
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

export const bindApi = defaultStore.bindApi
export const apiFor = defaultStore.apiFor
export const readState = defaultStore.readState
export const setState = defaultStore.setState
export const clearState = defaultStore.clearState
export const persistState = defaultStore.persistState
export const emitSnapshot = defaultStore.emitSnapshot
export const withStateLock = defaultStore.withStateLock
