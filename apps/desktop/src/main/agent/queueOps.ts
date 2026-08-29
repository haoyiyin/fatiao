// Phase 3 / Slice 3.1: shared native-queue operations.
//
// Pure functions with NO electron / runRegistry dependency — the sandbox
// agentWorker is a separate build and cannot import main's runRegistry. Both the
// inproc resident session (residentSessions.ts) and the sandbox worker
// (agentWorker.ts) route through these so the promote logic cannot drift.

// Align with runRegistry.MAX_SESSION_QUEUE (8).
export const QUEUE_MAX = 8

export type QueueSnapshot = { steering: string[]; followUp: string[] }

// Minimal pi AgentSession surface needed to manipulate the native queue.
export interface QueueHost {
  clearQueue(): QueueSnapshot
  steer(text: string): Promise<unknown>
  followUp(text: string): Promise<unknown>
  isStreaming: boolean
}

// Re-add a cleared native queue (best-effort) so a failed op loses nothing.
async function restoreNativeQueue(cleared: QueueSnapshot, host: QueueHost): Promise<void> {
  for (const s of cleared.steering) {
    try { await host.steer(s) } catch { /* best-effort */ }
  }
  for (const f of cleared.followUp) {
    try { await host.followUp(f) } catch { /* best-effort */ }
  }
}

/**
 * Promote a queued item to the front of the live native queue: clear native
 * queue, steer the promoted text into the live stream (when streaming), re-queue
 * the rest (steering→steer, followUp→followUp).
 *
 * Returns:
 *  - { ok: true }                          target steered / promoted
 *  - { ok: false, reason: 'not-found' }    `text` absent from the queue
 *  - { ok: false, reason: 'steer-failed' } live steer threw
 *  - { ok: false, reason: 'idle' }         session not streaming; caller decides
 *                                          (inproc → E_SESSION_IDLE fall-through;
 *                                          worker → submitGoal penetration)
 */
export async function promoteQueue(
  host: QueueHost,
  text: string,
): Promise<{ ok: true } | { ok: false; reason: 'not-found' | 'steer-failed' | 'idle'; message?: string }> {
  const cleared = host.clearQueue()
  const sIdx = cleared.steering.indexOf(text)
  const fIdx = cleared.followUp.indexOf(text)
  const inSteering = sIdx >= 0
  const inFollowUp = fIdx >= 0
  if (!inSteering && !inFollowUp) {
    await restoreNativeQueue(cleared, host) // not present — put it all back
    return { ok: false, reason: 'not-found' }
  }
  const restSteering = cleared.steering.filter((_, i) => !(inSteering && i === sIdx))
  const restFollowUp = cleared.followUp.filter((_, i) => !(inFollowUp && i === fIdx))

  if (host.isStreaming) {
    try {
      await host.steer(text) // deliver promoted text into the live stream
    } catch (e) {
      await restoreNativeQueue({ steering: restSteering, followUp: restFollowUp }, host)
      return { ok: false, reason: 'steer-failed', message: e instanceof Error ? e.message : String(e) }
    }
    for (const s of restSteering) {
      try { await host.steer(s) } catch { /* best-effort */ }
    }
    for (const f of restFollowUp) {
      try { await host.followUp(f) } catch { /* best-effort */ }
    }
    return { ok: true }
  }

  // Idle: restore the rest, let the caller start a fresh run with `text`.
  await restoreNativeQueue({ steering: restSteering, followUp: restFollowUp }, host)
  return { ok: false, reason: 'idle' }
}
