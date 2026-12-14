/**
 * Pure sender check (exported for plain-node selfcheck).
 * Accepts a WebContents (event.sender) or a WebFrameMain (event.senderFrame).
 * - WebContents: trusted iff its id equals the main window's webContents id.
 * - WebFrameMain: trusted iff the frame ITSELF is the main window's main frame
 *   (same frameTreeNodeId, falling back to processId+routingId), so child
 *   iframes inside the main window are NOT trusted. Legacy test fakes that
 *   only carry `top` and no frame identity of their own keep working.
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

  const mainFrame = main.mainFrame
  if (!mainFrame) return false
  // Real WebFrameMain carries its own identity: compare the frame itself.
  if (hasFrameIdentity(s) || hasFrameIdentity(sender)) {
    return frameIdsEqual(sender, mainFrame)
  }
  const top = s.top
  if (top && mainFrame) return frameIdsEqual(top, mainFrame)
  return false
}

/**
 * Process-wide main-window getter registered by the boot-wired IPC modules
 * that already receive one (session/settings/modelAuth/plugins/artifact).
 * Modules whose registration predates the getter (tools/skills/automation)
 * consult it lazily at call time, so registration order does not matter.
 */
let registeredMainWindowGetter: (() => { webContents?: unknown } | null | undefined) | null = null

export function setMainWindowGetter(
  getter: (() => { webContents?: unknown } | null | undefined) | null,
): void {
  registeredMainWindowGetter = getter
}

/**
 * Event-level gate used by IPC handlers. Rules (fail-closed for real IPC):
 *  - a missing event, or an event with no sender/senderFrame material at all,
 *    is a headless selfcheck harness fake (`handler({}, params)` /
 *    `handler(null, params)`) — real Electron invokes always carry both, and
 *    a renderer cannot produce a sender-less invoke, so those are allowed;
 *  - with a real sender present, the sender must match the main window's
 *    webContents (via the explicit getter when given, else the registered
 *    process-wide getter); no main window to match against => false.
 */
export function isTrustedSenderForEvent(
  e: { senderFrame?: unknown; sender?: unknown } | null | undefined,
  getMainWindow?: (() => { webContents?: unknown } | null | undefined) | null,
): boolean {
  if (!e) return true
  const sender = e.senderFrame ?? e.sender
  if (!sender) return true
  const getter = getMainWindow !== undefined ? getMainWindow : registeredMainWindowGetter
  if (!getter) return false
  let wc: unknown
  try {
    wc = getter()?.webContents
  } catch {
    return false
  }
  if (!wc) return false
  return isTrustedSender(sender, wc)
}

/** True when the value carries a frameTreeNodeId or processId+routingId of its own. */
function hasFrameIdentity(v: unknown): boolean {
  const f = v as { frameTreeNodeId?: unknown; processId?: unknown; routingId?: unknown }
  return (
    typeof f.frameTreeNodeId === 'number' ||
    (typeof f.processId === 'number' && typeof f.routingId === 'number')
  )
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
