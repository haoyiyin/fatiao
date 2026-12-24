/**
 * Steam Wallet MicroTxn (ISteamMicroTxn) top-up bridge — pure, Electron-free.
 *
 * Fixed top-up packs are fetched from the FatiaoAI console, a purchase is
 * initiated there with the console access token, and the user authorises it.
 * Two checkout modes exist:
 *  - `client` (`user_session: 'client'`) — the Steam Overlay; Valve's
 *    `MicroTxnAuthorizationResponse_t` callback carries the order id back to us.
 *    Only works when GameOverlayRenderer is injected (Steam-launched x64 build).
 *  - `web` (`user_session: 'web'`, the default for the app) — the console answers
 *    with an https `steamUrl` on Valve's own checkout origins; the host opens it
 *    in the system browser and polls `/finalize` until Steam has approved it.
 * Finalisation happens on the console, which credits the wallet; we then refresh
 * the local `fatiaoai-oauth` quota snapshot so the UI shows the new balance (and
 * the Stage 2 unlock) without delay.
 *
 * Invariants:
 *  - Never import `electron` at module top level: the selfcheck imports this
 *    file directly with `node --import tsx`.
 *  - Every request uses `redirect: 'error'` and a deadline: a bearer token is
 *    never replayed to a 3xx target.
 *  - In `client` mode the callback is subscribed BEFORE `/init` so a fast Overlay
 *    response can never be missed; events that arrive before we know the order id
 *    are buffered and matched as soon as `/init` returns.
 *  - A checkout URL is only ever opened after `validateSteamCheckoutUrl`: https,
 *    no credentials, and one of Valve's checkout origins. Anything else is a
 *    compromised console response, not something to hand to a browser.
 *  - Canonical backend codes (`E_STEAM_MICROTXN_DISABLED`, …) are preserved and
 *    every message passes through `sanitizeOAuthError` so tokens never leak.
 */

import { randomUUID } from 'node:crypto'
import { sanitizeOAuthError } from '../agent/oauth/providers/shared'
import {
  createFatiaoAiOAuthAdapter,
  getFreshFatiaoAiAccessToken,
  resolveFatiaoAiOrigin,
} from '../agent/oauth/providers/fatiaoai'
import { getOAuthCredentialStore } from '../agent/oauth/storeRef'

/** Steamworks callback id for MicroTxnAuthorizationResponse_t. */
export const STEAM_CALLBACK_MICROTXN_AUTH_RESPONSE = 9

export type SteamTopupPackId = 'pack_5' | 'pack_10' | 'pack_20' | 'pack_50'

const STEAM_TOPUP_PACK_IDS: readonly SteamTopupPackId[] = [
  'pack_5',
  'pack_10',
  'pack_20',
  'pack_50',
]

export interface SteamTopupPack {
  packId: SteamTopupPackId
  itemId: number
  creditUsd: string
  creditCents: number
  chargeCents: number
  chargeUsd: string
  bonusCents: number
  totalCreditCents: number
  promoActive: boolean
  promoEndsAt: string | null
  description: string
}

export interface SteamMicrotxnPacksResponse {
  enabled: boolean
  sandbox: boolean
  platformFeeBps: number
  dailyCapUsd?: string
  monthlyCapUsd?: string
  packs: SteamTopupPack[]
}

export type SteamMicrotxnAuthEvent = {
  appId: number
  orderId: string
  authorized: boolean
}

export type SteamMicrotxnPhase =
  | 'initiating'
  | 'awaiting_overlay'
  | 'finalizing'
  | 'succeeded'
  | 'cancelled'
  | 'error'

export type SteamMicrotxnStatusEvent = {
  phase: SteamMicrotxnPhase
  packId?: string
  orderId?: string
  sandbox?: boolean
  creditedUsd?: string
  message?: string
}

export type SteamMicrotxnStartResult = {
  status: 'succeeded' | 'cancelled'
  orderId: string
  sandbox: boolean
  creditUsd: string
  creditedUsd?: string
  replayed?: boolean
}

export type SteamMicrotxnFinalizeResult = {
  status: 'succeeded'
  orderId: string
  creditedUsd: string
  replayed: boolean
  sandbox: boolean
}

export interface SteamMicrotxnTokenResult {
  accessToken: string
  origin: string
}

/** Which MicroTxn checkout surface the console should hand back to us. */
export type SteamCheckoutSession = 'web' | 'client'

export interface SteamMicrotxnDeps {
  fetchFn?: typeof fetch
  origin?: string
  getAccessToken?: (opts?: {
    forceRefresh?: boolean
    signal?: AbortSignal
  }) => Promise<SteamMicrotxnTokenResult>
  subscribeAuthResponse?: (
    handler: (ev: SteamMicrotxnAuthEvent) => void,
  ) => Promise<() => void>
  /**
   * Overlay-free checkout. Providing it (without an explicit `userSession`)
   * selects `web` mode: `/init` returns a `steamUrl` which the host opens in the
   * user's browser and then polls `/finalize` for the Steam approval.
   */
  userSession?: SteamCheckoutSession
  openCheckoutUrl?: (url: string) => Promise<void> | void
  webPollIntervalMs?: number
  onBalanceUpdated?: () => Promise<void> | void
  overlayTimeoutMs?: number
  onStatus?: (ev: SteamMicrotxnStatusEvent) => void
}

export interface SteamMicrotxnController {
  fetchPacks(): Promise<SteamMicrotxnPacksResponse>
  start(opts: { packId: SteamTopupPackId; language?: string }): Promise<SteamMicrotxnStartResult>
  finalize(orderId: string): Promise<SteamMicrotxnFinalizeResult>
  cancel(orderId?: string): Promise<{ cancelled: boolean }>
  isActive(): boolean
}

const PACKS_TIMEOUT_MS = 10_000
const INIT_TIMEOUT_MS = 20_000
const FINALIZE_TIMEOUT_MS = 20_000
const FINALIZE_RETRY_DELAY_MS = 600
const DEFAULT_OVERLAY_TIMEOUT_MS = 5 * 60 * 1000
const DEFAULT_WEB_POLL_INTERVAL_MS = 3_000

/** `user_session: 'web'` checkout may only be opened on Valve's own origins. */
const STEAM_CHECKOUT_HOSTS: readonly string[] = [
  'checkout.steampowered.com',
  'store.steampowered.com',
]

/** `/finalize` answers that mean "the user has not approved it yet" — keep polling. */
const FINALIZE_PENDING_CODE = 'E_STEAM_MICROTXN_FINALIZE_FAILED'
/** `/finalize` answers that can never become a credit — stop polling. */
const FINALIZE_TERMINAL_CODES: readonly string[] = [
  'E_ORDER_NOT_FINALIZABLE',
  'E_OAUTH_EXPIRED',
]

export class SteamMicrotxnError extends Error {
  readonly code: string
  readonly transient: boolean
  /** HTTP status when the error came from a non-2xx response. */
  readonly status?: number

  constructor(code: string, message: string, opts?: { transient?: boolean; status?: number }) {
    const safe = sanitizeOAuthError(message) || code
    super(`${code}: ${safe}`)
    this.name = 'SteamMicrotxnError'
    this.code = code
    this.transient = Boolean(opts?.transient)
    if (typeof opts?.status === 'number') this.status = opts.status
  }
}

/**
 * Reject anything that is not an https URL on Valve's checkout origins.
 *
 * The `steamUrl` in the `/init` response is opened in the user's browser, so a
 * compromised or misconfigured console must not be able to hand us
 * `javascript:`, `http:` (downgrade) or `https://evil.example/` — or smuggle
 * credentials into the authority. Returns the normalised URL to open.
 */
export function validateSteamCheckoutUrl(raw: unknown): string {
  const invalid = (): never => {
    throw new SteamMicrotxnError(
      'E_STEAM_MICROTXN_INVALID_RESPONSE',
      'Invalid Steam checkout URL',
    )
  }
  if (typeof raw !== 'string' || raw.trim().length === 0) return invalid()
  let parsed: URL
  try {
    parsed = new URL(raw.trim())
  } catch {
    return invalid()
  }
  if (parsed.protocol !== 'https:') return invalid()
  if (parsed.username !== '' || parsed.password !== '') return invalid()
  if (!STEAM_CHECKOUT_HOSTS.includes(parsed.hostname.toLowerCase())) return invalid()
  return parsed.toString()
}

interface StoredOrder {
  orderId: string
  sandbox: boolean
  creditUsd: string
  totalCreditedUsd: string
  replayed: boolean
  /** Presence of this is what `web` mode needs; `client` mode ignores it. */
  steamUrl: string | null
}

interface ActiveAttempt {
  packId: SteamTopupPackId
  orderId: string | null
  sandbox: boolean
  creditUsd: string
  phase: SteamMicrotxnPhase
  settled: boolean
  authHandled: boolean
  cancelRequested: boolean
  timer: ReturnType<typeof setTimeout> | null
  /** `web` mode: the cancellable `/finalize` poll loop. */
  pollTimer: ReturnType<typeof setTimeout> | null
  pollStopped: boolean
  deferred: ReturnType<typeof createDeferred<SteamMicrotxnStartResult>>
}

function createDeferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (err: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function toNumber(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? n : 0
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function isPackId(value: unknown): value is SteamTopupPackId {
  return typeof value === 'string' && (STEAM_TOPUP_PACK_IDS as readonly string[]).includes(value)
}

function preserveError(err: unknown): SteamMicrotxnError {
  if (err instanceof SteamMicrotxnError) return err
  const message = errorText(err)
  const match = /^(E_[A-Z0-9_]+):\s*(.*)$/.exec(message)
  if (match) return new SteamMicrotxnError(match[1]!, match[2]!)
  return new SteamMicrotxnError('E_STEAM_UNAVAILABLE', message)
}

function safeErrorCode(raw: unknown): string {
  const code = typeof raw === 'string' ? raw.trim() : ''
  return /^E_[A-Z0-9_]+$/.test(code) ? code : ''
}

async function readApiError(res: Response): Promise<{ code: string; message: string }> {
  const payload = await res.json().catch(() => undefined)
  const root = asRecord(payload)
  const errorValue = root.error
  const errorObj = asRecord(errorValue)
  const rawCode = errorObj.code ?? root.code
  const rawMessage =
    errorObj.message ??
    (typeof errorValue === 'string' ? errorValue : undefined) ??
    root.message
  const code = safeErrorCode(rawCode) || `E_STEAM_MICROTXN_HTTP_${res.status}`
  const message =
    typeof rawMessage === 'string' && rawMessage.trim().length > 0
      ? rawMessage.trim()
      : `Steam top-up request failed (HTTP ${res.status})`
  return { code, message }
}

function parsePacksResponse(payload: unknown): SteamMicrotxnPacksResponse {
  const root = asRecord(payload)
  const rawPacks = Array.isArray(root.packs) ? root.packs : []
  const packs: SteamTopupPack[] = []
  for (const raw of rawPacks) {
    const pack = asRecord(raw)
    const packId = pack.packId
    if (!isPackId(packId)) continue
    const creditCents = toNumber(pack.creditCents)
    const bonusCents = Math.max(0, toNumber(pack.bonusCents))
    const rawTotal = toNumber(pack.totalCreditCents)
    const totalCreditCents = rawTotal > 0 ? rawTotal : creditCents + bonusCents
    packs.push({
      packId,
      itemId: toNumber(pack.itemId),
      creditUsd: asString(pack.creditUsd) ?? '0',
      creditCents,
      chargeCents: toNumber(pack.chargeCents),
      chargeUsd: asString(pack.chargeUsd) ?? '0.00',
      bonusCents,
      totalCreditCents,
      promoActive: pack.promoActive === true,
      promoEndsAt: asString(pack.promoEndsAt) ?? null,
      description: asString(pack.description) ?? '',
    })
  }
  return {
    enabled: root.enabled === true,
    sandbox: root.sandbox === true,
    platformFeeBps: toNumber(root.platformFeeBps),
    ...(asString(root.dailyCapUsd) ? { dailyCapUsd: asString(root.dailyCapUsd) } : {}),
    ...(asString(root.monthlyCapUsd) ? { monthlyCapUsd: asString(root.monthlyCapUsd) } : {}),
    packs,
  }
}

function parseOrder(payload: unknown): StoredOrder {
  const root = asRecord(payload)
  const order = asRecord(root.order)
  return {
    orderId: asString(order.orderId) ?? asString(root.orderId) ?? '',
    sandbox: order.sandbox === true,
    creditUsd: asString(order.creditUsd) ?? '0',
    totalCreditedUsd:
      asString(root.totalCreditedUsd) ??
      asString(order.totalCreditUsd) ??
      asString(order.creditUsd) ??
      '0',
    replayed: root.replayed === true,
    steamUrl:
      asString(order.steamUrl) ??
      asString(order.steam_url) ??
      asString(root.steamUrl) ??
      asString(root.steam_url) ??
      null,
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Default token reader: the shared OAuth credential store + the fresh console
 * token helper. A forced refresh (the 401 retry path) goes through the adapter
 * because `getFreshFatiaoAiAccessToken` only rotates near-expiry sessions.
 */
async function defaultGetAccessToken(
  origin: string,
  opts?: { forceRefresh?: boolean; signal?: AbortSignal },
): Promise<SteamMicrotxnTokenResult> {
  const store = getOAuthCredentialStore()
  if (!store) throw new SteamMicrotxnError('E_OAUTH_EXPIRED', 'FatiaoAI account not signed in')
  if (opts?.forceRefresh) {
    const credential = await store.read('fatiaoai-oauth')
    if (credential && credential.type === 'oauth' && typeof credential.refresh === 'string') {
      const adapter = createFatiaoAiOAuthAdapter({ origin, credentialStore: store })
      // adapter.refresh uses the shared per-provider single-flight and checks
      // the current stored snapshot for an already-rotated credential first.
      const refreshed = await adapter.refresh?.({ dataRoot: '', signal: opts.signal }, credential)
      if (refreshed && typeof refreshed.access === 'string' && refreshed.access.length > 0) {
        return { accessToken: refreshed.access, origin }
      }
    }
  }
  const fresh = await getFreshFatiaoAiAccessToken(store, { origin, signal: opts?.signal })
  return { accessToken: fresh.accessToken, origin: fresh.origin || origin }
}

/** Default balance refresh: pull the FatiaoAI quota snapshot and notify the UI. */
async function defaultOnBalanceUpdated(): Promise<void> {
  const oauth = await import('../agent/oauth/index')
  await oauth.refreshOAuthQuota({ providerId: 'fatiaoai-oauth', force: true })
  oauth.notifyOAuthProvidersChanged()
}

/**
 * Default callback subscription. Covers both execution seats:
 *  - in-process (Win x64 / macOS / Linux) → steamworks.js `client.callback.register(9, …)`;
 *  - ARM64 Windows → x64 helper event frame + `subscribeMicroTxn` RPC.
 *
 * `retrySteamInitIfFailed()` runs first: the app may have started before the
 * Steam client was ready, and the negative init cache would otherwise keep the
 * callback registration dead for the whole session.
 */
async function defaultSubscribeAuthResponse(
  handler: (ev: SteamMicrotxnAuthEvent) => void,
): Promise<() => void> {
  const steamClient = await import('./steamClient')
  steamClient.retrySteamInitIfFailed()

  if (steamClient.isHelperMode()) {
    const { steamHelperHost } = await import('./steamHelper/helperHost')
    await steamHelperHost.call('init').catch(() => null)
    const off = steamHelperHost.onEvent((event, payload) => {
      if (event !== 'microtxn_auth_response') return
      const body = asRecord(payload)
      handler({
        appId: toNumber(body.appId),
        orderId: String(body.orderId ?? ''),
        authorized: body.authorized === true,
      })
    })
    try {
      const res = await steamHelperHost.call<{ ok?: boolean; reason?: string }>('subscribeMicroTxn')
      if (!res || res.ok === false) {
        off()
        throw new Error(res?.reason ?? 'no-steam-callback')
      }
    } catch (err) {
      off()
      throw err
    }
    return async () => {
      off()
      await steamHelperHost.call('unsubscribeMicroTxn').catch(() => undefined)
    }
  }

  const client = steamClient.getSteamClient() as
    | {
        callback?: {
          register?: (
            id: number,
            cb: (value: { app_id?: number; order_id?: number | bigint | string; authorized?: boolean }) => void,
          ) => { disconnect: () => void }
        }
      }
    | null
  if (!client) throw new Error('no-steam')
  const register = client.callback?.register
  if (typeof register !== 'function') throw new Error('no-steam-callback')
  const handle = register.call(client.callback!, STEAM_CALLBACK_MICROTXN_AUTH_RESPONSE, (ev) => {
    handler({
      appId: toNumber(ev?.app_id),
      orderId: String(ev?.order_id ?? ''),
      authorized: Boolean(ev?.authorized),
    })
  })
  return () => {
    try {
      handle?.disconnect?.()
    } catch {
      /* already disconnected */
    }
  }
}

export function createSteamMicrotxnController(deps: SteamMicrotxnDeps = {}): SteamMicrotxnController {
  const origin = deps.origin ?? resolveFatiaoAiOrigin()
  const doFetch: typeof fetch = deps.fetchFn ?? ((input, init) => globalThis.fetch(input, init))
  const getAccessToken = deps.getAccessToken ?? ((opts) => defaultGetAccessToken(origin, opts))
  const subscribeAuthResponse = deps.subscribeAuthResponse ?? defaultSubscribeAuthResponse
  // Default to the real quota refresh when the host injected nothing, so the
  // process-wide controller (createSteamMicrotxnController()) refreshes the
  // balance after a settled order instead of silently doing nothing.
  const onBalanceUpdated = deps.onBalanceUpdated ?? defaultOnBalanceUpdated
  const overlayTimeoutMs = deps.overlayTimeoutMs ?? DEFAULT_OVERLAY_TIMEOUT_MS
  const webPollIntervalMs = Math.max(10, deps.webPollIntervalMs ?? DEFAULT_WEB_POLL_INTERVAL_MS)
  /**
   * `web` mode is selected by an explicit `userSession: 'web'`, or implicitly by
   * a host that provides `openCheckoutUrl` without pinning a session. Everything
   * else — including every existing caller and test that injects
   * `subscribeAuthResponse` — keeps the Overlay (`client`) behaviour.
   */
  const checkoutSession: SteamCheckoutSession =
    deps.userSession === 'web' || (deps.userSession === undefined && deps.openCheckoutUrl !== undefined)
      ? 'web'
      : 'client'
  const emit = (ev: SteamMicrotxnStatusEvent): void => {
    try {
      deps.onStatus?.(ev)
    } catch {
      /* status observers must never break a purchase */
    }
  }

  let active: ActiveAttempt | null = null

  async function requestJson(
    url: string,
    init: RequestInit,
    timeoutMs: number,
    accessToken?: string,
  ): Promise<Response> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs))
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...((init.headers as Record<string, string> | undefined) ?? {}),
    }
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`
    try {
      return await doFetch(url, {
        ...init,
        headers,
        redirect: 'error',
        signal: controller.signal,
      })
    } catch (err) {
      if (err instanceof SteamMicrotxnError) throw err
      throw new SteamMicrotxnError(
        'E_STEAM_UNAVAILABLE',
        `Steam top-up request failed: ${errorText(err)}`,
        { transient: true },
      )
    } finally {
      clearTimeout(timer)
    }
  }

  async function resolveToken(opts?: {
    forceRefresh?: boolean
    signal?: AbortSignal
  }): Promise<SteamMicrotxnTokenResult> {
    try {
      const token = await getAccessToken(opts)
      if (!token || typeof token.accessToken !== 'string' || token.accessToken.length === 0) {
        throw new Error('empty access token')
      }
      return { accessToken: token.accessToken, origin: token.origin || origin }
    } catch (err) {
      if (err instanceof SteamMicrotxnError) throw err
      throw new SteamMicrotxnError(
        'E_OAUTH_EXPIRED',
        `FatiaoAI sign-in required: ${errorText(err)}`,
      )
    }
  }

  async function fetchPacks(): Promise<SteamMicrotxnPacksResponse> {
    const res = await requestJson(
      `${origin}/api/steam/microtxn/packs`,
      { method: 'GET' },
      PACKS_TIMEOUT_MS,
    )
    if (!res.ok) {
      const mapped = await readApiError(res)
      throw new SteamMicrotxnError(mapped.code, mapped.message)
    }
    const payload = await res.json().catch(() => undefined)
    if (payload === undefined || payload === null) {
      throw new SteamMicrotxnError(
        'E_STEAM_MICROTXN_INVALID_RESPONSE',
        'Steam top-up packs response was not JSON',
      )
    }
    return parsePacksResponse(payload)
  }

  async function postAuthorized(
    path: string,
    body: unknown,
    timeoutMs: number,
  ): Promise<Response> {
    let token = await resolveToken()
    let res = await requestJson(
      `${token.origin}${path}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      timeoutMs,
      token.accessToken,
    )
    if (res.status === 401) {
      token = await resolveToken({ forceRefresh: true })
      res = await requestJson(
        `${token.origin}${path}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
        timeoutMs,
        token.accessToken,
      )
    }
    if (!res.ok) {
      const mapped = await readApiError(res)
      if (res.status === 401) throw new SteamMicrotxnError('E_OAUTH_EXPIRED', mapped.message)
      throw new SteamMicrotxnError(mapped.code, mapped.message)
    }
    return res
  }

  async function initOrder(
    packId: SteamTopupPackId,
    language?: string,
    userSession: SteamCheckoutSession = 'client',
  ): Promise<StoredOrder> {
    const body: Record<string, unknown> = {
      pack_id: packId,
      user_session: userSession,
      idempotency_key: randomUUID(),
    }
    if (typeof language === 'string' && language.trim().length > 0) {
      body.language = language.trim()
    }
    const res = await postAuthorized('/api/steam/microtxn/init', body, INIT_TIMEOUT_MS)
    const order = parseOrder(await res.json().catch(() => undefined))
    if (!order.orderId) {
      throw new SteamMicrotxnError(
        'E_STEAM_MICROTXN_INVALID_RESPONSE',
        'Steam top-up init response did not include an order id',
      )
    }
    return order
  }

  /**
   * One `/finalize` call. `retry: false` makes it single-shot apart from the
   * single 401 token refresh: the `web` poll loop owns retry cadence, so an
   * internal 5xx retry would double every tick's latency and request count.
   */
  async function finalizeOrder(
    orderId: string,
    opts?: { retry?: boolean },
  ): Promise<SteamMicrotxnFinalizeResult> {
    const retry = opts?.retry !== false
    let token = await resolveToken()
    let refreshed = false
    let retried = false
    for (;;) {
      let res: Response
      try {
        res = await requestJson(
          `${token.origin}/api/steam/microtxn/finalize`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ order_id: orderId }),
          },
          FINALIZE_TIMEOUT_MS,
          token.accessToken,
        )
      } catch (err) {
        if (retry && !retried) {
          retried = true
          await delay(FINALIZE_RETRY_DELAY_MS)
          continue
        }
        throw preserveError(err)
      }
      if (res.status === 401 && !refreshed) {
        refreshed = true
        token = await resolveToken({ forceRefresh: true })
        continue
      }
      if (retry && res.status >= 500 && !retried) {
        retried = true
        await delay(FINALIZE_RETRY_DELAY_MS)
        continue
      }
      if (!res.ok) {
        const mapped = await readApiError(res)
        if (res.status === 401) {
          throw new SteamMicrotxnError('E_OAUTH_EXPIRED', mapped.message, { status: 401 })
        }
        throw new SteamMicrotxnError(mapped.code, mapped.message, { status: res.status })
      }
      const payload = await res.json().catch(() => undefined)
      const order = parseOrder(payload)
      return {
        status: 'succeeded',
        orderId: order.orderId || orderId,
        creditedUsd: order.totalCreditedUsd || order.creditUsd,
        replayed: order.replayed,
        sandbox: order.sandbox,
      }
    }
  }

  function clearAttemptTimer(attempt: ActiveAttempt): void {
    if (attempt.timer) {
      clearTimeout(attempt.timer)
      attempt.timer = null
    }
    attempt.pollStopped = true
    if (attempt.pollTimer) {
      clearTimeout(attempt.pollTimer)
      attempt.pollTimer = null
    }
  }

  /**
   * "Not approved yet" vs "never going to be credited". Only the latter stops the
   * poll loop early; everything unknown keeps waiting for the overall timeout,
   * because a flaky console answer must not throw away a paid order.
   */
  function isRetryablePollError(err: unknown): boolean {
    const error = preserveError(err)
    if (error.code === FINALIZE_PENDING_CODE) return true
    if (FINALIZE_TERMINAL_CODES.includes(error.code)) return false
    const httpStatus =
      error.status ??
      (/^E_STEAM_MICROTXN_HTTP_(\d{3})$/.test(error.code)
        ? Number(error.code.slice('E_STEAM_MICROTXN_HTTP_'.length))
        : 0)
    if (httpStatus === 404 || httpStatus === 409) return false
    return true
  }

  /** `web` mode: poll `/finalize` until Steam reports the checkout as approved. */
  function startWebPolling(attempt: ActiveAttempt, orderId: string): void {
    attempt.pollStopped = false
    const tick = async (): Promise<void> => {
      attempt.pollTimer = null
      if (attempt.pollStopped || attempt.settled) return
      try {
        // Single-shot: the loop itself is the retry mechanism.
        const result = await finalizeOrder(orderId, { retry: false })
        if (attempt.pollStopped || attempt.settled) return
        await settleSucceeded(attempt, {
          orderId: result.orderId,
          sandbox: result.sandbox,
          creditUsd: result.creditedUsd,
          totalCreditedUsd: result.creditedUsd,
          replayed: result.replayed,
          steamUrl: null,
        })
        return
      } catch (err) {
        if (attempt.pollStopped || attempt.settled) return
        if (!isRetryablePollError(err)) {
          settleError(attempt, err)
          return
        }
      }
      if (attempt.pollStopped || attempt.settled) return
      attempt.pollTimer = setTimeout(() => {
        void tick()
      }, webPollIntervalMs)
    }
    attempt.pollTimer = setTimeout(() => {
      void tick()
    }, webPollIntervalMs)
  }

  function settleCancelled(attempt: ActiveAttempt): void {
    if (attempt.settled) return
    attempt.settled = true
    attempt.phase = 'cancelled'
    clearAttemptTimer(attempt)
    emit({
      phase: 'cancelled',
      packId: attempt.packId,
      ...(attempt.orderId ? { orderId: attempt.orderId } : {}),
      ...(attempt.orderId ? { sandbox: attempt.sandbox } : {}),
    })
    attempt.deferred.resolve({
      status: 'cancelled',
      orderId: attempt.orderId ?? '',
      sandbox: attempt.sandbox,
      creditUsd: attempt.creditUsd,
    })
  }

  function settleError(attempt: ActiveAttempt, err: unknown): void {
    if (attempt.settled) return
    attempt.settled = true
    attempt.phase = 'error'
    clearAttemptTimer(attempt)
    const error = preserveError(err)
    emit({
      phase: 'error',
      packId: attempt.packId,
      ...(attempt.orderId ? { orderId: attempt.orderId } : {}),
      ...(attempt.orderId ? { sandbox: attempt.sandbox } : {}),
      message: error.message,
    })
    attempt.deferred.reject(error)
  }

  async function settleSucceeded(attempt: ActiveAttempt, order: StoredOrder): Promise<void> {
    if (attempt.settled) return
    attempt.settled = true
    attempt.phase = 'succeeded'
    clearAttemptTimer(attempt)
    emit({
      phase: 'succeeded',
      packId: attempt.packId,
      orderId: order.orderId || attempt.orderId || '',
      sandbox: order.sandbox,
      creditedUsd: order.creditUsd,
    })
    // Best-effort: a briefly failing quota refresh must never fail the purchase.
    try {
      await onBalanceUpdated()
    } catch {
      /* balance refresh is advisory */
    }
    attempt.deferred.resolve({
      status: 'succeeded',
      orderId: order.orderId || attempt.orderId || '',
      sandbox: order.sandbox,
      creditUsd: attempt.creditUsd,
      creditedUsd: order.creditUsd,
      replayed: order.replayed,
    })
  }

  async function handleAuthorized(attempt: ActiveAttempt, ev: SteamMicrotxnAuthEvent): Promise<void> {
    if (attempt.settled || attempt.authHandled) return
    attempt.authHandled = true
    clearAttemptTimer(attempt)
    const orderId = attempt.orderId ?? ev.orderId
    attempt.phase = 'finalizing'
    emit({
      phase: 'finalizing',
      packId: attempt.packId,
      orderId,
      sandbox: attempt.sandbox,
    })
    try {
      const result = await finalizeOrder(orderId)
      await settleSucceeded(attempt, {
        orderId: result.orderId,
        sandbox: result.sandbox,
        creditUsd: result.creditedUsd,
        totalCreditedUsd: result.creditedUsd,
        replayed: result.replayed,
        steamUrl: null,
      })
    } catch (err) {
      settleError(attempt, err)
    }
  }

  return {
    fetchPacks,

    async start({ packId, language }): Promise<SteamMicrotxnStartResult> {
      if (active && !active.settled) {
        throw new SteamMicrotxnError(
          'E_TOPUP_IN_PROGRESS',
          'A Steam top-up is already in progress',
        )
      }
      const attempt: ActiveAttempt = {
        packId,
        orderId: null,
        sandbox: false,
        creditUsd: '',
        phase: 'initiating',
        settled: false,
        authHandled: false,
        cancelRequested: false,
        timer: null,
        pollTimer: null,
        pollStopped: false,
        deferred: createDeferred<SteamMicrotxnStartResult>(),
      }
      active = attempt
      const earlyEvents: SteamMicrotxnAuthEvent[] = []
      let unsubscribe: (() => void) | null = null
      try {
        emit({ phase: 'initiating', packId })

        // ── `web` checkout: no Overlay SDK, no callback subscription ──
        if (checkoutSession === 'web') {
          const order = await initOrder(packId, language, 'web')
          attempt.orderId = order.orderId
          attempt.sandbox = order.sandbox
          attempt.creditUsd = order.creditUsd

          if (attempt.cancelRequested || attempt.settled) {
            settleCancelled(attempt)
            return await attempt.deferred.promise
          }

          // Validate before handing the URL to the browser: only Valve's https
          // checkout origins may be opened.
          let checkoutUrl: string
          try {
            checkoutUrl = validateSteamCheckoutUrl(order.steamUrl)
          } catch (err) {
            throw preserveError(err)
          }
          const openCheckoutUrl = deps.openCheckoutUrl
          if (typeof openCheckoutUrl !== 'function') {
            throw new SteamMicrotxnError(
              'E_STEAM_UNAVAILABLE',
              'Steam Checkout is not available on this platform',
            )
          }
          try {
            await openCheckoutUrl(checkoutUrl)
          } catch (err) {
            throw new SteamMicrotxnError(
              'E_STEAM_UNAVAILABLE',
              `Could not open Steam Checkout: ${errorText(err)}`,
            )
          }

          if (attempt.cancelRequested || attempt.settled) {
            settleCancelled(attempt)
            return await attempt.deferred.promise
          }

          // Reuse the Overlay phase name: preload, renderer and i18n stay unchanged.
          emit({
            phase: 'awaiting_overlay',
            packId,
            orderId: attempt.orderId,
            sandbox: attempt.sandbox,
          })

          attempt.timer = setTimeout(() => {
            settleError(
              attempt,
              new SteamMicrotxnError(
                'E_TOPUP_TIMEOUT',
                'Steam Checkout purchase timed out',
              ),
            )
          }, overlayTimeoutMs)
          startWebPolling(attempt, attempt.orderId)

          return await attempt.deferred.promise
        }

        // Subscribe BEFORE /init: a fast Overlay confirmation must not be lost.
        try {
          unsubscribe = await subscribeAuthResponse((ev) => {
            if (attempt.settled) return
            if (!attempt.orderId) {
              earlyEvents.push(ev)
              return
            }
            if (String(ev.orderId) !== String(attempt.orderId)) return
            if (!ev.authorized) {
              settleCancelled(attempt)
              return
            }
            void handleAuthorized(attempt, ev)
          })
        } catch (err) {
          throw new SteamMicrotxnError(
            'E_STEAM_UNAVAILABLE',
            `Steam Overlay is not available: ${errorText(err)}`,
          )
        }

        const order = await initOrder(packId, language, checkoutSession)
        attempt.orderId = order.orderId
        attempt.sandbox = order.sandbox
        attempt.creditUsd = order.creditUsd

        if (attempt.cancelRequested) {
          settleCancelled(attempt)
          return await attempt.deferred.promise
        }

        emit({
          phase: 'awaiting_overlay',
          packId,
          orderId: attempt.orderId,
          sandbox: attempt.sandbox,
        })

        const early = earlyEvents.find(
          (ev) => String(ev.orderId) === String(attempt.orderId),
        )
        if (early) {
          earlyEvents.length = 0
          if (!early.authorized) settleCancelled(attempt)
          else void handleAuthorized(attempt, early)
        } else {
          attempt.timer = setTimeout(() => {
            settleError(
              attempt,
              new SteamMicrotxnError(
                'E_TOPUP_TIMEOUT',
                'Steam Overlay purchase timed out',
              ),
            )
          }, overlayTimeoutMs)
        }

        return await attempt.deferred.promise
      } catch (err) {
        const error = preserveError(err)
        settleError(attempt, error)
        // The deferred may already have been rejected above; await the same
        // promise so the caller always sees the canonical error.
        return await attempt.deferred.promise
      } finally {
        clearAttemptTimer(attempt)
        try {
          unsubscribe?.()
        } catch {
          /* already unsubscribed */
        }
        if (active === attempt) active = null
      }
    },

    async finalize(orderId: string): Promise<SteamMicrotxnFinalizeResult> {
      const result = await finalizeOrder(orderId)
      const attempt = active
      if (
        attempt &&
        !attempt.settled &&
        attempt.orderId &&
        String(attempt.orderId) === String(orderId)
      ) {
        // The manual "Already paid? Verify and credit" click also completes the
        // pending start() promise and stops the `web` poll loop, so the modal
        // settles once instead of waiting for (or racing) the next poll tick.
        await settleSucceeded(attempt, {
          orderId: result.orderId,
          sandbox: result.sandbox,
          creditUsd: result.creditedUsd,
          totalCreditedUsd: result.creditedUsd,
          replayed: result.replayed,
          steamUrl: null,
        })
        return result
      }
      try {
        await onBalanceUpdated()
      } catch {
        /* balance refresh is advisory */
      }
      return result
    },

    async cancel(orderId?: string): Promise<{ cancelled: boolean }> {
      const attempt = active
      if (!attempt) return { cancelled: false }
      if (attempt.settled) return { cancelled: false }
      if (attempt.phase === 'finalizing' || attempt.phase === 'succeeded') {
        return { cancelled: false }
      }
      if (orderId && attempt.orderId && attempt.orderId !== orderId) {
        return { cancelled: false }
      }
      attempt.cancelRequested = true
      if (attempt.orderId) {
        settleCancelled(attempt)
      }
      return { cancelled: true }
    },

    isActive(): boolean {
      return active !== null && !active.settled
    },
  }
}

/**
 * Process-wide default controller used by IPC. Lazily created so importing this
 * module (selfchecks) never touches the credential store or network.
 */
let defaultController: SteamMicrotxnController | null = null

function getDefaultController(): SteamMicrotxnController {
  if (!defaultController) defaultController = createSteamMicrotxnController()
  return defaultController
}

export function fetchSteamTopupPacks(): Promise<SteamMicrotxnPacksResponse> {
  return getDefaultController().fetchPacks()
}

export function startSteamTopup(opts: {
  packId: SteamTopupPackId
  language?: string
}): Promise<SteamMicrotxnStartResult> {
  return getDefaultController().start(opts)
}

export function finalizeSteamTopup(orderId: string): Promise<SteamMicrotxnFinalizeResult> {
  return getDefaultController().finalize(orderId)
}

export function cancelSteamTopup(orderId?: string): Promise<{ cancelled: boolean }> {
  return getDefaultController().cancel(orderId)
}
