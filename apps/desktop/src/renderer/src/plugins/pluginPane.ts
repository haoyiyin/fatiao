/**
 * Logic for the plugins pane that must be provable without React/antd
 * (QA-1027 L7: "uninstall leaves you on a dead config page").
 *
 * Why this exists: the row's uninstall Popconfirm renders in a portal but still
 * re-enters the React tree, so confirming it ALSO runs the row's `onClick` and
 * sets `selectedId` to the plugin that is being deleted. The pane then mounted
 * its config page for a pack that plugins:get can no longer find, and the user
 * was parked on "Failed to load settings" with no toast and no way back. Two
 * rules close that hole:
 *   1. a successful uninstall clears the selection (back to the list, current
 *      page kept — `useListQuery` only resets the page on a query change),
 *   2. a config load failure for a plugin that is not in plugins:list leaves
 *      the dead page instead of rendering it.
 */

export interface UninstallResult {
  ok: boolean
  value?: { removed: boolean; message?: string }
  message?: string
}

export interface UninstallDeps {
  remove: (pluginId: string) => Promise<UninstallResult>
  /** Drop the selection: the removed plugin's config page is dead. */
  clearSelection: () => void
  /** Repaint plugin seats/nav for the packs that are still installed. */
  reloadUi: () => void
  /** Re-read the list. Keeps the current page (no query change). */
  refresh: () => Promise<void>
  notify: { success: (m: string) => void; error: (m: string) => void }
  copy: { success: string; error: string }
}

/** Resolves true when the pack was removed (selection cleared, success toast). */
export async function runUninstall(pluginId: string, deps: UninstallDeps): Promise<boolean> {
  try {
    const res = await deps.remove(pluginId)
    if (res?.ok && res.value?.removed === true) {
      deps.clearSelection()
      deps.notify.success(deps.copy.success)
      deps.reloadUi()
      await deps.refresh()
      return true
    }
    deps.notify.error(res?.message || res?.value?.message || deps.copy.error)
  } catch {
    deps.notify.error(deps.copy.error)
  }
  return false
}

/**
 * `plugins:list` answered and the id is not in it. An unreadable answer
 * (`ok !== true`, non-array, null) is NOT "missing" — we do not eject the user
 * off a working page because the list call hiccupped.
 */
export function pluginMissing(list: unknown, pluginId: string): boolean {
  const res = list as { ok?: boolean; value?: Array<{ pluginId?: string }> } | null | undefined
  if (!res || res.ok !== true || !Array.isArray(res.value)) return false
  return !res.value.some((p) => p?.pluginId === pluginId)
}

/** What a failed `plugins:get` should do: leave, or show the load error in place. */
export function loadFailureAction(listed: unknown, pluginId: string): 'back' | 'showError' {
  return pluginMissing(listed, pluginId) ? 'back' : 'showError'
}
