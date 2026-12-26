/**
 * Antigravity ACP usage parser & classifier — pure functions, no HTTP.
 *
 * Contract: parse `agy usage` / `agy -p /usage` stdout strictly.
 * Zero direct Google HTTP calls allowed anywhere in this file.
 */

import type { OAuthModelDef } from '../types.js'

export const MIN_AGY_VERSION = '1.5.19' as const
export const DEFAULT_MIN_AGY_VERSION = MIN_AGY_VERSION

let _minAgyVersion: string = MIN_AGY_VERSION

export function setMinAgyVersion(version: string): void {
  if (typeof version !== 'string') throw new Error('Antigravity CLI version must be a string')
  const trimmed = version.trim()
  if (!trimmed) throw new Error('Antigravity CLI version must not be empty')
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) throw new Error('Antigravity CLI version must not contain whitespace or control characters')
  _minAgyVersion = trimmed
}

export function getMinAgyVersion(): string {
  return _minAgyVersion
}

export const ANTIGRAVITY_THINKING_LEVEL_MAP = Object.freeze({
  minimal: 'minimal',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
} as const)

export const ANTIGRAVITY_FALLBACK_MODELS: readonly OAuthModelDef[] = [
  { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)', api: 'openai-completions', reasoning: true, thinkingLevelMap: { ...ANTIGRAVITY_THINKING_LEVEL_MAP }, input: ['text', 'image'], contextWindow: 1_000_000, maxTokens: 65_536 },
  { id: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)', api: 'openai-completions', reasoning: true, thinkingLevelMap: { ...ANTIGRAVITY_THINKING_LEVEL_MAP }, input: ['text', 'image'], contextWindow: 1_000_000, maxTokens: 65_536 },
  { id: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)', api: 'openai-completions', reasoning: true, thinkingLevelMap: { ...ANTIGRAVITY_THINKING_LEVEL_MAP }, input: ['text', 'image'], contextWindow: 1_000_000, maxTokens: 65_536 },
  { id: 'claude-sonnet-5-5-medium', name: 'Claude Sonnet 5.5 (Medium)', api: 'openai-completions', reasoning: true, thinkingLevelMap: { ...ANTIGRAVITY_THINKING_LEVEL_MAP }, input: ['text', 'image'], contextWindow: 200_000, maxTokens: 64_000 },
  { id: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 (Medium)', api: 'openai-completions', reasoning: true, thinkingLevelMap: { ...ANTIGRAVITY_THINKING_LEVEL_MAP }, input: ['text', 'image'], contextWindow: 200_000, maxTokens: 64_000 },
  { id: 'gemini-3-pro-preview', name: 'Gemini 3 Pro (Preview)', api: 'openai-completions', reasoning: true, thinkingLevelMap: { ...ANTIGRAVITY_THINKING_LEVEL_MAP }, input: ['text', 'image'], contextWindow: 1_000_000, maxTokens: 65_536 },
  { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', api: 'openai-completions', reasoning: true, thinkingLevelMap: { ...ANTIGRAVITY_THINKING_LEVEL_MAP }, input: ['text', 'image'], contextWindow: 1_000_000, maxTokens: 65_536 },
  { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', api: 'openai-completions', reasoning: true, thinkingLevelMap: { ...ANTIGRAVITY_THINKING_LEVEL_MAP }, input: ['text', 'image'], contextWindow: 1_000_000, maxTokens: 65_536 },
  { id: 'gpt-oss-120b', name: 'GPT-OSS 120B', api: 'openai-completions', reasoning: true, thinkingLevelMap: { ...ANTIGRAVITY_THINKING_LEVEL_MAP }, input: ['text', 'image'], contextWindow: 131_072, maxTokens: 32_768 },
]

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

  if (/not logged in|unauthenticated|login required|not signed in|sign[- ]?in required|please sign in|sign in to (?:view|continue)/i.test(text)) {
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

function errorSnapshot(error: string, actionUrl?: string): QuotaSnapshot {
  return {
    providerId: 'google-antigravity-acp',
    status: 'error',
    windows: [],
    source: 'unavailable',
    error,
    actionUrl,
  }
}

function extractUsageGroups(data: unknown): unknown[] {
  if (Array.isArray(data)) return data
  if (!data || typeof data !== 'object') return []
  const obj = data as Record<string, unknown>
  if (Array.isArray(obj.groups)) return obj.groups
  const command = obj.command
  if (command && typeof command === 'object') {
    const commandData = (command as Record<string, unknown>).data
    if (commandData && typeof commandData === 'object' && Array.isArray((commandData as Record<string, unknown>).groups)) {
      return (commandData as Record<string, unknown>).groups as unknown[]
    }
  }
  if (obj.data && typeof obj.data === 'object' && Array.isArray((obj.data as Record<string, unknown>).groups)) {
    return (obj.data as Record<string, unknown>).groups as unknown[]
  }
  return []
}

function stringField(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = obj[key]
    if (typeof value === 'string' && value.trim()) return value
  }
  return undefined
}

function remainingFractionOf(bucket: Record<string, unknown>): number | undefined {
  const raw = bucket.remaining_fraction ?? bucket.remainingFraction
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined
}

function hasExplicitWindow(bucket: Record<string, unknown>): boolean {
  const window = bucket.window
  if (typeof window === 'string' && window.trim()) return true
  const hasModelId =
    (typeof bucket.modelId === 'string' && bucket.modelId.trim().length > 0) ||
    (typeof bucket.model_id === 'string' && bucket.model_id.trim().length > 0)
  return typeof bucket.id === 'string' && bucket.id.trim().length > 0 && !hasModelId
}

function shortGroupLabel(groupName: string): string {
  const trimmed = groupName.trim()
  if (/claude\s*(?:and|&|\/)\s*gpt/i.test(trimmed)) return 'Claude/GPT'
  const stripped = trimmed.replace(/\s+models?$/i, '')
  return stripped || trimmed
}

function windowSuffix(bucket: Record<string, unknown>, rawKey: string): { suffix: string; spanSeconds?: number } {
  const lower = rawKey.toLowerCase()
  if (lower.includes('weekly') || lower.includes('7d')) {
    return { suffix: '7d', spanSeconds: 604_800 }
  }
  if (lower.includes('5h') || /5[-_ ]?hour/i.test(rawKey)) {
    return { suffix: '5h', spanSeconds: 18_000 }
  }
  const fallback =
    (typeof bucket.window === 'string' && bucket.window.trim()) ||
    (typeof bucket.name === 'string' && bucket.name.trim()) ||
    rawKey ||
    'window'
  return { suffix: fallback }
}

function rawWindowKey(bucket: Record<string, unknown>, groupName: string): string {
  return (
    stringField(bucket, ['window', 'id', 'name', 'description']) ??
    groupName
  )
}

export function parseAntigravityUsageReport(rawStdout: string): QuotaSnapshot {
  const cleaned = stripGlogLines(rawStdout.trim())
  if (!cleaned) {
    return errorSnapshot('Empty response from agy usage command.')
  }

  let data: unknown
  try {
    data = typeof cleaned === 'string' ? JSON.parse(cleaned) : undefined
  } catch {
    return errorSnapshot('Failed to parse agy usage JSON output.')
  }

  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const envelope = data as Record<string, unknown>
    const errorField = typeof envelope.error === 'string' ? envelope.error.trim() : ''
    const statusUpper = typeof envelope.status === 'string' ? envelope.status.toUpperCase() : ''
    if (statusUpper === 'ERROR' || errorField.length > 0) {
      const errText =
        errorField ||
        (typeof envelope.message === 'string' && envelope.message.trim()) ||
        `agy usage returned error status ${String(envelope.status ?? 'ERROR')}`
      const classified = classifyAgyError(errText)
      return errorSnapshot(classified.message, classified.actionUrl)
    }
  }

  const groups = extractUsageGroups(data)
  if (!Array.isArray(groups) || groups.length === 0) {
    return errorSnapshot('No quota groups found in agy usage report.')
  }

  const windows: QuotaWindow[] = []
  let hasMeasuredBuckets = false

  for (const group of groups) {
    if (!group || typeof group !== 'object') continue
    const groupRecord = group as Record<string, unknown>
    const groupName = typeof groupRecord.name === 'string' && groupRecord.name.trim() ? groupRecord.name : 'Unknown Pool'
    const buckets = Array.isArray(groupRecord.buckets) ? groupRecord.buckets : []

    const validBuckets = buckets.filter((b: unknown) => {
      if (!b || typeof b !== 'object') return false
      const bucket = b as Record<string, unknown>
      if (bucket.disabled === true) return false
      return remainingFractionOf(bucket) !== undefined
    }) as Record<string, unknown>[]

    if (validBuckets.length === 0) continue

    hasMeasuredBuckets = true
    const slug = groupName.replace(/\s+/g, '-').toLowerCase()

    if (validBuckets.some(hasExplicitWindow)) {
      const shortGroup = shortGroupLabel(groupName)
      const explicitModels = validBuckets
        .map((b) => stringField(b, ['model_id', 'modelId']))
        .filter((m): m is string => typeof m === 'string' && m.length > 0)
      for (const bucket of validBuckets) {
        const frac = remainingFractionOf(bucket) ?? 1
        const used = Math.round((1 - Math.max(0, Math.min(1, frac))) * 10000) / 100
        const rawKey = rawWindowKey(bucket, groupName)
        const { suffix, spanSeconds } = windowSuffix(bucket, rawKey)
        const resetTime = stringField(bucket, ['reset_time', 'resetTime'])
        const id = stringField(bucket, ['id']) || `pool-${slug}-${suffix}`
        const name = validBuckets.length > 1 ? `${shortGroup} · ${suffix}` : groupName
        windows.push({
          id,
          name,
          used,
          resetsAt: resetTime,
          spanSeconds,
          limit: 100,
          status: used >= 100 ? 'rejected' : used >= 80 ? 'warn' : 'ok',
          pool: groupName,
          ...(explicitModels.length > 0 ? { models: explicitModels } : {}),
        })
      }
      continue
    }

    const maxUsed = validBuckets.reduce((acc: number, bucket: Record<string, unknown>) => {
      const frac = remainingFractionOf(bucket) ?? 1
      const used = Math.round((1 - frac) * 1e8) / 1e6
      return Math.max(acc, used)
    }, 0)

    const resetTime = stringField(validBuckets[0], ['reset_time', 'resetTime']) ??
      validBuckets.map((b) => stringField(b, ['reset_time', 'resetTime'])).find(Boolean)
    const status: 'ok' | 'warn' | 'rejected' = maxUsed >= 100 ? 'rejected' : maxUsed >= 80 ? 'warn' : 'ok'

    windows.push({
      id: `pool-${slug}`,
      name: groupName,
      used: maxUsed,
      resetsAt: typeof resetTime === 'string' ? resetTime : undefined,
      status,
      pool: groupName,
      models: validBuckets
        .map((b) => stringField(b, ['model_id', 'modelId']))
        .filter((m): m is string => typeof m === 'string' && m.length > 0),
    })
  }

  if (!hasMeasuredBuckets) {
    return errorSnapshot('No active quota buckets measured; agy may need upgrade or re-auth.')
  }

  return {
    providerId: 'google-antigravity-acp',
    status: 'ok',
    windows,
    source: 'active',
    readAt: new Date().toISOString(),
  }
}

function finitePositive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function inferModelLimits(hint: string): { contextWindow: number; maxTokens: number } {
  const lower = hint.toLowerCase()
  if (lower.includes('gemini')) return { contextWindow: 1_000_000, maxTokens: 65_536 }
  if (lower.includes('claude')) return { contextWindow: 200_000, maxTokens: 64_000 }
  if (lower.includes('gpt')) return { contextWindow: 131_072, maxTokens: 32_768 }
  return { contextWindow: 200_000, maxTokens: 65_536 }
}

function extractJsonModelList(data: unknown): unknown[] | null {
  if (Array.isArray(data)) return data
  if (!data || typeof data !== 'object') return null
  const obj = data as Record<string, unknown>
  if (Array.isArray(obj.models)) return obj.models
  if (Array.isArray(obj.data)) return obj.data
  if (obj.data && typeof obj.data === 'object') {
    const nested = obj.data as Record<string, unknown>
    if (Array.isArray(nested.models)) return nested.models
  }
  if (obj.command && typeof obj.command === 'object') {
    const commandData = (obj.command as Record<string, unknown>).data
    if (commandData && typeof commandData === 'object') {
      const nested = commandData as Record<string, unknown>
      if (Array.isArray(nested.models)) return nested.models
      if (Array.isArray(commandData)) return commandData as unknown[]
    }
    if (Array.isArray(commandData)) return commandData as unknown[]
  }
  return null
}

function modelFromJsonItem(item: unknown): OAuthModelDef | null {
  if (!item || typeof item !== 'object') return null
  const record = item as Record<string, unknown>
  const id = stringField(record, ['slug', 'id'])
  if (!id) return null
  const name = stringField(record, ['display_name', 'displayName', 'name']) ?? id
  const limits = inferModelLimits(`${id} ${name}`)
  const contextWindow =
    finitePositive(record.context_window ?? record.contextWindow) ?? limits.contextWindow
  const maxTokens = finitePositive(record.max_tokens ?? record.maxTokens) ?? limits.maxTokens
  return {
    id,
    name,
    api: 'openai-completions',
    reasoning: true,
    thinkingLevelMap: { ...ANTIGRAVITY_THINKING_LEVEL_MAP },
    input: ['text', 'image'],
    contextWindow,
    maxTokens,
  }
}

function modelFromColumnarLine(line: string): OAuthModelDef | null {
  const match = line.match(/^(\S+)(?:\t+|\s{2,})(.+)$/)
  if (!match) return null
  const id = match[1].trim()
  const name = match[2].trim()
  if (!name) return null
  if (!/^[a-z0-9][a-z0-9._:-]{1,120}$/i.test(id)) return null
  if (!/[0-9.\-]/.test(id)) return null
  const limits = inferModelLimits(`${id} ${name}`)
  return {
    id,
    name,
    api: 'openai-completions',
    reasoning: true,
    thinkingLevelMap: { ...ANTIGRAVITY_THINKING_LEVEL_MAP },
    input: ['text', 'image'],
    contextWindow: limits.contextWindow,
    maxTokens: limits.maxTokens,
  }
}

export function parseAntigravityModelsOutput(rawStdout: string): OAuthModelDef[] {
  const cleaned = stripGlogLines(rawStdout)
  if (!cleaned) return []

  const models: OAuthModelDef[] = []
  const seen = new Set<string>()
  const push = (model: OAuthModelDef | null) => {
    if (!model || seen.has(model.id)) return
    seen.add(model.id)
    models.push(model)
  }

  let parsedJson: unknown
  let isJson = false
  try {
    parsedJson = JSON.parse(cleaned)
    isJson = true
  } catch {
    isJson = false
  }

  if (isJson) {
    const list = extractJsonModelList(parsedJson)
    if (!list) return []
    for (const item of list) push(modelFromJsonItem(item))
    return models
  }

  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    if (/^(fetching|loading|downloading|resolving|checking)\b/i.test(line)) continue
    if (/^error\s*[:!]/i.test(line) || /^fatal\s*:/i.test(line)) continue
    if (/^[-=_*~]{3,}$/.test(line)) continue
    const firstToken = line.split(/\s+/)[0]?.toUpperCase() ?? ''
    if (
      firstToken === 'MODEL' ||
      firstToken === 'MODELS' ||
      firstToken === 'ID' ||
      firstToken === 'AVAILABLE' ||
      firstToken === 'SLUG' ||
      firstToken === 'NAME'
    ) {
      continue
    }
    push(modelFromColumnarLine(line))
  }

  return models
}
