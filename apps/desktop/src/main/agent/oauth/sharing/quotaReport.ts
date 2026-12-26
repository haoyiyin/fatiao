/**
 * Pure, privacy-safe projection of an OAuth QuotaSnapshot into the
 * secret-free DTO reported to FatiaoAI over `provider.inventory`.
 *
 * Only sanitized quota amounts/windows and validated reset timestamps leave
 * the desktop. Account labels, URLs, actions, credentials and raw emails are
 * never copied.
 */
import type { QuotaSnapshot, QuotaWindow } from '../types'
import type { DesktopReportedQuota, DesktopReportedQuotaWindow } from './types'

const MAX_NUM = 1e12
const MAX_SPAN_SECONDS = 316_224_000
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/g
const EMAIL_RE = /[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g

const QUOTA_WINDOW_STATUSES = new Set(['ok', 'warn', 'rejected', 'unlimited', 'unavailable'])
const QUOTA_SOURCES = new Set(['active', 'passive', 'unavailable'])

function scrubText(raw: unknown, max: number): string | undefined {
  if (typeof raw !== 'string') return undefined
  let s = raw.replace(CONTROL_CHARS_RE, '')
  s = s
    .replace(/fatiao_node_[A-Za-z0-9._-]*/gi, '[REDACTED]')
    .replace(/fatiaoai_[A-Za-z0-9._-]*/gi, '[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]*/g, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9._-]*/g, '[REDACTED]')
    .replace(/\bgh[op]_[A-Za-z0-9_-]*/gi, '[REDACTED]')
    .replace(/\bxoxb-[A-Za-z0-9_-]*/gi, '[REDACTED]')
    .replace(/\bBearer(?:\s+[A-Za-z0-9._~+/-]+=*)?/gi, '[REDACTED]')
    .replace(EMAIL_RE, '[REDACTED]')
  s = s.replace(/\s+/g, ' ').trim()
  if (!s) return undefined
  return s.length > max ? s.slice(0, max).trim() : s
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function validTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const s = value.trim()
  if (!s || !Number.isFinite(Date.parse(s))) return undefined
  return s
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function buildQuotaWindow(raw: QuotaWindow): DesktopReportedQuotaWindow | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const id = scrubText(raw.id, 64)
  const name = scrubText(raw.name, 64)
  if (!id && !name) return undefined
  const out: DesktopReportedQuotaWindow = { id: id ?? '', name: name ?? '' }
  const used = finiteNumber(raw.used)
  if (used !== undefined) out.used = clamp(used, 0, MAX_NUM)
  const limit = finiteNumber(raw.limit)
  if (limit !== undefined && limit > 0 && limit <= MAX_NUM) out.limit = limit
  const amount = finiteNumber(raw.amount)
  if (amount !== undefined) out.amount = clamp(amount, -MAX_NUM, MAX_NUM)
  const unit = scrubText(raw.unit, 24)
  if (unit) out.unit = unit
  const display = scrubText(raw.display, 64)
  if (display) out.display = display
  const resetsAt = validTimestamp(raw.resetsAt)
  if (resetsAt) out.resetsAt = resetsAt
  const spanSeconds = finiteNumber(raw.spanSeconds)
  if (spanSeconds !== undefined && Number.isInteger(spanSeconds) && spanSeconds >= 0 && spanSeconds <= MAX_SPAN_SECONDS) {
    out.spanSeconds = spanSeconds
  }
  if (typeof raw.status === 'string' && QUOTA_WINDOW_STATUSES.has(raw.status)) {
    out.status = raw.status as DesktopReportedQuotaWindow['status']
  }
  const pool = scrubText(raw.pool, 64)
  if (pool) out.pool = pool
  const model = scrubText(raw.model, 64)
  if (model) out.model = model
  if (Array.isArray(raw.models)) {
    const seen = new Set<string>()
    const models: string[] = []
    for (const rawModel of raw.models) {
      if (models.length >= 16) break
      const m = scrubText(rawModel, 64)
      if (!m || seen.has(m)) continue
      seen.add(m)
      models.push(m)
    }
    if (models.length > 0) out.models = models
  }
  if (raw.aside === true) out.aside = true
  const note = scrubText(raw.note, 128)
  if (note) out.note = note
  return out
}

export function buildReportedQuota(snap: QuotaSnapshot | null | undefined): DesktopReportedQuota | undefined {
  if (!snap) return undefined
  const rawWindows = Array.isArray(snap.windows) ? snap.windows : []
  if (snap.status === 'loading' && rawWindows.length === 0) return undefined

  let status: DesktopReportedQuota['status']
  if (snap.status === 'loading') status = 'ok'
  else if (snap.status === 'ok' || snap.status === 'unavailable' || snap.status === 'expired' || snap.status === 'error') status = snap.status
  else status = 'unavailable'

  const readAt = validTimestamp(snap.readAt)
  const plan = scrubText(snap.plan, 64)
  const rawError = scrubText(snap.error, 160)
  const error = status === 'error' || status === 'expired' ? rawError : undefined

  const windows: DesktopReportedQuotaWindow[] = []
  for (const raw of rawWindows) {
    if (windows.length >= 16) break
    const w = buildQuotaWindow(raw)
    if (w) windows.push(w)
  }

  let source: DesktopReportedQuota['source']
  if (typeof snap.source === 'string' && QUOTA_SOURCES.has(snap.source)) {
    source = snap.source as DesktopReportedQuota['source']
  }

  if (status === 'unavailable' && windows.length === 0 && !error) {
    return {
      status: 'unavailable',
      source: 'unavailable',
      ...(readAt ? { readAt } : {}),
      ...(snap.stale === true ? { stale: true } : {}),
      ...(plan ? { plan } : {}),
    }
  }

  const out: DesktopReportedQuota = { status }
  if (source) out.source = source
  if (readAt) out.readAt = readAt
  if (snap.stale === true) out.stale = true
  if (plan) out.plan = plan
  if (error) out.error = error
  if (windows.length > 0) out.windows = windows
  return out
}

export function reportedQuotaSignature(quota: DesktopReportedQuota | undefined): string {
  if (!quota) return ''
  return JSON.stringify({
    status: quota.status,
    stale: quota.stale === true,
    plan: quota.plan ?? null,
    error: quota.error ?? null,
    windows: (quota.windows ?? []).map((w) => [
      w.id ?? '',
      w.name ?? '',
      w.used ?? null,
      w.limit ?? null,
      w.display ?? null,
      w.resetsAt ?? null,
      w.status ?? null,
      w.pool ?? null,
      w.aside === true,
      w.note ?? null,
    ]),
  })
}
