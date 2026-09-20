import { ipcMain, shell, type BrowserWindow } from 'electron'
import { randomUUID } from 'crypto'
import { z } from 'zod'
import type { AuthInteraction, AuthPrompt, AuthEvent } from '@earendil-works/pi-ai'
import {
  getModelAuthRuntime,
  buildModelAuthStatus,
  assertOpenExternalUrl,
  listCustomModelMetas,
  saveCustomModelMetas,
  toProviderConfig,
  ensureCustomProvidersRegistered,
  unregisterCustomProvider,
  hasCustomKey,
  persistApiKey,
  hasStoredApiKey,
  invalidateModelAuthRuntime,
  tryModelAuthDataRoot,
  type ProviderAuthRow,
  type ModelRow,
  type ModelAuthStatus,
} from './modelAuth'
import type { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { customModelsAllowed } from '../pluginHost/modelPort'
import { PLUGIN_ERR, PLUGIN_ERR_ZH } from '../pluginHost/pluginErrors'

function denyCustomModels(): { ok: false; message: string; fatiaoCode: string } {
  return {
    ok: false,
    message: PLUGIN_ERR_ZH.E_PLUGIN_DISABLED,
    fatiaoCode: PLUGIN_ERR.DISABLED,
  }
}

/** Persist custom API key: login → auth.json dual-write → recreate runtime → verify. */
async function storeCustomApiKey(
  runtime: ModelRuntime,
  providerId: string,
  apiKey: string,
): Promise<boolean> {
  if (providerId.startsWith('plugin_')) return false

  try {
    await runtime.login(providerId, 'api_key', {
      signal: new AbortController().signal,
      prompt: async () => apiKey,
      notify: () => {},
    })
  } catch {
    // login may fail if provider auth surface incomplete; still dual-write disk
  }
  // Always durable-write so sandbox worker + restart see auth.json
  await persistApiKey(providerId, apiKey)
  try {
    await runtime.setRuntimeApiKey(providerId, apiKey)
  } catch {
    /* memory overlay best-effort */
  }
  // Force recreate so next getModelAuthRuntime reloads auth.json + customs
  invalidateModelAuthRuntime()
  const rt = await getModelAuthRuntime()
  return rt.hasConfiguredAuth(providerId)
}

function broadcastCustomModelsChanged(getMainWindow: () => BrowserWindow | null): void {
  const win = getMainWindow()
  if (win && !win.isDestroyed()) {
    win.webContents.send('modelAuth:event', { type: 'custom_models_changed' })
  }
}

let notifyWindow: (() => BrowserWindow | null) | null = null

export function notifyProvidersChanged(): void {
  if (notifyWindow) broadcastCustomModelsChanged(notifyWindow)
}

function normalizeCustomName(name: string): string {
  return name.trim().toLowerCase()
}

function findDuplicateCustomName(
  metas: { id: string; name: string }[],
  name: string,
  excludeId?: string,
): boolean {
  const n = normalizeCustomName(name)
  if (!n) return false
  return metas.some((m) => m.id !== excludeId && normalizeCustomName(m.name) === n)
}
import { getMainSettings, setMainSettings } from '../settings/store'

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
})

const SetDefaultModelSchema = z.object({
  providerId: z.string().min(1),
  modelId: z.string().min(1),
})

const LoginSchema = z.object({
  providerId: z.string().min(1),
  type: z.enum(['api_key', 'oauth']),
  apiKey: z.string().min(1).max(8192).optional(),
}).refine(
  (d) => d.type !== 'api_key' || (d.type === 'api_key' && typeof d.apiKey === 'string' && d.apiKey.length > 0),
  { message: 'apiKey required for api_key login' },
)

const LogoutSchema = z.object({
  providerId: z.string().min(1),
})

const AnswerSchema = z.object({
  requestId: z.string().min(1),
  value: z.string(),
})

// ── Custom model schemas ──

const SENSITIVE_HEADER_PATTERN = /(auth|token|key|secret|password|cookie|bearer)/i
const SENSITIVE_HEADER_NAMES = new Set([
  'authorization', 'proxy-authorization', 'api-key', 'x-api-key',
  'x-goog-api-key', 'openai-api-key', 'x-auth-token', 'cookie', 'set-cookie',
])

function isSensitiveHeader(name: string): boolean {
  const lower = name.toLowerCase().trim()
  return SENSITIVE_HEADER_NAMES.has(lower) || SENSITIVE_HEADER_PATTERN.test(lower)
}

function sanitizeHeaders(headers?: Record<string, string>): Record<string, string> | undefined {
  if (!headers) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) {
    if (!isSensitiveHeader(k)) {
      out[k] = v
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

type CustomModelRow = {
  id: string
  name: string
  baseUrl: string
  modelId: string
  hasKey: boolean
  createdAt?: string
  updatedAt?: string
  contextWindow?: number
  maxTokens?: number
}

function toCustomModelRow(meta: { id: string; name: string; baseUrl: string; modelId: string; headers?: Record<string, string>; createdAt?: string; updatedAt?: string; contextWindow?: number; maxTokens?: number }, hasKey: boolean): CustomModelRow {
  return {
    id: meta.id,
    name: meta.name,
    baseUrl: meta.baseUrl,
    modelId: meta.modelId,
    hasKey,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    contextWindow: meta.contextWindow,
    maxTokens: meta.maxTokens,
  }
}

const UpsertCustomModelSchema = z.object({
  id: z.string().min(1).optional(),
  name: z.string().min(1),
  baseUrl: z.string().refine((v) => /^https?:\/\//.test(v), { message: 'baseUrl must be an http:// or https:// URL' }),
  modelId: z.string().min(1),
  headers: z.record(z.string(), z.string()).optional(),
  apiKey: z.string().min(1).max(8192).optional(),
  contextWindow: z.number().int().min(4096).max(1048576).optional(),
  maxTokens: z.number().int().min(512).max(262144).optional(),
})

const RemoveCustomModelSchema = z.object({
  id: z.string().min(1),
})

const SetCustomModelKeySchema = z.object({
  id: z.string().min(1),
  apiKey: z.string().min(1).max(8192),
})

// ── Login gate ──

let loginInProgress = false
let activeAbortController: AbortController | null = null

// ── Prompt pending map ──

interface PendingPrompt {
  prompt: AuthPrompt
  resolve: (value: string) => void
  reject: (reason: Error) => void
  timer: ReturnType<typeof setTimeout>
}

const pendingPrompts = new Map<string, PendingPrompt>()
function registerPending(
  prompt: AuthPrompt,
  resolve: (value: string) => void,
  reject: (reason: Error) => void,
  signal?: AbortSignal,
): string {
  const requestId = randomUUID()
  const timer = setTimeout(() => {
    const p = pendingPrompts.get(requestId)
    if (!p) return
    pendingPrompts.delete(requestId)
    p.reject(new Error('Prompt timed out'))
  }, 5 * 60 * 1000) // 5 min timeout

  pendingPrompts.set(requestId, { prompt, resolve, reject, timer })

  if (signal) {
    signal.addEventListener('abort', () => {
      const p = pendingPrompts.get(requestId)
      if (!p) return
      clearTimeout(p.timer)
      pendingPrompts.delete(requestId)
      p.reject(new Error('Login cancelled'))
    }, { once: true })
  }

  return requestId
}

function resolvePending(requestId: string, value: string): boolean {
  const p = pendingPrompts.get(requestId)
  if (!p) return false
  clearTimeout(p.timer)
  pendingPrompts.delete(requestId)
  p.resolve(value)
  return true
}

function rejectAllPending(reason: string): void {
  for (const [id, p] of pendingPrompts) {
    clearTimeout(p.timer)
    p.reject(new Error(reason))
  }
  pendingPrompts.clear()
}

// ── AuthInteraction factory ──

function createAuthInteraction(
  getMainWindow: () => BrowserWindow | null,
  signal: AbortSignal,
): AuthInteraction {
  return {
    signal,
    prompt: async (p: AuthPrompt): Promise<string> => {
      return new Promise<string>((resolve, reject) => {
        const requestId = registerPending(p, resolve, reject, p.signal)
        const win = getMainWindow()
        if (win && !win.isDestroyed()) {
          win.webContents.send('modelAuth:prompt', {
            requestId,
            type: p.type,
            message: (p as { message?: string }).message,
            placeholder: (p as { placeholder?: string }).placeholder,
            options: (p as { options?: readonly { id: string; label: string; description?: string }[] }).options,
          })
        }
      })
    },
    notify: (event: AuthEvent) => {
      const win = getMainWindow()
      if (win && !win.isDestroyed()) {
        if (event.type === 'device_code') {
          const e = event as { type: 'device_code'; userCode?: string; verificationUri?: string; code?: string; verificationUrl?: string }
          const userCode = e.userCode ?? e.code ?? ''
          const verificationUri = e.verificationUri ?? e.verificationUrl ?? ''
          if (verificationUri && assertOpenExternalUrl(verificationUri)) {
            void shell.openExternal(verificationUri)
          }
          win.webContents.send('modelAuth:event', {
            type: 'device_code',
            userCode,
            verificationUri,
            code: userCode,
            verificationUrl: verificationUri,
          })
          return
        }
        if (event.type === 'auth_url') {
          const opened = assertOpenExternalUrl(event.url)
          if (opened) void shell.openExternal(event.url)
          if (opened) {
            win.webContents.send('modelAuth:event', { type: 'auth_url', url: event.url, opened: true })
          } else {
            win.webContents.send('modelAuth:event', { type: 'info', message: 'Blocked unsafe login URL' })
          }
          return
        }
        win.webContents.send('modelAuth:event', event)
      }
    },
  }
}

// ── Register ──

export function registerModelAuthIpc(getMainWindow: () => BrowserWindow | null): void {
  notifyWindow = getMainWindow

  // ── status ──
  ipcMain.handle('modelAuth:status', async (): Promise<Result<ModelAuthStatus>> => {
    try {
      return success(await buildModelAuthStatus())
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── listProviders ──
  ipcMain.handle('modelAuth:listProviders', async (_e, params: unknown): Promise<Result<{ providers: ProviderAuthRow[] }>> => {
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
        return {
          providerId: p.id,
          name: p.name,
          configured,
          type: existing?.type,
          source: existing?.source ?? authStatus.source,
          label: existing?.label ?? authStatus.label,
          canLogout: existing?.canLogout ?? (authStatus.source !== 'environment'),
          supportsApiKey: !!p.auth?.apiKey,
          supportsOauth: !!p.auth?.oauth,
        }
      })

      // Add credentials that have no matching provider (e.g. env-locked entries)
      for (const cred of status.credentials) {
        if (!providers.some((p) => p.providerId === cred.providerId)) {
          providers.push(cred)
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
  ipcMain.handle('modelAuth:listModels', async (_e, params: unknown): Promise<Result<{ models: ModelRow[] }>> => {
    try {
      const parsed = ListModelsSchema.safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))

      const { providerId } = parsed.data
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
      if (providerId) {
        models = runtime.getModels(providerId).map((m) => withMeta(providerId, m))
      } else {
        models = runtime.getAvailableSnapshot().map((m) => withMeta(m.provider, m))
      }

      return success({ models })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── setDefaultModel ──
  ipcMain.handle('modelAuth:setDefaultModel', async (_e, params: unknown): Promise<Result<{ providerId: string; modelId: string }>> => {
    try {
      const parsed = SetDefaultModelSchema.safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))

      const { providerId, modelId } = parsed.data
      setMainSettings({ llmProvider: providerId, llmModel: modelId })

      return success({ providerId, modelId })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── login ──
  ipcMain.handle('modelAuth:login', async (_e, params: unknown): Promise<Result<ProviderAuthRow>> => {
    try {
      const parsed = LoginSchema.safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))

      if (loginInProgress) return failure('Login already in progress')

      const { providerId, type, apiKey } = parsed.data

      if (providerId.startsWith('plugin_')) {
        return failure('plugin providers are managed on the Plugins page')
      }

      loginInProgress = true
      const abortController = new AbortController()
      activeAbortController = abortController

      try {
        const runtime = await getModelAuthRuntime()

        const interaction = createAuthInteraction(getMainWindow, abortController.signal)

        if (type === 'api_key' && apiKey) {
          // Durable-write first (same as storeCustomApiKey) so a hung/throwing
          // provider.login still leaves auth.json usable after restart.
          await persistApiKey(providerId, apiKey)
          const originalPrompt = interaction.prompt.bind(interaction)
          let firstPrompt = true
          interaction.prompt = (p: AuthPrompt): Promise<string> => {
            if (firstPrompt && apiKey) {
              firstPrompt = false
              interaction.notify({ type: 'info', message: 'Validating API key...' })
              return Promise.resolve(apiKey)
            }
            return originalPrompt(p)
          }
        }

        try {
          const loginP = runtime.login(providerId, type, interaction)
          if (type === 'api_key' && apiKey) {
            // provider.login may hang on catalog/network (looks like a dead
            // Login button). Key is already on disk — 8s then treat as saved.
            // Do not abort(): an in-flight login abort can race the durable write.
            const timeoutMs = 8000
            await Promise.race([
              loginP.catch((err: unknown) => {
                if (!hasStoredApiKey(providerId)) throw err
              }),
              new Promise<void>((resolve, reject) => {
                const t = setTimeout(() => {
                  if (hasStoredApiKey(providerId)) resolve()
                  else reject(new Error(`Login timed out after ${timeoutMs}ms`))
                }, timeoutMs)
                void loginP.finally(() => clearTimeout(t))
              }),
            ])
          } else {
            await loginP
          }
        } catch (loginErr) {
          if (type === 'api_key' && apiKey && hasStoredApiKey(providerId)) {
            /* login threw after durable write — still usable */
          } else {
            throw loginErr
          }
        }
        invalidateModelAuthRuntime()

        // Notify UI of login success. Do NOT await buildModelAuthStatus() here:
        // that recreates ModelRuntime and refresh() hits every provider catalog
        // (looks like a dead Login button). Disk is already the SoR.
        const win = getMainWindow()
        win?.webContents.send('modelAuth:event', { type: 'login_done', providerId })
        void buildModelAuthStatus().catch(() => {})

        const existing = runtime.getProvider(providerId)
        return success({
          providerId,
          name: existing?.name,
          configured: true,
          type,
          source: 'stored',
          canLogout: true,
          supportsApiKey: !!existing?.auth?.apiKey,
          supportsOauth: !!existing?.auth?.oauth,
        })
      } finally {
        loginInProgress = false
        activeAbortController = null
        rejectAllPending('Login completed')
      }
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── logout ──
  ipcMain.handle('modelAuth:logout', async (_e, params: unknown): Promise<Result<{ providerId: string }>> => {
    try {
      const parsed = LogoutSchema.safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))

      const { providerId } = parsed.data

      if (providerId.startsWith('plugin_')) {
        return failure('plugin providers are managed on the Plugins page')
      }

      const runtime = await getModelAuthRuntime()
      const authStatus = runtime.getProviderAuthStatus(providerId)

      if (authStatus.source === 'environment') {
        return failure('Cannot logout environment-configured provider')
      }

      await runtime.logout(providerId)
      return success({ providerId })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── answer ──
  ipcMain.handle('modelAuth:answer', async (_e, params: unknown): Promise<Result<{ ok: true }>> => {
    try {
      const parsed = AnswerSchema.safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))

      if (!loginInProgress) return failure('No login in progress')

      const { requestId, value } = parsed.data
      const resolved = resolvePending(requestId, value)
      if (!resolved) return failure('No pending prompt for this requestId')
      return success({ ok: true })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── cancelLogin ──
  ipcMain.handle('modelAuth:cancelLogin', async (): Promise<Result<{ cancelled: boolean }>> => {
    try {
      if (activeAbortController) {
        activeAbortController.abort()
        activeAbortController = null
        loginInProgress = false
        rejectAllPending('Login cancelled')
        return success({ cancelled: true })
      }
      return success({ cancelled: false })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── listCustomModels ──
  ipcMain.handle('modelAuth:listCustomModels', async (): Promise<Result<{ models: CustomModelRow[] }>> => {
    try {
      if (!customModelsAllowed(tryModelAuthDataRoot())) {
        return success({ models: [] })
      }
      const runtime = await getModelAuthRuntime()
      const metas = listCustomModelMetas()
      const rows = await Promise.all(metas.map(async (m) =>
        toCustomModelRow(m, await hasCustomKey(m.id, runtime)),
      ))
      return success({ models: rows })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── upsertCustomModel ──
  ipcMain.handle('modelAuth:upsertCustomModel', async (_e, params: unknown): Promise<Result<CustomModelRow>> => {
    try {
      if (!customModelsAllowed(tryModelAuthDataRoot())) return denyCustomModels()
      const parsed = UpsertCustomModelSchema.safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))

      const { id, name: rawName, baseUrl, modelId, headers, apiKey, contextWindow, maxTokens } = parsed.data
      const name = rawName.trim()
      if (!name) return failure('Custom model name is required')
      const sanitizedHeaders = sanitizeHeaders(headers)
      const now = new Date().toISOString()
      const metas = listCustomModelMetas()
      if (findDuplicateCustomName(metas, name, id)) {
        return failure('Custom model name already exists')
      }
      const runtime = await getModelAuthRuntime()

      let entry: { id: string; name: string; baseUrl: string; modelId: string; headers?: Record<string, string>; createdAt?: string; updatedAt?: string; contextWindow?: number; maxTokens?: number }

      if (id) {
        const idx = metas.findIndex((m) => m.id === id)
        if (idx === -1) return failure(`Custom model ${id} not found`)

        entry = {
          ...metas[idx],
          name,
          baseUrl,
          modelId,
          headers: sanitizedHeaders,
          updatedAt: now,
          contextWindow,
          maxTokens,
        }
        metas[idx] = entry as any

        unregisterCustomProvider(id, runtime)
        runtime.registerProvider(id, toProviderConfig(entry as any) as any)
      } else {
        const newId = `custom_${randomUUID()}`
        entry = {
          id: newId,
          name,
          baseUrl,
          modelId,
          headers: sanitizedHeaders,
          createdAt: now,
          updatedAt: now,
          contextWindow,
          maxTokens,
        }
        metas.push(entry as any)

        runtime.registerProvider(newId, toProviderConfig(entry as any) as any)
      }

      saveCustomModelMetas(metas)

      const targetId = id ?? entry.id
      if (apiKey) {
        const ok = await storeCustomApiKey(runtime, targetId, apiKey)
        if (!ok) {
          return failure('Failed to persist API key — credential not found after write')
        }
      }

      broadcastCustomModelsChanged(getMainWindow)
      const hasKey = await hasCustomKey(entry.id, await getModelAuthRuntime())
      return success(toCustomModelRow(entry, hasKey))
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── removeCustomModel ──
  ipcMain.handle('modelAuth:removeCustomModel', async (_e, params: unknown): Promise<Result<{ id: string }>> => {
    try {
      if (!customModelsAllowed(tryModelAuthDataRoot())) return denyCustomModels()
      const parsed = RemoveCustomModelSchema.safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))

      const { id } = parsed.data
      const metas = listCustomModelMetas()
      const idx = metas.findIndex((m) => m.id === id)
      if (idx === -1) return failure(`Custom model ${id} not found`)

      metas.splice(idx, 1)
      saveCustomModelMetas(metas)

      const runtime = await getModelAuthRuntime()
      unregisterCustomProvider(id, runtime)

      try {
        await runtime.logout(id)
      } catch {
        // no stored credentials
      }

      // Also clear any runtime-only api key override
      try {
        await runtime.removeRuntimeApiKey(id)
      } catch {
        // not set in runtime memory
      }

      // If the removed provider was the configured default model, reset the
      // pointer — otherwise settings.json keeps referencing a deleted provider
      // (breaks model resolution and misleads the agent reading settings.json).
      const current = getMainSettings()
      if (current.llmProvider === id) {
        setMainSettings({ llmProvider: undefined, llmModel: undefined })
      }

      broadcastCustomModelsChanged(getMainWindow)
      return success({ id })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })

  // ── setCustomModelKey ──
  ipcMain.handle('modelAuth:setCustomModelKey', async (_e, params: unknown): Promise<Result<{ id: string }>> => {
    try {
      if (!customModelsAllowed(tryModelAuthDataRoot())) return denyCustomModels()
      const parsed = SetCustomModelKeySchema.safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))

      const { id, apiKey } = parsed.data

      if (id.startsWith('plugin_')) {
        return failure('plugin providers are managed on the Plugins page')
      }

      const metas = listCustomModelMetas()
      if (!metas.some((m) => m.id === id)) return failure(`Custom model ${id} not found`)

      const runtime = await getModelAuthRuntime()
      const ok = await storeCustomApiKey(runtime, id, apiKey)
      if (!ok) {
        return failure('Failed to persist API key — credential not found after write')
      }

      broadcastCustomModelsChanged(getMainWindow)
      return success({ id })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })
}
