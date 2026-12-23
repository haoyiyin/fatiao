// scheduler.ts — host-owned due engine, fire logic, 15s tick and guide helpers.
//
// Faithful TypeScript port of PART 2 of apps/desktop/resources/plugins/automation/
// backend.js. No Electron imports.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  DEFAULT_BOT_ID,
  getDataRoot,
  getPluginJob,
  hostCall,
  isSafeSlug,
  listPluginJobs,
  normalizeBotId,
  patchPluginJob,
  healStalePluginRuns as healStalePluginRunsImpl,
  pluginJobsFilePath,
  recordPluginRun,
  savePluginJobs,
  setClaimReleaser,
  setInFlightChecker,
  type AutomationSchedule,
  type PluginJob,
} from './store'

// ── Module-scoped tick state ──

let _timer: ReturnType<typeof setInterval> | null = null
let _tickCount = 0
let _tickInFlight = false
const inFlightPlugin = new Set<string>()

setClaimReleaser((ids) => {
  for (const id of ids) inFlightPlugin.delete(id)
})
setInFlightChecker((id) => inFlightPlugin.has(id))

export function getTickCount(): number {
  return _tickCount
}

// ── Due engine ──

export const MIN_INTERVAL_MS = 30_000

function parseHHmm(s: string): { h: number; m: number } | null {
  const m = /^(\d{2}):(\d{2})$/.exec(s)
  if (!m) return null
  const h = Number(m[1])
  const mi = Number(m[2])
  if (h > 23 || mi > 59) return null
  return { h, m: mi }
}

const TZ_CACHE = new Map<string, boolean>()
function isValidTz(tz: string): boolean {
  const cached = TZ_CACHE.get(tz)
  if (cached !== undefined) return cached
  try {
    Intl.DateTimeFormat('en-US', { timeZone: tz })
    TZ_CACHE.set(tz, true)
    return true
  } catch {
    TZ_CACHE.set(tz, false)
    return false
  }
}
function resolveTimeZone(tz?: string): string | undefined {
  if (!tz) return undefined
  return isValidTz(tz) ? tz : undefined
}

function zonedParts(ms: number, timeZone?: string) {
  const tz = resolveTimeZone(timeZone)
  const date = new Date(ms)
  if (!tz) {
    return {
      y: date.getFullYear(),
      mo: date.getMonth() + 1,
      d: date.getDate(),
      h: date.getHours(),
      mi: date.getMinutes(),
      dow: date.getDay(),
    }
  }
  const fmt = Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
  const parts = fmt.formatToParts(date)
  const map: Record<string, string> = {}
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value
  }
  const dowMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }
  return {
    y: Number(map.year),
    mo: Number(map.month),
    d: Number(map.day),
    h: Number(map.hour),
    mi: Number(map.minute),
    dow: dowMap[map.weekday] ?? 0,
  }
}

function sameCalendarDay(aMs: number, bMs: number, timeZone?: string): boolean {
  const a = zonedParts(aMs, timeZone)
  const b = zonedParts(bMs, timeZone)
  return a.y === b.y && a.mo === b.mo && a.d === b.d
}

function getTzOffsetMinutes(epochMs: number, tz: string): number {
  const fmt = Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'longOffset' })
  const parts = fmt.formatToParts(new Date(epochMs))
  const namePart = parts.find((p) => p.type === 'timeZoneName')
  if (!namePart) return 0
  return parseGmtOffset(namePart.value)
}
function parseGmtOffset(s: string): number {
  const m = /^GMT([+-])(\d{1,2}):?(\d{2})$/.exec(s)
  if (!m) return 0
  const sign = m[1] === '+' ? 1 : -1
  const hours = Number(m[2])
  const minutes = Number(m[3])
  return sign * (hours * 60 + minutes)
}

function resolveOnceFireAtMs(at: string, timeZone?: string, _nowMs?: number): number | null {
  if (/[Zz]$|[+-]\d{2}:\d{2}$/.test(at)) {
    const ms = Date.parse(at)
    return Number.isNaN(ms) ? null : ms
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(at)
  if (!m) {
    const ms = Date.parse(at)
    return Number.isNaN(ms) ? null : ms
  }
  const y = Number(m[1])
  const mo = Number(m[2]) - 1
  const d = Number(m[3])
  const h = Number(m[4])
  const mi = Number(m[5])
  const tz = resolveTimeZone(timeZone)
  if (!tz) {
    return new Date(y, mo, d, h, mi, 0, 0).getTime()
  }
  const utcEpoch = Date.UTC(y, mo, d, h, mi, 0, 0)
  const offsetMinutes = getTzOffsetMinutes(utcEpoch, tz)
  const corrected = utcEpoch - offsetMinutes * 60_000
  const offset2 = getTzOffsetMinutes(corrected, tz)
  if (offset2 !== offsetMinutes) {
    return corrected - (offset2 - offsetMinutes) * 60_000
  }
  return corrected
}

export function isAutomationDue(schedule: AutomationSchedule, nowMs: number, lastRunAt: number | null | undefined): boolean {
  const kind = schedule.kind
  if (kind === 'interval') {
    if (lastRunAt == null) return false
    const ms = Math.max(schedule.intervalMs, MIN_INTERVAL_MS)
    return nowMs - lastRunAt >= ms
  }
  if (kind === 'daily') {
    const parsed = parseHHmm(schedule.dailyAt)
    if (!parsed) return false
    const targetMin = parsed.h * 60 + parsed.m
    const nowParts = zonedParts(nowMs, schedule.timeZone)
    const nowMin = nowParts.h * 60 + nowParts.mi
    if (nowMin < targetMin) return false
    if (lastRunAt != null && sameCalendarDay(lastRunAt, nowMs, schedule.timeZone)) return false
    return true
  }
  if (kind === 'weekly') {
    const days = schedule.days
    if (!days || days.length === 0) return false
    const parsed = parseHHmm(schedule.at)
    if (!parsed) return false
    const targetMin = parsed.h * 60 + parsed.m
    const nowParts = zonedParts(nowMs, schedule.timeZone)
    if (!days.includes(nowParts.dow)) return false
    const nowMin = nowParts.h * 60 + nowParts.mi
    if (nowMin < targetMin) return false
    if (lastRunAt != null && sameCalendarDay(lastRunAt, nowMs, schedule.timeZone)) return false
    return true
  }
  if (kind === 'once') {
    if (lastRunAt != null) return false
    const fireAt = resolveOnceFireAtMs(schedule.at, schedule.timeZone, nowMs)
    if (fireAt == null) return false
    return nowMs >= fireAt
  }
  return false
}

// ── Legacy default guide job (#183, retired in #275) ──

export const GUIDE_JOB_ID = 'automation-guide-default'
export const GUIDE_JOB_NAME = 'Getting started'
export const GUIDE_JOB_NAME_KEY = 'plugin.automation.job.guide.name'
export const GUIDE_DAILY_AT = '21:00'
export const GUIDE_FIRST_RUN_DELAY_MS = 90_000

const _legacyGuideIds = new Set([GUIDE_JOB_ID])

/** @deprecated #275 removed the shipped guide job. */
export function seedDefaultGuideJob(): boolean {
  return false
}

export function mainChatLooksEmpty(dataRoot: string): boolean {
  try {
    const json = JSON.parse(readFileSync(join(dataRoot, 'sessions', 'index.json'), 'utf-8'))
    const items = Array.isArray(json?.items) ? json.items : []
    return !items.some((it: any) => it && typeof it.firstMessageAt === 'number' && it.draft !== true)
  } catch {
    return true
  }
}

export function pruneLegacyGuideJob(): string[] {
  let raw: any
  try {
    raw = JSON.parse(readFileSync(pluginJobsFilePath(), 'utf-8'))
  } catch {
    return []
  }
  const items = Array.isArray(raw?.items) ? raw.items : null
  if (!items) return []
  const removed: string[] = []
  const kept: unknown[] = []
  for (const job of items) {
    const id = job && typeof job === 'object' ? (job as any).id : undefined
    if (typeof id === 'string' && _legacyGuideIds.has(id)) removed.push(id)
    else kept.push(job)
  }
  if (removed.length === 0) return []
  try {
    savePluginJobs(kept)
    console.log('[automation] pruned retired guide job(s):', removed.join(','))
  } catch (err: any) {
    console.warn('[automation] guide prune not written:', err && err.message)
    return []
  }
  return removed
}

// ── Fire logic ──

export const MAIN_CHAT_ID = 'main'

function mainChatId(botId: string): string {
  const safe = normalizeBotId(botId)
  return safe === DEFAULT_BOT_ID ? MAIN_CHAT_ID : `main_${safe}`
}

function genAutoSessionId(botId: string): string {
  const rnd = Math.floor(Math.random() * 0x100000000)
    .toString(16)
    .padStart(8, '0')
  return `auto_${normalizeBotId(botId)}_${Date.now().toString(36)}_${rnd}`
}

function jobSessionIdFor(job: PluginJob): string {
  const botId = normalizeBotId(job.botId)
  return job.targetSession === 'new' ? genAutoSessionId(botId) : mainChatId(botId)
}

function botDefaultModel(botId: string): { providerId: string; modelId: string } | null {
  try {
    const root = getDataRoot()
    if (!root) return null
    const json = JSON.parse(readFileSync(join(root, 'bots', 'bots.json'), 'utf-8'))
    const rows = Array.isArray(json?.bots) ? json.bots : []
    const rec = rows.find((b: any) => b && b.id === botId)
    const m = rec && rec.defaultModel
    if (!m || typeof m.providerId !== 'string' || typeof m.modelId !== 'string') return null
    return { providerId: m.providerId, modelId: m.modelId }
  } catch {
    return null
  }
}

function buildAgentGoal(job: PluginJob): string {
  if (job.kind !== 'agent') return ''
  const goal = (job.goal ?? '').trim()
  const skillRaw = (job.skillSlug ?? '').trim()
  const skill = skillRaw && isSafeSlug(skillRaw) ? skillRaw : ''
  if (skill && goal) return `使用技能「${skill}」执行以下任务：\n${goal}`
  if (skill) return `按照技能「${skill}」执行其描述的任务。`
  return goal
}

export async function firePluginJob(jobId: string, opts?: { force?: boolean }): Promise<void> {
  if (inFlightPlugin.has(jobId)) return
  inFlightPlugin.add(jobId)
  try {
    const job = getPluginJob(jobId)
    if (!job || (!job.enabled && !(opts && opts.force))) return
    if (job.kind !== 'plugin') return

    const fullName = `plugin.${job.pluginSlug}.${job.toolName}`
    const def = await hostCall('getPluginToolDef', { name: fullName })
    if (!def) {
      console.warn(`[automation] plugin job ${job.id}: tool not found (${fullName}); skipping`)
      const at = Date.now()
      recordPluginRun(jobId, { at, status: 'skipped', tool: fullName, message: 'tool not found' })
      patchPluginJob(jobId, { lastRunAt: at })
      return
    }

    const at = Date.now()
    const botId = normalizeBotId(job.botId)
    const sessionId = jobSessionIdFor(job)
    const ensured: any = await hostCall('ensureSessionDir', { sessionId, botId })
    const runSessionId = ensured && typeof ensured.sessionId === 'string' ? ensured.sessionId : sessionId
    recordPluginRun(jobId, { at, status: 'running', tool: fullName, sessionId: runSessionId })
    patchPluginJob(jobId, { lastRunAt: at })
    if (job.schedule.kind === 'once') {
      patchPluginJob(jobId, { enabled: false })
    }

    const result: any = await hostCall('invokePluginTool', {
      name: fullName,
      args: job.args ?? {},
      ctx: { id: runSessionId, runId: '' },
    })
    const status = result && result.ok ? 'ok' : 'fail'
    recordPluginRun(jobId, {
      at,
      status,
      tool: fullName,
      sessionId: runSessionId,
      message: result && result.ok ? undefined : result && result.message,
    })
  } catch {
    const latest = getPluginJob(jobId)
    if (latest && latest.lastRunAt != null) {
      recordPluginRun(jobId, { at: latest.lastRunAt, status: 'fail', message: 'unexpected error' })
    } else {
      recordPluginRun(jobId, { at: Date.now(), status: 'fail', message: 'unexpected error' })
    }
  } finally {
    inFlightPlugin.delete(jobId)
  }
}

export async function fireAgentJob(jobId: string, opts?: { force?: boolean }): Promise<void> {
  if (inFlightPlugin.has(jobId)) return
  inFlightPlugin.add(jobId)
  try {
    const job = getPluginJob(jobId)
    if (!job || (!job.enabled && !(opts && opts.force))) return
    if (job.kind !== 'agent') return

    const goalStr = buildAgentGoal(job)
    if (!goalStr) {
      const at = Date.now()
      recordPluginRun(jobId, { at, status: 'skipped', message: 'empty goal' })
      patchPluginJob(jobId, { lastRunAt: at })
      return
    }

    const at = Date.now()
    const botId = normalizeBotId(job.botId)
    const sessionId = jobSessionIdFor(job)
    const permissionMode = job.permissionMode ?? { approvals: 'skip' }
    const ensured: any = await hostCall('ensureSessionDir', { sessionId, permissionMode, botId })
    const runSessionId = ensured && typeof ensured.sessionId === 'string' ? ensured.sessionId : sessionId
    recordPluginRun(jobId, { at, status: 'running', sessionId: runSessionId })
    patchPluginJob(jobId, { lastRunAt: at })
    if (job.schedule.kind === 'once') {
      patchPluginJob(jobId, { enabled: false })
    }

    const runOpts: Record<string, unknown> = {
      sessionId: runSessionId,
      goal: goalStr,
      permissionMode,
      hiddenUserTurn: true,
      botId,
    }
    if (job.modelOverride) {
      runOpts.modelOverride = job.modelOverride
    } else {
      const botModel = botDefaultModel(botId)
      if (botModel) runOpts.modelOverride = botModel
    }
    const result: any = await hostCall('agentRun', runOpts)
    const status = result && result.ok ? 'ok' : 'fail'
    recordPluginRun(jobId, {
      at,
      status,
      sessionId: runSessionId,
      message: result && result.ok ? undefined : result && result.message,
    })
  } catch {
    const latest = getPluginJob(jobId)
    const at = latest?.lastRunAt ?? Date.now()
    recordPluginRun(jobId, { at, status: 'fail', message: 'unexpected error' })
  } finally {
    inFlightPlugin.delete(jobId)
  }
}

// ── Tick ──

async function tick(): Promise<void> {
  if (!getDataRoot()) return
  if (_tickInFlight) return
  _tickInFlight = true
  try {
    _tickCount += 1
    healStale()
    const now = Date.now()
    const fires: Promise<void>[] = []
    for (const job of listPluginJobs()) {
      if (!job.enabled) continue
      if (inFlightPlugin.has(job.id)) continue
      if (!isAutomationDue(job.schedule, now, job.lastRunAt)) continue
      fires.push(job.kind === 'agent' ? fireAgentJob(job.id) : firePluginJob(job.id))
    }
    if (fires.length > 0) await Promise.allSettled(fires)
  } finally {
    _tickInFlight = false
  }
}

function healStale(): void {
  // Imported lazily below to avoid an import cycle at module init.
  healStalePluginRunsImpl()
}


export function startTick(): void {
  if (_timer) return
  try {
    healStale()
  } catch {
    // ignore heal errors
  }
  _tickCount = 0
  tick()
  _timer = setInterval(tick, 15_000)
}

export function stopTick(): void {
  if (_timer) {
    clearInterval(_timer)
    _timer = null
  }
}

