/**
 * MiniMax OAuth adapter — id: 'minimax-oauth'.
 *
 * RFC 8628 device authorization grant with PKCE (S256) against MiniMax's
 * dual-region accounts, using MiniMax CLI's official public client_id.
 *
 * Invariants:
 *  - Credentials live only under `minimax-oauth`; the user's `minimax` /
 *    `minimax-cn` API keys are never read, written or deleted.
 *  - Tokens never leave the main process; error messages are sanitized.
 *  - A `resource_url` from the token endpoint is accepted only when its origin
 *    is an allowlisted MiniMax API origin (SSRF guard), for both the stored
 *    credential and the forwarded request base.
 *  - A healthy 2xx passive response never replaces the active quota snapshot.
 *  - Outbound requests carry `redirect: 'error'`: the Bearer token is never
 *    replayed to a redirect target on another origin.
 *  - `readQuota` is always bounded (10s timeout OR `ctx.signal`), so a stalled
 *    quota endpoint can never pin `quotaService`'s `inFlight` map forever.
 */

import { createHash, randomBytes } from 'node:crypto'
import type { Credential } from '@earendil-works/pi-ai'
import { OAuthCredentialExpiredError, sanitizeOAuthError } from '../types.js'
import type {
  FatiaoCredentialStore,
  OAuthAdapterContext,
  OAuthForwardContext,
  OAuthForwardRequest,
  OAuthLoginContext,
  OAuthModelDef,
  OAuthStoredCredential,
  OAuthSubscriptionAdapter,
  QuotaSnapshot,
} from '../types.js'
import { getOAuthCredentialStore } from '../storeRef.js'
import { parseMiniMaxQuotaResponse } from './minimaxUsage.js'
import { markFallbackModelList, OAUTH_LIST_MODELS_TIMEOUT_MS } from './shared.js'
import { singleFlightRefresh } from './shared'

export type MiniMaxRegion = 'cn' | 'global'

const MINIMAX_CLIENT_ID = '659cf4c1-615c-45f6-a5f6-4bf15eb476e5'
const MINIMAX_SCOPES = 'openid profile coding_plan'
const MINIMAX_DEVICE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code'
const REFRESH_BUFFER_MS = 5 * 60 * 1000
const REFRESH_TIMEOUT_MS = 10_000
const QUOTA_TIMEOUT_MS = 10_000
export const MINIMAX_DEFAULT_CLIENT_VERSION = '1.0.0'

let _minimaxClientVersion = MINIMAX_DEFAULT_CLIENT_VERSION

export function setMiniMaxClientVersion(version: string): void {
  if (typeof version !== 'string') throw new Error('MiniMax client version must be a string')
  const trimmed = version.trim()
  if (!trimmed) throw new Error('MiniMax client version must not be empty')
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) throw new Error('MiniMax client version must not contain whitespace or control characters')
  _minimaxClientVersion = trimmed
}

export function getMiniMaxClientVersion(): string {
  return _minimaxClientVersion
}

function minimaxUserAgent(): string {
  return `mmx-cli/${getMiniMaxClientVersion()}`
}

const REGIONS: readonly MiniMaxRegion[] = ['cn', 'global']

const OAUTH_HOSTS: Record<MiniMaxRegion, string> = {
  cn: 'https://account.minimaxi.com',
  global: 'https://account.minimax.io',
}

const API_HOSTS: Record<MiniMaxRegion, string> = {
  cn: 'https://api.minimaxi.com',
  global: 'https://api.minimax.io',
}

const USAGE_URLS: Record<MiniMaxRegion, string> = {
  cn: 'https://platform.minimaxi.com/user-center/payment/token-plan',
  global: 'https://platform.minimax.io/user-center/payment/token-plan',
}

const DEFAULT_ALLOWED_RESOURCE_ORIGINS: readonly string[] = [
  'https://api.minimax.io',
  'https://api.minimaxi.com',
  'https://api.minimax.cn',
]

export interface MiniMaxOAuthOptions {
  fetchFn?: typeof globalThis.fetch
  credentialStore?: FatiaoCredentialStore
  oauthHosts?: Partial<Record<MiniMaxRegion, string>>
  apiHosts?: Partial<Record<MiniMaxRegion, string>>
  clientId?: string
  allowedResourceOrigins?: string[]
  sleepFn?: (signal: AbortSignal, ms: number) => Promise<void>
}

function planForRegion(region: MiniMaxRegion): string {
  return region === 'cn' ? 'MiniMax Token Plan · CN' : 'MiniMax Token Plan · Global'
}

function resolveCredentialRegion(cred: OAuthStoredCredential): MiniMaxRegion {
  const raw = cred.region ?? cred.extra?.region
  return raw === 'global' ? 'global' : 'cn'
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === '::1' || hostname === 'localhost'
}

/**
 * Expiry normalization: absolute Unix ms, absolute Unix seconds or relative
 * seconds are all accepted; anything unusable falls back to `nowMs + fallback`.
 */
function normalizeExpiryMs(raw: unknown, nowMs: number, fallbackMs = 3_600_000): number {
  const value =
    typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw.trim()) : NaN
  if (Number.isFinite(value) && value > 0) {
    if (value >= 1_000_000_000_000) return value
    if (value >= 1_000_000_000) return value * 1000
    return nowMs + value * 1000
  }
  return nowMs + fallbackMs
}

/** MiniMax returns the poll interval as ms (`3000`); tolerate seconds too. */
function normalizePollIntervalMs(raw: unknown): number {
  const value =
    typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw.trim()) : NaN
  if (Number.isFinite(value) && value > 0) {
    const ms = value >= 1000 ? value : value * 1000
    return Math.min(30_000, Math.max(1000, ms))
  }
  return 3000
}

function abortAwareSleep(signal: AbortSignal, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('Login cancelled'))
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('Login cancelled'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** MiniMax registrable domains that are allowed to host the device-flow page. */
const MINIMAX_TRUSTED_DOMAINS: readonly string[] = ['minimaxi.com', 'minimax.io']

/**
 * True only for `minimaxi.com` / `minimax.io` and their subdomains.
 * `evil-minimax.io` and `minimax.io.evil.com` are therefore rejected: the suffix
 * check is label-bound (leading dot) and the bare label must match exactly.
 */
function isTrustedMiniMaxHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  for (const domain of MINIMAX_TRUSTED_DOMAINS) {
    if (host === domain || host.endsWith(`.${domain}`)) return true
  }
  return false
}

/** Parse a configured OAuth origin; malformed config yields `undefined`. */
function safeOrigin(raw?: string): string | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  try {
    return new URL(raw.trim()).origin
  } catch {
    return undefined
  }
}

/**
 * Validate a device-flow verification URI (origin-pinning, same standard as
 * `grok.ts#isTrustedGrokVerificationUri`):
 *  - the exact configured OAuth origin is always trusted, which keeps local
 *    `http://127.0.0.1:<port>` / `http://localhost:<port>` test servers working;
 *  - otherwise — when the configured origin is an https MiniMax host, or when
 *    no origin is configured — ONLY `https:` on `minimaxi.com` / `*.minimaxi.com`
 *    / `minimax.io` / `*.minimax.io` is accepted;
 *  - http downgrade on a non-loopback host, lookalike domains, third-party
 *    hosts, embedded credentials and fragments are rejected.
 */
function normalizeVerificationUri(raw: unknown, oauthOrigin?: string): string {
  if (typeof raw !== 'string' || raw.trim() === '') throw new Error('Missing verification URI')
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    throw new Error('Invalid verification URI')
  }
  if (url.username !== '' || url.password !== '') throw new Error('Invalid verification URI')
  if (url.hash !== '') throw new Error('Invalid verification URI')
  const httpsOk = url.protocol === 'https:'
  const loopbackHttpOk = url.protocol === 'http:' && isLoopbackHost(url.hostname)
  if (!httpsOk && !loopbackHttpOk) throw new Error('Invalid verification URI')

  const configuredOrigin = safeOrigin(oauthOrigin)
  if (configuredOrigin !== undefined && url.origin === configuredOrigin) return url.toString()

  // The MiniMax-host branch is only reachable when the configured origin itself
  // is an https MiniMax host (or when no origin is configured at all).
  const configuredHostTrusted =
    configuredOrigin === undefined ||
    (() => {
      try {
        const originUrl = new URL(configuredOrigin)
        return originUrl.protocol === 'https:' && isTrustedMiniMaxHost(originUrl.hostname)
      } catch {
        return false
      }
    })()
  if (!configuredHostTrusted) throw new Error('Invalid verification URI')
  if (!httpsOk) throw new Error('Invalid verification URI')
  if (!isTrustedMiniMaxHost(url.hostname)) throw new Error('Invalid verification URI')
  return url.toString()
}

/** Ensure the API base has MiniMax's `/anthropic` prefix exactly once. */
function ensureAnthropicBase(base: string): string {
  let url: URL
  try {
    url = new URL(base)
  } catch {
    return base
  }
  let path = url.pathname.replace(/\/+$/, '')
  if (path === '') path = '/anthropic'
  return `${url.origin}${path}`
}

function joinRequestPath(base: string, path: string, search: string): string {
  const rel = path.startsWith('/') ? path : `/${path}`
  const startsWithV1 = rel === '/v1' || rel.startsWith('/v1/')
  let target: string
  if (base.endsWith('/v1')) {
    target = startsWithV1 ? `${base}${rel.slice(3)}` : `${base}${rel}`
  } else {
    target = startsWithV1 ? `${base}${rel}` : `${base}/v1${rel}`
  }
  return `${target}${search ?? ''}`
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

async function readJsonRecord(res: Response): Promise<Record<string, unknown>> {
  const parsed = await res.json().catch(() => undefined)
  return asRecord(parsed)
}

/**
 * MiniMax OAuth uses `anthropic-messages`; identity entries let all seven
 * positive levels resolve while pi-ai's legacy budget path clamps xhigh/max to
 * the high thinking budget (no unsupported effort value is sent upstream).
 */
export const MINIMAX_THINKING_LEVEL_MAP = Object.freeze({
  minimal: 'minimal',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
} as const)

export const MINIMAX_FALLBACK_MODELS: readonly OAuthModelDef[] = [
  { id: 'MiniMax-M4', name: 'MiniMax M4', api: 'anthropic-messages', reasoning: true, thinkingLevelMap: { ...MINIMAX_THINKING_LEVEL_MAP }, input: ['text', 'image'], contextWindow: 1_000_000, maxTokens: 128_000 },
  { id: 'MiniMax-M3.1-Flash', name: 'MiniMax M3.1 Flash', api: 'anthropic-messages', reasoning: true, thinkingLevelMap: { ...MINIMAX_THINKING_LEVEL_MAP }, input: ['text', 'image'], contextWindow: 1_000_000, maxTokens: 128_000 },
  { id: 'MiniMax-M3', name: 'MiniMax M3', api: 'anthropic-messages', reasoning: true, thinkingLevelMap: { ...MINIMAX_THINKING_LEVEL_MAP }, input: ['text', 'image'], contextWindow: 1_000_000, maxTokens: 128_000 },
  { id: 'MiniMax-M2.7', name: 'MiniMax M2.7', api: 'anthropic-messages', reasoning: true, thinkingLevelMap: { ...MINIMAX_THINKING_LEVEL_MAP }, input: ['text'], contextWindow: 204_800, maxTokens: 128_000 },
  { id: 'MiniMax-M2.7-highspeed', name: 'MiniMax M2.7 Highspeed', api: 'anthropic-messages', reasoning: true, thinkingLevelMap: { ...MINIMAX_THINKING_LEVEL_MAP }, input: ['text'], contextWindow: 204_800, maxTokens: 128_000 },
]

function positiveInt(...vals: unknown[]): number | undefined {
  for (const v of vals) {
    if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) return v
    if (typeof v === 'string' && v.trim() !== '') { const n = Number(v); if (Number.isSafeInteger(n) && n > 0) return n }
  }
  return undefined
}

export function createMiniMaxOAuthAdapter(opts?: MiniMaxOAuthOptions): OAuthSubscriptionAdapter {
  const resolveFetchFn = (): typeof globalThis.fetch => opts?.fetchFn ?? ((url, init) => globalThis.fetch(url, init))
  // Back-compat local binding refreshed below via resolveFetchFn() at each call site.
  const fetchFn: typeof globalThis.fetch = ((url: any, init: any) => resolveFetchFn()(url, init)) as typeof globalThis.fetch
  const clientId = opts?.clientId ?? MINIMAX_CLIENT_ID
  const sleepFn = opts?.sleepFn ?? abortAwareSleep

  const oauthHostFor = (region: MiniMaxRegion): string => opts?.oauthHosts?.[region] ?? OAUTH_HOSTS[region]
  const apiHostFor = (region: MiniMaxRegion): string => opts?.apiHosts?.[region] ?? API_HOSTS[region]

  const allowedResourceOrigins = (): string[] => {
    const origins = new Set<string>(DEFAULT_ALLOWED_RESOURCE_ORIGINS)
    for (const raw of opts?.allowedResourceOrigins ?? []) {
      try {
        origins.add(new URL(raw).origin)
      } catch {
        /* ignore malformed allowlist entries */
      }
    }
    for (const region of REGIONS) {
      try {
        origins.add(new URL(apiHostFor(region)).origin)
      } catch {
        /* ignore malformed configured hosts */
      }
    }
    return [...origins]
  }

  /** SSRF guard for token-endpoint `resource_url`: allowlisted origin only. */
  const normalizeResourceUrl = (raw: unknown): string | undefined => {
    if (typeof raw !== 'string') return undefined
    const trimmed = raw.trim()
    if (trimmed === '') return undefined
    let url: URL
    try {
      url = new URL(trimmed)
    } catch {
      return undefined
    }
    if (url.username !== '' || url.password !== '') return undefined
    if (url.hash !== '') return undefined
    const httpsOk = url.protocol === 'https:'
    const loopbackHttpOk = url.protocol === 'http:' && isLoopbackHost(url.hostname)
    if (!httpsOk && !loopbackHttpOk) return undefined
    if (!allowedResourceOrigins().includes(url.origin)) return undefined
    const path = url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, '')
    return `${url.origin}${path}`
  }

  const resolveApiBase = (cred: OAuthStoredCredential, region: MiniMaxRegion): string => {
    const resourceUrl = normalizeResourceUrl(cred.extra?.resourceUrl)
    return ensureAnthropicBase(resourceUrl ?? apiHostFor(region))
  }

  const resolveStore = (): FatiaoCredentialStore => {
    const store = opts?.credentialStore ?? getOAuthCredentialStore()
    if (!store) throw new Error('OAuth credential store not available')
    return store
  }

  async function refreshCredential(
    ctx: OAuthAdapterContext,
    cred: OAuthStoredCredential,
  ): Promise<OAuthStoredCredential> {
    if (!cred.refresh) throw new OAuthCredentialExpiredError('No refresh token available for MiniMax')
    const store = resolveStore()
    const region = resolveCredentialRegion(cred)

    const signals: AbortSignal[] = [AbortSignal.timeout(REFRESH_TIMEOUT_MS)]
    if (ctx.signal) signals.push(ctx.signal)
    const signal = signals.length === 1 ? signals[0]! : AbortSignal.any(signals)

    const res = await fetchFn(`${oauthHostFor(region)}/oauth2/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: cred.refresh,
        client_id: clientId,
      }).toString(),
      signal,
    })

    const body = await readJsonRecord(res)
    const baseStatusCode = asFiniteNumber(asRecord(body.base_resp).status_code)
    const rejected =
      res.status === 400 ||
      res.status === 401 ||
      res.status === 403 ||
      body.status === 'error' ||
      body.error !== undefined ||
      (baseStatusCode !== undefined && baseStatusCode !== 0)
    if (rejected) {
      throw new OAuthCredentialExpiredError(
        sanitizeOAuthError(`MiniMax token refresh rejected (${res.status})`),
      )
    }
    if (!res.ok) throw new Error(sanitizeOAuthError(`MiniMax token refresh failed: ${res.status}`))

    const access = asString(body.access_token)
    if (!access) throw new OAuthCredentialExpiredError('MiniMax refresh returned no access token')

    const nowMs = Date.now()
    const expires = normalizeExpiryMs(body.expired_in ?? body.expires_in, nowMs, 3_600_000)
    const refresh = asString(body.refresh_token) ?? cred.refresh
    const nextResourceUrl =
      body.resource_url !== undefined
        ? (normalizeResourceUrl(body.resource_url) ?? normalizeResourceUrl(cred.extra?.resourceUrl))
        : normalizeResourceUrl(cred.extra?.resourceUrl)

    const extra: Record<string, unknown> = { ...(cred.extra ?? {}), region }
    if (nextResourceUrl) extra.resourceUrl = nextResourceUrl
    else delete extra.resourceUrl

    const updated: OAuthStoredCredential = {
      ...cred,
      access,
      refresh,
      expires,
      region,
      plan: cred.plan ?? planForRegion(region),
      extra,
    }
    let saved: OAuthStoredCredential | undefined
    await store.modify('minimax-oauth', async (current) => {
      if (!current || current.type !== 'oauth') return current
      const base = current as OAuthStoredCredential
      const next = {
        ...base,
        ...updated,
        extra: { ...(base.extra ?? {}), ...extra },
      }
      saved = next
      return next as unknown as Credential
    })
    if (!saved) throw new OAuthCredentialExpiredError('MiniMax account signed out')
    return saved
  }

  const adapter: OAuthSubscriptionAdapter = {
    id: 'minimax-oauth',
    displayName: 'MiniMax',
    authKinds: ['device_code'] as const,
    quotaSupport: 'active' as const,
    usageUrl: USAGE_URLS.global,
    // Same official token-plan subscription page used by the MiniMax adapter
    subscribeUrl: 'https://platform.minimax.io/user-center/payment/token-plan',
    defaultApi: 'anthropic-messages',

    async login(ctx: OAuthLoginContext): Promise<void> {
      const store = resolveStore()

      let region: MiniMaxRegion
      if (ctx.region === 'cn' || ctx.region === 'global') {
        region = ctx.region
      } else {
        const answer = await ctx.prompt({
          type: 'select',
          message: 'Select MiniMax region:',
          options: [
            { id: 'cn', label: 'Mainland China (minimaxi.com)', description: 'CN account' },
            { id: 'global', label: 'Global (minimax.io)', description: 'International account' },
          ],
          signal: ctx.signal,
        })
        region = answer === 'global' ? 'global' : 'cn'
      }

      const oauthHost = oauthHostFor(region)
      const codeVerifier = randomBytes(32).toString('base64url')
      const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url')
      const state = randomBytes(16).toString('base64url')

      ctx.notify({ type: 'info', message: 'Requesting device authorization...' })

      const buildRequestSignal = (parent?: AbortSignal): AbortSignal => {
        const timeoutSignal = AbortSignal.timeout(15_000)
        return parent ? AbortSignal.any([timeoutSignal, parent]) : timeoutSignal
      }

      const deviceRes = await fetchFn(`${oauthHost}/oauth2/device/code`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: new URLSearchParams({
          client_id: clientId,
          scope: MINIMAX_SCOPES,
          code_challenge: codeChallenge,
          code_challenge_method: 'S256',
          state,
        }).toString(),
        signal: buildRequestSignal(ctx.signal),
        redirect: 'error',
      })

      if (!deviceRes.ok) {
        throw new Error(sanitizeOAuthError(`MiniMax device authorization failed: ${deviceRes.status}`))
      }
      const device = await readJsonRecord(deviceRes)
      if (Object.keys(device).length === 0) throw new Error('Invalid device authorization response')
      if (device.state !== state) throw new Error('MiniMax device authorization state mismatch')

      const userCode = asString(device.user_code)?.trim()
      if (!userCode) throw new Error('Missing user code in device authorization response')
      const verificationUri = normalizeVerificationUri(
        device.verification_uri_complete ?? device.verification_uri,
        safeOrigin(oauthHost),
      )

      const deadlineMs = normalizeExpiryMs(device.expired_in ?? device.expires_in, Date.now(), 600_000)
      const expiresInSec = Math.max(1, Math.round((deadlineMs - Date.now()) / 1000))
      let intervalMs = normalizePollIntervalMs(device.interval)

      ctx.notify({ type: 'device_code', userCode, verificationUri, expiresIn: expiresInSec })
      try {
        await ctx.openExternal?.(verificationUri)
      } catch {
        /* opening the browser is best-effort; the code is already on screen */
      }

      const MAX_CONSECUTIVE_TRANSIENT_FAILURES = 5
      let consecutiveTransientFailures = 0
      while (Date.now() < deadlineMs) {
        if (ctx.signal.aborted) throw new Error('Login cancelled')

        let pollRes: Response
        try {
          pollRes = await fetchFn(`${oauthHost}/oauth2/token`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              Accept: 'application/json',
            },
            body: new URLSearchParams({
              grant_type: MINIMAX_DEVICE_GRANT_TYPE,
              client_id: clientId,
              user_code: userCode,
              code_verifier: codeVerifier,
            }).toString(),
            signal: buildRequestSignal(ctx.signal),
            redirect: 'error',
          })
        } catch (err) {
          if (ctx.signal.aborted) throw new Error('Login cancelled')
          consecutiveTransientFailures++
          if (consecutiveTransientFailures >= MAX_CONSECUTIVE_TRANSIENT_FAILURES) {
            const detail = err instanceof Error ? err.message : String(err)
            throw new Error(sanitizeOAuthError(`MiniMax token poll failed: ${detail}`))
          }
          if (Date.now() >= deadlineMs) throw new Error('Device code expired')
          await sleepFn(ctx.signal, intervalMs)
          continue
        }

        if (pollRes.status === 429 || (pollRes.status >= 500 && pollRes.status <= 599)) {
          if (ctx.signal.aborted) throw new Error('Login cancelled')
          consecutiveTransientFailures++
          if (consecutiveTransientFailures >= MAX_CONSECUTIVE_TRANSIENT_FAILURES) {
            throw new Error(sanitizeOAuthError(`MiniMax token poll failed: ${pollRes.status}`))
          }
          if (Date.now() >= deadlineMs) throw new Error('Device code expired')
          await sleepFn(ctx.signal, intervalMs)
          continue
        }
        consecutiveTransientFailures = 0

        const token = await readJsonRecord(pollRes)
        const status = asString(token.status)
        const error = asString(token.error)
        const access = asString(token.access_token)

        if (status === 'pending' || error === 'authorization_pending') {
          await sleepFn(ctx.signal, intervalMs)
          continue
        }
        if (status === 'slow_down' || error === 'slow_down') {
          intervalMs = Math.min(30_000, intervalMs + 5000)
          await sleepFn(ctx.signal, intervalMs)
          continue
        }
        if (
          status === 'error' ||
          status === 'denied' ||
          status === 'access_denied' ||
          error === 'access_denied'
        ) {
          throw new Error(sanitizeOAuthError('MiniMax device authorization was denied'))
        }
        if (status === 'expired' || status === 'expired_token' || error === 'expired_token') {
          throw new Error('Device code expired')
        }
        if (pollRes.ok && (status === 'success' || (!status && access)) && access) {
          const resourceUrl = normalizeResourceUrl(token.resource_url)
          const expires = normalizeExpiryMs(token.expired_in ?? token.expires_in, Date.now(), 3_600_000)
          await store.modify('minimax-oauth', async () => ({
            type: 'oauth',
            access,
            refresh: typeof token.refresh_token === 'string' ? token.refresh_token : '',
            expires,
            region,
            plan: planForRegion(region),
            extra: {
              region,
              ...(resourceUrl ? { resourceUrl } : {}),
            },
          }))
          return
        }
        if (!pollRes.ok) {
          throw new Error(sanitizeOAuthError(`MiniMax token poll failed: ${pollRes.status}`))
        }
        throw new Error('Unexpected MiniMax token response')
      }

      throw new Error('Device code expired')
    },

    needsRefresh(cred: OAuthStoredCredential, nowMs: number): boolean {
      if (!cred.expires) return false
      return nowMs + REFRESH_BUFFER_MS >= cred.expires
    },

    refresh(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<OAuthStoredCredential> {
      return singleFlightRefresh(
        'minimax-oauth',
        (sharedSignal) => refreshCredential({ ...ctx, signal: sharedSignal }, cred),
        ctx.signal,
      )
    },

    async listModels(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<OAuthModelDef[]> {
      const fallback = () => markFallbackModelList([...MINIMAX_FALLBACK_MODELS])
      try {
        const region = resolveCredentialRegion(cred)
        const base = resolveApiBase(cred, region)
        let apiOrigin: string
        try { apiOrigin = new URL(base).origin } catch { apiOrigin = base.replace(/\/+$/, '') }
        const signals: AbortSignal[] = [AbortSignal.timeout(OAUTH_LIST_MODELS_TIMEOUT_MS)]
        if (ctx.signal) signals.push(ctx.signal)
        const signal = signals.length === 1 ? signals[0]! : AbortSignal.any(signals)
        const fetchModels = (access: string) => resolveFetchFn()(`${apiOrigin}/v1/models`, {
          headers: { Authorization: `Bearer ${access}`, Accept: 'application/json', 'User-Agent': minimaxUserAgent() },
          signal,
          redirect: 'error',
        })
        let res = await fetchModels(cred.access)
        if (res.status === 401 && typeof cred.refresh === 'string' && cred.refresh !== '') {
          const refreshed = await adapter.refresh!(ctx, cred)
          res = await fetchModels(refreshed.access)
        }
        if (!res.ok) return fallback()
        const data: any = await res.json().catch(() => undefined)
        const rows = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : []
        const seen = new Set<string>()
        const mapped: OAuthModelDef[] = []
        for (const m of rows) {
          if (!m || typeof m !== 'object') continue
          const id = typeof m.id === 'string' ? m.id.trim() : ''
          if (!id || seen.has(id)) continue
          if (/^(speech|music|video|image|hailuo|embo|t2a|t2v|i2v|s2v)/i.test(id)) continue
          seen.add(id)
          const name = typeof m.name === 'string' && m.name.trim() !== '' ? m.name.trim() : typeof m.display_name === 'string' && m.display_name.trim() !== '' ? m.display_name.trim() : id
          mapped.push({
            id,
            name,
            api: 'anthropic-messages',
            reasoning: true,
            thinkingLevelMap: { ...MINIMAX_THINKING_LEVEL_MAP },
            input: /m4|m3|vl|vision/i.test(id) ? ['text', 'image'] : ['text'],
            contextWindow: positiveInt(m.context_window, m.context_length) ?? (/m2/i.test(id) ? 204_800 : 1_000_000),
            maxTokens: positiveInt(m.max_output_tokens, m.max_tokens) ?? 128_000,
          })
        }
        if (mapped.length === 0) return fallback()
        return mapped
      } catch {
        return fallback()
      }
    },

    async forwardRequest(ctx: OAuthForwardContext, req: OAuthForwardRequest): Promise<Response> {
      const cred = await ctx.getCredential()
      if (!cred || cred.type !== 'oauth') throw new Error('Not signed in to MiniMax')

      const region = resolveCredentialRegion(cred)
      const base = resolveApiBase(cred, region)
      const url = joinRequestPath(base, req.path, req.search)

      const headers: Record<string, string> = {}
      for (const [key, value] of Object.entries(req.headers)) {
        headers[key.toLowerCase()] = value
      }
      delete headers['authorization']
      delete headers['x-api-key']
      delete headers['cookie']
      delete headers['host']
      delete headers['connection']
      delete headers['transfer-encoding']
      headers['authorization'] = `Bearer ${cred.access}`
      if (!headers['anthropic-version']) headers['anthropic-version'] = '2023-06-01'
      headers['user-agent'] = minimaxUserAgent()

      const res = await fetchFn(url, {
        method: req.method,
        headers,
        body: req.body.byteLength > 0 ? (Buffer.from(req.body) as unknown as BodyInit) : undefined,
        signal: ctx.signal,
        // Never replay the bearer token to a redirect target: an upstream 3xx
        // is a hard error, not something fetch may follow off-origin.
        redirect: 'error',
      })
      await ctx.onResponse(res)
      return res
    },

    async readQuota(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<QuotaSnapshot> {
      const region = resolveCredentialRegion(cred)
      const usageUrl = USAGE_URLS[region]
      const base = resolveApiBase(cred, region)
      let apiOrigin: string
      try {
        apiOrigin = new URL(base).origin
      } catch {
        apiOrigin = base
      }

      let current = cred
      if (
        typeof current.expires === 'number' &&
        current.expires > 0 &&
        Date.now() + 60_000 >= current.expires &&
        current.refresh
      ) {
        try {
          current = await adapter.refresh!(ctx, current)
        } catch (err) {
          if (err instanceof OAuthCredentialExpiredError) throw err
          /* transient refresh failure: fall through with the existing token */
        }
      }

      const signals: AbortSignal[] = [AbortSignal.timeout(QUOTA_TIMEOUT_MS)]
      if (ctx.signal) signals.push(ctx.signal)
      const signal = signals.length === 1 ? signals[0]! : AbortSignal.any(signals)

      const fetchRemains = async (path: string) => resolveFetchFn()(`${apiOrigin}${path}`, {
        headers: { Authorization: `Bearer ${current.access}`, Accept: 'application/json', 'User-Agent': minimaxUserAgent() },
        signal,
        redirect: 'error',
      })
      const tryFallback = async (): Promise<QuotaSnapshot | null> => {
        const fb = await fetchRemains('/backend/account/token_plan/remains_percent')
        if (fb.status === 401) throw new OAuthCredentialExpiredError('MiniMax quota unauthorized')
        if (!fb.ok) return null
        const fbJson = await fb.json().catch(() => undefined)
        const fbCode = asFiniteNumber(asRecord(asRecord(fbJson).base_resp).status_code)
        if (fbCode === 1004 || fbCode === 2049) throw new OAuthCredentialExpiredError('MiniMax token invalid or expired')
        const snap = parseMiniMaxQuotaResponse(fbJson, { usageUrl })
        return snap.windows.length > 0 ? snap : null
      }
      const res = await fetchRemains('/v1/token_plan/remains')
      if (res.status === 401 || res.status === 404 || res.status === 400 || (res.status >= 500 && res.status < 600)) {
        try {
          const fallback = await tryFallback()
          if (fallback) return fallback
        } catch (e) {
          if (e instanceof OAuthCredentialExpiredError) throw e
          if (res.status === 401) throw new OAuthCredentialExpiredError('MiniMax quota unauthorized')
          throw e
        }
        if (res.status === 401) throw new OAuthCredentialExpiredError('MiniMax quota unauthorized')
        if (!res.ok) throw new Error(sanitizeOAuthError(`MiniMax quota request failed: ${res.status}`))
      }
      if (!res.ok) throw new Error(sanitizeOAuthError(`MiniMax quota request failed: ${res.status}`))
      const json = await res.json().catch(() => undefined)
      const baseStatusCode = asFiniteNumber(asRecord(asRecord(json).base_resp).status_code)
      if (baseStatusCode === 1004 || baseStatusCode === 2049) {
        try {
          const fallback = await tryFallback()
          if (fallback) return fallback
        } catch (e) {
          if (e instanceof OAuthCredentialExpiredError) throw e
          throw e
        }
        throw new OAuthCredentialExpiredError('MiniMax token invalid or expired')
      }
      const snap = parseMiniMaxQuotaResponse(json, { usageUrl })
      if (snap.windows.length === 0) {
        try {
          const fallback = await tryFallback()
          if (fallback) return fallback
        } catch (e) {
          if (e instanceof OAuthCredentialExpiredError) throw e
          // fallback transport error: surface original empty snapshot
        }
      }
      return snap
    },

    async onPassiveResponse(_ctx: OAuthAdapterContext, res: Response): Promise<QuotaSnapshot | null> {
      if (res.status !== 429) return null
      return {
        providerId: 'minimax-oauth',
        status: 'ok',
        windows: [{ id: 'rate_limit', name: 'Rate limit', used: 100, limit: 100, status: 'rejected' }],
        source: 'passive',
      }
    },

    async status(_ctx: OAuthAdapterContext, cred: OAuthStoredCredential) {
      const region = resolveCredentialRegion(cred)
      return {
        signedIn: true,
        status: 'connected',
        accountLabel: cred.accountLabel,
        plan: cred.plan ?? planForRegion(region),
      }
    },
  }

  return adapter
}

export const minimaxOAuthAdapter = createMiniMaxOAuthAdapter()
