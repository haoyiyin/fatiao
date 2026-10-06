/**
 * workspace/openTab.ts — pure "which tab does `openWorkspace` use" decision.
 *
 * No `electron` import: the tab host is injected, so the contract that matters
 * here — "a live tab is only NAVIGATED, never destroyed-and-recreated" — is
 * unit-testable without a window. That recreate loop is what pinned the main
 * process at ~50% CPU: `navigateTab` reported `ERR_ABORTED` as failure,
 * `openWorkspace` deleted the tab and created the same URL again, forever.
 */

export type TabNavigateResult = { ok: true } | { ok: false; message: string }
export type TabCreateResult = { ok: true; tabId: string } | { ok: false; message: string }

export type TabHost = {
  /** Is this tab id still present in the pool? */
  isLive(tabId: string): boolean
  navigate(tabId: string, url: string): Promise<TabNavigateResult> | TabNavigateResult
  create(url: string): TabCreateResult
}

export type OpenTabResult = { ok: true; tabId: string } | { ok: false; message: string }

/**
 * Resolve the single tab for a project.
 *
 * - Existing LIVE tab → navigate it once. On failure return a readable error;
 *   NEVER destroy + recreate (that is the retry loop this file exists to prevent).
 * - No tab, or a dead one → create exactly one.
 *
 * At most one `create` call happens per invocation, so no path can loop.
 */
export async function openProjectTab(
  host: TabHost,
  existingTabId: string | undefined,
  url: string,
): Promise<OpenTabResult> {
  if (existingTabId && host.isLive(existingTabId)) {
    const nav = await host.navigate(existingTabId, url)
    if (!nav.ok) return { ok: false, message: `Failed to load the workspace: ${nav.message}` }
    return { ok: true, tabId: existingTabId }
  }
  const created = host.create(url)
  if (!created.ok) return { ok: false, message: created.message }
  return { ok: true, tabId: created.tabId }
}

/**
 * Compare two URLs ignoring a trailing slash — Electron / the dev server may
 * normalize `…/s/<id>` to `…/s/<id>/`. Without this, the recorded URL and the
 * dev-server `ready` push would differ on every push and re-navigate the tab.
 */
export function sameUrl(a: string | undefined, b: string | undefined): boolean {
  const norm = (u: string | undefined): string => (u ?? '').replace(/\/+$/, '')
  return norm(a) === norm(b)
}
