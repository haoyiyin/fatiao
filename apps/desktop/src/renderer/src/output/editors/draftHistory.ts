/**
 * Undo/redo history for artifact draft editors.
 *
 * Pure, dependency-free module: every function takes an immutable plain state
 * object and returns a NEW state (or null when the operation is impossible).
 * Time is always passed in as `atMs`, so there is no `Date.now()`, no timers,
 * no React, no class — behaviour is fully deterministic and testable.
 *
 * Why it exists: the artifact editors used to push one undo entry per
 * `setDraft` call, so ~50 keystrokes in a per-keystroke editor exhausted the
 * 50-entry stack and Ctrl+Z stopped doing anything visible. Here a continuous
 * typing burst collapses into a single undo step, while structural actions
 * (insert row, toggle block type, ...) stay separate steps.
 *
 * NOTE: this module never compares content. It does not detect no-op pushes.
 * The caller is responsible for not calling `pushHistory` when `next` is
 * logically equal to `s.current` — otherwise a no-op can still open a step
 * (or, for 'text', extend the coalescing window).
 */

export type DraftKind = 'text' | 'structural'

export interface DraftHistoryState<T> {
  /** States newer-than-the-oldest, oldest first; last element = state before `current`. */
  past: T[]
  current: T
  future: T[]
  /** Timestamp of the last accepted push, or null when the coalescing window is closed. */
  lastPushAtMs: number | null
  /**
   * Internal: kind of the last accepted push. Absent is treated as 'text' so
   * hand-built states coalesce exactly like freshly pushed ones. Needed because
   * coalescing is only allowed when the previous push was ALSO 'text'.
   */
  lastPushKind?: DraftKind
}

/** A continuous 'text' burst merges while consecutive pushes stay within this gap. */
export const COALESCE_MS = 900

/** Hard cap on retained undo steps; the oldest is dropped when exceeded. */
export const MAX_STEPS = 50

export function createHistory<T>(initial: T): DraftHistoryState<T> {
  return { past: [], current: initial, future: [], lastPushAtMs: null, lastPushKind: undefined }
}

export function pushHistory<T>(
  s: DraftHistoryState<T>,
  next: T,
  kind: DraftKind,
  atMs: number
): DraftHistoryState<T> {
  const prevWasText = s.lastPushKind !== 'structural'
  const withinWindow = s.lastPushAtMs !== null && atMs - s.lastPushAtMs <= COALESCE_MS
  if (kind === 'text' && prevWasText && withinWindow) {
    // Coalesce: no new `past` entry, the window slides so uninterrupted typing
    // merges indefinitely.
    return { ...s, current: next, lastPushAtMs: atMs, lastPushKind: kind }
  }
  const past = s.past.length >= MAX_STEPS ? [...s.past.slice(s.past.length - MAX_STEPS + 1), s.current] : [...s.past, s.current]
  return { past, current: next, future: [], lastPushAtMs: atMs, lastPushKind: kind }
}

export function undoHistory<T>(s: DraftHistoryState<T>): DraftHistoryState<T> | null {
  if (s.past.length === 0) return null
  const past = s.past.slice(0, -1)
  const current = s.past[s.past.length - 1]
  // Window closed: the next edit after an undo can never coalesce into a pre-undo step.
  return { past, current, future: [s.current, ...s.future], lastPushAtMs: null, lastPushKind: undefined }
}

export function redoHistory<T>(s: DraftHistoryState<T>): DraftHistoryState<T> | null {
  if (s.future.length === 0) return null
  const past = [...s.past, s.current]
  const current = s.future[0]
  return { past, current, future: s.future.slice(1), lastPushAtMs: null, lastPushKind: undefined }
}

export function canUndo<T>(s: DraftHistoryState<T>): boolean {
  return s.past.length > 0
}

export function canRedo<T>(s: DraftHistoryState<T>): boolean {
  return s.future.length > 0
}
