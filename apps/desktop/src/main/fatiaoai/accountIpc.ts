/**
 * accountIpc.ts — the renderer's whole FatiaoAI account surface.
 *
 * Four invoke channels (trusted-sender-gated, Result-enveloped) plus one
 * main → renderer push channel:
 *   status / signIn / logout / refresh   (invoke)
 *   changed                              (push)
 *
 * `signIn` takes NO parameters: it opens the website sign-in in the user's
 * browser (see fatiaoai/signIn.ts) and the session arrives later through the
 * `fatiao://auth/callback` deep link. There is deliberately no email/password
 * channel any more, and no token channel: this file returns only
 * `FatiaoAccountStatus`, whose type has no credential fields. The access token
 * stays inside the main process for the loopback gateway; the refresh token
 * stays inside the OS-encrypted credential store.
 *
 * Side effects on an account transition are collected in ONE place
 * (`afterAccountChange`): invalidate the model-auth runtime so
 * `plugin_fatiao-ai` re-registers against the gateway (or back to its shipped
 * local proxy on logout), notify the model picker, and recycle sandbox workers
 * so no warm worker keeps a stale provider URL.
 */
import { ipcMain, type BrowserWindow } from 'electron'
import { isTrustedSender } from '../ipcSender'
import { invalidateModelAuthRuntime } from '../agent/modelAuth'
import { notifyProvidersChanged } from '../agent/modelAuthIpc'
import { ensureFatiaoAccountGateway, initFatiaoAccountHost, tryFatiaoAccountClient } from './accountHost'
import { clearPendingSignIns, handleDesktopAuthCallback, startDesktopSignIn } from './signIn'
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
const CH_SIGN_IN = 'fatiaoai:account:sign-in'
const CH_LOGOUT = 'fatiaoai:account:logout'
const CH_REFRESH = 'fatiaoai:account:refresh'
const CH_CHANGED = 'fatiaoai:account:changed'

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

/** Set when the IPC is registered, so the deep-link path can reach the window. */
let mainWindowRef: (() => BrowserWindow | null) | undefined

function pushAccountState(payload: unknown): void {
  const win = mainWindowRef?.()
  if (win && !win.isDestroyed()) win.webContents.send(CH_CHANGED, payload)
}

/**
 * The one place an account transition touches the rest of the app. Exported
 * because the `fatiao://` deep link completes the sign-in OUTSIDE this file
 * (index.ts wires open-url / second-instance) and must run the same effects.
 */
export function afterAccountChange(_status: FatiaoAccountStatus): void {
  try {
    invalidateModelAuthRuntime()
  } catch {
    /* no runtime yet */
  }
  notifyProvidersChanged()
  recycleSandboxWorkers('fatiaoai-account-changed')
}

export function registerFatiaoAccountIpc(getMainWindow: () => BrowserWindow | null): void {
  mainWindowRef = getMainWindow
  const trusted = (event: unknown): boolean => {
    const ev = event as { senderFrame?: unknown; sender?: unknown } | null
    const main = getMainWindow()
    return isTrustedSender(ev?.senderFrame ?? ev?.sender, main?.webContents)
  }

  // Push every account state machine transition (revocation during a gateway
  // request included) — the model page never polls for "did my session die".
  const client = tryFatiaoAccountClient()
  client?.onStatus((status) => pushAccountState(status))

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

  // Opens the website sign-in in the browser. Nothing else happens here: the
  // session arrives through the `fatiao://` callback, which pushes `changed`.
  ipcMain.handle(CH_SIGN_IN, async (event): Promise<Result<{ started: true }>> => {
    if (!trusted(event)) return failure('untrusted sender', 'E_UNTRUSTED_SENDER')
    const result = await startDesktopSignIn()
    if (!result.ok) return failure(result.message, result.fatiaoCode)
    return success(result.value)
  })

  ipcMain.handle(CH_LOGOUT, async (event): Promise<Result<FatiaoAccountStatus>> => {
    if (!trusted(event)) return failure('untrusted sender', 'E_UNTRUSTED_SENDER')
    const c = tryFatiaoAccountClient()
    if (!c) return failure('FatiaoAI account is unavailable', 'E_ACCOUNT_UNAVAILABLE')
    try {
      // A sign-in the user abandoned by logging out must not keep a verifier
      // alive: clear the pending flows BEFORE the session changes, so a callback
      // that lands during the logout round-trip finds nothing to exchange.
      clearPendingSignIns()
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

/**
 * Complete a sign-in from a `fatiao://auth/callback` deep link.
 *
 * Called from index.ts for every dispatch route (open-url on macOS, the argv of
 * a second instance, and the argv of a cold start). Runs the same side effects
 * as an IPC-driven transition, so the model picker and sandbox workers agree
 * with the account no matter how the session arrived.
 */
export async function completeDesktopSignIn(rawUrl: string): Promise<void> {
  const outcome = await handleDesktopAuthCallback(rawUrl)
  if (outcome.status === 'signed-in') {
    afterAccountChange(outcome.account)
    return
  }
  // A rejected link needs no UI. A link we ACCEPTED but could not exchange does:
  // without this push the renderer's "waiting for your browser" button never
  // clears, because no status transition ever happens. `failed` is the only
  // field here, and it carries a code — never a URL, never a code value.
  if (outcome.status === 'failed') pushAccountState({ state: 'signed-out', signedIn: false, failed: outcome.reason })
}
