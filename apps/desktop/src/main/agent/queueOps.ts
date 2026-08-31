// Phase 3 / Slice 3.1: shared native-queue operations.
//
// Pure functions with NO electron / runRegistry dependency — the sandbox
// agentWorker is a separate build and cannot import main's runRegistry. Both the
// inproc resident session (residentSessions.ts) and the sandbox worker
// (agentWorker.ts) route through these so the promote / remove logic cannot drift.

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
 * Shared primitive: clear the native queue, locate the first exact-text match
 * across steering then followUp, and return the rest arrays (the matched entry
 * removed) plus which layer it was found in. No replay — the caller decides what
 * to do with the matched entry (steer it to the front, or drop it). Used by both
 * promoteQueue and removeFromQueue so the clear→find→split mechanics live in one
 * place (no dual-impl drift).
 */
function clearAndSplit(
  host: QueueHost,
  text: string,
): {
  found: boolean
  inSteering: boolean
  restSteering: string[]
  restFollowUp: string[]
} {
  const cleared = host.clearQueue()
  const sIdx = cleared.steering.indexOf(text)
  const inSteering = sIdx >= 0
  // Select one occurrence from steering first. Do not remove same-text entry
  // from followUp too: text-only queue protocol has no occurrence ID.
  const fIdx = inSteering ? -1 : cleared.followUp.indexOf(text)
  const found = inSteering || fIdx >= 0
  return {
    found,
    inSteering,
    restSteering: cleared.steering.filter((_, i) => !(inSteering && i === sIdx)),
    restFollowUp: cleared.followUp.filter((_, i) => !(!inSteering && i === fIdx)),
  }
}

/**
 * Remove a single queued item (first exact-text match) from the live native
 * queue: clear, splice the matched entry, re-queue the rest (steering→steer,
 * followUp→followUp). The matched entry is NOT re-added. Returns { ok: true } on
 * success; { ok: false, reason: 'not-found' } when `text` is absent (the cleared
 * queue is restored intact).
 */
export async function removeFromQueue(
  host: QueueHost,
  text: string,
): Promise<{ ok: true } | { ok: false; reason: 'not-found' }> {
  const { found, restSteering, restFollowUp } = clearAndSplit(host, text)
  if (!found) {
    // Not present — put the whole queue back exactly as it was.
    await restoreNativeQueue({ steering: restSteering, followUp: restFollowUp }, host)
    return { ok: false, reason: 'not-found' }
  }
  await restoreNativeQueue({ steering: restSteering, followUp: restFollowUp }, host)
  return { ok: true }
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
  const { found, inSteering, restSteering, restFollowUp } = clearAndSplit(host, text)
  if (!found) {
    await restoreNativeQueue({ steering: restSteering, followUp: restFollowUp }, host)
    return { ok: false, reason: 'not-found' }
  }

  if (host.isStreaming) {
    // pi steer appends to steering. Restore existing steering first, then
    // append promoted target; target remains ahead of followUp without
    // reversing earlier promotions.
    for (const s of restSteering) {
      try { await host.steer(s) } catch { /* best-effort */ }
    }
    try {
      await host.steer(text) // deliver promoted text into the live stream
    } catch (e) {
      // Existing steering was already restored before target steer. Clear it
      // before recovery, otherwise restSteering would be duplicated.
      const steering = inSteering ? [text, ...restSteering] : restSteering
      const followUp = inSteering ? restFollowUp : [text, ...restFollowUp]
      host.clearQueue()
      // 失败必须零丢失：把被 promote 的目标放回其原层原位（steering 放最前，followUp 同理），
      // 其余条目照常补回。steer 抛异常不能让目标凭空消失。
      await restoreNativeQueue({ steering, followUp }, host)
      return { ok: false, reason: 'steer-failed', message: e instanceof Error ? e.message : String(e) }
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
