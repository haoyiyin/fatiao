// Zero-LLM per-turn recall gate + always-on Core Memory renderer.
// Pure Node/TS — per-bot state is keyed by (dataDir, sessionKey), never a
// single process-wide scalar.

import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseEntries, stripMetadata } from './memoryStore'
import { markFactsRecalled, searchFacts, type FactSearchHit } from './factStore'
import { isPhaticOrTrivial, normalizeText } from './textEngine'

export const MEMORY_BLOCK_START = '<!-- FATIAO_MEMORY_START -->'
export const MEMORY_BLOCK_END = '<!-- FATIAO_MEMORY_END -->'
export const DEFAULT_CORE_USER_BUDGET = 2500
export const DEFAULT_CORE_MEMORY_BUDGET = 3500
export const DEFAULT_RECALL_CHAR_BUDGET = 1800
export const DEFAULT_RECALL_MAX_FACTS = 8
export const DEFAULT_RECALL_MIN_SCORE = 0.32
export const DEFAULT_RECALL_COOLDOWN_TURNS = 4

// ── Dynamic block marker handling ───────────────────────────────────

export function stripDynamicMemoryBlock(systemPrompt: string): string {
  if (!systemPrompt) return ''
  const escapedStart = MEMORY_BLOCK_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const escapedEnd = MEMORY_BLOCK_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`\\n?${escapedStart}[\\s\\S]*?${escapedEnd}\\n?`, 'g')
  return systemPrompt.replace(re, '').replace(/\n{3,}/g, '\n\n').trimEnd()
}

// ── Core memory renderer ────────────────────────────────────────────

function packEntries(
  raw: string | null,
  budget: number,
): string[] {
  if (!raw) return []
  const entries = parseEntries(raw)
  const out: string[] = []
  let used = 0
  for (const entry of entries) {
    const stripped = stripMetadata(entry).trim()
    if (!stripped) continue
    const line = `- ${stripped}`
    if (used + line.length + 1 > budget) continue
    out.push(line)
    used += line.length + 1
  }
  return out
}

export interface BuildCoreMemoryOpts {
  userBudget?: number
  memoryBudget?: number
}

export function buildCoreMemoryPrompt(dataDir: string, opts?: BuildCoreMemoryOpts): string {
  const userBudget = opts?.userBudget ?? DEFAULT_CORE_USER_BUDGET
  const memoryBudget = opts?.memoryBudget ?? DEFAULT_CORE_MEMORY_BUDGET

  let userRaw: string | null = null
  let memoryRaw: string | null = null
  try {
    const userFile = join(dataDir, 'USER.md')
    if (existsSync(userFile)) userRaw = readFileSync(userFile, 'utf8')
  } catch {
    userRaw = null
  }
  try {
    const memoryFile = join(dataDir, 'MEMORY.md')
    if (existsSync(memoryFile)) memoryRaw = readFileSync(memoryFile, 'utf8')
  } catch {
    memoryRaw = null
  }

  const userLines = packEntries(userRaw, userBudget)
  const memoryLines = packEntries(memoryRaw, memoryBudget)
  if (userLines.length === 0 && memoryLines.length === 0) return ''

  const parts: string[] = ['# Core Memory (This Bot)']
  if (userLines.length > 0) {
    parts.push('## User Profile', ...userLines)
  }
  if (memoryLines.length > 0) {
    parts.push('## Notes & Conventions', ...memoryLines)
  }
  return parts.join('\n')
}

// ── Per-session recall state ────────────────────────────────────────

interface RecallSessionState {
  turn: number
  lastInjectedTurn: Map<number, number>
}

const _sessions = new Map<string, RecallSessionState>()
const MAX_SESSION_STATES = 256

function sessionStateKey(dataDir: string, sessionKey: string): string {
  return `${resolve(dataDir)}\0${sessionKey}`
}

function getSessionState(dataDir: string, sessionKey: string): RecallSessionState {
  const key = sessionStateKey(dataDir, sessionKey)
  let state = _sessions.get(key)
  if (!state) {
    state = { turn: 0, lastInjectedTurn: new Map() }
    _sessions.set(key, state)
    while (_sessions.size > MAX_SESSION_STATES) {
      const oldest = _sessions.keys().next().value
      if (typeof oldest !== 'string') break
      _sessions.delete(oldest)
    }
  } else {
    _sessions.delete(key)
    _sessions.set(key, state)
  }
  return state
}

export function resetRecallSession(sessionKey: string): void {
  const suffix = `\0${sessionKey}`
  for (const key of [..._sessions.keys()]) {
    if (key.endsWith(suffix)) _sessions.delete(key)
  }
}

// ── Per-turn recall gate ────────────────────────────────────────────

export interface RecallForTurnOpts {
  charBudget?: number
  maxFacts?: number
  minScore?: number
  minTrust?: number
  cooldownTurns?: number
  recordStats?: boolean
}

export interface RecallForTurnResult {
  skipped: boolean
  reason?: string
  facts: FactSearchHit[]
  formatted: string
}

function promptNamesEntity(userPrompt: string, entities: string[]): boolean {
  const normPrompt = normalizeText(userPrompt)
  if (!normPrompt) return false
  for (const entity of entities) {
    const normEntity = normalizeText(entity)
    if (normEntity && normPrompt.includes(normEntity)) return true
  }
  return false
}

export function recallForTurn(
  dataDir: string,
  sessionKey: string,
  userPrompt: string,
  opts?: RecallForTurnOpts,
): RecallForTurnResult {
  const state = getSessionState(dataDir, sessionKey)
  state.turn += 1
  const turn = state.turn

  if (isPhaticOrTrivial(userPrompt)) {
    return { skipped: true, reason: 'phatic', facts: [], formatted: '' }
  }

  const charBudget = opts?.charBudget ?? DEFAULT_RECALL_CHAR_BUDGET
  const maxFacts = opts?.maxFacts ?? DEFAULT_RECALL_MAX_FACTS
  const minScore = opts?.minScore ?? DEFAULT_RECALL_MIN_SCORE
  const cooldownTurns = opts?.cooldownTurns ?? DEFAULT_RECALL_COOLDOWN_TURNS

  const hits = searchFacts(dataDir, userPrompt, {
    minTrust: opts?.minTrust ?? 0.3,
    limit: 16,
  })

  const chosen: FactSearchHit[] = []
  const lines: string[] = []
  let usedChars = 0

  for (const hit of hits) {
    if (hit.score < minScore) continue
    const signal =
      hit.explain.entityHits.length >= 1 ||
      hit.explain.matchedTerms >= 2 ||
      hit.explain.phase >= 0.35
    if (!signal) continue

    const namedEntity =
      hit.explain.entityHits.length > 0 || promptNamesEntity(userPrompt, hit.fact.entities)
    const last = state.lastInjectedTurn.get(hit.fact.id)
    if (last !== undefined && turn - last <= cooldownTurns && !namedEntity) {
      continue
    }

    const line = `- [#${hit.fact.id}] (${hit.fact.category}${hit.fact.origin === 'inferred' ? ', inferred' : ''}) ${hit.fact.content}`
    const nextLen = usedChars + (lines.length > 0 ? 1 : 0) + line.length
    if (chosen.length >= maxFacts || nextLen > charBudget) break

    chosen.push(hit)
    lines.push(line)
    usedChars = nextLen
  }

  if (chosen.length > 0) {
    for (const hit of chosen) state.lastInjectedTurn.set(hit.fact.id, turn)
    if (opts?.recordStats !== false) {
      try {
        markFactsRecalled(
          dataDir,
          chosen.map((h) => h.fact.id),
          Date.now(),
        )
      } catch {
        /* best-effort */
      }
    }
  }

  return {
    skipped: false,
    facts: chosen,
    formatted: lines.join('\n'),
  }
}

// ── System prompt composition ───────────────────────────────────────

export interface ComposeMemorySystemPromptOpts {
  dataDir: string
  sessionKey: string
  userPrompt: string
  policyAppendix: string
  recordStats?: boolean
}

export interface ComposeMemorySystemPromptResult {
  systemPrompt: string
  recalledCount: number
  skippedReason?: string
}

export function composeMemorySystemPrompt(
  baseSystemPrompt: string,
  opts: ComposeMemorySystemPromptOpts,
): ComposeMemorySystemPromptResult {
  const base = stripDynamicMemoryBlock(baseSystemPrompt ?? '')
  const core = buildCoreMemoryPrompt(opts.dataDir)
  const recall = recallForTurn(opts.dataDir, opts.sessionKey, opts.userPrompt, {
    recordStats: opts.recordStats,
  })

  const parts: string[] = []
  if (core) parts.push(core)
  if (recall.formatted) parts.push(['## Recalled Facts', recall.formatted].join('\n'))
  const policy = (opts.policyAppendix ?? '').trim()
  if (policy) parts.push(policy)

  const block = parts.length > 0
    ? `${MEMORY_BLOCK_START}\n${parts.join('\n\n')}\n${MEMORY_BLOCK_END}`
    : `${MEMORY_BLOCK_START}\n${MEMORY_BLOCK_END}`

  const systemPrompt = base ? `${base}\n\n${block}` : block
  return {
    systemPrompt,
    recalledCount: recall.facts.length,
    skippedReason: recall.skipped ? recall.reason : undefined,
  }
}
