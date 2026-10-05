/** Distance from the bottom (px) within which the view counts as "following". Same as MessageBubble. */
export const NEAR_BOTTOM_PX = 24

/**
 * True when the scroll container sits at/near the bottom, i.e. new output should
 * keep being followed. Total function on purpose: a negative gap (over-scrolled,
 * some engines report one transiently) and non-finite / NaN inputs both return
 * true, so a glitch fails toward following, never toward a permanently stuck view.
 */
export function isNearBottom(
  m: { scrollTop: number; scrollHeight: number; clientHeight: number },
  threshold = NEAR_BOTTOM_PX,
): boolean {
  const gap = m.scrollHeight - m.scrollTop - m.clientHeight
  if (!Number.isFinite(gap)) return true
  return gap <= threshold
}
