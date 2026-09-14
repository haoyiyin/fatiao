// Phase 3 / Slice 3.1: shared native-queue operations.
//
// Pure functions with NO electron / runRegistry dependency — the sandbox
// agentWorker is a separate build and cannot import main's runRegistry. Both the
// inproc resident session (residentSessions.ts) and the sandbox worker
// (agentWorker.ts) route through these so the promote / remove / editInQueue / removeAt
// logic (incl. QueueLocator overload) cannot drift.

// Align with runRegistry.MAX_SESSION_QUEUE (8).
export const QUEUE_MAX = 8

export type QueueSnapshot = { steering: string[]; followUp: string[] }

export type QueueLocator = {
  layer: 'steering' | 'followUp'
  index: number
  expectedText?: string
}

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

// ── Stop must leave the queue alone (KEEP 2026-09-14) ─────────────────────
//
// pi's AgentSession auto-continues after a run:
//   _runAgentPrompt:  while (await this._handlePostAgentRun()) await this.agent.continue()
//   _handlePostAgentRun -> return this.agent.hasQueuedMessages()
// and Agent.continue() drains steering/followUp into a FRESH run (new abort
// controller → not aborted → the model actually answers it). So on Stop the
// queued message is sent anyway and the queue looks empty afterwards. The loop
// config (`shouldStopAfterTurn`) can NOT prevent it — the trigger is outside the
// loop (proved: tmp probe + stopKeepsQueue.selfcheck.mjs).
//
// Fix: lift the Agent-level queues out for the duration of the abort. The session
// mirror (the UI's source) is untouched, so the strip keeps showing the queue and
// no queue_update fires; `hasQueuedMessages()` is false for the whole window (no
// auto-continue), and the items go back in order once the run settles. Delivery
// semantics afterwards are unchanged (the next run's end drains them).
interface QueueLike {
  messages: unknown[]
}

function piQueues(agent: object | undefined): QueueLike[] {
  if (!agent) return []
  const a = agent as { steeringQueue?: QueueLike; followUpQueue?: QueueLike }
  return [a.steeringQueue, a.followUpQueue].filter(
    (q): q is QueueLike => !!q && Array.isArray(q.messages),
  )
}

/** Abort without letting pi's post-run auto-continue eat the queued messages. */
export async function abortKeepingQueue(session: {
  agent?: object
  abort(): Promise<void>
}): Promise<void> {
  const queues = piQueues(session.agent)
  if (queues.length === 0) {
    console.warn('[fatiao] abortKeepingQueue: unexpected pi agent shape — queue not held during stop')
  }
  const held = queues.map((q) => ({ q, items: q.messages.splice(0) }))
  try {
    await session.abort()
  } finally {
    for (const h of held) if (h.items.length) h.q.messages.splice(0, 0, ...h.items)
  }
}

function isQueueLocator(v: unknown): v is QueueLocator {
  return typeof v === 'object' && v !== null && 'layer' in (v as Record<string, unknown>) && 'index' in (v as Record<string, unknown>)
}

/**
 * Shared primitive: clear the native queue and return the rest arrays (matched
 * entry removed) plus which layer it was found in. string target = first
 * exact-text match (promoteQueue/removeFromQueue); QueueLocator target =
 * layer+index (+optional expectedText). No replay — the caller decides what
 * to do with the matched entry (steer it to the front, or drop it). Used by
 * promoteQueue/removeFromQueue (string) and removeAt/editInQueue (locator) so the clear→find→split mechanics live in one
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
}
function clearAndSplit(
  host: QueueHost,
  loc: QueueLocator,
): {
  found: boolean
  inSteering: boolean
  restSteering: string[]
  restFollowUp: string[]
  cleared: QueueSnapshot
}
function clearAndSplit(
  host: QueueHost,
  target: string | QueueLocator,
): {
  found: boolean
  inSteering: boolean
  restSteering: string[]
  restFollowUp: string[]
  cleared?: QueueSnapshot
} {
  const cleared = host.clearQueue()
  if (isQueueLocator(target)) {
    const arr = target.layer === 'steering' ? cleared.steering : cleared.followUp
    const outOfRange = target.index < 0 || target.index >= arr.length
    const mismatch = !outOfRange && target.expectedText !== undefined && arr[target.index] !== target.expectedText
    const found = !outOfRange && !mismatch
    const inSteering = target.layer === 'steering'
    if (!found) {
      return { found: false, inSteering, restSteering: [...cleared.steering], restFollowUp: [...cleared.followUp], cleared }
    }
    if (target.layer === 'steering') {
      return { found: true, inSteering: true, restSteering: cleared.steering.filter((_, i) => i !== target.index), restFollowUp: [...cleared.followUp], cleared }
    }
    return { found: true, inSteering: false, restSteering: [...cleared.steering], restFollowUp: cleared.followUp.filter((_, i) => i !== target.index), cleared }
  }
  const text = target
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

export async function removeAt(
  host: QueueHost,
  loc: QueueLocator,
): Promise<{ ok: true } | { ok: false; reason: 'not-found' }> {
  const { found, restSteering, restFollowUp, cleared } = clearAndSplit(host, loc)
  if (!found) {
    await restoreNativeQueue({ steering: restSteering, followUp: restFollowUp }, host)
    void cleared
    return { ok: false, reason: 'not-found' }
  }
  await restoreNativeQueue({ steering: restSteering, followUp: restFollowUp }, host)
  return { ok: true }
}

export async function editInQueue(
  host: QueueHost,
  loc: QueueLocator,
  newText: string,
): Promise<{ ok: true } | { ok: false; reason: 'empty' | 'not-found' }> {
  if (newText.trim() === '') {
    return { ok: false, reason: 'empty' }
  }
  const { found, restSteering, restFollowUp, cleared } = clearAndSplit(host, loc)
  if (!found) {
    await restoreNativeQueue({ steering: restSteering, followUp: restFollowUp }, host)
    void cleared
    return { ok: false, reason: 'not-found' }
  }
  // Insert newText at SAME layer SAME index via splice on the restored arrays.
  let steering: string[]
  let followUp: string[]
  if (loc.layer === 'steering') {
    steering = [...restSteering]
    steering.splice(loc.index, 0, newText)
    followUp = [...restFollowUp]
  } else {
    steering = [...restSteering]
    followUp = [...restFollowUp]
    followUp.splice(loc.index, 0, newText)
  }
  await restoreNativeQueue({ steering, followUp }, host)
  return { ok: true }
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
