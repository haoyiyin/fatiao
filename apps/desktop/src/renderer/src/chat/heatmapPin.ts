/**
 * Scroll-position math for the New-Task heatmap scroller.
 *
 * The newest week is what the page is opened for, but `.ft-heatmap-scroll`
 * overflows below ~1415px wide and its default `scrollLeft` of 0 parks the
 * viewport on the OLDEST week. These helpers are pure so the selfcheck can pin
 * both writing directions.
 *
 * LTR scrollers count from the left edge (0 = oldest, `max` = newest); RTL
 * scrollers count from the right edge (0 = oldest, `-max` = newest), which is
 * why the newest offset is direction-dependent and can be negative.
 */

/** `scrollWidth - clientWidth` for an element. Unmeasurable inputs → 0. */
export function maxScrollWidth(scrollWidth: number, clientWidth: number): number {
  // An unmeasurable scroller (NaN from a detached node, Infinity from a probe)
  // must not produce a NaN scroll target — fall back to "does not scroll".
  if (!Number.isFinite(scrollWidth) || !Number.isFinite(clientWidth)) return 0
  const max = scrollWidth - clientWidth
  return max > 0 ? max : 0
}

/** `scrollLeft` value that pins the viewport to the newest (rightmost) week. */
export function newestScrollLeft(max: number, rtl: boolean): number {
  const m = Number.isFinite(max) && max > 0 ? max : 0
  return rtl ? -m : m
}

/**
 * Is the viewport still parked at the newest week? `tolerance` absorbs the
 * sub-pixel rounding browsers apply to `scrollLeft` (and the RTL sign).
 */
export function isAtNewest(scrollLeft: number, max: number, rtl: boolean, tolerance = 2): boolean {
  const target = newestScrollLeft(max, rtl)
  return Math.abs((Number.isFinite(scrollLeft) ? scrollLeft : 0) - target) <= Math.max(0, tolerance)
}

/**
 * Where the scroller should sit after a resize: follow the newest week only
 * while the user has not scrolled away from it. Once they deliberately scroll
 * left, a later resize must not yank them back.
 */
export function scrollLeftAfterResize(scrollLeft: number, max: number, rtl: boolean, pinned: boolean): number {
  if (!pinned) return scrollLeft
  return newestScrollLeft(max, rtl)
}
