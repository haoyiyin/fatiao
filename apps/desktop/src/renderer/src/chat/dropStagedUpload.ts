import type { Attachment } from '../types/session'

/**
 * Removing a chip must also drop its STAGED copy. The picker already wrote the
 * file into `sessions/.staging/<id>/uploads/` and nothing removed it when the
 * chip was deleted, so re-attaching the same name silently became `name_1.ext`
 * while the draft leaked bytes no chip referenced.
 *
 * Main refuses the call once the session has a folder (index entry), so copies
 * that were already sent — the ones a late removal must never touch — are safe.
 */
export function dropRemovedStaged(
  sessionId: string | null | undefined,
  prev: readonly Attachment[],
  next: readonly Attachment[],
): void {
  if (!sessionId) return
  const kept = new Set(next.map((a) => a.id))
  for (const a of prev) {
    if (kept.has(a.id)) continue
    if (!a.relPath.startsWith('uploads/')) continue
    void window.api.dropStagedUpload({ sessionId, relPath: a.relPath, ...(a.artifactId ? { artifactId: a.artifactId } : {}) })
  }
}
