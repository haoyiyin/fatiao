/**
 * signIn.ts — the desktop half of the website sign-in: start the flow, receive
 * the `fatiao://` callback, spend the one-time code exactly once.
 *
 * Flow (backend contract: fatiaoai `services/desktopLink.ts`):
 *   1. renderer asks main to sign in → main generates a fresh RFC 7636 code
 *      verifier (`pkce.ts`), keeps it in an in-memory pending-flow registry, and
 *      opens
 *      `<accountBase>/api/auth/desktop/start?redirect=fatiao://auth/callback`
 *      `&code_challenge=<BASE64URL(SHA256(verifier))>&code_challenge_method=S256`
 *      in the OS browser via `shell.openExternal` (the RENDERER never constructs
 *      or opens an external URL, and never sees the verifier or the challenge).
 *   2. the user signs in on the website; the backend binds the stored challenge to
 *      a one-time `code` and the OS dispatches `fatiao://auth/callback?code=…` back
 *      to this app (open-url on macOS, second-instance argv on win/linux).
 *   3. `handleDesktopAuthCallback` parses (strict, pure — see desktopAuth.ts),
 *      claims the pending flow for that callback (no pending flow ⇒ drop, no
 *      network), claims the code once, and exchanges `{ code, codeVerifier }` at
 *      `/api/auth/exchange`. The verifier leaves the process ONLY in that POST
 *      body. The resulting tokens land in the sealed credential store, exactly as
 *      the old email login did: the renderer only ever sees `FatiaoAccountStatus`.
 *   4. the pending flow is cleared on success, on failure, on expiry (wall clock),
 *      on logout (`clearPendingSignIns`) and on app exit.
 *
 * What does NOT exist any more: an email/password channel. The desktop never
 * receives, validates or transmits a password.
 */
import { shell } from 'electron'
import {
  addDesktopAuthChallenge,
  buildDesktopAuthStartUrl,
  createCallbackGuard,
  isAllowedDesktopAuthStartUrl,
  parseDesktopAuthCallback,
} from './desktopAuth'
import { createPendingFlowStore } from './pkce'
import { ensureFatiaoAccountGateway, fatiaoAccountBaseUrl, tryFatiaoAccountClient } from './accountHost'
import type { FatiaoAccountStatus } from './account'

export type SignInResult =
  | { ok: true; value: { started: true } }
  | { ok: false; message: string; fatiaoCode?: string }

/** One ledger per process: a replayed OS event cannot spend the same code twice. */
const guard = createCallbackGuard()

/** One registry per process: the verifier lives here (and nowhere else) between clicks. */
const pendingFlows = createPendingFlowStore()

/**
 * Forget every in-flight sign-in — call on logout and on app exit so a verifier
 * cannot outlive the session it was minted for. Exported for accountIpc/index.
 */
export function clearPendingSignIns(): void {
  pendingFlows.clear()
}

/**
 * Open the website sign-in in the user's browser.
 *
 * The URL is built HERE from the configured account origin — never accepted from
 * the caller — and re-checked against the outbound allowlist before it reaches
 * the OS. `shell.openExternal` on a `fatiao://` URL would hand the OS an inbound
 * scheme; the allowlist makes that unrepresentable.
 *
 * The verifier is generated first and only its S256 challenge is added to the URL;
 * if the hand-off to the OS fails the flow is dropped immediately rather than left
 * to rot in the registry.
 */
export async function startDesktopSignIn(): Promise<SignInResult> {
  const client = tryFatiaoAccountClient()
  if (!client) return { ok: false, message: 'FatiaoAI account is unavailable', fatiaoCode: 'E_ACCOUNT_UNAVAILABLE' }
  const base = fatiaoAccountBaseUrl()
  const flow = pendingFlows.begin()
  const url = addDesktopAuthChallenge(buildDesktopAuthStartUrl(base), flow.challenge)
  if (!isAllowedDesktopAuthStartUrl(url, base)) {
    pendingFlows.drop(flow.state)
    return { ok: false, message: 'refusing to open an unexpected sign-in URL', fatiaoCode: 'E_ACCOUNT_BAD_URL' }
  }
  try {
    await shell.openExternal(url)
  } catch (err) {
    pendingFlows.drop(flow.state)
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
      fatiaoCode: 'E_ACCOUNT_OPEN_FAILED',
    }
  }
  return { ok: true, value: { started: true } }
}

export type CallbackOutcome =
  | { status: 'signed-in'; account: FatiaoAccountStatus }
  | { status: 'ignored'; reason: string }
  | { status: 'failed'; reason: string }

/**
 * Handle one inbound `fatiao://auth/callback?code=…`.
 *
 * Every rejection is a silent `ignored` — an unrecognised deep link must never
 * surface as an error dialog, and must never reach the network. That includes a
 * callback that no sign-in click is waiting for (`no-pending-flow`): without it we
 * would have no verifier, and the exchange would fail at the backend anyway.
 */
export async function handleDesktopAuthCallback(rawUrl: string): Promise<CallbackOutcome> {
  const parsed = parseDesktopAuthCallback(rawUrl)
  if (!parsed.ok) return { status: 'ignored', reason: parsed.reason }
  // Correlation first: claiming removes the flow, so every outcome below (including
  // an unavailable client or a refused exchange) has already cleared the verifier
  // this code was minted against.
  const flow = pendingFlows.claim(parsed.state)
  if (!flow) return { status: 'ignored', reason: 'no-pending-flow' }
  const client = tryFatiaoAccountClient()
  if (!client) return { status: 'failed', reason: 'E_ACCOUNT_UNAVAILABLE' }
  if (!guard.claim(parsed.code)) return { status: 'ignored', reason: 'code-already-spent' }
  try {
    const account = await client.loginWithCode(parsed.code, flow.verifier)
    await ensureFatiaoAccountGateway()
    return { status: 'signed-in', account }
  } catch (err) {
    // Prefer the backend's own code (`E_EXCHANGE_CODE_INVALID`, `E_PKCE_INVALID`, …)
    // over our internal one: it is what the UI copy and the report should name.
    const e = err as { backendCode?: unknown; code?: unknown } | null
    const code = typeof e?.backendCode === 'string' ? e.backendCode : typeof e?.code === 'string' ? e.code : undefined
    return {
      status: 'failed',
      reason: code ?? (err instanceof Error ? err.message : String(err)),
    }
  }
}
