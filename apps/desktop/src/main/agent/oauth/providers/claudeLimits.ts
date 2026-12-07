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
