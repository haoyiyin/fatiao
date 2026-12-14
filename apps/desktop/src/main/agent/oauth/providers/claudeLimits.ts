/**
 * Claude rate limit header parser + CLI usage output parser.
 *
 * Parse Anthropic `anthropic-ratelimit-unified-*` headers and `claude -p /usage` outputs.
 */

import type { QuotaWindow, QuotaSnapshot } from '../types'

export function parseClaudeRateLimitHeaders(
  headers: Headers | Record<string, string> | Map<string, string>,
  opts?: { nowMs?: number; noFiveHour?: boolean },
): QuotaWindow[] {
  let h: Record<string, string>
  if (headers instanceof Headers) {
    h = Object.fromEntries(headers.entries())
  } else if (headers instanceof Map) {
    h = Object.fromEntries(headers)
  } else {
    h = headers
  }
  const nowMs = opts?.nowMs ?? Date.now()
  const windows: QuotaWindow[] = []
  const addWindow = (label: string, utilizationKey: string, resetKey: string, statusKey: string, spanSeconds: number) => {
    const util = h[utilizationKey]
    if (!util) return
    const val = Number(util)
    if (Number.isNaN(val)) return
    const reset = h[resetKey]
    if (!reset) return
    const resetMs = Number(reset) * 1000
    if (!Number.isFinite(resetMs)) return
    const resetsAt = new Date(resetMs).toISOString()
    let status: QuotaWindow['status'] = 'ok'
    const statusVal = h[statusKey]
    if (statusVal === 'allowed_warning') status = 'warn'
    else if (statusVal === 'rejected') status = 'rejected'
    windows.push({
      id: label.toLowerCase().replace(/\s+/g, '-'),
      name: label,
      used: Math.round((val as number) * 10000) / 100,
      resetsAt,
      spanSeconds,
      status,
    })
  }
  const checkAndAdd = (label: string, utilKey: string, resetKey: string, statusKey: string, spanSeconds: number) => {
    // Accept both hyphenated and underscored forms
    const tryKey = (k: string) => {
      // Try original key first, then replace only the last hyphen before utilization/reset/status with underscore
      const parts = k.split('-')
      if (parts.length >= 2) {
        const withUnderscore = parts.slice(0, -1).join('-') + '_' + parts[parts.length - 1]
        return h[k] || h[withUnderscore]
      }
      return h[k]
    }
    let util = tryKey(utilKey)
    if (!util) return
    const val = Number(util)
    if (Number.isNaN(val)) return
    let reset = tryKey(resetKey)
    if (!reset) return
    let statusVal = tryKey(statusKey)
    const resetMs = Number(reset) * 1000
    if (!Number.isFinite(resetMs)) return
    const resetsAt = new Date(resetMs).toISOString()
    let status: QuotaWindow['status'] = 'ok'
    if (statusVal === 'allowed_warning') status = 'warn'
    else if (statusVal === 'rejected') status = 'rejected'
    windows.push({
      id: label.toLowerCase().replace(/\s+/g, '-'),
      name: label,
      used: Math.round((val as number) * 10000) / 100,
      resetsAt,
      spanSeconds,
      status,
    })
  }
  if (!opts?.noFiveHour) checkAndAdd('5h', 'anthropic-ratelimit-five_hour-utilization', 'anthropic-ratelimit-five_hour-reset', 'anthropic-ratelimit-five_hour-status', 18000)
  checkAndAdd('7d', 'anthropic-ratelimit-seven_day-utilization', 'anthropic-ratelimit-seven_day-reset', 'anthropic-ratelimit-seven_day-status', 604800)
  checkAndAdd('7d · Opus', 'anthropic-ratelimit-seven_day_opus-utilization', 'anthropic-ratelimit-seven_day_opus-reset', 'anthropic-ratelimit-seven_day_opus-status', 604800)
  checkAndAdd('7d · Sonnet', 'anthropic-ratelimit-seven_day_sonnet-utilization', 'anthropic-ratelimit-seven_day_sonnet-reset', 'anthropic-ratelimit-seven_day_sonnet-status', 604800)
  checkAndAdd('7d · Fable', 'anthropic-ratelimit-seven_day_overage_included-utilization', 'anthropic-ratelimit-seven_day_overage_included-reset', 'anthropic-ratelimit-seven_day_overage_included-status', 604800)
  return windows
}

export function parseClaudeCliUsageOutput(
  stdout: string,
  opts?: { nowMs?: number },
): { windows: QuotaWindow[]; plan?: string; enterpriseUsageBased?: boolean; overageNote?: string } {
  const nowMs = opts?.nowMs ?? Date.now()
  const windows: QuotaWindow[] = []
  let plan: string | undefined
  let enterpriseUsageBased = false
  let overageNote: string | undefined
  const lines = stdout.split('\n').map(l => l.trim()).filter(l => l)
  for (const line of lines) {
    if (/enterprise_usage_based/i.test(line)) {
      enterpriseUsageBased = true
      continue
    }
    if (/overage/i.test(line)) {
      overageNote = line
      continue
    }
    if (/plan:/i.test(line)) {
      plan = line.split(':')[1]?.trim()
      continue
    }
    const sessionMatch = line.match(/session:?\s+(\d+)%\s*\(([^)]+)\)/i)
    if (sessionMatch) {
      const used = Number(sessionMatch[1])
      const resetStr = sessionMatch[2].match(/reset at (.+)/)?.[1]
      if (resetStr) {
        const resetDate = new Date(resetStr)
        if (!Number.isNaN(resetDate.getTime())) {
          windows.push({ id: 'session-5h', name: 'Session (5h)', used, resetsAt: resetDate.toISOString(), spanSeconds: 18000, status: used >= 100 ? 'rejected' : 'ok' })
        }
      }
      continue
    }
    const weeklyMatch = line.match(/weekly:?\s+(\d+)%\s*\(([^)]+)\)/i)
    if (weeklyMatch) {
      const used = Number(weeklyMatch[1])
      const resetStr = weeklyMatch[2].match(/reset at (.+)/)?.[1]
      if (resetStr) {
        const resetDate = new Date(resetStr)
        if (!Number.isNaN(resetDate.getTime())) {
          windows.push({ id: 'weekly-7d', name: 'Weekly (7d)', used, resetsAt: resetDate.toISOString(), spanSeconds: 604800, status: used >= 100 ? 'rejected' : 'ok' })
        }
      }
      continue
    }
    const modelMatch = line.match(/(opus|sonnet|fable):?\s+(\d+)%\s*\(([^)]+)\)/i)
    if (modelMatch) {
      const label = modelMatch[1].charAt(0).toUpperCase() + modelMatch[1].slice(1)
      const used = Number(modelMatch[2])
      const resetStr = modelMatch[3].match(/reset at (.+)/)?.[1]
      if (resetStr) {
        const resetDate = new Date(resetStr)
        if (!Number.isNaN(resetDate.getTime())) {
          windows.push({ id: `${label.toLowerCase()}-7d`, name: `Weekly (${label})`, used, resetsAt: resetDate.toISOString(), spanSeconds: 604800, status: used >= 100 ? 'rejected' : 'ok' })
        }
      }
    }
  }
  return { windows, plan, enterpriseUsageBased, overageNote }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function usagePercentOf(obj: Record<string, unknown>): number | undefined {
  for (const key of ['utilization', 'used_percentage', 'percent', 'usedPercent']) {
    const v = obj[key]
    if (typeof v === 'number' && Number.isFinite(v)) return v
    if (typeof v === 'string' && v.trim() !== '') {
      const n = Number(v.trim().replace(/%$/, ''))
      if (Number.isFinite(n)) return n
    }
  }
  return undefined
}

function parseClaudeResetIso(raw: unknown): string | undefined {
  if (raw === null || raw === undefined) return undefined
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw <= 0) return undefined
    const ms = raw < 1e12 ? raw * 1000 : raw
    const d = new Date(ms)
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString()
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed === '') return undefined
    if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed)
      if (n <= 0) return undefined
      const ms = n < 1e12 ? n * 1000 : n
      const d = new Date(ms)
      return Number.isNaN(d.getTime()) ? undefined : d.toISOString()
    }
    const d = new Date(trimmed)
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString()
  }
  return undefined
}

function clamp0to100(v: number): number {
  return Math.min(100, Math.max(0, v))
}

function statusForUsage(raw: number): QuotaWindow['status'] {
  if (raw >= 100) return 'rejected'
  if (raw >= 80) return 'warn'
  return 'ok'
}

function slugIdPart(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

/**
 * Parse `GET /api/oauth/usage` payload into a QuotaSnapshot.
 * Pure function; nullable `resets_at` does not drop a window.
 */
export function parseClaudeOAuthUsageResponse(
  payload: unknown,
  opts?: { nowMs?: number },
): QuotaSnapshot {
  const nowMs = opts?.nowMs ?? Date.now()
  const usageUrl = 'https://claude.ai/settings/usage'
  const windows: QuotaWindow[] = []
  const seen = new Set<string>()
  if (!isRecord(payload)) {
    return { providerId: 'claude-oauth', status: 'unavailable', windows, source: 'unavailable', readAt: new Date(nowMs).toISOString(), usageUrl }
  }
  const addWindow = (id: string, name: string, rawPercent: number | undefined, resetsRaw: unknown, spanSeconds: number) => {
    if (rawPercent === undefined || seen.has(id)) return
    seen.add(id)
    const w: QuotaWindow = {
      id,
      name,
      used: clamp0to100(rawPercent),
      limit: 100,
      spanSeconds,
      status: statusForUsage(rawPercent),
    }
    const resetsAt = parseClaudeResetIso(resetsRaw)
    if (resetsAt) w.resetsAt = resetsAt
    windows.push(w)
  }
  const resetsOf = (o: Record<string, unknown>) => o.resets_at ?? o.reset_at ?? o.resetsAt ?? o.resetAt
  const topLevel: Array<{ keys: string[]; id: string; name: string; span: number }> = [
    { keys: ['five_hour'], id: '5h', name: '5h', span: 18000 },
    { keys: ['seven_day'], id: '7d', name: '7d', span: 604800 },
    { keys: ['seven_day_sonnet'], id: '7d-sonnet', name: '7d · Sonnet', span: 604800 },
    { keys: ['seven_day_opus'], id: '7d-opus', name: '7d · Opus', span: 604800 },
    { keys: ['seven_day_fable', 'fable_seven_day', 'fable_weekly'], id: '7d-fable', name: '7d · Fable', span: 604800 },
  ]
  for (const spec of topLevel) {
    for (const key of spec.keys) {
      const val = payload[key]
      if (val === null || val === undefined) continue
      if (!isRecord(val)) continue
      addWindow(spec.id, spec.name, usagePercentOf(val), resetsOf(val), spec.span)
      break
    }
  }
  const limits = Array.isArray(payload.limits) ? payload.limits : []
  for (const entry of limits) {
    if (!isRecord(entry)) continue
    const kind = typeof entry.kind === 'string' ? entry.kind.trim() : ''
    if (!kind) continue
    let id: string | undefined
    let name: string | undefined
    let span = 604800
    if (kind === 'session') { id = '5h'; name = '5h'; span = 18000 }
    else if (kind === 'five_hour') { id = '5h'; name = '5h'; span = 18000 }
    else if (kind === 'weekly_all' || kind === 'seven_day') { id = '7d'; name = '7d' }
    else if (kind === 'weekly_scoped') {
      const scope = isRecord(entry.scope) ? entry.scope : undefined
      const model = scope && isRecord(scope.model) ? scope.model : undefined
      const displayName = model && typeof model.display_name === 'string' ? model.display_name.trim() : ''
      if (!displayName) continue
      name = `7d · ${displayName}`
      id = `7d-${slugIdPart(displayName)}`
    } else if (kind === 'seven_day_sonnet' || kind === 'weekly_sonnet') { id = '7d-sonnet'; name = '7d · Sonnet' }
    else if (kind === 'seven_day_opus' || kind === 'weekly_opus') { id = '7d-opus'; name = '7d · Opus' }
    else if (kind === 'seven_day_fable' || kind === 'fable_seven_day' || kind === 'fable_weekly' || kind === 'weekly_fable') { id = '7d-fable'; name = '7d · Fable' }
    else {
      // Generic fallback: derive a stable id/name from kind + optional model.
      const scope = isRecord(entry.scope) ? entry.scope : undefined
      const model = scope && isRecord(scope.model) ? scope.model : undefined
      const displayName = model && typeof model.display_name === 'string' ? model.display_name.trim() : ''
      if (displayName) { id = `7d-${slugIdPart(displayName)}`; name = `7d · ${displayName}` }
      else continue
    }
    if (!id || !name) continue
    addWindow(id, name, usagePercentOf(entry), resetsOf(entry), span)
  }
  const has = windows.length > 0
  return {
    providerId: 'claude-oauth',
    status: has ? 'ok' : 'unavailable',
    windows,
    source: has ? 'active' : 'unavailable',
    readAt: new Date(nowMs).toISOString(),
    usageUrl,
  }
}
