/**
 * search/searchModel.ts — pure model behind the sidebar search UI (issue #233 §3).
 *
 * No React, no `window.api`, no i18n module. `searchModel.selfcheck.mjs` imports
 * these functions directly in plain node and drives the truth table. The renderer
 * never sees a filesystem path: a hit carries ids + a snippet only.
 */

/** Mirror of `main/search/index.ts`'s hit shapes (fields one-for-one). */
export interface SearchMessageHit {
  kind: 'message'
  sessionId: string
  sessionTitle?: string
  /** pi's durable message/entry id — the jump target (`MessageList`). */
  messageId: string
  role: string
  ts: number
  snippet: string
}

export interface SearchArtifactHit {
  kind: 'artifact'
  artifactId: string
  sessionId: string
  sessionTitle?: string
  title: string
  format: string
  snippet: string
}

export interface SearchSessionHit {
  kind: 'session'
  sessionId: string
  title: string
  snippet: string
}

export type SearchHit = SearchMessageHit | SearchArtifactHit | SearchSessionHit

export type SearchKind = SearchHit['kind']

export const SEARCH_KINDS: readonly SearchKind[] = ['session', 'message', 'artifact']

/** What `search:query` resolves to (already unwrapped). */
export interface SearchResultValue {
  items: SearchHit[]
  truncated: boolean
  hasMore?: boolean
}

export type SearchUnwrap =
  | { ok: true; value: SearchResultValue }
  | { ok: false; message: string }

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

/** Validate/repair ONE raw hit; unknown shapes are dropped (never crash the panel). */
export function normalizeHit(raw: unknown): SearchHit | null {
  if (!isRecord(raw)) return null
  const kind = raw.kind
  if (kind === 'message') {
    const sessionId = str(raw.sessionId)
    const messageId = str(raw.messageId)
    if (!sessionId || !messageId) return null
    return {
      kind: 'message',
      sessionId,
      ...(str(raw.sessionTitle) ? { sessionTitle: str(raw.sessionTitle) } : {}),
      messageId,
      role: str(raw.role),
      ts: typeof raw.ts === 'number' && Number.isFinite(raw.ts) ? raw.ts : 0,
      snippet: str(raw.snippet),
    }
  }
  if (kind === 'artifact') {
    const artifactId = str(raw.artifactId)
    const sessionId = str(raw.sessionId)
    if (!artifactId || !sessionId) return null
    return {
      kind: 'artifact',
      artifactId,
      sessionId,
      ...(str(raw.sessionTitle) ? { sessionTitle: str(raw.sessionTitle) } : {}),
      title: str(raw.title),
      format: str(raw.format),
      snippet: str(raw.snippet),
    }
  }
  if (kind === 'session') {
    const sessionId = str(raw.sessionId)
    if (!sessionId) return null
    return { kind: 'session', sessionId, title: str(raw.title), snippet: str(raw.snippet) }
  }
  return null
}

/**
 * Unwrap the `{ok,value|message}` envelope (also tolerates a bare
 * `{items,truncated}` / array, the way `libraryRows.unwrapList` does).
 */
export function unwrapSearchResult(res: unknown): SearchUnwrap {
  const list = (v: unknown): SearchHit[] =>
    (Array.isArray(v) ? v : []).map(normalizeHit).filter((h): h is SearchHit => h !== null)
  if (Array.isArray(res)) return { ok: true, value: { items: list(res), truncated: false } }
  if (!isRecord(res)) return { ok: false, message: 'bad response' }
  if (res.ok === false) return { ok: false, message: str(res.message) || 'failed' }
  const value = res.ok === true ? res.value : res
  if (!isRecord(value)) return { ok: false, message: 'bad payload' }
  const items = Array.isArray(value.items) ? value.items : null
  if (items === null) return { ok: false, message: 'bad payload' }
  const hasMore = value.hasMore === true
  return { ok: true, value: { items: list(items), truncated: value.truncated === true, hasMore } }
}

/** Grouped view for the results panel: sections render in a fixed order. */
export interface GroupedHits {
  sessions: SearchSessionHit[]
  messages: SearchMessageHit[]
  artifacts: SearchArtifactHit[]
}

export function groupHits(items: readonly SearchHit[]): GroupedHits {
  const out: GroupedHits = { sessions: [], messages: [], artifacts: [] }
  for (const h of items) {
    if (h.kind === 'session') out.sessions.push(h)
    else if (h.kind === 'message') out.messages.push(h)
    else out.artifacts.push(h)
  }
  return out
}

/** Stable identity for a result row (also the React key). */
export function hitKey(hit: SearchHit): string {
  if (hit.kind === 'session') return 'session:' + hit.sessionId
  if (hit.kind === 'message') return 'message:' + hit.sessionId + ':' + hit.messageId
  return 'artifact:' + hit.artifactId
}

/** A query we are willing to send: trimmed, non-empty. CJK single chars are valid. */
export function isSearchableQuery(query: string): boolean {
  return query.trim().length > 0
}

/**
 * Local session-title matcher. NFKC + case-fold, substring on either side so a
 * `搜索` query finds `新增搜索功能` (the host does the same for its session hits;
 * this is the cheap in-renderer filter for the visible session list).
 */
export function sessionTitleMatches(title: unknown, query: string): boolean {
  const q = String(query ?? '').normalize('NFKC').toLowerCase().trim()
  if (!q) return true
  const t = String(title ?? '').normalize('NFKC').toLowerCase()
  return t.includes(q)
}

/**
 * Arrow-key step between result rows: -1 up, +1 down, 0 = not a list key.
 * `count <= 0` never moves (empty list keeps index 0).
 */
export function nextResultIndex(current: number, key: string, count: number): number {
  if (count <= 0) return 0
  if (key === 'ArrowDown') return Math.min(current + 1, count - 1)
  if (key === 'ArrowUp') return Math.max(current - 1, 0)
  return current
}

/** Flat render order: sessions, then messages, then artifacts. */
export function flattenHits(grouped: GroupedHits): SearchHit[] {
  return [...grouped.sessions, ...grouped.messages, ...grouped.artifacts]
}

/** Locale-independent snippet clamp for a row (the host already windows it). */
export function clampSnippet(snippet: unknown, max = 160): string {
  const s = String(snippet ?? '').replace(/\s+/g, ' ').trim()
  return s.length > max ? s.slice(0, max) + '…' : s
}
