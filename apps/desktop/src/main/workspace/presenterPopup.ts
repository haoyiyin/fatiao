/**
 * workspace/presenterPopup.ts — Lane C5: which window.open URLs become a real popup.
 *
 * Vendor presenter is `window.open(…/s/:id/presenter)`. The embedded Bing tab
 * still denies every popup (browserTabPool); only workspace tabs replace the
 * handler. Pure so a plain-node selfcheck can prove the matcher.
 */

const PRESENTER_PATH = /\/s\/[^/]+\/presenter(?:\/|$)/i

function pathnameOf(raw: string): string {
  try {
    return new URL(raw).pathname
  } catch {
    return raw
  }
}

/** True when `url` is the vendor presenter route (`/s/<id>/presenter`). */
export function isWorkspacePresenterUrl(raw: string): boolean {
  const path = pathnameOf(raw)
  if (PRESENTER_PATH.test(path)) return true
  return false
}

export type WorkspaceWindowOpenAction = 'allow' | 'deny'

/** `{ action: 'allow' }` only for the presenter path; everything else stays deny. */
export function workspaceWindowOpenAction(url: string): WorkspaceWindowOpenAction {
  return isWorkspacePresenterUrl(url) ? 'allow' : 'deny'
}
