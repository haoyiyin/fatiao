// Structured per-bot fact store. Pure Node/TS — every function takes
// the bot's memory `dir` and operates exclusively on that bot's sessions.db.

import { createHash } from 'node:crypto'
import { openMemoryDb, type MemoryDatabase } from './memoryDb'
import { sanitizeFtsQuery } from './memoryIndex'
import { scanMemoryContent } from './contentScanner'
import {
  encodeFactVector,
  encodeQueryVector,
  extractInvariants,
  extractTokens,
  hasNegationPolarity,
  normalizeText,
  phaseSimilarity,
  deserializePhaseVec,
  serializePhaseVec,
  tokenOverlapScore,
  type ExtractedTokens,
} from './textEngine'

export type FactCategory = 'user_pref' | 'project' | 'tool' | 'general'
export type FactOrigin = 'said' | 'confirmed' | 'inferred' | 'unknown'
export type FactStatus = 'active' | 'ended' | 'merged'

export interface FactRecord {
  id: number
  content: string
  category: FactCategory
  origin: FactOrigin
  trust: number
  keywords: string[]
  entities: string[]
  tags: string
  validFrom: string | null
  validTo: string | null
  status: FactStatus
  mergedInto: number | null
  versionId: number
  retrievalCount: number
  helpfulCount: number
  unhelpfulCount: number
  lastRecalledAt: number | null
  createdAt: number
  updatedAt: number
}

export interface FactVersionRecord {
  id: number
  factId: number
  versionId: number
  action: string
  content: string
  origin: FactOrigin
  validFrom: string | null
  validTo: string | null
  keywords: string[]
  entities: string[]
  createdAt: number
}

export interface EntityRecord {
  id: number
  name: string
  normalized: string
  status: 'provisional' | 'established'
  aliases: string[]
  deleted: boolean
  createdAt: number
  updatedAt: number
}

export interface FactSearchHit {
  fact: FactRecord
  score: number
  explain: {
    fts: number
    ngram: number
    entity: number
    phase: number
    trust: number
    matchedTerms: number
    entityHits: string[]
  }
}

export interface FactConflict {
  factA: FactRecord
  factB: FactRecord
  reason: 'polarity_conflict' | 'value_conflict'
  sharedEntities: string[]
  sharedTerms: string[]
  detail: string
}

// ── Row → model ─────────────────────────────────────────────────────

interface RawFactRow {
  id: number
  content: string
  category: string
  origin: string
  trust: number
  keywords: string
  entities: string
  tags: string
  valid_from: string | null
  valid_to: string | null
  status: string
  merged_into: number | null
  version_id: number
  retrieval_count: number
  helpful_count: number
  unhelpful_count: number
  last_recalled_at: number | null
  phase_vec: Buffer | Uint8Array | null
  content_hash: string
  created_at: number
  updated_at: number
}

interface RawVersionRow {
  id: number
  fact_id: number
  version_id: number
  action: string
  content: string
  origin: string
  valid_from: string | null
  valid_to: string | null
  keywords: string
  entities: string
  created_at: number
}

interface RawEntityRow {
  id: number
  name: string
  normalized: string
  status: string
  aliases: string
  deleted: number
  created_at: number
  updated_at: number
}

function uniqStrings(values: unknown): string[] {
  if (!Array.isArray(values)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const v of values) {
    if (typeof v !== 'string') continue
    const t = v.trim()
    if (!t) continue
    const key = normalizeText(t)
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(t)
  }
  return out
}

function parseJsonArray(text: string | null | undefined): string[] {
  if (!text) return []
  try {
    const parsed: unknown = JSON.parse(text)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((v): v is string => typeof v === 'string')
  } catch {
    return []
  }
}

function rowToFact(row: RawFactRow): FactRecord {
  return {
    id: Number(row.id),
    content: row.content,
    category: (row.category || 'general') as FactCategory,
    origin: (row.origin || 'unknown') as FactOrigin,
    trust: Number(row.trust ?? 0.6),
    keywords: parseJsonArray(row.keywords),
    entities: parseJsonArray(row.entities),
    tags: row.tags ?? '',
    validFrom: row.valid_from ?? null,
    validTo: row.valid_to ?? null,
    status: (row.status || 'active') as FactStatus,
    mergedInto: row.merged_into == null ? null : Number(row.merged_into),
    versionId: Number(row.version_id ?? 1),
    retrievalCount: Number(row.retrieval_count ?? 0),
    helpfulCount: Number(row.helpful_count ?? 0),
    unhelpfulCount: Number(row.unhelpful_count ?? 0),
    lastRecalledAt: row.last_recalled_at == null ? null : Number(row.last_recalled_at),
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
  }
}

function rowToVersion(row: RawVersionRow): FactVersionRecord {
  return {
    id: Number(row.id),
    factId: Number(row.fact_id),
    versionId: Number(row.version_id),
    action: row.action,
    content: row.content,
    origin: (row.origin || 'unknown') as FactOrigin,
    validFrom: row.valid_from ?? null,
    validTo: row.valid_to ?? null,
    keywords: parseJsonArray(row.keywords),
    entities: parseJsonArray(row.entities),
    createdAt: Number(row.created_at ?? 0),
  }
}

function rowToEntity(row: RawEntityRow): EntityRecord {
  return {
    id: Number(row.id),
    name: row.name,
    normalized: row.normalized,
    status: (row.status === 'established' ? 'established' : 'provisional'),
    aliases: parseJsonArray(row.aliases),
    deleted: Number(row.deleted) === 1,
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
  }
}

// ── Small helpers ───────────────────────────────────────────────────

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

export function todayYYYYMMDD(ms: number = Date.now()): string {
  try {
    return new Date(ms).toISOString().slice(0, 10).replace(/-/g, '')
  } catch {
    return '19700101'
  }
}

function cleanKeywordList(values: unknown): string[] {
  return uniqStrings(values)
}

function deriveKeywords(content: string, explicit?: unknown): string[] {
  if (Array.isArray(explicit)) return cleanKeywordList(explicit)
  const tokens = extractTokens(content)
  return uniqStrings([...tokens.stems, ...tokens.bigrams]).slice(0, 32)
}

function textMentions(normText: string, termNorm: string): boolean {
  if (!normText || !termNorm) return false
  if (/^[a-z0-9_\- ]+$/.test(termNorm)) {
    const escaped = termNorm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`).test(normText)
  }
  return normText.includes(termNorm)
}

function getFactById(db: MemoryDatabase, id: number): FactRecord | null {
  const row = db.prepare('SELECT * FROM facts WHERE id = ?').get(id) as RawFactRow | undefined
  return row ? rowToFact(row) : null
}

function upsertFactsFts(db: MemoryDatabase, fact: FactRecord): void {
  db.prepare('DELETE FROM facts_fts WHERE rowid = ?').run(fact.id)
  db.prepare(
    'INSERT INTO facts_fts (rowid, content, keywords, entities, category, tags) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(
    fact.id,
    fact.content,
    fact.keywords.join(' '),
    fact.entities.join(' '),
    fact.category,
    fact.tags,
  )
}

function insertFactVersion(
  db: MemoryDatabase,
  factId: number,
  versionId: number,
  action: string,
  fact: {
    content: string
    origin: FactOrigin
    validFrom: string | null
    validTo: string | null
    keywords: string[]
    entities: string[]
  },
  now: number,
): void {
  db.prepare(
    `INSERT INTO fact_versions
      (fact_id, version_id, action, content, origin, valid_from, valid_to, keywords, entities, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    factId,
    versionId,
    action,
    fact.content,
    fact.origin,
    fact.validFrom,
    fact.validTo,
    JSON.stringify(fact.keywords),
    JSON.stringify(fact.entities),
    now,
  )
}

function loadEntityRows(db: MemoryDatabase): RawEntityRow[] {
  return db.prepare('SELECT * FROM fact_entities ORDER BY id ASC').all() as RawEntityRow[]
}

function entityAliasNames(row: RawEntityRow): string[] {
  return [row.name, ...parseJsonArray(row.aliases)]
}

function resolveEntities(
  db: MemoryDatabase,
  explicit: string[] | undefined,
  content: string,
  now: number,
): string[] {
  const rows = loadEntityRows(db)
  const blocked = new Set<string>()
  const aliasToCanonical = new Map<string, string>()

  for (const row of rows) {
    const aliases = parseJsonArray(row.aliases)
    if (Number(row.deleted) === 1) {
      blocked.add(row.normalized)
      for (const a of aliases) blocked.add(normalizeText(a))
      continue
    }
    aliasToCanonical.set(row.normalized, row.name)
    for (const a of aliases) aliasToCanonical.set(normalizeText(a), row.name)
  }

  const chosen: string[] = []
  const chosenNorm = new Set<string>()
  const addChosen = (name: string): void => {
    const norm = normalizeText(name)
    if (!norm || chosenNorm.has(norm)) return
    chosenNorm.add(norm)
    chosen.push(name)
  }

  for (const raw of explicit ?? []) {
    if (typeof raw !== 'string') continue
    const name = raw.trim()
    if (!name) continue
    const norm = normalizeText(name)
    if (!norm || blocked.has(norm)) continue
    const canonical = aliasToCanonical.get(norm)
    if (canonical) {
      addChosen(canonical)
      continue
    }
    const existing = rows.find((r) => Number(r.deleted) === 0 && r.normalized === norm)
    if (existing) {
      addChosen(existing.name)
      continue
    }
    try {
      db.prepare(
        `INSERT INTO fact_entities (name, normalized, status, aliases, deleted, created_at, updated_at)
         VALUES (?, ?, 'provisional', '[]', 0, ?, ?)`,
      ).run(name, norm, now, now)
      const inserted: RawEntityRow = {
        id: 0,
        name,
        normalized: norm,
        status: 'provisional',
        aliases: '[]',
        deleted: 0,
        created_at: now,
        updated_at: now,
      }
      rows.push(inserted)
      aliasToCanonical.set(norm, name)
      addChosen(name)
    } catch {
      // unique race — re-read below
      const again = db.prepare('SELECT * FROM fact_entities WHERE normalized = ? AND deleted = 0').get(norm) as
        | RawEntityRow
        | undefined
      if (again) addChosen(again.name)
    }
  }

  const normContent = normalizeText(content)
  for (const row of rows) {
    if (Number(row.deleted) === 1) continue
    const names = entityAliasNames(row)
    if (names.some((n) => textMentions(normContent, normalizeText(n)))) {
      addChosen(row.name)
    }
  }

  return chosen
}

function promoteEntities(db: MemoryDatabase, entityNames: string[], now: number): void {
  if (entityNames.length === 0) return
  try {
    const rows = db.prepare("SELECT id, entities FROM facts WHERE status = 'active'").all() as Array<{
      id: number
      entities: string
    }>
    const counts = new Map<string, number>()
    for (const row of rows) {
      for (const name of parseJsonArray(row.entities)) {
        const norm = normalizeText(name)
        counts.set(norm, (counts.get(norm) ?? 0) + 1)
      }
    }
    for (const name of entityNames) {
      const norm = normalizeText(name)
      if ((counts.get(norm) ?? 0) >= 2) {
        db.prepare(
          "UPDATE fact_entities SET status = 'established', updated_at = ? WHERE normalized = ? AND deleted = 0 AND status != 'established'",
        ).run(now, norm)
      }
    }
  } catch {
    /* best-effort */
  }
}

function findNonDeletedEntity(db: MemoryDatabase, lookup: string): RawEntityRow | null {
  const norm = normalizeText(lookup)
  if (!norm) return null
  const rows = loadEntityRows(db)
  for (const row of rows) {
    if (Number(row.deleted) === 1) continue
    if (row.normalized === norm) return row
    if (parseJsonArray(row.aliases).some((a) => normalizeText(a) === norm)) return row
  }
  return null
}

// ── Tombstones ──────────────────────────────────────────────────────

function tokenSetOf(text: string): string[] {
  const tokens = extractTokens(text)
  return [...new Set([...tokens.stems, ...tokens.bigrams])]
}

function jaccard(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0
  const setA = new Set(a)
  const setB = new Set(b)
  let inter = 0
  for (const v of setA) if (setB.has(v)) inter++
  const union = setA.size + setB.size - inter
  return union > 0 ? inter / union : 0
}

export function isTombstoned(
  dir: string,
  content: string,
): { blocked: boolean; reason?: 'forget' | 'rejected_suggestion' } {
  const db = openMemoryDb(dir)
  if (!db) return { blocked: false }
  const trimmed = (content ?? '').trim()
  if (!trimmed) return { blocked: false }
  try {
    const now = Date.now()
    const hash = sha256Hex(trimmed)
    const rows = db
      .prepare('SELECT content_hash, normalized_text, tokens_json, reason, expires_at FROM fact_tombstones')
      .all() as Array<{
      content_hash: string
      normalized_text: string
      tokens_json: string
      reason: string
      expires_at: number | null
    }>
    const tokens = tokenSetOf(trimmed)
    const norm = normalizeText(trimmed)
    let matchReason: 'forget' | 'rejected_suggestion' | undefined
    for (const row of rows) {
      if (row.expires_at != null && Number(row.expires_at) <= now) continue
      const rowTokens = parseJsonArray(row.tokens_json)
      const hit =
        row.content_hash === hash ||
        (row.normalized_text && row.normalized_text === norm) ||
        (tokens.length > 0 && rowTokens.length > 0 && jaccard(tokens, rowTokens) >= 0.8)
      if (!hit) continue
      if (row.reason === 'forget') return { blocked: true, reason: 'forget' }
      matchReason = 'rejected_suggestion'
    }
    if (matchReason) return { blocked: true, reason: matchReason }
    return { blocked: false }
  } catch {
    return { blocked: false }
  }
}

export function recordTombstone(
  dir: string,
  content: string,
  reason: 'forget' | 'rejected_suggestion',
  ttlDays?: number,
): void {
  const db = openMemoryDb(dir)
  if (!db) return
  const trimmed = (content ?? '').trim()
  if (!trimmed) return
  try {
    const now = Date.now()
    const expiresAt =
      reason === 'forget' ? null : now + (typeof ttlDays === 'number' ? ttlDays : 30) * 86_400_000
    db.prepare(
      `INSERT INTO fact_tombstones (content_hash, normalized_text, tokens_json, reason, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      sha256Hex(trimmed),
      normalizeText(trimmed),
      JSON.stringify(tokenSetOf(trimmed)),
      reason,
      now,
      expiresAt,
    )
  } catch {
    /* best-effort */
  }
}

// ── Add / change / correct / end / revert / forget ─────────────────

export interface AddFactInput {
  content: string
  category?: FactCategory
  origin?: FactOrigin
  entities?: string[]
  keywords?: string[]
  tags?: string
  validFrom?: string
  bypassTombstone?: boolean
}

export interface AddFactResult {
  ok: boolean
  added?: boolean
  confirmed?: boolean
  fact?: FactRecord
  reason?: string
  error?: string
  similar?: FactSearchHit[]
  conflicts?: FactConflict[]
}

const VALID_CATEGORIES = new Set<string>(['user_pref', 'project', 'tool', 'general'])
const VALID_ORIGINS = new Set<string>(['said', 'confirmed', 'inferred', 'unknown'])
const VALID_STATUSES = new Set<string>(['active', 'ended', 'merged'])

function initialTrustFor(origin: FactOrigin): number {
  if (origin === 'confirmed') return 0.85
  if (origin === 'said') return 0.7
  if (origin === 'inferred') return 0.45
  return 0.6
}

export function addFact(dir: string, input: AddFactInput): AddFactResult {
  const content = typeof input?.content === 'string' ? input.content.trim() : ''
  if (!content) return { ok: false, reason: 'invalid_content', error: 'content is required' }
  if (content.length > 4000) return { ok: false, reason: 'invalid_content', error: 'content too long (max 4000)' }

  const scan = scanMemoryContent(content)
  if (!scan.ok) return { ok: false, reason: 'unsafe', error: scan.reason }

  if (input.bypassTombstone !== true) {
    const tomb = isTombstoned(dir, content)
    if (tomb.blocked) return { ok: false, reason: 'tombstoned', error: tomb.reason }
  }

  const db = openMemoryDb(dir)
  if (!db) return { ok: false, reason: 'database_unavailable' }

  try {
    const now = Date.now()
    const origin: FactOrigin =
      input.origin && VALID_ORIGINS.has(input.origin) ? input.origin : 'unknown'
    const category: FactCategory =
      input.category && VALID_CATEGORIES.has(input.category) ? input.category : 'general'
    const hash = sha256Hex(content)

    const existingRow = db
      .prepare("SELECT * FROM facts WHERE content_hash = ? AND status = 'active' LIMIT 1")
      .get(hash) as RawFactRow | undefined
    if (existingRow) {
      const existing = rowToFact(existingRow)
      if (origin === 'said' || origin === 'confirmed') {
        const newTrust = Math.min(1, existing.trust + 0.08)
        const newOrigin: FactOrigin =
          existing.origin === 'inferred' || existing.origin === 'unknown' ? origin : existing.origin
        db.prepare('UPDATE facts SET trust = ?, origin = ?, updated_at = ? WHERE id = ?').run(
          newTrust,
          newOrigin,
          now,
          existing.id,
        )
        const updated = getFactById(db, existing.id)!
        return { ok: true, added: false, confirmed: true, fact: updated }
      }
      return { ok: true, added: false, reason: 'duplicate', fact: existing }
    }

    const keywords = deriveKeywords(content, input.keywords)
    const entities = resolveEntities(db, input.entities, content, now)
    const trust = initialTrustFor(origin)
    const validFrom = input.validFrom ?? null
    const tags = input.tags ?? ''
    const phaseVec = encodeFactVector({ content, entities, keywords, category })
    const phaseBuf = serializePhaseVec(phaseVec)

    const ins = db
      .prepare(
        `INSERT INTO facts
          (content, category, origin, trust, keywords, entities, tags, valid_from, valid_to,
           status, merged_into, version_id, retrieval_count, helpful_count, unhelpful_count,
           last_recalled_at, phase_vec, content_hash, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'active', NULL, 1, 0, 0, 0, NULL, ?, ?, ?, ?)`,
      )
      .run(
        content,
        category,
        origin,
        trust,
        JSON.stringify(keywords),
        JSON.stringify(entities),
        tags,
        validFrom,
        phaseBuf,
        hash,
        now,
        now,
      )
    const id = Number(ins.lastInsertRowid)
    const fact = getFactById(db, id)!

    upsertFactsFts(db, fact)
    insertFactVersion(db, id, 1, 'add', {
      content,
      origin,
      validFrom,
      validTo: null,
      keywords,
      entities,
    }, now)
    promoteEntities(db, entities, now)

    let similar: FactSearchHit[] = []
    let conflicts: FactConflict[] = []
    try {
      similar = searchFacts(dir, content, { limit: 4 }).filter((h) => h.fact.id !== id).slice(0, 3)
    } catch {
      similar = []
    }
    try {
      conflicts = detectFactConflicts(dir, content, id)
    } catch {
      conflicts = []
    }

    return { ok: true, added: true, fact, similar, conflicts }
  } catch (err) {
    return { ok: false, reason: 'error', error: err instanceof Error ? err.message : String(err) }
  }
}

export interface ChangeFactInput {
  content: string
  validFrom?: string
  keywords?: string[]
  entities?: string[]
  origin?: FactOrigin
  expectVersion?: number
  resume?: boolean
}

export interface MutateFactResult {
  ok: boolean
  reason?: string
  error?: string
  fact?: FactRecord
}

export function changeFact(dir: string, factId: number, input: ChangeFactInput): MutateFactResult {
  const db = openMemoryDb(dir)
  if (!db) return { ok: false, reason: 'database_unavailable' }
  try {
    const fact = getFactById(db, factId)
    if (!fact) return { ok: false, reason: 'not_found' }
    if (input.expectVersion !== undefined && fact.versionId !== input.expectVersion) {
      return { ok: false, reason: 'changed_since' }
    }
    if (fact.status === 'ended' && !input.resume) return { ok: false, reason: 'ended' }

    const content = typeof input.content === 'string' ? input.content.trim() : ''
    if (!content) return { ok: false, reason: 'invalid_content', error: 'content is required' }
    if (content.length > 4000) return { ok: false, reason: 'invalid_content', error: 'content too long' }
    const scan = scanMemoryContent(content)
    if (!scan.ok) return { ok: false, reason: 'unsafe', error: scan.reason }

    const now = Date.now()
    const origin = input.origin && VALID_ORIGINS.has(input.origin) ? input.origin : fact.origin
    const keywords = input.keywords !== undefined ? cleanKeywordList(input.keywords) : []
    const entities =
      input.entities !== undefined ? resolveEntities(db, input.entities, content, now) : fact.entities
    const validFrom = input.validFrom ?? fact.validFrom
    const validTo: string | null = null
    const versionId = fact.versionId + 1
    const hash = sha256Hex(content)
    const phaseBuf = serializePhaseVec(
      encodeFactVector({ content, entities, keywords, category: fact.category }),
    )

    db.prepare(
      `UPDATE facts SET content = ?, origin = ?, keywords = ?, entities = ?, valid_from = ?,
         valid_to = ?, status = 'active', merged_into = NULL, version_id = ?, phase_vec = ?,
         content_hash = ?, updated_at = ? WHERE id = ?`,
    ).run(
      content,
      origin,
      JSON.stringify(keywords),
      JSON.stringify(entities),
      validFrom,
      validTo,
      versionId,
      phaseBuf,
      hash,
      now,
      factId,
    )
    const updated = getFactById(db, factId)!
    upsertFactsFts(db, updated)
    insertFactVersion(
      db,
      factId,
      versionId,
      'change',
      { content, origin, validFrom, validTo, keywords, entities },
      now,
    )
    promoteEntities(db, entities, now)
    return { ok: true, fact: updated }
  } catch (err) {
    return { ok: false, reason: 'error', error: err instanceof Error ? err.message : String(err) }
  }
}

export interface CorrectFactInput {
  content?: string
  validFrom?: string
  keywords?: string[]
  entities?: string[]
  category?: FactCategory
  origin?: FactOrigin
  expectVersion?: number
}

export function correctFact(dir: string, factId: number, input: CorrectFactInput): MutateFactResult {
  const db = openMemoryDb(dir)
  if (!db) return { ok: false, reason: 'database_unavailable' }
  try {
    const fact = getFactById(db, factId)
    if (!fact) return { ok: false, reason: 'not_found' }
    if (input.expectVersion !== undefined && fact.versionId !== input.expectVersion) {
      return { ok: false, reason: 'changed_since' }
    }

    const content =
      input.content !== undefined ? String(input.content).trim() : fact.content
    if (!content) return { ok: false, reason: 'invalid_content', error: 'content is required' }
    if (content.length > 4000) return { ok: false, reason: 'invalid_content', error: 'content too long' }
    const scan = scanMemoryContent(content)
    if (!scan.ok) return { ok: false, reason: 'unsafe', error: scan.reason }

    const now = Date.now()
    const origin = input.origin && VALID_ORIGINS.has(input.origin) ? input.origin : fact.origin
    const category =
      input.category && VALID_CATEGORIES.has(input.category) ? input.category : fact.category
    const keywords = input.keywords !== undefined ? cleanKeywordList(input.keywords) : fact.keywords
    const entities =
      input.entities !== undefined ? resolveEntities(db, input.entities, content, now) : fact.entities
    const validFrom = input.validFrom ?? fact.validFrom
    const validTo = fact.validTo
    const versionId = fact.versionId + 1
    const hash = sha256Hex(content)
    const phaseBuf = serializePhaseVec(
      encodeFactVector({ content, entities, keywords, category }),
    )

    db.prepare(
      `UPDATE facts SET content = ?, category = ?, origin = ?, keywords = ?, entities = ?,
         valid_from = ?, valid_to = ?, version_id = ?, phase_vec = ?, content_hash = ?,
         updated_at = ? WHERE id = ?`,
    ).run(
      content,
      category,
      origin,
      JSON.stringify(keywords),
      JSON.stringify(entities),
      validFrom,
      validTo,
      versionId,
      phaseBuf,
      hash,
      now,
      factId,
    )
    const updated = getFactById(db, factId)!
    upsertFactsFts(db, updated)
    insertFactVersion(
      db,
      factId,
      versionId,
      'correct',
      { content, origin, validFrom, validTo, keywords, entities },
      now,
    )
    promoteEntities(db, entities, now)
    return { ok: true, fact: updated }
  } catch (err) {
    return { ok: false, reason: 'error', error: err instanceof Error ? err.message : String(err) }
  }
}

export function endFact(
  dir: string,
  factId: number,
  validTo?: string,
  expectVersion?: number,
): MutateFactResult {
  const db = openMemoryDb(dir)
  if (!db) return { ok: false, reason: 'database_unavailable' }
  try {
    const fact = getFactById(db, factId)
    if (!fact) return { ok: false, reason: 'not_found' }
    if (expectVersion !== undefined && fact.versionId !== expectVersion) {
      return { ok: false, reason: 'changed_since' }
    }
    const now = Date.now()
    const endDate = validTo || todayYYYYMMDD(now)
    const versionId = fact.versionId + 1
    db.prepare(
      "UPDATE facts SET status = 'ended', valid_to = ?, version_id = ?, updated_at = ? WHERE id = ?",
    ).run(endDate, versionId, now, factId)
    const updated = getFactById(db, factId)!
    insertFactVersion(
      db,
      factId,
      versionId,
      'end',
      {
        content: updated.content,
        origin: updated.origin,
        validFrom: updated.validFrom,
        validTo: updated.validTo,
        keywords: updated.keywords,
        entities: updated.entities,
      },
      now,
    )
    return { ok: true, fact: updated }
  } catch (err) {
    return { ok: false, reason: 'error', error: err instanceof Error ? err.message : String(err) }
  }
}

export function revertFact(dir: string, factId: number, expectVersion?: number): MutateFactResult {
  const db = openMemoryDb(dir)
  if (!db) return { ok: false, reason: 'database_unavailable' }
  try {
    const fact = getFactById(db, factId)
    if (!fact) return { ok: false, reason: 'not_found' }
    if (expectVersion !== undefined && fact.versionId !== expectVersion) {
      return { ok: false, reason: 'changed_since' }
    }
    if (fact.versionId <= 1) return { ok: false, reason: 'no_previous' }
    const prevRow = db
      .prepare('SELECT * FROM fact_versions WHERE fact_id = ? AND version_id = ? ORDER BY id DESC LIMIT 1')
      .get(factId, fact.versionId - 1) as RawVersionRow | undefined
    if (!prevRow) return { ok: false, reason: 'no_previous' }

    const prev = rowToVersion(prevRow)
    const now = Date.now()
    const versionId = fact.versionId + 1
    const status: FactStatus = prev.validTo ? 'ended' : 'active'
    const hash = sha256Hex(prev.content)
    const phaseBuf = serializePhaseVec(
      encodeFactVector({
        content: prev.content,
        entities: prev.entities,
        keywords: prev.keywords,
        category: fact.category,
      }),
    )

    db.prepare(
      `UPDATE facts SET content = ?, origin = ?, keywords = ?, entities = ?, valid_from = ?,
         valid_to = ?, status = ?, merged_into = NULL, version_id = ?, phase_vec = ?,
         content_hash = ?, updated_at = ? WHERE id = ?`,
    ).run(
      prev.content,
      prev.origin,
      JSON.stringify(prev.keywords),
      JSON.stringify(prev.entities),
      prev.validFrom,
      prev.validTo,
      status,
      versionId,
      phaseBuf,
      hash,
      now,
      factId,
    )
    const updated = getFactById(db, factId)!
    upsertFactsFts(db, updated)
    insertFactVersion(
      db,
      factId,
      versionId,
      'revert',
      {
        content: prev.content,
        origin: prev.origin,
        validFrom: prev.validFrom,
        validTo: prev.validTo,
        keywords: prev.keywords,
        entities: prev.entities,
      },
      now,
    )
    return { ok: true, fact: updated }
  } catch (err) {
    return { ok: false, reason: 'error', error: err instanceof Error ? err.message : String(err) }
  }
}

export function forgetFact(
  dir: string,
  factId: number,
): { ok: boolean; forgotten: boolean; factId: number; reason?: string } {
  const db = openMemoryDb(dir)
  if (!db) return { ok: false, forgotten: false, factId, reason: 'database_unavailable' }
  try {
    const fact = getFactById(db, factId)
    if (!fact) return { ok: false, forgotten: false, factId, reason: 'not_found' }
    const trimmed = fact.content.trim()
    if (trimmed) {
      recordTombstone(dir, trimmed, 'forget')
    }
    db.prepare('DELETE FROM facts_fts WHERE rowid = ?').run(factId)
    db.prepare('DELETE FROM fact_versions WHERE fact_id = ?').run(factId)
    db.prepare('DELETE FROM facts WHERE id = ?').run(factId)
    return { ok: true, forgotten: true, factId }
  } catch (err) {
    return {
      ok: false,
      forgotten: false,
      factId,
      reason: err instanceof Error ? err.message : String(err),
    }
  }
}

// ── Merge ───────────────────────────────────────────────────────────

export interface MergeFactsOpts {
  acceptLoss?: boolean
  keywords?: string[]
}

export interface MergeFactsResult {
  ok: boolean
  reason?: string
  dropped?: string[]
  fact?: FactRecord
  merged?: number[]
}

function invariantKeySet(inv: ReturnType<typeof extractInvariants>, kind: string): Set<string> {
  const arr = (inv as unknown as Record<string, string[]>)[kind] ?? []
  return new Set(arr)
}

export function mergeFacts(
  dir: string,
  keepId: number,
  fromIds: number[],
  opts?: MergeFactsOpts,
): MergeFactsResult {
  const db = openMemoryDb(dir)
  if (!db) return { ok: false, reason: 'database_unavailable' }
  try {
    const keep = getFactById(db, keepId)
    if (!keep) return { ok: false, reason: 'not_found' }
    const uniqueFrom = [...new Set((fromIds ?? []).filter((id) => Number.isInteger(id) && id !== keepId))]
    const fromFacts: FactRecord[] = []
    for (const id of uniqueFrom) {
      const f = getFactById(db, id)
      if (!f) return { ok: false, reason: 'not_found' }
      fromFacts.push(f)
    }

    const keepInv = extractInvariants(keep.content)
    const keepSets: Record<string, Set<string>> = {
      numbers: invariantKeySet(keepInv, 'numbers'),
      versions: invariantKeySet(keepInv, 'versions'),
      paths: invariantKeySet(keepInv, 'paths'),
      hosts: invariantKeySet(keepInv, 'hosts'),
      emails: invariantKeySet(keepInv, 'emails'),
    }

    const dropped: string[] = []
    const kinds = ['numbers', 'versions', 'paths', 'hosts', 'emails'] as const
    for (const from of fromFacts) {
      const inv = extractInvariants(from.content)
      if (inv.negated !== keepInv.negated) {
        dropped.push(`polarity:${from.id}`)
      }
      for (const kind of kinds) {
        const values = inv[kind] as string[]
        for (const value of values) {
          if (!keepSets[kind].has(value)) dropped.push(`${kind}:${value}`)
        }
      }
    }

    if (dropped.length > 0 && !opts?.acceptLoss) {
      return { ok: false, reason: 'loss_detected', dropped: [...new Set(dropped)] }
    }

    const now = Date.now()
    const keywordList = uniqStrings([
      ...(opts?.keywords !== undefined ? cleanKeywordList(opts.keywords) : []),
      ...keep.keywords,
      ...fromFacts.flatMap((f) => f.keywords),
    ])
    const entityList = uniqStrings([
      ...keep.entities,
      ...fromFacts.flatMap((f) => f.entities),
    ])

    let retrievalCount = keep.retrievalCount
    let helpfulCount = keep.helpfulCount
    let unhelpfulCount = keep.unhelpfulCount
    for (const f of fromFacts) {
      retrievalCount += f.retrievalCount
      helpfulCount += f.helpfulCount
      unhelpfulCount += f.unhelpfulCount
    }

    const versionId = keep.versionId + 1
    const phaseBuf = serializePhaseVec(
      encodeFactVector({
        content: keep.content,
        entities: entityList,
        keywords: keywordList,
        category: keep.category,
      }),
    )
    db.prepare(
      `UPDATE facts SET keywords = ?, entities = ?, version_id = ?, retrieval_count = ?,
         helpful_count = ?, unhelpful_count = ?, phase_vec = ?, updated_at = ? WHERE id = ?`,
    ).run(
      JSON.stringify(keywordList),
      JSON.stringify(entityList),
      versionId,
      retrievalCount,
      helpfulCount,
      unhelpfulCount,
      phaseBuf,
      now,
      keepId,
    )
    const updated = getFactById(db, keepId)!
    upsertFactsFts(db, updated)
    insertFactVersion(
      db,
      keepId,
      versionId,
      'merge',
      {
        content: updated.content,
        origin: updated.origin,
        validFrom: updated.validFrom,
        validTo: updated.validTo,
        keywords: keywordList,
        entities: entityList,
      },
      now,
    )

    for (const from of fromFacts) {
      db.prepare(
        "UPDATE facts SET status = 'merged', merged_into = ?, updated_at = ? WHERE id = ?",
      ).run(keepId, now, from.id)
      db.prepare('DELETE FROM facts_fts WHERE rowid = ?').run(from.id)
    }
    promoteEntities(db, entityList, now)

    return { ok: true, fact: updated, merged: uniqueFrom, dropped: [...new Set(dropped)] }
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) }
  }
}

// ── Feedback / recall counters ──────────────────────────────────────

export function rateFact(
  dir: string,
  factId: number,
  action: 'helpful' | 'unhelpful' | 'confirmed',
  expectVersion?: number,
): MutateFactResult {
  const db = openMemoryDb(dir)
  if (!db) return { ok: false, reason: 'database_unavailable' }
  try {
    const fact = getFactById(db, factId)
    if (!fact) return { ok: false, reason: 'not_found' }
    if (expectVersion !== undefined && fact.versionId !== expectVersion) {
      return { ok: false, reason: 'changed_since' }
    }
    const now = Date.now()
    let helpful = fact.helpfulCount
    let unhelpful = fact.unhelpfulCount
    let trust = fact.trust
    let origin = fact.origin
    if (action === 'helpful') {
      helpful += 1
      trust = Math.min(1, trust + 0.06)
    } else if (action === 'unhelpful') {
      unhelpful += 1
      trust = Math.max(0.05, trust - 0.12)
    } else {
      helpful += 1
      origin = 'confirmed'
      trust = Math.max(Math.min(1, trust + 0.1), 0.9)
    }
    db.prepare(
      'UPDATE facts SET helpful_count = ?, unhelpful_count = ?, trust = ?, origin = ?, updated_at = ? WHERE id = ?',
    ).run(helpful, unhelpful, trust, origin, now, factId)
    return { ok: true, fact: getFactById(db, factId)! }
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) }
  }
}

export function markFactsRecalled(dir: string, factIds: number[], nowMs: number = Date.now()): void {
  if (!Array.isArray(factIds) || factIds.length === 0) return
  const db = openMemoryDb(dir)
  if (!db) return
  try {
    const stmt = db.prepare(
      'UPDATE facts SET retrieval_count = retrieval_count + 1, last_recalled_at = ? WHERE id = ?',
    )
    for (const id of factIds) {
      if (!Number.isInteger(id)) continue
      stmt.run(nowMs, id)
    }
  } catch {
    /* best-effort */
  }
}

// ── Queries ─────────────────────────────────────────────────────────

export interface ListFactsOpts {
  status?: 'active' | 'ended' | 'all'
  category?: string
  origin?: string
  asOf?: string
  minTrust?: number
  limit?: number
  offset?: number
}

export function listFacts(dir: string, opts?: ListFactsOpts): FactRecord[] {
  const db = openMemoryDb(dir)
  if (!db) return []
  try {
    const where: string[] = []
    const params: unknown[] = []
    const status = opts?.status ?? 'active'
    if (status !== 'all') {
      where.push('status = ?')
      params.push(status)
    }
    if (opts?.category) {
      where.push('category = ?')
      params.push(opts.category)
    }
    if (opts?.origin) {
      where.push('origin = ?')
      params.push(opts.origin)
    }
    if (typeof opts?.minTrust === 'number') {
      where.push('trust >= ?')
      params.push(opts.minTrust)
    }
    if (opts?.asOf) {
      where.push('(valid_from IS NULL OR valid_from <= ?)')
      params.push(opts.asOf)
      where.push('(valid_to IS NULL OR valid_to >= ?)')
      params.push(opts.asOf)
    }
    const limit = opts?.limit ?? 100
    const offset = opts?.offset ?? 0
    const sql = `SELECT * FROM facts${where.length ? ` WHERE ${where.join(' AND ')}` : ''}
      ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`
    const rows = db.prepare(sql).all(...params, limit, offset) as RawFactRow[]
    return rows.map(rowToFact)
  } catch {
    return []
  }
}

export function getFact(dir: string, factId: number): FactRecord | null {
  const db = openMemoryDb(dir)
  if (!db) return null
  try {
    return getFactById(db, factId)
  } catch {
    return null
  }
}

export function getFactHistory(dir: string, factId: number): FactVersionRecord[] {
  const db = openMemoryDb(dir)
  if (!db) return []
  try {
    const rows = db
      .prepare('SELECT * FROM fact_versions WHERE fact_id = ? ORDER BY version_id ASC, id ASC')
      .all(factId) as RawVersionRow[]
    return rows.map(rowToVersion)
  } catch {
    return []
  }
}

export interface FactStats {
  active: number
  ended: number
  merged: number
  entities: number
  tombstones: number
  byOrigin: Record<string, number>
  byCategory: Record<string, number>
}

export function getFactStats(dir: string): FactStats {
  const empty: FactStats = {
    active: 0,
    ended: 0,
    merged: 0,
    entities: 0,
    tombstones: 0,
    byOrigin: {},
    byCategory: {},
  }
  const db = openMemoryDb(dir)
  if (!db) return empty
  try {
    const stats: FactStats = { ...empty, byOrigin: {}, byCategory: {} }
    const statusRows = db
      .prepare('SELECT status, COUNT(*) AS n FROM facts GROUP BY status')
      .all() as Array<{ status: string; n: number }>
    for (const row of statusRows) {
      if (VALID_STATUSES.has(row.status)) {
        stats[row.status as 'active' | 'ended' | 'merged'] = Number(row.n)
      }
    }
    const originRows = db
      .prepare('SELECT origin, COUNT(*) AS n FROM facts GROUP BY origin')
      .all() as Array<{ origin: string; n: number }>
    for (const row of originRows) stats.byOrigin[row.origin] = Number(row.n)
    const catRows = db
      .prepare('SELECT category, COUNT(*) AS n FROM facts GROUP BY category')
      .all() as Array<{ category: string; n: number }>
    for (const row of catRows) stats.byCategory[row.category] = Number(row.n)
    const ent = db.prepare('SELECT COUNT(*) AS n FROM fact_entities WHERE deleted = 0').get() as {
      n: number
    }
    const tomb = db.prepare('SELECT COUNT(*) AS n FROM fact_tombstones').get() as { n: number }
    stats.entities = Number(ent?.n ?? 0)
    stats.tombstones = Number(tomb?.n ?? 0)
    return stats
  } catch {
    return empty
  }
}

// ── Entities ────────────────────────────────────────────────────────

export function listEntities(dir: string, status?: 'provisional' | 'established'): EntityRecord[] {
  const db = openMemoryDb(dir)
  if (!db) return []
  try {
    const rows = status
      ? (db
          .prepare('SELECT * FROM fact_entities WHERE deleted = 0 AND status = ? ORDER BY name ASC')
          .all(status) as RawEntityRow[])
      : (db
          .prepare('SELECT * FROM fact_entities WHERE deleted = 0 ORDER BY name ASC')
          .all() as RawEntityRow[])
    return rows.map(rowToEntity)
  } catch {
    return []
  }
}

export interface ProbeEntityResult {
  found: boolean
  entity: EntityRecord | null
  facts: FactRecord[]
  related: EntityRecord[]
}

export function probeEntity(dir: string, entity: string, opts?: { limit?: number }): ProbeEntityResult {
  const db = openMemoryDb(dir)
  if (!db) return { found: false, entity: null, facts: [], related: [] }
  try {
    const row = findNonDeletedEntity(db, entity)
    if (!row) return { found: false, entity: null, facts: [], related: [] }
    const record = rowToEntity(row)
    const active = listFacts(dir, { status: 'active', limit: 500 })
    const facts = active.filter((f) =>
      f.entities.some((e) => normalizeText(e) === record.normalized),
    )
    const relatedNames = new Set<string>()
    for (const f of facts) {
      for (const e of f.entities) {
        const norm = normalizeText(e)
        if (norm !== record.normalized) relatedNames.add(norm)
      }
    }
    const all = listEntities(dir)
    const related = all.filter((e) => relatedNames.has(e.normalized))
    const limit = opts?.limit ?? 50
    return { found: true, entity: record, facts: facts.slice(0, limit), related }
  } catch {
    return { found: false, entity: null, facts: [], related: [] }
  }
}

export interface ReasonEntitiesResult {
  entities: EntityRecord[]
  related: EntityRecord[]
  facts: FactRecord[]
}

export function reasonEntities(
  dir: string,
  entities: string[],
  opts?: { limit?: number },
): ReasonEntitiesResult {
  const db = openMemoryDb(dir)
  if (!db) return { entities: [], related: [], facts: [] }
  try {
    const matchedRows: RawEntityRow[] = []
    for (const name of entities ?? []) {
      const row = findNonDeletedEntity(db, name)
      if (row && !matchedRows.some((r) => r.id === row.id)) matchedRows.push(row)
    }
    const matched = matchedRows.map(rowToEntity)
    const matchedNorm = new Set(matched.map((e) => e.normalized))
    const active = listFacts(dir, { status: 'active', limit: 500 })
    const facts = active.filter((f) =>
      f.entities.some((e) => matchedNorm.has(normalizeText(e))),
    )
    const relatedNorm = new Set<string>()
    for (const f of facts) {
      for (const e of f.entities) {
        const norm = normalizeText(e)
        if (!matchedNorm.has(norm)) relatedNorm.add(norm)
      }
    }
    const all = listEntities(dir)
    const related = all.filter((e) => relatedNorm.has(e.normalized))
    const limit = opts?.limit ?? 50
    return { entities: matched, related, facts: facts.slice(0, limit) }
  } catch {
    return { entities: [], related: [], facts: [] }
  }
}

export function relatedFacts(
  dir: string,
  entityOrFactId: string | number,
  opts?: { limit?: number },
): FactRecord[] {
  const db = openMemoryDb(dir)
  if (!db) return []
  try {
    let seed = new Set<string>()
    let excludeFactId: number | null = null
    if (typeof entityOrFactId === 'number') {
      excludeFactId = entityOrFactId
      const fact = getFactById(db, entityOrFactId)
      if (!fact) return []
      seed = new Set(fact.entities.map((e) => normalizeText(e)))
    } else {
      const row = findNonDeletedEntity(db, entityOrFactId)
      if (!row) return []
      seed = new Set(entityAliasNames(row).map((e) => normalizeText(e)))
    }
    if (seed.size === 0) return []
    const active = listFacts(dir, { status: 'active', limit: 500 })
    // 1-hop entity graph: seed entities → their facts → co-occurring entities
    // → all facts touching either the seed or the co-occurring neighbor set.
    const neighbor = new Set<string>(seed)
    for (const f of active) {
      if (excludeFactId !== null && f.id === excludeFactId) continue
      const norms = f.entities.map((e) => normalizeText(e))
      if (norms.some((e) => seed.has(e))) {
        for (const e of norms) neighbor.add(e)
      }
    }
    const scored: Array<{ fact: FactRecord; overlap: number; direct: boolean }> = []
    for (const f of active) {
      if (excludeFactId !== null && f.id === excludeFactId) continue
      let overlap = 0
      let direct = false
      for (const e of f.entities) {
        const norm = normalizeText(e)
        if (seed.has(norm)) {
          overlap += 2
          direct = true
        } else if (neighbor.has(norm)) {
          overlap += 1
        }
      }
      if (overlap > 0) scored.push({ fact: f, overlap, direct })
    }
    scored.sort(
      (a, b) =>
        b.overlap - a.overlap ||
        Number(b.direct) - Number(a.direct) ||
        b.fact.trust - a.fact.trust ||
        a.fact.id - b.fact.id,
    )
    const limit = opts?.limit ?? 20
    return scored.slice(0, limit).map((s) => s.fact)
  } catch {
    return []
  }
}

export function aliasEntity(dir: string, entity: string, alias: string): EntityRecord | null {
  const db = openMemoryDb(dir)
  if (!db) return null
  try {
    const row = findNonDeletedEntity(db, entity)
    if (!row) return null
    const clean = String(alias ?? '').trim()
    if (!clean) return rowToEntity(row)
    const aliases = parseJsonArray(row.aliases)
    const norm = normalizeText(clean)
    if (!aliases.some((a) => normalizeText(a) === norm) && normalizeText(row.name) !== norm) {
      aliases.push(clean)
    }
    const now = Date.now()
    db.prepare('UPDATE fact_entities SET aliases = ?, updated_at = ? WHERE id = ?').run(
      JSON.stringify(aliases),
      now,
      row.id,
    )
    const updated = db.prepare('SELECT * FROM fact_entities WHERE id = ?').get(row.id) as RawEntityRow
    return rowToEntity(updated)
  } catch {
    return null
  }
}

export function renameEntity(dir: string, entity: string, newName: string): EntityRecord | null {
  const db = openMemoryDb(dir)
  if (!db) return null
  try {
    const row = findNonDeletedEntity(db, entity)
    if (!row) return null
    const name = String(newName ?? '').trim()
    if (!name) return null
    const norm = normalizeText(name)
    if (row.normalized !== norm) {
      const conflict = db
        .prepare('SELECT id FROM fact_entities WHERE normalized = ? AND deleted = 0 AND id != ?')
        .get(norm, row.id) as { id: number } | undefined
      if (conflict) return null
    }
    const aliases = parseJsonArray(row.aliases)
    if (normalizeText(row.name) !== norm && !aliases.some((a) => normalizeText(a) === normalizeText(row.name))) {
      aliases.push(row.name)
    }
    const now = Date.now()
    db.prepare(
      'UPDATE fact_entities SET name = ?, normalized = ?, aliases = ?, updated_at = ? WHERE id = ?',
    ).run(name, norm, JSON.stringify(aliases), now, row.id)

    // Update referenced facts' entity lists + FTS rows.
    const facts = db.prepare('SELECT * FROM facts').all() as RawFactRow[]
    const oldNorm = normalizeText(row.name)
    for (const raw of facts) {
      const rec = rowToFact(raw)
      let changed = false
      const nextEntities = rec.entities.map((e) => {
        if (normalizeText(e) === oldNorm) {
          changed = true
          return name
        }
        return e
      })
      if (changed) {
        db.prepare('UPDATE facts SET entities = ?, updated_at = ? WHERE id = ?').run(
          JSON.stringify(uniqStrings(nextEntities)),
          now,
          rec.id,
        )
        const updatedRaw = db.prepare('SELECT * FROM facts WHERE id = ?').get(rec.id) as RawFactRow
        upsertFactsFts(db, rowToFact(updatedRaw))
      }
    }
    const updated = db.prepare('SELECT * FROM fact_entities WHERE id = ?').get(row.id) as RawEntityRow
    return rowToEntity(updated)
  } catch {
    return null
  }
}

export function deleteEntity(dir: string, entity: string): boolean {
  const db = openMemoryDb(dir)
  if (!db) return false
  try {
    const row = findNonDeletedEntity(db, entity)
    if (!row) return false
    const now = Date.now()
    db.prepare('UPDATE fact_entities SET deleted = 1, updated_at = ? WHERE id = ?').run(now, row.id)
    const oldNorm = row.normalized
    const facts = db.prepare('SELECT * FROM facts').all() as RawFactRow[]
    for (const raw of facts) {
      const rec = rowToFact(raw)
      const nextEntities = rec.entities.filter((e) => normalizeText(e) !== oldNorm)
      if (nextEntities.length !== rec.entities.length) {
        db.prepare('UPDATE facts SET entities = ?, updated_at = ? WHERE id = ?').run(
          JSON.stringify(nextEntities),
          now,
          rec.id,
        )
        const updatedRaw = db.prepare('SELECT * FROM facts WHERE id = ?').get(rec.id) as RawFactRow
        upsertFactsFts(db, rowToFact(updatedRaw))
      }
    }
    return true
  } catch {
    return false
  }
}

// ── Hybrid search ───────────────────────────────────────────────────

export interface SearchFactsOpts {
  asOf?: string
  category?: string
  minTrust?: number
  limit?: number
  includeEnded?: boolean
}

function loadFtsMatchedIds(db: MemoryDatabase, query: string): Set<number> {
  const out = new Set<number>()
  const sanitized = sanitizeFtsQuery(query)
  if (!sanitized || sanitized === '""') return out
  try {
    const rows = db.prepare('SELECT rowid AS id FROM facts_fts WHERE facts_fts MATCH ?').all(sanitized) as Array<{
      id: number
    }>
    for (const row of rows) out.add(Number(row.id))
  } catch {
    // FTS syntax mismatch → lexical + phase path still answers
  }
  return out
}

export function searchFacts(
  dir: string,
  query: string,
  opts?: SearchFactsOpts,
): FactSearchHit[] {
  const db = openMemoryDb(dir)
  if (!db) return []
  const q = String(query ?? '').trim()
  if (!q) return []
  try {
    const limit = opts?.limit ?? 10
    const minTrust = opts?.minTrust ?? 0.3
    const where: string[] = []
    const params: unknown[] = []
    if (opts?.includeEnded) {
      where.push("status IN ('active', 'ended')")
    } else {
      where.push("status = 'active'")
    }
    if (opts?.category) {
      where.push('category = ?')
      params.push(opts.category)
    }
    where.push('trust >= ?')
    params.push(minTrust)
    if (opts?.asOf) {
      where.push('(valid_from IS NULL OR valid_from <= ?)')
      params.push(opts.asOf)
      where.push('(valid_to IS NULL OR valid_to >= ?)')
      params.push(opts.asOf)
    }
    const rows = db
      .prepare(`SELECT * FROM facts WHERE ${where.join(' AND ')} ORDER BY updated_at DESC LIMIT 500`)
      .all(...params) as RawFactRow[]
    if (rows.length === 0) return []

    const ftsIds = loadFtsMatchedIds(db, q)
    const queryTokens = extractTokens(q)
    const normQuery = normalizeText(q)

    // Known entity/alias mentions in the query + 1-hop related entities.
    const allEntityRows = loadEntityRows(db).filter((r) => Number(r.deleted) === 0)
    const queryEntities = new Set<string>()
    for (const row of allEntityRows) {
      if (entityAliasNames(row).some((n) => textMentions(normQuery, normalizeText(n)))) {
        queryEntities.add(row.normalized)
      }
    }
    const relatedNorm = new Set<string>()
    if (queryEntities.size > 0) {
      for (const raw of rows) {
        const fact = rowToFact(raw)
        const factNorm = fact.entities.map((e) => normalizeText(e))
        if (factNorm.some((e) => queryEntities.has(e))) {
          for (const e of factNorm) if (!queryEntities.has(e)) relatedNorm.add(e)
        }
      }
    }

    const queryVec = encodeQueryVector(q)
    const hits: FactSearchHit[] = []

    for (const raw of rows) {
      const fact = rowToFact(raw)
      const factTokens = extractTokens(
        `${fact.content} ${fact.keywords.join(' ')} ${fact.entities.join(' ')}`,
      )
      const overlap = tokenOverlapScore(queryTokens, factTokens)
      const fts = ftsIds.has(fact.id) ? 1 : 0
      const matchedTerms = overlap.matchedStems + overlap.matchedBigrams

      const entityHits: string[] = []
      for (const e of fact.entities) {
        const normE = normalizeText(e)
        const row = allEntityRows.find((r) => r.normalized === normE)
        const names = row ? entityAliasNames(row) : [e]
        if (names.some((n) => textMentions(normQuery, normalizeText(n)))) {
          entityHits.push(e)
        }
      }
      let entityScore = entityHits.length > 0 ? Math.min(1, 0.85 + 0.05 * entityHits.length) : 0
      if (entityScore === 0 && fact.entities.some((e) => relatedNorm.has(normalizeText(e)))) {
        entityScore = 0.35
      }

      const factVec =
        deserializePhaseVec(raw.phase_vec) ??
        encodeFactVector({
          content: fact.content,
          entities: fact.entities,
          keywords: fact.keywords,
          category: fact.category,
        })
      const phaseScore = Math.max(0, phaseSimilarity(queryVec, factVec))

      if (
        overlap.score <= 0 &&
        entityScore === 0 &&
        fts === 0 &&
        matchedTerms === 0 &&
        phaseScore < 0.35
      ) {
        continue
      }

      let rawScore = 0.35 * fts + 0.35 * overlap.score + 0.2 * entityScore + 0.1 * phaseScore
      if (fts === 0 && overlap.score > 0) {
        rawScore = Math.max(rawScore, 0.42 + 0.3 * overlap.score)
      }
      const trust = Math.max(0, Math.min(1, fact.trust))
      const score = rawScore * (0.65 + 0.35 * trust)
      if (score <= 0) continue

      hits.push({
        fact,
        score,
        explain: {
          fts,
          ngram: overlap.score,
          entity: entityScore,
          phase: phaseScore,
          trust,
          matchedTerms,
          entityHits,
        },
      })
    }

    hits.sort((a, b) => b.score - a.score || b.fact.trust - a.fact.trust || a.fact.id - b.fact.id)
    return hits.slice(0, limit)
  } catch {
    return []
  }
}

// ── Conflict detection ──────────────────────────────────────────────

function factTokenBag(fact: FactRecord): string[] {
  const tokens = extractTokens(`${fact.content} ${fact.keywords.join(' ')}`)
  return [...new Set([...tokens.stems, ...tokens.bigrams])]
}

function compareFactPair(a: FactRecord, b: FactRecord): FactConflict | null {
  const bEntityNorm = new Set(b.entities.map((e) => normalizeText(e)))
  const sharedEntities = a.entities.filter((e) => bEntityNorm.has(normalizeText(e)))

  const aTokens = factTokenBag(a)
  const bTokens = factTokenBag(b)
  const setA = new Set(aTokens)
  const setB = new Set(bTokens)
  const sharedTerms: string[] = []
  for (const t of setA) if (setB.has(t)) sharedTerms.push(t)
  const union = setA.size + setB.size - sharedTerms.length
  const jaccardScore = union > 0 ? sharedTerms.length / union : 0

  if (!((sharedEntities.length >= 1 || sharedTerms.length >= 2) && jaccardScore >= 0.25)) {
    return null
  }

  const aNeg = hasNegationPolarity(a.content)
  const bNeg = hasNegationPolarity(b.content)
  if (aNeg !== bNeg) {
    return {
      factA: a,
      factB: b,
      reason: 'polarity_conflict',
      sharedEntities,
      sharedTerms: sharedTerms.slice(0, 12),
      detail: `opposite polarity on shared terms: ${sharedTerms.slice(0, 6).join(', ')}`,
    }
  }

  const aInv = extractInvariants(a.content)
  const bInv = extractInvariants(b.content)
  const kinds = ['numbers', 'versions', 'paths', 'hosts'] as const
  for (const kind of kinds) {
    const aVals = aInv[kind]
    const bVals = bInv[kind]
    if (aVals.length === 0 || bVals.length === 0) continue
    const bSet = new Set(bVals)
    const intersects = aVals.some((v) => bSet.has(v))
    if (!intersects) {
      return {
        factA: a,
        factB: b,
        reason: 'value_conflict',
        sharedEntities,
        sharedTerms: sharedTerms.slice(0, 12),
        detail: `${kind} differ: ${aVals.slice(0, 3).join(', ')} vs ${bVals.slice(0, 3).join(', ')}`,
      }
    }
  }
  return null
}

export function detectFactConflicts(
  dir: string,
  candidateContent?: string,
  excludeFactId?: number,
): FactConflict[] {
  const db = openMemoryDb(dir)
  if (!db) return []
  try {
    const activeRows = db
      .prepare("SELECT * FROM facts WHERE status = 'active' ORDER BY id ASC")
      .all() as RawFactRow[]
    const active = activeRows.map(rowToFact)
    const conflicts: FactConflict[] = []

    if (typeof candidateContent === 'string') {
      let candidate: FactRecord | undefined =
        excludeFactId !== undefined ? active.find((f) => f.id === excludeFactId) : undefined
      if (!candidate) {
        const now = Date.now()
        const tokens = extractTokens(candidateContent)
        const entityHits = loadEntityRows(db)
          .filter((r) => Number(r.deleted) === 0)
          .filter((r) =>
            entityAliasNames(r).some((n) => textMentions(normalizeText(candidateContent), normalizeText(n))),
          )
          .map((r) => r.name)
        candidate = {
          id: excludeFactId ?? -1,
          content: candidateContent,
          category: 'general',
          origin: 'unknown',
          trust: 0.6,
          keywords: [...tokens.stems, ...tokens.bigrams].slice(0, 32),
          entities: entityHits,
          tags: '',
          validFrom: null,
          validTo: null,
          status: 'active',
          mergedInto: null,
          versionId: 1,
          retrievalCount: 0,
          helpfulCount: 0,
          unhelpfulCount: 0,
          lastRecalledAt: null,
          createdAt: now,
          updatedAt: now,
        }
      }
      for (const other of active) {
        if (excludeFactId !== undefined && other.id === excludeFactId) continue
        if (other.id === candidate.id) continue
        const conflict = compareFactPair(candidate, other)
        if (conflict) conflicts.push(conflict)
        if (conflicts.length >= 20) break
      }
      return conflicts
    }

    for (let i = 0; i < active.length; i++) {
      for (let j = i + 1; j < active.length; j++) {
        const conflict = compareFactPair(active[i], active[j])
        if (conflict) conflicts.push(conflict)
        if (conflicts.length >= 50) return conflicts
      }
    }
    return conflicts
  } catch {
    return []
  }
}
