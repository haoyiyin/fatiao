export interface AdoptIndexEntry {
  sessionId: string
  relativeDir?: string
  createdAt?: number
  folderName?: string
  createdDate?: string
  /** First user message excerpt (index title) — the history label. */
  title?: string
  /** When the first user message was sent (display/sort time). */
  firstMessageAt?: number
}

export function isAutoSessionId(id: string): boolean {
  return typeof id === 'string' && id.startsWith('auto_sess_')
}

/** Title/time an adopted index entry contributes to the renderer session. */
export interface AdoptOpen {
  title: string
  createdAt?: number
}

/**
 * Map an index entry onto the session the renderer opens.
 * Title comes from the index (stamped on the first send); a bare folder name
 * (raw digits like 20260913224422) is never used unless it is the legacy short
 * form. Time is the first-message time, so the sidebar does not show the
 * restart moment.
 */
export function adoptEntryToOpen(e: AdoptIndexEntry): AdoptOpen {
  const idxTitle = typeof e.title === 'string' ? e.title.trim() : ''
  const folder = typeof e.folderName === 'string' ? e.folderName : ''
  const title = idxTitle || (folder && folder.length <= 8 ? folder : String(e.sessionId ?? '').slice(0, 8))
  const createdAt =
    typeof e.firstMessageAt === 'number'
      ? e.firstMessageAt
      : typeof e.createdAt === 'number'
        ? e.createdAt
        : undefined
  return createdAt !== undefined ? { title, createdAt } : { title }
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
