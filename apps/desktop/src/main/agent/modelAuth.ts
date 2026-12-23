import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs'
import { ensureOAuthHostReady, isOAuthGatewayBaseUrl } from './oauth/index'
import { join } from 'path'
import { pathToFileURL } from 'url'
import type { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { agentDir, authPath, modelsPath } from './agentPaths'
import { createCredentialStore, type FatiaoCredentialStore } from './credentials/credentialStore'
import { migrateAuthJsonToEncryptedSafe } from './credentials/migrate'
import { writeCredentialSync, readCredentialSync } from './credentials/encryptedStore'
import type { CredentialInfo } from '@earendil-works/pi-ai'
import { resolveLlmConfig, resolveLlmDataRoot } from './llmConfig'
import { getMainSettings, setMainSettings, type CustomModelMeta } from '../settings/store'
import {
  listEnabledPluginProviders,
  resolvePluginModelConfigKey,
  resolvePluginChatModel,
  resolvePluginDir,
  type PluginProvider,
  type PluginConfig,
  type PluginOption,
} from '../pluginsStore'
import {
  pluginProviderId,
  interpolateProviderHeaders,
  interpolateProviderBaseUrl,
  toPluginProviderConfig,
  assertPluginProviderUrl,
} from '../pluginProviders'
import { assertResolvedIp } from '../tools/urlGuard'
import { registerModelProvider } from '../pluginHost/modelPort'
import { effectiveLimits } from './customModels/store'
import {
  API_KEY_PROVIDER_PREFIX,
  buildApiKeyProviderRuntimeConfigs,
  migrateLegacyApiKeyProviders,
} from './apiKeyProviders/index'
import {
  applyModelCatalogPatch,
  filterRetiredModels,
  modelCatalogOverlayEnabled,
  MODEL_CATALOG_ENDPOINT_PROVIDER_IDS,
  MODEL_CATALOG_PATCH,
  MODEL_CATALOG_RETIRED,
  type ModelSelection,
} from './modelCatalog/index'
import {
  AZURE_PROVIDER_ID,
  applyAzureRequestEnv,
  azureRuntimeSettings,
  normalizeAzureEndpoint,
  type AzureEndpointSettings,
} from './modelCatalog/azureEndpoint'
import {
  buildWorkerOAuthBridge,
  getChatgptDowngradeBlock,
  getOAuthGatewayInfo,
  registerOAuthProvidersInRuntime,
  setOAuthRuntimeInvalidator,
} from './oauth/index'

// The OAuth host emits `oauth_providers_changed` on login/logout; the cached
// runtime must die BEFORE that event, or a renderer reload races the stale
// singleton. Registered here (modelAuth → oauth is the only import direction)
// and deliberately NOT cleared by disposeOAuthHost().
setOAuthRuntimeInvalidator(invalidateModelAuthRuntime)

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
    contextWindow?: number
    maxTokens?: number
    headers?: Record<string, string>
  }>
}

/** Build a ProviderConfigInput from secret-free meta. apiKey stays in ModelRuntime auth store. */
export function toProviderConfig(entry: CustomModelMeta): CustomProviderConfig {
  const limits = effectiveLimits(entry)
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
        // effectiveLimits, not a bare read: rows written by an older build can
        // lack the fields, and the boot-time heal pass that used to fill them is
        // gone (product decision 2026-10-27).
        contextWindow: limits.contextWindow,
        maxTokens: limits.maxTokens,
      },
    ],
  }
}

export function listCustomModelMetas(): CustomModelMeta[] {
  return getMainSettings().customModels ?? []
}

/**
 * Mirror settings.json customModels into agent/models.json so a fresh RPC
 * child (PI_CODING_AGENT_DIR only — no registerProvider) can resolve custom_*.
 * Credential-blind: keys stay in auth.json. Preserves non-custom providers.
 */
export function syncCustomModelsToModelsJson(dataRootOverride?: string): void {
  let root = dataRootOverride
  if (!root) {
    try {
      root = getModelAuthDataRootInternal()
    } catch {
      root = resolveLlmDataRoot()
    }
  }
  const mp = modelsPath(root)
  mkdirSync(agentDir(root), { recursive: true })

  let existing: Record<string, unknown> = {}
  let rawProviders: Record<string, unknown> = {}
  try {
    if (existsSync(mp)) {
      const parsed = JSON.parse(readFileSync(mp, 'utf8')) as Record<string, unknown>
      existing = parsed
      const prov = parsed['providers']
      if (prov && typeof prov === 'object' && !Array.isArray(prov)) {
        rawProviders = prov as Record<string, unknown>
      }
    }
  } catch {
    rawProviders = {}
  }

  const nextProviders: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(rawProviders)) {
    if (!k.startsWith('custom_')) nextProviders[k] = v
  }
  for (const entry of listCustomModelMetas()) {
    nextProviders[entry.id] = toProviderConfig(entry)
  }

  // The user-endpoint class (`providersUserEndpoint`: azure today) needs its
  // baseUrl from settings.json — models.json rejects an empty one, so the
  // provider only exists on disk while an endpoint is configured. Reading is
  // tolerant on purpose: a corrupt/half-written settings.json means "not
  // configured" here, never a thrown sync (the IPC validator already told the
  // user about a bad endpoint).
  let azureSettings: AzureEndpointSettings = { endpoint: '' }
  try {
    azureSettings = azureRuntimeSettings(root)
  } catch {
    /* unreadable settings — treat as not configured */
  }
  const azureEndpoint = normalizeAzureEndpoint(azureSettings.endpoint)
  const endpointBaseUrls: Record<string, string> = {}
  for (const providerId of MODEL_CATALOG_ENDPOINT_PROVIDER_IDS) {
    // `azure` is the only id with a settings source today. Any future endpoint
    // provider without one stays unconfigured ('' = not configured).
    endpointBaseUrls[providerId] =
      providerId === AZURE_PROVIDER_ID && azureEndpoint.ok ? azureEndpoint.url : ''
  }

  // Overlay the generated catalog patch (new/updated built-in model ids) on top.
  // Additive by construction: only built-in provider entries gain a `models`
  // array; custom_*/plugin_* and every other models.json field are untouched.
  // No-op when FATIAO_MODEL_CATALOG_PATCH=0.
  const patchedProviders = applyModelCatalogPatch(nextProviders, process.env, {
    endpointBaseUrls,
  })

  const next = { ...existing, providers: patchedProviders }
  const nextStr = JSON.stringify(next, null, 2)
  try {
    const prev = existsSync(mp) ? readFileSync(mp, 'utf8') : ''
    if (prev !== nextStr) writeFileSync(mp, nextStr, 'utf8')
  } catch {
    /* fail-open */
  }

  // AFTER the write: pi's azure api reads AZURE_OPENAI_* from process.env at
  // REQUEST time (getProviderEnvValue → process.env), so the in-process seat
  // needs the same endpoint models.json just received. This call only INSTALLS:
  // a config without an endpoint touches no key (another profile or the user's
  // own export may own it). Removal is the endpoint IPC's explicit
  // clearAzureRequestEnv(), which also restores whatever we shadowed.
  try {
    applyAzureRequestEnv(azureSettings)
  } catch {
    /* fail-open: env is a mirror of settings, never a reason to fail a sync */
  }
}

/** Register all custom model providers with the runtime. Idempotent-ish — re-registration overwrites. */

type PluginOAuthConfig = {
  name: string
  login: (callbacks: any) => Promise<any>
  refreshToken: (credential: any) => Promise<any>
  getApiKey: (credential: any) => string
}

/**
 * Resolve a pack's `provider.oauth` into a pi `ExtensionOAuthConfig`.
 *
 *  - string → reuse the flow pi already ships for that BUILTIN provider id
 *    (`rt.getProviders()` is the only source of truth: if the pinned pi has no
 *    such provider/flow, the pack is skipped with one log line, never thrown).
 *  - `{ module }` → dynamic-import `<pack>/<module>` (basename-only .js, checked
 *    at load time) and validate the four members.
 */
async function resolvePluginOAuth(
  rt: ModelRuntime,
  root: string,
  slug: string,
  spec: string | { module: string },
): Promise<{ ok: true; oauth: PluginOAuthConfig } | { ok: false; message: string }> {
  if (typeof spec === 'string') {
    let flow: any
    try {
      flow = rt.getProviders().find((p) => p.id === spec)?.auth?.oauth
    } catch {
      flow = undefined
    }
    if (!flow || typeof flow.login !== 'function' || typeof flow.refresh !== 'function') {
      return { ok: false, message: `builtin provider '${spec}' has no oauth flow` }
    }
    return {
      ok: true,
      oauth: {
        name: flow.name,
        login: (callbacks: any) => flow.login(callbacks),
        refreshToken: (credential: any) => flow.refresh(credential),
        getApiKey: (credential: any) =>
          String(credential?.access ?? credential?.apiKey ?? credential?.key ?? ''),
      },
    }
  }

  const dir = resolvePluginDir(root, slug)
  if (!dir) return { ok: false, message: 'pack directory not found' }
  let mod: any
  try {
    mod = await import(pathToFileURL(join(dir, spec.module)).href)
  } catch (err) {
    return { ok: false, message: `cannot import oauth module ${spec.module}: ${errMessage(err)}` }
  }
  const def = mod?.default
  if (
    !def ||
    typeof def !== 'object' ||
    typeof def.name !== 'string' ||
    typeof def.login !== 'function' ||
    typeof def.refreshToken !== 'function' ||
    typeof def.getApiKey !== 'function'
  ) {
    return {
      ok: false,
      message: `oauth module ${spec.module} must default-export { name, login, refreshToken, getApiKey }`,
    }
  }
  return {
    ok: true,
    oauth: {
      name: def.name,
      login: def.login,
      refreshToken: def.refreshToken,
      getApiKey: def.getApiKey,
    },
  }
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Sealed api key for one provider id, or undefined. Never throws (no keyring ⇒ unset). */
function readStoredKey(root: string, providerId: string): string | undefined {
  try {
    return getCredentialStore(root).resolveApiKey(providerId)
  } catch {
    return undefined
  }
}

/**
 * True when the runtime holds an in-memory (non-persistent) key for `id`.
 * `removeRuntimeApiKey()` awaits a full `refresh()` — an availability cycle —
 * even when there is nothing to remove, so the ~12 unconfigured `config-key`
 * packs used to pay one serialized refresh each on every register (win-x64:
 * 2,500ms in a worker, 6,000ms in main). Minimal fake runtimes may omit the
 * method; those keep the old behaviour (attempt the removal).
 */
function runtimeHasApiKey(rt: ModelRuntime, id: string): boolean {
  if (typeof rt.getProviderAuthStatus !== 'function') return true
  try {
    return rt.getProviderAuthStatus(id).source === 'runtime'
  } catch {
    return true
  }
}

/** Register custom_* and plugin_* providers with the runtime. */
export async function ensureCustomProvidersRegistered(
  runtime?: ModelRuntime,
  dataRootOverride?: string,
): Promise<void> {
  const rt = runtime ?? (await getModelAuthRuntime())

  // ── custom_* providers ──
  // Host-owned, always on (2026-10-27): the model page and the CRUD moved into
  // the host, so there is no `capabilities.model` gate left to close — the old
  // else-branch that unregistered every custom_* provider is gone with it.
  for (const entry of listCustomModelMetas()) {
    registerModelProvider(rt, entry.id, toProviderConfig(entry) as any)
  }
  try {
    syncCustomModelsToModelsJson(dataRootOverride)
  } catch {
    /* fail-open — in-process registerProvider still works */
  }

  // ── plugin_* providers ──
  let root = dataRootOverride
  if (!root) {
    try {
      root = getModelAuthDataRootInternal()
    } catch {
      // no root — plugin providers unavailable, do not throw
    }
  }
  if (!root) return
  const pluginRoot: string = root

  // ── host-owned apikey_* providers (#119) ──
  try {
    migrateLegacyApiKeyProviders(root)
  } catch {
    /* safe no-op if safeStorage is unavailable in a worker */
  }
  const apiKeyRows = buildApiKeyProviderRuntimeConfigs(root)
  const apiKeyReadyIds = new Set(apiKeyRows.map((row) => row.id))
  try {
    for (const p of rt.getProviders()) {
      if (!p.id.startsWith(API_KEY_PROVIDER_PREFIX)) continue
      if (apiKeyReadyIds.has(p.id)) continue
      const heldKey = runtimeHasApiKey(rt, p.id)
      rt.unregisterProvider(p.id)
      if (heldKey) {
        try {
          await rt.removeRuntimeApiKey(p.id)
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    /* getProviders missing/throws — skip stale walk */
  }
  for (const row of apiKeyRows) {
    rt.registerProvider(row.id, row.config as any)
    if (typeof row.apiKey === 'string' && row.apiKey.length > 0) {
      await rt.setRuntimeApiKey(row.id, row.apiKey)
    } else if (runtimeHasApiKey(rt, row.id)) {
      try {
        await rt.removeRuntimeApiKey(row.id)
      } catch {
        /* none stored */
      }
    }
  }

  let enabled: Array<{
    slug: string
    name: string
    provider: PluginProvider
    options: PluginOption[]
    config: PluginConfig
  }>
  try {
    enabled = listEnabledPluginProviders(root)
  } catch {
    // plugin store not ready — skip without failing the whole ensure
    return
  }

  // Adopt-builtin packs (`provider.providerId`) register NO provider at all: pi's
  // builtin already exists with its own per-credential baseUrl (GitHub Copilot's
  // proxy-ep / enterprise hosts), model filtering and token refresh — a
  // `plugin_<slug>` clone loses all of that (getApiKey returns only a key).
  // Skipped BEFORE the URL/DNS checks on purpose.
  const candidates: typeof enabled = []
  for (const row of enabled) {
    const { provider } = row
    if (provider.providerId) continue
    candidates.push(row)
  }

  type ReadyRow = {
    id: string
    name: string
    provider: PluginProvider
    headers: Record<string, string>
    config: PluginConfig
    /** Resolved `provider.oauth` (ExtensionOAuthConfig shape), when declared. */
    oauth?: PluginOAuthConfig
  }
  const toRegister = (
    await Promise.all(
      candidates.map(async (row): Promise<ReadyRow | null> => {
        const { slug, provider, config, options } = row
        const id = pluginProviderId(slug)
        if (id.startsWith('custom_')) return null

        const urlR = interpolateProviderBaseUrl(provider.baseUrl, config)
        if (!urlR.ok) return null
        const urlCheck = assertPluginProviderUrl(urlR.baseUrl)
        if (!urlCheck.ok) return null
        // Concurrently, not row by row: on a slow/blocked resolver ~12 rows ran this
        // sequentially and stalled every model-list IPC + each worker's first runtime.
        const dns = await assertResolvedIp(urlCheck.url.hostname)
        if (!dns.ok) return null
        const hdrs = interpolateProviderHeaders(provider.headers, config)
        if (!hdrs.ok) return null

        const key = resolvePluginModelConfigKey(provider, options)
        let models = provider.models
        if (key) {
          const chatId = resolvePluginChatModel(provider, config, options)
          if (!chatId) return null
          models = provider.models.filter((m) => m.id === chatId)
          if (models.length === 0) return null
        }

        // OAuth: one log line + skip on a bad reference, never throw at boot.
        let oauth: PluginOAuthConfig | undefined
        if (provider.oauth !== undefined) {
          const resolved = await resolvePluginOAuth(rt, pluginRoot, slug, provider.oauth)
          if (!resolved.ok) {
            console.warn(`[modelAuth] plugin provider ${slug} skipped: ${resolved.message}`)
            return null
          }
          oauth = resolved.oauth
        }

        return {
          id,
          name: row.name,
          provider: { ...provider, baseUrl: urlR.baseUrl, models },
          headers: hdrs.headers,
          config,
          ...(oauth ? { oauth } : {}),
        }
      }),
    )
  ).filter((row): row is ReadyRow => row !== null)

  // Stale unregister: drop plugin_* no longer in the ready set (disabled or invalid config).
  const currentIds = new Set(toRegister.map((row) => row.id))
  try {
    for (const p of rt.getProviders()) {
      if (!p.id.startsWith('plugin_')) continue
      if (currentIds.has(p.id)) continue
      // Read the flag BEFORE unregistering: the removal itself must still happen
      // for a stale provider that does hold a key, and must not happen otherwise.
      const heldKey = runtimeHasApiKey(rt, p.id)
      rt.unregisterProvider(p.id)
      if (heldKey) {
        try {
          await rt.removeRuntimeApiKey(p.id)
        } catch {
          /* ignore */
        }
      }
      try {
        if (getMainSettings().llmProvider === p.id) {
          setMainSettings({ llmProvider: undefined, llmModel: undefined })
        }
      } catch {
        /* settings not initialized */
      }
    }
  } catch {
    // getProviders missing/throws — skip stale walk, do not crash
  }

  for (const row of toRegister) {
    const cfg = toPluginProviderConfig(row.provider, row.headers, row.name)
    rt.registerProvider(
      row.id,
      (row.oauth ? { ...cfg, oauth: row.oauth } : cfg) as any,
    )

    // Key precedence for a `plugin_` provider:
    //   stored sealed credential → provider.apiKey (static) → config-key option → public
    // The sealed store is the SoR the runtimes read, so a key the pack persisted
    // through `saveProviderKey` outranks whatever its plaintext config.json says.
    const stored = readStoredKey(root, row.id)
    if (typeof stored === 'string' && stored.length > 0) {
      await rt.setRuntimeApiKey(row.id, stored)
      continue
    }

    // A static pack credential wins over `auth` — pi re-writes Authorization
    // from the runtime key whenever authHeader is true, so this is the only way
    // a preset pack can carry its own key (see PluginProvider.apiKey).
    if (typeof row.provider.apiKey === 'string' && row.provider.apiKey.length > 0) {
      await rt.setRuntimeApiKey(row.id, row.provider.apiKey)
      continue
    }
    const auth = row.provider.auth ?? 'public'
    if (auth === 'public') {
      await rt.setRuntimeApiKey(row.id, 'public')
    } else if (auth === 'config-key') {
      const key = row.provider.apiKeyConfigKey
      const val = key ? row.config[key] : undefined
      if (typeof val === 'string' && val.length > 0) {
        await rt.setRuntimeApiKey(row.id, val)
      } else if (runtimeHasApiKey(rt, row.id)) {
        try {
          await rt.removeRuntimeApiKey(row.id)
        } catch {
          /* none stored */
        }
      }
    }
  }

  // OAuth provider registration for signed-in providers (main process only):
  // When an OAuth gateway exists, build the worker bridge and register those
  // providers in the runtime so they appear in listModels/runnable options.
  await ensureOAuthHostReady().catch(() => {})
  if (getOAuthGatewayInfo()) {
    try {
      const oauthBridge = await buildWorkerOAuthBridge()
      if (oauthBridge) await registerOAuthProvidersInRuntime(rt, oauthBridge)
    } catch (err) {
      console.warn('[modelAuth] oauth provider registration skipped:', err instanceof Error ? err.message : String(err))
    }
  }
}

/**
 * Thin alias so plugin wiring has one import site. Delegates to the single
 * register/unregister loop in ensureCustomProvidersRegistered — do NOT add a
 * second registration loop here.
 */
export async function syncPluginProviders(
  dataRoot: string,
  runtime?: ModelRuntime,
): Promise<void> {
  await ensureCustomProvidersRegistered(runtime, dataRoot)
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
  /** True for the `providersUserEndpoint` class: the provider needs a user endpoint before it can exist. */
  endpointRequired?: boolean
  /** True when a VALID endpoint is configured (settings.json `azureEndpoint`). */
  endpointConfigured?: boolean
  /** The normalized configured endpoint — never a secret. Absent until configured. */
  endpoint?: string
}

export type ModelRow = {
  providerId: string
  id: string
  name?: string
  /** Model context window in tokens (composer gauge). Aggregated models declare
   *  the lower bound of their pool. */
  contextWindow?: number
  maxTokens?: number
}

export type ModelAuthStatus = {
  defaultProvider: string
  defaultModel: string
  defaultSource: 'env' | 'settings' | 'legacy_file' | 'default'
  canRunPi: boolean
  credentials: ProviderAuthRow[]
  envLocked: boolean
  /** False when FATIAO_MODEL_CATALOG_PATCH=0 — the renderer must then not hide retired ids either. */
  modelCatalogOverlay: boolean
  /** Built-in ids retired upstream, per provider (empty when the overlay is off). */
  modelCatalogRetired: Record<string, string[]>
  /** Provider IDs currently flagged as downgraded (kept in picker list with a downgraded badge). */
  downgradedProviders: string[]
}

// ─── data root ────────────────────────────────────────────────────────────────

let dataRoot: string | null = null

export function setModelAuthDataRoot(root: string): void {
  dataRoot = root
}

function getModelAuthDataRootInternal(): string {
  if (!dataRoot) throw new Error('modelAuth data root not set — call setModelAuthDataRoot first')
  return dataRoot
}

export function getModelAuthDataRoot(): string {
  return getModelAuthDataRootInternal()
}

export function tryModelAuthDataRoot(): string | undefined {
  try {
    return getModelAuthDataRootInternal()
  } catch {
    return undefined
  }
}

// ─── runtime singleton ────────────────────────────────────────────────────────

let runtimePromise: Promise<ModelRuntime> | null = null

/**
 * Credential store for one data root (#166).
 *
 * The OS-encrypted `agent/credentials.enc` is the SoR. `authPath` is still passed
 * to `ModelRuntime.create` as the legacy fallback layer: pi's own AuthStorage
 * reads it, and `encryptedPersistence()` only serves NON-SECRET `$…`/`!…`
 * references out of it, so a profile with a stored env-reference keeps working
 * while a stored literal key stops being readable.
 *
 * Memoized per root: pi's `CredentialStore.modify` serializes per provider via an
 * in-process promise chain, so handing out a fresh store per runtime would defeat
 * that serialization (two runtimes → two chains → double OAuth refresh).
 */
const credentialStores = new Map<string, FatiaoCredentialStore>()

export function getCredentialStore(root: string): FatiaoCredentialStore {
  const existing = credentialStores.get(root)
  if (existing) return existing
  const store = createCredentialStore(root)
  credentialStores.set(root, store)
  return store
}

let cachedModelRuntimeCtor: typeof ModelRuntime | null = null
async function loadModelRuntimeCtor(): Promise<typeof ModelRuntime> {
  if (cachedModelRuntimeCtor) return cachedModelRuntimeCtor
  // Fast path: flat esbuild-bundled modelRuntime.mjs beside out/main/index.js
  // (~580ms warm vs ~4360ms unbundled @earendil-works/pi-coding-agent ESM graph).
  const bundledPath = join(__dirname, 'modelRuntime.mjs')
  if (existsSync(bundledPath)) {
    const mod = (await import(pathToFileURL(bundledPath).href)) as { ModelRuntime?: typeof ModelRuntime }
    if (mod.ModelRuntime) {
      cachedModelRuntimeCtor = mod.ModelRuntime
      return mod.ModelRuntime
    }
  }
  const { ModelRuntime: Ctor } = await import('@earendil-works/pi-coding-agent')
  cachedModelRuntimeCtor = Ctor
  return Ctor
}

export function getModelAuthRuntime(): Promise<ModelRuntime> {
  if (runtimePromise) return runtimePromise
  const root = getModelAuthDataRootInternal()
  mkdirSync(agentDir(root), { recursive: true })
  // Phase 1 peel: pi is ESM-only — dynamic import; require() would throw ERR_REQUIRE_ESM.
  runtimePromise = (async () => {
    // Phase 2 peel: the runtime constructor READS agent/models.json, so the
    // catalog overlay must be on disk BEFORE the runtime is composed. Writing
    // it only in ensureCustomProvidersRegistered() (below) left a fresh data
    // root — no models.json yet — with a runtime composed from the pre-overlay
    // file: the first launch listed 40 provider rows, only a relaunch reached
    // 45. Idempotent (no write when the bytes are unchanged); no recursion.
    syncCustomModelsToModelsJson(root)
    // #166: move any plaintext auth.json secret into the sealed store BEFORE a
    // runtime can read it. Idempotent + non-throwing (verified by
    // credentials/migrate.selfcheck.mjs).
    migrateAuthJsonToEncryptedSafe(root)
    const ModelRuntime = await loadModelRuntimeCtor()
    // allowModelNetwork:false — pi otherwise AWAITS a remote catalog refresh (15s
    // timeout) on every create, measured 11.2s here; our catalog is the overlay.
    const rt = await ModelRuntime.create({
      credentials: getCredentialStore(root),
      // Legacy fallback: pi's AuthStorage still reads this file for
      // non-secret `$…`/`!…` references (see encryptedPersistence).
      authPath: authPath(root),
      modelsPath: modelsPath(root),
      allowModelNetwork: false,
    })
    await ensureCustomProvidersRegistered(rt)
    return rt
  })()
  return runtimePromise
}

// ── auth runtime generation + invalidation listeners (#316 / #318) ─────────
// Killing the cached singleton is NOT enough: every long-lived consumer that
// snapshotted a runtime keeps its own `_modelRuntime` and therefore keeps
// answering `No API key for <provider>/<model>` after the user signs in to a new
// OAuth provider. The generation is a monotonic number those consumers can
// cheaply compare against the value they built with, and the listener set lets
// them invalidate eagerly (idle resident sessions, pooled sandbox workers).
let authGeneration = 0
const authInvalidationListeners = new Set<() => void>()

/** Monotonic counter: bumps on EVERY `invalidateModelAuthRuntime()` call. */
export function getModelAuthGeneration(): number {
  return authGeneration
}

/**
 * Register a callback fired after the singleton runtime is dropped (OAuth
 * login/logout, custom-model CRUD, plugin provider sync). Returns an
 * unsubscribe. A throwing listener can never break credential rotation.
 */
export function onModelAuthRuntimeInvalidated(cb: () => void): () => void {
  authInvalidationListeners.add(cb)
  return () => {
    authInvalidationListeners.delete(cb)
  }
}

export function invalidateModelAuthRuntime(): void {
  runtimePromise = null
  authGeneration += 1
  for (const cb of [...authInvalidationListeners]) {
    try {
      cb()
    } catch {
      /* a listener must never break the invalidation itself */
    }
  }
}

/** Per-run isolated runtime: fresh credentials/models from disk; no shared mutation. */
export async function createRunModelRuntime(root: string): Promise<ModelRuntime> {
  mkdirSync(agentDir(root), { recursive: true })
  // Same ordering rule as getModelAuthRuntime(): the overlay is written before the
  // runtime constructor reads models.json. Idempotent; never calls back into here.
  syncCustomModelsToModelsJson(root)
  // #166: same pre-flight as the singleton — a run must never be the first
  // reader of a half-migrated profile.
  migrateAuthJsonToEncryptedSafe(root)
  // Phase 1 peel: pi is ESM-only — dynamic import; require() would throw ERR_REQUIRE_ESM.
  const ModelRuntime = await loadModelRuntimeCtor()
  const rt = await ModelRuntime.create({
    credentials: getCredentialStore(root),
    authPath: authPath(root),
    modelsPath: modelsPath(root),
    allowModelNetwork: false, // same as the singleton: no remote catalog refresh
  })
  await ensureCustomProvidersRegistered(rt)
  return rt
}

/** Legacy llm.json apiKey for a run, mirroring old migrateLegacyLlmJsonIfNeeded binding:
 *  key bound to file-locked provider; unbound key → env-locked provider or base provider. custom_* never. */
export function resolveLegacyRunOverride(root: string, provider: string): string | undefined {
  if (!provider || provider.startsWith('custom_') || provider.startsWith('plugin_') || provider.startsWith('apikey_')) return undefined
  const legacy = readLegacyFileApiKey(root)
  if (!legacy.key) return undefined
  if (legacy.provider) return legacy.provider === provider ? legacy.key : undefined
  const envProvider = process.env['FATIAO_LLM_PROVIDER']?.trim()
  const envIdsLocked = !!(envProvider && process.env['FATIAO_LLM_MODEL']?.trim())
  if (envIdsLocked && provider === envProvider) return legacy.key
  let base: string | undefined
  try {
    base = getMainSettings().llmProvider?.trim()
  } catch {
    /* settings not initialized yet */
  }
  return base && provider === base ? legacy.key : undefined
}

/**
 * Write an api_key credential to the OS-encrypted store (#166).
 *
 * Used as the durable fallback when `runtime.login` fails or hangs, and by the
 * `saveProviderKey` host channel the models pack now calls. NOTHING is written to
 * auth.json as plaintext: the previous implementation did exactly that, which is
 * the leak this issue is about. auth.json may still be rewritten by the MIGRATION
 * (to scrub a legacy secret), never by this function.
 */
export async function persistApiKey(providerId: string, apiKey: string): Promise<void> {
  // No blanket `plugin_*` refusal here any more: a provider pack's key lives in
  // this same sealed store, and the slug-bound guard (a pack may only write
  // `plugin_<its own slug>`) is enforced at the host service boundary — see
  // agent/credentials/providerKeyHost.ts#pluginIdRefusal.
  if (!providerId) throw new Error('persistApiKey: providerId required')
  if (typeof apiKey !== 'string' || apiKey.length === 0) throw new Error('persistApiKey: apiKey required')

  const root = getModelAuthDataRootInternal()
  mkdirSync(agentDir(root), { recursive: true })
  // Preserve the non-secret env block a previous credential carried (Cloudflare
  // account/gateway ids etc.) — replacing a key must not drop provider config.
  const existing = readCredentialSync(root, providerId)
  const env = existing && existing.type === 'api_key' ? existing.env : undefined
  writeCredentialSync(root, providerId, { type: 'api_key', key: apiKey, ...(env ? { env } : {}) })

  // Verify by re-reading through the store the runtimes use. A keyring that
  // silently drops the write must surface here, not as a mysterious
  // "no credentials" on the next run.
  const back = getCredentialStore(root).resolveApiKey(providerId)
  if (back !== apiKey) {
    throw new Error(`persistApiKey: credential for ${providerId} not readable after write`)
  }
}

/**
 * True when this provider has a usable api_key credential. Snapshot-independent:
 * reads the sealed store (plus the in-memory runtime overlay) — NOT auth.json.
 */
export function hasStoredApiKey(providerId: string): boolean {
  try {
    const root = getModelAuthDataRootInternal()
    return getCredentialStore(root).resolveApiKey(providerId) !== undefined
  } catch {
    return false
  }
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

/** Secret-free endpoint fields for one provider, or undefined when it needs no endpoint. */
export type EndpointProviderInfo = {
  endpointRequired: true
  endpointConfigured: boolean
  endpoint?: string
}

/**
 * Endpoint metadata for a `providersUserEndpoint` provider (azure today).
 *
 * `undefined` means "this provider does not need an endpoint" — the renderer uses
 * that to keep every other row unchanged. The endpoint is re-normalized here so
 * a hand-edited settings.json can never make `endpointConfigured:true` disagree
 * with what actually reaches models.json (`syncCustomModelsToModelsJson` uses the
 * same predicate). The kill switch silences the whole feature, like everywhere
 * else in the catalog overlay.
 */
export function endpointProviderInfo(providerId: string): EndpointProviderInfo | undefined {
  if (!modelCatalogOverlayEnabled()) return undefined
  const entry = MODEL_CATALOG_PATCH.providersUserEndpoint?.[providerId]
  if (!entry) return undefined
  let settings: AzureEndpointSettings = { endpoint: '' }
  try {
    settings = azureRuntimeSettings()
  } catch {
    /* settings root not initialised — not configured */
  }
  const normalized = normalizeAzureEndpoint(settings.endpoint)
  return {
    endpointRequired: true,
    endpointConfigured: normalized.ok,
    ...(normalized.ok ? { endpoint: normalized.url } : {}),
  }
}

/** Spread the endpoint fields onto a row when the provider has an endpoint class entry. */
function withEndpointInfo(row: ProviderAuthRow): ProviderAuthRow {
  const info = endpointProviderInfo(row.providerId)
  return info ? { ...row, ...info } : row
}

export function isActiveOAuthRuntimeProvider(runtime: Pick<ModelRuntime, 'getRegisteredProviderConfig'>, providerId: string): boolean {
  if (typeof runtime.getRegisteredProviderConfig !== 'function') return false
  const cfg = runtime.getRegisteredProviderConfig(providerId)
  return isOAuthGatewayBaseUrl(providerId, cfg?.baseUrl)
}

export async function buildModelAuthStatus(): Promise<ModelAuthStatus> {
  const root = getModelAuthDataRootInternal()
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
    rows.push(withEndpointInfo({
      providerId: ci.providerId,
      name: provider?.name,
      configured: status.configured,
      type: ci.type,
      source: status.source,
      label: status.label,
      canLogout: status.source !== 'environment',
      supportsApiKey: !!provider?.auth?.apiKey,
      supportsOauth: !!provider?.auth?.oauth,
    }))
  }

  // surface env-locked default-provider credential if not already listed
  if (envHasKey && llm.provider) {
    const already = rows.some(r => r.providerId === llm.provider && r.source === 'environment')
    if (!already) {
      const provider = runtime.getProvider(llm.provider)
      rows.push(withEndpointInfo({
        providerId: llm.provider,
        name: provider?.name,
        configured: true,
        type: 'api_key',
        source: 'environment',
        label: llm.apiKeyEnv,
        canLogout: false,
        supportsApiKey: !!provider?.auth?.apiKey,
        supportsOauth: !!provider?.auth?.oauth,
      }))
    }
  }

  // surface configured providers not yet listed (e.g. models.json key)
  for (const p of runtime.getProviders()) {
    if (rows.some(r => r.providerId === p.id)) continue
    if (!runtime.hasConfiguredAuth(p.id)) continue
    const status = runtime.getProviderAuthStatus(p.id)
    rows.push(withEndpointInfo({
      providerId: p.id,
      name: p.name,
      configured: status.configured,
      type: undefined,
      source: status.source,
      label: status.label,
      canLogout: status.source !== 'environment',
      supportsApiKey: !!p.auth?.apiKey,
      supportsOauth: !!p.auth?.oauth,
    }))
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
    modelCatalogOverlay: modelCatalogOverlayEnabled(),
    modelCatalogRetired: modelCatalogOverlayEnabled() ? Object.fromEntries(
      Object.entries(MODEL_CATALOG_RETIRED.retired).filter(([id]) => !isActiveOAuthRuntimeProvider(runtime, id))
    ) : {},
    downgradedProviders: getChatgptDowngradeBlock() ? ['chatgpt-api'] : [],
  }
}

export async function hasConfiguredPiAuth(): Promise<boolean> {
  const status = await buildModelAuthStatus()
  return status.canRunPi
}

/** Check whether a specific provider can authenticate for pi mode.
 *  custom_* never inherits env/legacy keys (auth.json / runtime only). */
export async function providerHasPiAuth(providerId: string): Promise<boolean> {
  const root = getModelAuthDataRootInternal()
  const runtime = await getModelAuthRuntime()

  if (runtime.hasConfiguredAuth(providerId)) return true

  // custom providers must use stored/runtime auth only — no env/legacy misbind
  if (providerId.startsWith('custom_') || providerId.startsWith('plugin_') || providerId.startsWith('apikey_')) return false

  const envKey = process.env['FATIAO_LLM_API_KEY']?.trim() || process.env['LLM_API_KEY']?.trim()
  if (envKey) {
    const envLock = process.env['FATIAO_LLM_PROVIDER']?.trim()
    if (envLock) return envLock === providerId
    // Unbound env key: only for settings/file base provider — NEVER invent deepseek
    try {
      const s = getMainSettings()
      const file = readLegacyFileApiKey(getModelAuthDataRootInternal())
      const base = (s.llmProvider || file.provider || '').trim()
      return !!base && providerId === base
    } catch {
      return false
    }
  }

  if (resolveLegacyRunOverride(root, providerId)) return true

  return false
}

// ─── runnable chat options (mirrors useChatModelOptions filter) ───────────────

/**
 * Model choices that must survive the retired-id filter: the settings-backed
 * selection (设置 → 模型 default), the last model an agent:run used, and the
 * env-locked pair. If one of these is retired upstream, dropping it would empty
 * the picker that displays it.
 */
export function currentModelSelections(): ModelSelection[] {
  const out: ModelSelection[] = []
  try {
    const s = getMainSettings()
    if (s.llmProvider && s.llmModel) out.push({ providerId: s.llmProvider, modelId: s.llmModel })
    if (s.lastModel) out.push({ providerId: s.lastModel.providerId, modelId: s.lastModel.modelId })
  } catch {
    /* settings not initialized (headless/selfcheck) — env pair still applies */
  }
  const envProvider = process.env['FATIAO_LLM_PROVIDER']?.trim()
  const envModel = process.env['FATIAO_LLM_MODEL']?.trim()
  if (envProvider && envModel) out.push({ providerId: envProvider, modelId: envModel })
  return out
}

/** Collect every chat model that has usable auth right now.
 *  Matches the logic in useChatModelOptions: custom with hasKey, catalog with configured auth, skip custom_*.
 *  Ids retired upstream (modelCatalog overlay) are skipped, except the current selection. */
export async function listRunnableChatOptions(): Promise<Array<{ providerId: string; modelId: string }>> {
  const runtime = await getModelAuthRuntime()
  const seen = new Set<string>()
  const result: Array<{ providerId: string; modelId: string }> = []
  const keep = currentModelSelections()

  // 1. Custom models with configured auth (skipping the ones the user switched off)
  for (const entry of listCustomModelMetas()) {
    if (entry.enabled === false) continue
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
    if (isActiveOAuthRuntimeProvider(runtime, provider.id)) {
      for (const model of runtime.getModels(provider.id)) {
        const key = `${provider.id}::${model.id}`
        if (seen.has(key)) continue
        seen.add(key)
        result.push({ providerId: provider.id, modelId: model.id })
      }
    } else {
      for (const model of filterRetiredModels(provider.id, runtime.getModels(provider.id), keep)) {
        const key = `${provider.id}::${model.id}`
        if (seen.has(key)) continue
        seen.add(key)
        result.push({ providerId: provider.id, modelId: model.id })
      }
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
