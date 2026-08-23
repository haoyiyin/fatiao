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
