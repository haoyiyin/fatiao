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
