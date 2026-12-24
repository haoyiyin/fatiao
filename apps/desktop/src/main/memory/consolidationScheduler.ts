// Per-bot daily 03:00 consolidation scheduler + startup missed-run catch-up.
// Pure Node/TS, zero Electron imports. Sequential per bot, with a per-bot
// in-flight mutex shared between scheduled and manual runs and a deletion
// cancellation latch so a bot deletion never races the scheduler opening its DB.

import { join, resolve } from 'node:path'

import { openMemoryDb } from './memoryDb'
import { memoryDirForBot, resolveBotId } from './memoryStore'
import {
  runConsolidationCycle,
  type CompleteOnceFn,
  type ConsolidationCycleResult,
} from './consolidationEngine'

export interface StartConsolidationSchedulerOpts {
  dataRoot: string
  listBotIds: () => string[]
  completeOnce?: CompleteOnceFn
  isBotBusy?: (botId: string) => boolean
  onBotMemoryChanged?: (botId: string) => void
  dailyHour?: number
  dailyMinute?: number
  checkIntervalMs?: number
  startupGraceMs?: number
  nowFn?: () => number
}

interface SchedulerState {
  dataRoot: string
  listBotIds: () => string[]
  completeOnce?: CompleteOnceFn
  isBotBusy?: (botId: string) => boolean
  onBotMemoryChanged?: (botId: string) => void
  dailyHour: number
  dailyMinute: number
  checkIntervalMs: number
  startupGraceMs: number
  nowFn: () => number
}

let _state: SchedulerState | null = null
let _checkTimer: ReturnType<typeof setInterval> | null = null
let _startupTimer: ReturnType<typeof setTimeout> | null = null

// Module-level latches: remain valid even if a bot is cancelled before start
// or if a manual run overlaps a scheduled tick.
const cancelledBots = new Set<string>()
const runningBots = new Set<string>()

function botKey(dataRoot: string, botId: string): string {
  return `${resolve(dataRoot)}\0${botId}`
}

function resolveMgrDir(dataRoot: string, botId: string): string {
  const safe = resolveBotId(botId, undefined, dataRoot)
  const legacyDir = join(dataRoot, 'agent', 'plugins', 'memory', 'data')
  return memoryDirForBot(dataRoot, safe, legacyDir)
}

function clearTimers(): void {
  if (_checkTimer) {
    clearInterval(_checkTimer)
    _checkTimer = null
  }
  if (_startupTimer) {
    clearTimeout(_startupTimer)
    _startupTimer = null
  }
}

export function startConsolidationScheduler(opts: StartConsolidationSchedulerOpts): void {
  clearTimers()
  const dailyHour = typeof opts.dailyHour === 'number' ? opts.dailyHour : 3
  const dailyMinute = typeof opts.dailyMinute === 'number' ? opts.dailyMinute : 0
  const checkIntervalMs =
    typeof opts.checkIntervalMs === 'number' && opts.checkIntervalMs > 0
      ? opts.checkIntervalMs
      : 60_000
  const startupGraceMs =
    typeof opts.startupGraceMs === 'number' && opts.startupGraceMs >= 0
      ? opts.startupGraceMs
      : 2_000
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : () => Date.now()

  _state = {
    dataRoot: opts.dataRoot,
    listBotIds: opts.listBotIds,
    completeOnce: opts.completeOnce,
    isBotBusy: opts.isBotBusy,
    onBotMemoryChanged: opts.onBotMemoryChanged,
    dailyHour,
    dailyMinute,
    checkIntervalMs,
    startupGraceMs,
    nowFn,
  }

  _checkTimer = setInterval(() => {
    void runConsolidationSchedulerTick(nowFn()).catch(() => {})
  }, checkIntervalMs)
  if (typeof (_checkTimer as { unref?: () => void }).unref === 'function') {
    ;(_checkTimer as { unref: () => void }).unref()
  }

  _startupTimer = setTimeout(() => {
    void runConsolidationSchedulerTick(nowFn()).catch(() => {})
  }, startupGraceMs)
  if (typeof (_startupTimer as { unref?: () => void }).unref === 'function') {
    ;(_startupTimer as { unref: () => void }).unref()
  }
}

export function stopConsolidationScheduler(): void {
  clearTimers()
  _state = null
}

/** Block scheduler/manual runs for a bot being deleted (never opens its DB). */
export function cancelBotConsolidation(botId: string): void {
  if (typeof botId === 'string' && botId) cancelledBots.add(botId)
}

function hasScheduledRunToday(dir: string, startOfToday: number): boolean {
  const db = openMemoryDb(dir)
  if (!db) return false
  try {
    const row = db
      .prepare(
        "SELECT COUNT(*) AS n FROM consolidation_runs WHERE trigger IN ('scheduled', 'catchup') AND started_at >= ?",
      )
      .get(startOfToday) as { n: number } | undefined
    return Number(row?.n ?? 0) > 0
  } catch {
    return false
  }
}

function localDayBounds(nowMs: number): {
  startOfToday: number
  targetMs: number
} {
  const d = new Date(nowMs)
  const startOfToday = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime()
  return { startOfToday, targetMs: 0 }
}

function didMutate(result: ConsolidationCycleResult | null | undefined): boolean {
  if (!result) return false
  return (
    (result.promoted ?? 0) > 0 ||
    (result.merged ?? 0) > 0 ||
    (result.extracted ?? 0) > 0 ||
    (result.suggestionsCreated ?? 0) > 0
  )
}

export async function runConsolidationSchedulerTick(nowMs?: number): Promise<string[]> {
  const st = _state
  if (!st) return []
  const now = typeof nowMs === 'number' ? nowMs : st.nowFn()
  const triggered: string[] = []
  const d = new Date(now)
  const startOfToday = localDayBounds(now).startOfToday
  const targetMs = new Date(
    d.getFullYear(),
    d.getMonth(),
    d.getDate(),
    st.dailyHour,
    st.dailyMinute,
    0,
    0,
  ).getTime()

  if (now < targetMs) return []

  let botIds: string[] = []
  try {
    botIds = [...new Set(st.listBotIds() ?? [])]
  } catch {
    botIds = []
  }

  for (const botId of botIds) {
    if (!botId) continue
    if (cancelledBots.has(botId)) continue
    const key = botKey(st.dataRoot, botId)
    if (runningBots.has(key)) continue
    try {
      if (typeof st.isBotBusy === 'function' && st.isBotBusy(botId)) continue
    } catch {
      continue
    }

    const dir = resolveMgrDir(st.dataRoot, botId)
    if (hasScheduledRunToday(dir, startOfToday)) continue

    // Re-check cancellation once more immediately before opening/running.
    if (cancelledBots.has(botId)) continue

    const diff = now - targetMs
    const trigger: 'scheduled' | 'catchup' =
      diff >= 0 && diff <= 30 * 60 * 1000 ? 'scheduled' : 'catchup'

    runningBots.add(key)
    try {
      const result = await runConsolidationCycle({
        dataRoot: st.dataRoot,
        botId,
        trigger,
        nowMs: now,
        completeOnce: st.completeOnce,
      })
      triggered.push(botId)
      if (didMutate(result)) {
        try {
          st.onBotMemoryChanged?.(botId)
        } catch {
          /* callback must not break scheduler */
        }
      }
    } catch {
      // Keep the scheduler alive for the remaining bots.
    } finally {
      runningBots.delete(key)
    }
  }

  return triggered
}

export interface RunBotConsolidationNowOpts {
  completeOnce?: CompleteOnceFn
  nowMs?: number
  trigger?: 'manual'
}

export async function runBotConsolidationNow(
  dataRoot: string,
  botId: string,
  opts?: RunBotConsolidationNowOpts,
): Promise<ConsolidationCycleResult | { ok: false; reason: string; botId: string }> {
  if (!dataRoot || !botId) {
    return { ok: false, reason: 'invalid_args', botId: String(botId ?? '') }
  }
  if (cancelledBots.has(botId)) {
    return { ok: false, reason: 'cancelled', botId }
  }
  const key = botKey(dataRoot, botId)
  if (runningBots.has(key)) {
    return { ok: false, reason: 'busy', botId }
  }
  const st = _state && resolve(_state.dataRoot) === resolve(dataRoot) ? _state : null
  const nowMs =
    typeof opts?.nowMs === 'number' ? opts.nowMs : st ? st.nowFn() : Date.now()
  const completeOnce = opts?.completeOnce ?? st?.completeOnce

  runningBots.add(key)
  try {
    const result = await runConsolidationCycle({
      dataRoot,
      botId,
      trigger: 'manual',
      nowMs,
      completeOnce,
    })
    if (didMutate(result)) {
      try {
        st?.onBotMemoryChanged?.(botId)
      } catch {
        /* ignore */
      }
    }
    return result
  } finally {
    runningBots.delete(key)
  }
}

// Test-only reset helper (not exported in the barrel surface? kept local).
export function _resetConsolidationSchedulerForTests(): void {
  clearTimers()
  _state = null
  cancelledBots.clear()
  runningBots.clear()
}
