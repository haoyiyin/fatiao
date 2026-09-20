/**
 * Pure list search + paging helpers shared by the four list views
 * (local skills, local plugins, skill workshop, plugin workshop).
 *
 * Deliberately React-free so it can be unit-checked under plain Node
 * (see listQuery.selfcheck.mjs).
 */

/** Rows shown per page in every list view. */
export const LIST_PAGE_SIZE = 10

/**
 * Case-insensitive substring match of `q` against any haystack.
 * Empty/whitespace query matches everything; undefined entries are ignored.
 */
export function matchesQuery(haystacks: Array<string | undefined>, q: string): boolean {
  const needle = q.trim().toLowerCase()
  if (!needle) return true
  for (const hay of haystacks) {
    if (hay === undefined) continue
    if (hay.toLowerCase().includes(needle)) return true
  }
  return false
}

/** Keep only items whose `fields(item)` match `q`. */
export function filterByQuery<T>(items: T[], q: string, fields: (item: T) => Array<string | undefined>): T[] {
  const needle = q.trim()
  if (!needle) return items
  return items.filter((item) => matchesQuery(fields(item), q))
}

/** Clamp a 1-based page number into [1, lastPage]; empty list pins to 1. */
export function clampPage(page: number, total: number, pageSize = LIST_PAGE_SIZE): number {
  const last = Math.max(1, Math.ceil(total / pageSize))
  if (!Number.isFinite(page) || page < 1) return 1
  return Math.min(Math.floor(page), last)
}

/** Slice the 1-based `page` out of `items`. */
export function pageSlice<T>(items: T[], page: number, pageSize = LIST_PAGE_SIZE): T[] {
  const safe = clampPage(page, items.length, pageSize)
  const start = (safe - 1) * pageSize
  return items.slice(start, start + pageSize)
}
