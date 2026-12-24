// Host memory extension: native memory tools + policy appendix + learn hooks.
// Host-owned port of the legacy memory pack extension.js.

import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { scanMemoryContent } from './contentScanner'
import {
  stripMetadata,
  addMemoryEntry,
  removeMemoryEntry,
  replaceMemoryEntry,
  findEntriesBySubstring,
  listMemoryEntries,
  setMemoryIndexReconciler,
  memoryDirForBot,
  sessionRootForBot,
  resolveBotId,
} from './memoryStore'
import { upsertMemory, deleteMemory, searchMemories } from './memoryIndex'
import { searchSessions } from './sessionIndex'
import { setMemoryDatabase } from './memoryDb'
import { buildMemoryPolicyAppendix } from './memoryPolicy'
import { composeMemorySystemPrompt } from './recallGate'
import {
  addFact,
  correctFact,
  endFact,
  forgetFact,
  getFact,
  getFactHistory,
  listFacts,
  mergeFacts,
  rateFact,
  searchFacts,
  type FactCategory,
  type FactOrigin,
} from './factStore'
import { onUserMessage, onAssistantTurnEnd, runEndLearn, type LearnDeps } from './memoryLearn'
import { enqueueLlmCall, isBusyAfterRetry } from './llmQueue'

export const MEMORY_TOOL_NAMES = [
  'memory',
  'memory_search',
  'session_search',
  'fact_store',
  'fact_feedback',
] as const

const VALID_TARGETS = ['user', 'memory', 'failure']

function isValidTarget(t: unknown): t is string {
  return typeof t === 'string' && VALID_TARGETS.includes(t)
}

// ── Result envelopes ───────────────────────────────────────────────

export interface ToolTextResult {
  content: { type: 'text'; text: string }[]
  details: Record<string, unknown>
}

function textOk(text: string): ToolTextResult {
  return { content: [{ type: 'text', text }], details: {} }
}

function textErr(text: string): ToolTextResult {
  return { content: [{ type: 'text', text: `Error: ${text}` }], details: { error: text } }
}

function buildContentWithMeta(body: string, category?: string, failureReason?: string): string {
  const parts = [body]
  if (category) parts.push(`Category: ${category}`)
  if (failureReason) parts.push(`Failure reason: ${failureReason}`)
  return parts.join('\n')
}

function escapeMd(s: string): string {
  return s.replace(/([*_`\[\]()])/g, '\\$1')
}

// ── Params (plain JSON Schema; the agent runtime validates it) ─────

const MEMORY_PARAMS = {
  type: 'object',
  properties: {
    action: { anyOf: [{ const: 'add' }, { const: 'replace' }, { const: 'remove' }] },
    target: {
      anyOf: [{ const: 'memory' }, { const: 'user' }, { const: 'failure' }],
      description: 'Memory scope. Use failure for failures, corrections, insights, and tool quirks.',
    },
    content: { type: 'string', description: 'Entry content to save.' },
    old_text: { type: 'string', description: 'Substring identifying the entry to replace or remove.' },
    category: { type: 'string', description: 'Category for failure memories.' },
    failure_reason: { type: 'string', description: 'Why a failure occurred.' },
  },
  required: ['action', 'target'],
}

const MEMORY_SEARCH_PARAMS = {
  type: 'object',
  properties: {
    query: { type: 'string', minLength: 1 },
    limit: { type: 'number', minimum: 1, maximum: 20, default: 10 },
    target: { anyOf: [{ const: 'memory' }, { const: 'user' }, { const: 'failure' }] },
    category: { type: 'string' },
  },
  required: ['query'],
}

const SESSION_SEARCH_PARAMS = {
  type: 'object',
  properties: {
    query: { type: 'string', minLength: 1 },
    limit: { type: 'number', minimum: 1, maximum: 20, default: 10 },
    role: { anyOf: [{ const: 'user' }, { const: 'assistant' }] },
    snippetChars: { type: 'number', minimum: 100, maximum: 4000 },
  },
  required: ['query'],
}

const FACT_STORE_PARAMS = {
  type: 'object',
  properties: {
    action: {
      anyOf: [
        { const: 'add' },
        { const: 'search' },
        { const: 'get' },
        { const: 'correct' },
        { const: 'end' },
        { const: 'forget' },
        { const: 'merge' },
        { const: 'rate' },
        { const: 'list' },
        { const: 'history' },
      ],
    },
    content: { type: 'string' },
    category: {
      anyOf: [
        { const: 'user_pref' },
        { const: 'project' },
        { const: 'tool' },
        { const: 'general' },
      ],
    },
    origin: {
      anyOf: [
        { const: 'said' },
        { const: 'confirmed' },
        { const: 'inferred' },
        { const: 'unknown' },
      ],
    },
    entities: { type: 'array', items: { type: 'string' } },
    keywords: { type: 'array', items: { type: 'string' } },
    fact_id: { type: 'number' },
    keep_id: { type: 'number' },
    from_ids: { type: 'array', items: { type: 'number' } },
    accept_loss: { type: 'boolean' },
    query: { type: 'string' },
    limit: { type: 'number', minimum: 1, maximum: 50, default: 10 },
    include_ended: { type: 'boolean' },
    rating: { anyOf: [{ const: 'helpful' }, { const: 'unhelpful' }, { const: 'confirmed' }] },
  },
  required: ['action'],
}

const FACT_FEEDBACK_PARAMS = {
  type: 'object',
  properties: {
    fact_id: { type: 'number' },
    fact_ids: { type: 'array', items: { type: 'number' } },
    rating: {
      anyOf: [
        { const: 'helpful' },
        { const: 'unhelpful' },
        { const: 'confirmed' },
      ],
    },
    action: {
      anyOf: [
        { const: 'helpful' },
        { const: 'unhelpful' },
        { const: 'confirmed' },
      ],
    },
  },
  required: ['rating'],
}

export interface MemoryToolParams {
  action?: 'add' | 'replace' | 'remove' | string
  target?: string
  content?: string
  old_text?: string
  category?: string
  failure_reason?: string
}

export interface MemorySearchParams {
  query: string
  limit?: number
  target?: string
  category?: string
}

export interface SessionSearchParams {
  query: string
  limit?: number
  role?: string
  snippetChars?: number
}

export interface FactStoreParams {
  action?: string
  content?: string
  category?: string
  origin?: string
  entities?: string[]
  keywords?: string[]
  fact_id?: number
  keep_id?: number
  from_ids?: number[]
  accept_loss?: boolean
  query?: string
  limit?: number
  include_ended?: boolean
  rating?: string
}

export interface FactFeedbackParams {
  fact_id?: number
  fact_ids?: number[]
  rating?: string
  action?: string
}

// ── memory tool ────────────────────────────────────────────────────

export async function executeMemory(params: MemoryToolParams, dataDir: string): Promise<ToolTextResult> {
  const { action, target } = params

  if (!isValidTarget(target)) {
    return textErr(`invalid target: ${String(target)}`)
  }

  if (!dataDir) {
    return textErr('FATIAO_DATA_ROOT is not set')
  }

  if (action === 'add') {
    const { content, category, failure_reason: failureReason } = params
    if (!content || !content.trim()) return textErr('content is required for add')
    const finalContent = buildContentWithMeta(content, category, failureReason)

    const scan = scanMemoryContent(finalContent)
    if (!scan.ok) {
      return textErr(scan.reason ?? 'content rejected')
    }

    try {
      const result = addMemoryEntry(dataDir, target, finalContent, {
        metadata: { created: new Date().toISOString() },
      })

      if (!result.ok) {
        const msg = result.message ?? `Failed to add memory entry: ${result.reason}`
        if (result.needsConsolidate) {
          return textErr(`${msg} Memory is full — consolidation needed.`)
        }
        return textErr(msg)
      }

      if (!result.added) {
        return textOk(result.message ?? 'Entry already exists (no duplicate added).')
      }

      const entry = result.entry ?? finalContent
      upsertMemory(dataDir, {
        target,
        content: entry,
        category,
      })

      const stripped = stripMetadata(entry)
      return textOk(
        `Memory entry added (target: ${target})\nPreview: ${escapeMd(stripped.slice(0, 200))}${stripped.length > 200 ? '…' : ''}`,
      )
    } catch (err) {
      return textErr(err instanceof Error ? err.message : String(err))
    }
  }

  if (action === 'replace') {
    const { old_text: oldText, content } = params
    if (!oldText || !oldText.trim()) return textErr('old_text is required for replace')
    if (!content || !content.trim()) return textErr('content is required for replace')

    const scan = scanMemoryContent(content)
    if (!scan.ok) {
      return textErr(scan.reason ?? 'content rejected')
    }

    try {
      const matches = findEntriesBySubstring(dataDir, target, oldText)
      if (matches.length === 0) {
        return textErr('Memory entry not found')
      }
      if (matches.length > 1) {
        return textErr(`ambiguous: ${matches.length} entries match old_text; use more specific text`)
      }

      const match = matches[0]
      const result = replaceMemoryEntry(dataDir, target, match.raw, content)
      if (result.replaced) {
        deleteMemory(dataDir, { target, content: match.raw })
        upsertMemory(dataDir, {
          target,
          content,
        })
        return textOk(`Memory entry replaced (target: ${target})`)
      }
      return textErr('Failed to replace memory entry')
    } catch (err) {
      return textErr(err instanceof Error ? err.message : String(err))
    }
  }

  if (action === 'remove') {
    const { old_text: oldText } = params
    if (!oldText || !oldText.trim()) return textErr('old_text is required for remove')

    try {
      const matches = findEntriesBySubstring(dataDir, target, oldText)
      if (matches.length === 0) {
        return textErr('Memory entry not found')
      }
      if (matches.length > 1) {
        return textErr(`ambiguous: ${matches.length} entries match old_text; use more specific text`)
      }

      const match = matches[0]
      const result = removeMemoryEntry(dataDir, target, match.raw)
      if (result.removed) {
        deleteMemory(dataDir, { target, content: match.raw })
        return textOk(`Memory entry removed (target: ${target})`)
      }
      return textErr('Failed to remove memory entry')
    } catch (err) {
      return textErr(err instanceof Error ? err.message : String(err))
    }
  }

  return textErr(`unknown action: ${String(action)}`)
}

// ── memory_search tool ─────────────────────────────────────────────

function simpleScore(query: string, text: string): number {
  const q = query.toLowerCase()
  const t = text.toLowerCase()
  if (t.includes(q)) return 1.0
  const words = q.split(/\s+/).filter(Boolean)
  if (words.length === 0) return 0
  const hits = words.filter((w) => t.includes(w)).length
  return hits / words.length
}

export async function executeMemorySearch(params: MemorySearchParams, dataDir: string): Promise<ToolTextResult> {
  if (!dataDir) return textErr('FATIAO_DATA_ROOT is not set')

  const limit = params.limit ?? 10

  // Core Markdown/FTS hits.
  let coreLines: string[] = []
  let coreCount = 0
  const seenContent = new Set<string>()
  const ftsResult = searchMemories(dataDir, {
    query: params.query,
    target: params.target,
    category: params.category,
    limit,
  })

  if (ftsResult.ok) {
    const results = ftsResult.results ?? []
    for (const r of results) {
      const preview = r.content.length > 200 ? r.content.slice(0, 200) + '…' : r.content
      seenContent.add(r.content.trim())
      coreLines.push(`${coreLines.length + 1}. [${r.target}] ${escapeMd(preview)}`)
    }
    coreCount = results.length
  }

  if (coreCount === 0) {
    try {
      const { entries } = listMemoryEntries(dataDir)
      let filtered = entries
      if (params.target) filtered = entries.filter((e) => e.target === params.target)
      const scored = filtered.map((e) => ({
        entry: e,
        score: simpleScore(params.query, e.preview),
      }))
      scored.sort((a, b) => b.score - a.score)
      const top = scored.filter((s) => s.score > 0).slice(0, limit)
      for (const s of top) {
        seenContent.add(s.entry.content.trim())
        coreLines.push(`${coreLines.length + 1}. [${s.entry.target}] ${escapeMd(s.entry.preview)}`)
      }
      coreCount = top.length
    } catch (err) {
      if (coreCount === 0) return textErr(err instanceof Error ? err.message : String(err))
    }
  }

  // Structured structured fact hits, merged into the same result surface.
  let factLines: string[] = []
  let factCount = 0
  try {
    const hits = searchFacts(dataDir, params.query, {
      limit,
      category: params.category,
    })
    for (const hit of hits) {
      const fact = hit.fact
      const trimmed = fact.content.trim()
      if (seenContent.has(trimmed)) continue
      seenContent.add(trimmed)
      const preview = trimmed.length > 220 ? trimmed.slice(0, 220) + '…' : trimmed
      factLines.push(
        `${factLines.length + 1}. [#${fact.id}] (${fact.category}, ${fact.origin}) ${escapeMd(preview)}`,
      )
    }
    factCount = factLines.length
  } catch {
    factLines = []
    factCount = 0
  }

  if (coreCount === 0 && factCount === 0) {
    return textOk('No matching memory entries found')
  }

  if (factCount === 0) {
    return textOk(`Found ${coreCount} memory entries:\n${coreLines.join('\n')}`)
  }

  if (coreCount === 0) {
    return textOk(`Found ${factCount} facts:\n${factLines.join('\n')}`)
  }

  return textOk(
    `Found ${coreCount} memory entries and ${factCount} facts:\n${coreLines.join('\n')}\nFacts:\n${factLines.join('\n')}`,
  )
}

// ── fact_store + fact_feedback tools ───────────────────────────────

const FACT_CATEGORIES = new Set<FactCategory>(['user_pref', 'project', 'tool', 'general'])
const FACT_ORIGINS = new Set<FactOrigin>(['said', 'confirmed', 'inferred', 'unknown'])
const FACT_RATINGS = new Set(['helpful', 'unhelpful', 'confirmed'])

export async function executeFactStore(
  params: FactStoreParams,
  dataDir: string,
): Promise<ToolTextResult> {
  if (!dataDir) return textErr('FATIAO_DATA_ROOT is not set')
  const action = String(params.action ?? '')

  if (action === 'add') {
    if (!params.content || !params.content.trim()) return textErr('content is required for add')
    const res = addFact(dataDir, {
      content: params.content,
      category:
        params.category && FACT_CATEGORIES.has(params.category as FactCategory)
          ? (params.category as FactCategory)
          : 'general',
      origin:
        params.origin && FACT_ORIGINS.has(params.origin as FactOrigin)
          ? (params.origin as FactOrigin)
          : 'said',
      entities: Array.isArray(params.entities) ? params.entities : undefined,
      keywords: Array.isArray(params.keywords) ? params.keywords : undefined,
    })
    if (!res.ok) return textErr(res.error ?? `fact add failed: ${res.reason ?? 'unknown'}`)
    const fact = res.fact
    if (!fact) return textOk('Fact stored')
    return textOk(
      `${res.added ? 'Fact added' : 'Fact already known'} [#${fact.id}] (${fact.category}, ${fact.origin}) ${escapeMd(fact.content)}`,
    )
  }

  if (action === 'search') {
    const query = params.query ?? params.content ?? ''
    if (!query.trim()) return textErr('query is required for search')
    const hits = searchFacts(dataDir, query, {
      limit: params.limit ?? 10,
      category:
        params.category && FACT_CATEGORIES.has(params.category as FactCategory)
          ? params.category
          : undefined,
      includeEnded: params.include_ended === true,
    })
    if (hits.length === 0) return textOk('No matching facts found')
    const lines = hits.map(
      (h, i) =>
        `${i + 1}. [#${h.fact.id}] (${h.fact.category}, ${h.fact.origin}, score ${h.score.toFixed(2)}) ${escapeMd(h.fact.content)}`,
    )
    return textOk(`Found ${hits.length} facts:\n${lines.join('\n')}`)
  }

  if (action === 'list') {
    const facts = listFacts(dataDir, {
      status: params.include_ended === true ? 'all' : 'active',
      category:
        params.category && FACT_CATEGORIES.has(params.category as FactCategory)
          ? params.category
          : undefined,
      limit: params.limit ?? 50,
    })
    if (facts.length === 0) return textOk('No facts stored')
    const lines = facts.map(
      (f, i) => `${i + 1}. [#${f.id}] (${f.status}, ${f.category}, ${f.origin}) ${escapeMd(f.content)}`,
    )
    return textOk(`Facts (${facts.length}):\n${lines.join('\n')}`)
  }

  const factId = typeof params.fact_id === 'number' ? params.fact_id : undefined
  if (action === 'get') {
    if (factId === undefined || !Number.isInteger(factId)) return textErr('fact_id is required')
    const fact = getFact(dataDir, factId)
    if (!fact) return textErr('Fact not found')
    return textOk(
      `[#${fact.id}] (${fact.status}, ${fact.category}, ${fact.origin}, trust ${fact.trust}) ${fact.content}`,
    )
  }

  if (action === 'history') {
    if (factId === undefined || !Number.isInteger(factId)) return textErr('fact_id is required')
    const history = getFactHistory(dataDir, factId)
    if (history.length === 0) return textOk('No fact history found')
    const lines = history.map(
      (v) => `v${v.versionId} ${v.action} (${v.origin}) ${escapeMd(v.content)}`,
    )
    return textOk(`Fact #${factId} history:\n${lines.join('\n')}`)
  }

  if (action === 'correct') {
    if (factId === undefined || !Number.isInteger(factId)) return textErr('fact_id is required')
    if (!params.content || !params.content.trim()) return textErr('content is required')
    const res = correctFact(dataDir, factId, {
      content: params.content,
      category:
        params.category && FACT_CATEGORIES.has(params.category as FactCategory)
          ? (params.category as FactCategory)
          : undefined,
      origin:
        params.origin && FACT_ORIGINS.has(params.origin as FactOrigin)
          ? (params.origin as FactOrigin)
          : undefined,
      entities: Array.isArray(params.entities) ? params.entities : undefined,
      keywords: Array.isArray(params.keywords) ? params.keywords : undefined,
    })
    if (!res.ok) return textErr(res.error ?? `fact correct failed: ${res.reason ?? 'unknown'}`)
    return textOk(`Fact #${factId} corrected: ${escapeMd(res.fact?.content ?? params.content)}`)
  }

  if (action === 'end') {
    if (factId === undefined || !Number.isInteger(factId)) return textErr('fact_id is required')
    const res = endFact(dataDir, factId)
    if (!res.ok) return textErr(res.error ?? `fact end failed: ${res.reason ?? 'unknown'}`)
    return textOk(`Fact #${factId} ended`)
  }

  if (action === 'forget') {
    if (factId === undefined || !Number.isInteger(factId)) return textErr('fact_id is required')
    const res = forgetFact(dataDir, factId)
    if (!res.ok) return textErr(`fact forget failed: ${res.reason ?? 'unknown'}`)
    return textOk(`Fact #${factId} forgotten`)
  }

  if (action === 'merge') {
    const keepId = typeof params.keep_id === 'number' ? params.keep_id : factId
    const fromIds = Array.isArray(params.from_ids) ? params.from_ids : []
    if (keepId === undefined || !Number.isInteger(keepId)) return textErr('keep_id is required')
    if (fromIds.length === 0) return textErr('from_ids is required')
    const res = mergeFacts(dataDir, keepId, fromIds, {
      acceptLoss: params.accept_loss === true,
    })
    if (!res.ok) {
      return textErr(`fact merge failed: ${res.reason ?? 'unknown'}${res.dropped ? ` (${res.dropped.join(', ')})` : ''}`)
    }
    return textOk(`Merged ${fromIds.join(', ')} into fact #${keepId}`)
  }

  if (action === 'rate') {
    if (factId === undefined || !Number.isInteger(factId)) return textErr('fact_id is required')
    const rating = String(params.rating ?? '')
    if (!FACT_RATINGS.has(rating)) return textErr('rating must be helpful|unhelpful|confirmed')
    const res = rateFact(dataDir, factId, rating as 'helpful' | 'unhelpful' | 'confirmed')
    if (!res.ok) return textErr(res.error ?? `fact rate failed: ${res.reason ?? 'unknown'}`)
    return textOk(`Fact #${factId} rated ${rating}`)
  }

  return textErr(`unknown action: ${action}`)
}

export async function executeFactFeedback(
  params: FactFeedbackParams,
  dataDir: string,
): Promise<ToolTextResult> {
  if (!dataDir) return textErr('FATIAO_DATA_ROOT is not set')
  const rating = String(params.rating ?? params.action ?? '')
  if (!FACT_RATINGS.has(rating)) return textErr('rating must be helpful|unhelpful|confirmed')

  const ids: number[] = []
  if (typeof params.fact_id === 'number') ids.push(params.fact_id)
  if (Array.isArray(params.fact_ids)) {
    for (const id of params.fact_ids) if (typeof id === 'number') ids.push(id)
  }
  const unique = [...new Set(ids.filter((id) => Number.isInteger(id)))]
  if (unique.length === 0) return textErr('fact_id or fact_ids is required')

  const results: string[] = []
  let okCount = 0
  for (const id of unique) {
    const res = rateFact(dataDir, id, rating as 'helpful' | 'unhelpful' | 'confirmed')
    if (res.ok) {
      okCount++
      results.push(`#${id} ${rating}`)
    } else {
      results.push(`#${id} failed: ${res.reason ?? res.error ?? 'unknown'}`)
    }
  }
  if (okCount === 0) return textErr(`Fact feedback failed: ${results.join('; ')}`)
  return textOk(`Fact feedback recorded: ${results.join('; ')}`)
}

// ── session_search tool ────────────────────────────────────────────

export async function executeSessionSearch(
  params: SessionSearchParams,
  dataRoot: string,
  dataDir: string,
): Promise<ToolTextResult> {
  if (!dataRoot || !dataDir) return textErr('FATIAO_DATA_ROOT is not set')

  const limit = params.limit ?? 10
  const snippetChars = params.snippetChars ?? 1200

  const result = searchSessions(dataRoot, dataDir, {
    query: params.query,
    role: params.role,
    limit,
    snippetChars,
  })

  if (!result.ok) {
    return textOk('session search is currently unavailable; memory and memory_search tools remain available')
  }

  const results = result.results ?? []
  if (results.length === 0) {
    return textOk('No matching session messages found')
  }

  const lines = results.map((r, i) => {
    const roleLabel = r.role ? `[${r.role}] ` : ''
    return `${i + 1}. ${roleLabel}${escapeMd(r.snippet.slice(0, snippetChars))}${r.snippet.length > snippetChars ? '…' : ''}`
  })
  return textOk(`Found ${results.length} session messages:\n${lines.join('\n')}`)
}

// ── Learn-loop LLM bridge (api.hostCall → completeSimple string) ───

export interface CompleteOnceResult {
  ok?: boolean
  value?: string
  text?: string
  message?: string
}

export interface MemoryExtensionApi {
  slug?: string
  dataRoot: string
  dataDir?: string
  sessionId?: string
  botId?: string
  cwd?: string
  require?: (id: string) => Promise<unknown>
  hostCall?: (name: string, args: unknown) => Promise<unknown> | unknown
  log?: (...args: unknown[]) => void
}

function assistantMessageText(msg: unknown): string {
  const content = (msg as { content?: unknown } | null | undefined)?.content
  if (!content || !Array.isArray(content)) return ''
  return content
    .filter((c): c is { type?: unknown; text?: unknown } => !!c && typeof c === 'object')
    .filter((c) => c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text as string)
    .join('')
}

function makeCompleteSimple(
  api: MemoryExtensionApi,
  botId?: string,
): (prompt: string) => Promise<string> {
  return async (prompt: string) => {
    try {
      if (typeof api.hostCall !== 'function') {
        api.log?.('[memory] completeOnce unavailable: no hostCall')
        return ''
      }
      // Serialised: the host caps in-flight LLM calls, and the run-end learn
      // burst can exceed that. A busy rejection is retried once inside the queue
      // before it counts as a skipped pass.
      const res = (await enqueueLlmCall(() =>
        api.hostCall!('completeOnce', {
          system: '',
          user: String(prompt ?? ''),
          botId: botId ?? api.botId,
        }),
      )) as CompleteOnceResult | null | undefined
      const text = typeof res?.text === 'string' ? res.text : typeof res?.value === 'string' ? res.value : null
      if (!res || res.ok !== true || text === null) {
        // Loud but soft: learning degrades, the run never breaks.
        api.log?.('[memory] completeOnce unavailable:', res?.message ?? 'no text returned')
        return ''
      }
      return text
    } catch (err) {
      if (isBusyAfterRetry(err)) {
        // Distinct line: the host port stayed busy after our retry, so this
        // learn pass is skipped (not a generic failure).
        api.log?.('[memory] learn pass skipped: host LLM port busy after retry')
        return ''
      }
      api.log?.('[memory] completeOnce failed:', err instanceof Error ? err.message : String(err))
      return ''
    }
  }
}

// ── Runtime ────────────────────────────────────────────────────────

export interface MemoryRuntimeRun {
  goal: string
  text: string
}

export interface MemoryRuntime {
  api: MemoryExtensionApi
  dataDir: string
  dataRoot: string
  botId: string
  sessionRoot: string
  runs: Map<string, MemoryRuntimeRun>
  settling: Set<string>
}

export function createMemoryRuntime(
  api: MemoryExtensionApi,
  dataDir: string,
  botId = 'default',
  sessionRoot: string = api.dataRoot,
): MemoryRuntime {
  return {
    api,
    dataDir,
    dataRoot: api.dataRoot,
    botId,
    sessionRoot,
    runs: new Map(),
    settling: new Set(),
  }
}

function sessionKeyOf(api: MemoryExtensionApi): string {
  return api.sessionId || 'default'
}

function depsFor(runtime: MemoryRuntime, ctx: { signal?: AbortSignal } | undefined): LearnDeps {
  return {
    sessionId: sessionKeyOf(runtime.api),
    dataDir: runtime.dataDir,
    dataRoot: runtime.dataRoot,
    botId: runtime.botId,
    sessionRoot: runtime.sessionRoot,
    completeSimple: makeCompleteSimple(runtime.api, runtime.botId),
    signal: ctx?.signal,
  }
}

// ── Tool definitions + event hooks ─────────────────────────────────

export interface MemoryToolDef {
  name: string
  label: string
  description: string
  parameters: Record<string, unknown>
  execute: (id: string, params: any) => Promise<ToolTextResult>
}

export function memoryToolDefs(runtime: MemoryRuntime): MemoryToolDef[] {
  const dataDir = runtime.dataDir
  const dataRoot = runtime.dataRoot
  // #250 — session_search must only see the owning bot's transcripts, so it walks
  // the bot's session root, not the install root.
  const sessionRoot = runtime.sessionRoot ?? dataRoot

  return [
    {
      name: 'memory',
      label: 'Memory',
      description:
        'Save durable information to persistent memory that survives across sessions. Memory is searchable in future turns, so keep it compact and focused on facts that will still matter later.\n\n' +
        'WHEN TO SAVE:\n' +
        '- Search first: use memory_search when current work may depend on durable context from previous sessions (user preferences, conventions, prior decisions, known failures, corrections, insights, tool quirks).\n' +
        '- Save only durable facts worth keeping across sessions, not task progress or session outcomes.\n' +
        '- If a new fact contradicts an existing entry, use replace with old_text instead of adding a duplicate.\n\n' +
        'Do NOT save task progress, session outcomes, completed-work logs, or temporary TODO state.\n\n' +
        'MEMORY TARGETS:\n' +
        "- 'user': who the user is -- name, role, preferences, communication style, pet peeves\n" +
        "- 'memory': global notes -- environment facts, tool quirks, and durable lessons\n" +
        "- 'failure': failures, corrections, insights, conventions, preferences, and tool quirks\n" +
        '- Note: project-scoped memory is not yet supported in this thin layer.\n\n' +
        'TOOLS:\n' +
        '- memory: use action add|replace|remove; add requires target + content, replace requires target + old_text + content, remove requires target + old_text.\n' +
        '- category and failure_reason are optional fields for failure memories.\n' +
        '- Use the matching action with the required fields.',
      parameters: MEMORY_PARAMS,
      async execute(_id: string, params: MemoryToolParams) {
        return executeMemory(params, dataDir)
      },
    },
    {
      name: 'memory_search',
      label: 'Memory Search',
      description:
        "Search extended memory store for relevant entries. Use this when you need context beyond what's in the system prompt — the extended store has unlimited capacity and is searchable.\n\n" +
        'Use cases:\n' +
        '- Find memories about a specific topic: "What do I know about auth setup?"\n' +
        '- Find user preferences: "What are the user\'s testing preferences?"\n' +
        '- Search for past failures: "memory_search(\'auth\', category=\'failure\')"\n\n' +
        'Returns matching memory entries.',
      parameters: MEMORY_SEARCH_PARAMS,
      async execute(_id: string, params: MemorySearchParams) {
        return executeMemorySearch(params, dataDir)
      },
    },
    {
      name: 'session_search',
      label: 'Session Search',
      description:
        'Search across your past sessions for relevant conversation context. Use this when the user asks about previous discussions, past work, or when you need context from earlier sessions.\n\n' +
        'Examples:\n' +
        '- "What did we discuss about auth last week?"\n' +
        '- "Find the PR where we fixed the test hang"\n' +
        '- "What approach did we take for the database migration?"\n\n' +
        'Returns bounded conversation snippets with session dates. Large messages are truncated with their original character count.',
      parameters: SESSION_SEARCH_PARAMS,
      async execute(_id: string, params: SessionSearchParams) {
        return executeSessionSearch(params, sessionRoot, dataDir)
      },
    },
    {
      name: 'fact_store',
      label: 'Fact Store',
      description:
        'Structured structured fact store for durable, versioned, per-bot facts. Supports add, search, get, history, correct, end, forget, merge, rate and list. Use fact_store instead of ad-hoc notes when you need entities, conflicts, or versioned corrections; never store secrets.',
      parameters: FACT_STORE_PARAMS,
      async execute(_id: string, params: FactStoreParams) {
        return executeFactStore(params, dataDir)
      },
    },
    {
      name: 'fact_feedback',
      label: 'Fact Feedback',
      description:
        'Rate facts that were recalled into context by their `[#id]` tag. Use helpful, unhelpful, or confirmed so future recall ranks durable facts accurately.',
      parameters: FACT_FEEDBACK_PARAMS,
      async execute(_id: string, params: FactFeedbackParams) {
        return executeFactFeedback(params, dataDir)
      },
    },
  ]
}

export interface MemoryAgentSeat {
  registerTool(tool: MemoryToolDef): void
  on(event: string, handler: (...args: any[]) => any): void
}

/**
 * Registers tools + hooks on one agent session/run. `agent` is the runtime's
 * extension api handed to this hook factory (registerTool / on / …).
 */
export function registerMemoryExtension(agent: MemoryAgentSeat, runtime: MemoryRuntime): void {
  for (const tool of memoryToolDefs(runtime)) {
    agent.registerTool(tool)
  }

  agent.on('before_agent_start', (event: { prompt?: unknown; systemPrompt?: unknown }) => {
    const key = sessionKeyOf(runtime.api)
    const prompt = String(event?.prompt ?? '')
    // Bug #3: never reset the learn state here — assistantTurns must accumulate
    // across turns of a resident session. Only this run's buffer starts fresh.
    runtime.runs.set(key, { goal: prompt, text: '' })
    onUserMessage(key, prompt)
    const basePrompt = String(event?.systemPrompt ?? '')
    const policyAppendix = buildMemoryPolicyAppendix()
    // Always-on core memory (USER.md + MEMORY.md) stays injected for THIS bot
    // even on greetings; recallForTurn inside composeMemorySystemPrompt skips
    // phatic turns for on-demand facts while keeping block markers idempotent.
    const composed = composeMemorySystemPrompt(basePrompt, {
      dataDir: runtime.dataDir,
      sessionKey: key,
      userPrompt: prompt,
      policyAppendix,
    })
    return { systemPrompt: composed.systemPrompt }
  })

  agent.on('message_end', (event: { message?: { role?: string; content?: unknown } }, ctx?: { signal?: AbortSignal }) => {
    const msg = event?.message
    if (!msg || msg.role !== 'assistant') return
    const key = sessionKeyOf(runtime.api)
    const st = runtime.runs.get(key) ?? { goal: '', text: '' }
    runtime.runs.set(key, st)
    const text = assistantMessageText(msg)
    if (text) {
      st.text += (st.text ? '\n' : '') + text
    }
    if (!st.text) return
    onAssistantTurnEnd(depsFor(runtime, ctx), st.text)
  })

  agent.on('agent_settled', async (_event: unknown, ctx?: { signal?: AbortSignal }) => {
    const key = sessionKeyOf(runtime.api)
    if (runtime.settling.has(key)) return
    runtime.settling.add(key)
    try {
      const st = runtime.runs.get(key)
      if (st) {
        try {
          await runEndLearn(depsFor(runtime, ctx), `${st.goal}\n${st.text}`)
        } catch {
          // soft-fail — learning must never break the run teardown
        }
      }
      runtime.runs.delete(key)
    } finally {
      runtime.settling.delete(key)
    }
  })
}

// ── better-sqlite3 loading (soft-fail) ─────────────────────────────

/**
 * Load the native addon via createRequire(import.meta.url) so this module works
 * in both tsx/ESM and the CJS Electron bundle. Missing native addon degrades
 * gracefully (markdown store stays, FTS is unavailable).
 */
async function loadMemoryDatabase(api?: MemoryExtensionApi): Promise<unknown | null> {
  try {
    const req = createRequire(import.meta.url)
    const mod: unknown = req('better-sqlite3')
    const ctor = (mod as { default?: unknown } | null)?.default ?? mod
    if (typeof ctor === 'function') return ctor
  } catch {
    // fall through to api.require if a host/pack supplied a resolver
  }
  if (typeof api?.require === 'function') {
    try {
      const mod = await api.require('better-sqlite3')
      const ctor = (mod as { default?: unknown } | null)?.default ?? mod
      if (typeof ctor === 'function') return ctor
    } catch {
      // unavailable
    }
  }
  return null
}

async function configureMemoryIndex(api?: MemoryExtensionApi): Promise<void> {
  const Database = await loadMemoryDatabase(api)
  if (typeof Database === 'function') {
    setMemoryDatabase(Database)
    setMemoryIndexReconciler((dir, target, content) => {
      try {
        const r = deleteMemory(dir, { target, content })
        return r.ok ? r.deleted === true : false
      } catch {
        return false
      }
    })
    return
  }
  api?.log?.('better-sqlite3 unavailable, FTS index disabled')
}

// ── Factories ──────────────────────────────────────────────────────

export async function createExtensions(
  api: MemoryExtensionApi,
): Promise<{ memory: ((agent: MemoryAgentSeat) => void)[] }> {
  const slug = api.slug ?? 'memory'
  const legacyDir = api.dataDir || join(api.dataRoot, 'agent', 'plugins', slug, 'data')
  // #250 — every memory tool/hook below reads `runtime.dataDir`, so resolving the
  // owning bot ONCE here is what keeps Bot A's memories out of Bot B's prompt.
  const botId = resolveBotId(api.botId, api.sessionId, api.dataRoot)
  const dataDir = memoryDirForBot(api.dataRoot, botId, legacyDir)
  const sessionRoot = sessionRootForBot(api.dataRoot, botId)
  mkdirSync(dataDir, { recursive: true })

  await configureMemoryIndex(api)

  const runtime = createMemoryRuntime(api, dataDir, botId, sessionRoot)
  return {
    memory: [(agent) => registerMemoryExtension(agent, runtime)],
  }
}

export interface HostMemoryExtensionOpts {
  dataRoot: string
  botId?: string
  sessionId?: string
  completeOnce?: (args: { system?: string; user: string; botId?: string }) => Promise<{
    ok?: boolean
    value?: string
    text?: string
    message?: string
  }>
  log?: (...args: unknown[]) => void
}

/**
 * Host-friendly factory for host callers. Builds the same runtime as a
 * pack seat would, but resolves dataDir/sessionRoot from dataRoot + botId with
 * zero-migration disk compatibility, and injects completeOnce
 * directly instead of going through the pack host bridge.
 */
export async function createHostMemoryExtension(opts: HostMemoryExtensionOpts): Promise<(pi: any) => void> {
  const dataRoot = opts.dataRoot
  if (typeof dataRoot !== 'string' || dataRoot.trim() === '') {
    throw new Error('createHostMemoryExtension: dataRoot must be a non-empty string')
  }
  const botId = resolveBotId(opts.botId, opts.sessionId, dataRoot)
  const legacyDir = join(dataRoot, 'agent', 'plugins', 'memory', 'data')
  const dataDir = memoryDirForBot(dataRoot, botId, legacyDir)
  const sessionRoot = sessionRootForBot(dataRoot, botId)
  mkdirSync(dataDir, { recursive: true })

  const hostCall = async (name: string, args: unknown): Promise<unknown> => {
    if (name === 'completeOnce') {
      if (!opts.completeOnce) throw new Error('completeOnce not provided')
      return opts.completeOnce(args as { system?: string; user: string })
    }
    throw new Error(`hostCall not supported: ${name}`)
  }

  const api: MemoryExtensionApi = {
    slug: 'memory',
    dataRoot,
    dataDir,
    sessionId: opts.sessionId,
    botId,
    hostCall,
    log: opts.log ?? (() => {}),
  }

  await configureMemoryIndex(api)

  const runtime = createMemoryRuntime(api, dataDir, botId, sessionRoot)
  return (pi: any) => registerMemoryExtension(pi, runtime)
}
