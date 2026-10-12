/**
 * Pure helpers for the session-rename affordance (W1-A) — plain TS, no React,
 * so `sessionRename.selfcheck.mjs` can import the REAL module and falsify it.
 */

/** Cap for a renamed session title — the same bound the session-meta projection
 *  path uses (SessionContext.tsx `p.title.trim().slice(0, 60)`); the sidebar
 *  ellipsizes anything shorter on its own. */
export const MAX_RENAME_TITLE = 60

/**
 * Normalize a rename candidate: trim + cap. Returns null for empty /
 * whitespace-only input — the rename then CANCELS and the old title stays
 * (we never write an empty title).
 */
export function acceptRenameTitle(raw: string): string | null {
  const title = raw.trim().slice(0, MAX_RENAME_TITLE)
  return title === '' ? null : title
}

/**
 * Persistence payload for a renamed title — the exact shape
 * src/main/session/sessionTitle.ts writes (`appendUiEvent(sessionId, 'title',
 * sessionId, { title })`), so the reload reprojection (SessionContext.tsx
 * `projectSessionView` → `session/rename`) shows the new title after restart.
 */
export function buildTitleUiEventPayload(
  sessionId: string,
  title: string,
): { sessionId: string; kind: 'title'; id: string; patch: { title: string } } {
  return { sessionId, kind: 'title', id: sessionId, patch: { title } }
}
