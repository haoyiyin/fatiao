/**
 * modelAuthInteraction — host OAuth prompt/event interaction.
 *
 * `oauth/ipc.ts` uses `createAuthInteraction` for subscription-account logins;
 * it reuses the `modelAuth:event` / `modelAuth:prompt` window channels and the
 * `modelAuth:answer` prompt-answer channel. This file owns only that shared
 * interaction and pending-prompt registry.
 */
import { ipcMain, shell, type BrowserWindow } from 'electron'
import { randomUUID } from 'crypto'
import type { AuthInteraction, AuthPrompt, AuthEvent } from '@earendil-works/pi-ai'
import { assertOpenExternalUrl } from './modelAuth'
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
 * Subscription-account OAuth flows prompt (method / enterprise domain); this
 * channel resolves those pending prompts so a blocking login can finish.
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
