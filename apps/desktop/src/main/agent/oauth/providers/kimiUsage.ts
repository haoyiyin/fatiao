/**
 * Kimi usage parser — pure functions, no HTTP.
 *
 * Handles both `limits[]` and top-level `usage` shapes from GET /usages.
 */

import type { QuotaSnapshot } from '../types.js'

export function parseKimiUsageResponse(payload: unknown, opts?: { nowMs?: number; usageUrl?: string }): QuotaSnapshot {
  const nowMs = opts?.nowMs ?? Date.now()
  const windows: any[] = []

  if (!payload || typeof payload !== 'object') {
    return {
      providerId: 'kimi-oauth',
      status: 'error',
      windows: [],
      source: 'unavailable',
      error: 'Invalid or empty Kimi usage response.',
    }
  }

  const data = payload as Record<string, unknown>

  // Try limits[] first (proto-style with window + detail)
  const limits = Array.isArray(data.limits) ? data.limits : null
  if (limits && limits.length > 0) {
    for (const item of limits) {
      if (!item || typeof item !== 'object') continue
      const windowDef = item.window as Record<string, unknown> | undefined
      const detail = item.detail as Record<string, unknown> | undefined
      if (!windowDef || !detail) continue

      const duration = (windowDef.duration as number) || 1
      const timeUnitRaw = (windowDef.timeUnit as string) || ''
      const spanSeconds = mapTimeUnitToSeconds(timeUnitRaw, duration)
      const display = formatWindowLabel(timeUnitRaw, duration)

      const { used, limit } = computeUsed(detail)
      const resetTimeRaw = detail.resetTime ?? detail.reset_time
      const resetsAt = normalizeResetTime(resetTimeRaw, nowMs)

      let status: 'ok' | 'warn' | 'rejected' = 'ok'
      if (limit > 0) {
        const pct = (used / limit) * 100
        if (pct >= 100) status = 'rejected'
        else if (pct >= 80) status = 'warn'
      }

      const noteParts: string[] = []
      const booster = (item.booster_wallet as number) ?? (item.boosterWallet as number)
      if (booster !== undefined && booster !== null) {
        noteParts.push(`Booster wallet: ${toNumberString(booster)}`)
      }

      windows.push({
        id: `kimi-${timeUnitRaw.toLowerCase()}-${duration}`,
        name: display,
        used,
        limit,
        resetsAt,
        spanSeconds,
        status,
        unit: timeUnitRaw.toUpperCase().replace('TIME_UNIT_', ''),
        note: noteParts.length > 0 ? noteParts.join('; ') : undefined,
      })
    }
  }

  // Ratio-based windows from `usages` (Kimi Plus/Pro monthly + 5h caps)
  const usages = data.usages
  if (usages && typeof usages === 'object' && !Array.isArray(usages)) {
    const usagesObj = usages as Record<string, unknown>

    const hasShortRolling = windows.some(
      (w) => typeof w.spanSeconds === 'number' && w.spanSeconds <= 86400,
    )
    if (!hasShortRolling) {
      const fiveHour = parseRatioWindow(usagesObj.limit_5h, {
        nowMs,
        id: 'kimi-5h',
        name: '5h',
        spanSeconds: 18000,
        unit: 'HOUR',
      })
      if (fiveHour) windows.push(fiveHour)
    }

    const hasMonthly = windows.some(
      (w) =>
        w.unit === 'MONTH' ||
        (typeof w.spanSeconds === 'number' && w.spanSeconds >= 28 * 86400),
    )
    if (!hasMonthly) {
      const code = parseRatioWindow(usagesObj.limit_month_code, {
        nowMs,
        id: 'kimi-monthly',
        name: 'Monthly',
        spanSeconds: 2592000,
        unit: 'MONTH',
      })
      const total = parseRatioWindow(usagesObj.limit_month_total, {
        nowMs,
        id: 'kimi-monthly',
        name: 'Monthly',
        spanSeconds: 2592000,
        unit: 'MONTH',
      })
      let monthly: any | undefined
      if (code && total) monthly = code.used >= total.used ? code : total
      else monthly = code ?? total
      if (monthly) windows.push(monthly)
    }
  }

  // Fallback to top-level usage
  if (windows.length === 0 && data.usage) {
    const usage = data.usage as Record<string, unknown>
    const { used, limit } = computeUsed(usage)
    const resetTimeRaw = usage.resetTime ?? usage.reset_time
    const resetsAt = normalizeResetTime(resetTimeRaw, nowMs)

    let status: 'ok' | 'warn' | 'rejected' = 'ok'
    if (limit > 0) {
      const pct = (used / limit) * 100
      if (pct >= 100) status = 'rejected'
      else if (pct >= 80) status = 'warn'
    }

    const noteParts: string[] = []
    const booster = (usage.booster_wallet as number) ?? (usage.boosterWallet as number)
    if (booster !== undefined && booster !== null) {
      noteParts.push(`Booster wallet: ${toNumberString(booster)}`)
    }

    windows.push({
      id: 'kimi-top-level',
      name: 'Total Usage',
      used,
      limit,
      resetsAt,
      status,
      note: noteParts.length > 0 ? noteParts.join('; ') : undefined,
    })
  }

  if (windows.length === 0) {
    return {
      providerId: 'kimi-oauth',
      status: 'error',
      windows: [],
      source: 'unavailable',
      error: 'No usable quota windows in Kimi usage response.',
    }
  }

  return {
    providerId: 'kimi-oauth',
    status: 'ok',
    windows,
    source: 'active',
    readAt: new Date().toISOString(),
    ...(opts?.usageUrl ? { usageUrl: opts.usageUrl } : {}),
  }
}

function toFiniteNumber(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'string' && v.trim() !== '') { const n = Number(v.trim()); return Number.isFinite(n) ? n : undefined; }
  return undefined;
}
function computeUsed(detail: Record<string, unknown>): { used: number; limit: number } {
  const limit = toFiniteNumber(detail.limit) ?? 0;
  const remaining = toFiniteNumber(detail.remaining);
  const usedRaw = toFiniteNumber(detail.used);
  const usedPercent = toFiniteNumber(detail.used_percent);
  const remainingPercent = toFiniteNumber(detail.remaining_percent);
  let used: number;
  if (usedRaw !== undefined) used = usedRaw;
  else if (limit > 0 && remaining !== undefined) used = Math.max(0, limit - remaining);
  else if (usedPercent !== undefined && limit > 0) used = (usedPercent / 100) * limit;
  else if (remainingPercent !== undefined && limit > 0) used = ((100 - remainingPercent) / 100) * limit;
  else if (usedPercent !== undefined) used = usedPercent;
  else if (remainingPercent !== undefined) used = Math.max(0, 100 - remainingPercent);
  else used = 0;
  return { used: Number.isFinite(used) ? used : 0, limit: Number.isFinite(limit) ? limit : 0 };
}
function toNumberString(v: unknown): string {
  if (typeof v === 'number') return String(v)
  if (typeof v === 'string') return v.trim()
  return '0'
}

export const TIME_UNIT_MINUTE = 'TIME_UNIT_MINUTE' as const
export const TIME_UNIT_HOUR = 'TIME_UNIT_HOUR' as const
export const TIME_UNIT_DAY = 'TIME_UNIT_DAY' as const
export const TIME_UNIT_MONTH = 'TIME_UNIT_MONTH' as const

function mapTimeUnitToSeconds(unit: string, duration: number): number {
  const u = unit.toUpperCase().replace('TIME_UNIT_', '')
  if (u === TIME_UNIT_MINUTE.replace('TIME_UNIT_', '')) return duration * 60
  if (u === TIME_UNIT_HOUR.replace('TIME_UNIT_', '')) return duration * 3600
  if (u === TIME_UNIT_DAY.replace('TIME_UNIT_', '')) return duration * 86400
  if (u === TIME_UNIT_MONTH.replace('TIME_UNIT_', '')) return duration * 2592000 // approx
  return duration * 3600 // default hour
}

function parseRatioWindow(
  entry: unknown,
  opts: { nowMs: number; id: string; name: string; spanSeconds: number; unit: string },
): any | undefined {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined
  const obj = entry as Record<string, unknown>
  const ratio = toFiniteNumber(obj.used_ratio ?? obj.usedRatio)
  if (ratio === undefined || ratio < 0) return undefined
  const clamped = Math.min(1, ratio)
  const used = Math.round(clamped * 1000) / 10
  let status: 'ok' | 'warn' | 'rejected' = 'ok'
  if (used >= 100) status = 'rejected'
  else if (used >= 80) status = 'warn'
  return {
    id: opts.id,
    name: opts.name,
    used,
    limit: 100,
    resetsAt: normalizeResetTime(obj.reset_time ?? obj.resetTime, opts.nowMs),
    spanSeconds: opts.spanSeconds,
    unit: opts.unit,
    status,
  }
}

function formatWindowLabel(unit: string, duration: number): string {
  const u = unit.toUpperCase()
  if (u === TIME_UNIT_MINUTE) {
    if (duration >= 60 && duration % 60 === 0) return `${duration / 60}h`
    return `${duration}m`
  }
  if (u === TIME_UNIT_HOUR) return `${duration}h`
  if (u === TIME_UNIT_DAY) return `${duration}d`
  if (u === TIME_UNIT_MONTH) return 'Monthly'
  return `${duration}h`
}

function normalizeResetTime(raw: unknown, nowMs: number): string | undefined {
  if (!raw) return undefined
  if (typeof raw === 'string') {
    if (/^\d{4}-\d{2}-\d{2}T/.test(raw)) {
      const d = new Date(raw)
      if (!isNaN(d.getTime())) return d.toISOString()
    }
    const secs = parseFloat(raw)
    if (secs > 0) {
      if (secs < 1e12) return new Date(secs * 1000).toISOString()
      return new Date(secs).toISOString()
    }
  }
  if (typeof raw === 'number') {
    if (raw < 1e12) return new Date(raw * 1000).toISOString()
    return new Date(raw).toISOString()
  }
  return undefined
}
