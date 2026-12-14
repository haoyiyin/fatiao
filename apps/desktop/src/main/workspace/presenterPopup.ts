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

function isLoopbackHttpOrigin(raw: string): boolean {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return true // relative path — origin-less, the presenter route itself is the gate
  }
  if (u.protocol !== 'http:') return false
  const h = u.hostname.toLowerCase()
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]'
}

/** True when `url` is the vendor presenter route (`/s/<id>/presenter`) on a loopback HTTP origin. */
export function isWorkspacePresenterUrl(raw: string): boolean {
  const path = pathnameOf(raw)
  if (!PRESENTER_PATH.test(path)) return false
  return isLoopbackHttpOrigin(raw)
}

export type WorkspaceWindowOpenAction = 'allow' | 'deny'

/** `{ action: 'allow' }` only for the presenter path; everything else stays deny. */
export function workspaceWindowOpenAction(url: string): WorkspaceWindowOpenAction {
  return isWorkspacePresenterUrl(url) ? 'allow' : 'deny'
}
