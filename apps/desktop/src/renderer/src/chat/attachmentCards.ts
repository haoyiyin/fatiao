// Ordered attachment render plan for user chat bubbles (Lane C).
// Pure module: no React, no Electron, no store. Runnable from plain node.
// Rules (spec issues 4+5):
// - Render attachments in their original order (no artifact-first regrouping).
// - An attachment with artifactId renders as a card ONLY when the artifact
//   object is actually present; otherwise it degrades to a file row
//   (icon + name + size). Never drop (never null).
// - Plan length always equals attachments length.

export interface AttachmentLike {
  id: string
  name: string
  size: number
  artifactId?: string | null
}

export interface ArtifactLike {
  id: string
}

export type AttachmentPlanItem<T extends ArtifactLike = ArtifactLike> =
  | { kind: 'card'; attachment: AttachmentLike; artifact: T }
  | { kind: 'file'; attachment: AttachmentLike }

/** Build the ordered render plan. `artifacts` may be undefined (store not
 * ready) — every attachment with an unresolvable artifactId becomes a file
 * row. The returned array has exactly one item per input attachment. */
export function buildAttachmentPlan<T extends ArtifactLike>(
  attachments: readonly AttachmentLike[] | null | undefined,
  artifacts: readonly T[] | null | undefined,
): AttachmentPlanItem<T>[] {
  const atts = Array.isArray(attachments) ? attachments : []
  const byId = new Map<string, T>()
  if (Array.isArray(artifacts)) {
    for (const a of artifacts) {
      if (a && typeof a.id === 'string' && !byId.has(a.id)) byId.set(a.id, a)
    }
  }
  return atts.map((a) => {
    const artifactId = typeof a?.artifactId === 'string' ? a.artifactId : ''
    if (artifactId) {
      const hit = byId.get(artifactId)
      if (hit) return { kind: 'card', attachment: a, artifact: hit }
    }
    return { kind: 'file', attachment: a }
  })
}

/** Pure-text bubble vs attachments-only (spec issue 5): a user message with
 * no text body but with attachments renders only the attachment group —
 * no bubble body, no name row, no action bar. */
export function shouldRenderAttachmentsOnly(
  role: string,
  hasContent: boolean,
  attachmentCount: number,
): boolean {
  return role === 'user' && !hasContent && attachmentCount > 0
}
