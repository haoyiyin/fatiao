/**
 * Session-title host service — the generic rename port for plugins.
 *
 * Any enabled pack backend may call `host.call('setSessionTitle', { sessionId,
 * title })` (see HOST_SERVICE_ALLOWLIST). The host validates the request,
 * rewrites an EXISTING session index entry through the session store, and — only
 * when the value actually changed — notifies the renderer LIVE via
 * `broadcastSessionChanged(sessionId, false, { title })` and persists a `title`
 * ui-event so a reload reprojects the same label.
 *
 * It never creates or resurrects a session: unknown / tombstoned / poisoned ids
 * are refused as `session not found`, exactly like `ensureSessionDir` refuses to
 * revive a deleted id. Trust level matches `annotateMessage` / `ensureSessionDir`
 * (the loader stamps the caller slug; the host does not verify it) — the title is
 * cosmetic, so any pack may relabel any existing conversation.
 *
 * The pure decision logic lives in `decideSessionTitle` (store call + validation,
 * no notifications) so the selfcheck can drive it against a temp dataRoot without
 * Electron. Notifications use dynamic imports to sidestep load-order cycles,
 * exactly as pluginRuntime.ts does for `ensureSessionDir`. Electron is never
 * imported here.
 */
import { setSessionTitle } from './store'

export type SetSessionTitleResult =
  | { ok: true; value: { changed: boolean; title: string } }
  | { ok: false; message: string }

/**
 * Pure decision: validate the raw request and run the store write. Never throws
 * and never touches the renderer — every failure (bad shape, bad id, missing or
 * tombstoned entry, invalid title) folds into `{ ok:false, message }`. Exported
 * separately from the service so the selfcheck can assert every branch against a
 * temp dataRoot.
 */
export function decideSessionTitle(raw: unknown): SetSessionTitleResult {
  const args = (raw && typeof raw === 'object' ? raw : {}) as { sessionId?: unknown; title?: unknown }
  if (typeof args.sessionId !== 'string' || !args.sessionId) {
    return { ok: false, message: 'setSessionTitle: invalid sessionId' }
  }
  if (typeof args.title !== 'string') {
    return { ok: false, message: 'setSessionTitle: invalid title' }
  }
  try {
    const result = setSessionTitle(args.sessionId, args.title)
    return { ok: true, value: { changed: result.changed, title: result.title } }
  } catch (err) {
    // Store errors (invalid id / invalid title / session not found) are the
    // service's answer, not an exception at the pack boundary.
    return { ok: false, message: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Best-effort live notifications for a changed title. Both are fire-and-forget:
 * a missing window or a store hiccup must never fail the caller's host.call.
 * Kept out of `decideSessionTitle` so the pure core stays Electron-free.
 */
async function notifyTitleChanged(sessionId: string, title: string): Promise<void> {
  try {
    const { broadcastSessionChanged } = await import('../sessionIpc')
    broadcastSessionChanged(sessionId, false, { title })
  } catch {
    /* notification only */
  }
  try {
    const { appendUiEvent } = await import('./uiEvents')
    appendUiEvent(sessionId, 'title', sessionId, { title })
  } catch {
    /* notification only */
  }
}

/**
 * host.call('setSessionTitle') entry point. Never throws. On a real change it
 * fires the renderer broadcast + ui-event (detached — the host call itself only
 * reports the store outcome). Returns the frozen `{ ok, value|message }` shape.
 */
export function setSessionTitleService(args: unknown): SetSessionTitleResult {
  const decision = decideSessionTitle(args)
  if (!decision.ok) return decision
  if (decision.value.changed) {
    // decideSessionTitle already proved sessionId is a non-empty string.
    const sessionId = (args as { sessionId: string }).sessionId
    void notifyTitleChanged(sessionId, decision.value.title)
  }
  return decision
}
