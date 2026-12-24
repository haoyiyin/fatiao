// Per-bot deterministic consolidation engine.
// Pure Node/TS, zero Electron imports. Every entry point takes (dataRoot, botId)
// or the owning bot's memory dir, so one bot's consolidation never touches another's
// transcripts, facts, core memory or suggestions.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { scanMemoryContent } from './contentScanner'
import { openMemoryDb } from './memoryDb'
import {
  addMemoryEntry,
  charLimitFor,
  memoryDirForBot,
  parseEntries,
  resolveBotId,
  sessionRootForBot,
  stripMetadata,
  totalCharsForTarget,
} from './memoryStore'
import { readRecentHumanMessages, type RecentHumanMessage } from './sessionIndex'
import {
  addFact,
  correctFact,
  detectFactConflicts,
  endFact,
  getFact,
  getFactStats,
  isTombstoned,
  listFacts,
  mergeFacts,
  rateFact,
  recordTombstone,
  searchFacts,
  type FactCategory,
  type FactConflict,
  type FactRecord,
} from './factStore'
import {
  extractTokens,
  hasNegationPolarity,
  tokenOverlapScore,
} from './textEngine'

export const CORROBORATION_WINDOW_DAYS = 60
export const RECENCY_HALF_LIFE_DAYS = 14
export const PROMOTE_MIN_SCORE = 0.72
export const CORE_PRESSURE_RATIO = 0.85
export const STALE_AGE_DAYS = 45
export const REJECTION_COOLDOWN_DAYS = 30
export const MAX_CONSOLIDATION_LOG_ENTRIES = 50

const DAY_MS = 86_400_000
const CONSOLIDATION_LOG_FILE = 'CONSOLIDATION.md'

// ── Types ──────────────────────────────────────────────────────────

export interface Corroboration {
  mentions: number
  distinctDays: number
  firstMentionedAt?: number
  lastMentionedAt?: number
}

export interface MemorySuggestion {
  id: number
  kind: string
  status: string
  title: string
  summary: string
  payload: Record<string, unknown>
  dedupeKey: string
  score: number
  createdAt: number
  resolvedAt: number | null
}

export interface CompleteOnceArgs {
  system?: string
  user: string
  botId?: string
}

export interface ConsolidationCompleteOnceResult {
  ok?: boolean
  text?: string
  value?: string
  message?: string
}

export type CompleteOnceFn = (args: CompleteOnceArgs) => Promise<ConsolidationCompleteOnceResult | null | undefined>

export type ConsolidationTrigger = 'scheduled' | 'catchup' | 'manual'

export interface RunConsolidationCycleOpts {
  dataRoot: string
  botId: string
  trigger: ConsolidationTrigger
  nowMs?: number
  completeOnce?: CompleteOnceFn
}

export interface ConsolidationCycleResult {
  ok: boolean
  botId: string
  trigger: ConsolidationTrigger
  status: 'noop' | 'ok'
  usedLlm: boolean
  extracted: number
  promoted: number
  merged: number
  suggestionsCreated: number
  suggestionCount: number
  stats: Record<string, unknown>
}

// ── Per-bot path resolution ─────────────────────────────────────────

export function resolveConsolidationMemoryDir(dataRoot: string, botId?: string | null): string {
  const safe = resolveBotId(botId ?? undefined, undefined, dataRoot)
  const legacyDir = join(dataRoot, 'agent', 'plugins', 'memory', 'data')
  return memoryDirForBot(dataRoot, safe, legacyDir)
}

function resolveConsolidationBotId(dataRoot: string, botId?: string | null): string {
  return resolveBotId(botId ?? undefined, undefined, dataRoot)
}

// ── 6-signal deterministic scoring ──────────────────────────────────

export function scoreFactForConsolidation(
  fact: FactRecord,
  corroboration: Corroboration | null | undefined,
  nowMs: number = Date.now(),
): number {
  const corr = corroboration ?? { mentions: 0, distinctDays: 0 }
  const helpful = fact.helpfulCount ?? 0
  const unhelpful = fact.unhelpfulCount ?? 0
  const retrieval = fact.retrievalCount ?? 0
  const trust = typeof fact.trust === 'number' ? fact.trust : 0.6

  // relevance (0.25)
  const relevance =
    0.5 * trust +
    0.35 * ((helpful + 1) / (helpful + unhelpful + 2)) +
    0.15 * Math.min(retrieval / 5, 1)

  // frequency (0.20)
  const frequency = Math.min(
    1,
    Math.log2(1 + corr.mentions + retrieval) / Math.log2(1 + 8),
  )

  // diversity (0.20)
  const diversity = Math.min(1, corr.distinctDays / 3)

  const lastActivity = Math.max(
    corr.lastMentionedAt ?? 0,
    fact.lastRecalledAt ?? 0,
    fact.updatedAt ?? 0,
  )
  const ageDays = lastActivity > 0 ? Math.max(0, (nowMs - lastActivity) / DAY_MS) : 0
  // recency (0.15)
  const recency = Math.pow(0.5, ageDays / RECENCY_HALF_LIFE_DAYS)

  const firstActivity = corr.firstMentionedAt ?? fact.createdAt ?? fact.updatedAt ?? nowMs
  const spanDays = Math.max(0, (lastActivity - firstActivity) / DAY_MS)
  // consolidation (0.10)
  const consolidation = Math.min(1, spanDays / 7)

  const entities = Array.isArray(fact.entities) ? fact.entities.length : 0
  const hasInvariants = Boolean(
    /\b\d+(?:\.\d+)*\b|https?:\/\/|\/[\w.-]+\/|[A-Za-z]:\\|[\w.+-]+@[\w-]+\.[\w.-]+/.test(
      fact.content,
    ),
  )
  const contentLen = fact.content.length
  const lengthScore = contentLen >= 24 && contentLen <= 240 ? 0.3 : 0.15
  // richness (0.10)
  const richness = Math.min(
    1,
    entities * 0.35 + (hasInvariants ? 0.35 : 0) + lengthScore,
  )

  const total =
    relevance * 0.25 +
    frequency * 0.2 +
    diversity * 0.2 +
    recency * 0.15 +
    consolidation * 0.1 +
    richness * 0.1

  if (!Number.isFinite(total)) return 0
  return Math.max(0, Math.min(1, total))
}

// ── Transcript corroboration ────────────────────────────────────────

function isAutomatedHumanText(text: string): boolean {
  const t = (text ?? '').trim()
  if (!t) return true
  if (/^\[(?:cron|automation|subagent)\]/i.test(t)) return true
  if (t.includes('[OUT-OF-BAND')) return true
  if (t.includes('<external_system_instructions')) return true
  if (/^HEARTBEAT\b/i.test(t)) return true
  return false
}

function dayKeyForMessage(msg: RecentHumanMessage): string {
  if (typeof msg.dateKey === 'string' && msg.dateKey) return msg.dateKey
  const ts = typeof msg.ts === 'number' ? msg.ts : Date.now()
  try {
    return new Date(ts).toISOString().slice(0, 10)
  } catch {
    return '1970-01-01'
  }
}

/**
 * Corroborate facts against one bot's human messages. Opposite negation
 * polarity NEVER corroborates, and automated wrapper prompts are ignored.
 */
export function corroborateFromTranscripts(
  facts: FactRecord[],
  humanMessages: RecentHumanMessage[],
): Map<number, Corroboration> {
  const out = new Map<number, Corroboration>()
  const messages = (humanMessages ?? []).filter(
    (m) => m && typeof m.text === 'string' && m.text.trim() && !isAutomatedHumanText(m.text),
  )

  for (const fact of facts ?? []) {
    const factNeg = hasNegationPolarity(fact.content)
    const factTokens = extractTokens(fact.content)
    const days = new Set<string>()
    let mentions = 0
    let firstMentionedAt: number | undefined
    let lastMentionedAt: number | undefined

    for (const msg of messages) {
      if (hasNegationPolarity(msg.text) !== factNeg) continue
      const msgTokens = extractTokens(msg.text)
      const overlap = tokenOverlapScore(msgTokens, factTokens)
      const matched = overlap.matchedStems + overlap.matchedBigrams
      if (!(matched >= 2 || overlap.distinctiveHits >= 1)) continue

      mentions += 1
      days.add(dayKeyForMessage(msg))
      const ts = typeof msg.ts === 'number' && Number.isFinite(msg.ts) ? msg.ts : Date.now()
      if (firstMentionedAt === undefined || ts < firstMentionedAt) firstMentionedAt = ts
      if (lastMentionedAt === undefined || ts > lastMentionedAt) lastMentionedAt = ts
    }

    const corr = {
      mentions,
      distinctDays: days.size,
      firstMentionedAt,
      lastMentionedAt,
    }
    out.set(fact.id, corr)
    // Compatibility: allow both Map.get(id) and bracket lookup by fact id.
    try {
      Object.defineProperty(out, String(fact.id), {
        value: corr,
        enumerable: true,
        configurable: true,
      })
    } catch {
      /* ignore */
    }
  }
  return out
}

// ── Core memory pressure ────────────────────────────────────────────

interface PressureInfo {
  target: 'user' | 'memory'
  usedChars: number
  limitChars: number
  ratio: number
}

function pressureForTarget(dir: string, target: 'user' | 'memory'): PressureInfo {
  const usedChars = totalCharsForTarget(dir, target)
  const limitChars = charLimitFor(target)
  const ratio = limitChars > 0 ? usedChars / limitChars : 0
  return { target, usedChars, limitChars, ratio }
}

function corePressures(dir: string): PressureInfo[] {
  return [pressureForTarget(dir, 'user'), pressureForTarget(dir, 'memory')]
}

// ── Lexical helpers ─────────────────────────────────────────────────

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

function lexicalJaccard(a: string, b: string): number {
  return jaccard(tokenSetOf(a), tokenSetOf(b))
}

// ── DB helpers ──────────────────────────────────────────────────────

function getLastRunAt(dir: string): number | null {
  const db = openMemoryDb(dir)
  if (!db) return null
  try {
    const row = db
      .prepare('SELECT MAX(started_at) AS last FROM consolidation_runs')
      .get() as { last?: number | null } | undefined
    const v = row?.last
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null
  } catch {
    return null
  }
}

function insertConsolidationRun(
  dir: string,
  run: {
    trigger: string
    status: string
    startedAt: number
    finishedAt: number
    summary: string
    stats: Record<string, unknown>
    usedLlm: boolean
  },
): void {
  const db = openMemoryDb(dir)
  if (!db) return
  try {
    db.prepare(
      `INSERT INTO consolidation_runs (trigger, status, started_at, finished_at, summary, stats_json, used_llm)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      run.trigger,
      run.status,
      run.startedAt,
      run.finishedAt,
      run.summary,
      JSON.stringify(run.stats),
      run.usedLlm ? 1 : 0,
    )
  } catch {
    /* best-effort */
  }
}

function appendConsolidationLog(dir: string, line: string): void {
  try {
    mkdirSync(dir, { recursive: true })
    const file = join(dir, CONSOLIDATION_LOG_FILE)
    const existing = existsSync(file) ? readFileSync(file, 'utf8') : ''
    const lines = existing
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
    lines.push(line)
    const capped = lines.slice(-MAX_CONSOLIDATION_LOG_ENTRIES)
    writeFileSync(file, capped.join('\n') + '\n', 'utf8')
  } catch {
    /* best-effort */
  }
}

function existingSuggestionKeys(dir: string): Set<string> {
  const out = new Set<string>()
  const db = openMemoryDb(dir)
  if (!db) return out
  try {
    const rows = db
      .prepare("SELECT dedupe_key FROM memory_suggestions WHERE status IN ('pending', 'accepted')")
      .all() as Array<{ dedupe_key: string }>
    for (const row of rows) out.add(row.dedupe_key)
  } catch {
    /* ignore */
  }
  return out
}

interface SuggestionDraft {
  kind: string
  title: string
  summary: string
  payload: Record<string, unknown>
  dedupeKey: string
  score: number
  cooldownTexts: string[]
}

function isSuggestionBlockedByTombstone(dir: string, draft: SuggestionDraft): boolean {
  const candidates = [draft.dedupeKey, draft.summary, draft.title, ...draft.cooldownTexts]
  for (const text of candidates) {
    if (!text) continue
    try {
      if (isTombstoned(dir, text).blocked) return true
    } catch {
      /* ignore */
    }
  }
  return false
}

function insertSuggestion(
  dir: string,
  draft: SuggestionDraft,
  existingKeys: Set<string>,
  nowMs: number,
): MemorySuggestion | null {
  if (existingKeys.has(draft.dedupeKey)) return null
  if (isSuggestionBlockedByTombstone(dir, draft)) return null
  const db = openMemoryDb(dir)
  if (!db) return null
  try {
    const res = db
      .prepare(
        `INSERT INTO memory_suggestions
          (kind, status, title, summary, payload_json, dedupe_key, score, created_at, resolved_at)
         VALUES (?, 'pending', ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        draft.kind,
        draft.title,
        draft.summary,
        JSON.stringify(draft.payload),
        draft.dedupeKey,
        draft.score,
        nowMs,
      )
    const id = Number(res.lastInsertRowid)
    existingKeys.add(draft.dedupeKey)
    return {
      id,
      kind: draft.kind,
      status: 'pending',
      title: draft.title,
      summary: draft.summary,
      payload: draft.payload,
      dedupeKey: draft.dedupeKey,
      score: draft.score,
      createdAt: nowMs,
      resolvedAt: null,
    }
  } catch {
    return null
  }
}

// ── LLM extraction (bounded, inferred-only) ─────────────────────────

interface ExtractedFactItem {
  content: string
  category?: string
  entities?: string[]
  keywords?: string[]
}

function parseExtractedFacts(raw: string): ExtractedFactItem[] {
  if (!raw || !raw.trim()) return []
  let body = raw.trim()
  const fence = body.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) body = fence[1].trim()
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    const start = body.indexOf('[')
    const end = body.lastIndexOf(']')
    if (start === -1 || end <= start) return []
    try {
      parsed = JSON.parse(body.slice(start, end + 1))
    } catch {
      return []
    }
  }
  let arr: unknown
  if (Array.isArray(parsed)) arr = parsed
  else if (parsed && typeof parsed === 'object') {
    const rec = parsed as Record<string, unknown>
    arr = Array.isArray(rec.facts) ? rec.facts : Array.isArray(rec.items) ? rec.items : []
  } else arr = []
  if (!Array.isArray(arr)) return []
  const out: ExtractedFactItem[] = []
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    if (typeof rec.content !== 'string' || !rec.content.trim()) continue
    const entities = Array.isArray(rec.entities)
      ? rec.entities.filter((v): v is string => typeof v === 'string')
      : undefined
    const keywords = Array.isArray(rec.keywords)
      ? rec.keywords.filter((v): v is string => typeof v === 'string')
      : undefined
    out.push({
      content: rec.content.trim(),
      category: typeof rec.category === 'string' ? rec.category : undefined,
      entities,
      keywords,
    })
  }
  return out
}

const VALID_CATEGORIES = new Set<FactCategory>(['user_pref', 'project', 'tool', 'general'])

function normalizeCategory(value: unknown): FactCategory {
  return typeof value === 'string' && VALID_CATEGORIES.has(value as FactCategory)
    ? (value as FactCategory)
    : 'general'
}

async function extractInferredFacts(
  dir: string,
  botId: string,
  messages: RecentHumanMessage[],
  completeOnce: CompleteOnceFn,
  usedLlmFlag: { used: boolean },
): Promise<number> {
  const recent = messages.slice(-25)
  const header = `Bot: ${botId}\nHuman messages (newest last):\n`
  let budget = Math.max(1, 6000 - header.length)
  const picked: string[] = []
  for (let i = recent.length - 1; i >= 0 && budget > 0; i--) {
    const line = `- ${recent[i].text.replace(/\s+/g, ' ').trim()}`
    if (!line || line === '- ') continue
    const clipped = line.length > budget ? line.slice(0, budget) : line
    picked.push(clipped)
    budget -= clipped.length + 1
  }
  picked.reverse()
  if (picked.length === 0) return 0

  const system =
    'You extract concise durable facts from the human user messages of one assistant conversation. ' +
    'Return ONLY a JSON array of objects: [{"content":"...","category":"user_pref|project|tool|general","entities":["..."],"keywords":["..."]}]. ' +
    'Facts must be durable preferences, projects, tools or general conventions — never transient task progress. ' +
    'If nothing is worth saving, return [].'
  const user = `${header}${picked.join('\n')}`.slice(0, 6000)

  usedLlmFlag.used = true
  let res: ConsolidationCompleteOnceResult | string | null | undefined
  try {
    res = (await completeOnce({ system, user, botId })) as ConsolidationCompleteOnceResult | string | null | undefined
  } catch {
    return 0
  }
  if (!res) return 0
  if (typeof res === 'string') {
    // Accept a raw text response as well as the host's {ok,text|value} envelope.
  } else if (res.ok === false) {
    return 0
  }
  const text =
    typeof res === 'string'
      ? res
      : typeof res.text === 'string'
        ? res.text
        : typeof res.value === 'string'
          ? res.value
          : ''
  const items = parseExtractedFacts(text)
  let added = 0
  for (const item of items) {
    const content = item.content.trim()
    if (!content) continue
    if (!scanMemoryContent(content).ok) continue
    if (isTombstoned(dir, content).blocked) continue
    const r = addFact(dir, {
      content,
      category: normalizeCategory(item.category),
      entities: item.entities,
      keywords: item.keywords,
      origin: 'inferred',
    })
    if (r.ok && r.added) added++
  }
  return added
}

// ── Main consolidation cycle ────────────────────────────────────────────────

export async function runConsolidationCycle(opts: RunConsolidationCycleOpts): Promise<ConsolidationCycleResult> {
  const nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now()
  const botId = resolveConsolidationBotId(opts.dataRoot, opts.botId)
  const dir = resolveConsolidationMemoryDir(opts.dataRoot, botId)
  const sessionRoot = sessionRootForBot(opts.dataRoot, botId)
  mkdirSync(dir, { recursive: true })

  const lastRunAt = getLastRunAt(dir)
  const windowStart = nowMs - CORROBORATION_WINDOW_DAYS * DAY_MS
  const recentHumanMessages = readRecentHumanMessages(sessionRoot, {
    sinceMs: windowStart,
    maxMessages: 500,
  })
  const newHumanMessages =
    lastRunAt === null
      ? recentHumanMessages
      : recentHumanMessages.filter((m) => (m.ts ?? 0) > lastRunAt)

  const activeBefore = listFacts(dir, { status: 'active', limit: 500 })
  const pressuresBefore = corePressures(dir)
  const pressuredBefore = pressuresBefore.some((p) => p.ratio >= CORE_PRESSURE_RATIO)

  // Zero-LLM noop fast path: nothing new to read, no facts, no pressure.
  if (newHumanMessages.length === 0 && activeBefore.length === 0 && !pressuredBefore) {
    const stats = {
      newMessages: 0,
      activeFacts: 0,
      extracted: 0,
      promoted: 0,
      merged: 0,
      suggestionsCreated: 0,
      usedLlm: false,
    }
    const summary = 'noop: no new human messages, no active facts, no core pressure'
    insertConsolidationRun(dir, {
      trigger: opts.trigger,
      status: 'noop',
      startedAt: nowMs,
      finishedAt: nowMs,
      summary,
      stats,
      usedLlm: false,
    })
    return {
      ok: true,
      botId,
      trigger: opts.trigger,
      status: 'noop',
      usedLlm: false,
      extracted: 0,
      promoted: 0,
      merged: 0,
      suggestionsCreated: 0,
      suggestionCount: 0,
      stats,
    }
  }

  // Optional bounded LLM extraction — inferred facts only, never core memory.
  const usedLlmFlag = { used: false }
  let extracted = 0
  if (newHumanMessages.length > 0 && typeof opts.completeOnce === 'function') {
    extracted = await extractInferredFacts(
      dir,
      botId,
      newHumanMessages,
      opts.completeOnce,
      usedLlmFlag,
    )
  }

  let activeFacts = listFacts(dir, { status: 'active', limit: 500 })
  const corroboration = corroborateFromTranscripts(activeFacts, recentHumanMessages)
  const scores = new Map<number, number>()
  for (const fact of activeFacts) {
    scores.set(fact.id, scoreFactForConsolidation(fact, corroboration.get(fact.id), nowMs))
  }

  // Auto-apply: high-confidence promotion of said/confirmed facts to core memory.
  let promoted = 0
  const pressureNow = corePressures(dir)
  const pressureByTarget = new Map(pressureNow.map((p) => [p.target, p]))
  for (const fact of activeFacts) {
    if (fact.origin !== 'said' && fact.origin !== 'confirmed') continue
    const score = scores.get(fact.id) ?? 0
    const corr = corroboration.get(fact.id) ?? { mentions: 0, distinctDays: 0 }
    const meetsEvidence =
      corr.distinctDays >= 2 ||
      corr.mentions >= 3 ||
      (fact.retrievalCount >= 3 && fact.helpfulCount >= 1)
    if (score < PROMOTE_MIN_SCORE || !meetsEvidence) continue

    const target = fact.category === 'user_pref' ? 'user' : 'memory'
    const p = pressureByTarget.get(target)
    if (!p || p.ratio >= CORE_PRESSURE_RATIO) continue
    if (isTombstoned(dir, fact.content).blocked) continue
    if (!scanMemoryContent(fact.content).ok) continue

    const strippedEntries = listCoreEntries(dir, target)
    if (strippedEntries.has(fact.content.trim())) continue
    if (strippedEntries.has(stripMetadata(fact.content).trim())) continue

    const res = addMemoryEntry(dir, target, fact.content, {
      metadata: { created: new Date(nowMs).toISOString() },
    })
    if (res.ok && res.added) {
      promoted++
      pressureByTarget.set(target, pressureForTarget(dir, target))
    }
  }

  // Auto-apply: safe lossless duplicate merge (same polarity, Jaccard >= 0.85).
  let merged = 0
  {
    const facts = listFacts(dir, { status: 'active', limit: 500 })
    const mergedIds = new Set<number>()
    for (let i = 0; i < facts.length; i++) {
      const a = facts[i]
      if (mergedIds.has(a.id)) continue
      for (let j = i + 1; j < facts.length; j++) {
        const b = facts[j]
        if (mergedIds.has(b.id)) continue
        const sim = lexicalJaccard(a.content, b.content)
        if (sim < 0.85) continue
        if (hasNegationPolarity(a.content) !== hasNegationPolarity(b.content)) continue
        const keep = b.updatedAt > a.updatedAt || (b.updatedAt === a.updatedAt && b.id > a.id) ? b : a
        const drop = keep.id === a.id ? b : a
        const r = mergeFacts(dir, keep.id, [drop.id], { acceptLoss: false })
        if (r.ok) {
          merged++
          mergedIds.add(drop.id)
        }
      }
    }
  }

  // Reload active facts + corroboration for Option A suggestions.
  activeFacts = listFacts(dir, { status: 'active', limit: 500 })
  const corrAfter = corroborateFromTranscripts(activeFacts, recentHumanMessages)
  const scoreAfter = new Map<number, number>()
  for (const fact of activeFacts) {
    scoreAfter.set(fact.id, scoreFactForConsolidation(fact, corrAfter.get(fact.id), nowMs))
  }

  const existingKeys = existingSuggestionKeys(dir)
  let suggestionsCreated = 0
  const tryInsert = (draft: SuggestionDraft): void => {
    const inserted = insertSuggestion(dir, draft, existingKeys, nowMs)
    if (inserted) suggestionsCreated++
  }

  // confirm_inferred
  for (const fact of activeFacts) {
    if (fact.origin !== 'inferred') continue
    const corr = corrAfter.get(fact.id) ?? { mentions: 0, distinctDays: 0 }
    const score = scoreAfter.get(fact.id) ?? 0
    if (!(corr.distinctDays >= 2 || fact.retrievalCount >= 2 || score >= 0.55)) continue
    tryInsert({
      kind: 'confirm_inferred',
      title: 'Confirm inferred fact',
      summary: `Confirm inferred fact: ${fact.content}`,
      payload: {
        factId: fact.id,
        content: fact.content,
        score,
        mentions: corr.mentions,
        distinctDays: corr.distinctDays,
      },
      dedupeKey: `confirm_inferred:${fact.id}`,
      score,
      cooldownTexts: [fact.content],
    })
  }

  // resolve_conflict
  let conflicts: FactConflict[] = []
  try {
    conflicts = detectFactConflicts(dir)
  } catch {
    conflicts = []
  }
  for (const c of conflicts) {
    const pairKey = [c.factA.id, c.factB.id].sort((x, y) => x - y).join('-')
    const maxScore = Math.max(
      scoreAfter.get(c.factA.id) ?? 0,
      scoreAfter.get(c.factB.id) ?? 0,
    )
    tryInsert({
      kind: 'resolve_conflict',
      title: 'Resolve fact conflict',
      summary: `Resolve conflict (${c.reason}): "${c.factA.content}" vs "${c.factB.content}"`,
      payload: {
        factAId: c.factA.id,
        factBId: c.factB.id,
        factAContent: c.factA.content,
        factBContent: c.factB.content,
        reason: c.reason,
        detail: c.detail,
      },
      dedupeKey: `resolve_conflict:${pairKey}`,
      score: maxScore,
      cooldownTexts: [],
    })
  }

  // merge_duplicate (0.55 <= Jaccard < 0.85, or merged-blocked high similarity pairs)
  for (let i = 0; i < activeFacts.length; i++) {
    const a = activeFacts[i]
    for (let j = i + 1; j < activeFacts.length; j++) {
      const b = activeFacts[j]
      if (hasNegationPolarity(a.content) !== hasNegationPolarity(b.content)) continue
      const sim = lexicalJaccard(a.content, b.content)
      if (sim < 0.55) continue
      tryInsert({
        kind: 'merge_duplicate',
        title: 'Merge duplicate facts',
        summary: `Merge duplicate facts (${Math.round(sim * 100)}% similar): "${a.content}" / "${b.content}"`,
        payload: {
          factAId: a.id,
          factBId: b.id,
          factAContent: a.content,
          factBContent: b.content,
          similarity: sim,
          content: `${a.content}\n${b.content}`,
        },
        dedupeKey: `merge_duplicate:${a.id}:${b.id}`,
        score: sim,
        cooldownTexts: [],
      })
    }
  }

  // prune_stale
  for (const fact of activeFacts) {
    const corr = corrAfter.get(fact.id) ?? { mentions: 0, distinctDays: 0 }
    const score = scoreAfter.get(fact.id) ?? 0
    const ageDays = Math.max(0, (nowMs - (fact.updatedAt ?? nowMs)) / DAY_MS)
    if (ageDays < STALE_AGE_DAYS) continue
    if (corr.mentions !== 0 || fact.retrievalCount !== 0) continue
    if (!(fact.unhelpfulCount > fact.helpfulCount || score < 0.22)) continue
    tryInsert({
      kind: 'prune_stale',
      title: 'Prune stale fact',
      summary: `Prune stale fact: ${fact.content}`,
      payload: {
        factId: fact.id,
        content: fact.content,
        ageDays,
        score,
      },
      dedupeKey: `prune_stale:${fact.id}`,
      score,
      cooldownTexts: [fact.content],
    })
  }

  // memory_pressure
  const pressuresAfter = corePressures(dir)
  for (const p of pressuresAfter) {
    if (p.ratio < CORE_PRESSURE_RATIO) continue
    tryInsert({
      kind: 'memory_pressure',
      title: `Memory pressure: ${p.target}`,
      summary: `Memory pressure on ${p.target}: ${p.usedChars}/${p.limitChars} chars (${Math.round(p.ratio * 100)}%)`,
      payload: {
        target: p.target,
        usedChars: p.usedChars,
        limitChars: p.limitChars,
        ratio: p.ratio,
      },
      dedupeKey: `memory_pressure:${p.target}`,
      score: Math.min(1, p.ratio),
      cooldownTexts: [],
    })
  }

  const pendingCount = countPendingSuggestions(dir)
  const stats = {
    newMessages: newHumanMessages.length,
    activeFacts: activeFacts.length,
    extracted,
    promoted,
    merged,
    suggestionsCreated,
    pendingSuggestions: pendingCount,
    usedLlm: usedLlmFlag.used,
  }
  const summaryParts = [
    `new=${newHumanMessages.length}`,
    `extracted=${extracted}`,
    `promoted=${promoted}`,
    `merged=${merged}`,
    `suggestions=${suggestionsCreated}`,
  ]
  const summary = summaryParts.join(' ')
  insertConsolidationRun(dir, {
    trigger: opts.trigger,
    status: 'ok',
    startedAt: nowMs,
    finishedAt: nowMs,
    summary,
    stats,
    usedLlm: usedLlmFlag.used,
  })

  const mutated = promoted > 0 || merged > 0 || extracted > 0 || suggestionsCreated > 0
  if (opts.trigger === 'manual' || mutated || usedLlmFlag.used) {
    const line = `- ${new Date(nowMs).toISOString()} [${opts.trigger}] ok: ${summary}`
    appendConsolidationLog(dir, line)
  }

  return {
    ok: true,
    botId,
    trigger: opts.trigger,
    status: 'ok',
    usedLlm: usedLlmFlag.used,
    extracted,
    promoted,
    merged,
    suggestionsCreated,
    suggestionCount: pendingCount,
    stats,
  }
}

function listCoreEntries(dir: string, target: 'user' | 'memory'): Set<string> {
  const file = join(dir, target === 'user' ? 'USER.md' : 'MEMORY.md')
  if (!existsSync(file)) return new Set()
  try {
    return new Set(
      parseEntries(readFileSync(file, 'utf8')).map((e) => stripMetadata(e).trim()),
    )
  } catch {
    return new Set()
  }
}

function countPendingSuggestions(dir: string): number {
  const db = openMemoryDb(dir)
  if (!db) return 0
  try {
    const row = db
      .prepare("SELECT COUNT(*) AS n FROM memory_suggestions WHERE status = 'pending'")
      .get() as { n: number } | undefined
    return Number(row?.n ?? 0)
  } catch {
    return 0
  }
}

// ── Suggestion management ───────────────────────────────────────────

interface RawSuggestionRow {
  id: number
  kind: string
  status: string
  title: string
  summary: string
  payload_json: string
  dedupe_key: string
  score: number
  created_at: number
  resolved_at: number | null
}

function rowToSuggestion(row: RawSuggestionRow): MemorySuggestion {
  let payload: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(row.payload_json)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>
    }
  } catch {
    payload = {}
  }
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    title: row.title,
    summary: row.summary,
    payload,
    dedupeKey: row.dedupe_key,
    score: row.score,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at ?? null,
  }
}

export function listMemorySuggestions(
  dataDir: string,
  status: 'pending' | 'all' = 'pending',
): MemorySuggestion[] {
  const db = openMemoryDb(dataDir)
  if (!db) return []
  try {
    const rows = (
      status === 'all'
        ? db.prepare('SELECT * FROM memory_suggestions ORDER BY created_at DESC, id DESC').all()
        : db
            .prepare(
              "SELECT * FROM memory_suggestions WHERE status = 'pending' ORDER BY created_at DESC, id DESC",
            )
            .all()
    ) as RawSuggestionRow[]
    return rows.map(rowToSuggestion)
  } catch {
    return []
  }
}

export interface ResolveSuggestionOpts {
  editedContent?: string
  keepFactId?: number
}

export interface ResolveSuggestionResult {
  ok: boolean
  reason?: string
  suggestion?: MemorySuggestion
  applied?: string
  details?: Record<string, unknown>
}

export function resolveMemorySuggestion(
  dataDir: string,
  suggestionId: number,
  decision: 'accept' | 'dismiss',
  opts?: ResolveSuggestionOpts,
): ResolveSuggestionResult {
  const db = openMemoryDb(dataDir)
  if (!db) return { ok: false, reason: 'database_unavailable' }
  let row: RawSuggestionRow | undefined
  try {
    row = db.prepare('SELECT * FROM memory_suggestions WHERE id = ?').get(suggestionId) as
      | RawSuggestionRow
      | undefined
  } catch {
    return { ok: false, reason: 'error' }
  }
  if (!row) return { ok: false, reason: 'not_found' }
  if (row.status !== 'pending') {
    return { ok: false, reason: `already_${row.status}`, suggestion: rowToSuggestion(row) }
  }
  const suggestion = rowToSuggestion(row)
  const now = Date.now()

  if (decision === 'dismiss') {
    try {
      db.prepare(
        "UPDATE memory_suggestions SET status = 'dismissed', resolved_at = ? WHERE id = ?",
      ).run(now, suggestionId)
    } catch {
      return { ok: false, reason: 'error' }
    }
    recordTombstone(dataDir, suggestion.dedupeKey, 'rejected_suggestion', REJECTION_COOLDOWN_DAYS)
    if (suggestion.summary) {
      recordTombstone(dataDir, suggestion.summary, 'rejected_suggestion', REJECTION_COOLDOWN_DAYS)
    }
    const payloadContent = suggestion.payload?.content
    if (typeof payloadContent === 'string' && payloadContent.trim()) {
      recordTombstone(
        dataDir,
        payloadContent,
        'rejected_suggestion',
        REJECTION_COOLDOWN_DAYS,
      )
    }
    return {
      ok: true,
      suggestion: { ...suggestion, status: 'dismissed', resolvedAt: now },
      applied: 'dismissed',
    }
  }

  if (decision !== 'accept') return { ok: false, reason: 'invalid_decision' }

  const payload = suggestion.payload ?? {}
  const edited =
    typeof opts?.editedContent === 'string' && opts.editedContent.trim()
      ? opts.editedContent.trim()
      : undefined
  const details: Record<string, unknown> = {}

  try {
    switch (suggestion.kind) {
      case 'confirm_inferred': {
        const factId = Number(payload.factId)
        if (!Number.isInteger(factId)) return { ok: false, reason: 'invalid_payload' }
        if (edited) {
          const corr = correctFact(dataDir, factId, { content: edited })
          if (!corr.ok) return { ok: false, reason: corr.reason ?? 'correct_failed' }
        }
        const rated = rateFact(dataDir, factId, 'confirmed')
        if (!rated.ok) return { ok: false, reason: rated.reason ?? 'rate_failed' }
        details.factId = factId
        break
      }
      case 'resolve_conflict': {
        const factAId = Number(payload.factAId)
        const factBId = Number(payload.factBId)
        if (!Number.isInteger(factAId) || !Number.isInteger(factBId)) {
          return { ok: false, reason: 'invalid_payload' }
        }
        const requestedKeep =
          typeof opts?.keepFactId === 'number' && Number.isInteger(opts.keepFactId)
            ? opts.keepFactId
            : factBId
        const keepId = requestedKeep === factAId ? factAId : factBId
        const otherId = keepId === factAId ? factBId : factAId
        if (edited) {
          const corr = correctFact(dataDir, keepId, { content: edited })
          if (!corr.ok) return { ok: false, reason: corr.reason ?? 'correct_failed' }
        }
        const ended = endFact(dataDir, otherId)
        if (!ended.ok) return { ok: false, reason: ended.reason ?? 'end_failed' }
        details.keptFactId = keepId
        details.endedFactId = otherId
        break
      }
      case 'prune_stale': {
        const factId = Number(payload.factId)
        if (!Number.isInteger(factId)) return { ok: false, reason: 'invalid_payload' }
        const ended = endFact(dataDir, factId)
        if (!ended.ok) return { ok: false, reason: ended.reason ?? 'end_failed' }
        details.factId = factId
        break
      }
      case 'merge_duplicate': {
        const factAId = Number(payload.factAId)
        const factBId = Number(payload.factBId)
        if (!Number.isInteger(factAId) || !Number.isInteger(factBId)) {
          return { ok: false, reason: 'invalid_payload' }
        }
        let keepId =
          typeof opts?.keepFactId === 'number' && Number.isInteger(opts.keepFactId)
            ? opts.keepFactId
            : factBId
        if (keepId !== factAId && keepId !== factBId) keepId = factBId
        const dropId = keepId === factAId ? factBId : factAId
        const mergedRes = mergeFacts(dataDir, keepId, [dropId], { acceptLoss: true })
        if (!mergedRes.ok) return { ok: false, reason: mergedRes.reason ?? 'merge_failed' }
        if (edited) {
          const corr = correctFact(dataDir, keepId, { content: edited })
          if (!corr.ok) return { ok: false, reason: corr.reason ?? 'correct_failed' }
        }
        details.keptFactId = keepId
        details.dropId = dropId
        break
      }
      case 'promote_core': {
        const factId = Number(payload.factId)
        const fact = Number.isInteger(factId) ? getFact(dataDir, factId) : null
        const targetRaw = String(payload.target ?? '')
        const target: 'user' | 'memory' =
          targetRaw === 'user' || targetRaw === 'memory'
            ? targetRaw
            : fact?.category === 'user_pref'
              ? 'user'
              : 'memory'
        const content = edited ?? (typeof payload.content === 'string' ? payload.content : fact?.content)
        if (!content || !content.trim()) return { ok: false, reason: 'invalid_payload' }
        if (!scanMemoryContent(content).ok) return { ok: false, reason: 'unsafe' }
        const res = addMemoryEntry(dataDir, target, content, {
          metadata: { created: new Date(now).toISOString() },
        })
        if (!res.ok) return { ok: false, reason: res.reason ?? 'add_failed' }
        details.target = target
        details.added = res.added === true
        break
      }
      case 'memory_pressure': {
        const targetRaw = String(payload.target ?? '')
        const target = targetRaw === 'user' ? 'user' : 'memory'
        if (edited) {
          const entries = parseEntries(edited)
          const file = join(dataDir, target === 'user' ? 'USER.md' : 'MEMORY.md')
          mkdirSync(dataDir, { recursive: true })
          writeFileSync(file, entries.join('\n§\n'), 'utf8')
          details.trimmed = true
        }
        details.acknowledged = true
        break
      }
      default:
        return { ok: false, reason: 'unknown_kind' }
    }
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    }
  }

  try {
    db.prepare("UPDATE memory_suggestions SET status = 'accepted', resolved_at = ? WHERE id = ?").run(
      now,
      suggestionId,
    )
  } catch {
    return { ok: false, reason: 'error' }
  }
  return {
    ok: true,
    suggestion: { ...suggestion, status: 'accepted', resolvedAt: now },
    applied: suggestion.kind,
    details,
  }
}

// ── Status ──────────────────────────────────────────────────────────

export interface ConsolidationRunRow {
  id: number
  trigger: string
  status: string
  startedAt: number
  finishedAt: number
  summary: string
  stats: Record<string, unknown>
  usedLlm: boolean
}

function listConsolidationRuns(dir: string, limit: number): ConsolidationRunRow[] {
  const db = openMemoryDb(dir)
  if (!db) return []
  try {
    const rows = db
      .prepare('SELECT * FROM consolidation_runs ORDER BY started_at DESC, id DESC LIMIT ?')
      .all(limit) as Array<{
      id: number
      trigger: string
      status: string
      started_at: number
      finished_at: number
      summary: string
      stats_json: string
      used_llm: number
    }>
    return rows.map((r) => {
      let stats: Record<string, unknown> = {}
      try {
        const p: unknown = JSON.parse(r.stats_json)
        if (p && typeof p === 'object' && !Array.isArray(p)) stats = p as Record<string, unknown>
      } catch {
        stats = {}
      }
      return {
        id: r.id,
        trigger: r.trigger,
        status: r.status,
        startedAt: r.started_at,
        finishedAt: r.finished_at,
        summary: r.summary,
        stats,
        usedLlm: Number(r.used_llm) !== 0,
      }
    })
  } catch {
    return []
  }
}

export function getConsolidationStatus(dataRoot: string, botId?: string | null): Record<string, unknown> {
  const safe = resolveConsolidationBotId(dataRoot, botId)
  const dir = resolveConsolidationMemoryDir(dataRoot, safe)
  const runs = listConsolidationRuns(dir, 20)
  const suggestions = listMemorySuggestions(dir, 'pending')
  let consolidationLogTail = ''
  try {
    const file = join(dir, CONSOLIDATION_LOG_FILE)
    if (existsSync(file)) {
      const lines = readFileSync(file, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
      consolidationLogTail = lines.slice(-10).join('\n')
    }
  } catch {
    consolidationLogTail = ''
  }
  let stats: unknown = {
    active: 0,
    ended: 0,
    merged: 0,
    entities: 0,
    tombstones: 0,
    byOrigin: {},
    byCategory: {},
  }
  try {
    stats = getFactStats(dir)
  } catch {
    /* keep empty */
  }
  return {
    botId: safe,
    schedule: { dailyAt: '03:00', enabled: true },
    lastRun: runs[0] ?? null,
    recentRuns: runs.slice(0, 10),
    pendingSuggestions: suggestions,
    pendingSuggestionCount: suggestions.length,
    consolidationLogTail,
    stats,
  }
}

// Keep searchFacts referenced so tree-shaking / future prompt helpers stay local.
export function searchConsolidationFacts(dir: string, query: string, limit = 10) {
  return searchFacts(dir, query, { limit })
}
