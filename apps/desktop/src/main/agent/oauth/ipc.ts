/**
 * OAuth IPC handlers — modelAuthIpc.ts registers these channels.
 *
 * Sender-checked, zod-validated handlers: listProviders, login, cancel, logout,
 * quotas, refreshQuota, openExternal, plus the four model-management channels
 * (listModels / addModel / removeModel / restoreModel).
 * All return `{ ok: true, value }` or `{ ok: false, message }`.
 */
import { ipcMain, type BrowserWindow } from 'electron'
import { writeFile } from 'node:fs/promises'
import { isTrustedSenderForEvent } from '../../ipcSender'
import { z } from 'zod'
import type { QuotaSnapshot, OAuthProviderStatus } from './types'
import { providerLimitBounds } from './sharing/types'
import {
  listOAuthProviderStatuses,
  loginOAuthProvider,
  logoutOAuthProvider,
  getOAuthQuotas,
  refreshOAuthQuota,
  setOAuthQuotaPolling,
  getOAuthDataRoot,
  getOAuthCredentialStore,
  notifyOAuthProvidersChanged,
  invalidateOAuthModelsCache,
  listOAuthManagedModels,
  syncDiscoveredOAuthModels,
  addOAuthCustomModel,
  removeOAuthModel,
  restoreOAuthModel,
  sharingGetStatus,
  sharingSetEnabled,
  sharingSetProviderPaused,
  sharingSendPayoutAddressCode,
  sharingSetPayoutAddress,
  sharingRequestPayout,
  sharingTransferToBalance,
  sharingSetProviderLimits,
  sharingSetProviderExcludedModels,
  sharingRecheckChatgptDowngrade,
  sharingListGiftCards,
  sharingCreateGiftCard,
  sharingDeleteGiftCard,
  fatiaoAiRedeemGiftCard,
  getRuntimePolicyStatus,
} from './index'
import { invalidateModelAuthRuntime } from '../modelAuth'
import { createAuthInteraction } from '../modelAuthInteraction'
import { sanitizeOAuthError } from './providers/shared'
import {
  saveGiftCardPngImage,
  copyGiftCardPngImage,
} from './giftCardImageIpc'
import {
  fetchFatiaoAiPublicCatalog,
  linkFatiaoAiSteamAccount,
  sendFatiaoAiSteamBindEmailCode,
  toFatiaoAiOAuthModels,
  type FatiaoAiLinkSteamResult,
  type FatiaoAiPublicCatalogSnapshot,
} from './providers/fatiaoai'

// Electron 44's bundled typings describe the newer ClipboardItem surface and omit
// the legacy `writeImage` method, while the runtime contract for gift card copy
// uses it. Keep the call typed without weakening the rest of the handler.
declare global {
  namespace Electron {
    interface Clipboard {
      writeImage(image: NativeImage): void
    }
  }
}

type Ok<T> = { ok: true; value: T }
type Err = { ok: false; message: string }
type Result<T> = Ok<T> | Err

function success<T>(value: T): Ok<T> {
  return { ok: true, value }
}
function failure(message: string): Err {
  return { ok: false, message }
}
function scrubGiftCardCodes(message: string): string {
  return message.replace(/FTGC-[A-Za-z0-9-]+/gi, '[REDACTED]')
}

// ── per-provider login controller tracking ──
const loginControllers = new Map<string, AbortController>()

export function registerOAuthIpc(getMainWindow: () => BrowserWindow | null): void {
  const checkSender = (e: Electron.IpcMainInvokeEvent | undefined): boolean =>
    isTrustedSenderForEvent(e, getMainWindow)
  // ── modelAuth:getRuntimePolicyStatus ──
  ipcMain.handle('modelAuth:getRuntimePolicyStatus', async (e): Promise<Result<unknown>> => {
    if (!checkSender(e)) return failure('Untrusted sender')
    try {
      return success(getRuntimePolicyStatus())
    } catch (err) {
      return failure(sanitizeOAuthError(err instanceof Error ? err.message : String(err)))
    }
  })

  // ── modelAuth:listOAuthProviders ──
  ipcMain.handle('modelAuth:listOAuthProviders', async (e): Promise<Result<{ providers: OAuthProviderStatus[] }>> => {
    if (!checkSender(e)) return failure('Untrusted sender')
    try {
      const providers = await listOAuthProviderStatuses()
      return success({ providers: [...providers] })
    } catch (err) {
      return failure(sanitizeOAuthError(err instanceof Error ? err.message : String(err)))
    }
  })

  // ── modelAuth:oauthLogin ──
  ipcMain.handle('modelAuth:oauthLogin', async (e, params: unknown): Promise<Result<{ providerId: string }>> => {
    if (!checkSender(e)) return failure('Untrusted sender')
    const sensitive: string[] = []
    try {
      const parsed = z.object({
        providerId: z.string().min(1),
        region: z.string().min(1).max(64).optional(),
        enterpriseDomain: z.string().max(255).optional(),
        method: z.string().min(1).max(64).optional(),
        email: z.string().trim().min(1).max(320).optional(),
        password: z.string().min(1).max(256).optional(),
        code: z.string().trim().min(1).max(32).optional(),
      }).safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))
      const { providerId, region, enterpriseDomain, method, email, password, code } = parsed.data
      if (typeof password === 'string' && password.length > 0) sensitive.push(password)
      if (typeof code === 'string' && code.length > 0) sensitive.push(code)

      const existing = loginControllers.get(providerId)
      if (existing) {
        return failure(`Login already in progress for ${providerId}`)
      }

      const abortController = new AbortController()
      loginControllers.set(providerId, abortController)

      try {
        const dataRoot = getOAuthDataRoot()
        if (!dataRoot) return failure('OAuth data root not set')
        const credStore = getOAuthCredentialStore()
        if (!credStore) return failure('OAuth credential store not available')

        const win = getMainWindow()
        if (!win || win.isDestroyed()) return failure('Main window not available')

        const openedUrls = new Set<string>()
        const openOnce = async (url: string): Promise<boolean> => {
          const { shell } = await import('electron')
          const { assertOpenExternalUrl } = await import('../modelAuth')
          if (!assertOpenExternalUrl(url)) return false
          if (openedUrls.has(url)) return true
          openedUrls.add(url)
          void shell.openExternal(url)
          return true
        }

        const interaction = createAuthInteraction(abortController.signal, providerId, { openExternal: false })
        const loginCtx: import('./types').OAuthLoginContext = {
          dataRoot,
          signal: abortController.signal,
          method,
          region,
          enterpriseDomain,
          email,
          password,
          ...(code !== undefined ? { code } : {}),
          prompt: interaction.prompt as any,
          notify: (event) => {
            interaction.notify(event)
            if (event.type === 'auth_url' && typeof event.url === 'string' && event.url.length > 0) {
              void openOnce(event.url).catch(() => {})
            }
            if (event.type === 'device_code') {
              const e = event as { verificationUri?: string; verificationUrl?: string }
              const url = e.verificationUri ?? e.verificationUrl
              if (typeof url === 'string' && url.length > 0) {
                void openOnce(url).catch(() => {})
              }
            }
          },
          openExternal: openOnce,
        }

        await loginOAuthProvider(providerId, loginCtx, { beforeNotify: invalidateModelAuthRuntime })

        if (loginControllers.get(providerId) === abortController) {
          loginControllers.delete(providerId)
        }
        invalidateModelAuthRuntime()
        return success({ providerId })
      } catch (err) {
        if (loginControllers.get(providerId) === abortController) {
          loginControllers.delete(providerId)
        }
        throw err
      }
    } catch (err) {
      let message = err instanceof Error ? err.message : String(err)
      for (const secret of sensitive) {
        if (secret.length > 0) message = message.split(secret).join('***')
      }
      return failure(sanitizeOAuthError(message))
    }
  })

  // ── modelAuth:oauthCancel ──
  ipcMain.handle('modelAuth:oauthCancel', async (e, params: unknown): Promise<Result<{ cancelled: boolean }>> => {
    if (!checkSender(e)) return failure('Untrusted sender')
    try {
      const parsed = z.object({ providerId: z.string().min(1) }).safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))
      const { providerId } = parsed.data

      const ctrl = loginControllers.get(providerId)
      if (!ctrl) return success({ cancelled: false })
      ctrl.abort()
      if (loginControllers.get(providerId) === ctrl) loginControllers.delete(providerId)
      return success({ cancelled: true })
    } catch (err) {
      return failure(sanitizeOAuthError(err instanceof Error ? err.message : String(err)))
    }
  })

  // ── modelAuth:oauthLogout ──
  ipcMain.handle('modelAuth:oauthLogout', async (e, params: unknown): Promise<Result<{ providerId: string }>> => {
    if (!checkSender(e)) return failure('Untrusted sender')
    try {
      const parsed = z.object({ providerId: z.string().min(1) }).safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))
      const { providerId } = parsed.data

      await logoutOAuthProvider(providerId, { beforeNotify: invalidateModelAuthRuntime })
      invalidateModelAuthRuntime()
      return success({ providerId })
    } catch (err) {
      return failure(sanitizeOAuthError(err instanceof Error ? err.message : String(err)))
    }
  })

  // ── modelAuth:oauthQuotas ──
  ipcMain.handle('modelAuth:oauthQuotas', async (e, params: unknown): Promise<Result<{ quotas: Record<string, QuotaSnapshot> }>> => {
    if (!checkSender(e)) return failure('Untrusted sender')
    try {
      const parsed = z.object({ subscribe: z.boolean().optional() }).safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))
      const { subscribe } = parsed.data

      if (typeof subscribe === 'boolean') {
        setOAuthQuotaPolling(subscribe)
      }

      const quotas = getOAuthQuotas()
      return success({ quotas })
    } catch (err) {
      return failure(sanitizeOAuthError(err instanceof Error ? err.message : String(err)))
    }
  })

  // ── modelAuth:oauthRefreshQuota ──
  ipcMain.handle('modelAuth:oauthRefreshQuota', async (e, params: unknown): Promise<Result<{ quotas: Record<string, QuotaSnapshot> }>> => {
    if (!checkSender(e)) return failure('Untrusted sender')
    try {
      const parsed = z.object({ providerId: z.string().optional(), force: z.boolean().optional() }).safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))
      const { providerId } = parsed.data
      // `force` defaults to false: the UI passes force:true for an explicit
      // refresh, background callers omit it and keep the 30s cooldown.
      const force = parsed.data.force === true

      if (force) invalidateOAuthModelsCache(providerId)
      await refreshOAuthQuota({ providerId, force })
      invalidateModelAuthRuntime()
      notifyOAuthProvidersChanged()
      const quotas = getOAuthQuotas()
      return success({ quotas })
    } catch (err) {
      return failure(sanitizeOAuthError(err instanceof Error ? err.message : String(err)))
    }
  })

  // ── modelAuth:oauthOpenExternal ──
  ipcMain.handle('modelAuth:oauthOpenExternal', async (e, params: unknown): Promise<Result<{ opened: boolean }>> => {
    if (!checkSender(e)) return failure('Untrusted sender')
    try {
      const parsed = z.object({ url: z.string().min(1) }).safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))

      const { shell } = await import('electron')
      const { assertOpenExternalUrl } = await import('../modelAuth')

      if (assertOpenExternalUrl(parsed.data.url)) {
        void shell.openExternal(parsed.data.url)
        return success({ opened: true })
      }
      return failure('Blocked unsafe URL')
    } catch (err) {
      return failure(sanitizeOAuthError(err instanceof Error ? err.message : String(err)))
    }
  })

  // ── modelAuth:oauthListModels ──
  // A forced refresh also drops the discovered-model cache and re-emits
  // `oauth_providers_changed`, so the chat picker sees newly discovered models
  // without waiting for the next turn.
  ipcMain.handle('modelAuth:oauthListModels', async (e, params: unknown): Promise<Result<unknown>> => {
    if (!checkSender(e)) return failure('Untrusted sender')
    try {
      const parsed = z.object({
        providerId: z.string().min(1),
        refresh: z.boolean().optional(),
      }).safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))
      const { providerId, refresh } = parsed.data

      if (refresh === true) invalidateOAuthModelsCache(providerId)
      const snapshot = await listOAuthManagedModels(providerId, { refresh })
      if (refresh === true) {
        invalidateModelAuthRuntime()
        notifyOAuthProvidersChanged()
      }
      return success(snapshot)
    } catch (err) {
      return failure(sanitizeOAuthError(err instanceof Error ? err.message : String(err)))
    }
  })

  // ── modelAuth:fatiaoaiPublicCatalog ──
  // Public catalog + discount metadata, available whether or not the user is
  // signed in. Never includes credentials or account secrets.
  ipcMain.handle('modelAuth:fatiaoaiPublicCatalog', async (e, params?: unknown): Promise<Result<FatiaoAiPublicCatalogSnapshot>> => {
    if (!isTrustedSenderForEvent(e, getMainWindow)) return failure('Untrusted sender')
    try {
      const refresh = Boolean(params && typeof params === 'object' && (params as { refresh?: unknown }).refresh === true)
      const store = getOAuthCredentialStore()
      const cred = store ? await store.read('fatiaoai-oauth').catch(() => undefined) : undefined
      const signedIn = Boolean(cred && cred.type === 'oauth')
      const { models, fromFallback } = await fetchFatiaoAiPublicCatalog({ forceRefresh: refresh })
      let runtimeChanged = false
      if (signedIn && !fromFallback && models.length > 0) {
        runtimeChanged = syncDiscoveredOAuthModels('fatiaoai-oauth', toFatiaoAiOAuthModels(models)).changed
      }
      return success({
        providerId: 'fatiaoai-oauth',
        providerName: 'FatiaoAI',
        signedIn,
        models,
        fromFallback,
        runtimeChanged,
        fetchedAt: Date.now(),
      })
    } catch (err) {
      return failure(sanitizeOAuthError(err instanceof Error ? err.message : String(err)))
    }
  })

  // ── modelAuth:fatiaoaiSendBindEmailCode ──
  ipcMain.handle('modelAuth:fatiaoaiSendBindEmailCode', async (e, params: unknown): Promise<Result<{ sent: true; cooldownSeconds: number; accountExists: boolean }>> => {
    if (!checkSender(e)) return failure('Untrusted sender')
    try {
      const parsed = z.object({ email: z.string().trim().min(1).max(320) }).safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))
      const store = getOAuthCredentialStore()
      const result = await sendFatiaoAiSteamBindEmailCode(parsed.data.email, {
        ...(store ? { credentialStore: store } : {}),
      })
      return success({
        sent: true as const,
        cooldownSeconds: result.cooldownSeconds,
        accountExists: result.accountExists,
      })
    } catch (err) {
      return failure(sanitizeOAuthError(err instanceof Error ? err.message : String(err)))
    }
  })

  // ── modelAuth:fatiaoaiLinkSteam ──
  // Bind the local Steam account to the signed-in FatiaoAI email account.
  ipcMain.handle('modelAuth:fatiaoaiLinkSteam', async (e): Promise<Result<FatiaoAiLinkSteamResult>> => {
    if (!checkSender(e)) return failure('Untrusted sender')
    try {
      const store = getOAuthCredentialStore()
      const dataRoot = getOAuthDataRoot()
      const result = await linkFatiaoAiSteamAccount(store, { dataRoot })
      invalidateModelAuthRuntime()
      notifyOAuthProvidersChanged()
      return success(result)
    } catch (err) {
      return failure(sanitizeOAuthError(err instanceof Error ? err.message : String(err)))
    }
  })

  // ── modelAuth:oauthAddModel ──
  ipcMain.handle('modelAuth:oauthAddModel', async (e, params: unknown): Promise<Result<unknown>> => {
    if (!checkSender(e)) return failure('Untrusted sender')
    try {
      const parsed = z.object({
        providerId: z.string().min(1),
        id: z.string().min(1).max(200),
        name: z.string().max(200).optional(),
        api: z.enum(['openai-completions', 'openai-responses', 'anthropic-messages']).optional(),
        reasoning: z.boolean().optional(),
        contextWindow: z.number().int().positive().optional(),
        maxTokens: z.number().int().positive().optional(),
      }).safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))
      const { providerId, ...model } = parsed.data

      addOAuthCustomModel(providerId, model, { beforeNotify: invalidateModelAuthRuntime })
      invalidateModelAuthRuntime()
      return success(await listOAuthManagedModels(providerId))
    } catch (err) {
      return failure(sanitizeOAuthError(err instanceof Error ? err.message : String(err)))
    }
  })

  // ── modelAuth:oauthRemoveModel ──
  // Custom → deleted; discovered → hidden (the next discovery would resurrect a
  // deleted discovered row, so hiding is the only persistent option).
  ipcMain.handle('modelAuth:oauthRemoveModel', async (e, params: unknown): Promise<Result<unknown>> => {
    if (!checkSender(e)) return failure('Untrusted sender')
    try {
      const parsed = z.object({
        providerId: z.string().min(1),
        modelId: z.string().min(1).max(200),
      }).safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))
      const { providerId, modelId } = parsed.data

      removeOAuthModel(providerId, modelId, { beforeNotify: invalidateModelAuthRuntime })
      invalidateModelAuthRuntime()
      return success(await listOAuthManagedModels(providerId))
    } catch (err) {
      return failure(sanitizeOAuthError(err instanceof Error ? err.message : String(err)))
    }
  })

  // ── modelAuth:oauthRestoreModel ──
  ipcMain.handle('modelAuth:sharingGetStatus', async (e, params?: unknown): Promise<Result<unknown>> => {
    if (!checkSender(e)) return failure('Untrusted sender')
    try {
      const parsed = z.object({ refresh: z.boolean().optional() }).safeParse(params ?? {})
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))
      return success(await sharingGetStatus({ refresh: parsed.data.refresh }))
    } catch (err) { return failure(sanitizeOAuthError(err instanceof Error ? err.message : String(err))) }
  })
  ipcMain.handle('modelAuth:sharingSetEnabled', async (e, params: unknown): Promise<Result<unknown>> => {
    if (!checkSender(e)) return failure('Untrusted sender')
    try {
      const parsed = z.object({ enabled: z.boolean() }).safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))
      return success(await sharingSetEnabled(parsed.data.enabled))
    } catch (err) { return failure(sanitizeOAuthError(err instanceof Error ? err.message : String(err))) }
  })
  ipcMain.handle('modelAuth:sharingSetProviderPaused', async (e, params: unknown): Promise<Result<unknown>> => {
    if (!checkSender(e)) return failure('Untrusted sender')
    try {
      const parsed = z.object({ providerId: z.string().min(1), paused: z.boolean() }).safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))
      return success(await sharingSetProviderPaused(parsed.data.providerId, parsed.data.paused))
    } catch (err) { return failure(sanitizeOAuthError(err instanceof Error ? err.message : String(err))) }
  })
  ipcMain.handle('modelAuth:sharingSendPayoutAddressCode', async (e, params: unknown): Promise<Result<unknown>> => {
    if (!checkSender(e)) return failure('Untrusted sender')
    try {
      const parsed = z.object({
        email: z.string().trim().max(190).optional(),
        destinationAddress: z.string().trim().max(128).optional(),
      }).safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))
      return success(await sharingSendPayoutAddressCode(parsed.data))
    } catch (err) { return failure(sanitizeOAuthError(err instanceof Error ? err.message : String(err))) }
  })
  ipcMain.handle('modelAuth:sharingSetPayoutAddress', async (e, params: unknown): Promise<Result<unknown>> => {
    if (!checkSender(e)) return failure('Untrusted sender')
    try {
      const parsed = z.object({
        destinationAddress: z.string().trim().min(1),
        code: z.string().trim().min(1).max(32),
        email: z.string().trim().max(190).optional(),
      }).safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))
      return success(await sharingSetPayoutAddress(parsed.data))
    } catch (err) { return failure(sanitizeOAuthError(err instanceof Error ? err.message : String(err))) }
  })
  ipcMain.handle('modelAuth:sharingRequestPayout', async (e, params: unknown): Promise<Result<unknown>> => {
    if (!checkSender(e)) return failure('Untrusted sender')
    try {
      const parsed = z.object({ amountUsd: z.string().min(1), destinationAddress: z.string().min(1).optional(), idempotencyKey: z.string().min(1).max(128).optional() }).safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))
      return success(await sharingRequestPayout(parsed.data))
    } catch (err) { return failure(sanitizeOAuthError(err instanceof Error ? err.message : String(err))) }
  })
  ipcMain.handle('modelAuth:sharingTransferToBalance', async (e, params: unknown): Promise<Result<unknown>> => {
    if (!checkSender(e)) return failure('Untrusted sender')
    try {
      const parsed = z.object({ amountUsd: z.string().min(1), idempotencyKey: z.string().min(1).max(128).optional() }).safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))
      return success(await sharingTransferToBalance(parsed.data))
    } catch (err) { return failure(sanitizeOAuthError(err instanceof Error ? err.message : String(err))) }
  })
  ipcMain.handle('modelAuth:sharingSetProviderLimits', async (e, params: unknown): Promise<Result<unknown>> => {
    if (!checkSender(e)) return failure('Untrusted sender')
    try {
      const parsed = z.object({
        providerId: z.string().min(1),
        maxConcurrency: z.number().int().min(1).max(500),
        maxRpm: z.number().int().min(1).max(2000),
      }).superRefine((data, ctx) => {
        const bounds = providerLimitBounds(data.providerId)
        if (data.maxConcurrency < bounds.minConcurrency || data.maxConcurrency > bounds.maxConcurrency) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['maxConcurrency'],
            message: `maxConcurrency must be an integer between ${bounds.minConcurrency} and ${bounds.maxConcurrency}`,
          })
        }
        if (data.maxRpm < bounds.minRpm || data.maxRpm > bounds.maxRpm) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['maxRpm'],
            message: `maxRpm must be an integer between ${bounds.minRpm} and ${bounds.maxRpm}`,
          })
        }
      }).safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))
      return success(await sharingSetProviderLimits(parsed.data))
    } catch (err) { return failure(sanitizeOAuthError(err instanceof Error ? err.message : String(err))) }
  })
  ipcMain.handle('modelAuth:sharingSetProviderExcludedModels', async (e, params: unknown): Promise<Result<unknown>> => {
    if (!checkSender(e)) return failure('Untrusted sender')
    try {
      const parsed = z.object({
        providerId: z.string().min(1).max(128),
        excludedModels: z.array(
          z.string().trim().min(1).max(200).refine(
            (s) => !/[\u0000-\u001f\u007f]/.test(s),
            'invalid control characters',
          ),
        ).max(200),
      }).safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))
      return success(await sharingSetProviderExcludedModels(parsed.data))
    } catch (err) { return failure(sanitizeOAuthError(err instanceof Error ? err.message : String(err))) }
  })
  ipcMain.handle('modelAuth:sharingRecheckChatgptDowngrade', async (e): Promise<Result<unknown>> => {
    if (!checkSender(e)) return failure('Untrusted sender')
    try {
      return success(await sharingRecheckChatgptDowngrade())
    } catch (err) { return failure(sanitizeOAuthError(err instanceof Error ? err.message : String(err))) }
  })
  ipcMain.handle('modelAuth:sharingListGiftCards', async (e): Promise<Result<unknown>> => {
    if (!checkSender(e)) return failure('Untrusted sender')
    try {
      return success(await sharingListGiftCards())
    } catch (err) { return failure(scrubGiftCardCodes(sanitizeOAuthError(err instanceof Error ? err.message : String(err)))) }
  })
  ipcMain.handle('modelAuth:sharingCreateGiftCard', async (e, params: unknown): Promise<Result<unknown>> => {
    if (!checkSender(e)) return failure('Untrusted sender')
    try {
      const parsed = z.object({
        amountUsd: z.string().min(1),
        note: z.string().max(120).optional(),
        idempotencyKey: z.string().min(1).max(128).optional(),
      }).safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))
      return success(await sharingCreateGiftCard(parsed.data))
    } catch (err) { return failure(scrubGiftCardCodes(sanitizeOAuthError(err instanceof Error ? err.message : String(err)))) }
  })
  ipcMain.handle('modelAuth:sharingDeleteGiftCard', async (e, params: unknown): Promise<Result<unknown>> => {
    if (!checkSender(e)) return failure('Untrusted sender')
    try {
      const parsed = z.object({ id: z.string().min(1).max(64) }).safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))
      return success(await sharingDeleteGiftCard(parsed.data))
    } catch (err) { return failure(scrubGiftCardCodes(sanitizeOAuthError(err instanceof Error ? err.message : String(err)))) }
  })
  ipcMain.handle('modelAuth:fatiaoaiRedeemGiftCard', async (e, params: unknown): Promise<Result<unknown>> => {
    if (!checkSender(e)) return failure('Untrusted sender')
    try {
      const parsed = z.object({ code: z.string().min(1).max(64) }).safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))
      return success(await fatiaoAiRedeemGiftCard(parsed.data))
    } catch (err) { return failure(scrubGiftCardCodes(sanitizeOAuthError(err instanceof Error ? err.message : String(err)))) }
  })
  ipcMain.handle('modelAuth:sharingSaveGiftCardImage', async (e, params: unknown): Promise<Result<unknown>> => {
    if (!checkSender(e)) return failure('Untrusted sender')
    try {
      const parsed = z.object({
        pngBase64: z.string().min(1).max(6_000_000),
        defaultFileName: z.string().max(128).optional(),
      }).safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))
      const { dialog } = await import('electron')
      const win = getMainWindow()
      const result = await saveGiftCardPngImage(parsed.data, {
        showSaveDialog: async (options) => {
          if (win && !win.isDestroyed()) return dialog.showSaveDialog(win, options)
          return dialog.showSaveDialog(options)
        },
        writeFile: async (filePath, data) => { await writeFile(filePath, data) },
      })
      return success(result)
    } catch (err) { return failure(scrubGiftCardCodes(sanitizeOAuthError(err instanceof Error ? err.message : String(err)))) }
  })
  ipcMain.handle('modelAuth:sharingCopyGiftCardImage', async (e, params: unknown): Promise<Result<unknown>> => {
    if (!checkSender(e)) return failure('Untrusted sender')
    try {
      const parsed = z.object({
        pngBase64: z.string().min(1).max(6_000_000),
      }).safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))
      const { clipboard, nativeImage } = await import('electron')
      const result = await copyGiftCardPngImage(parsed.data, {
        writeClipboardPng: (pngBuffer) => {
          const image = nativeImage.createFromBuffer(pngBuffer)
          if (!image || image.isEmpty()) throw new Error('Could not decode gift card PNG image')
          clipboard.writeImage(image)
        },
      })
      return success(result)
    } catch (err) { return failure(scrubGiftCardCodes(sanitizeOAuthError(err instanceof Error ? err.message : String(err)))) }
  })

  ipcMain.handle('modelAuth:oauthRestoreModel', async (e, params: unknown): Promise<Result<unknown>> => {
    if (!checkSender(e)) return failure('Untrusted sender')
    try {
      const parsed = z.object({
        providerId: z.string().min(1),
        modelId: z.string().min(1).max(200).optional(),
      }).safeParse(params)
      if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))
      const { providerId, modelId } = parsed.data

      restoreOAuthModel(providerId, modelId, { beforeNotify: invalidateModelAuthRuntime })
      invalidateModelAuthRuntime()
      return success(await listOAuthManagedModels(providerId))
    } catch (err) {
      return failure(sanitizeOAuthError(err instanceof Error ? err.message : String(err)))
    }
  })
}
