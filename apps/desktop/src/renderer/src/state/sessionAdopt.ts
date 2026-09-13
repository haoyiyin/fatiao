export interface AdoptIndexEntry {
  sessionId: string
  relativeDir?: string
  createdAt?: number
  folderName?: string
  createdDate?: string
}

export function isAutoSessionId(id: string): boolean {
  return typeof id === 'string' && id.startsWith('auto_sess_')
}

/**
 * Pure adopt decision — which index entries should be copied into renderer list.
 * Inputs are all trusted strings; invalid ids are skipped (never crash).
 * Order = input order (stable). Caller may sort by createdAt if needed.
 */
export function computeAdoptEntries(
  localIds: ReadonlySet<string>,
  indexEntries: readonly AdoptIndexEntry[] | null | undefined,
  deletedIds: ReadonlySet<string> | null | undefined,
): AdoptIndexEntry[] {
  if (!Array.isArray(indexEntries) || indexEntries.length === 0) return []
  const deleted = deletedIds ?? new Set<string>()
  const out: AdoptIndexEntry[] = []
  const seen = new Set<string>()
  for (const e of indexEntries) {
    if (!e || typeof e !== 'object') continue
    const id = (e as AdoptIndexEntry).sessionId
    if (typeof id !== 'string' || id.length === 0) continue
    if (seen.has(id)) continue
    seen.add(id)
    if (localIds.has(id)) continue
    if (deleted.has(id)) continue
    if (isAutoSessionId(id)) continue
    out.push(e as AdoptIndexEntry)
  }
  return out
}
