/**
 * search/index.ts — host-owned search index + query (issue #233 §2).
 *
 * SoR: `<dataRoot>/search/index.db` (SQLite). Two FTS5 tables hold OUR token
 * stream (`tokenize.ts`), one row table backs each so snippets and filters run
 * off real columns. Nothing here is a plugin: the index exists even when the
 * memory pack is absent, and no per-row artifact body is read at QUERY time —
 * artifact text is computed at save/import/update and kept as a column.
 *
 * `refreshSearchIndex()` is the incremental writer: only changed transcript files
 * are re-read, deleted files are dropped, artifacts are re-indexed only when
 * `updatedAt` moved. `ensureFresh()` wraps it with an in-flight promise + a min
 * interval so a burst of keystrokes cannot stampede it.
 */
import { mkdirSync } from 'fs'
import { join } from 'path'
import { loadSqlite, type SqliteDatabase } from './sqlite'
import {
  buildMatchExpr,
  makeSnippet,
  normalizeForSearch,
  parseQuery,
  searchTokens,
  textMatchesQuery,
  type SearchQuery,
} from './tokenize'
import { artifactSearchText } from './artifactText'
import {
  discoverTranscriptFiles,
  readTranscriptMessages,
  type IndexedMessage,
  type TranscriptFile,
} from './transcripts'
import { listIndexEntries, sessionBotIdOf } from '../session/store'
import { listArtifactMetaAll, loadArtifact } from '../artifact/store'
import type { ArtifactDocumentType, ArtifactMetaType } from '../artifact/schema'

export interface SearchMessageHit {
  kind: 'message'
  sessionId: string
  sessionTitle?: string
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

export interface SearchQueryParams {
  query: string
  kinds?: SearchKind[]
  limit?: number
  /** Expand lazy search scope to include one older batch. */
  expand?: boolean
  /** #249 — only sessions owned by this bot. Omitted = every bot. */
  botId?: string
}

export interface SearchQueryResult {
  items: SearchHit[]
  truncated: boolean
  hasMore?: boolean
}

export interface RefreshResult {
  indexed: string[]
  dropped: string[]
  artifacts: number
  hasMore?: boolean
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS indexed_files (
  path TEXT PRIMARY KEY,
  mtime INTEGER NOT NULL,
  size INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  msg_id TEXT NOT NULL,
  role TEXT NOT NULL,
  ts INTEGER NOT NULL,
  text TEXT NOT NULL,
  file_path TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_file ON messages(file_path);
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(tokens);
CREATE TABLE IF NOT EXISTS artifacts (
  artifact_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  format TEXT NOT NULL,
  title TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  text TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS artifacts_fts_map (
  artifact_id TEXT PRIMARY KEY,
  rowid INTEGER NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS artifacts_fts USING fts5(tokens);
`

interface MessageRow {
  session_id: string
  msg_id: string
  role: string
  ts: number
  text: string
}

interface ArtifactRow {
  artifact_id: string
  session_id: string
  format: string
  title: string
  updated_at: number
  text: string
}

let db: SqliteDatabase | null = null
let rootDir: string | null = null
let lastRefreshAt = 0
let refreshInFlight: Promise<RefreshResult> | null = null
let lastRefreshHasMore = false

const MIN_REFRESH_INTERVAL_MS = 1500
const MAX_QUERY_LIMIT = 100
const DEFAULT_QUERY_LIMIT = 30
const INITIAL_SEARCH_SCOPE = 50
const SEARCH_SCOPE_BATCH = 50
let searchScope = INITIAL_SEARCH_SCOPE

function allDiscoveredSources(): TranscriptFile[] {
  return discoverTranscriptFiles().sort((a, b) => b.mtimeMs - a.mtimeMs)
}

function scopedSources(): { sources: TranscriptFile[]; hasMore: boolean } {
  const all = allDiscoveredSources()
  return { sources: all.slice(0, searchScope), hasMore: all.length > searchScope }
}

function scopedArtifactMetas(metas: ArtifactMetaType[]): { metas: ArtifactMetaType[]; hasMore: boolean } {
  const sorted = [...metas].sort((a, b) => b.updatedAt - a.updatedAt)
  return { metas: sorted.slice(0, searchScope), hasMore: sorted.length > searchScope }
}

export function expandSearchScope(): void {
  searchScope += SEARCH_SCOPE_BATCH
  lastRefreshAt = 0
}

export function resetSearchScope(): void {
  searchScope = INITIAL_SEARCH_SCOPE
}

/** Open (or create) the search DB under `<dataRoot>/search`. False = soft fail. */
export function openSearchIndex(dataRoot: string): boolean {
  if (db) return true
  try {
    const ctor = loadSqlite()
    if (!ctor) return false
    const dir = join(dataRoot, 'search')
    mkdirSync(dir, { recursive: true })
    const opened = new ctor(join(dir, 'index.db'))
    opened.exec(SCHEMA)
    db = opened
    rootDir = dir
    return true
  } catch {
    db = null
    rootDir = null
    return false
  }
}

export function closeSearchIndex(): void {
  try {
    db?.close()
  } catch {
    /* best-effort */
  }
  db = null
  rootDir = null
  refreshInFlight = null
  lastRefreshHasMore = false
  resetSearchScope()
}

export function searchIndexReady(): boolean {
  return db !== null
}

function lastInsertRowid(result: unknown): number {
  if (result && typeof result === 'object' && 'lastInsertRowid' in result) {
    const v = (result as { lastInsertRowid: unknown }).lastInsertRowid
    return typeof v === 'number' ? v : Number(v)
  }
  return Number(result)
}

function removeFile(filePath: string): void {
  if (!db) return
  db.prepare('DELETE FROM messages_fts WHERE rowid IN (SELECT rowid FROM messages WHERE file_path = ?)').run(filePath)
  db.prepare('DELETE FROM messages WHERE file_path = ?').run(filePath)
  db.prepare('DELETE FROM indexed_files WHERE path = ?').run(filePath)
}

function writeFile(file: TranscriptFile, messages: readonly IndexedMessage[]): void {
  if (!db) return
  const tx = db.transaction(() => {
    removeFile(file.filePath)
    const insertMsg = db!.prepare(
      'INSERT INTO messages(session_id, msg_id, role, ts, text, file_path) VALUES (?, ?, ?, ?, ?, ?)',
    )
    const insertFts = db!.prepare('INSERT INTO messages_fts(rowid, tokens) VALUES (?, ?)')
    for (const m of messages) {
      const res = insertMsg.run(file.sessionId, m.id, m.role, m.createdAt, m.text, file.filePath)
      insertFts.run(lastInsertRowid(res), searchTokens(m.text).join(' '))
    }
    db!
      .prepare(
        'INSERT INTO indexed_files(path, mtime, size) VALUES (?, ?, ?) ON CONFLICT(path) DO UPDATE SET mtime=excluded.mtime, size=excluded.size',
      )
      .run(file.filePath, file.mtimeMs, file.size)
  })
  tx()
}

function knownFiles(): Map<string, { mtime: number; size: number }> {
  const map = new Map<string, { mtime: number; size: number }>()
  if (!db) return map
  for (const row of db.prepare('SELECT path, mtime, size FROM indexed_files').all() as Array<{
    path: string
    mtime: number
    size: number
  }>) {
    map.set(row.path, { mtime: row.mtime, size: row.size })
  }
  return map
}

// ── artifact indexing ──────────────────────────────────────────────

function removeArtifactFts(artifactId: string): void {
  if (!db) return
  const row = db.prepare('SELECT rowid FROM artifacts_fts_map WHERE artifact_id = ?').get(artifactId) as
    | { rowid: number }
    | undefined
  if (row) db.prepare('DELETE FROM artifacts_fts WHERE rowid = ?').run(row.rowid)
  db.prepare('DELETE FROM artifacts_fts_map WHERE artifact_id = ?').run(artifactId)
}

export function removeArtifactFromIndex(artifactId: string): void {
  if (!db) return
  try {
    const tx = db.transaction(() => {
      removeArtifactFts(artifactId)
      db!.prepare('DELETE FROM artifacts WHERE artifact_id = ?').run(artifactId)
    })
    tx()
  } catch {
    /* best-effort */
  }
}

/**
 * #249 — drop every row that belongs to the given sessions (bot cascade).
 *
 * A plain `refreshSearchIndex({})` cannot do this: it runs on a LAZY source scope
 * (`completeSources` false), so rows whose transcript is gone stay forever. The
 * bot delete KNOWS the ids, so it deletes by id instead of scanning.
 * Returns the number of transcript files whose rows were dropped. Never throws.
 */
export function removeSessionsFromIndex(sessionIds: readonly string[]): number {
  if (!db || sessionIds.length === 0) return 0
  const ids = [...new Set(sessionIds.filter((id) => typeof id === 'string' && id))]
  if (ids.length === 0) return 0
  let dropped = 0
  try {
    const tx = db.transaction(() => {
      for (const id of ids) {
        const files = db!.prepare('SELECT path FROM messages WHERE session_id = ?').all(id) as Array<{ path: string }>
        const paths = new Set(files.map((f) => f.path))
        for (const path of paths) {
          removeFile(path)
          dropped++
        }
        // Defensive: rows without a file row (or a crashed write) still go.
        db!.prepare('DELETE FROM messages_fts WHERE rowid IN (SELECT rowid FROM messages WHERE session_id = ?)').run(id)
        db!.prepare('DELETE FROM messages WHERE session_id = ?').run(id)
        const artifacts = db!.prepare('SELECT artifact_id FROM artifacts WHERE session_id = ?').all(id) as Array<{
          artifact_id: string
        }>
        for (const a of artifacts) removeArtifactFts(a.artifact_id)
        db!.prepare('DELETE FROM artifacts WHERE session_id = ?').run(id)
      }
    })
    tx()
  } catch {
    /* best-effort: a broken index must never fail a bot delete */
  }
  return dropped
}

/** Index one artifact document (save/import/update lifecycle). */
export function indexArtifactDocument(doc: ArtifactDocumentType): void {
  if (!db) return
  try {
    const text = artifactSearchText(doc as unknown as { title?: unknown; content?: unknown })
    const tx = db.transaction(() => {
      removeArtifactFts(doc.id)
      db!
        .prepare(
          'INSERT INTO artifacts(artifact_id, session_id, format, title, updated_at, text) VALUES (?, ?, ?, ?, ?, ?) ' +
            'ON CONFLICT(artifact_id) DO UPDATE SET session_id=excluded.session_id, format=excluded.format, title=excluded.title, updated_at=excluded.updated_at, text=excluded.text',
        )
        .run(doc.id, doc.sessionId, doc.format, doc.title, doc.updatedAt, text)
      const res = db!.prepare('INSERT INTO artifacts_fts(tokens) VALUES (?)').run(searchTokens(text).join(' '))
      db!
        .prepare('INSERT INTO artifacts_fts_map(artifact_id, rowid) VALUES (?, ?)')
        .run(doc.id, lastInsertRowid(res))
    })
    tx()
  } catch {
    /* best-effort */
  }
}

// ── incremental refresh ────────────────────────────────────────────

export interface RefreshOptions {
  /** Test seam: synthetic transcript files. Default = real discovery. */
  sources?: TranscriptFile[]
  /** Whether omitted sources are the complete universe and may be dropped. */
  completeSources?: boolean
  readMessages?: (file: TranscriptFile) => Promise<IndexedMessage[]>
  artifactMetas?: ArtifactMetaType[]
  loadArtifactDoc?: (id: string) => Promise<ArtifactDocumentType | null>
}

function indexedArtifactUpdatedAt(): Map<string, number> {
  const map = new Map<string, number>()
  if (!db) return map
  for (const row of db.prepare('SELECT artifact_id, updated_at FROM artifacts').all() as Array<{
    artifact_id: string
    updated_at: number
  }>) {
    map.set(row.artifact_id, row.updated_at)
  }
  return map
}

export async function refreshSearchIndex(opts: RefreshOptions = {}): Promise<RefreshResult> {
  if (!db) return { indexed: [], dropped: [], artifacts: 0 }
  const read = opts.readMessages ?? readTranscriptMessages
  const discovered = opts.sources
    ? { sources: opts.sources, hasMore: false }
    : scopedSources()
  const sources = discovered.sources
  const completeSources = opts.completeSources ?? Boolean(opts.sources)
  const known = knownFiles()
  const seen = new Set<string>()
  const indexed: string[] = []
  for (const src of sources) {
    seen.add(src.filePath)
    const prev = known.get(src.filePath)
    if (prev && prev.mtime === src.mtimeMs && prev.size === src.size) continue
    const messages = await read(src)
    writeFile(src, messages)
    indexed.push(src.filePath)
  }
  const dropped: string[] = []
  for (const path of known.keys()) {
    if (!completeSources || seen.has(path)) continue
    removeFile(path)
    dropped.push(path)
  }

  const allMetas = opts.artifactMetas ?? listArtifactMetaAll()
  const scopedMetas = opts.artifactMetas
    ? { metas: opts.artifactMetas, hasMore: false }
    : scopedArtifactMetas(allMetas)
  const metas = scopedMetas.metas
  const indexedArtifacts = indexedArtifactUpdatedAt()
  const currentIds = new Set<string>()
  let artifacts = 0
  for (const meta of metas) {
    currentIds.add(meta.id)
    if (indexedArtifacts.get(meta.id) === meta.updatedAt) continue
    try {
      const doc = opts.loadArtifactDoc ? await opts.loadArtifactDoc(meta.id) : await loadArtifact(meta.id)
      if (doc) {
        indexArtifactDocument(doc)
        artifacts++
      } else {
        removeArtifactFromIndex(meta.id)
      }
    } catch {
      /* leave the old row; next refresh retries */
    }
  }
  for (const id of indexedArtifacts.keys()) {
    if (!scopedMetas.hasMore && !currentIds.has(id)) removeArtifactFromIndex(id)
  }
  return { indexed, dropped, artifacts, hasMore: discovered.hasMore || scopedMetas.hasMore }
}

/**
 * Coalesced + rate-limited refresh for the query path: concurrent callers share
 * one run, and a run closer than `MIN_REFRESH_INTERVAL_MS` to the last is skipped
 * (the index is already fresh enough for live-search typing).
 */
export function ensureFresh(): Promise<RefreshResult> {
  if (!db) return Promise.resolve({ indexed: [], dropped: [], artifacts: 0, hasMore: false })
  if (refreshInFlight) return refreshInFlight
  if (Date.now() - lastRefreshAt < MIN_REFRESH_INTERVAL_MS) {
    return Promise.resolve({ indexed: [], dropped: [], artifacts: 0, hasMore: lastRefreshHasMore })
  }
  refreshInFlight = refreshSearchIndex()
    .then((result) => {
      lastRefreshHasMore = result.hasMore === true
      return result
    })
    .catch(() => ({ indexed: [], dropped: [], artifacts: 0, hasMore: lastRefreshHasMore }))
    .finally(() => {
      lastRefreshAt = Date.now()
      refreshInFlight = null
    })
  return refreshInFlight
}

// ── query ──────────────────────────────────────────────────────────

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (m) => '\\' + m)
}

function sessionTitles(): Map<string, string> {
  const map = new Map<string, string>()
  try {
    for (const entry of listIndexEntries()) {
      if (entry.title) map.set(entry.sessionId, entry.title)
    }
  } catch {
    /* titles are decoration */
  }
  return map
}

function queryMessages(q: SearchQuery, limit: number, titles: Map<string, string>): SearchMessageHit[] {
  if (!db || q.empty) return []
  const out: SearchMessageHit[] = []
  const collect = (rows: unknown[]): void => {
    for (const raw of rows) {
      if (out.length >= limit) return
      const row = raw as MessageRow
      if (!textMatchesQuery(row.text, q)) continue
      out.push({
        kind: 'message',
        sessionId: row.session_id,
        ...(titles.get(row.session_id) ? { sessionTitle: titles.get(row.session_id) } : {}),
        messageId: row.msg_id,
        role: row.role,
        ts: row.ts,
        snippet: makeSnippet(row.text, q),
      })
    }
  }
  if (q.tokens.length) {
    const expr = buildMatchExpr(q.tokens)
    const rows = db
      .prepare(
        'SELECT m.session_id, m.msg_id, m.role, m.ts, m.text FROM messages_fts f JOIN messages m ON m.rowid = f.rowid ' +
          'WHERE messages_fts MATCH ? ORDER BY m.ts DESC LIMIT ?',
      )
      .all(expr, limit * 5)
    collect(rows)
    return out
  }
  const ch = q.singleCjk[0]
  const rows = db
    .prepare(
      "SELECT session_id, msg_id, role, ts, text FROM messages WHERE text LIKE ? ESCAPE '\\' ORDER BY ts DESC LIMIT ?",
    )
    .all('%' + escapeLike(ch) + '%', limit * 5)
  collect(rows)
  return out
}

function queryArtifacts(q: SearchQuery, limit: number, titles: Map<string, string>): SearchArtifactHit[] {
  if (!db || q.empty) return []
  const out: SearchArtifactHit[] = []
  const collect = (rows: unknown[]): void => {
    for (const raw of rows) {
      if (out.length >= limit) return
      const row = raw as ArtifactRow
      if (!textMatchesQuery(row.text, q) && !textMatchesQuery(row.title, q)) continue
      out.push({
        kind: 'artifact',
        artifactId: row.artifact_id,
        sessionId: row.session_id,
        ...(titles.get(row.session_id) ? { sessionTitle: titles.get(row.session_id) } : {}),
        title: row.title,
        format: row.format,
        snippet: makeSnippet(row.text, q) || row.title,
      })
    }
  }
  if (q.tokens.length) {
    const expr = buildMatchExpr(q.tokens)
    const rows = db
      .prepare(
        'SELECT a.artifact_id, a.session_id, a.format, a.title, a.updated_at, a.text FROM artifacts_fts f ' +
          'JOIN artifacts_fts_map m ON m.rowid = f.rowid JOIN artifacts a ON a.artifact_id = m.artifact_id ' +
          'WHERE artifacts_fts MATCH ? ORDER BY a.updated_at DESC LIMIT ?',
      )
      .all(expr, limit * 5)
    collect(rows)
    return out
  }
  const ch = q.singleCjk[0]
  const rows = db
    .prepare(
      "SELECT artifact_id, session_id, format, title, updated_at, text FROM artifacts WHERE text LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\' ORDER BY updated_at DESC LIMIT ?",
    )
    .all('%' + escapeLike(ch) + '%', '%' + escapeLike(ch) + '%', limit * 5)
  collect(rows)
  return out
}

function querySessions(q: SearchQuery, limit: number): SearchSessionHit[] {
  if (q.empty) return []
  const out: SearchSessionHit[] = []
  let entries: ReturnType<typeof listIndexEntries> = []
  try {
    entries = listIndexEntries()
  } catch {
    return out
  }
  for (const entry of entries) {
    if (out.length >= limit) break
    const title = entry.title ?? ''
    if (!title) continue
    const norm = normalizeForSearch(title)
    const hit = q.cjk.every((c) => norm.includes(c)) && q.singleCjk.every((c) => norm.includes(c))
    if (!hit) continue
    if (q.words.length && !q.words.every((w) => norm.includes(w))) continue
    out.push({ kind: 'session', sessionId: entry.sessionId, title, snippet: '' })
  }
  return out
}

/**
 * Split `limit` fairly across the requested kinds, then give whatever a kind
 * cannot use back to the kinds that have more (round-robin, one slot at a time).
 *
 * WHY: allocating `limit` to every kind and truncating the concatenation made
 * the aggregate a prefix of the session hits — with enough matching titles, a
 * matching message or artifact could never appear, even at `limit: 30` in a
 * 40-session data root. `searchIndex.selfcheck.mjs` `[12]` pins both directions:
 * all three kinds reachable when `limit` is large enough, and `truncated` true
 * only when something was actually omitted.
 */
function allocateByKind(pools: SearchHit[][], limit: number): { taken: number[]; truncated: boolean } {
  const n = pools.length
  const base = Math.max(1, Math.floor(limit / n))
  const taken = pools.map((pool) => Math.min(pool.length, base))
  let used = taken.reduce((a, b) => a + b, 0)
  let progress = true
  while (used < limit && progress) {
    progress = false
    for (let i = 0; i < n && used < limit; i++) {
      if (taken[i] < pools[i].length) {
        taken[i]++
        used++
        progress = true
      }
    }
  }
  let truncated = used > limit
  for (let i = 0; i < n; i++) if (taken[i] < pools[i].length) truncated = true
  return { taken, truncated }
}

export function querySearchIndex(params: SearchQueryParams): SearchQueryResult {
  const q = parseQuery(params.query)
  if (q.empty) return { items: [], truncated: false }
  const limit = Math.min(Math.max(params.limit ?? DEFAULT_QUERY_LIMIT, 1), MAX_QUERY_LIMIT)
  const kinds = new Set<SearchKind>(params.kinds ?? ['session', 'message', 'artifact'])
  const titles = sessionTitles()
  const pools: SearchHit[][] = []
  if (kinds.has('session')) pools.push(querySessions(q, limit))
  if (kinds.has('message')) pools.push(queryMessages(q, limit, titles))
  if (kinds.has('artifact')) pools.push(queryArtifacts(q, limit, titles))
  const { taken, truncated: omitted } = allocateByKind(pools, limit)
  const items: SearchHit[] = []
  for (let i = 0; i < pools.length; i++) items.push(...pools[i].slice(0, taken[i]))
  // Degenerate case (fewer slots than kinds: `limit:1` over three kinds) keeps the
  // historical sessions-first priority; `allocateByKind` already set `truncated`.
  if (items.length > limit) items.length = limit
  // #249 — bot scope is a post-filter: every hit names a sessionId and the owner
  // is `sessionBotIdOf`, the ONE rule the session store already uses. Filtering
  // after allocation means a scoped search is never empty just because another
  // bot's rows filled the slots (the pools are per-kind, not per-bot).
  if (typeof params.botId === 'string' && params.botId) {
    const owners = new Map<string, string>()
    try {
      for (const entry of listIndexEntries()) owners.set(entry.sessionId, sessionBotIdOf(entry))
    } catch {
      /* no index → nothing is attributable to a bot */
    }
    const scoped = items.filter((hit) => owners.get(hit.sessionId) === params.botId)
    return { items: scoped, truncated: omitted || scoped.length < items.length }
  }
  return { items, truncated: omitted }
}

export function searchStatus(): { ok: boolean; messages: number; artifacts: number; files: number } {
  if (!db) return { ok: false, messages: 0, artifacts: 0, files: 0 }
  const one = (sql: string): number => {
    const row = db!.prepare(sql).get() as { n: number } | undefined
    return row?.n ?? 0
  }
  return {
    ok: true,
    messages: one('SELECT COUNT(*) AS n FROM messages'),
    artifacts: one('SELECT COUNT(*) AS n FROM artifacts'),
    files: one('SELECT COUNT(*) AS n FROM indexed_files'),
  }
}

export function searchIndexDir(): string | null {
  return rootDir
}
