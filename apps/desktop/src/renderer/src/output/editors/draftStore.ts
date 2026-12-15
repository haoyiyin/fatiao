/**
 * Draft state machine for artifact editors: content + undo/redo history +
 * debounced persistence, in one pure, deterministic module.
 *
 * Why it exists: `useArtifactDraft` used to keep the draft, the two undo stacks,
 * the 50-entry cap and the 500ms autosave timer as seven loosely-coupled refs
 * inside a React hook, so none of the interesting behaviour (coalesced undo,
 * "one save per typing burst", "did undo actually change anything") could be
 * tested without mounting React. Here all of that is plain state transitions;
 * the hook is only a thin subscription layer.
 *
 * Purity rules (enforced by construction — there is no way to violate them from
 * the outside):
 *  - no `Date.now()`: time enters only through the injected `now()` seam.
 *  - no `setTimeout` / `clearTimeout`: scheduling goes through `timers`.
 *  - no `window`, no IPC, no React: persistence is the injected `persist()`.
 *
 * Errors: a rejected/throwing `persist` NEVER propagates to the caller (so it
 * cannot blow up a React event handler). It is surfaced BOTH ways: as
 * `getState().saveError` (canonical, rendered by the shell) and through the
 * optional `onError` seam (notification/telemetry).
 */

import {
  type DraftHistoryState,
  type DraftKind,
  canRedo,
  canUndo,
  createHistory,
  pushHistory,
  redoHistory,
  undoHistory,
} from './draftHistory'

export type { DraftKind }

/** Single autosave cadence for every artifact editor (replaces the old inline 500). */
export const SAVE_DEBOUNCE_MS = 900

/** Timer seam. Ids are opaque; `clearTimer` must tolerate `null`. */
export interface DraftStoreTimers {
  setTimer(fn: () => void, ms: number): unknown
  clearTimer(id: unknown): void
}

/** Immutable snapshot handed to React (and to `onState`). */
export interface DraftStoreView<T> {
  content: T
  /** Last content known to be persisted (or explicitly marked as such). */
  lastSaved: T
  dirty: boolean
  canUndo: boolean
  canRedo: boolean
  saving: boolean
  saveError: string | null
}

export interface DraftStoreOptions<T> {
  initial: T
  /** No-op detection + dirty comparison. Defaults to `JSON.stringify` equality. */
  isEqual?: (a: T, b: T) => boolean
  /**
   * Guard for snapshotting `prev` as an undo point. Default: always snapshot.
   * The shell passes `(prev) => prev !== null` so the pre-load placeholder is
   * never undoable.
   */
  shouldPush?: (prev: T, next: T) => boolean
  now: () => number
  timers: DraftStoreTimers
  persist: (content: T) => Promise<void> | void
  onState?: (view: DraftStoreView<T>) => void
  onError?: (error: unknown) => void
}

export interface DraftStore<T> {
  getState(): DraftStoreView<T>
  /** No-op when `content` equals the current content. Kind defaults to 'text'. */
  setDraft(content: T, kind?: DraftKind): void
  /** Cancel the debounce and persist right now if dirty. Resolves when that persist settles. */
  flush(): Promise<void>
  /**
   * Returns true when the content actually changed (caller bumps applyEpoch).
   * A successful undo/redo debounces a save of the reverted content like any
   * other edit (`runPersist` no-ops when it equals `lastSaved`).
   */
  undo(): boolean
  redo(): boolean
  /** Replace content and clear history (used after loading from disk). */
  reset(content: T): void
  /** Mark content as persisted without touching history (own-autosave echo). */
  markSaved(content: T): void
  /** Cancel any pending debounce. Does not persist. */
  dispose(): void
}

function defaultIsEqual<T>(a: T, b: T): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function createDraftStore<T>(options: DraftStoreOptions<T>): DraftStore<T> {
  const { initial, now, timers, persist, onState, onError } = options
  const isEqual = options.isEqual ?? defaultIsEqual
  const shouldPush = options.shouldPush ?? ((): boolean => true)

  let history: DraftHistoryState<T> = createHistory(initial)
  let saved: T = initial
  let saveError: string | null = null
  let inflight = 0
  let timerId: unknown = null
  // Serialized persistence: at most one executePersist runs at a time; concurrent
  // flush()/debounce calls coalesce into ONE queued re-run that re-snapshots the
  // latest content, so an older payload can never land after a newer one.
  // `persistSeq`/`generation` tag each run: reset/markSaved bump generation so a
  // superseded in-flight completion cannot overwrite newer saved state.
  let persistSeq = 0
  let generation = 0
  let activePersist: Promise<void> | null = null
  let persistQueued = false
  let queuedDeferred: { promise: Promise<void>; resolve: () => void } | null = null

  const view = (): DraftStoreView<T> => ({
    content: history.current,
    lastSaved: saved,
    dirty: !isEqual(history.current, saved),
    canUndo: canUndo(history),
    canRedo: canRedo(history),
    saving: inflight > 0,
    saveError,
  })

  const emit = (): void => {
    onState?.(view())
  }

  const cancelTimer = (): void => {
    if (timerId !== null) {
      timers.clearTimer(timerId)
      timerId = null
    }
  }

  const scheduleSave = (): void => {
    cancelTimer()
    timerId = timers.setTimer(() => {
      timerId = null
      void runPersist()
    }, SAVE_DEBOUNCE_MS)
  }

  /**
   * Never rejects: failures land in `saveError` / `onError`.
   * A persist() that returns a non-thenable completes SYNCHRONOUSLY (saved state
   * + inflight settle before returning) so a debounce fired later in the same
   * tick starts a fresh persist instead of queueing behind a microtask — this
   * preserves the store's synchronous-burst semantics. Async persists settle
   * through the promise path with the same generation guard.
   */
  const executePersist = (): Promise<void> => {
    const content = history.current
    if (isEqual(content, saved)) return Promise.resolve()
    const seq = ++persistSeq
    const gen = generation
    inflight++
    saveError = null
    emit()
    let raw: unknown
    try {
      raw = persist(content) as unknown
    } catch (e) {
      if (gen === generation) {
        saveError = messageOf(e)
        onError?.(e)
      }
      inflight--
      emit()
      return Promise.resolve()
    }
    const isThenable =
      raw != null &&
      (typeof raw === 'object' || typeof raw === 'function') &&
      typeof (raw as { then?: unknown }).then === 'function'
    if (!isThenable) {
      if (seq === persistSeq && gen === generation) saved = content
      inflight--
      emit()
      return Promise.resolve()
    }
    return (raw as Promise<void>).then(
      () => {
        if (seq === persistSeq && gen === generation) saved = content
      },
      (e: unknown) => {
        if (gen === generation) {
          saveError = messageOf(e)
          onError?.(e)
        }
      },
    ).then(() => {
      inflight--
      emit()
    })
  }

  const launchPersist = (): Promise<void> => {
    const p = executePersist()
    // Synchronous completes already settled above (inflight back to 0 and no
    // pending .then): do not park activePersist on them, or the next debounce
    // in the same tick would queue behind a resolved promise.
    if (inflight > 0) {
      activePersist = p
      void p.then(() => {
        if (activePersist === p) activePersist = null
        if (persistQueued) {
          persistQueued = false
          const deferred = queuedDeferred
          queuedDeferred = null
          void launchPersist().then(() => deferred?.resolve())
        }
      })
    }
    return p
  }

  /** Serialized/generation-tagged persist; concurrent calls queue one re-run. */
  const runPersist = (): Promise<void> => {
    if (activePersist !== null) {
      if (!persistQueued) {
        persistQueued = true
        let resolve!: () => void
        const promise = new Promise<void>((r) => {
          resolve = r
        })
        queuedDeferred = { promise, resolve }
      }
      return queuedDeferred?.promise ?? activePersist
    }
    return launchPersist()
  }

  return {
    getState: view,

    setDraft(content: T, kind: DraftKind = 'text'): void {
      if (isEqual(content, history.current)) return
      history = shouldPush(history.current, content)
        ? pushHistory(history, content, kind, now())
        : // Not undoable: keep `past`, drop `future`, close the coalescing window.
          { ...history, current: content, future: [], lastPushAtMs: null, lastPushKind: undefined }
      scheduleSave()
      emit()
    },

    flush(): Promise<void> {
      cancelTimer()
      return runPersist()
    },

    undo(): boolean {
      const next = undoHistory(history)
      if (next === null) return false
      history = next
      scheduleSave()
      emit()
      return true
    },

    redo(): boolean {
      const next = redoHistory(history)
      if (next === null) return false
      history = next
      scheduleSave()
      emit()
      return true
    },

    reset(content: T): void {
      generation++
      cancelTimer()
      history = createHistory(content)
      saved = content
      saveError = null
      emit()
    },

    markSaved(content: T): void {
      generation++
      saved = content
      emit()
    },

    dispose(): void {
      generation++
      cancelTimer()
    },
  }
}
