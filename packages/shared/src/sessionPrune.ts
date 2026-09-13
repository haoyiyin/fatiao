/**
 * Pull-reconcile session prune — pure, no I/O, no React.
 *
 * Given the renderer's candidate session ids, the renderer's active session id
 * and the set of ids that still exist on disk (main-side truth), compute:
 *  - `missingIds`: ids in the candidate list that no longer exist on disk
 *    (deduped, order-preserving) — these must be pruned from the list;
 *  - `nextActiveSessionId`: the active id if it survives, otherwise the first
 *    surviving non-automation (`auto_sess_*`) id, else null. Automation-history
 *    sessions are never auto-activated (same rule as the session/delete reducer).
 *
 * A single pure function means the "which ids to prune" decision AND the
 * active-session handoff are one testable unit; the selfcheck locks both.
 */
export interface SessionPruneResult {
  missingIds: string[]
  nextActiveSessionId: string | null
}

export function computeSessionPrune(
  candidateIds: readonly string[],
  activeSessionId: string | null,
  existingIds: ReadonlySet<string>,
): SessionPruneResult {
  const seen = new Set<string>()
  const ordered: string[] = []
  const missingIds: string[] = []

  for (const id of candidateIds) {
    if (typeof id !== 'string' || id.length === 0) continue
    if (seen.has(id)) continue
    seen.add(id)
    ordered.push(id)
    if (!existingIds.has(id)) missingIds.push(id)
  }

  const missingSet = new Set(missingIds)
  let nextActiveSessionId = activeSessionId
  if (activeSessionId != null && missingSet.has(activeSessionId)) {
    nextActiveSessionId =
      ordered.find((id) => !missingSet.has(id) && !id.startsWith('auto_sess_')) ?? null
  }

  return { missingIds, nextActiveSessionId }
}
