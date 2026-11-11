/**
 * accountIpc.ts — the renderer's whole FatiaoAI account surface.
 *
 * Four invoke channels (trusted-sender-gated, Result-enveloped; login is also
 * zod-validated) plus one main → renderer push channel:
 *   status / login / logout / refresh  (invoke)
 *   changed                            (push)
 *
 * What deliberately does NOT exist: a token channel. This file returns only
 * `FatiaoAccountStatus`, whose type has no credential fields. The access token
 * stays inside the main process for the loopback gateway; the refresh token
 * stays inside the OS-encrypted credential store.
 *
 * Side effects on an account transition are collected in ONE place
 * (`afterAccountChange`): invalidate the model-auth runtime so
 * `plugin_fatiao-ai` re-registers against the gateway (or back to its shipped
 * local proxy on logout), notify the model picker, and recycle sandbox workers
 * so no warm worker keeps a stale provider URL. Login/logout themselves are
 * owned by fatiaoai/account.ts.
 */
import { ipcMain, type BrowserWindow } from 'electron'
import { z } from 'zod'
import { isTrustedSender } from '../ipcSender'
import { invalidateModelAuthRuntime } from '../agent/modelAuth'
import { notifyProvidersChanged } from '../agent/modelAuthIpc'
import { ensureFatiaoAccountGateway, initFatiaoAccountHost, tryFatiaoAccountClient } from './accountHost'
import type { FatiaoAccountStatus } from './account'

type Ok<T> = { ok: true; value: T }
type Err = { ok: false; message: string; fatiaoCode?: string }
type Result<T> = Ok<T> | Err

const success = <T>(value: T): Ok<T> => ({ ok: true, value })
const failure = (message: string, fatiaoCode?: string): Err => ({
  ok: false,
  message,
  ...(fatiaoCode ? { fatiaoCode } : {}),
})

const CH_STATUS = 'fatiaoai:account:status'
const CH_LOGIN = 'fatiaoai:account:login'
const CH_LOGOUT = 'fatiaoai:account:logout'
const CH_REFRESH = 'fatiaoai:account:refresh'
const CH_CHANGED = 'fatiaoai:account:changed'

const LoginSchema = z.object({
  email: z.string().trim().min(3).max(254),
  password: z.string().min(1).max(512),
})

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
function errorCode(err: unknown): string | undefined {
  const code = (err as { backendCode?: unknown; code?: unknown } | null)?.backendCode
  if (typeof code === 'string') return code
  const own = (err as { code?: unknown } | null)?.code
  return typeof own === 'string' ? own : undefined
}

/** Recycle warm sandbox workers so a stale provider URL cannot outlive an auth change. */
function recycleSandboxWorkers(reason: string): void {
  void (async () => {
    try {
      const workers = await import('../agent/sandbox/workerHost')
      workers.disposeAll(reason)
    } catch {
      /* sandbox seat unavailable — nothing to recycle */
    }
  })()
}

function afterAccountChange(status: FatiaoAccountStatus): void {
  try {
    invalidateModelAuthRuntime()
  } catch {
    /* no runtime yet */
  }
  notifyProvidersChanged()
  recycleSandboxWorkers('fatiaoai-account-changed')
}

export function registerFatiaoAccountIpc(getMainWindow: () => BrowserWindow | null): void {
  const trusted = (event: unknown): boolean => {
    const ev = event as { senderFrame?: unknown; sender?: unknown } | null
    const main = getMainWindow()
    return isTrustedSender(ev?.senderFrame ?? ev?.sender, main?.webContents)
  }

  // Push every account state machine transition (revocation during a gateway
  // request included) — the panel never polls for "did my session die".
  const client = tryFatiaoAccountClient()
  client?.onStatus((status) => {
    const win = getMainWindow()
    if (win && !win.isDestroyed()) win.webContents.send(CH_CHANGED, status)
  })

  ipcMain.handle(CH_STATUS, async (event): Promise<Result<FatiaoAccountStatus>> => {
    if (!trusted(event)) return failure('untrusted sender', 'E_UNTRUSTED_SENDER')
    const c = tryFatiaoAccountClient()
    if (!c) return failure('FatiaoAI account is unavailable', 'E_ACCOUNT_UNAVAILABLE')
    try {
      await initFatiaoAccountHost()
      return success(c.status())
    } catch (err) {
      return failure(errorMessage(err), errorCode(err))
    }
  })

  ipcMain.handle(CH_LOGIN, async (event, params: unknown): Promise<Result<FatiaoAccountStatus>> => {
    if (!trusted(event)) return failure('untrusted sender', 'E_UNTRUSTED_SENDER')
    const parsed = LoginSchema.safeParse(params)
    if (!parsed.success) return failure(parsed.error.issues.map((i) => i.message).join('; '))
    const c = tryFatiaoAccountClient()
    if (!c) return failure('FatiaoAI account is unavailable', 'E_ACCOUNT_UNAVAILABLE')
    try {
      const status = await c.login(parsed.data.email, parsed.data.password)
      await ensureFatiaoAccountGateway()
      afterAccountChange(status)
      return success(status)
    } catch (err) {
      // Login failures never change model auth or worker state.
      return failure(errorMessage(err), errorCode(err))
    }
  })

  ipcMain.handle(CH_LOGOUT, async (event): Promise<Result<FatiaoAccountStatus>> => {
    if (!trusted(event)) return failure('untrusted sender', 'E_UNTRUSTED_SENDER')
    const c = tryFatiaoAccountClient()
    if (!c) return failure('FatiaoAI account is unavailable', 'E_ACCOUNT_UNAVAILABLE')
    try {
      const status = await c.logout()
      afterAccountChange(status)
      return success(status)
    } catch (err) {
      return failure(errorMessage(err), errorCode(err))
    }
  })

  ipcMain.handle(CH_REFRESH, async (event): Promise<Result<FatiaoAccountStatus>> => {
    if (!trusted(event)) return failure('untrusted sender', 'E_UNTRUSTED_SENDER')
    const c = tryFatiaoAccountClient()
    if (!c) return failure('FatiaoAI account is unavailable', 'E_ACCOUNT_UNAVAILABLE')
    try {
      const before = c.status().state
      const status = await c.refresh()
      if (status.signedIn) await ensureFatiaoAccountGateway()
      // A rotation is not a provider change; only a revocation (signed-in →
      // revoked) needs the runtime/workers to fall back to local auth.
      if (before === 'signed-in' && status.state === 'revoked') {
        afterAccountChange(status)
      }
      return success(status)
    } catch (err) {
      return failure(errorMessage(err), errorCode(err))
    }
  })
}
