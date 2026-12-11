/**
 * Scroll-position math for the New-Task heatmap scroller.
 *
 * The newest week is what the page is opened for, but `.ft-heatmap-scroll`
 * overflows below ~1415px wide and its default `scrollLeft` of 0 parks the
 * viewport on the OLDEST week in LTR. These helpers are pure so the selfcheck
 * can pin both writing directions.
 *
 * Chromium's scroll coordinate model (measured on the live app, not guessed):
 *
 *   LTR scroller  `scrollLeft` runs [0 .. max]: `0` is the LEFT (oldest) edge and
 *                 `max` is the RIGHT (newest) edge.
 *   RTL scroller  `scrollLeft` runs [-max .. 0]: `0` is the RIGHT (newest) edge and
 *                 `-max` is the LEFT (oldest) edge.
 *
 * The RTL half is the bug this file now encodes: Chromium's RTL scroller starts at
 * `0` — which is already the newest week — so "pin to newest" means "leave it at
 * 0", NOT "drive it to the negative extreme". Writing `-max` there actively
 * scrolled Arabic users back to the OLDEST months (Dec..Jul) and hid today.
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
  // RTL: 0 IS the rightmost edge in Chromium's standard RTL model. Returning `-m`
  // here is the shipped bug — it lands on the oldest months.
  return rtl ? 0 : m
}

/**
 * Which physical edges are hiding content, for the soft edge-fade mask.
 *
 * `scrollLeft` ranges are direction-dependent (see the header): `lo` is the
 * leftmost scroll position and `hi` the rightmost, so "content is hidden to the
 * left" is `scrollLeft > lo` and "hidden to the right" is `scrollLeft < hi` in
 * BOTH directions. `tolerance` absorbs sub-pixel rounding at a flush edge.
 */
export function scrollFades(
  scrollLeft: number,
  max: number,
  rtl: boolean,
  tolerance = 1,
): { left: boolean; right: boolean } {
  const m = Number.isFinite(max) && max > 0 ? max : 0
  if (m === 0) return { left: false, right: false }
  const sl = Number.isFinite(scrollLeft) ? scrollLeft : rtl ? 0 : m
  const lo = rtl ? -m : 0
  const hi = rtl ? 0 : m
  const tol = Number.isFinite(tolerance) && tolerance > 0 ? tolerance : 0
  return { left: sl > lo + tol, right: sl < hi - tol }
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
