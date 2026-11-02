/**
 * QA-1101 B2 — who owns `Escape` while the artifact overlay (`.ft-output-overlay`)
 * is up?
 *
 * Pure, DOM-shape-only helpers (no react import) so `overlayEscape.selfcheck.mjs` can
 * drive the real truth table in node. The field/overlay rules are COMPOSED from
 * `./settingsEscape` instead of re-spelled, so "one owner per surface" is the same
 * contract on both surfaces and the two cannot drift apart.
 *
 * Why a document listener and not `onKeyDown` on the host: opening an artifact card is a
 * pointer click on a card in the chat column, which leaves focus on `<body>` — no keydown
 * would ever reach the overlay host. SettingsPanel keeps a document listener beside its
 * root handler for the same reason.
 *
 * ONE owner: that listener exists only while the overlay is on screen, and Settings'
 * listener only exists while Settings is the main view — the overlay requires
 * `mainView === 'chat'`, so the two are never mounted together.
 */

import { escapeIsOwnedByField, hasOpenAntdOverlay } from './settingsEscape'

/** The overlay host element — ONE marker shared by App.css, AppShell and this rule. */
export const OUTPUT_OVERLAY_SELECTOR = '.ft-output-overlay'

/**
 * `target` is event.target (a DOM node in the app, a plain object in the gate).
 *
 * Not part of the boolean decision below (the field rule is deliberately
 * location-independent — see there); exported so the gate can pin the premise the fix
 * relies on: every editing surface of the artifact editor renders INSIDE the overlay
 * host, i.e. "focus is in the editor" and "target is inside `.ft-output-overlay`" name
 * the same situation.
 */
export function isInsideOutputOverlay(target: unknown): boolean {
  const el = target as { closest?: unknown } | null | undefined
  if (!el || typeof el.closest !== 'function') return false
  try {
    return (el.closest as (sel: string) => unknown)(OUTPUT_OVERLAY_SELECTOR) != null
  } catch {
    return false
  }
}

export interface OutputEscapeContext {
  /** `document` in the app; the gate passes a stub with `querySelector`. */
  root?: { querySelector: (sel: string) => unknown } | null
  /** `true` when a handler closer to the editor already consumed the key. */
  defaultPrevented?: boolean
}

/**
 * Does `target` hold in-progress TEXT, i.e. is it a field that owns Escape?
 *
 * Same rule as Settings, with one refinement that only matters in the overlay: a
 * `readOnly` `<input>` owns nothing. antd renders `Select` / `DatePicker` as a read-only
 * input whose value comes from a popup (and the popup itself is covered by the
 * open-overlay rule), so calling that a text field would make Escape a silent no-op
 * whenever focus happened to sit on such a control.
 */
export function escapeFieldHoldsText(target: unknown): boolean {
  if (!escapeIsOwnedByField(target)) return false
  const el = target as { tagName?: unknown; readOnly?: unknown } | null | undefined
  const tag = typeof el?.tagName === 'string' ? el.tagName.toUpperCase() : ''
  if (tag === 'INPUT' && el?.readOnly === true) return false
  return true
}

/**
 * Should this Escape collapse the output overlay (same `onCollapse` the header's
 * Collapse button calls)?
 *
 * `false` means another surface owns the key and will act on it; collapsing too would
 * dismiss two layers with one keystroke, or destroy in-progress editing:
 *   1. a handler closer to the editor already consumed the key (`preventDefault`);
 *   2. an open antd overlay (select / dropdown / picker / popover / modal) sits above
 *      the panel and closes itself on Esc — identical to the Settings rule;
 *   3. the focused element holds in-progress text (text-entry input / textarea / select /
 *      contenteditable). Inside the overlay that is the artifact editor's own keymap: the
 *      md WYSIWYG canvas, the md plain-text textarea, the HTML source textarea, the sheet
 *      cell input and the browser address bar all take this branch, so Esc keeps their
 *      meaning. Outside the overlay the same branch protects the two in-progress edits
 *      that already own Esc in the chat column: an inline message edit (MessageBubble's
 *      `onEscapeKey` → cancelEdit) and the composer draft. That is why the rule does not
 *      ask where the field is — Escape belongs to the field, not to the layer it sits in.
 */
export function shouldCollapseOutputOnEscape(target: unknown, ctx: OutputEscapeContext = {}): boolean {
  if (ctx.defaultPrevented === true) return false
  if (hasOpenAntdOverlay(ctx.root)) return false
  if (escapeFieldHoldsText(target)) return false
  return true
}
