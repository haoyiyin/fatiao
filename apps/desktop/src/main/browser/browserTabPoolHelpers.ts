export const GLOBAL_TAB_CAP = 32

export function canCreateTab(count: number, max = GLOBAL_TAB_CAP): boolean {
  return count < max
}

/**
 * Pick the next active tab id after destroying `destroyedId`.
 * `remainingIds` is the id list **before** delete (still contains destroyedId).
 * If destroyed was active, pick remaining[min(index, remaining.length-1)];
 * else keep current if still present; else first remaining or null.
 */
export function pickNextActiveTabId(
  remainingIds: string[],
  destroyedId: string,
  currentActive: string | null,
): string | null {
  const remaining = remainingIds.filter((id) => id !== destroyedId)
  if (remaining.length === 0) return null
  if (destroyedId === currentActive) {
    const index = remainingIds.indexOf(destroyedId)
    const clamped = Math.min(Math.max(index, 0), remaining.length - 1)
    return remaining[clamped] ?? null
  }
  if (currentActive && remaining.includes(currentActive)) return currentActive
  return remaining[0] ?? null
}

/**
 * Decide whether a rejected `webContents.loadURL()` is a REAL navigation failure.
 *
 * Electron rejects with `ERR_ABORTED (-3)` whenever a navigation is superseded or
 * replaced (SPA redirects, a second loadURL, history.replaceState) even though the
 * page DID load. Same convention the rest of this repo already relies on:
 * `tools/browserFetch.ts` and `artifact/pdf/generate.ts` both treat ERR_ABORTED as
 * "we cancelled/navigated away", not an error.
 *
 * The landing URL is the source of truth for an aborted navigation: if the
 * webContents ended up somewhere real, the navigation succeeded regardless of the
 * rejection. Only an aborted navigation that landed nowhere (`''` / `about:blank`)
 * counts as a failure.
 *
 * @returns `null` when the navigation is acceptable, else a human-readable failure.
 */
export function classifyNavigationOutcome(err: unknown, landedUrl: string): string | null {
  const code = (err as { code?: unknown } | null | undefined)?.code
  const message = err instanceof Error ? err.message : String(err ?? '')
  const aborted = code === -3 || /ERR_ABORTED|\(-3\)/.test(message)
  if (aborted) {
    const landed = String(landedUrl ?? '').trim()
    if (landed && landed !== 'about:blank') return null
    return `navigation aborted before the page loaded (${landed || 'no url'})`
  }
  return message || 'navigation failed'
}
