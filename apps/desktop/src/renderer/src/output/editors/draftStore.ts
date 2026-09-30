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
  /** Cancel the debounce and persist right now if dirty. */
  flush(): void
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

  /** Never rejects: failures land in `saveError` / `onError`. */
  const runPersist = async (): Promise<void> => {
    const content = history.current
    if (isEqual(content, saved)) return
    inflight++
    saveError = null
    emit()
    try {
      await persist(content)
      saved = content
    } catch (e) {
      saveError = messageOf(e)
      onError?.(e)
    } finally {
      inflight--
      emit()
    }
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

    flush(): void {
      cancelTimer()
      void runPersist()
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
      cancelTimer()
      history = createHistory(content)
      saved = content
      saveError = null
      emit()
    },

    markSaved(content: T): void {
      saved = content
      emit()
    },

    dispose(): void {
      cancelTimer()
    },
  }
}
