// bots/hostMemoryCron.ts — #266 host-owned Memory + Schedule capability.
//
// Memory and Automation stopped being standalone UI packs: their rail entries
// are gone, and Bot Config talks to these channels instead of `pluginsCall`.
// The stores stay where they were proven (the `memory` pack's markdown files and
// the `automation` pack's `pluginJobs.json`); this module is the host seam that
// validates ids/payloads and keeps every operation inside one bot.
//
// `default` keeps the legacy locations (`agent/plugins/memory/data` and job rows
// without a `botId`), which is what a pre-#250 install already has on disk.
//
// Pure orchestration: the deps are injectable so `hostMemoryCron.selfcheck.mjs`
// drives the real pack stores without Electron.

import {
  addBotMemoryForUi,
  getBotCronPort,
  listBotMemoryForUi,
  removeBotMemoryForUi,
  type BotCronJobView,
  type BotCronPort,
} from './botTools'
import { assertSafeBotId } from './types'
import { scanMemoryContent } from '../memory/contentScanner'
import {
  ensureHostMemoryIndexReady,
  hostMemoryDirForBot,
  replaceHostBotMemory,
} from '../memory/index'
import {
  addFact,
  changeFact,
  correctFact,
  endFact,
  forgetFact,
  getFactHistory,
  listFacts,
  searchFacts,
  type AddFactInput,
  type AddFactResult,
  type CorrectFactInput,
  type FactCategory,
  type FactRecord,
  type FactVersionRecord,
  type ListFactsOpts,
  type MutateFactResult,
} from '../memory/factStore'
import {
  getConsolidationStatus,
  resolveMemorySuggestion,
  type ConsolidationCycleResult,
  type ResolveSuggestionOpts,
  type ResolveSuggestionResult,
} from '../memory/consolidationEngine'
import { runBotConsolidationNow } from '../memory/consolidationScheduler'

export type HostMemoryTarget = 'user' | 'memory' | 'failure'
export type HostCronTargetSession = 'main' | 'new'

export const HOST_MEMORY_TARGETS: readonly HostMemoryTarget[] = ['user', 'memory', 'failure']

export interface HostMemorySnapshot {
  entries: { target: HostMemoryTarget; content: string; preview: string }[]
  counts: Record<string, number>
}

export interface HostMemoryPort {
  list(dataRoot: string, botId: string): Promise<HostMemorySnapshot>
  add(dataRoot: string, botId: string, target: HostMemoryTarget, content: string): Promise<unknown>
  remove(dataRoot: string, botId: string, target: HostMemoryTarget, content: string): Promise<unknown>
}

export interface HostMemoryCronDeps {
  memory: HostMemoryPort
  cron: BotCronPort
}

export interface HostCronPatch {
  goal?: string
  dailyAt?: string
  targetSession?: HostCronTargetSession
}

const DEFAULT_MEMORY: HostMemoryPort = {
  list: listBotMemoryForUi,
  add: addBotMemoryForUi,
  remove: removeBotMemoryForUi,
}

export function defaultHostMemoryCronDeps(): HostMemoryCronDeps {
  return { memory: DEFAULT_MEMORY, cron: getBotCronPort() }
}

function assertContent(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > 64_000) {
    throw new Error('content: must be 1–64000 characters')
  }
  return value
}

function assertMemoryTarget(value: unknown): HostMemoryTarget {
  if (value === undefined || value === null || value === '') return 'memory'
  if (typeof value !== 'string' || !HOST_MEMORY_TARGETS.includes(value as HostMemoryTarget)) {
    throw new Error(`target must be one of: ${HOST_MEMORY_TARGETS.join(', ')}`)
  }
  return value as HostMemoryTarget
}

function assertCronId(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > 128) {
    throw new Error('id must be a non-empty string of at most 128 characters')
  }
  return value
}

function assertDailyAt(value: unknown): string {
  if (typeof value !== 'string') throw new Error('dailyAt must be HH:MM')
  const at = value.trim()
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(at)) throw new Error('dailyAt must be HH:MM (00:00–23:59)')
  return at
}

function assertCronTarget(value: unknown): HostCronTargetSession {
  if (value !== 'main' && value !== 'new') throw new Error("targetSession must be 'main' or 'new'")
  return value
}

export async function listBotMemory(
  dataRoot: string,
  botId: string,
  deps: HostMemoryCronDeps = defaultHostMemoryCronDeps(),
): Promise<HostMemorySnapshot> {
  const id = assertSafeBotId(botId)
  const value = await deps.memory.list(dataRoot, id)
  return {
    entries: Array.isArray(value?.entries) ? value.entries : [],
    counts: value?.counts && typeof value.counts === 'object' ? value.counts : {},
  }
}

export async function addBotMemory(
  dataRoot: string,
  botId: string,
  content: string,
  target?: HostMemoryTarget,
  deps: HostMemoryCronDeps = defaultHostMemoryCronDeps(),
): Promise<unknown> {
  return deps.memory.add(dataRoot, assertSafeBotId(botId), assertMemoryTarget(target), assertContent(content))
}

export async function removeBotMemory(
  dataRoot: string,
  botId: string,
  target: HostMemoryTarget,
  content: string,
  deps: HostMemoryCronDeps = defaultHostMemoryCronDeps(),
): Promise<unknown> {
  return deps.memory.remove(dataRoot, assertSafeBotId(botId), assertMemoryTarget(target), assertContent(content))
}

export async function listBotCron(
  botId: string,
  deps: HostMemoryCronDeps = defaultHostMemoryCronDeps(),
): Promise<BotCronJobView[]> {
  const id = assertSafeBotId(botId)
  const rows = await deps.cron.list(id)
  return (Array.isArray(rows) ? rows : []).filter((row) => row.botId === id)
}

export async function updateBotCron(
  botId: string,
  id: string,
  patch: HostCronPatch,
  deps: HostMemoryCronDeps = defaultHostMemoryCronDeps(),
): Promise<BotCronJobView> {
  const owner = assertSafeBotId(botId)
  const jobId = assertCronId(id)
  const next: Record<string, unknown> = {}
  if (patch?.goal !== undefined) {
    const goal = typeof patch.goal === 'string' ? patch.goal.trim() : ''
    if (!goal || goal.length > 8000) throw new Error('goal: must be 1–8000 characters')
    next.goal = goal
  }
  if (patch?.dailyAt !== undefined) {
    next.schedule = { kind: 'daily', dailyAt: assertDailyAt(patch.dailyAt) }
  }
  if (patch?.targetSession !== undefined) {
    next.targetSession = assertCronTarget(patch.targetSession)
  }
  if (Object.keys(next).length === 0) throw new Error('nothing to update')

  const existing = await deps.cron.get(jobId)
  if (!existing) throw new Error(`job "${jobId}" does not exist`)
  // Legacy rows come back normalized to `default`; a row owned by another bot is
  // never editable from this bot's tab, even with a guessed id.
  if (existing.botId !== owner) throw new Error(`job "${jobId}" does not belong to bot "${owner}"`)
  const updated = await deps.cron.update(jobId, next)
  if (!updated) throw new Error(`job "${jobId}" does not exist`)
  return updated
}

export async function removeBotCron(
  botId: string,
  id: string,
  deps: HostMemoryCronDeps = defaultHostMemoryCronDeps(),
): Promise<boolean> {
  const owner = assertSafeBotId(botId)
  const jobId = assertCronId(id)
  const existing = await deps.cron.get(jobId)
  if (!existing) return false
  if (existing.botId !== owner) throw new Error(`job "${jobId}" does not belong to bot "${owner}"`)
  return deps.cron.remove(jobId)
}


// ── Structured facts + consolidation (host seam) ─────────────────────────

export interface BotFactsListOpts extends ListFactsOpts {
  query?: string
}

export interface BotFactUpdateInput extends CorrectFactInput {
  mode?: 'correct' | 'end' | 'change'
  content?: string
  validTo?: string
}

function assertFactId(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new Error('factId must be a positive integer')
  }
  return value
}

function memoryDirFor(dataRoot: string, botId: string): string {
  const id = assertSafeBotId(botId)
  ensureHostMemoryIndexReady()
  return hostMemoryDirForBot(dataRoot, id)
}

export async function updateBotMemory(
  dataRoot: string,
  botId: string,
  target: HostMemoryTarget,
  oldContent: string,
  content: string,
): Promise<{ replaced: boolean; sqliteReconciled: boolean }> {
  const id = assertSafeBotId(botId)
  const safeTarget = assertMemoryTarget(target)
  const oldText = assertContent(oldContent)
  const nextText = assertContent(content)
  const verdict = scanMemoryContent(nextText)
  if (!verdict.ok) {
    throw new Error(`content refused by the memory scanner: ${verdict.reason ?? 'unsafe content'}`)
  }
  ensureHostMemoryIndexReady()
  return replaceHostBotMemory(dataRoot, id, safeTarget, oldText, nextText)
}

export async function listBotFacts(
  dataRoot: string,
  botId: string,
  opts: BotFactsListOpts = {},
): Promise<FactRecord[]> {
  const dir = memoryDirFor(dataRoot, botId)
  const status = opts?.status ?? 'active'
  const category = opts?.category
  const origin = opts?.origin
  const limit = typeof opts?.limit === 'number' ? opts.limit : 100
  const query = typeof opts?.query === 'string' ? opts.query.trim() : ''
  const matches = (fact: FactRecord): boolean => {
    if (status !== 'all' && fact.status !== status) return false
    if (category && fact.category !== category) return false
    if (origin && fact.origin !== origin) return false
    return true
  }
  if (query) {
    const hits = searchFacts(dir, query, {
      limit,
      category: category as FactCategory | undefined,
      includeEnded: status !== 'active',
    })
    return hits.map((hit) => hit.fact).filter(matches).slice(0, limit)
  }
  return listFacts(dir, {
    status,
    category,
    origin,
    limit,
    offset: opts?.offset,
    minTrust: opts?.minTrust,
    asOf: opts?.asOf,
  }).filter(matches)
}

export async function addBotFact(
  dataRoot: string,
  botId: string,
  input: AddFactInput,
): Promise<AddFactResult> {
  const dir = memoryDirFor(dataRoot, botId)
  const raw = (input && typeof input === 'object' ? input : {}) as AddFactInput
  return addFact(dir, {
    content: raw.content,
    category: raw.category,
    origin: raw.origin,
    entities: raw.entities,
    keywords: raw.keywords,
    tags: raw.tags,
    validFrom: raw.validFrom,
  })
}

export async function updateBotFact(
  dataRoot: string,
  botId: string,
  factId: number,
  input: BotFactUpdateInput,
): Promise<MutateFactResult> {
  const dir = memoryDirFor(dataRoot, botId)
  const id = assertFactId(factId)
  const raw = (input && typeof input === 'object' ? input : {}) as BotFactUpdateInput
  if (raw.mode === 'end') {
    return endFact(dir, id, raw.validTo, raw.expectVersion)
  }
  if (raw.mode === 'change') {
    return changeFact(dir, id, {
      content: typeof raw.content === 'string' ? raw.content : '',
      validFrom: raw.validFrom,
      keywords: raw.keywords,
      entities: raw.entities,
      origin: raw.origin,
      expectVersion: raw.expectVersion,
    })
  }
  return correctFact(dir, id, {
    content: raw.content,
    category: raw.category,
    origin: raw.origin,
    entities: raw.entities,
    keywords: raw.keywords,
    validFrom: raw.validFrom,
    expectVersion: raw.expectVersion,
  })
}

export async function forgetBotFact(
  dataRoot: string,
  botId: string,
  factId: number,
): Promise<{ ok: boolean; forgotten: boolean; factId: number; reason?: string }> {
  const dir = memoryDirFor(dataRoot, botId)
  return forgetFact(dir, assertFactId(factId))
}

export async function getBotFactHistory(
  dataRoot: string,
  botId: string,
  factId: number,
): Promise<FactVersionRecord[]> {
  const dir = memoryDirFor(dataRoot, botId)
  return getFactHistory(dir, assertFactId(factId))
}

export async function getBotConsolidationStatus(
  dataRoot: string,
  botId: string,
): Promise<Record<string, unknown>> {
  const id = assertSafeBotId(botId)
  ensureHostMemoryIndexReady()
  return getConsolidationStatus(dataRoot, id)
}

export async function runBotConsolidation(
  dataRoot: string,
  botId: string,
): Promise<ConsolidationCycleResult | { ok: false; reason: string; botId: string }> {
  const id = assertSafeBotId(botId)
  ensureHostMemoryIndexReady()
  let completeOnce:
    | ((args: { system?: string; user: string; botId?: string }) => Promise<{
        ok?: boolean
        text?: string
        value?: string
        message?: string
      }>)
    | undefined
  try {
    const { makeRefineCompleteSimple } = await import('../agent/refineOnceLlm')
    const completeSimple = await makeRefineCompleteSimple(undefined, id)
    if (completeSimple) {
      completeOnce = async (args) => {
        const res = await completeSimple(typeof args.system === 'string' ? args.system : '', [args.user])
        return { ok: true, text: res.text }
      }
    }
  } catch {
    // No model configured / unavailable: deterministic consolidation still runs.
  }
  return runBotConsolidationNow(dataRoot, id, completeOnce ? { completeOnce } : undefined)
}

export async function resolveBotMemorySuggestion(
  dataRoot: string,
  botId: string,
  suggestionId: number,
  decision: 'accept' | 'dismiss',
  opts?: ResolveSuggestionOpts,
): Promise<ResolveSuggestionResult> {
  const dir = memoryDirFor(dataRoot, botId)
  if (typeof suggestionId !== 'number' || !Number.isInteger(suggestionId) || suggestionId <= 0) {
    throw new Error('suggestionId must be a positive integer')
  }
  if (decision !== 'accept' && decision !== 'dismiss') {
    throw new Error("decision must be 'accept' or 'dismiss'")
  }
  return resolveMemorySuggestion(dir, suggestionId, decision, opts)
}
