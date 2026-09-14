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

type TurnHook = (ctx: unknown, signal?: AbortSignal) => boolean | Promise<boolean>

/**
 * Stop must not eat the queued follow-ups.
 *
 * pi drains followUp at a turn boundary and `abort()` does NOT gate that drain:
 * a queued message is injected as a fresh (already-aborting) turn right after
 * Stop — it vanishes from the queue and shows up as a stray user turn.
 * (`stopKeepsQueue.selfcheck.mjs` proves it against the real pi Agent.)
 *
 * The loop's own escape hatch is `config.shouldStopAfterTurn` (checked right
 * before the drain): bailing there ends the run BEFORE the queue is touched, so
 * the queue and its UI mirror stay as-is — no clear/restore, no flicker.
 *
 * Version note: pi 0.84 wires `agent.shouldStopAfterTurn` into that config;
 * 0.80.x (what this app runs) only honours the config field, so we patch the
 * per-run config too. Hooks set by pi are chained, never clobbered.
 */
export function installStopKeepsQueue(agent: object): void {
  // A pi AgentSession wrapper is easy to pass by mistake — it has no
  // createLoopConfig, so the guard would silently no-op. Resolve to the Agent.
  const wrapper = agent as { agent?: object; createLoopConfig?: unknown }
  const a = (typeof wrapper.createLoopConfig === 'function' ? agent : wrapper.agent) as
    | {
        signal?: AbortSignal
        shouldStopAfterTurn?: TurnHook
        createLoopConfig?: (options?: unknown) => Record<string, unknown> | undefined
      }
    | undefined
  if (!a || typeof a.createLoopConfig !== 'function') {
    console.warn('[fatiao] installStopKeepsQueue: unexpected pi agent shape — stop guard NOT installed')
    return
  }
  const prev = a.shouldStopAfterTurn
  const stopHook: TurnHook = async (ctx, signal) => {
    // 0.80.x does not pass the signal; fall back to the live run's.
    if ((signal ?? a.signal)?.aborted) return true
    return prev ? (await prev(ctx, signal)) === true : false
  }
  a.shouldStopAfterTurn = stopHook
  const orig = a.createLoopConfig
  if (typeof orig === 'function') {
    a.createLoopConfig = function (this: unknown, options?: unknown) {
      const cfg = orig.call(this, options)
      // Dispatch through the field so the per-run semantics match 0.84.x
      // (there the config is rebuilt from the current field at each run start).
      if (cfg && cfg.shouldStopAfterTurn === undefined) {
        cfg.shouldStopAfterTurn = (ctx: unknown, signal?: AbortSignal) =>
          a.shouldStopAfterTurn ? a.shouldStopAfterTurn(ctx, signal) : false
      }
      return cfg
    }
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
