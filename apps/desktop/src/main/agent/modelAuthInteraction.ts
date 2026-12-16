/**
 * modelAuthInteraction — the auth interaction the OLD settings page used, plus
 * the three provider-OAuth host services packs call instead (#provider-plugin-split).
 *
 * WHY THIS FILE EXISTS
 *   `createAuthInteraction` (and the pending-prompt map + the single in-flight
 *   login/abort-controller it rides on) used to live in `modelAuthIpc.ts`,
 *   reachable only from the deleted 设置 → 模型 builtin-provider UI. Provider
 *   packs now do the login themselves, through host services:
 *
 *     providerOAuthLogin({ providerId })   → rt.login(providerId, 'oauth', interaction)
 *     providerOAuthLogout({ providerId })  → rt.logout + drop the sealed credential
 *     providerOAuthCancel()                → abort the in-flight login
 *
 *   The interaction is the SAME one the deleted page used: it reuses the
 *   `modelAuth:event` / `modelAuth:prompt` window channels, so a pack's card can
 *   render the device code / select prompt without any new IPC surface. Nothing
 *   in the renderer-facing channel names changed.
 *
 * BINDING
 *   `plugin_*` only for the caller's own id (`plugin_<callerSlug>`); a builtin id
 *   only when an enabled pack ADOPTS it (`provider.json.providerId`), because
 *   that is the only case where a pack's card stands for the builtin provider.
 *
 * TIMEOUTS
 *   `oauth` is left BLOCKING (the device-code/authorize step is human-paced) but
 *   fully cancellable: `providerOAuthCancel` aborts the controller the interaction
 *   carries, which rejects every pending prompt. The deleted handler's
 *   "8s-then-accept" path was api-key-only and stays gone with it — an api key
 *   is written by `persistApiKey` through the pack's `saveProviderKey` service.
 */
import { ipcMain, shell, type BrowserWindow } from 'electron'
import { randomUUID } from 'crypto'
import type { AuthInteraction, AuthPrompt, AuthEvent } from '@earendil-works/pi-ai'
import {
  assertOpenExternalUrl,
  getCredentialStore,
  getModelAuthRuntime,
  invalidateModelAuthRuntime,
  tryModelAuthDataRoot,
} from './modelAuth'
import { listEnabledPluginProviders } from '../pluginsStore'
import { pluginProviderId } from '../pluginProviders'
import { pluginIdRefusal } from './credentials/providerKeyHost'
import { isTrustedSenderForEvent } from '../ipcSender'

// ── Result envelope (same shape the other host services answer with) ──
type Ok<T> = { ok: true; value: T }
type Err = { ok: false; message: string }
type Result<T> = Ok<T> | Err

function success<T>(value: T): Ok<T> {
  return { ok: true, value }
}
function failure(message: string): Err {
  return { ok: false, message }
}

// ── window access ──

/**
 * The main window getter. `registerModelAuthIpc` installs it (that is the call
 * site index.ts already has), so this module needs no new boot wiring.
 */
let getMainWindow: () => BrowserWindow | null = () => null

export function setAuthInteractionWindow(fn: () => BrowserWindow | null): void {
  getMainWindow = fn
}

function sendEvent(payload: unknown): void {
  const win = getMainWindow()
  if (win && !win.isDestroyed()) win.webContents.send('modelAuth:event', payload)
}

/** Same broadcast `notifyProvidersChanged()` does, inlined to avoid an import cycle. */
function broadcastProvidersChanged(): void {
  sendEvent({ type: 'custom_models_changed' })
}

// ── pending prompt registry ──

interface PendingPrompt {
  prompt: AuthPrompt
  resolve: (value: string) => void
  reject: (reason: Error) => void
  timer: ReturnType<typeof setTimeout>
  cleanup?: () => void
  providerId?: string
}

const pendingPrompts = new Map<string, PendingPrompt>()

function registerPending(
  prompt: AuthPrompt,
  resolve: (value: string) => void,
  reject: (reason: Error) => void,
  signals: (AbortSignal | undefined)[],
  providerId?: string,
): string {
  const requestId = randomUUID()
  const timer = setTimeout(() => {
    const p = pendingPrompts.get(requestId)
    if (!p) return
    clearTimeout(p.timer)
    p.cleanup?.()
    pendingPrompts.delete(requestId)
    p.reject(new Error('Prompt timed out'))
  }, 5 * 60 * 1000) // 5 min timeout

  const abortListeners: (() => void)[] = []
  const uniqueSignals = [...new Set(signals.filter(Boolean))]
  for (const signal of uniqueSignals) {
    if ((signal as AbortSignal).aborted) {
      clearTimeout(timer)
      reject(new Error('Login cancelled'))
      return ''
    }
    const handleAbort = () => {
      const p = pendingPrompts.get(requestId)
      if (!p) return
      clearTimeout(p.timer)
      p.cleanup?.()
      pendingPrompts.delete(requestId)
      p.reject(new Error('Login cancelled'))
    }
    signal!.addEventListener('abort', handleAbort, { once: true })
    abortListeners.push(handleAbort)
  }

  const cleanup = () => {
    clearTimeout(timer)
    for (let i = 0; i < uniqueSignals.length; i++) {
      const s = uniqueSignals[i]
      if (s) {
        try {
          s.removeEventListener('abort', abortListeners[i])
        } catch {}
      }
    }
  }

  pendingPrompts.set(requestId, { prompt, resolve, reject, timer, cleanup, providerId })

  return requestId
}

/** Answer a pending prompt (device-code modal / select). Exported for the packing card's flow. */
export function resolveAuthPrompt(requestId: string, value: string): boolean {
  const p = pendingPrompts.get(requestId)
  if (!p) return false
  clearTimeout(p.timer)
  p.cleanup?.()
  pendingPrompts.delete(requestId)
  p.resolve(value)
  return true
}

/**
 * The `modelAuth:answer` channel.
 *
 * §3.6 deleted the builtin provider UI and with it the OLD handler — but the FLOW
 * still needs an answer path: both builtin OAuth flows prompt (openai-codex asks
 * which login method before it can start; github-copilot asks for the enterprise
 * domain), and `providerOAuthLogin` is blocking. Removing the channel would make
 * those logins hang until the user cancels.
 *
 * It lives HERE, beside the registry it resolves, instead of in modelAuthIpc.ts
 * (which no longer owns any login state). Registered by `registerModelAuthIpc`.
 */
export function registerAuthPromptAnswerIpc(): void {
  ipcMain.handle('modelAuth:answer', async (event, params: unknown): Promise<Result<{ ok: true }>> => {
    if (!isTrustedSenderForEvent(event, getMainWindow)) return failure('Untrusted sender')
    try {
      const a = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>
      const requestId = typeof a.requestId === 'string' ? a.requestId : ''
      const value = typeof a.value === 'string' ? a.value : ''
      if (!requestId) return failure('requestId required')
      const resolved = resolveAuthPrompt(requestId, value)
      if (!resolved) return failure('No pending prompt for this requestId')
      return success({ ok: true })
    } catch (err) {
      return failure(err instanceof Error ? err.message : String(err))
    }
  })
}

export function rejectAllPending(reason: string, providerId?: string): void {
  for (const [id, p] of pendingPrompts) {
    if (providerId !== undefined && p.providerId !== providerId) continue
    clearTimeout(p.timer)
    p.cleanup?.()
    p.reject(new Error(reason))
    pendingPrompts.delete(id)
  }
  if (providerId === undefined) pendingPrompts.clear()
}

// ── interaction factory ──

export function createAuthInteraction(
  signal: AbortSignal,
  providerId?: string,
  opts?: { openExternal?: boolean },
): AuthInteraction {
  return {
    signal,
    prompt: async (p: AuthPrompt): Promise<string> => {
      return new Promise<string>((resolve, reject) => {
        const requestId = registerPending(p, resolve, reject, [signal, p.signal], providerId)
        if (requestId === '') {
          return
        }
        const win = getMainWindow()
        if (win && !win.isDestroyed()) {
          const payload: Record<string, unknown> = {
            requestId,
            type: p.type,
            message: (p as { message?: string }).message,
            placeholder: (p as { placeholder?: string }).placeholder,
            options: (p as { options?: readonly { id: string; label: string; description?: string }[] }).options,
          }
          if (providerId) payload.providerId = providerId
          win.webContents.send('modelAuth:prompt', payload)
        }
      })
    },
    notify: (event: AuthEvent) => {
      const win = getMainWindow()
      if (!win || win.isDestroyed()) return
      if (event.type === 'device_code') {
        const e = event as { type: 'device_code'; userCode?: string; verificationUri?: string; code?: string; verificationUrl?: string }
        const userCode = e.userCode ?? e.code ?? ''
        const verificationUri = e.verificationUri ?? e.verificationUrl ?? ''
        if (opts?.openExternal !== false && verificationUri && assertOpenExternalUrl(verificationUri)) {
          void shell.openExternal(verificationUri)
        }
        const payload: Record<string, unknown> = {
          type: 'device_code',
          userCode,
          verificationUri,
          code: userCode,
          verificationUrl: verificationUri,
        }
        if (providerId) payload.providerId = providerId
        win.webContents.send('modelAuth:event', payload)
        return
      }
      if (event.type === 'auth_url') {
        const opened = assertOpenExternalUrl(event.url)
        if (opts?.openExternal !== false && opened) void shell.openExternal(event.url)
        if (opened) {
          const payload: Record<string, unknown> = { type: 'auth_url', url: event.url, opened: true }
          if (providerId) payload.providerId = providerId
          win.webContents.send('modelAuth:event', payload)
        } else {
          const payload: Record<string, unknown> = { type: 'info', message: 'Blocked unsafe login URL' }
          if (providerId) payload.providerId = providerId
          win.webContents.send('modelAuth:event', payload)
        }
        return
      }
      const payload: Record<string, unknown> = providerId ? { ...event, providerId } : event
      win.webContents.send('modelAuth:event', payload)
    },
  }
}

// ── login state (single in-flight login, cancellable) ──

let loginInProgress = false
let activeAbortController: AbortController | null = null
let activeProviderId: string | null = null

// ── binding ──

const PROVIDER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * May this caller drive OAuth for `providerId`?
 *  - `plugin_*`  → only its own (`plugin_<callerSlug>`), same rule as the key services.
 *  - builtin id → only when an ENABLED pack adopts it via `provider.json.providerId`.
 */
function oauthRefusal(providerId: string, callerSlug: string | undefined): string | null {
  if (!PROVIDER_ID_RE.test(providerId)) return 'providerId is not a valid provider id'
  const ownRefusal = pluginIdRefusal(providerId, callerSlug)
  if (ownRefusal) return ownRefusal
  if (providerId.startsWith('plugin_')) return null
  const root = tryModelAuthDataRoot()
  if (!root) return 'model auth data root not set'
  let adopted = false
  try {
    adopted = listEnabledPluginProviders(root).some((row) => row.provider.providerId === providerId)
  } catch {
    adopted = false
  }
  return adopted ? null : `provider '${providerId}' is not managed by an enabled provider pack`
}

function readProviderId(args: unknown): string {
  const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
  return str(a.providerId)
}

// ── host services ──

/** `providerOAuthLogin({ providerId })` — blocking, cancellable via providerOAuthCancel. */
export async function providerOAuthLogin(
  args: unknown,
  callerSlug?: string,
): Promise<Result<{ providerId: string }>> {
  const providerId = readProviderId(args)
  if (!providerId) return failure('providerId required')
  const refusal = oauthRefusal(providerId, callerSlug)
  if (refusal) return failure(refusal)
  if (loginInProgress) return failure('Login already in progress')

  loginInProgress = true
  const abortController = new AbortController()
  activeAbortController = abortController
  activeProviderId = providerId
  try {
    const runtime = await getModelAuthRuntime()
    await runtime.login(providerId, 'oauth', createAuthInteraction(abortController.signal, providerId))
    invalidateModelAuthRuntime()
    // Disk is the SoR — do not await a status rebuild (it refreshes every catalog).
    sendEvent({ type: 'login_done', providerId })
    broadcastProvidersChanged()
    return success({ providerId })
  } catch (err) {
    return failure(err instanceof Error ? err.message : String(err))
  } finally {
    loginInProgress = false
    activeAbortController = null
    activeProviderId = null
    // Only this login's prompts; another provider's prompt must survive.
    rejectAllPending('Login completed', providerId)
  }
}

/** `providerOAuthLogout({ providerId })` — rt.logout, drop the sealed credential, refresh. */
export async function providerOAuthLogout(
  args: unknown,
  callerSlug?: string,
): Promise<Result<{ providerId: string }>> {
  const providerId = readProviderId(args)
  if (!providerId) return failure('providerId required')
  const refusal = oauthRefusal(providerId, callerSlug)
  if (refusal) return failure(refusal)
  try {
    const runtime = await getModelAuthRuntime()
    const status = runtime.getProviderAuthStatus(providerId)
    if (status.source === 'environment') {
      return failure('Cannot logout environment-configured provider')
    }
    await runtime.logout(providerId)
    // Belt and braces: the sealed file is the SoR the runtimes read, so make
    // sure the entry is gone even if the provider had no logout path.
    try {
      const root = tryModelAuthDataRoot()
      if (root) await getCredentialStore(root).delete(providerId)
    } catch {
      /* already gone / store locked */
    }
    invalidateModelAuthRuntime()
    broadcastProvidersChanged()
    return success({ providerId })
  } catch (err) {
    return failure(err instanceof Error ? err.message : String(err))
  }
}

/** `providerOAuthCancel()` — abort the in-flight login (rejects every pending prompt). */
export async function providerOAuthCancel(): Promise<Result<{ cancelled: boolean }>> {
  try {
    if (!activeAbortController) return success({ cancelled: false })
    const providerId = activeProviderId ?? undefined
    activeAbortController.abort()
    activeAbortController = null
    activeProviderId = null
    loginInProgress = false
    rejectAllPending('Login cancelled', providerId)
    return success({ cancelled: true })
  } catch (err) {
    return failure(err instanceof Error ? err.message : String(err))
  }
}

/** The three names, for wiring checks. */
export const PROVIDER_OAUTH_HOST_SERVICE_NAMES = [
  'providerOAuthLogin',
  'providerOAuthLogout',
  'providerOAuthCancel',
] as const

