// Pure helpers for AutomationSchedule isDue logic.
// No side effects; no Node/Electron deps beyond Intl (available in Node 14+).
import type { AutomationSchedule } from './automationsStore'

// ── Constants ──

export const MIN_INTERVAL_MS = 30_000

// ── HH:mm parser ──

export function parseHHmm(s: string): { h: number; m: number } | null {
  const m = /^(\d{2}):(\d{2})$/.exec(s)
  if (!m) return null
  const h = Number(m[1])
  const mi = Number(m[2])
  if (h > 23 || mi > 59) return null
  return { h, m: mi }
}

// ── Timezone helpers ──

const TZ_CACHE = new Map<string, boolean>()

function isValidTz(tz: string): boolean {
  const cached = TZ_CACHE.get(tz)
  if (cached !== undefined) return cached
  try {
    // Intl.DateTimeFormat throws RangeError for invalid TZ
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

export interface ZonedParts {
  y: number
  mo: number // 1..12
  d: number // 1..31
  h: number // 0..23
  mi: number // 0..59
  dow: number // 0=Sun..6=Sat (JS getDay)
}

/**
 * Get wall-clock calendar parts for epoch `ms` in the given IANA timezone.
 * Falls back to host local if tz is missing or invalid.
 */
export function zonedParts(ms: number, timeZone?: string): ZonedParts {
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

/**
 * True when aMs and bMs fall on the same calendar day in the given TZ (or local).
 */
export function sameCalendarDay(aMs: number, bMs: number, timeZone?: string): boolean {
  const a = zonedParts(aMs, timeZone)
  const b = zonedParts(bMs, timeZone)
  return a.y === b.y && a.mo === b.mo && a.d === b.d
}

// ── Once: resolve fire-at epoch ──

/**
 * Resolve the epoch (ms) at which a `once` automation should fire.
 *
 * - If `at` has explicit Z or ±offset → parse as instant (Date.parse).
 * - Else if `at` matches `YYYY-MM-DDTHH:mm` → treat as wall-clock in timeZone/local.
 *   Uses a simple 2-pass approach: UTC parts then adjust by TZ offset delta.
 * - Returns null if `at` cannot be parsed.
 */
export function resolveOnceFireAtMs(
  at: string,
  timeZone: string | undefined,
  _nowMs: number,
): number | null {
  // 1) Try instant parse if ISO-8601 with offset
  if (/[Zz]$|[+-]\d{2}:\d{2}$/.test(at)) {
    const ms = Date.parse(at)
    return Number.isNaN(ms) ? null : ms
  }

  // 2) Wall-clock: YYYY-MM-DDTHH:mm
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(at)
  if (!m) {
    // Last resort: just try Date.parse
    const ms = Date.parse(at)
    return Number.isNaN(ms) ? null : ms
  }

  const y = Number(m[1])
  const mo = Number(m[2]) - 1 // JS month 0-indexed
  const d = Number(m[3])
  const h = Number(m[4])
  const mi = Number(m[5])

  const tz = resolveTimeZone(timeZone)

  if (!tz) {
    // Local timezone: straightforward
    const local = new Date(y, mo, d, h, mi, 0, 0)
    return local.getTime()
  }

  // Build UTC epoch from parts, then correct by TZ offset difference.
  // Step A: treat parts as UTC → get rough epoch
  const utcEpoch = Date.UTC(y, mo, d, h, mi, 0, 0)

  // Step B: get the target TZ offset at that rough epoch (in minutes)
  const offsetMinutes = getTzOffsetMinutes(utcEpoch, tz)

  // Step C: Adjust: UTC = wall - offset.  So correct epoch = utcEpoch - offsetMinutes * 60_000
  const corrected = utcEpoch - offsetMinutes * 60_000

  // Step D (ponytail): one refinement pass in case the offset changed across DST boundary at the corrected time
  const offset2 = getTzOffsetMinutes(corrected, tz)
  if (offset2 !== offsetMinutes) {
    return corrected - (offset2 - offsetMinutes) * 60_000
  }

  return corrected
}

/** Get timezone offset from UTC in MINUTES (positive = east of UTC) for a given epoch. */
function getTzOffsetMinutes(epochMs: number, tz: string): number {
  const fmt = Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    timeZoneName: 'longOffset',
  })
  const parts = fmt.formatToParts(new Date(epochMs))
  // timeZoneName looks like "GMT+08:00" or "GMT-05:00"
  const namePart = parts.find((p) => p.type === 'timeZoneName')
  if (!namePart) return 0
  const tzStr = namePart.value // e.g. "GMT+08:00" or "GMT+5:30" or "UTC"
  return parseGmtOffset(tzStr)
}

function parseGmtOffset(s: string): number {
  // "GMT+08:00", "GMT-5:30", "UTC" (treated as 0)
  const m = /^GMT([+-])(\d{1,2}):?(\d{2})$/.exec(s)
  if (!m) return 0
  const sign = m[1] === '+' ? 1 : -1
  const hours = Number(m[2])
  const minutes = Number(m[3])
  return sign * (hours * 60 + minutes)
}

// ── isDue ──

export function isAutomationDue(
  schedule: AutomationSchedule,
  nowMs: number,
  lastRunAt: number | null | undefined,
): boolean {
  const kind = schedule.kind

  // ── interval ──
  if (kind === 'interval') {
    if (lastRunAt == null) return false
    const ms = Math.max(schedule.intervalMs, MIN_INTERVAL_MS)
    return nowMs - lastRunAt >= ms
  }

  // ── daily ──
  if (kind === 'daily') {
    const parsed = parseHHmm(schedule.dailyAt)
    if (!parsed) return false
    const targetMin = parsed.h * 60 + parsed.m

    const nowParts = zonedParts(nowMs, schedule.timeZone)
    const nowMin = nowParts.h * 60 + nowParts.mi
    if (nowMin < targetMin) return false

    if (lastRunAt != null && sameCalendarDay(lastRunAt, nowMs, schedule.timeZone)) {
      return false
    }
    return true
  }

  // ── weekly ──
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

    if (lastRunAt != null && sameCalendarDay(lastRunAt, nowMs, schedule.timeZone)) {
      return false
    }
    return true
  }

  // ── once ──
  if (kind === 'once') {
    if (lastRunAt != null) return false // already fired/claimed
    const fireAt = resolveOnceFireAtMs(schedule.at, schedule.timeZone, nowMs)
    if (fireAt == null) return false
    return nowMs >= fireAt
  }

  // ── unknown kind ──
  return false
}
