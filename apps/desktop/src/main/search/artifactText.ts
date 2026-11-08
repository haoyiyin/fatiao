/**
 * search/artifactText.ts — the searchable text of one artifact, derived purely
 * from its stored document (issue #233 §4). No fs, no DB: `indexArtifactDoc`
 * calls this at save/import/update time, and the one-time backfill calls it from
 * an already-loaded doc. There is deliberately NO format switch — every artifact
 * shape is walked generically, so a new format is indexed the day its strings
 * land in `content`.
 *
 * Not searchable (paths/dataURLs): they are storage detail, and a user typing a
 * term should not match a random absolute path. Title IS included because the
 * Library already filters by title, and a body+title query hits the same row.
 */

const SKIP_KEYS = new Set([
  'path',
  'pdfFile',
  'previewRef',
  'originalRef',
  'fidelityPdfRef',
  'thumbDataUrl',
  'dataUrl',
  'sourcePath',
])

/** Cap a single artifact's indexed text so a pathological doc cannot bloat the DB. */
export const ARTIFACT_TEXT_MAX_CHARS = 200_000

function collect(value: unknown, key: string | null, out: string[]): void {
  if (value == null) return
  if (typeof value === 'string') {
    if (key && SKIP_KEYS.has(key)) return
    if (value.startsWith('data:')) return
    if (value) out.push(value)
    return
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    out.push(String(value))
    return
  }
  if (Array.isArray(value)) {
    for (const v of value) collect(v, key, out)
    return
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) collect(v, k, out)
  }
}

/** `title + every string value in content`, whitespace-collapsed and capped. */
export function artifactSearchText(doc: {
  title?: unknown
  content?: unknown
}): string {
  const parts: string[] = []
  if (typeof doc.title === 'string' && doc.title) parts.push(doc.title)
  collect(doc.content, null, parts)
  return parts.join('\n').slice(0, ARTIFACT_TEXT_MAX_CHARS)
}
