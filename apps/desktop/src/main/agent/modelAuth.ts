import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs'
import { join } from 'path'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import type { CredentialInfo } from '@earendil-works/pi-ai'
import { resolveLlmConfig, resolveLlmDataRoot } from './llmConfig'
import { getMainSettings, setMainSettings, type CustomModelMeta } from '../settings/store'

// ─── custom model helpers ────────────────────────────────────────────────────

export type { CustomModelMeta }

/**
 * Minimal ProviderConfigInput shape for registerProvider.
 * ponytail: import ProviderConfigInput from pi-coding-agent when it becomes public API.
 */
export interface CustomProviderConfig {
  name?: string
  baseUrl?: string
  api?: string
  headers?: Record<string, string>
  authHeader?: boolean
  models?: Array<{
    id: string
    name: string
    api?: string
    baseUrl?: string
    reasoning: boolean
    input: ('text' | 'image')[]
    cost: { input: number; output: number; cacheRead: number; cacheWrite: number }
    contextWindow: number
    maxTokens: number
    headers?: Record<string, string>
  }>
}

/** Build a ProviderConfigInput from secret-free meta. apiKey stays in ModelRuntime auth store. */
export function toProviderConfig(entry: CustomModelMeta): CustomProviderConfig {
  return {
    name: entry.name,
    baseUrl: entry.baseUrl,
    api: 'openai-completions',
    headers: entry.headers,
    authHeader: true,
    models: [
      {
        id: entry.modelId,
        name: entry.name,
        api: 'openai-completions',
        reasoning: false,
        input: ['text', 'image'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: entry.contextWindow ?? 32768,
        maxTokens: entry.maxTokens ?? 2048,
      },
    ],
  }
}

export function listCustomModelMetas(): CustomModelMeta[] {
  return getMainSettings().customModels ?? []
}

export function saveCustomModelMetas(list: CustomModelMeta[]): void {
  setMainSettings({ customModels: list })
}

/** Register all custom model providers with the runtime. Idempotent-ish — re-registration overwrites. */
export async function ensureCustomProvidersRegistered(runtime?: ModelRuntime): Promise<void> {
  const rt = runtime ?? (await getModelAuthRuntime())
  for (const entry of listCustomModelMetas()) {
    rt.registerProvider(entry.id, toProviderConfig(entry) as any)
  }
}

/** Unregister a custom provider. */
export function unregisterCustomProvider(id: string, runtime?: ModelRuntime): void {
  if (runtime) {
    runtime.unregisterProvider(id)
  }
  // ponytail: when runtime not passed, caller must pass it explicitly.
  // getModelAuthRuntime() is async so can't be used here synchronously.
}

/** Check whether a custom provider has a stored/runtime API key. */
export async function hasCustomKey(id: string, runtime?: ModelRuntime): Promise<boolean> {
  const rt = runtime ?? (await getModelAuthRuntime())
  return rt.hasConfiguredAuth(id)
}

// ─── secret-free DTOs ─────────────────────────────────────────────────────────

export type ProviderAuthRow = {
  providerId: string
  name?: string
  configured: boolean
  type?: 'api_key' | 'oauth'
  source?: 'stored' | 'runtime' | 'environment' | 'fallback' | 'models_json_key' | 'models_json_command' | 'legacy_file'
  label?: string
  canLogout: boolean
  supportsApiKey: boolean
  supportsOauth: boolean
}

export type ModelRow = { providerId: string; id: string; name?: string }

export type ModelAuthStatus = {
  defaultProvider: string
  defaultModel: string
  defaultSource: 'env' | 'settings' | 'legacy_file' | 'default'
  canRunPi: boolean
  credentials: ProviderAuthRow[]
  envLocked: boolean
}

// ─── data root ────────────────────────────────────────────────────────────────

let dataRoot: string | null = null

export function setModelAuthDataRoot(root: string): void {
  dataRoot = root
}

function getModelAuthDataRoot(): string {
  if (!dataRoot) throw new Error('modelAuth data root not set — call setModelAuthDataRoot first')
  return dataRoot
}

// ─── runtime singleton ────────────────────────────────────────────────────────

let runtimePromise: Promise<ModelRuntime> | null = null

export function getModelAuthRuntime(): Promise<ModelRuntime> {
  if (runtimePromise) return runtimePromise
  const root = getModelAuthDataRoot()
  const authPath = join(root, 'pi', 'auth.json')
  const modelsPath = join(root, 'pi', 'models.json')
  mkdirSync(join(root, 'pi'), { recursive: true })
  runtimePromise = ModelRuntime.create({ authPath, modelsPath }).then(async (rt) => {
    await ensureCustomProvidersRegistered(rt)
    return rt
  })
  return runtimePromise
}

export function invalidateModelAuthRuntime(): void { runtimePromise = null }

/** Write api_key credential directly to auth.json. Used as durable fallback when runtime.login fails. */
export async function persistApiKey(providerId: string, apiKey: string): Promise<void> {
  const root = getModelAuthDataRoot()
  const authPath = join(root, 'pi', 'auth.json')

  if (!existsSync(authPath)) {
    mkdirSync(join(root, 'pi'), { recursive: true })
  }

  let data: Record<string, unknown> = {}
  if (existsSync(authPath)) {
    try {
      data = JSON.parse(readFileSync(authPath, 'utf-8'))
    } catch {
      // corrupt file, start fresh
    }
  }

  data[providerId] = { type: 'api_key', key: apiKey }
  writeFileSync(authPath, JSON.stringify(data, null, 2), { encoding: 'utf-8', mode: 0o600 })
}

// ─── URL guard ────────────────────────────────────────────────────────────────

export function assertOpenExternalUrl(url: string): boolean {
  try {
    const u = new URL(url)
    if (u.protocol === 'https:') return true
    if (u.protocol === 'http:') {
      // allow localhost only — block arbitrary http: for security
      if (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]') {
        return true
      }
    }
    return false
  } catch {
    return false
  }
}

// ─── legacy migration ─────────────────────────────────────────────────────────

/** Read llm.json apiKey (file-only, not env). */
function readLegacyFileApiKey(root: string): { key?: string; provider?: string } {
  const p = join(root, 'llm.json')
  if (!existsSync(p)) return {}
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8')) as unknown
    if (!raw || typeof raw !== 'object') return {}
    const o = raw as Record<string, unknown>
    return {
      key: typeof o.apiKey === 'string' ? o.apiKey.trim() : undefined,
      provider: typeof o.provider === 'string' ? o.provider.trim() : undefined,
    }
  } catch {
    return {}
  }
}

/**
 * If llm.json has an apiKey and the provider has no stored credential,
 * apply it as a runtime api key so pi sessions work immediately.
 *
 * ponytail: runtime api keys are NOT persisted across restarts — login
 * via `ModelRuntime.login()` with AuthInteraction once UI is available
 * (Step 3 IPC wiring). Until then, the key is applied per-session.
 */
export async function migrateLegacyLlmJsonIfNeeded(): Promise<void> {
  const root = getModelAuthDataRoot()
  const legacy = readLegacyFileApiKey(root)
  if (!legacy.key || !legacy.key.length) return

  const llm = resolveLlmConfig({ dataRoot: root })
  const provider = (legacy.provider || llm.provider || '').trim()
  if (!provider) return

  const runtime = await getModelAuthRuntime()
  const creds = await runtime.listCredentials()
  const exists = creds.some(c => c.providerId === provider)
  if (exists) return

  await runtime.setRuntimeApiKey(provider, legacy.key)
}

// ─── status builder ───────────────────────────────────────────────────────────

function defaultSource(llmConfig: ReturnType<typeof resolveLlmConfig>): ModelAuthStatus['defaultSource'] {
  if (process.env['FATIAO_LLM_PROVIDER'] || process.env['FATIAO_LLM_MODEL']) return 'env'
  const root = dataRoot ?? resolveLlmDataRoot()
  const p = join(root, 'llm.json')
  if (!existsSync(p)) return 'default'
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8')) as unknown
    if (raw && typeof raw === 'object') {
      const o = raw as Record<string, unknown>
      if (o.provider || o.model) return 'legacy_file'
    }
  } catch {
    // ignore corrupt file
  }
  return 'default'
}

function isEnvKeySet(): boolean {
  return !!(process.env['FATIAO_LLM_API_KEY']?.trim() || process.env['LLM_API_KEY']?.trim())
}

export async function buildModelAuthStatus(): Promise<ModelAuthStatus> {
  const root = getModelAuthDataRoot()
  const llm = resolveLlmConfig({ dataRoot: root })
  const runtime = await getModelAuthRuntime()

  const envHasKey = isEnvKeySet()
  const agentMode = (process.env['FATIAO_AGENT_MODE'] || '').trim()
  const isMock = agentMode === 'mock'

  // ── credentials ──
  const credInfos = await runtime.listCredentials()
  const rows: ProviderAuthRow[] = []

  for (const ci of credInfos) {
    const provider = runtime.getProvider(ci.providerId)
    const status = runtime.getProviderAuthStatus(ci.providerId)
    rows.push({
      providerId: ci.providerId,
      name: provider?.name,
      configured: status.configured,
      type: ci.type,
      source: status.source,
      label: status.label,
      canLogout: status.source !== 'environment',
      supportsApiKey: !!provider?.auth?.apiKey,
      supportsOauth: !!provider?.auth?.oauth,
    })
  }

  // surface env-locked default-provider credential if not already listed
  if (envHasKey && llm.provider) {
    const already = rows.some(r => r.providerId === llm.provider && r.source === 'environment')
    if (!already) {
      const provider = runtime.getProvider(llm.provider)
      rows.push({
        providerId: llm.provider,
        name: provider?.name,
        configured: true,
        type: 'api_key',
        source: 'environment',
        label: llm.apiKeyEnv,
        canLogout: false,
        supportsApiKey: !!provider?.auth?.apiKey,
        supportsOauth: !!provider?.auth?.oauth,
      })
    }
  }

  // surface configured providers not yet listed (e.g. models.json key)
  for (const p of runtime.getProviders()) {
    if (rows.some(r => r.providerId === p.id)) continue
    if (!runtime.hasConfiguredAuth(p.id)) continue
    const status = runtime.getProviderAuthStatus(p.id)
    rows.push({
      providerId: p.id,
      name: p.name,
      configured: status.configured,
      type: undefined,
      source: status.source,
      label: status.label,
      canLogout: status.source !== 'environment',
      supportsApiKey: !!p.auth?.apiKey,
      supportsOauth: !!p.auth?.oauth,
    })
  }

  // ── canRunPi ──
  // true if NOT mock AND any provider has auth (env, legacy, stored, runtime)
  const legacy = readLegacyFileApiKey(root)
  const anyLegacy = !!legacy.key
  const anyStored = credInfos.length > 0
  const anyRuntime = runtime.getProviders().some(p => runtime.hasConfiguredAuth(p.id))
  const canRunPi = !isMock && (envHasKey || anyLegacy || anyStored || anyRuntime)

  return {
    defaultProvider: llm.provider,
    defaultModel: llm.model,
    defaultSource: defaultSource(llm),
    canRunPi,
    credentials: rows,
    envLocked: envHasKey,
  }
}

export async function hasConfiguredPiAuth(): Promise<boolean> {
  const status = await buildModelAuthStatus()
  return status.canRunPi
}

/** Check whether a specific provider can authenticate for pi mode.
 *  custom_* never inherits env/legacy keys (auth.json / runtime only). */
export async function providerHasPiAuth(providerId: string): Promise<boolean> {
  const root = getModelAuthDataRoot()
  const runtime = await getModelAuthRuntime()

  if (runtime.hasConfiguredAuth(providerId)) return true

  // custom providers must use stored/runtime auth only — no env/legacy misbind
  if (providerId.startsWith('custom_')) return false

  const envKey = process.env['FATIAO_LLM_API_KEY']?.trim() || process.env['LLM_API_KEY']?.trim()
  if (envKey) {
    const envLock = process.env['FATIAO_LLM_PROVIDER']?.trim()
    if (envLock) return envLock === providerId
    // Unbound env key: only for settings/file base provider — NEVER invent deepseek
    try {
      const s = getMainSettings()
      const file = readLegacyFileApiKey(getModelAuthDataRoot())
      const base = (s.llmProvider || file.provider || '').trim()
      return !!base && providerId === base
    } catch {
      return false
    }
  }

  const legacy = readLegacyFileApiKey(root)
  if (legacy.key && (!legacy.provider || legacy.provider === providerId)) return true

  return false
}

// ─── runnable chat options (mirrors useChatModelOptions filter) ───────────────

/** Collect every chat model that has usable auth right now.
 *  Matches the logic in useChatModelOptions: custom with hasKey, catalog with configured auth, skip custom_*. */
export async function listRunnableChatOptions(): Promise<Array<{ providerId: string; modelId: string }>> {
  const runtime = await getModelAuthRuntime()
  const seen = new Set<string>()
  const result: Array<{ providerId: string; modelId: string }> = []

  // 1. Custom models with configured auth
  for (const entry of listCustomModelMetas()) {
    if (!(await hasCustomKey(entry.id, runtime))) continue
    const key = `${entry.id}::${entry.modelId}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push({ providerId: entry.id, modelId: entry.modelId })
  }

  // 2. Non-custom providers with configured auth — each model
  for (const provider of runtime.getProviders()) {
    if (provider.id.startsWith('custom_')) continue
    if (!runtime.hasConfiguredAuth(provider.id)) continue
    for (const model of runtime.getModels(provider.id)) {
      const key = `${provider.id}::${model.id}`
      if (seen.has(key)) continue
      seen.add(key)
      result.push({ providerId: provider.id, modelId: model.id })
    }
  }

  return result
}

/** Return the single runnable chat option when exactly one exists, else undefined. */
export async function resolveAutoModelOverride(): Promise<{ providerId: string; modelId: string } | undefined> {
  const options = await listRunnableChatOptions()
  if (options.length === 1) return options[0]
  return undefined
}
