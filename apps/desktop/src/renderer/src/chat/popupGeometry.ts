// popupGeometry — viewport-safe horizontal placement for the chat popups that are
// PORTALED to <body> (issue #240: the model menu and the per-row thinking-level
// menu painted past the right edge of the main window).
//
// No React / DOM imports: pure numbers in, numbers out, so the renderer selfcheck
// (`popupGeometry.selfcheck.mjs`) can drive it with plain `node`.
//
// Contract:
//   * the box is never wider than the viewport allows, so CSS can never force an
//     overflow on its own — and the CSS floor (`min-width`) comes back with it,
//     already clamped, because a stylesheet `min-width` outranks an inline
//     `max-width` and would otherwise re-open the overflow on a narrow window;
//   * `left` is floored at the safe margin and `left + width` never passes
//     `viewportWidth - margin`, whatever the caller's anchor is;
//   * anchors are honoured when they fit: `align: 'left'` lines the box's left edge
//     up with the trigger, `align: 'right'` lines its right edge up;
//   * the answer never depends on the box having been measured yet — a zero or
//     garbage measurement degrades to the anchor, and the next layout pass
//     re-clamps with the real number.

/** Space kept between the box and the viewport edge (px). Callers may override. */
export const POPUP_VIEWPORT_MARGIN = 8

/** Width a caller's box falls back to while it has not been measured yet (px). */
export const POPUP_FALLBACK_WIDTH = 240

/** The floor handed back when a caller names none (px). Callers normally pass their CSS one. */
export const POPUP_MIN_WIDTH = 1

export type PopupHorizontalInput = {
  /** The trigger's viewport-relative rect (`getBoundingClientRect()`). */
  triggerLeft: number
  triggerRight: number
  /** Measured box width; a falsy/garbage value means "not measured yet". */
  width?: number
  /** `window.innerWidth`. */
  viewportWidth: number
  /** Which trigger edge the box prefers to line up with. Default 'left'. */
  align?: 'left' | 'right'
  /** Safety gap from the viewport edge. */
  margin?: number
  /** Preferred width, used when the box has not been measured yet. */
  fallbackWidth?: number
  /** Floor the CSS box needs (`min-width`). */
  minWidth?: number
}

export type PopupHorizontal = {
  /** Resolved viewport-safe left edge, in px, for a `position: fixed` box. */
  left: number
  /** Width the box must not exceed; feed it to `maxWidth` in the inline style. */
  width: number
  /**
   * The floor to apply as `minWidth` — `min(minWidth, width)`. CSS gives `min-width`
   * precedence over `max-width`, so a stylesheet floor left alone (e.g. the list's
   * `14em`) would re-introduce the overflow on a very narrow window.
   */
  minWidth: number
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/**
 * Place a fixed-position popup horizontally: honour the anchor (align its left or
 * its right edge to the trigger), then clamp so the whole box stays inside the
 * viewport minus `margin` on both sides. On a viewport narrower than
 * `width + 2 * margin` the box is shrunk to fit — it never overflows by more than
 * one rounding unit — and `minWidth` comes back `<= width`, so the returned triple
 * can be spread straight into the inline style without CSS re-opening it.
 */
export function placePopupHorizontally(input: PopupHorizontalInput): PopupHorizontal {
  const margin = Math.max(0, Math.floor(finiteOr(input.margin, POPUP_VIEWPORT_MARGIN)))
  const minWidth = Math.max(0, Math.floor(finiteOr(input.minWidth, POPUP_MIN_WIDTH)))
  const viewportWidth = Math.max(0, Math.floor(finiteOr(input.viewportWidth, 0)))
  const room = Math.max(0, viewportWidth - 2 * margin)
  const fallbackWidth = Math.max(0, Math.floor(finiteOr(input.fallbackWidth, POPUP_FALLBACK_WIDTH)))
  const measured = Math.floor(finiteOr(input.width, 0))

  // Shrink to the room available, but never announce WIDER than the box really is: an
  // over-wide number would only pull the clamp left and shrink the box silently.
  // Unmeasured → the caller's fallback; measured → the measurement itself.
  const width = Math.min(measured > 0 ? measured : fallbackWidth, room)

  const triggerLeft = finiteOr(input.triggerLeft, margin)
  const triggerRight = finiteOr(input.triggerRight, triggerLeft + width)
  const preferred = input.align === 'right' ? triggerRight - width : triggerLeft
  const maxLeft = Math.max(margin, viewportWidth - width - margin)
  const left = Math.min(Math.max(Math.floor(preferred), margin), maxLeft)
  return { left, width, minWidth: Math.min(minWidth, width) }
}
