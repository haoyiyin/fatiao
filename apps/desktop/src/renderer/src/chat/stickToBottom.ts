/** Distance from the bottom (px) within which the view counts as "following". Tighter threshold for smoother UX. */
export const REATTACH_BOTTOM_PX = 4

/**
 * True when the scroll container sits at/near the bottom, i.e. new output should
 * keep being followed. Total function on purpose: a negative gap (over-scrolled,
 * some engines report one transiently) and non-finite / NaN inputs both return
 * true, so a glitch fails toward following, never toward a permanently stuck view.
 */
export function isNearBottom(
  m: { scrollTop: number; scrollHeight: number; clientHeight: number },
  threshold = REATTACH_BOTTOM_PX,
): boolean {
  const gap = m.scrollHeight - m.scrollTop - m.clientHeight
  if (!Number.isFinite(gap)) return true
  return gap <= threshold
}

/**
 * True when there is enough overflow to justify showing a jump-to-bottom control.
 * Minimum 4px of overflow to avoid flicker on edge cases.
 */
export function hasScrollOverflow(m: { scrollHeight: number; clientHeight: number }, minOverflowPx = 4): boolean {
  if (!Number.isFinite(m.scrollHeight) || !Number.isFinite(m.clientHeight)) return false
  return m.scrollHeight - m.clientHeight > minOverflowPx
}

/**
 * User scrolled up via wheel (negative deltaY = scrolling content upward).
 * Detach from bottom-follow mode immediately.
 */
export function shouldDetachOnWheel(deltaY: number): boolean {
  return deltaY < 0
}

/**
 * User dragged finger downward on touch (currentY > startY + 2).
 * This scrolls content upward → detach from bottom-follow mode.
 */
export function shouldDetachOnTouchMove(startY: number, currentY: number): boolean {
  return currentY > startY + 2
}

/**
 * Compute next stick state on scroll event.
 *
 * programmatic === true: our own programmatic scroll (rAF-coalesced), do NOT change stick state.
 * metrics.scrollTop < prevScrollTop: user scrolled up → immediately detach.
 * isNearBottom(metrics): re-attach if we're near bottom.
 * Otherwise: keep currentStick (do NOT snap back when detached).
 * detached = !stick && hasScrollOverflow.
 */
export function nextStickStateOnScroll(input: {
  currentStick: boolean
  prevScrollTop: number
  metrics: { scrollTop: number; scrollHeight: number; clientHeight: number }
  programmatic: boolean
  threshold?: number
}): { stick: boolean; detached: boolean } {
  const { currentStick, prevScrollTop, metrics, programmatic, threshold = REATTACH_BOTTOM_PX } = input

  // Never misclassify our own programmatic scrollTop = scrollHeight as user scroll
  if (programmatic) {
    return { stick: currentStick, detached: !currentStick && hasScrollOverflow(metrics) }
  }

  // User scrolled up → immediately detach, unless scrollHeight shrank while stuck at bottom
  // (browser clamped scrollTop to new bottom). Stay stuck in that case.
  if (metrics.scrollTop < prevScrollTop) {
    if (currentStick && isNearBottom(metrics, 1)) {
      return { stick: true, detached: false }
    }
    return { stick: false, detached: hasScrollOverflow(metrics) }
  }

  // Near bottom → re-attach
  if (isNearBottom(metrics, threshold)) {
    return { stick: true, detached: false }
  }

  // Otherwise: keep currentStick (do NOT snap back when detached)
  return { stick: currentStick, detached: !currentStick && hasScrollOverflow(metrics) }
}
