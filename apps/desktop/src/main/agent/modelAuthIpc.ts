import { ipcMain, type BrowserWindow } from 'electron'
import { isTrustedSenderForEvent, setMainWindowGetter } from '../ipcSender'
import { z } from 'zod'
import {
  getModelAuthRuntime,
  getModelAuthDataRoot,
  invalidateModelAuthRuntime,
  buildModelAuthStatus,
  listCustomModelMetas,
  tryModelAuthDataRoot,
  currentModelSelections,
  endpointProviderInfo,
  isActiveOAuthRuntimeProvider,
  type ProviderAuthRow,
  type ModelRow,
  type ModelAuthStatus,
} from './modelAuth'
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  detectModelLimits,
  listRows,
  removeCustomModel,
  setCustomModelEnabled,
  setCustomModelKey,
  upsertCustomModel,
} from './customModels/store'
import {
  filterRetiredModelRows,
  modelCatalogOverlayEnabled,
  MODEL_CATALOG_PATCH,
  type ModelSelection,
} from './modelCatalog/index'
import { declaredDefaultModel } from '../pluginHost/capabilityRegistry'
import {
  listApiKeyProviderRows,
  saveApiKeyProviderConfig,
  clearApiKeyProviderKey,
  normalizeLegacyApiKeyProviderId,
  MAX_API_KEY_PROVIDER_KEY_CHARS,
} from './apiKeyProviders/index'
import { setAuthInteractionWindow, registerAuthPromptAnswerIpc } from './modelAuthInteraction'
import { registerOAuthIpc } from './oauth/ipc'
import {
  DEFAULT_THINKING_LEVEL,
  THINKING_LEVELS,
  getGlobalThinkingLevel,
  setGlobalThinkingLevel,
  setMainSettings,
  type ThinkingLevel,
} from '../settings/store'

function broadcastCustomModelsChanged(getMainWindow: () => BrowserWindow | null): void {
  const win = getMainWindow()
  if (win && !win.isDestroyed()) {
    win.webContents.send('modelAuth:event', { type: 'custom_models_changed' })
  }
}

/** Endpoint metadata for a row (no-op for every provider that needs no endpoint). */
function withEndpointRow(row: ProviderAuthRow): ProviderAuthRow {
  const info = endpointProviderInfo(row.providerId)
  return info ? { ...row, ...info } : row
}

let notifyWindow: (() => BrowserWindow | null) | null = null

export function notifyProvidersChanged(): void {
  if (notifyWindow) broadcastCustomModelsChanged(notifyWindow)
}


// ── Result types ──
type Ok<T> = { ok: true; value: T }
type Err = { ok: false; message: string }
type Result<T> = Ok<T> | Err

function success<T>(value: T): Ok<T> {
  return { ok: true, value }
}
function failure(message: string): Err {
  return { ok: false, message }
}

// ── Zod schemas ──

const ListProvidersSchema = z.object({
  query: z.string().optional(),
})

const ListModelsSchema = z.object({
  providerId: z.string().optional(),
  /** The model the caller is currently displaying — kept even if it is retired. */
  keep: z
    .object({ providerId: z.string().min(1), modelId: z.string().min(1) })
    .optional(),
})

const SetDefaultModelSchema = z.object({
  providerId: z.string().min(1),
  modelId: z.string().min(1),
})

const SaveApiKeyProviderSchema = z.object({
  slug: z.string().min(1).max(64),
  apiKey: z.string().max(MAX_API_KEY_PROVIDER_KEY_CHARS).optional(),
  endpoint: z.string().max(2048).optional(),
  host: z.string().max(256).optional(),
})

const ClearApiKeyProviderSchema = z.object({
  slug: z.string().min(1).max(64),
})

// ── #238 thinking level ──

/**
 * `{ level }` is the global shape; legacy `{ providerId?, modelId?, level }` is
 * tolerated during transition (the ids are ignored). `level` is the strict
 * seven-rung product ladder — `off` and unknown values are REJECTED rather than
 * coerced to the default.
 */
const SetThinkingLevelSchema = z.object({
  providerId: z.string().optional(),
  modelId: z.string().optional(),
  level: z.enum(THINKING_LEVELS),
})

// `settings.json` and the sealed credential store are written by
// `agent/customModels/store.ts` — this module only forwards the IPC calls, so
// there is exactly ONE writer for `customModels[]` (the pack-owned duplicate
// writer is gone with the models pack, 2026-10-27).
//
// #238 is the one exception, and it is deliberate: the thinking-level map is keyed
// by MODEL IDENTITY (`providerId::modelId`, whose `providerId` is the provider —
// not a custom-model row id), so it belongs to no custom-model row and the
// `customModels` writer above cannot own it. `store.setThinkingLevel` is therefore
// the single writer for `thinkingLevels`, mirroring the same read-modify-write +
// re-validate discipline.

// ── Custom model schemas ──

// ── Register ──

export function registerModelAuthIpc(getMainWindow: () => BrowserWindow | null): void {
  setMainWindowGetter(getMainWindow)
  notifyWindow = getMainWindow
  // The OAuth host services (agent/modelAuthInteraction.ts) reuse the same
  // window channels the deleted builtin-provider page used, and they own the
  // `modelAuth:answer` channel for the prompts they raise.
  setAuthInteractionWindow(getMainWindow)
  registerAuthPromptAnswerIpc()
  registerOAuthIpc(getMainWindow)

  // ── status ──
  ipcMain.handle('modelAuth:status', async (e): Promise<Result<ModelAuthStatus>> => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender')
    try {
      return success(await buildModelAuthStatus())
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── listProviders ──
  ipcMain.handle('modelAuth:listProviders', async (e, params: unknown): Promise<Result<{
    providers: ProviderAuthRow[] }>> => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender')
    try {
      const parsed = ListProvidersSchema.safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))

      const { query } = parsed.data
      const runtime = await getModelAuthRuntime()
      const status = await buildModelAuthStatus()
      const configuredIds = new Set(status.credentials.map((c) => c.providerId))

      let providers = runtime.getProviders().map((p): ProviderAuthRow => {
        const configured = runtime.hasConfiguredAuth(p.id)
        const authStatus = runtime.getProviderAuthStatus(p.id)
        const existing = status.credentials.find((c) => c.providerId === p.id)
        return withEndpointRow({
          providerId: p.id,
          name: p.name,
          configured,
          type: existing?.type,
          source: existing?.source ?? authStatus.source,
          label: existing?.label ?? authStatus.label,
          canLogout: existing?.canLogout ?? (authStatus.source !== 'environment'),
          supportsApiKey: !!p.auth?.apiKey,
          supportsOauth: !!p.auth?.oauth,
        })
      })

      // Add credentials that have no matching provider (e.g. env-locked entries)
      for (const cred of status.credentials) {
        if (!providers.some((p) => p.providerId === cred.providerId)) {
          providers.push(withEndpointRow(cred))
        }
      }

      // Endpoint providers the runtime cannot list yet. Chicken-and-egg: pi's
      // models.json schema requires a non-empty provider baseUrl, so `azure`
      // only EXISTS in the runtime once an endpoint is configured — without this
      // union the provider could never be picked in the first place, so the user
      // could never reach the endpoint dialog. Kill switch off ⇒ no union (the
      // whole overlay is off then, including the retire filter).
      if (modelCatalogOverlayEnabled()) {
        for (const [providerId, entry] of Object.entries(
          MODEL_CATALOG_PATCH.providersUserEndpoint ?? {},
        )) {
          if (providers.some((p) => p.providerId === providerId)) continue
          const info = endpointProviderInfo(providerId)
          providers.push({
            providerId,
            name: entry.name,
            configured: false,
            supportsApiKey: true,
            supportsOauth: false,
            canLogout: false,
            endpointRequired: true,
            endpointConfigured: info?.endpointConfigured ?? false,
            ...(info?.endpoint ? { endpoint: info.endpoint } : {}),
          })
        }
      }

      if (query) {
        const q = query.toLowerCase()
        providers = providers.filter(
          (p) => p.providerId.toLowerCase().includes(q) || (p.name?.toLowerCase().includes(q) ?? false),
        )
      }

      return success({ providers })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── listModels ──
  ipcMain.handle('modelAuth:listModels', async (e, params: unknown): Promise<Result<{
    models: ModelRow[] }>> => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender')
    try {
      const parsed = ListModelsSchema.safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))

      const providerId = parsed.data.providerId ? normalizeLegacyApiKeyProviderId(parsed.data.providerId) : undefined
      const callerKeep = parsed.data.keep
        ? { ...parsed.data.keep, providerId: normalizeLegacyApiKeyProviderId(parsed.data.keep.providerId) }
        : undefined
      const runtime = await getModelAuthRuntime()

      const customNameById = new Map(
        listCustomModelMetas().map((m) => [m.id, m.name] as const),
      )
      const withCustomName = (pid: string, id: string, name?: string, contextWindow?: number, maxTokens?: number): ModelRow => ({
        providerId: pid,
        id,
        name: pid.startsWith('custom_') ? (customNameById.get(pid) ?? name) : name,
        ...(typeof contextWindow === 'number' && contextWindow > 0 ? { contextWindow } : {}),
        ...(typeof maxTokens === 'number' && maxTokens > 0 ? { maxTokens } : {}),
      })

      // Custom models keep their declared window in settings (not in pi's catalog).
      const customMetaById = new Map(listCustomModelMetas().map((m) => [m.id, m] as const))
      const withMeta = (pid: string, m: { id: string; name?: string; contextWindow?: number; maxTokens?: number }): ModelRow => {
        const meta = customMetaById.get(pid)
        return withCustomName(
          pid,
          m.id,
          m.name,
          m.contextWindow ?? meta?.contextWindow,
          m.maxTokens ?? meta?.maxTokens,
        )
      }

      let models: ModelRow[]
      // Ids retired upstream (modelCatalog overlay) are hidden except the model the
      // caller is displaying plus the app's own current selections — otherwise the
      // Select showing it would fall back to the first option and silently change
      // the user's model.
      const keep: ModelSelection[] = [
        ...currentModelSelections(),
        ...(callerKeep ? [callerKeep] : []),
      ]
      if (providerId) {
        if (isActiveOAuthRuntimeProvider(runtime, providerId)) {
          models = runtime.getModels(providerId).map((m) => withMeta(providerId, m))
        } else {
          models = filterRetiredModelRows(
            runtime.getModels(providerId).map((m) => withMeta(providerId, m)),
            keep,
          )
        }
      } else {
        const rawRows = runtime.getAvailableSnapshot().map((m) => withMeta(m.provider, m))
        const keepWithOAuth: ModelSelection[] = [
          ...keep,
          ...rawRows
            .filter((r) => isActiveOAuthRuntimeProvider(runtime, r.providerId))
            .map((r) => ({ providerId: r.providerId, modelId: r.id })),
        ]
        models = filterRetiredModelRows(rawRows, keepWithOAuth)
        // Fresh install: no renderer lastChatModel and no session override yet,
        // so the composer falls back to the FIRST option. A pack may declare one
        // preferred model (capabilities.defaultModel) — hoist it so the picker
        // lands on the official provider instead of whatever the runtime
        // happened to register first. A user's own choice outranks it (renderer
        // prefers lastChatModel / session override before this fallback).
        try {
          const preferred = declaredDefaultModel(tryModelAuthDataRoot())
          if (preferred) {
            const at = models.findIndex(
              (m) => m.providerId === preferred.providerId && m.id === preferred.modelId,
            )
            if (at > 0) models = [models[at], ...models.slice(0, at), ...models.slice(at + 1)]
          }
        } catch {
          /* no dataRoot yet — leave the runtime order alone */
        }
      }

      return success({ models })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── setDefaultModel ──
  ipcMain.handle('modelAuth:setDefaultModel', async (e, params: unknown): Promise<Result<{
    providerId: string; modelId: string }>> => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender')
    try {
      const parsed = SetDefaultModelSchema.safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))

      const providerId = normalizeLegacyApiKeyProviderId(parsed.data.providerId)
      const { modelId } = parsed.data
      setMainSettings({ llmProvider: providerId, llmModel: modelId })

      return success({ providerId, modelId })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })


  // ── host-owned API-key providers (#119) ──
  ipcMain.handle('modelAuth:listApiKeyProviders', async (e): Promise<Result<{
    providers: ReturnType<typeof listApiKeyProviderRows> }>> => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender')
    try {
      return success({ providers: listApiKeyProviderRows(getModelAuthDataRoot()) })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('modelAuth:saveApiKeyProvider', async (e, params: unknown) => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender')
    try {
      const parsed = SaveApiKeyProviderSchema.safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))
      const res = await saveApiKeyProviderConfig(getModelAuthDataRoot(), parsed.data)
      if (res.ok) {
        invalidateModelAuthRuntime()
        notifyProvidersChanged()
      }
      return res
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  ipcMain.handle('modelAuth:clearApiKeyProvider', async (e, params: unknown) => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender')
    try {
      const parsed = ClearApiKeyProviderSchema.safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))
      const res = await clearApiKeyProviderKey(getModelAuthDataRoot(), parsed.data.slug)
      if (res.ok) {
        invalidateModelAuthRuntime()
        notifyProvidersChanged()
      }
      return res
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── #84 global thinking level ──
  //
  //   getThinkingLevel(): Promise<ThinkingLevel> (raw string, fallback 'medium')
  //   setThinkingLevel({level} | {providerId?, modelId?, level}): Promise<Result<{level}>>
  //
  // `getThinkingLevels` stays registered (temporarily answering `{}`) until the
  // renderer migrates off the deprecated per-model map in Lane F6.
  ipcMain.handle('modelAuth:getThinkingLevel', async (e): Promise<ThinkingLevel> => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return DEFAULT_THINKING_LEVEL
    try {
      return getGlobalThinkingLevel()
    } catch {
      return DEFAULT_THINKING_LEVEL
    }
  })

  ipcMain.handle('modelAuth:getThinkingLevels', async (e): Promise<Record<string, ThinkingLevel>> => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return {}
    try {
      return {}
    } catch {
      return {}
    }
  })

  ipcMain.handle(
    'modelAuth:setThinkingLevel',
    async (e, params: unknown): Promise<Result<{ level: ThinkingLevel }>> => {
      if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender')
      try {
        const parsed = SetThinkingLevelSchema.safeParse(params)
        if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))
        const level = setGlobalThinkingLevel(parsed.data.level)
        return success({ level })
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err))
      }
    },
  )

  // ── listCustomModels ──
  ipcMain.handle('modelAuth:listCustomModels', async (e): Promise<Result<{
    models: ReturnType<typeof listRows> }>> => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender')
    try {
      // No capability gate any more: the host owns custom models (2026-10-27).
      return success({ models: listRows() })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── custom model CRUD ──
  // The store validates everything at its own boundary and always answers with
  // the `{ok:true,value}|{ok:false,message}` envelope, so these are pass-throughs.
  // A successful write also invalidates the cached model-auth runtime and pushes
  // `custom_models_changed` (store.ts#refreshModelStore) — that is what makes a
  // just-added model show up in the composer without a restart.
  ipcMain.handle('modelAuth:upsertCustomModel', async (e, params: unknown) => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender')
    return upsertCustomModel(params)
  })
  ipcMain.handle('modelAuth:removeCustomModel', async (e, params: unknown) => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender')
    return removeCustomModel(params)
  })
  ipcMain.handle('modelAuth:setCustomModelEnabled', async (e, params: unknown) => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender')
    return setCustomModelEnabled(params)
  })
  ipcMain.handle('modelAuth:setCustomModelKey', async (e, params: unknown) => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender')
    return setCustomModelKey(params)
  })
  ipcMain.handle('modelAuth:detectModelLimits', async (e, params: unknown) => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender')
    return detectModelLimits(params)
  })
  ipcMain.handle('modelAuth:defaultLimits', async (e): Promise<Result<{ contextWindow: number; maxTokens: number }>> => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender')
    return success({ contextWindow: DEFAULT_CONTEXT_WINDOW, maxTokens: DEFAULT_MAX_TOKENS })
  })

}
