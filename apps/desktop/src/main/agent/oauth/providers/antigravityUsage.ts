/**
 * Antigravity ACP usage parser & classifier — pure functions, no HTTP.
 *
 * Contract: parse `agy usage` / `agy -p /usage` stdout strictly.
 * Zero direct Google HTTP calls allowed anywhere in this file.
 */

export const MIN_AGY_VERSION = '1.5.19' as const

export function compareSemver(a: string, b: string): number {
  const pa = a.replace(/^v/, '').split('.').map((x) => parseInt(x, 10))
  const pb = b.replace(/^v/, '').split('.').map((x) => parseInt(x, 10))
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const va = pa[i] ?? 0
    const vb = pb[i] ?? 0
    if (va !== vb) return va > vb ? 1 : -1
  }
  return 0
}

export function stripGlogLines(raw: string): string {
  const lines = raw.split(/\r?\n/).filter((line) => !/^[IWEF]\d{4}\s+\d{2}:\d{2}:\d{2}/.test(line))
  if (lines.length === 0) return ''
  return lines.join('\n').trim()
}

export type AgyErrorClass = {
  kind: 'LICENSE_REFUSED' | 'ACCOUNT_DISABLED_REFUSED' | 'VALIDATION_REQUIRED' | 'AUTH_REQUIRED' | 'UNKNOWN'
  message: string
  actionUrl?: string
}

export function classifyAgyError(text: string): AgyErrorClass {
  if (/license_refused/i.test(text) || /#3501/.test(text)) {
    return {
      kind: 'LICENSE_REFUSED',
      message: 'Google Antigravity license refused (403 #3501): check Workspace account, region, VPN, or update agy CLI.',
      actionUrl: undefined,
    }
  }

  if (/account_disabled|tos disabled/i.test(text)) {
    return {
      kind: 'ACCOUNT_DISABLED_REFUSED',
      message: 'Account disabled by Google. Review Terms of Service status.',
      actionUrl: undefined,
    }
  }

  const validationMatch = text.match(/validation_required|validation required/i)
  if (validationMatch) {
    const urlMatch = text.match(/(https:\/\/[^\s"'<>]+)/)
    if (urlMatch && !urlMatch[1].includes('support.google.com')) {
      return {
        kind: 'VALIDATION_REQUIRED',
        message: 'Validation required before use.',
        actionUrl: urlMatch[1],
      }
    }
    return {
      kind: 'VALIDATION_REQUIRED',
      message: 'Validation required before use.',
      actionUrl: undefined,
    }
  }

  if (/not logged in|unauthenticated|login required/i.test(text)) {
    return {
      kind: 'AUTH_REQUIRED',
      message: 'Authentication required. Sign in via agy acp --login.',
      actionUrl: undefined,
    }
  }

  return {
    kind: 'UNKNOWN',
    message: text.slice(0, 200),
    actionUrl: undefined,
  }
}

export type QuotaWindow = {
  id: string
  name: string
  used?: number
  resetsAt?: string
  spanSeconds?: number
  status?: 'ok' | 'warn' | 'rejected' | 'unlimited' | 'unavailable'
  display?: string
  amount?: number
  limit?: number
  unit?: string
  pool?: string
  model?: string
  aside?: boolean
  models?: string[]
  note?: string
}

export type QuotaSnapshot = {
  providerId: string
  status: 'ok' | 'loading' | 'unavailable' | 'expired' | 'error'
  plan?: string
  accountLabel?: string
  windows: QuotaWindow[]
  source: 'active' | 'passive' | 'unavailable'
  readAt?: string
  stale?: boolean
  usageUrl?: string
  error?: string
  actionUrl?: string
  actionLabel?: string
}

export function parseAntigravityUsageReport(rawStdout: string): QuotaSnapshot {
  const cleaned = stripGlogLines(rawStdout.trim())
  if (!cleaned) {
    return {
      providerId: 'google-antigravity-acp',
      status: 'error',
      windows: [],
      source: 'unavailable',
      error: 'Empty response from agy usage command.',
    }
  }

  let data: unknown
  try {
    data = typeof cleaned === 'string' ? JSON.parse(cleaned) : undefined
  } catch {
    return {
      providerId: 'google-antigravity-acp',
      status: 'error',
      windows: [],
      source: 'unavailable',
      error: 'Failed to parse agy usage JSON output.',
    }
  }

  const groups = Array.isArray(data) ? data : Array.isArray((data as any).groups) ? (data as any).groups : []
  if (!Array.isArray(groups) || groups.length === 0) {
    return {
      providerId: 'google-antigravity-acp',
      status: 'error',
      windows: [],
      source: 'unavailable',
      error: 'No quota groups found in agy usage report.',
    }
  }

  const windows: QuotaWindow[] = []
  let hasMeasuredBuckets = false

  for (const group of groups) {
    if (!group || typeof group !== 'object') continue
    const groupName = (group as any).name || 'Unknown Pool'
    const buckets = Array.isArray((group as any).buckets) ? (group as any).buckets : []

    const validBuckets = buckets.filter(
      (b: unknown) => b && typeof b === 'object' && !(b as any).disabled && typeof (b as any).remainingFraction === 'number',
    ) as Record<string, unknown>[]

    if (validBuckets.length === 0) continue

    hasMeasuredBuckets = true
    const maxUsed = validBuckets.reduce((acc: number, b: Record<string, unknown>) => {
      const frac = (b as any).remainingFraction ?? 1
      const used = Math.round((1 - frac) * 1e8) / 1e6
      return Math.max(acc, used)
    }, 0)

    const resetTime = validBuckets.find((b) => (b as any).resetTime)?.resetTime
    const status: 'ok' | 'warn' | 'rejected' = maxUsed >= 100 ? 'rejected' : maxUsed >= 80 ? 'warn' : 'ok'

    windows.push({
      id: `pool-${groupName.replace(/\s+/g, '-').toLowerCase()}`,
      name: groupName,
      used: maxUsed,
      resetsAt: typeof resetTime === 'string' ? resetTime : undefined,
      status,
      pool: groupName,
      models: validBuckets.map((b) => (typeof (b as any).modelId === 'string' ? (b as any).modelId : undefined) || 'unknown').filter(Boolean),
    })
  }

  if (!hasMeasuredBuckets) {
    return {
      providerId: 'google-antigravity-acp',
      status: 'error',
      windows: [],
      source: 'unavailable',
      error: 'No active quota buckets measured; agy may need upgrade or re-auth.',
    }
  }

  return {
    providerId: 'google-antigravity-acp',
    status: 'ok',
    windows,
    source: 'active',
    readAt: new Date().toISOString(),
  }
}
