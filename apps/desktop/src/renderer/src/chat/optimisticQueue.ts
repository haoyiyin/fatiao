import type { QueuedMessage } from '../types/session'

/**
 * Optimistic queue rows.
 *
 * Measured defect: pressing Enter during a run makes the message reach main at
 * once, but the `.ft-queue-strip` stayed invisible for three to four seconds.
 * The strip is derived only from `queueMirrorRef`, and that mirror is filled only
 * by an incoming `queue_update` event — so between the send being taken and that
 * event landing there is nothing to draw, even though the composer had already
 * cleared itself and the user had no acknowledgement at all.
 *
 * This module is the renderer-side bridge: the moment a send is taken while the
 * session is busy, one row is recorded here under a renderer-owned id, and the
 * display queue becomes mirror rows plus rows still waiting for the mirror.
 * Reconciliation is by text and COUNT-aware (two identical sends are two rows,
 * so one arriving mirror occurrence may only retire one of them), which is the
 * same discipline `hideReservedQueueItems` uses for promote reservations.
 *
 * Deliberate limits: this is display-only. Main stays the owner of the queue; a
 * row here can never be promoted, edited or drained, and it disappears as soon as
 * the authoritative snapshot explains it (or the session reaches a terminal
 * state / the send is rejected).
 */

/** One renderer-owned row awaiting its authoritative mirror occurrence. */
export type OptimisticQueueEntry = {
  /** Stable client id, always `opt:<n>`, never a mirror (`q…`) hash. */
  id: string
  text: string
  createdAt: number
}

/**
 * Per-session optimistic rows plus the counter that keeps their ids stable.
 * `seq` lives here rather than at module scope so two independently created
 * queues (tests, or a future second bridge) never mint colliding ids.
 */
export type OptimisticQueue = {
  seq: number
  bySession: Map<string, OptimisticQueueEntry[]>
}

/**
 * Hard cap per session. Main's native queue caps at 8 entries, so a correct
 * stream never reaches this; the cap exists because an optimistic row is only
 * removed by a snapshot that explains it, and a session whose events never
 * arrive must not grow an unbounded list.
 */
export const OPTIMISTIC_QUEUE_MAX = 16

export const OPTIMISTIC_ID_PREFIX = 'opt:'

export function createOptimisticQueue(): OptimisticQueue {
  return { seq: 0, bySession: new Map() }
}

export function isOptimisticId(id: string | undefined | null): boolean {
  return typeof id === 'string' && id.startsWith(OPTIMISTIC_ID_PREFIX)
}

/**
 * Record one row taken by a send while the session was busy. Returns the entry
 * so the caller can drop exactly this row if the send is then rejected; returns
 * undefined for empty text, which must never produce a row.
 */
export function addOptimistic(
  queue: OptimisticQueue,
  sessionId: string,
  text: string,
  now: number = Date.now(),
): OptimisticQueueEntry | undefined {
  if (!sessionId || !text.trim()) return undefined
  queue.seq += 1
  const entry: OptimisticQueueEntry = { id: `${OPTIMISTIC_ID_PREFIX}${queue.seq}`, text, createdAt: now }
  const list = queue.bySession.get(sessionId) ?? []
  list.push(entry)
  // Oldest-first eviction: the newest send is the one the user just made, so it
  // is the row that must survive a cap overflow.
  while (list.length > OPTIMISTIC_QUEUE_MAX) list.shift()
  queue.bySession.set(sessionId, list)
  return queue.bySession.get(sessionId)?.find((item) => item.id === entry.id)
}

/**
 * Retire every optimistic row that an authoritative snapshot explains.
 *
 * Matching is by exact text and count-aware: the mirror is walked occurrence by
 * occurrence, and each occurrence may retire at most one optimistic row with the
 * same text. Two sends of "ok" against one queued "ok" therefore leave exactly
 * one row (the second is still only optimistic), while two queued "ok" entries
 * retire both. Returns how many rows were retired.
 */
export function reconcileOptimistic(
  queue: OptimisticQueue,
  sessionId: string,
  steering: readonly string[],
  followUp: readonly string[],
): number {
  const list = queue.bySession.get(sessionId)
  if (!list || list.length === 0) return 0
  // Remaining occurrences per text, in the mirror's own order.
  const remaining = new Map<string, number>()
  for (const text of [...steering, ...followUp]) {
    remaining.set(text, (remaining.get(text) ?? 0) + 1)
  }
  const kept: OptimisticQueueEntry[] = []
  let retired = 0
  for (const entry of list) {
    const count = remaining.get(entry.text) ?? 0
    if (count > 0) {
      remaining.set(entry.text, count - 1)
      retired += 1
      continue
    }
    kept.push(entry)
  }
  if (retired === 0) return 0
  if (kept.length > 0) queue.bySession.set(sessionId, kept)
  else queue.bySession.delete(sessionId)
  return retired
}

/** Drop exactly one row by its client id. Never touches another session. */
export function dropOptimistic(queue: OptimisticQueue, sessionId: string, id: string): boolean {
  const list = queue.bySession.get(sessionId)
  if (!list) return false
  const next = list.filter((entry) => entry.id !== id)
  if (next.length === list.length) return false
  if (next.length > 0) queue.bySession.set(sessionId, next)
  else queue.bySession.delete(sessionId)
  return true
}

/**
 * Drop every row for one session: the session reached done/error/cancelled, so
 * nothing can still be waiting for a first snapshot there. Rows the mirror
 * already explained are gone, and any real queued entry that survives a
 * cancelled run comes back through the next `queue_update`.
 */
export function dropSessionOptimistic(queue: OptimisticQueue, sessionId: string): boolean {
  return queue.bySession.delete(sessionId)
}

/**
 * Forget sessions that no longer exist in the store. Same rule the queue mirror
 * uses: a deleted session must not keep a renderer-side list alive. Returns how
 * many sessions were forgotten.
 */
export function gcOptimistic(queue: OptimisticQueue, liveSessionIds: Iterable<string>): number {
  const live = liveSessionIds instanceof Set ? liveSessionIds : new Set(liveSessionIds)
  let removed = 0
  for (const sessionId of Array.from(queue.bySession.keys())) {
    if (live.has(sessionId)) continue
    queue.bySession.delete(sessionId)
    removed += 1
  }
  return removed
}

/**
 * Display queue for one session: authoritative mirror rows first (they are what
 * main will actually run next), then rows still waiting for their snapshot.
 * Ordering inside each group is preserved so a snapshot flip cannot reshuffle
 * two sends the user already sees.
 */
export function mergeQueueView(
  mirrorItems: readonly QueuedMessage[],
  queue: OptimisticQueue,
  sessionId: string | null | undefined,
): QueuedMessage[] {
  if (!sessionId) return [...mirrorItems]
  const pending = queue.bySession.get(sessionId)
  if (!pending || pending.length === 0) return [...mirrorItems]
  return [
    ...mirrorItems,
    ...pending.map((entry) => ({ id: entry.id, text: entry.text, createdAt: entry.createdAt })),
  ]
}
