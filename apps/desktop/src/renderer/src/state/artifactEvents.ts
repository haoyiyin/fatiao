/**
 * #162 — the ONE `artifact:changed` bridge for the renderer.
 *
 * Why this module exists: every mounted `ArtifactChatCard` used to call
 * `window.api.onArtifactChanged(...)` itself (same in `ArtifactView` and
 * `useArtifactDraft`). `ipcRenderer.on` is an EventEmitter: 84 cards ⇒
 * `MaxListenersExceededWarning: 11 artifact:changed listeners added`.
 * Per-card subscriptions are also 84 IPC round-trip wakeups per broadcast.
 *
 * Shape: one module-level subscription fanning out to in-memory subscribers.
 * - lazy: the single listener is installed on the first subscriber and
 *   uninstalled when the last one leaves (keeps `window.api.onArtifactChanged`
 *   call counts honest, and leaves no permanent listener behind in tests);
 * - `ensureArtifactChangedBridge()` is idempotent and can be called to force the
 *   install (a no-op when already installed, never a second listener);
 * - a throwing subscriber never stops the others.
 *
 * `SessionContext.tsx` keeps its own two subscriptions: those are per-window
 * (one store, one relay), not per-card, so they are the correct shape already —
 * and that file belongs to another lane this wave.
 */

export type ArtifactChangedPayload = {
  id?: string
  artifactId?: string
  sessionId?: string
  deleted?: boolean
  meta?: { format?: string; title?: string }
  [key: string]: unknown
}

export type ArtifactChangedListener = (payload: ArtifactChangedPayload) => void

/** Live subscribers. Insertion-ordered, one entry per consumer site. */
const listeners = new Set<ArtifactChangedListener>()

/** The uninstaller returned by the single `window.api` subscription, if any. */
let uninstall: (() => void) | null = null

function dispatch(payload: ArtifactChangedPayload): void {
  // Snapshot: a subscriber may unsubscribe (or add) from inside its handler.
  for (const fn of Array.from(listeners)) {
    try {
      fn(payload)
    } catch (err) {
      // One bad consumer must not starve the others.
      console.error('[artifactEvents] artifact:changed subscriber threw:', err)
    }
  }
}

/**
 * Install the single window-wide listener. Idempotent: calling it twice (or from
 * every subscriber) still yields exactly one `window.api.onArtifactChanged`
 * call. Safe to call with zero subscribers (the install is then released when a
 * later subscriber's unsubscribe empties the set).
 */
export function ensureArtifactChangedBridge(): void {
  if (uninstall) return
  if (typeof window === 'undefined') return
  const api = (window as { api?: { onArtifactChanged?: (cb: (p: unknown) => void) => () => void } }).api
  if (typeof api?.onArtifactChanged !== 'function') return
  uninstall = api.onArtifactChanged((payload: unknown) => {
    dispatch((payload ?? {}) as ArtifactChangedPayload)
  })
}

function releaseBridge(): void {
  const off = uninstall
  uninstall = null
  if (!off) return
  try {
    off()
  } catch {
    // A throwing uninstaller must not break the caller's cleanup path.
  }
}

/**
 * Subscribe to `artifact:changed` for this window. The returned function has the
 * same shape/contract as the one `window.api.onArtifactChanged` returns, so a
 * consumer swap is a one-line change. Idempotent per call: calling the returned
 * function twice releases once.
 */
export function subscribeArtifactChanged(fn: ArtifactChangedListener): () => void {
  listeners.add(fn)
  ensureArtifactChangedBridge()
  let released = false
  return () => {
    if (released) return
    released = true
    listeners.delete(fn)
    if (listeners.size === 0) releaseBridge()
  }
}

/** Diagnostics for gates/observability: how many subscribers, is the IPC bridge live. */
export function artifactChangedBusState(): { subscribers: number; installed: boolean } {
  return { subscribers: listeners.size, installed: uninstall !== null }
}
