/**
 * QA-1029 F1 — when does `Escape` inside Settings belong to Settings itself?
 *
 * Pure, DOM-shape-only helpers (no react import) so
 * `settingsEscape.selfcheck.mjs` can drive the real truth table in node.
 *
 * Two things own the key instead of the panel:
 *   - a field: a half-typed model name must not be dismissed by the key that
 *     usually means "revert what I typed";
 *   - an open antd overlay: antd closes its own dropdown/picker on Escape, and
 *     one keystroke must not dismiss two layers at once.
 */

/** Open antd overlays that consume Escape themselves (hidden variants excluded). */
export const ANTD_OVERLAY_SELECTOR = [
  '.ant-select-dropdown:not(.ant-select-dropdown-hidden)',
  '.ant-dropdown:not(.ant-dropdown-hidden)',
  '.ant-picker-dropdown:not(.ant-picker-dropdown-hidden)',
  '.ant-popover:not(.ant-popover-hidden)',
  '.ant-modal-wrap',
].join(',')

/** `target` is event.target (a DOM node in the app, a plain object in the gate). */
export function escapeIsOwnedByField(target: unknown): boolean {
  const el = target as { tagName?: unknown; isContentEditable?: unknown } | null | undefined
  const tag = typeof el?.tagName === 'string' ? el.tagName.toUpperCase() : ''
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el?.isContentEditable === true
}

/** `root` is `document` in the app; the gate passes a stub with `querySelector`. */
export function hasOpenAntdOverlay(root: { querySelector: (sel: string) => unknown } | null | undefined): boolean {
  if (!root || typeof root.querySelector !== 'function') return false
  try {
    return root.querySelector(ANTD_OVERLAY_SELECTOR) != null
  } catch {
    return false
  }
}

/** Escape at the panel root closes it unless a field or an open overlay owns the key. */
export function shouldCloseSettingsOnEscape(
  target: unknown,
  root: { querySelector: (sel: string) => unknown } | null | undefined,
): boolean {
  return !escapeIsOwnedByField(target) && !hasOpenAntdOverlay(root)
}
