/**
 * chat/messageJump.ts — the ONE pending "open this session at this message"
 * target (issue #233 §3).
 *
 * A search result click does two things that cannot be atomic: it dispatches
 * `session/select` (which may trigger an async transcript rehydrate) and asks the
 * chat to reveal a specific row. The request therefore lives in a tiny module
 * store that survives that gap: MessageList consumes it only once the row is
 * actually mounted, and keeps polling (loading older pages) until the target is
 * found or history is exhausted.
 *
 * Pure helpers are separated out so `messageJump.selfcheck.mjs` can drive them
 * without React or a DOM.
 */

export interface MessageJumpTarget {
  sessionId: string
  messageId: string
}

/** The slice of a rendered message this module needs to match a target. */
export interface JumpMessageLike {
  id?: string
  entryId?: string
}

let pending: MessageJumpTarget | null = null
const listeners = new Set<() => void>()

function notify(): void {
  for (const cb of [...listeners]) cb()
}

/** Ask the chat to reveal `messageId` in `sessionId` (overwrites any older ask). */
export function requestMessageJump(sessionId: string, messageId: string): void {
  if (!sessionId || !messageId) return
  pending = { sessionId, messageId }
  notify()
}

/** The pending target IF it belongs to the given session; otherwise null. */
export function pendingMessageJump(sessionId: string | null | undefined): MessageJumpTarget | null {
  if (!pending || !sessionId) return null
  return pending.sessionId === sessionId ? pending : null
}

/** Drop the pending target without jumping (Esc / view exit / consumed). */
export function clearMessageJump(): void {
  if (!pending) return
  pending = null
  notify()
}

export function subscribeMessageJump(cb: () => void): () => void {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}

/** True when a rendered row is the jump target (id OR durable entry id). */
export function messageMatchesTarget(m: JumpMessageLike, target: MessageJumpTarget | null): boolean {
  if (!target) return false
  return m.id === target.messageId || m.entryId === target.messageId
}

/** Index of the first row matching the target, or -1. */
export function findMessageIndex(
  messages: readonly JumpMessageLike[],
  target: MessageJumpTarget | null,
): number {
  if (!target) return -1
  return messages.findIndex((m) => messageMatchesTarget(m, target))
}

/**
 * CSS attribute-selector fragment for a message id. Ids are pi-generated, but the
 * value is escaped so an id containing a quote or backslash cannot break the
 * selector (and cannot inject one).
 */
export function messageDataSelector(messageId: string): string {
  const escaped = String(messageId).replace(/[\\"]/g, '\\$&')
  return `[data-message-id="${escaped}"], [data-entry-id="${escaped}"]`
}

/** How long the destination row stays visibly highlighted (ms). */
export const MESSAGE_JUMP_HIGHLIGHT_MS = 2600
