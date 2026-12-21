/**
 * MiniMax quota parser — pure functions, no HTTP.
 *
 * Parses `GET /v1/token_plan/remains` (`QuotaModelRemain`) into Fatiao's
 * QuotaSnapshot, aligned with MiniMax-AI/cli's `src/utils/quota.ts`.
 *
 * The wire field `current_interval_usage_count` / `current_weekly_usage_count`
 * is reported by some plans as a *used* count and by others as a *remaining*
 * count, so the reported number is disambiguated against
 * `current_*_remaining_percent` (1% tolerance) instead of trusting either
 * reading blindly.
 *
 * Ring contract (see `renderer/src/layout/quotaRingModel.ts`):
 * `computeRingMetrics()` divides `used / limit` unless `limit === 100`, where
 * `used` is already a percentage; `buildRingTooltip()` prints `amount/limit`.
 * Windows therefore carry `used` as a percentage with `limit: 100`, and the raw
 * counts go into `note` so the tooltip never prints `200/100`.
 */

import type { QuotaSnapshot, QuotaWindow } from '../types.js'

const PROVIDER_ID = 'minimax-oauth'
const PERCENT_TOLERANCE = 1

const TEXT_MODEL_RE = /general|minimax-m(?=\d)|\bm[234](?=$|[^a-z0-9])/i
const MEDIA_MODEL_RE = /video|speech|music|image|hailuo/i

const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000
const WEEK_SECONDS = 7 * 24 * 3600

/** Raw `model_remains[]` entry as returned by MiniMax (see brief's wire schema). */
interface QuotaModelRemain {
  model_name?: string
  start_time?: number
  end_time?: number
  remains_time?: number
  current_interval_total_count?: number
  current_interval_usage_count?: number
  current_interval_remaining_percent?: number | string
  current_interval_used_percent?: number | string
  current_interval_status?: number
  current_weekly_total_count?: number
  current_weekly_usage_count?: number
  current_weekly_remaining_percent?: number | string
  current_weekly_used_percent?: number | string
  current_weekly_status?: number
  weekly_start_time?: number
  weekly_end_time?: number
  weekly_remains_time?: number
  weekly_boost_permille?: number
}

export interface MiniMaxQuotaCounts {
  used: number
  remaining: number
  total: number
}

export function parsePercentValue(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw.trim().replace(/%$/, '').trim())
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function toFiniteNumber(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw.trim())
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function roundPercent(value: number): number {
  return Math.round(value * 10) / 10
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function modelNameOf(entry: QuotaModelRemain): string {
  return typeof entry.model_name === 'string' ? entry.model_name.trim() : ''
}

/**
 * Resolve the ambiguous `*_usage_count` wire field into used/remaining counts.
 *
 * When `remainingPercent` is finite both readings of `reportedCount` are
 * compared against it; only a reading within 1 percentage point wins. Neither
 * reading matching means the payload is inconsistent, so the window is dropped
 * rather than guessed at. Without a percent field, `reportedCount` is treated
 * as the remaining count (the reading MiniMax CLI defaults to).
 */
export function resolveMiniMaxQuotaCounts(
  reportedCount: number,
  total: number,
  remainingPercent?: number | null,
): MiniMaxQuotaCounts | undefined {
  if (!Number.isFinite(reportedCount) || !Number.isFinite(total)) return undefined
  if (total <= 0) return undefined
  if (reportedCount < 0 || reportedCount > total) return undefined

  if (typeof remainingPercent === 'number' && Number.isFinite(remainingPercent)) {
    const asRemainingPct = (reportedCount / total) * 100
    const asUsedPct = ((total - reportedCount) / total) * 100
    if (Math.abs(asRemainingPct - remainingPercent) <= PERCENT_TOLERANCE) {
      return { used: total - reportedCount, remaining: reportedCount, total }
    }
    if (Math.abs(asUsedPct - remainingPercent) <= PERCENT_TOLERANCE) {
      return { used: reportedCount, remaining: total - reportedCount, total }
    }
    return undefined
  }

  return { used: total - reportedCount, remaining: reportedCount, total }
}

/** "not in plan" entries report nothing but unlimited placeholders. */
function isNotInPlan(entry: QuotaModelRemain): boolean {
  return (
    entry.current_interval_total_count === 0 &&
    entry.current_weekly_total_count === 0 &&
    entry.current_interval_status === 3 &&
    entry.current_weekly_status === 3
  )
}

function pickPrimaryEntry(entries: QuotaModelRemain[]): QuotaModelRemain | undefined {
  const textEntry = entries.find((entry) => TEXT_MODEL_RE.test(modelNameOf(entry)))
  if (textEntry) return textEntry
  const nonMediaEntry = entries.find((entry) => !MEDIA_MODEL_RE.test(modelNameOf(entry)))
  if (nonMediaEntry) return nonMediaEntry
  return entries[0]
}

/** Model names belonging to the primary bucket (text/general vs. media). */
function collectModels(entries: QuotaModelRemain[], primary: QuotaModelRemain): string[] {
  const primaryName = modelNameOf(primary)
  const primaryIsText = TEXT_MODEL_RE.test(primaryName)
  const models: string[] = []
  for (const entry of entries) {
    if (entry !== primary) {
      const name = modelNameOf(entry)
      if (name === '') continue
      const matchesBucket = primaryIsText ? TEXT_MODEL_RE.test(name) : !MEDIA_MODEL_RE.test(name)
      if (!matchesBucket) continue
    }
    const name = modelNameOf(entry)
    if (name !== '' && !models.includes(name)) models.push(name)
  }
  return models
}

function resolveSpan(startRaw: unknown, endRaw: unknown): { name: string; spanSeconds?: number } {
  const start = toFiniteNumber(startRaw)
  const end = toFiniteNumber(endRaw)
  if (start !== undefined && end !== undefined && end > start) {
    const ms = end - start
    const spanSeconds = Math.round(ms / 1000)
    if (ms >= DAY_MS && ms % DAY_MS === 0) return { name: `${ms / DAY_MS}d`, spanSeconds }
    if (ms >= HOUR_MS && ms < DAY_MS) return { name: `${Math.round(ms / HOUR_MS)}h`, spanSeconds }
    return { name: 'Interval', spanSeconds }
  }
  return { name: 'Interval' }
}

function resolveResetIso(endRaw: unknown, remainsRaw: unknown, nowMs: number): string | undefined {
  const end = toFiniteNumber(endRaw)
  if (end !== undefined && end > 0) return new Date(end).toISOString()
  const remains = toFiniteNumber(remainsRaw)
  if (remains !== undefined && remains > 0) return new Date(nowMs + remains).toISOString()
  return undefined
}

function statusFor(reportedStatus: number | undefined, usedPct: number): QuotaWindow['status'] {
  if (reportedStatus === 2 || usedPct >= 100) return 'rejected'
  if (usedPct >= 80) return 'warn'
  return 'ok'
}

function buildIntervalWindow(
  primary: QuotaModelRemain,
  nowMs: number,
  models: string[],
): QuotaWindow | undefined {
  const span = resolveSpan(primary.start_time, primary.end_time)
  const base: QuotaWindow = { id: 'minimax-interval', name: span.name }
  if (span.spanSeconds !== undefined && span.spanSeconds > 0) base.spanSeconds = span.spanSeconds
  if (models.length > 0) base.models = models

  if (primary.current_interval_status === 3) {
    return { ...base, status: 'unlimited' }
  }

  const remainingPct = parsePercentValue(primary.current_interval_remaining_percent)
  const intervalUsedPct = parsePercentValue(primary.current_interval_used_percent)
  const total = toFiniteNumber(primary.current_interval_total_count)
  const reported = toFiniteNumber(primary.current_interval_usage_count)
  const counts =
    total !== undefined && reported !== undefined
      ? resolveMiniMaxQuotaCounts(reported, total, remainingPct)
      : undefined

  let usedPct: number | undefined
  if (remainingPct !== undefined) {
    usedPct = clamp(100 - remainingPct, 0, 100)
  } else if (intervalUsedPct !== undefined) {
    usedPct = clamp(intervalUsedPct, 0, 100)
  } else if (counts) {
    usedPct = clamp((counts.used / counts.total) * 100, 0, 100)
  }
  if (usedPct === undefined) return undefined

  const resetsAt = resolveResetIso(primary.end_time, primary.remains_time, nowMs)
  const window: QuotaWindow = {
    ...base,
    used: roundPercent(usedPct),
    limit: 100,
    status: statusFor(primary.current_interval_status, usedPct),
  }
  if (resetsAt) window.resetsAt = resetsAt
  if (counts) window.note = `${counts.used}/${counts.total}`
  return window
}

function formatBoostPermille(boostPermille: number): string {
  const factor = boostPermille / 1000
  return Number.isInteger(factor) ? String(factor) : factor.toFixed(2).replace(/0+$/, '')
}

function buildWeeklyWindow(
  primary: QuotaModelRemain,
  nowMs: number,
  models: string[],
): QuotaWindow | undefined {
  const reportedStatus = toFiniteNumber(primary.current_weekly_status)
  const weeklyTotal = toFiniteNumber(primary.current_weekly_total_count)
  const weeklyRemainingPct = parsePercentValue(primary.current_weekly_remaining_percent)
  const weeklyUsedPct = parsePercentValue(primary.current_weekly_used_percent)
  const hasWeekly =
    primary.current_weekly_status !== undefined ||
    (weeklyTotal ?? 0) > 0 ||
    weeklyRemainingPct !== undefined ||
    weeklyUsedPct !== undefined
  if (!hasWeekly) return undefined

  const base: QuotaWindow = { id: 'minimax-weekly', name: 'Weekly' }
  if (models.length > 0) base.models = models

  if (reportedStatus === 3) {
    return { ...base, status: 'unlimited', spanSeconds: WEEK_SECONDS }
  }

  const boostPermille = toFiniteNumber(primary.weekly_boost_permille)
  const reported = toFiniteNumber(primary.current_weekly_usage_count)
  const counts =
    weeklyTotal !== undefined && reported !== undefined
      ? resolveMiniMaxQuotaCounts(reported, weeklyTotal, weeklyRemainingPct)
      : undefined

  let usedPct: number | undefined
  const noteParts: string[] = []
  if (weeklyRemainingPct !== undefined) {
    let remainingPct = weeklyRemainingPct
    if (boostPermille !== undefined && boostPermille > 0) {
      remainingPct = remainingPct * (boostPermille / 1000)
      if (boostPermille > 1000) noteParts.push(`Weekly boost ×${formatBoostPermille(boostPermille)}`)
    }
    usedPct = 100 - clamp(remainingPct, 0, 100)
  } else if (weeklyUsedPct !== undefined) {
    usedPct = clamp(weeklyUsedPct, 0, 100)
  } else if (counts) {
    usedPct = clamp((counts.used / counts.total) * 100, 0, 100)
  }
  if (usedPct === undefined) return undefined

  if (counts) noteParts.push(`${counts.used}/${counts.total}`)

  const resetsAt = resolveResetIso(primary.weekly_end_time, primary.weekly_remains_time, nowMs)
  const window: QuotaWindow = {
    ...base,
    used: roundPercent(usedPct),
    limit: 100,
    status: statusFor(reportedStatus, usedPct),
  }
  if (resetsAt) window.resetsAt = resetsAt
  if (noteParts.length > 0) window.note = noteParts.join('; ')
  return window
}

/**
 * Parse `GET /v1/token_plan/remains` into a quota snapshot.
 *
 * Emits at most two windows: the current interval (`minimax-interval`, e.g.
 * `5h`) and the weekly plan (`minimax-weekly`). Entries for models that are not
 * part of the plan are skipped, and media buckets (video/speech/music/image)
 * are only used when no text bucket exists.
 */
export function parseMiniMaxQuotaResponse(
  payload: unknown,
  opts?: { nowMs?: number; usageUrl?: string },
): QuotaSnapshot {
  const nowMs = opts?.nowMs ?? Date.now()
  const usageUrl = opts?.usageUrl

  if (!payload || typeof payload !== 'object') {
    return {
      providerId: PROVIDER_ID,
      status: 'error',
      windows: [],
      source: 'unavailable',
      usageUrl,
      error: 'Invalid or empty MiniMax quota response.',
    }
  }

  const data = payload as Record<string, unknown>
  const rawRemains = Array.isArray(data.model_remains) ? data.model_remains : []
  const entries = rawRemains
    .filter((entry): entry is QuotaModelRemain => isRecord(entry))
    .filter((entry) => !isNotInPlan(entry))

  const primary = pickPrimaryEntry(entries)
  const windows: QuotaWindow[] = []

  if (primary) {
    const models = collectModels(entries, primary)
    const intervalWindow = buildIntervalWindow(primary, nowMs, models)
    if (intervalWindow) windows.push(intervalWindow)
    const weeklyWindow = buildWeeklyWindow(primary, nowMs, models)
    if (weeklyWindow) windows.push(weeklyWindow)
  }

  if (windows.length === 0) {
    return {
      providerId: PROVIDER_ID,
      status: 'unavailable',
      windows: [],
      source: 'unavailable',
      usageUrl,
    }
  }

  return {
    providerId: PROVIDER_ID,
    status: 'ok',
    windows,
    source: 'active',
    readAt: new Date(nowMs).toISOString(),
    usageUrl,
  }
}
