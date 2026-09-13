/**
 * Pure sender check (exported for plain-node selfcheck).
 * Accepts a WebContents (event.sender) or a WebFrameMain (event.senderFrame).
 * - WebContents: trusted iff its id equals the main window's webContents id.
 * - WebFrameMain: trusted iff its top frame is the main window's main frame
 *   (same frameTreeNodeId, falling back to processId+routingId).
 *
 * Extracted from agentIpc.ts so `sessionIpc.ts` can gate its handlers without
 * importing the whole agentIpc graph (agentIpc imports `broadcastSessionChanged`
 * from sessionIpc — a static import back would form a cycle and pull the heavy
 * piSession graph into every sessionIpc selfcheck load path).
 */
export function isTrustedSender(sender: unknown, mainWebContents: unknown): boolean {
  if (!sender || !mainWebContents) return false
  const s = sender as { id?: unknown; top?: unknown }
  const main = mainWebContents as { id?: unknown; mainFrame?: unknown }

  const mainId = main.id
  if (typeof s.id === 'number' && typeof mainId === 'number') {
    return s.id === mainId
  }

  const top = s.top
  const mainFrame = main.mainFrame
  if (top && mainFrame) return frameIdsEqual(top, mainFrame)
  return false
}

function frameIdsEqual(a: unknown, b: unknown): boolean {
  const fa = a as { frameTreeNodeId?: unknown; processId?: unknown; routingId?: unknown }
  const fb = b as { frameTreeNodeId?: unknown; processId?: unknown; routingId?: unknown }
  if (typeof fa.frameTreeNodeId === 'number' && typeof fb.frameTreeNodeId === 'number') {
    return fa.frameTreeNodeId === fb.frameTreeNodeId
  }
  if (
    typeof fa.processId === 'number' &&
    typeof fa.routingId === 'number' &&
    typeof fb.processId === 'number' &&
    typeof fb.routingId === 'number'
  ) {
    return fa.processId === fb.processId && fa.routingId === fb.routingId
  }
  return false
}
