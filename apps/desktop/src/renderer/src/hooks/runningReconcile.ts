/**
 * H28a — running-flag reconciliation (pure helpers, no imports, no side effects).
 *
 * The renderer's per-session `running` flag was only ever written by events
 * (`agent/log` terminal kinds), by the send path, or by the reattach read. If a
 * terminal event was missed or dropped — measured on-device for Stop on a
 * sandboxed run: NO `done|error|cancelled` ever reached the renderer while main
 * already reported `{status:'done', busy:false, queueLength:0}` — the sidebar
 * row kept `running` and the composer kept Stop for minutes, and the only thing
 * that ever cleared it was the NEXT send.
 *
 * This module owns the two knobs and the one decision of the reconciliation
 * loop; `useAgentBridge` owns the IO (the `agentSubscribe` read + the dispatch).
 * Kept pure and import-free so the selfcheck can load it under plain node/tsx
 * without dragging in React or the preload surface.
 */

/** Poll period for the reconciliation loop (ms). 2s = half the old 4s ACK
 *  window, still one IPC read per two seconds only while a run is displayed. */
export const RECONCILE_INTERVAL_MS = 2000

/** Hard bound on reconciliation ticks (150 × 2s ≈ 5 min). The loop must never
 *  outlive a legitimately long run: when the bound is hit the loop simply stops
 *  polling (it does NOT force-clear the flag) and the next `running` flip or
 *  window focus re-arms it. */
export const RECONCILE_MAX_TICKS = 150

/**
 * Idle verdict: clear the local `running` flag only when BOTH sides say idle.
 * `localBusy` is the renderer's own in-flight kickoff (the send path has set
 * `running` optimistically and main's view may still lag it) — while that holds,
 * a `busy:false` read must NOT wipe the spinner. `busy` is main's answer
 * (already includes the queue / drain / Stop-held semantics, see
 * `computeSessionBusy` on the main side).
 */
export function shouldClearRunning(v: { busy: boolean; localBusy: boolean }): boolean {
  return !v.localBusy && !v.busy
}
