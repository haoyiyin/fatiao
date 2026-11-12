/**
 * desktopAuth.ts — the `fatiao://` sign-in link: URL shapes + the callback guard.
 *
 * WHY THIS FILE IS PURE
 * The three things that can go wrong here are all decidable without Electron:
 *   · the START url we hand to the OS browser must be an https origin we already
 *     trust (the account base URL) and nothing else — a renderer-supplied URL is
 *     never opened (`isAllowedDesktopAuthStartUrl`);
 *   · the CALLBACK we accept must be exactly `fatiao://auth/callback` carrying
 *     exactly one `code` (plus the backend's optional `state`) and no token-like
 *     parameter at all — anything else is a silent drop, never a "best effort"
 *     (`parseDesktopAuthCallback`);
 *   · a code is spent ONCE (`createCallbackGuard`) — the backend also deletes the
 *     row, but a replayed OS event (second-instance fires again, open-url fires
 *     after a focus change) must not turn a stale code into a failed sign-in.
 *
 * The backend contract these shapes bind to is `services/desktopLink.ts`:
 *   GET  <base>/api/auth/desktop/start?redirect=fatiao://auth/callback
 *        &code_challenge=<BASE64URL(SHA256(verifier))>&code_challenge_method=S256
 *   →    browser sign-in → `fatiao://auth/callback?code=<one-time>` (the shipped
 *        backend sends no state; a callback that carries one must match a pending
 *        flow)
 *   POST <base>/api/auth/exchange { code, codeVerifier }  → the normal session bundle
 *
 * PKCE (RFC 7636): the verifier is generated in main (`pkce.ts`) and never leaves it;
 * only the S256 challenge rides the start URL (see `addDesktopAuthChallenge`).
 *
 * Nothing here imports electron — or anything else — so `desktopAuth.selfcheck.mjs`
 * drives it with plain node.
 */

/** RFC 7636 §4.2: SHA256 is 32 bytes ⇒ exactly 43 base64url chars, no padding. */
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/

/** Is `value` a well-shaped S256 `code_challenge`? (Duplicated from pkce.ts on
 *  purpose: this file stays import-free so the plain-node selfcheck can load it.) */
function isCodeChallenge(value: unknown): value is string {
  return typeof value === 'string' && PKCE_CHALLENGE_RE.test(value)
}

/** The registered custom scheme. Must equal `DESKTOP_AUTH_REDIRECT`'s scheme. */
export const DESKTOP_AUTH_SCHEME = 'fatiao'

/** `fatiao://auth/callback` — the ONE callback this app accepts. */
export const DESKTOP_AUTH_CALLBACK = 'fatiao://auth/callback'

/** Path of the backend's desktop start endpoint (appended to the account origin). */
export const DESKTOP_AUTH_START_PATH = '/api/auth/desktop/start'

/** Parameter names the callback may carry. Anything else ⇒ rejected. */
export const DESKTOP_AUTH_CALLBACK_PARAMS = ['code', 'state'] as const

/** One-time codes are opaque tokens; bound them so a junk URL cannot get far. */
export const DESKTOP_AUTH_CODE_MIN = 10
export const DESKTOP_AUTH_CODE_MAX = 512

export type DesktopAuthCallback =
  | { ok: true; code: string; state?: string }
  | { ok: false; reason: DesktopAuthReject }

export type DesktopAuthReject =
  | 'not-a-url'
  | 'wrong-scheme'
  | 'wrong-host'
  | 'wrong-path'
  | 'credentials-in-url'
  | 'query-or-fragment'
  | 'unknown-parameter'
  | 'token-parameter'
  | 'missing-code'
  | 'duplicate-code'
  | 'duplicate-state'
  | 'code-out-of-range'

/** Build the URL the OS browser is sent to (start of the flow). */
export function buildDesktopAuthStartUrl(accountBaseUrl: string): string {
  const base = accountBaseUrl.replace(/\/+$/, '')
  return `${base}${DESKTOP_AUTH_START_PATH}?redirect=${encodeURIComponent(DESKTOP_AUTH_CALLBACK)}`
}

/**
 * Append the PKCE parameters to a start URL: exactly one `code_challenge` and one
 * `code_challenge_method=S256`. Built through `URL` here (never by string
 * concatenation at the call site) so an existing query cannot swallow or duplicate
 * our parameters.
 */
export function addDesktopAuthChallenge(startUrl: string, challenge: string): string {
  const u = new URL(startUrl)
  u.searchParams.set('code_challenge', challenge)
  u.searchParams.set('code_challenge_method', 'S256')
  return u.toString()
}

/**
 * Outbound allowlist: https (or loopback http in dev) on the SAME origin as the
 * account base URL, at exactly the start path. The renderer never supplies this
 * URL — this is the belt to that suspenders.
 */
export function isAllowedDesktopAuthStartUrl(url: string, accountBaseUrl: string): boolean {
  let u: URL
  let base: URL
  try {
    u = new URL(url)
    base = new URL(accountBaseUrl)
  } catch {
    return false
  }
  if (u.username || u.password) return false
  const loopback = u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]')
  if (u.protocol !== 'https:' && !loopback) return false
  if (u.origin !== base.origin) return false
  if (u.pathname !== DESKTOP_AUTH_START_PATH) return false
  const redirect = u.searchParams.get('redirect')
  if (redirect !== DESKTOP_AUTH_CALLBACK) return false
  if (u.searchParams.getAll('redirect').length !== 1) return false
  // The same belt for PKCE: EXACTLY one challenge and one S256 method. An outbound
  // start URL without PKCE would make the backend mint a code we cannot prove, and
  // a duplicated pair is a caller trying to smuggle a second challenge past us.
  const challenges = u.searchParams.getAll('code_challenge')
  if (challenges.length !== 1 || !isCodeChallenge(challenges[0])) return false
  const methods = u.searchParams.getAll('code_challenge_method')
  if (methods.length !== 1 || methods[0] !== 'S256') return false
  return true
}

/** Parameters whose presence in the callback is an automatic rejection. */
const TOKEN_SHAPED = /token|secret|credential|password|key$/i

/**
 * Parse an inbound `fatiao://auth/callback?code=…[&state=…]`.
 *
 * Deliberately strict: an unexpected parameter is a rejection, not a shrug —
 * the backend is specified to append `code` (and `state`) and nothing else, so
 * anything extra is either a bug upstream or an attempt to smuggle a credential
 * through the one place that crosses a trust boundary.
 */
export function parseDesktopAuthCallback(raw: unknown): DesktopAuthCallback {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 4096) return { ok: false, reason: 'not-a-url' }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return { ok: false, reason: 'not-a-url' }
  }
  if (url.protocol !== `${DESKTOP_AUTH_SCHEME}:`) return { ok: false, reason: 'wrong-scheme' }
  if (url.username || url.password) return { ok: false, reason: 'credentials-in-url' }
  // `fatiao://auth/callback` → host `auth`, pathname `/callback`. Some platforms
  // lowercase the host before dispatch, so compare case-insensitively.
  if (url.hostname.toLowerCase() !== 'auth') return { ok: false, reason: 'wrong-host' }
  if (url.pathname !== '/callback') return { ok: false, reason: 'wrong-path' }
  if (url.hash) return { ok: false, reason: 'query-or-fragment' }

  const allowed = new Set<string>(DESKTOP_AUTH_CALLBACK_PARAMS)
  for (const key of url.searchParams.keys()) {
    // A token-shaped parameter is called out separately: it is the one case a
    // reviewer must never "fix" by widening the allowlist.
    if (!allowed.has(key)) return { ok: false, reason: TOKEN_SHAPED.test(key) ? 'token-parameter' : 'unknown-parameter' }
  }
  const codes = url.searchParams.getAll('code')
  if (codes.length === 0) return { ok: false, reason: 'missing-code' }
  if (codes.length > 1) return { ok: false, reason: 'duplicate-code' }
  const code = codes[0]
  if (typeof code !== 'string' || code.length < DESKTOP_AUTH_CODE_MIN || code.length > DESKTOP_AUTH_CODE_MAX) {
    return { ok: false, reason: 'code-out-of-range' }
  }
  if (!/^[A-Za-z0-9._~-]+$/.test(code)) return { ok: false, reason: 'code-out-of-range' }
  const states = url.searchParams.getAll('state')
  if (states.length > 1) return { ok: false, reason: 'duplicate-state' }
  const state = states[0]
  return { ok: true, code, ...(state ? { state } : {}) }
}

export type CallbackGuard = {
  /** `true` the first time this code is seen (the caller may spend it). */
  claim: (code: string) => boolean
}

/**
 * Single-use ledger for exchange codes, bounded so a hostile stream of distinct
 * codes cannot grow memory without limit. Expiry is wall-clock, not a timer.
 */
export function createCallbackGuard(
  now: () => number = () => Date.now(),
  ttlMs = 10 * 60_000,
  maxEntries = 64,
): CallbackGuard {
  const seen = new Map<string, number>()
  return {
    claim(code: string): boolean {
      const t = now()
      for (const [key, at] of seen) if (t - at > ttlMs) seen.delete(key)
      if (seen.has(code)) return false
      if (seen.size >= maxEntries) {
        const oldest = seen.keys().next()
        if (!oldest.done) seen.delete(oldest.value)
      }
      seen.set(code, t)
      return true
    },
  }
}
