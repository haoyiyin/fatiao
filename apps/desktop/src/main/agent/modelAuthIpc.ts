import { ipcMain, shell, type BrowserWindow } from 'electron'
import { randomUUID } from 'crypto'
import { z } from 'zod'
import type { AuthInteraction, AuthPrompt, AuthEvent } from '@earendil-works/pi-ai'
import {
  getModelAuthRuntime,
  buildModelAuthStatus,
  migrateLegacyLlmJsonIfNeeded,
  assertOpenExternalUrl,
  type ProviderAuthRow,
  type ModelRow,
  type ModelAuthStatus,
} from './modelAuth'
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

// ── Status override ──

async function buildStatusWithSettingsOverride(
  getMainWindow: () => BrowserWindow | null,
): Promise<ModelAuthStatus> {
  await migrateLegacyLlmJsonIfNeeded()
  const status = await buildModelAuthStatus()
  const settings = getMainSettings()

  // Override defaults from settings if no env provider/model and settings has values
  const envProvider = process.env['FATIAO_LLM_PROVIDER']?.trim()
  const envModel = process.env['FATIAO_LLM_MODEL']?.trim()

  if (!envProvider && !envModel && (settings.llmProvider || settings.llmModel)) {
    return {
      ...status,
      defaultProvider: settings.llmProvider ?? status.defaultProvider,
      defaultModel: settings.llmModel ?? status.defaultModel,
      defaultSource: 'settings' as const,
    }
  }

  return status
}

// ── Register ──

export function registerModelAuthIpc(getMainWindow: () => BrowserWindow | null): void {
  // ── status ──
  ipcMain.handle('modelAuth:status', async (): Promise<Result<ModelAuthStatus>> => {
    try {
      return success(await buildStatusWithSettingsOverride(getMainWindow))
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

      let models: ModelRow[]
      if (providerId) {
        models = runtime.getModels(providerId).map((m) => ({
          providerId: providerId,
          id: m.id,
          name: m.name,
        }))
      } else {
        models = runtime.getAvailableSnapshot().map((m) => ({
          providerId: m.provider,
          id: m.id,
          name: m.name,
        }))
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

      loginInProgress = true
      const abortController = new AbortController()
      activeAbortController = abortController
      const { providerId, type, apiKey } = parsed.data

      try {
        const runtime = await getModelAuthRuntime()

        const interaction = createAuthInteraction(getMainWindow, abortController.signal)

        if (type === 'api_key' && apiKey) {
          // Patch prompt to return the provided apiKey on first call
          const originalPrompt = interaction.prompt.bind(interaction)
          let firstPrompt = true
          interaction.prompt = (p: AuthPrompt): Promise<string> => {
            if (firstPrompt && apiKey) {
              firstPrompt = false
              // Notify info event
              interaction.notify({ type: 'info', message: 'Validating API key...' })
              return Promise.resolve(apiKey)
            }
            return originalPrompt(p)
          }
        }

        await runtime.login(providerId, type, interaction)

        // Notify UI of login success
        const win = getMainWindow()
        win?.webContents.send('modelAuth:event', { type: 'login_done', providerId })

        // Build provider row from updated status
        const status = await buildModelAuthStatus()
        const row = status.credentials.find((c) => c.providerId === providerId)
        if (!row) return failure('Login succeeded but credential not found')

        // Never echo apiKey — ProviderAuthRow has no secret fields
        return success(row)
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
}
