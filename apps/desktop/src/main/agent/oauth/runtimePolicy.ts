/**
 * Desktop runtime policy — remote-configurable, strictly validated policy
 * pushed by FatiaoAI over public HTTP (ETag + disk cache) and WebSocket.
 *
 * Invariants:
 *  - The payload is a strict whitelist of scalar/object fields. No URLs,
 *    endpoints, scripts or code fields are ever accepted.
 *  - Version strings and model ids are ASCII-safe; numeric bounds are clamped.
 *  - Missing/corrupt cache files fall back to built-in defaults and never throw.
 *  - The cache file is written atomically (`tmp` + `rename`).
 *  - This module has no Electron dependency so selfchecks run with plain tsx.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { resolveFatiaoAiOrigin } from './providers/fatiaoai'

export type ModelCompatOverride = {
  supportsDeveloperRole?: boolean
  supportsStore?: boolean
  supportsUsageInStreaming?: boolean
  supportsReasoningEffort?: boolean
  supportsStrictMode?: boolean
  maxTokensField?: 'max_tokens' | 'max_completion_tokens'
  forceAdaptiveThinking?: boolean
  supportsTemperature?: boolean
}

export type FallbackModelPolicyDef = {
  id: string
  name: string
  api: 'openai-completions' | 'openai-responses' | 'anthropic-messages' | 'openai-codex-responses'
  reasoning?: boolean
  contextWindow?: number
  maxTokens?: number
  compat?: ModelCompatOverride
}

export type ProviderLimitPolicyRule = {
  defaultConcurrency: number
  maxConcurrency: number
  defaultRpm: number
  maxRpm: number
}

export type DesktopRuntimePolicy = {
  schemaVersion: number
  policyVersion: number
  updatedAt?: string
  clientVersions: {
    codex: string
    claude: string
    omp: string
    grok: string
    deepseek: string
    kimi: string
    minimax: string
    githubCopilot: string
    githubCopilotEditor: string
    githubCopilotPlugin: string
    githubCopilotApiVersion: string
    antigravityMinAgy: string
  }
  modelRules: {
    compatOverrides: Record<string, Record<string, ModelCompatOverride>>
    modelAliases: Record<string, Record<string, string>>
    fallbackModels: Record<string, FallbackModelPolicyDef[]>
  }
  sharing: {
    providerLimits: Record<string, ProviderLimitPolicyRule>
    defaultRateLimitCooldownSec: number
    maxRateLimitCooldownSec: number
    noResetQuotaRetrySec: number
    quotaExhaustedThresholdPct: number
    adapterPriority: Record<string, number>
    disabledProviders: string[]
    disabledModels: string[]
  }
  chatgptDowngrade: {
    enabled: boolean
    flagshipModels: string[]
    autoProbeIntervalHours: number
    manualProbeCooldownMinutes: number
    maxAttempts: number
  }
  desktopRelease: {
    recommendedVersion: string
    minSharingVersion: string
    updateNoticeZh: string
    updateNoticeEn: string
  }
}

export type DesktopVersionGateStatus = {
  status: 'ok' | 'update_available' | 'blocked'
  currentVersion: string
  recommendedVersion?: string
  minSharingVersion?: string
  noticeZh?: string
  noticeEn?: string
}

export type DesktopRuntimePolicySource = 'default' | 'cache' | 'http' | 'ws'

export type DesktopRuntimePolicyStatus = {
  policyVersion: number
  updatedAt?: string
  source: DesktopRuntimePolicySource
  versionGate: DesktopVersionGateStatus
}

export type DesktopRuntimePolicyApplyMeta = {
  source: DesktopRuntimePolicySource
  previousPolicyVersion: number
  policyVersion: number
}

export const DEFAULT_DESKTOP_RUNTIME_POLICY: DesktopRuntimePolicy = {
  schemaVersion: 1,
  policyVersion: 0,
  clientVersions: {
    codex: '0.170.0',
    claude: '2.1.75',
    omp: '19.8.2',
    grok: '1.0.44',
    deepseek: '0.2.3',
    kimi: '1.0.0',
    minimax: '1.0.0',
    githubCopilot: '0.35.0',
    githubCopilotEditor: 'vscode/1.107.0',
    githubCopilotPlugin: 'copilot-chat/0.35.0',
    githubCopilotApiVersion: '2026-06-01',
    antigravityMinAgy: '1.5.19',
  },
  modelRules: {
    compatOverrides: {},
    modelAliases: {},
    fallbackModels: {},
  },
  sharing: {
    providerLimits: {
      default: { defaultConcurrency: 3, maxConcurrency: 16, defaultRpm: 20, maxRpm: 120 },
      'google-antigravity-acp': { defaultConcurrency: 5, maxConcurrency: 16, defaultRpm: 30, maxRpm: 120 },
      'deepseek-oauth': { defaultConcurrency: 500, maxConcurrency: 500, defaultRpm: 2000, maxRpm: 2000 },
    },
    defaultRateLimitCooldownSec: 30,
    maxRateLimitCooldownSec: 300,
    noResetQuotaRetrySec: 30 * 60,
    quotaExhaustedThresholdPct: 95,
    adapterPriority: { 'google-antigravity-acp': 1 },
    disabledProviders: [],
    disabledModels: [],
  },
  chatgptDowngrade: {
    enabled: true,
    flagshipModels: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-5.4', 'gpt-5.3-codex'],
    autoProbeIntervalHours: 72,
    manualProbeCooldownMinutes: 10,
    maxAttempts: 3,
  },
  desktopRelease: {
    recommendedVersion: '',
    minSharingVersion: '',
    updateNoticeZh: '',
    updateNoticeEn: '',
  },
}

/** Safe ASCII version/identifier charset shared with the server contract. */
const VERSION_RE = /^[A-Za-z0-9._/+-]{1,64}$/
const MODEL_ID_RE = /^[A-Za-z0-9._:/-]{1,128}$/
const COMPAT_KEY_RE = /^(?:\*|[A-Za-z0-9._:/-]{1,127}\*?)$/
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/

const COMPAT_BOOL_KEYS = [
  'supportsDeveloperRole',
  'supportsStore',
  'supportsUsageInStreaming',
  'supportsReasoningEffort',
  'supportsStrictMode',
  'forceAdaptiveThinking',
  'supportsTemperature',
] as const

const FALLBACK_APIS = new Set([
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
  'openai-codex-responses',
])

const MAX_CONCURRENCY_BOUND = 500
const MAX_RPM_BOUND = 2000

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function clonePolicy(policy: DesktopRuntimePolicy): DesktopRuntimePolicy {
  return JSON.parse(JSON.stringify(policy)) as DesktopRuntimePolicy
}

function cloneCompat(compat: ModelCompatOverride): ModelCompatOverride {
  return { ...compat }
}

function safeVersion(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback
  const trimmed = raw.trim()
  if (!VERSION_RE.test(trimmed) || looksLikeUrlOrTraversal(trimmed) || trimmed.includes('..')) return fallback
  return trimmed
}

function safeVersionOrEmpty(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  if (!VERSION_RE.test(trimmed) || looksLikeUrlOrTraversal(trimmed) || trimmed.includes('..')) return fallback
  return trimmed
}

function looksLikeUrlOrTraversal(value: string): boolean {
  return (
    value.includes('://') ||
    value.startsWith('//') ||
    value.startsWith('../') ||
    value.includes('/../') ||
    value.endsWith('/..') ||
    value === '..'
  )
}

function safeModelId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!MODEL_ID_RE.test(trimmed) || looksLikeUrlOrTraversal(trimmed)) return null
  return trimmed
}

function safeProviderId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!MODEL_ID_RE.test(trimmed) || looksLikeUrlOrTraversal(trimmed)) return null
  return trimmed
}

function safeText(raw: unknown, fallback: string, maxLen: number): string {
  if (typeof raw !== 'string') return fallback
  if (raw.length > maxLen) return fallback
  if (CONTROL_RE.test(raw)) return fallback
  return raw
}

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

function clampNumber(raw: unknown, min: number, max: number, fallback: number): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

function sanitizeIsoTimestamp(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > 64 || CONTROL_RE.test(trimmed)) return undefined
  const ms = Date.parse(trimmed)
  if (!Number.isFinite(ms)) return undefined
  return new Date(ms).toISOString()
}

function sanitizeCompatOverride(raw: unknown): ModelCompatOverride | null {
  if (!isRecord(raw)) return null
  const out: ModelCompatOverride = {}
  for (const key of COMPAT_BOOL_KEYS) {
    if (typeof raw[key] === 'boolean') out[key] = raw[key] as boolean
  }
  if (raw.maxTokensField === 'max_tokens' || raw.maxTokensField === 'max_completion_tokens') {
    out.maxTokensField = raw.maxTokensField
  }
  return Object.keys(out).length > 0 ? out : null
}

function sanitizeCompatOverrides(raw: unknown): Record<string, Record<string, ModelCompatOverride>> {
  const out: Record<string, Record<string, ModelCompatOverride>> = {}
  if (!isRecord(raw)) return out
  let providerCount = 0
  for (const [providerKey, rawRules] of Object.entries(raw)) {
    if (providerCount >= 100) break
    const providerId = safeProviderId(providerKey)
    if (!providerId || !isRecord(rawRules)) continue
    const rules: Record<string, ModelCompatOverride> = {}
    let ruleCount = 0
    for (const [pattern, rawCompat] of Object.entries(rawRules)) {
      if (ruleCount >= 200) break
      if (!COMPAT_KEY_RE.test(pattern)) continue
      const compat = sanitizeCompatOverride(rawCompat)
      if (!compat) continue
      rules[pattern] = compat
      ruleCount += 1
    }
    if (ruleCount > 0) {
      out[providerId] = rules
      providerCount += 1
    }
  }
  return out
}

function sanitizeModelAliases(raw: unknown): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {}
  if (!isRecord(raw)) return out
  let providerCount = 0
  for (const [providerKey, rawAliases] of Object.entries(raw)) {
    if (providerCount >= 100) break
    const providerId = safeProviderId(providerKey)
    if (!providerId || !isRecord(rawAliases)) continue
    const aliases: Record<string, string> = {}
    let aliasCount = 0
    for (const [fromRaw, toRaw] of Object.entries(rawAliases)) {
      if (aliasCount >= 500) break
      const from = safeModelId(fromRaw)
      const to = safeModelId(toRaw)
      if (!from || !to) continue
      aliases[from] = to
      aliasCount += 1
    }
    if (aliasCount > 0) {
      out[providerId] = aliases
      providerCount += 1
    }
  }
  return out
}

function sanitizeFallbackModels(raw: unknown): Record<string, FallbackModelPolicyDef[]> {
  const out: Record<string, FallbackModelPolicyDef[]> = {}
  if (!isRecord(raw)) return out
  let providerCount = 0
  for (const [providerKey, rawList] of Object.entries(raw)) {
    if (providerCount >= 100) break
    const providerId = safeProviderId(providerKey)
    if (!providerId || !Array.isArray(rawList)) continue
    const models: FallbackModelPolicyDef[] = []
    const seen = new Set<string>()
    for (const entryRaw of rawList.slice(0, 200)) {
      if (!isRecord(entryRaw)) continue
      const id = safeModelId(entryRaw.id)
      if (!id || seen.has(id)) continue
      const apiRaw = entryRaw.api
      if (typeof apiRaw !== 'string' || !FALLBACK_APIS.has(apiRaw)) continue
      const nameRaw = entryRaw.name
      const name =
        typeof nameRaw === 'string' &&
        nameRaw.trim().length > 0 &&
        nameRaw.length <= 200 &&
        !CONTROL_RE.test(nameRaw)
          ? nameRaw.trim()
          : id
      const model: FallbackModelPolicyDef = {
        id,
        name,
        api: apiRaw as FallbackModelPolicyDef['api'],
      }
      if (typeof entryRaw.reasoning === 'boolean') model.reasoning = entryRaw.reasoning
      if (entryRaw.contextWindow !== undefined) {
        const cw = clampInt(entryRaw.contextWindow, 1, 10_000_000, 0)
        if (cw > 0) model.contextWindow = cw
      }
      if (entryRaw.maxTokens !== undefined) {
        const mt = clampInt(entryRaw.maxTokens, 1, 2_000_000, 0)
        if (mt > 0) model.maxTokens = mt
      }
      const compat = sanitizeCompatOverride(entryRaw.compat)
      if (compat) model.compat = compat
      seen.add(id)
      models.push(model)
    }
    if (models.length > 0) {
      out[providerId] = models
      providerCount += 1
    }
  }
  return out
}

function sanitizeProviderLimits(
  raw: unknown,
  base: Record<string, ProviderLimitPolicyRule>,
  defaultRule: ProviderLimitPolicyRule,
): Record<string, ProviderLimitPolicyRule> {
  if (!isRecord(raw)) {
    const out: Record<string, ProviderLimitPolicyRule> = {}
    for (const [k, v] of Object.entries(base)) out[k] = { ...v }
    return out
  }
  const out: Record<string, ProviderLimitPolicyRule> = {}
  let count = 0
  for (const [providerKey, ruleRaw] of Object.entries(raw)) {
    if (count >= 100) break
    const providerId = safeProviderId(providerKey)
    if (!providerId || !isRecord(ruleRaw)) continue
    const fallback = base[providerId] ?? defaultRule
    const maxConcurrency = clampInt(ruleRaw.maxConcurrency, 1, MAX_CONCURRENCY_BOUND, fallback.maxConcurrency)
    const maxRpm = clampInt(ruleRaw.maxRpm, 1, MAX_RPM_BOUND, fallback.maxRpm)
    const defaultConcurrency = Math.min(
      maxConcurrency,
      clampInt(ruleRaw.defaultConcurrency, 1, MAX_CONCURRENCY_BOUND, fallback.defaultConcurrency),
    )
    const defaultRpm = Math.min(
      maxRpm,
      clampInt(ruleRaw.defaultRpm, 1, MAX_RPM_BOUND, fallback.defaultRpm),
    )
    out[providerId] = { defaultConcurrency, maxConcurrency, defaultRpm, maxRpm }
    count += 1
  }
  if (!out.default) out.default = { ...defaultRule }
  return out
}

function sanitizeStringList(
  raw: unknown,
  validate: (s: unknown) => string | null,
  maxItems: number,
): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw.slice(0, maxItems * 2)) {
    if (out.length >= maxItems) break
    const value = validate(item)
    if (!value || seen.has(value)) continue
    seen.add(value)
    out.push(value)
  }
  return out
}

/**
 * Strictly whitelist-validate a raw runtime-policy payload.
 *
 * Root non-objects/malformed input return null. Missing or invalid individual
 * fields fall back to `base ?? DEFAULT_DESKTOP_RUNTIME_POLICY`. Unknown keys
 * (including any URL/endpoint/script/code field) are ignored.
 */
export function sanitizeDesktopRuntimePolicy(
  raw: unknown,
  base: DesktopRuntimePolicy = DEFAULT_DESKTOP_RUNTIME_POLICY,
): DesktopRuntimePolicy | null {
  if (!isRecord(raw)) return null
  const fallback = base && isRecord(base) ? base : DEFAULT_DESKTOP_RUNTIME_POLICY

  const schemaVersion = clampInt(raw.schemaVersion, 1, 1000, fallback.schemaVersion)
  const policyVersion = clampInt(raw.policyVersion, 0, 2_147_483_647, fallback.policyVersion)
  const updatedAt = raw.updatedAt !== undefined
    ? sanitizeIsoTimestamp(raw.updatedAt) ?? fallback.updatedAt
    : fallback.updatedAt

  const rawVersions = isRecord(raw.clientVersions) ? raw.clientVersions : {}
  const baseVersions = fallback.clientVersions
  const clientVersions = {
    codex: safeVersion(rawVersions.codex, baseVersions.codex),
    claude: safeVersion(rawVersions.claude, baseVersions.claude),
    omp: safeVersion(rawVersions.omp, baseVersions.omp),
    grok: safeVersion(rawVersions.grok, baseVersions.grok),
    deepseek: safeVersion(rawVersions.deepseek, baseVersions.deepseek),
    kimi: safeVersion(rawVersions.kimi, baseVersions.kimi),
    minimax: safeVersion(rawVersions.minimax, baseVersions.minimax),
    githubCopilot: safeVersion(rawVersions.githubCopilot, baseVersions.githubCopilot),
    githubCopilotEditor: safeVersion(rawVersions.githubCopilotEditor, baseVersions.githubCopilotEditor),
    githubCopilotPlugin: safeVersion(rawVersions.githubCopilotPlugin, baseVersions.githubCopilotPlugin),
    githubCopilotApiVersion: safeVersion(rawVersions.githubCopilotApiVersion, baseVersions.githubCopilotApiVersion),
    antigravityMinAgy: safeVersion(rawVersions.antigravityMinAgy, baseVersions.antigravityMinAgy),
  }

  const rawModelRules = isRecord(raw.modelRules) ? raw.modelRules : {}
  const modelRules = {
    compatOverrides: rawModelRules.compatOverrides !== undefined
      ? sanitizeCompatOverrides(rawModelRules.compatOverrides)
      : clonePolicy(fallback).modelRules.compatOverrides,
    modelAliases: rawModelRules.modelAliases !== undefined
      ? sanitizeModelAliases(rawModelRules.modelAliases)
      : clonePolicy(fallback).modelRules.modelAliases,
    fallbackModels: rawModelRules.fallbackModels !== undefined
      ? sanitizeFallbackModels(rawModelRules.fallbackModels)
      : clonePolicy(fallback).modelRules.fallbackModels,
  }

  const rawSharing = isRecord(raw.sharing) ? raw.sharing : {}
  const baseSharing = fallback.sharing
  const defaultLimitRule = baseSharing.providerLimits.default ?? DEFAULT_DESKTOP_RUNTIME_POLICY.sharing.providerLimits.default
  const providerLimits = rawSharing.providerLimits !== undefined
    ? sanitizeProviderLimits(rawSharing.providerLimits, baseSharing.providerLimits, defaultLimitRule)
    : clonePolicy(fallback).sharing.providerLimits
  // Keep the built-in default rule present even when the payload omits it.
  if (!providerLimits.default) providerLimits.default = { ...defaultLimitRule }

  const defaultRateLimitCooldownSec = clampInt(
    rawSharing.defaultRateLimitCooldownSec,
    1,
    3600,
    baseSharing.defaultRateLimitCooldownSec,
  )
  const maxRateLimitCooldownSec = clampInt(
    rawSharing.maxRateLimitCooldownSec,
    1,
    86_400,
    baseSharing.maxRateLimitCooldownSec,
  )
  const noResetQuotaRetrySec = clampInt(rawSharing.noResetQuotaRetrySec, 1, 7 * 24 * 3600, baseSharing.noResetQuotaRetrySec)
  const quotaExhaustedThresholdPct = clampNumber(
    rawSharing.quotaExhaustedThresholdPct,
    1,
    100,
    baseSharing.quotaExhaustedThresholdPct,
  )

  const adapterPriority: Record<string, number> = {}
  const rawPriority = rawSharing.adapterPriority !== undefined ? rawSharing.adapterPriority : baseSharing.adapterPriority
  if (isRecord(rawPriority)) {
    let count = 0
    for (const [providerKey, value] of Object.entries(rawPriority)) {
      if (count >= 100) break
      const providerId = safeProviderId(providerKey)
      if (!providerId) continue
      const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN
      if (!Number.isFinite(n)) continue
      adapterPriority[providerId] = Math.min(100, Math.max(0, Math.trunc(n)))
      count += 1
    }
  }

  const disabledProviders = rawSharing.disabledProviders !== undefined
    ? sanitizeStringList(rawSharing.disabledProviders, safeProviderId, 100)
    : [...baseSharing.disabledProviders]
  const disabledModels = rawSharing.disabledModels !== undefined
    ? sanitizeStringList(rawSharing.disabledModels, safeModelId, 500)
    : [...baseSharing.disabledModels]

  const sharing = {
    providerLimits,
    defaultRateLimitCooldownSec,
    maxRateLimitCooldownSec,
    noResetQuotaRetrySec,
    quotaExhaustedThresholdPct,
    adapterPriority,
    disabledProviders,
    disabledModels,
  }

  const rawDowngrade = isRecord(raw.chatgptDowngrade) ? raw.chatgptDowngrade : {}
  const baseDowngrade = fallback.chatgptDowngrade
  const downgradeEnabled = typeof rawDowngrade.enabled === 'boolean' ? rawDowngrade.enabled : baseDowngrade.enabled
  const flagshipModels = rawDowngrade.flagshipModels !== undefined
    ? sanitizeStringList(rawDowngrade.flagshipModels, safeModelId, 50)
    : [...baseDowngrade.flagshipModels]
  const chatgptDowngrade = {
    enabled: downgradeEnabled,
    flagshipModels: flagshipModels.length > 0 ? flagshipModels : [...baseDowngrade.flagshipModels],
    autoProbeIntervalHours: clampInt(rawDowngrade.autoProbeIntervalHours, 1, 720, baseDowngrade.autoProbeIntervalHours),
    manualProbeCooldownMinutes: clampInt(
      rawDowngrade.manualProbeCooldownMinutes,
      1,
      1440,
      baseDowngrade.manualProbeCooldownMinutes,
    ),
    maxAttempts: clampInt(rawDowngrade.maxAttempts, 1, 10, baseDowngrade.maxAttempts),
  }

  const rawRelease = isRecord(raw.desktopRelease) ? raw.desktopRelease : {}
  const baseRelease = fallback.desktopRelease
  const desktopRelease = {
    recommendedVersion: safeVersionOrEmpty(rawRelease.recommendedVersion, baseRelease.recommendedVersion),
    minSharingVersion: safeVersionOrEmpty(rawRelease.minSharingVersion, baseRelease.minSharingVersion),
    updateNoticeZh: safeText(rawRelease.updateNoticeZh, baseRelease.updateNoticeZh, 500),
    updateNoticeEn: safeText(rawRelease.updateNoticeEn, baseRelease.updateNoticeEn, 500),
  }

  const result: DesktopRuntimePolicy = {
    schemaVersion,
    policyVersion,
    ...(updatedAt ? { updatedAt } : {}),
    clientVersions,
    modelRules,
    sharing,
    chatgptDowngrade,
    desktopRelease,
  }
  return result
}

// ── semver + version gate ─────────────────────────────────────────────────

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/

function parseSemver(input: string): { major: number; minor: number; patch: number; prerelease: string[] } | null {
  if (typeof input !== 'string') return null
  const trimmed = input.trim()
  const match = SEMVER_RE.exec(trimmed)
  if (!match) return null
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null
  const prerelease = match[4] ? match[4].split('.').filter(Boolean) : []
  return { major, minor, patch, prerelease }
}

/** Compare two strict semver strings; returns null when either is invalid. */
export function compareSemver(a: string, b: string): number | null {
  const left = parseSemver(a)
  const right = parseSemver(b)
  if (!left || !right) return null
  if (left.major !== right.major) return left.major > right.major ? 1 : -1
  if (left.minor !== right.minor) return left.minor > right.minor ? 1 : -1
  if (left.patch !== right.patch) return left.patch > right.patch ? 1 : -1
  const lpre = left.prerelease
  const rpre = right.prerelease
  if (lpre.length === 0 && rpre.length === 0) return 0
  if (lpre.length === 0) return 1
  if (rpre.length === 0) return -1
  const len = Math.max(lpre.length, rpre.length)
  for (let i = 0; i < len; i++) {
    const l = lpre[i]
    const r = rpre[i]
    if (l === undefined) return -1
    if (r === undefined) return 1
    const lNum = /^\d+$/.test(l) ? Number(l) : NaN
    const rNum = /^\d+$/.test(r) ? Number(r) : NaN
    if (Number.isFinite(lNum) && Number.isFinite(rNum)) {
      if (lNum !== rNum) return lNum > rNum ? 1 : -1
      continue
    }
    if (Number.isFinite(lNum)) return -1
    if (Number.isFinite(rNum)) return 1
    if (l !== r) return l > r ? 1 : -1
  }
  return 0
}

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined
}

export function evaluateDesktopVersionGate(
  currentVersion: string | undefined,
  release: DesktopRuntimePolicy['desktopRelease'],
  serverBlocked = false,
): DesktopVersionGateStatus {
  const current = typeof currentVersion === 'string' ? currentVersion.trim() : ''
  const safeRelease = isRecord(release) ? release : DEFAULT_DESKTOP_RUNTIME_POLICY.desktopRelease
  const recommended = nonEmptyString(safeRelease.recommendedVersion)
  const minimum = nonEmptyString(safeRelease.minSharingVersion)
  const noticeZh = nonEmptyString(safeRelease.updateNoticeZh)
  const noticeEn = nonEmptyString(safeRelease.updateNoticeEn)
  const base = {
    currentVersion: current,
    ...(recommended ? { recommendedVersion: recommended } : {}),
    ...(minimum ? { minSharingVersion: minimum } : {}),
    ...(noticeZh ? { noticeZh } : {}),
    ...(noticeEn ? { noticeEn } : {}),
  }
  const minCmp = minimum && parseSemver(minimum) ? (current ? compareSemver(current, minimum) : null) : null
  const currentValid = current !== '' && parseSemver(current) !== null
  if (serverBlocked || (minimum && parseSemver(minimum) !== null && (!currentValid || (minCmp !== null && minCmp < 0)))) {
    return { status: 'blocked', ...base }
  }
  if (recommended && parseSemver(recommended) !== null && currentValid) {
    const cmp = compareSemver(current, recommended)
    if (cmp !== null && cmp < 0) return { status: 'update_available', ...base }
  }
  return { status: 'ok', ...base }
}

// ── model compat rules ────────────────────────────────────────────────────

function isMergedCompatEmpty(compat: ModelCompatOverride): boolean {
  return Object.keys(compat).length === 0
}

/**
 * Resolve model compat overrides for a provider/model in specificity order:
 * wildcard `"*"` -> prefix rules `"prefix*"` (longest prefix wins) -> exact id.
 */
export function resolveCompatOverridesForModel(
  policy: DesktopRuntimePolicy,
  providerId: string,
  modelId: string,
): ModelCompatOverride | undefined {
  const rules = policy?.modelRules?.compatOverrides?.[providerId]
  if (!isRecord(rules) || typeof modelId !== 'string' || modelId.length === 0) return undefined
  const merged: ModelCompatOverride = {}
  const wildcard = rules['*']
  if (wildcard) Object.assign(merged, cloneCompat(wildcard as ModelCompatOverride))
  const prefixes: { prefix: string; compat: ModelCompatOverride }[] = []
  for (const [pattern, compat] of Object.entries(rules)) {
    if (pattern === '*' || !pattern.endsWith('*')) continue
    const prefix = pattern.slice(0, -1)
    if (prefix.length === 0) continue
    if (!modelId.startsWith(prefix)) continue
    if (!isRecord(compat)) continue
    prefixes.push({ prefix, compat: compat as ModelCompatOverride })
  }
  prefixes.sort((a, b) => a.prefix.length - b.prefix.length || a.prefix.localeCompare(b.prefix))
  for (const entry of prefixes) Object.assign(merged, cloneCompat(entry.compat))
  const exact = rules[modelId]
  if (isRecord(exact)) Object.assign(merged, cloneCompat(exact as ModelCompatOverride))
  return isMergedCompatEmpty(merged) ? undefined : merged
}

// ── module-level active policy snapshot ───────────────────────────────────

let _activePolicy: DesktopRuntimePolicy = clonePolicy(DEFAULT_DESKTOP_RUNTIME_POLICY)

export function getActiveDesktopRuntimePolicy(): DesktopRuntimePolicy {
  return _activePolicy
}

export function setActiveDesktopRuntimePolicy(policy: DesktopRuntimePolicy): void {
  const sanitized = sanitizeDesktopRuntimePolicy(policy, DEFAULT_DESKTOP_RUNTIME_POLICY)
  _activePolicy = sanitized ?? clonePolicy(DEFAULT_DESKTOP_RUNTIME_POLICY)
}

export function resetActiveDesktopRuntimePolicy(): void {
  _activePolicy = clonePolicy(DEFAULT_DESKTOP_RUNTIME_POLICY)
}

// ── manager ───────────────────────────────────────────────────────────────

export type DesktopRuntimePolicyManagerOptions = {
  dataRoot: string
  origin?: string
  env?: NodeJS.ProcessEnv
  fetchFn?: typeof fetch
  fetchImpl?: typeof fetch
  onPolicyApplied?: (policy: DesktopRuntimePolicy, meta: DesktopRuntimePolicyApplyMeta) => void
  refreshIntervalMs?: number
  httpTimeoutMs?: number
  /** Disable the initial background fetch (used by tests/selfchecks). */
  autoFetch?: boolean
  nowFn?: () => number
}

const POLICY_CACHE_RELATIVE_PATH = join('agent', 'runtime-policy.json')
const DEFAULT_REFRESH_INTERVAL_MS = 2 * 60 * 60 * 1000
const DEFAULT_HTTP_TIMEOUT_MS = 10_000

type CachedPolicyFile = {
  policy: DesktopRuntimePolicy
  etag?: string
}

export class DesktopRuntimePolicyManager {
  private readonly opts: DesktopRuntimePolicyManagerOptions
  private readonly dataRoot: string
  private readonly cachePath: string
  private policy: DesktopRuntimePolicy = clonePolicy(DEFAULT_DESKTOP_RUNTIME_POLICY)
  private etag: string | undefined
  private source: DesktopRuntimePolicySource = 'default'
  private initPromise: Promise<void> | null = null
  private initialized = false
  private disposed = false
  private timer: ReturnType<typeof setInterval> | null = null
  private fetchAbort: AbortController | null = null
  private fetchInFlight: Promise<boolean> | null = null

  constructor(opts: DesktopRuntimePolicyManagerOptions | string) {
    this.opts = typeof opts === 'string' ? { dataRoot: opts } : opts
    this.dataRoot = this.opts.dataRoot ?? ''
    this.cachePath = join(this.dataRoot, POLICY_CACHE_RELATIVE_PATH)
  }

  getCachePath(): string {
    return this.cachePath
  }

  getPolicy(): DesktopRuntimePolicy {
    return this.policy
  }

  getEtag(): string | undefined {
    return this.etag
  }

  getSource(): DesktopRuntimePolicySource {
    return this.source
  }

  /** Load the disk cache synchronously and arm the background refresh loop. */
  init(): Promise<void> {
    if (this.initPromise) return this.initPromise
    this.initPromise = (async () => {
      if (this.initialized) return
      this.initialized = true
      this.loadCache()
      if (this.opts.autoFetch !== false && !this.disposed) {
        void this.fetchNow().catch(() => {})
      }
      this.armTimer()
    })()
    return this.initPromise
  }

  private loadCache(): void {
    try {
      if (!this.cachePath || !existsSync(this.cachePath)) return
      const text = readFileSync(this.cachePath, 'utf8')
      const parsed: unknown = JSON.parse(text)
      let rawPolicy: unknown
      let etag: string | undefined
      if (isRecord(parsed) && isRecord(parsed.policy)) {
        rawPolicy = parsed.policy
        if (typeof parsed.etag === 'string' && parsed.etag.trim() !== '') etag = parsed.etag.trim()
      } else {
        rawPolicy = parsed
      }
      const sanitized = sanitizeDesktopRuntimePolicy(rawPolicy, DEFAULT_DESKTOP_RUNTIME_POLICY)
      if (!sanitized) return
      this.policy = sanitized
      this.etag = etag
      this.source = 'cache'
      setActiveDesktopRuntimePolicy(sanitized)
    } catch {
      // Corrupt/unreadable cache is ignored; runtime defaults stay active.
      this.policy = clonePolicy(DEFAULT_DESKTOP_RUNTIME_POLICY)
      this.source = 'default'
    }
  }

  private persistCache(): void {
    if (!this.cachePath) return
    let tmpPath: string | undefined
    try {
      mkdirSync(dirname(this.cachePath), { recursive: true })
      tmpPath = `${this.cachePath}.${process.pid}.${Date.now()}.tmp`
      const payload: CachedPolicyFile = {
        policy: this.policy,
        ...(this.etag ? { etag: this.etag } : {}),
      }
      writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 })
      renameSync(tmpPath, this.cachePath)
      tmpPath = undefined
    } catch {
      if (tmpPath) {
        try { rmSync(tmpPath, { force: true }) } catch { /* ignore */ }
      }
    }
  }

  private resolveOrigin(): string {
    return resolveFatiaoAiOrigin(this.opts.origin, this.opts.env)
  }

  private armTimer(): void {
    if (this.timer) return
    const intervalMs = Math.max(1000, this.opts.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS)
    this.timer = setInterval(() => {
      if (this.disposed) return
      void this.fetchNow().catch(() => {})
    }, intervalMs)
    this.timer.unref?.()
  }

  private unwrapPolicyPayload(raw: unknown): unknown {
    if (isRecord(raw) && isRecord(raw.policy) && raw.schemaVersion === undefined && raw.policyVersion === undefined) {
      return raw.policy
    }
    return raw
  }

  private applyCandidate(
    candidate: DesktopRuntimePolicy,
    meta: { source: DesktopRuntimePolicySource; force?: boolean; etag?: string | null },
  ): boolean {
    const previousVersion = this.policy.policyVersion
    const isBuiltinDefault = this.source === 'default' && previousVersion === 0
    const accept =
      meta.force === true ||
      candidate.policyVersion > previousVersion ||
      (meta.source === 'http' && candidate.policyVersion >= previousVersion) ||
      (isBuiltinDefault && candidate.policyVersion >= previousVersion)
    if (!accept) return false
    this.policy = candidate
    if (meta.etag !== undefined) {
      this.etag = typeof meta.etag === 'string' && meta.etag.trim() !== '' ? meta.etag.trim() : undefined
    }
    this.source = meta.source
    setActiveDesktopRuntimePolicy(candidate)
    this.persistCache()
    try {
      this.opts.onPolicyApplied?.(clonePolicy(candidate), {
        source: meta.source,
        previousPolicyVersion: previousVersion,
        policyVersion: candidate.policyVersion,
      })
    } catch {
      // A listener failure must never break policy ingestion.
    }
    return true
  }

  /** Apply a live WS/HTTP-push policy immediately. Returns true when applied. */
  applyRemotePolicy(raw: unknown, opts?: { source?: 'ws' | 'http'; force?: boolean }): boolean {
    const candidate = sanitizeDesktopRuntimePolicy(this.unwrapPolicyPayload(raw), DEFAULT_DESKTOP_RUNTIME_POLICY)
    if (!candidate) return false
    return this.applyCandidate(candidate, {
      source: opts?.source ?? 'ws',
      force: opts?.force === true,
    })
  }

  /** Fetch the public policy endpoint with ETag revalidation (non-throwing). */
  fetchNow(): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false)
    if (this.fetchInFlight) return this.fetchInFlight
    const run = this.doFetch().finally(() => {
      if (this.fetchInFlight === run) this.fetchInFlight = null
      this.fetchAbort = null
    })
    this.fetchInFlight = run
    return run
  }

  private async doFetch(): Promise<boolean> {
    let origin: string
    try {
      origin = this.resolveOrigin()
    } catch {
      return false
    }
    const url = `${origin.replace(/\/+$/, '')}/v2/desktop/runtime-policy`
    const controller = new AbortController()
    this.fetchAbort = controller
    const timeoutMs = Math.max(1, this.opts.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS)
    const timeout = setTimeout(() => {
      try { controller.abort() } catch { /* ignore */ }
    }, timeoutMs)
    timeout.unref?.()
    try {
      const fetchFn = this.opts.fetchFn ?? this.opts.fetchImpl ?? globalThis.fetch
      if (typeof fetchFn !== 'function') return false
      const headers: Record<string, string> = { accept: 'application/json' }
      if (this.etag) headers['if-none-match'] = this.etag
      const res = await fetchFn(url, {
        method: 'GET',
        headers,
        signal: controller.signal,
        redirect: 'error',
      })
      if (!res) return false
      if (res.status === 304) return false
      if (!res.ok) {
        try { await res.body?.cancel?.() } catch { /* ignore */ }
        return false
      }
      let payload: unknown
      try {
        payload = await res.json()
      } catch {
        return false
      }
      const raw = isRecord(payload) ? payload.policy : undefined
      const candidate = sanitizeDesktopRuntimePolicy(raw, DEFAULT_DESKTOP_RUNTIME_POLICY)
      if (!candidate) return false
      const etag = res.headers?.get?.('etag') ?? null
      return this.applyCandidate(candidate, { source: 'http', etag })
    } catch {
      return false
    } finally {
      clearTimeout(timeout)
    }
  }

  dispose(): void {
    this.disposed = true
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    if (this.fetchAbort) {
      try { this.fetchAbort.abort() } catch { /* ignore */ }
      this.fetchAbort = null
    }
  }
}
