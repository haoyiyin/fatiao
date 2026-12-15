/**
 * QA-1029 F1 — when does `Escape` inside Settings belong to Settings itself?
 *
 * Pure, DOM-shape-only helpers (no react import) so
 * `settingsEscape.selfcheck.mjs` can drive the real truth table in node.
 *
 * Two things own the key instead of the panel:
 *   - a *text* field: a half-typed model name must not be dismissed by the key
 *     that usually means "revert what I typed". Only text-entry inputs (and
 *     textarea / select / contenteditable) have in-progress input to protect;
 *     a radio, checkbox, button or range has none, so Escape still closes the
 *     panel there (QA-1101 D3: antd `Segmented` hides a radio input that takes
 *     focus on click, which used to pin Settings open forever);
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

/**
 * `<input>` types that hold in-progress text, and therefore own Escape.
 * A missing or empty `type` is the HTML default (`text`) and is handled in
 * `escapeIsOwnedByField`. Everything else — radio, checkbox, button, submit,
 * reset, range, color, file, date, time, datetime-local, month, week, ... —
 * does not own the key.
 */
export const TEXT_ENTRY_INPUT_TYPES = ['text', 'search', 'email', 'url', 'tel', 'password', 'number'] as const

const TEXT_ENTRY_INPUT_TYPE_SET: ReadonlySet<string> = new Set<string>(TEXT_ENTRY_INPUT_TYPES)

/** Reads the input's `type` as written (attribute first), normalised to lowercase. */
function inputType(el: { type?: unknown; getAttribute?: unknown }): string {
  let raw: unknown
  if (typeof el.getAttribute === 'function') {
    try {
      raw = (el.getAttribute as (name: string) => unknown)('type')
    } catch {
      raw = undefined
    }
  }
  if (typeof raw !== 'string') raw = el.type
  return typeof raw === 'string' ? raw.trim().toLowerCase() : ''
}

/** `target` is event.target (a DOM node in the app, a plain object in the gate). */
export function escapeIsOwnedByField(target: unknown): boolean {
  const el = target as
    | { tagName?: unknown; isContentEditable?: unknown; type?: unknown; getAttribute?: unknown }
    | null
    | undefined
  const tag = typeof el?.tagName === 'string' ? el.tagName.toUpperCase() : ''
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (el?.isContentEditable === true) return true
  if (tag !== 'INPUT' || !el) return false
  // A missing/empty type defaults to text; only text-entry types protect input.
  const type = inputType(el)
  return type === '' || TEXT_ENTRY_INPUT_TYPE_SET.has(type)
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

export const SETTINGS_MODAL_SELECTOR = '[role="dialog"], .ft-oauth-models-backdrop, [data-ft-model-form="open"]'

/** Escape at the panel root closes it unless a text field, an open overlay, or a modal/form owns the key. */
export function shouldCloseSettingsOnEscape(
  target: unknown,
  root: { querySelector: (sel: string) => unknown } | null | undefined,
  event?: { defaultPrevented?: unknown } | null,
): boolean {
  if (event?.defaultPrevented === true) return false
  const targetObj = target as { defaultPrevented?: unknown } | null | undefined
  if (targetObj?.defaultPrevented === true) return false
  if (root && typeof root.querySelector === 'function') {
    try {
      if (root.querySelector(SETTINGS_MODAL_SELECTOR) != null) return false
    } catch {}
  }
  return !escapeIsOwnedByField(target) && !hasOpenAntdOverlay(root)
}
