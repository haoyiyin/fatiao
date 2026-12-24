/**
 * Host-owned API-key provider store (#119).
 *
 * Secret/state split:
 *   - API keys live ONLY in `<dataRoot>/agent/credentials.enc` under
 *     `apikey_<slug>` via the sealed encryptedStore. Legacy
 *     `plugin_provider-<slug>` keys are read through and atomically migrated
 *     with read-back verification.
 *   - Non-secret endpoint/host config lives in `settings.json` under
 *     `apiKeyProviders` (never any key material). Legacy provider pack
 *     `config.json` endpoint/host values migrate too, ignoring `api-key`.
 *
 * No electron imports: the module runs in main, the sandboxed worker host and
 * plain-node selfchecks.
 */

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import {
  API_KEY_PROVIDER_SLUGS,
  BUILTIN_API_KEY_PROVIDERS,
  apiKeyProviderId,
  getApiKeyProviderPreset,
  legacyPluginProviderId,
  type ApiKeyProviderPreset,
} from './catalog'
import {
  deleteCredentialSync,
  readCredentialSync,
  writeCredentialSync,
} from '../credentials/encryptedStore'
import { createCredentialStore } from '../credentials/credentialStore'
import {
  atomicWriteFileSync,
  getDataRoot,
  getMainSettings,
  setMainSettings,
  type MainSettings,
} from '../../settings/store'
import { assertSafeUrl, isPrivateIp } from '../../tools/urlGuard'
import { toPluginProviderConfig } from '../../pluginProviders'
import type { CustomProviderConfig } from '../modelAuth'

export const MAX_API_KEY_PROVIDER_KEY_CHARS = 8192

export const ApiKeyProviderConfigSchema = z.object({
  endpoint: z.string().optional(),
  host: z.string().optional(),
})

/** Drop-in schema for `MainSettingsSchema.apiKeyProviders` in Lane 119-C1. */
export const ApiKeyProviderSettingsSchema = z.record(z.string(), ApiKeyProviderConfigSchema)

export type ApiKeyProviderConfig = z.infer<typeof ApiKeyProviderConfigSchema>
export type ApiKeyProviderSettings = z.infer<typeof ApiKeyProviderSettingsSchema>

export interface ApiKeyProviderRow {
  slug: string
  providerId: string
  name: string
  nameZh: string
  api: string
  baseUrl: string
  resolvedBaseUrl: string
  hasKey: boolean
  ready: boolean
  endpoint?: string
  host?: string
  hostChoices?: string[]
  requiresEndpoint?: boolean
  models: Array<{
    id: string
    name: string
    reasoning?: boolean
    api?: string
    contextWindow?: number
    maxTokens?: number
  }>
}

export type Ok<T> = { ok: true; value: T }
export type Err = { ok: false; message: string }
export type Result<T> = Ok<T> | Err

export interface ApiKeyProviderRuntimeConfig {
  id: string
  name: string
  config: CustomProviderConfig
  apiKey?: string
  hasKey: boolean
}

function failure(message: string): Err {
  return { ok: false, message }
}

function sanitizeConfig(raw: unknown): ApiKeyProviderConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  const out: ApiKeyProviderConfig = {}
  if (typeof rec['endpoint'] === 'string' && rec['endpoint'].trim().length > 0) {
    out.endpoint = rec['endpoint'].trim()
  }
  if (typeof rec['host'] === 'string' && rec['host'].trim().length > 0) {
    out.host = rec['host'].trim()
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function sanitizeConfigMap(raw: unknown): Record<string, ApiKeyProviderConfig> {
  const out: Record<string, ApiKeyProviderConfig> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof key !== 'string' || key.length === 0 || key.length > 128) continue
    const cfg = sanitizeConfig(value)
    if (cfg) out[key] = cfg
  }
  return out
}

function readRawSettingsObject(dataRoot: string): Record<string, unknown> | undefined {
  try {
    const raw = readFileSync(join(dataRoot, 'settings.json'), 'utf-8')
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    return parsed as Record<string, unknown>
  } catch {
    return undefined
  }
}

function readConfigMap(dataRoot: string): Record<string, ApiKeyProviderConfig> {
  const settingsRoot = getDataRoot()
  if (settingsRoot && resolve(settingsRoot) === resolve(dataRoot)) {
    try {
      const storeSettings = getMainSettings() as unknown as Record<string, unknown>
      const fromStore = sanitizeConfigMap(storeSettings['apiKeyProviders'])
      if (Object.keys(fromStore).length > 0) return fromStore
    } catch {
      // Uninitialized/corrupt settings store: fall through to the disk copy.
    }
  }
  const raw = readRawSettingsObject(dataRoot)
  return sanitizeConfigMap(raw?.['apiKeyProviders'])
}

function writeConfigMap(dataRoot: string, map: Record<string, ApiKeyProviderConfig>): void {
  const normalized: Record<string, ApiKeyProviderConfig> = {}
  for (const [key, value] of Object.entries(map)) {
    const cfg = sanitizeConfig(value)
    if (cfg) normalized[key] = cfg
  }
  const settingsRoot = getDataRoot()
  if (settingsRoot && resolve(settingsRoot) === resolve(dataRoot)) {
    const partial = { apiKeyProviders: normalized } as unknown as Parameters<typeof setMainSettings>[0]
    setMainSettings(partial)
    return
  }
  // Settings store not initialized for this root (selfchecks / early boot):
  // write only this field while preserving every other settings key.
  const current = readRawSettingsObject(dataRoot) ?? {}
  const next = { ...current, apiKeyProviders: normalized } as Record<string, unknown>
  mkdirSync(dataRoot, { recursive: true })
  atomicWriteFileSync(join(dataRoot, 'settings.json'), JSON.stringify(next, null, 2))
}

function configForPreset(
  map: Record<string, ApiKeyProviderConfig>,
  preset: ApiKeyProviderPreset,
): ApiKeyProviderConfig {
  return (
    map[preset.slug] ??
    map[preset.providerId] ??
    map[legacyPluginProviderId(preset.slug)] ??
    {}
  )
}

function setConfigForPreset(
  map: Record<string, ApiKeyProviderConfig>,
  preset: ApiKeyProviderPreset,
  cfg: ApiKeyProviderConfig,
): void {
  delete map[preset.providerId]
  delete map[legacyPluginProviderId(preset.slug)]
  if (Object.keys(cfg).length > 0) map[preset.slug] = cfg
  else delete map[preset.slug]
}

function readSealedKey(dataRoot: string, providerId: string): string | undefined {
  try {
    const store = createCredentialStore(dataRoot)
    const resolved = store.resolveApiKey(providerId)
    if (typeof resolved === 'string' && resolved.length > 0) return resolved
  } catch {
    // fall through to direct sealed read
  }
  try {
    const cred = readCredentialSync(dataRoot, providerId)
    if (cred && cred.type === 'api_key' && typeof cred.key === 'string' && cred.key.length > 0) {
      return cred.key
    }
  } catch {
    // unreadable store → not configured
  }
  return undefined
}

/**
 * Resolve a provider's API key: `apikey_<slug>` first, with backward-compatible
 * read-through to a legacy `plugin_provider-<slug>` sealed credential.
 */
export function resolveApiKeyProviderSecret(dataRoot: string, slugOrId: string): string | undefined {
  const preset = getApiKeyProviderPreset(slugOrId)
  if (!preset) return undefined
  return (
    readSealedKey(dataRoot, apiKeyProviderId(preset.slug)) ??
    readSealedKey(dataRoot, legacyPluginProviderId(preset.slug))
  )
}

export function resolveApiKeyProviderBaseUrl(
  preset: ApiKeyProviderPreset,
  cfg: ApiKeyProviderConfig | undefined,
): { ok: true; baseUrl: string } | { ok: false; message: string } {
  if (preset.slug === 'azure') {
    const endpoint = typeof cfg?.endpoint === 'string' ? cfg.endpoint.trim() : ''
    if (!endpoint) return { ok: false, message: 'endpoint is required' }
    const safe = assertSafeUrl(endpoint)
    if (!safe.ok) return { ok: false, message: safe.message }
    const host = safe.url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    if (host === 'localhost' || isPrivateIp(host)) {
      return { ok: false, message: 'endpoint host is not allowed' }
    }
    return { ok: true, baseUrl: endpoint }
  }
  if (preset.slug === 'qwen') {
    const host =
      typeof cfg?.host === 'string' && cfg.host.trim().length > 0
        ? cfg.host.trim()
        : (preset.hostDefault ?? 'dashscope-intl.aliyuncs.com')
    if (!preset.hostChoices?.includes(host)) {
      return {
        ok: false,
        message: `host must be one of: ${preset.hostChoices?.join(', ') ?? ''}`,
      }
    }
    return { ok: true, baseUrl: `https://${host}/compatible-mode/v1` }
  }
  return { ok: true, baseUrl: preset.baseUrl }
}

function legacyPackConfigValue(
  dataRoot: string,
  slug: string,
  field: 'endpoint' | 'host',
  preset: ApiKeyProviderPreset,
): string | undefined {
  const pluginsDir = join(dataRoot, 'agent', 'plugins')
  if (!existsSync(pluginsDir)) return undefined
  const base = `provider-${slug}`
  let entries: Array<{ name: string; isDirectory: () => boolean }>
  try {
    entries = readdirSync(pluginsDir, { withFileTypes: true })
  } catch {
    return undefined
  }
  const candidates = entries
    .filter((ent) => ent.isDirectory() && (ent.name === base || ent.name.startsWith(`${base}.retired`)))
    .map((ent) => ent.name)
    .sort((a, b) => {
      if (a === b) return 0
      if (a === base) return -1
      if (b === base) return 1
      return a.localeCompare(b)
    })
  for (const name of candidates) {
    const cfgPath = join(pluginsDir, name, 'config.json')
    try {
      const st = lstatSync(cfgPath)
      if (st.isSymbolicLink() || !st.isFile()) continue
      const parsed = JSON.parse(readFileSync(cfgPath, 'utf-8')) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      const rawVal = (parsed as Record<string, unknown>)[field]
      if (typeof rawVal !== 'string') continue
      const val = rawVal.trim()
      if (!val) continue
      // Ignore any legacy `api-key` field; only validate the non-secret field.
      const check = resolveApiKeyProviderBaseUrl(preset, { [field]: val })
      if (!check.ok) continue
      return val
    } catch {
      // unreadable/corrupt legacy config: try the next candidate
    }
  }
  return undefined
}

/**
 * Idempotent, non-throwing migration from the retired provider packs:
 *   - sealed `plugin_provider-<slug>` API keys → `apikey_<slug>` (verified);
 *   - legacy `provider-azure/config.json` endpoint and
 *     `provider-qwen/config.json` host → settings (retired aside dirs included).
 */
export function migrateLegacyApiKeyProviders(dataRoot: string): {
  migratedKeys: string[]
  migratedConfigs: string[]
} {
  const migratedKeys: string[] = []
  const migratedConfigs: string[] = []
  if (typeof dataRoot !== 'string' || dataRoot.trim().length === 0) {
    return { migratedKeys, migratedConfigs }
  }

  for (const preset of BUILTIN_API_KEY_PROVIDERS) {
    const targetId = apiKeyProviderId(preset.slug)
    const legacyId = legacyPluginProviderId(preset.slug)
    const currentKey = readSealedKey(dataRoot, targetId)
    if (!currentKey) {
      try {
        const legacy = readCredentialSync(dataRoot, legacyId)
        if (legacy && legacy.type === 'api_key' && typeof legacy.key === 'string' && legacy.key.length > 0) {
          const legacyKey = legacy.key
          try {
            writeCredentialSync(dataRoot, targetId, { ...legacy, type: 'api_key', key: legacyKey })
            const back = readCredentialSync(dataRoot, targetId)
            if (back && back.type === 'api_key' && back.key === legacyKey) {
              migratedKeys.push(preset.slug)
            } else {
              try {
                deleteCredentialSync(dataRoot, targetId)
              } catch {
                /* cleanup best-effort */
              }
            }
          } catch {
            // leave legacy untouched; retry next boot
          }
        }
      } catch {
        // unreadable legacy entry: nothing to migrate
      }
    }
  }

  try {
    const map = readConfigMap(dataRoot)
    let dirty = false
    for (const preset of BUILTIN_API_KEY_PROVIDERS) {
      if (preset.slug !== 'azure' && preset.slug !== 'qwen') continue
      const field: 'endpoint' | 'host' = preset.slug === 'azure' ? 'endpoint' : 'host'
      const cfg = configForPreset(map, preset)
      if (typeof cfg[field] === 'string' && cfg[field]!.trim().length > 0) continue
      const migrated = legacyPackConfigValue(dataRoot, preset.slug, field, preset)
      if (!migrated) continue
      setConfigForPreset(map, preset, { ...cfg, [field]: migrated })
      dirty = true
      migratedConfigs.push(preset.slug)
    }
    if (dirty) writeConfigMap(dataRoot, map)
  } catch {
    // migration is best-effort and must never break boot/listing
  }

  return { migratedKeys, migratedConfigs }
}

function buildRow(
  dataRoot: string,
  preset: ApiKeyProviderPreset,
  cfg: ApiKeyProviderConfig,
): ApiKeyProviderRow {
  const resolved = resolveApiKeyProviderBaseUrl(preset, cfg)
  const hasKey = resolveApiKeyProviderSecret(dataRoot, preset.slug) !== undefined
  const row: ApiKeyProviderRow = {
    slug: preset.slug,
    providerId: preset.providerId,
    name: preset.name,
    nameZh: preset.nameZh,
    api: preset.api,
    baseUrl: preset.baseUrl,
    resolvedBaseUrl: resolved.ok ? resolved.baseUrl : '',
    hasKey,
    ready: hasKey && resolved.ok,
    requiresEndpoint: preset.requiresEndpoint,
    models: preset.models.map((m) => ({ ...m })),
  }
  if (preset.slug === 'azure' && typeof cfg.endpoint === 'string' && cfg.endpoint.length > 0) {
    row.endpoint = cfg.endpoint
  }
  if (preset.slug === 'qwen') {
    row.host =
      typeof cfg.host === 'string' && cfg.host.length > 0
        ? cfg.host
        : (preset.hostDefault ?? 'dashscope-intl.aliyuncs.com')
    if (preset.hostChoices) row.hostChoices = [...preset.hostChoices]
  }
  return row
}

export function listApiKeyProviderRows(dataRoot: string): ApiKeyProviderRow[] {
  migrateLegacyApiKeyProviders(dataRoot)
  const map = readConfigMap(dataRoot)
  return BUILTIN_API_KEY_PROVIDERS.map((preset) =>
    buildRow(dataRoot, preset, configForPreset(map, preset)),
  )
}

export async function saveApiKeyProviderConfig(
  dataRoot: string,
  input: { slug: string; apiKey?: string; endpoint?: string; host?: string },
): Promise<Result<{ provider: ApiKeyProviderRow }>> {
  const rawSlug = typeof input?.slug === 'string' ? input.slug.trim() : ''
  if (!rawSlug) return failure('slug required')
  const preset = getApiKeyProviderPreset(rawSlug)
  if (!preset) return failure(`Unknown API key provider: ${rawSlug}`)

  let endpoint: string | undefined
  if (input.endpoint !== undefined) {
    if (typeof input.endpoint !== 'string') return failure('endpoint must be a string')
    endpoint = input.endpoint.trim()
    if (preset.slug === 'azure' && endpoint.length > 0) {
      const checked = resolveApiKeyProviderBaseUrl(preset, { endpoint })
      if (!checked.ok) return failure(checked.message)
    }
  }

  let host: string | undefined
  if (input.host !== undefined) {
    if (typeof input.host !== 'string') return failure('host must be a string')
    host = input.host.trim()
    if (preset.slug === 'qwen' && host.length > 0 && !preset.hostChoices?.includes(host)) {
      return failure(`host must be one of: ${preset.hostChoices?.join(', ') ?? ''}`)
    }
  }

  let apiKey: string | undefined
  if (input.apiKey !== undefined) {
    if (typeof input.apiKey !== 'string') return failure('apiKey must be a string')
    const trimmed = input.apiKey.trim()
    if (trimmed.length > MAX_API_KEY_PROVIDER_KEY_CHARS) {
      return failure(`apiKey: at most ${MAX_API_KEY_PROVIDER_KEY_CHARS} characters`)
    }
    if (trimmed.length > 0) apiKey = trimmed
  }

  if (apiKey !== undefined) {
    const targetId = apiKeyProviderId(preset.slug)
    let previous: ReturnType<typeof readCredentialSync>
    try {
      previous = readCredentialSync(dataRoot, targetId)
    } catch {
      previous = undefined
    }
    try {
      writeCredentialSync(dataRoot, targetId, { type: 'api_key', key: apiKey })
      const back = readCredentialSync(dataRoot, targetId)
      if (!back || back.type !== 'api_key' || back.key !== apiKey) {
        try {
          if (previous) writeCredentialSync(dataRoot, targetId, previous)
          else deleteCredentialSync(dataRoot, targetId)
        } catch {
          /* rollback best-effort */
        }
        return failure('Failed to verify sealed API key read-back')
      }
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  }

  if (endpoint !== undefined || host !== undefined) {
    try {
      const map = readConfigMap(dataRoot)
      const cfg = configForPreset(map, preset)
      const next: ApiKeyProviderConfig = { ...cfg }
      if (endpoint !== undefined && preset.slug === 'azure') {
        if (endpoint.length > 0) next.endpoint = endpoint
        else delete next.endpoint
      }
      if (host !== undefined && preset.slug === 'qwen') {
        if (host.length > 0) next.host = host
        else delete next.host
      }
      setConfigForPreset(map, preset, next)
      writeConfigMap(dataRoot, map)
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  }

  const updatedMap = readConfigMap(dataRoot)
  const row = buildRow(dataRoot, preset, configForPreset(updatedMap, preset))
  return { ok: true, value: { provider: row } }
}

export async function clearApiKeyProviderKey(
  dataRoot: string,
  slug: string,
): Promise<Result<{ provider: ApiKeyProviderRow }>> {
  const rawSlug = typeof slug === 'string' ? slug.trim() : ''
  if (!rawSlug) return failure('slug required')
  const preset = getApiKeyProviderPreset(rawSlug)
  if (!preset) return failure(`Unknown API key provider: ${rawSlug}`)
  try {
    deleteCredentialSync(dataRoot, apiKeyProviderId(preset.slug))
    deleteCredentialSync(dataRoot, legacyPluginProviderId(preset.slug))
  } catch (err) {
    return failure(err instanceof Error ? err.message : String(err))
  }
  const updatedMap = readConfigMap(dataRoot)
  const row = buildRow(dataRoot, preset, configForPreset(updatedMap, preset))
  return { ok: true, value: { provider: row } }
}

export function buildApiKeyProviderRuntimeConfigs(dataRoot: string): ApiKeyProviderRuntimeConfig[] {
  migrateLegacyApiKeyProviders(dataRoot)
  const map = readConfigMap(dataRoot)
  const out: ApiKeyProviderRuntimeConfig[] = []
  for (const preset of BUILTIN_API_KEY_PROVIDERS) {
    const cfg = configForPreset(map, preset)
    const resolved = resolveApiKeyProviderBaseUrl(preset, cfg)
    if (!resolved.ok) continue
    const config = toPluginProviderConfig(
      {
        baseUrl: resolved.baseUrl,
        api: preset.api,
        ...(preset.authHeader !== undefined ? { authHeader: preset.authHeader } : {}),
        models: preset.models,
      },
      {},
      preset.name,
    ) as CustomProviderConfig
    const apiKey = resolveApiKeyProviderSecret(dataRoot, preset.slug)
    out.push({
      id: preset.providerId,
      name: preset.name,
      config,
      ...(apiKey !== undefined ? { apiKey } : {}),
      hasKey: apiKey !== undefined,
    })
  }
  return out
}

export { API_KEY_PROVIDER_SLUGS, BUILTIN_API_KEY_PROVIDERS, apiKeyProviderId, getApiKeyProviderPreset }
export type { ApiKeyProviderPreset, MainSettings }
