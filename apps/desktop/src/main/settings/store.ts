import { join } from 'path'
import { readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync, renameSync, unlinkSync, statSync } from 'fs'
import { z } from 'zod'
import {
  sanitizeOAuthModelOverrides,
  type OAuthModelOverridesMap,
  type OAuthProviderModelOverrides,
} from '../agent/oauth/modelOverrides'
import { providerLimitBounds, type ChatgptDowngradeStatus } from '../agent/oauth/sharing/types'
import { ApiKeyProviderSettingsSchema } from '../agent/apiKeyProviders/store'
import { SHARING_AUTO_PAUSE_REASONS, type ProviderAutoPauseRecord, type SharingAutoPauseReason } from '../agent/oauth/sharing/quotaPolicy'

// ── Schema ──

/** Custom model meta — secret-free. apiKey lives in ModelRuntime auth store, never here. */
const CustomModelMetaSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  baseUrl: z.string().refine((v) => /^https?:\/\//.test(v), { message: 'baseUrl must be an http:// or https:// URL' }),
  modelId: z.string().min(1),
  /**
   * `false` = 用户在模型页关掉了这一行：配置、密钥、额度全留，只是不出现在输入框的
   * 模型下拉和自动挑选里。缺失（老数据/新行）= 启用。
   */
  enabled: z.boolean().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  contextWindow: z.number().int().positive().optional(),
  maxTokens: z.number().int().positive().optional(),
})

export type CustomModelMeta = z.infer<typeof CustomModelMetaSchema>

/**
 * Azure OpenAI endpoint settings. SHAPE ONLY on purpose: `endpoint` is a plain
 * string here, because a strict schema would make `MainSettingsSchema.parse()`
 * reject the whole settings.json and reset every unrelated setting (agentSandbox,
 * customModels, …). Semantic validation lives in
 * `src/main/agent/modelCatalog/azureEndpoint.ts`, where a bad host can be reported
 * to the user as a message instead of nuking their file. `endpoint: ''` means
 * "not configured".
 */
const AzureEndpointSchema = z.object({
  endpoint: z.string().default(''),
  deploymentMap: z.string().optional(),
  apiVersion: z.string().optional(),
})

export type AzureEndpointSettings = z.infer<typeof AzureEndpointSchema>

/**
 * A malformed `azureEndpoint` must not cost the user every other setting.
 *
 * `MainSettingsSchema.parse` is all-or-nothing: a hand-edited or partially-written
 * `azureEndpoint` (a number instead of the endpoint string, `null`, an array, a
 * deploymentMap that is a number) made it throw, and `loadFromDisk` fell back to
 * DEFAULT_SETTINGS — measured: customModels 1 → 0 and agentSandbox false → true,
 * i.e. one bad digit silently reset the whole profile and re-enabled the sandbox.
 *
 * Parsing the endpoint separately and downgrading just that field to "unset"
 * keeps the strictness where it matters (the rest of the file still validates)
 * while making a bad endpoint cost only the endpoint.
 */
const AzureEndpointField = z.unknown().transform((v): AzureEndpointSettings | undefined => {
  if (v === undefined || v === null) return undefined
  const parsed = AzureEndpointSchema.safeParse(v)
  return parsed.success ? parsed.data : undefined
})

// ── #84 global thinking level ──

/**
 * The SEVEN levels the global selector offers, softest first (index = ladder rank).
 * `off` is never a user choice and is never persisted/sent.
 *
 * This is the PRODUCT ladder, not a wire format: mapping a level onto a model's
 * real thinking contract (pi-ai `thinkingLevelMap`) is the core resolver's job
 * (`agent/thinkingLevel.ts`); this module only persists the global user choice
 * and validates it on the way in and out.
 */
export const THINKING_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const

export type ThinkingLevel = (typeof THINKING_LEVELS)[number]

/** Product default (#84): 中 / `medium`. */
export const DEFAULT_THINKING_LEVEL: ThinkingLevel = 'medium'

/**
 * Coerce a persisted/foreign value to the ladder, or `null` when it is not a level.
 *
 * Lenient on SHAPE (trim + lower-case, because settings.json is hand-editable) and
 * strict on VALUE: anything off the seven-rung ladder (including `off`) is rejected
 * rather than silently clamped, so a typo can never look like a user choice.
 */
export function parseThinkingLevel(v: unknown): ThinkingLevel | null {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : ''
  return (THINKING_LEVELS as readonly string[]).includes(s) ? (s as ThinkingLevel) : null
}

/**
 * Persistence key: `${providerId}::${modelId}` — exactly the frozen spec's format.
 *
 * Ambiguity proof (measured, not assumed): the key is injective iff neither segment
 * can contain the `::` separator. Evidence from the shipped catalog
 * (`agent/modelCatalog/model-catalog-patch.mjs`, read with a one-off `node -e`):
 * 34 providers × 1388 models, **0** provider ids and **0** model ids contain `::`,
 * so `new Map(catalog.map(m => [key(m), m])).size === catalog.length` — no two
 * shipped `(provider, model)` pairs can share a key.
 *
 * Single colons DO exist and that is why the separator is exactly two: 151 Bedrock
 * model ids look like `amazon.nova-pro-v1:0`, so a one-colon key or a `split(':')`
 * reader would corrupt them. `split('::')` on our keys yields exactly two parts.
 *
 * Because "the catalog happens to be clean" is not an invariant a caller can rely
 * on, the IPC boundary REJECTS any `providerId`/`modelId` containing `::`
 * (`isThinkingKeySegment`), so a hostile/buggy renderer cannot forge a key that
 * aliases another model's preference.
 */
export function thinkingLevelKey(providerId: string, modelId: string): string {
  return `${providerId}::${modelId}`
}

/**
 * A value usable as one half of `thinkingLevelKey`.
 *
 * Rejecting `::` is what makes the key injective: with the separator forbidden
 * inside a segment, `providerId::modelId` has exactly one parse. Empty segments are
 * rejected too (`'::x'` would otherwise collide with `('', 'x')`), and the length
 * cap keeps a hostile renderer from writing megabyte keys into settings.json.
 */
export function isThinkingKeySegment(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= 200 && !v.includes('::')
}

/** `thinkingLevelKey` inverse: `null` when `key` is not exactly two non-empty segments. */
export function parseThinkingLevelKey(key: string): { providerId: string; modelId: string } | null {
  if (typeof key !== 'string') return null
  const parts = key.split('::')
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null
  return { providerId: parts[0], modelId: parts[1] }
}

/**
 * Single global thinking level, sanitized on every load. Missing/invalid values
 * degrade to `DEFAULT_THINKING_LEVEL` (medium) without ever throwing or resetting
 * the rest of `MainSettingsSchema`.
 *
 * The old per-model `thinkingLevels` map is deprecated: zod strips unknown keys on
 * load, so an existing `thinkingLevels` field is ignored on read and is NOT
 * migrated into `thinkingLevel`.
 */
const ThinkingLevelField = z.unknown().optional().transform((v): ThinkingLevel => parseThinkingLevel(v) ?? DEFAULT_THINKING_LEVEL)

/**
 * Per-provider OAuth model overrides (custom models + hidden discovered ids).
 *
 * Like `ThinkingLevelsField`, malformed data is sanitized field-by-field instead
 * of failing `MainSettingsSchema.parse` and resetting every unrelated setting. The
 * transform is the ONE boundary; the host CRUD layer and the merge function share
 * the same `sanitizeOAuthModelOverrides` helper so a value can never be accepted
 * here but rejected at read time.
 */
const OAuthModelOverridesField = z.unknown().transform(
  (v): OAuthModelOverridesMap => sanitizeOAuthModelOverrides(v),
)

export type SharingProviderLimitsEntry = {
  maxConcurrency?: number
  maxRpm?: number
}

export type SharingProviderLimitsMap = Record<string, SharingProviderLimitsEntry>

function clampSharingInt(raw: unknown, min: number, max: number, fallback: number): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

function optionalClampedSharingInt(raw: unknown, min: number, max: number): number | undefined {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN
  if (!Number.isFinite(n)) return undefined
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

function sanitizeSharingProviderLimits(raw: unknown): SharingProviderLimitsMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: SharingProviderLimitsMap = {}
  for (const [providerId, rawEntry] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof providerId !== 'string' || providerId.length === 0 || providerId.length > 128) continue
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue
    const entry = rawEntry as Record<string, unknown>
    const bounds = providerLimitBounds(providerId)
    const maxConcurrency = optionalClampedSharingInt(entry.maxConcurrency, bounds.minConcurrency, bounds.maxConcurrency)
    const maxRpm = optionalClampedSharingInt(entry.maxRpm, bounds.minRpm, bounds.maxRpm)
    if (maxConcurrency === undefined && maxRpm === undefined) continue
    out[providerId] = {
      ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
      ...(maxRpm !== undefined ? { maxRpm } : {}),
    }
  }
  return out
}

/**
 * Per-provider blacklist of sharable catalog models the user opted OUT of
 * sharing. Values are sanitized independently so malformed data falls back to
 * `{}` instead of failing `MainSettingsSchema.parse()`. Empty providers are
 * dropped so clearing a selection leaves no empty husk in settings.json.
 */
export function sanitizeSharingExcludedModels(raw: unknown): Record<string, string[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, string[]> = {}
  for (const [providerId, rawList] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof providerId !== 'string' || providerId.length < 1 || providerId.length > 128) continue
    if (!Array.isArray(rawList)) continue
    const list: string[] = []
    const seen = new Set<string>()
    for (const rawItem of rawList) {
      if (typeof rawItem !== 'string') continue
      const item = rawItem.trim()
      if (item.length === 0 || item.length > 200) continue
      if (/[\u0000-\u001f\u007f]/.test(item)) continue
      if (seen.has(item)) continue
      seen.add(item)
      list.push(item)
      if (list.length >= 200) break
    }
    if (list.length > 0) out[providerId] = list
  }
  return out
}

function sanitizeSharingString(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined
  const s = raw.trim()
  if (s.length === 0) return undefined
  return s.slice(0, maxLen)
}

function sanitizeSharingIsoTimestamp(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const s = raw.trim()
  if (!s || s.length > 64) return undefined
  const ms = Date.parse(s)
  if (!Number.isFinite(ms)) return undefined
  return s
}

function sanitizeSharingProviderAutoPause(raw: unknown): Record<string, ProviderAutoPauseRecord> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const allowedReasons = new Set<string>([
    ...SHARING_AUTO_PAUSE_REASONS,
    // Additional local safety-veto reasons reported by the quota service.
    'auth_expired',
    'account_restricted',
    'service_unavailable',
  ])
  const out: Record<string, ProviderAutoPauseRecord> = {}
  for (const [providerId, rawEntry] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof providerId !== 'string' || providerId.length === 0 || providerId.length > 128) continue
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue
    const entry = rawEntry as Record<string, unknown>
    if (typeof entry.reason !== 'string' || !allowedReasons.has(entry.reason)) continue
    const reason = entry.reason as SharingAutoPauseReason
    const pausedAt = sanitizeSharingIsoTimestamp(entry.pausedAt)
    if (!pausedAt) continue
    const rawAutoResumeAt = sanitizeSharingIsoTimestamp(entry.autoResumeAt)
    const autoResumeAt = reason === 'quota_exhausted' ? rawAutoResumeAt : undefined
    const rawNextCheckAt = sanitizeSharingIsoTimestamp(entry.nextCheckAt)
    const nextCheckAt = reason === 'quota_exhausted' ? rawNextCheckAt : undefined
    const autoResumeEligible = entry.autoResumeEligible === true && reason === 'quota_exhausted'
    out[providerId] = {
      reason,
      pausedAt,
      ...(autoResumeAt ? { autoResumeAt } : {}),
      ...(nextCheckAt ? { nextCheckAt } : {}),
      autoResumeEligible,
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function sanitizeSharingChatgptDowngrade(raw: unknown): ChatgptDowngradeStatus | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  if (typeof o.downgraded !== 'boolean') return undefined
  const out: ChatgptDowngradeStatus = { downgraded: o.downgraded }
  const requestedModel = sanitizeSharingString(o.requestedModel, 200)
  const actualModel = sanitizeSharingString(o.actualModel, 200)
  const reason = sanitizeSharingString(o.reason, 500)
  const detectedAt = sanitizeSharingString(o.detectedAt, 64)
  const lastProbeAt = sanitizeSharingString(o.lastProbeAt, 64)
  const probeCooldownUntil = sanitizeSharingString(o.probeCooldownUntil, 64)
  const lastAutoProbeAt = sanitizeSharingString(o.lastAutoProbeAt, 64)
  if (requestedModel) out.requestedModel = requestedModel
  if (actualModel) out.actualModel = actualModel
  if (reason) out.reason = reason
  if (detectedAt) out.detectedAt = detectedAt
  if (o.source === 'passive' || o.source === 'probe') out.source = o.source
  if (lastProbeAt) out.lastProbeAt = lastProbeAt
  if (probeCooldownUntil) out.probeCooldownUntil = probeCooldownUntil
  if (lastAutoProbeAt) out.lastAutoProbeAt = lastAutoProbeAt
  return out
}

/**
 * FatiaoAI desktop model-sharing preferences (issue #73). Secret-free by
 * construction: the node enrollment secret and OAuth tokens live ONLY in
 * the sealed CredentialStore (`fatiaoai-sharing-node`), never here.
 *
 * Every field is sanitized on its own so a malformed/legacy sharing block can
 * never fail `MainSettingsSchema.parse()` and reset the rest of the profile.
 */
const SharingSettingsInnerSchema = z.object({
  configVersion: z.unknown().optional().transform((v): number => {
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
    return Number.isFinite(n) && Number.isInteger(n) && n >= 0 ? n : 0
  }),
  enabled: z.unknown().transform((v): boolean => (typeof v === 'boolean' ? v : false)),
  pausedProviders: z.unknown().transform((v): Record<string, boolean> => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {}
    const out: Record<string, boolean> = {}
    for (const [k, raw] of Object.entries(v as Record<string, unknown>)) {
      if (typeof k === 'string' && k.length > 0 && k.length <= 128 && typeof raw === 'boolean') out[k] = raw
    }
    return out
  }),
  maxConcurrencyPerProvider: z.unknown().transform((v): number => clampSharingInt(v, 1, 16, 3)),
  providerLimits: z.unknown().transform((v): SharingProviderLimitsMap => sanitizeSharingProviderLimits(v)),
  excludedModels: z.unknown().optional().transform((v): Record<string, string[]> => sanitizeSharingExcludedModels(v)),
  providerAutoPause: z.unknown().transform((v): Record<string, ProviderAutoPauseRecord> | undefined => sanitizeSharingProviderAutoPause(v)).optional(),
  chatgptDowngrade: z.unknown().transform((v): ChatgptDowngradeStatus | undefined => sanitizeSharingChatgptDowngrade(v)).optional(),
  deviceId: z.unknown().transform((v): string | undefined => {
    if (typeof v !== 'string') return undefined
    const s = v.trim()
    return s.length >= 1 && s.length <= 96 ? s : undefined
  }).optional(),
})

export const SharingSettingsSchema = z.preprocess(
  (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {}),
  SharingSettingsInnerSchema,
)
export type SharingSettings = z.infer<typeof SharingSettingsSchema>
export const DEFAULT_SHARING_SETTINGS: SharingSettings = { configVersion: 0, enabled: false, pausedProviders: {}, maxConcurrencyPerProvider: 3, providerLimits: {}, excludedModels: {} }

// ── Approval policy settings ──

/**
 * User-owned approval policy: permanent allow/deny patterns, a free-text smart
 * policy and the confirmation timeout. Every field is sanitized independently so a
 * hand-edited or partially-written `approval` block can never make
 * `MainSettingsSchema.parse()` fail and reset the rest of the user's profile.
 */
export interface ApprovalSettings {
  allowPatterns: string[]
  denyPatterns: string[]
  smartPolicy: string
  timeoutSec: number
}

export const DEFAULT_APPROVAL_SETTINGS: ApprovalSettings = Object.freeze({
  allowPatterns: [],
  denyPatterns: [],
  smartPolicy: '',
  timeoutSec: 300,
})

export const APPROVAL_PATTERN_MAX_COUNT = 200
export const APPROVAL_PATTERN_MAX_CHARS = 300
export const APPROVAL_SMART_POLICY_MAX_CHARS = 1000
export const APPROVAL_TIMEOUT_MIN_SEC = 30
export const APPROVAL_TIMEOUT_MAX_SEC = 3600

function sanitizeApprovalPatternList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed.length === 0) continue
    const capped = trimmed.slice(0, APPROVAL_PATTERN_MAX_CHARS)
    if (seen.has(capped)) continue
    seen.add(capped)
    out.push(capped)
    if (out.length >= APPROVAL_PATTERN_MAX_COUNT) break
  }
  return out
}

export function sanitizeApprovalSettings(raw: unknown): ApprovalSettings {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : {}
  const smartPolicyRaw = obj.smartPolicy
  const smartPolicy = typeof smartPolicyRaw === 'string'
    ? smartPolicyRaw.trim().slice(0, APPROVAL_SMART_POLICY_MAX_CHARS)
    : ''
  const timeoutRaw = obj.timeoutSec
  const timeoutSec = typeof timeoutRaw === 'number' && Number.isFinite(timeoutRaw)
    ? Math.min(APPROVAL_TIMEOUT_MAX_SEC, Math.max(APPROVAL_TIMEOUT_MIN_SEC, Math.round(timeoutRaw)))
    : DEFAULT_APPROVAL_SETTINGS.timeoutSec
  return {
    allowPatterns: sanitizeApprovalPatternList(obj.allowPatterns),
    denyPatterns: sanitizeApprovalPatternList(obj.denyPatterns),
    smartPolicy,
    timeoutSec,
  }
}

const ApprovalSettingsSchema = z.unknown().transform((v): ApprovalSettings => sanitizeApprovalSettings(v))

const MainSettingsSchema = z.object({
  version: z.number().default(2),
  agentSandbox: z.boolean().default(true),
  agentSelfImprove: z.boolean().default(true),
  /** Worker fs write-path jail: true = writes outside sandbox roots throw E_SANDBOX_DENIED. */
  sandboxHardening: z.boolean().default(true),
  llmProvider: z.string().optional(),
  llmModel: z.string().optional(),
  /** Last model used by an agent:run — carried into runs without explicit modelOverride. */
  lastModel: z
    .object({ providerId: z.string().min(1), modelId: z.string().min(1) })
    .nullable()
    .default(null),
  customModels: z.array(CustomModelMetaSchema).default([]),
  /** Host-owned API-key provider endpoint/host config (#119); keys live only in sealed store. */
  apiKeyProviders: ApiKeyProviderSettingsSchema.optional(),
  /** User-supplied Azure endpoint (no secrets). Absent = not configured. */
  azureEndpoint: AzureEndpointField.optional(),
  /**
   * #165 主动消息 master switch. Default ON (user decision): the judge stays
   * silent unless it has something genuinely worth interrupting for, and two
   * judgment passes are always at least `MIN_JUDGE_GAP_MS` (60 min) apart —
   * state.ts#canSend enforces the gap — so "on" is not the same as "chatty".
   *
   * There is deliberately **no Settings-page toggle**: the control surface is the
   * agent tool `proactive.prefs` (agent/proactive/tool.ts), so the user turns this
   * off by telling the agent ("别老打扰我"). The field stays because the tool
   * writes it and tick.ts reads it.
   *
   * QA-1026 (§5): the old `proactiveDailyMax` per-day ceiling is GONE. It is
   * deliberately not re-added as a passthrough field either — a settings.json
   * written by an older build still loads because zod strips unknown keys on
   * parse (see `loadFromDisk`), so the persisted value is accepted and ignored
   * instead of failing validation and silently resetting the whole profile.
   */
  proactiveEnabled: z.boolean().default(true),
  /**
   * #165 用户对主动消息的自由文本要求（≤500 字符），由 Agent 工具
   * `proactive.prefs` 写入，注入裁判 prompt。用户原话示例：「别在周末打扰我」
   * 「只告诉我 deadline 的事」「少发点，一周一次就够」。
   *
   * 为什么是 setting 而不是 prompt：它是**用户数据**，必须跨会话/跨 run 存活；
   * 裁判每次 tick 都在新进程里读 settings，所以这里就是 SoR。
   */
  proactiveGuidance: z.string().max(500).default(''),
  /**
   * #84 — single global thinking-level preference (`minimal|low|medium|high|xhigh|max|ultra`).
   * Invalid/missing values fold to `medium`. Legacy per-model `thinkingLevels` is
   * intentionally ignored (unknown key stripped by zod) with no migration.
   */
  thinkingLevel: ThinkingLevelField,
  /**
   * OAuth subscription providers' user overrides. Keyed by provider id
   * (`grok-oauth`, `deepseek-oauth`, …) and never contains secrets. An absent or
   * empty provider entry is equivalent to "no overrides".
   */
  oauthModelOverrides: OAuthModelOverridesField.default({}),
  sharing: SharingSettingsSchema.optional(),
  approval: ApprovalSettingsSchema.optional(),
})

export type MainSettings = z.infer<typeof MainSettingsSchema>

// ── Default ──

/** #165 defaults, exported so the agent tool's gate can assert against them. */
export const DEFAULT_PROACTIVE_ENABLED = true

const DEFAULT_SETTINGS: MainSettings = Object.freeze({ version: 2, agentSandbox: true, agentSelfImprove: true, sandboxHardening: true, customModels: [], lastModel: null, proactiveEnabled: DEFAULT_PROACTIVE_ENABLED, proactiveGuidance: '', thinkingLevel: DEFAULT_THINKING_LEVEL, oauthModelOverrides: {} })

// ── Internal state ──

let dataRoot: string | null = null
let cache: MainSettings | null = null
/** mtime of the settings.json the in-memory cache was built from (-1 = absent). */
let cacheMtimeMs = -1
/** True when the most recent disk load failed (transient lock or corrupt JSON). */
let lastLoadFailed = false
let lastLoadErrorCode: string | null = null
let lastLoadWasTransient = false
/** Whether the corrupt file was safely backed up before any overwrite may happen. */
let lastBackupOk = true
/** Signature of the corrupt file already backed up (avoids one backup per read retry). */
let lastCorruptSignature: string | null = null

// ── Lifecycle ──

export function setSettingsDataRoot(root: string): void {
  dataRoot = root
  cache = null // invalidate on re-init
  cacheMtimeMs = -1
  lastLoadFailed = false
  lastLoadErrorCode = null
  lastLoadWasTransient = false
  lastBackupOk = true
  lastCorruptSignature = null
}

export function getDataRoot(): string | null {
  return dataRoot
}

// ── Helpers ──

function ensureDataRoot(): string {
  if (!dataRoot) throw new Error('Settings dataRoot not initialized')
  return dataRoot
}

function filePath(): string {
  return join(ensureDataRoot(), 'settings.json')
}

const LOAD_RETRY_BACKOFF_MS = [5, 15, 30, 60]

function isTransientReadCode(code: string | undefined): boolean {
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES'
}

/** Timestamped backup so repeated corrupt loads never overwrite the only copy. */
function backupCorruptFile(fp: string): boolean {
  try {
    if (!existsSync(fp)) return true
    let ts = Date.now()
    let dst = `${fp}.corrupt.${ts}.bak`
    while (existsSync(dst)) {
      ts += 1
      dst = `${fp}.corrupt.${ts}.bak`
    }
    copyFileSync(fp, dst)
    return true
  } catch {
    return false
  }
}

function loadFromDisk(): MainSettings {
  const fp = filePath()
  lastLoadFailed = false
  lastLoadErrorCode = null
  lastLoadWasTransient = false
  lastBackupOk = true
  let raw: string | null = null
  for (let attempt = 0; ; attempt += 1) {
    try {
      raw = readFileSync(fp, 'utf-8')
      break
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return DEFAULT_SETTINGS
      const delay = LOAD_RETRY_BACKOFF_MS[attempt]
      if (isTransientReadCode(code) && delay !== undefined) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay)
        continue
      }
      lastLoadFailed = true
      lastLoadErrorCode = code ?? 'UNKNOWN'
      lastLoadWasTransient = isTransientReadCode(code)
      return DEFAULT_SETTINGS
    }
  }
  try {
    const json = JSON.parse(raw as string)
    // v1 → v2 additive migration: pre-v2/versionless files get version 2. Unknown future keys are dropped by zod (N-1 safe).
    // This is also the back-compat path for the removed `proactiveDailyMax` (QA-1026 §5):
    // an old settings.json carrying it must LOAD (parse succeeds, key stripped) and the
    // value must stay ignored — never resurrect the field, never fail the whole file.
    const legacy = json == null || json.version == null || json.version < 2
    const migrated = legacy ? { ...(json ?? {}), version: 2 } : json
    const parsed = MainSettingsSchema.parse(migrated) as MainSettings
    lastCorruptSignature = null
    return parsed
  } catch {
    // Preserve the corrupt/unsupported file under a unique timestamped name so a
    // later setMainSettings save can never silently overwrite the only user copy.
    lastLoadFailed = true
    lastLoadErrorCode = 'CORRUPT'
    lastLoadWasTransient = false
    let signature = String(raw)
    try {
      const st = statSync(fp)
      signature = `${st.mtimeMs}:${st.size}`
    } catch { /* keep raw signature */ }
    if (signature !== lastCorruptSignature) {
      lastBackupOk = backupCorruptFile(fp)
      if (lastBackupOk) lastCorruptSignature = signature
    }
    return DEFAULT_SETTINGS
  }
}

/** crash-atomic: unique same-dir tmp + bounded retry for Windows reader locks. */
let atomicWriteCounter = 0
const RENAME_BACKOFF_MS = [5, 10, 20, 40]

export function atomicWriteFileSync(
  target: string,
  data: string,
  deps: { rename?: typeof renameSync; unlink?: typeof unlinkSync; sleep?: (ms: number) => void } = {},
): void {
  const tmp = `${target}.tmp-${process.pid}-${++atomicWriteCounter}`
  const commit = deps.rename ?? renameSync
  const remove = deps.unlink ?? unlinkSync
  writeFileSync(tmp, data, 'utf-8')
  try {
    for (let attempt = 0; ; attempt += 1) {
      try {
        commit(tmp, target)
        return
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        const delay = RENAME_BACKOFF_MS[attempt]
        if ((code !== 'EPERM' && code !== 'EBUSY') || delay === undefined) throw error
        if (deps.sleep) deps.sleep(delay)
        else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay)
      }
    }
  } catch (error) {
    try { remove(tmp) } catch { /* best-effort cleanup */ }
    throw error
  }
}

function saveToDisk(settings: MainSettings): void {
  const root = ensureDataRoot()
  if (!existsSync(root)) mkdirSync(root, { recursive: true })
  atomicWriteFileSync(filePath(), JSON.stringify(settings, null, 2))
}

// ── Public API ──

export function getMainSettings(): MainSettings {
  // settings.json has more than one writer: this module AND pack backends that
  // own their own store (the models pack writes customModels[] directly). Re-read
  // when the file changed on disk, otherwise a later setMainSettings would merge
  // over a stale snapshot and silently resurrect / clobber the pack's write.
  const mtime = settingsFileMtimeMs()
  if (!cache || mtime !== cacheMtimeMs) {
    cache = loadFromDisk()
    // Never pin the fallback cache to an unreadable file's mtime: the next read must retry.
    cacheMtimeMs = lastLoadFailed ? -2 : mtime
  }
  return cache
}

/** mtime of settings.json, or -1 when it does not exist yet. */
function settingsFileMtimeMs(): number {
  try {
    return statSync(filePath()).mtimeMs
  } catch {
    return -1
  }
}

export function setMainSettings(partial: {
  agentSandbox?: boolean
  sandboxHardening?: boolean
  llmProvider?: string
  llmModel?: string
  lastModel?: { providerId: string; modelId: string } | null
  customModels?: CustomModelMeta[]
  azureEndpoint?: AzureEndpointSettings
  proactiveEnabled?: boolean
  proactiveGuidance?: string
  /** #84 — single global thinking-level preference. */
  thinkingLevel?: ThinkingLevel
  /**
   * OAuth model overrides — FULL map: the caller reads
   * `getMainSettings().oauthModelOverrides`, applies its change and passes the
   * whole map back, so a stale snapshot can only clobber the provider it names.
   */
  oauthModelOverrides?: OAuthModelOverridesMap
  sharing?: SharingSettings
  approval?: ApprovalSettings
}): MainSettings {
  const current = getMainSettings()
  if (lastLoadFailed) {
    if (lastLoadWasTransient) {
      throw new Error(
        `settings.json is temporarily unreadable (${lastLoadErrorCode ?? 'locked'}); refusing to overwrite user settings`,
      )
    }
    if (lastLoadErrorCode === 'CORRUPT') {
      if (!lastBackupOk) {
        throw new Error('settings.json is corrupt and could not be backed up; refusing to overwrite user settings')
      }
    } else if (existsSync(filePath())) {
      throw new Error(
        `settings.json could not be read (${lastLoadErrorCode ?? 'unknown'}); refusing to overwrite user settings`,
      )
    }
  }
  // Zod strips unknown keys on load; spreading a partial update is enough.
  const merged: MainSettings = { ...current, ...partial }
  saveToDisk(merged)
  cache = merged
  lastLoadFailed = false
  lastLoadErrorCode = null
  lastLoadWasTransient = false
  lastBackupOk = true
  lastCorruptSignature = null
  cacheMtimeMs = settingsFileMtimeMs()
  return merged
}

/**
 * #84 read side: the single global thinking level.
 *
 * Absent / empty / malformed stored value → `DEFAULT_THINKING_LEVEL` (`medium`).
 * Never throws when the settings root is not initialised (headless import,
 * plain-node selfcheck) — it answers the default instead.
 */
export function getGlobalThinkingLevel(): ThinkingLevel {
  try {
    return getMainSettings().thinkingLevel ?? DEFAULT_THINKING_LEVEL
  } catch {
    return DEFAULT_THINKING_LEVEL
  }
}

/**
 * #84 write side: persist the single global thinking level. Validates via
 * `parseThinkingLevel` and throws on invalid values so the IPC layer can return
 * `{ok:false,message}` without touching disk.
 */
export function setGlobalThinkingLevel(level: unknown): ThinkingLevel {
  const parsed = parseThinkingLevel(level)
  if (!parsed) throw new Error(`level must be one of ${THINKING_LEVELS.join('|')}`)
  setMainSettings({ thinkingLevel: parsed })
  return parsed
}

/**
 * Back-compat read alias: ignores the old `(providerId, modelId)` arguments and
 * returns the global level so existing callers keep working seamlessly.
 */
export function getThinkingLevel(_providerId?: string, _modelId?: string): ThinkingLevel {
  return getGlobalThinkingLevel()
}

/**
 * Read one provider's OAuth model overrides. Never throws when the settings root
 * is not initialised (headless import / selfcheck): a missing override must not be
 * able to break model listing.
 */
export function getOAuthModelOverrides(providerId: string): OAuthProviderModelOverrides | undefined {
  if (typeof providerId !== 'string' || providerId.length === 0) return undefined
  try {
    return getMainSettings().oauthModelOverrides?.[providerId]
  } catch {
    return undefined
  }
}

/**
 * Write one provider's overrides through the single settings writer.
 *
 * `undefined` / an empty override deletes the provider entry, so a user who removed
 * the last custom model and restored every hidden one leaves no empty husk behind
 * in `settings.json`. The value is re-sanitized here (not only by the schema) so a
 * hand-written caller can never persist a `::` id or an out-of-range limit.
 */
export function setOAuthModelOverrides(
  providerId: string,
  overrides: OAuthProviderModelOverrides | undefined,
): void {
  if (typeof providerId !== 'string' || providerId.trim().length === 0) {
    throw new Error('providerId must be a non-empty string')
  }
  const current = { ...(getMainSettings().oauthModelOverrides ?? {}) }
  const normalized = sanitizeOAuthModelOverrides({ [providerId]: overrides })[providerId]
  const isEmpty = !normalized
    || ((normalized.customModels?.length ?? 0) === 0 && (normalized.hiddenModelIds?.length ?? 0) === 0)
  if (isEmpty) {
    delete current[providerId]
  } else {
    current[providerId] = normalized
  }
  setMainSettings({ oauthModelOverrides: current })
}

/** Normalized sharing settings; never throws when root uninitialized. */
export function getSharingSettings(): SharingSettings {
  try {
    const raw = getMainSettings().sharing
    const fallback = (): SharingSettings => ({ ...DEFAULT_SHARING_SETTINGS, pausedProviders: {}, providerLimits: {}, excludedModels: {} })
    if (!raw) return fallback()
    const parsed = SharingSettingsSchema.safeParse(raw)
    return parsed.success ? parsed.data : fallback()
  } catch {
    return { ...DEFAULT_SHARING_SETTINGS, pausedProviders: {}, providerLimits: {}, excludedModels: {} }
  }
}

/** Normalized approval settings; never throws when root uninitialized. */
export function getApprovalSettings(): ApprovalSettings {
  try {
    const raw = getMainSettings().approval
    const fallback = (): ApprovalSettings => sanitizeApprovalSettings(DEFAULT_APPROVAL_SETTINGS)
    if (!raw) return fallback()
    return sanitizeApprovalSettings(raw)
  } catch {
    return sanitizeApprovalSettings(DEFAULT_APPROVAL_SETTINGS)
  }
}

export function setApprovalSettings(patch: Partial<ApprovalSettings>): ApprovalSettings {
  const current = getApprovalSettings()
  const definedPatch: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value !== undefined) definedPatch[key] = value
  }
  const next = sanitizeApprovalSettings({ ...current, ...definedPatch })
  setMainSettings({ approval: next })
  return next
}

export function setSharingSettings(partial: Partial<SharingSettings>): SharingSettings {
  const current = getSharingSettings()
  const merged = SharingSettingsSchema.parse({
    ...current,
    ...partial,
    pausedProviders: { ...current.pausedProviders, ...(partial.pausedProviders ?? {}) },
    ...(partial.excludedModels === undefined ? { excludedModels: current.excludedModels } : { excludedModels: partial.excludedModels }),
  })
  // Secrets must never land in settings.json (hard invariant).
  const { ...safe } = merged as SharingSettings & Record<string, unknown>
  delete (safe as Record<string, unknown>).secret
  delete (safe as Record<string, unknown>).enrollmentSecret
  delete (safe as Record<string, unknown>).token
  delete (safe as Record<string, unknown>).accessToken
  delete (safe as Record<string, unknown>).refreshToken
  delete (safe as Record<string, unknown>).cookie
  setMainSettings({ sharing: safe as SharingSettings })
  return getSharingSettings()
}
