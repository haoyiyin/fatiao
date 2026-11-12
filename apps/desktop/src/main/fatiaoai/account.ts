/**
 * fatiaoAccount.ts — host-owned FatiaoAI account session (website OAuth login).
 *
 * The backend contract (fatiaoai service, src/routes/auth.ts) is used as-is:
 *
 *   POST /api/auth/exchange     { code, codeVerifier }  ← website OAuth one-time code
 *     → { accessToken, refreshToken, refreshExpiresAt, expiresIn,
 *         user, tenants, activeTenantId, entitlement }
 *   POST /api/auth/refresh      { refreshToken }   (SINGLE USE: revokes the row,
 *     → new accessToken + NEW refreshToken)         returns 401 E_TOKEN_EXPIRED
 *                                                   when that session was revoked
 *   POST /api/auth/logout       { refreshToken }   → { ok: true }
 *   GET  /api/me/connection     (Bearer access)    → { baseUrl, tenantId, plan,
 *                                                     models, maxOutputTokens }
 *   GET  /v1/chat/completions   (Bearer access)    → OpenAI-compatible gateway
 *
 * Design rules this file exists to hold:
 *
 *   · The REFRESH token is the account's long-lived secret. It is persisted only
 *     through the host's encrypted credential store (`credentials.enc`, same
 *     safeStorage envelope as provider keys), under a reserved credential id
 *     that is not a model provider. It never reaches the renderer, logs,
 *     diagnostics, session files or model prompts.
 *   · The ACCESS token lives in this module's memory (a reload from the sealed
 *     store is the cold-start path). It is handed only to the host's loopback
 *     gateway proxy — never to the runtime, renderer or logs.
 *   · Refresh is serialized: rotation is single-use on the server, so two
 *     concurrent callers must not both spend the same refresh token.
 *   · A 401 from refresh means the session was revoked (logout elsewhere, token
 *     epoch bump, admin action): the stored credential is dropped and the
 *     status flips to `revoked`. Network errors do NOT drop it.
 *
 * Everything is injectable (fetch/now/persistence/base URL) so
 * account.selfcheck.mjs drives this exact code deterministically offline.
 */
import type { Credential } from '@earendil-works/pi-ai'
import {
  deleteCredentialSync,
  readCredentialSync,
  readStoredEntry,
  writeCredentialSync,
} from '../agent/credentials/encryptedStore'
import { isPlaintextFallbackBlob, resolveSecretBackend } from '../agent/credentials/secretBox'

/** Reserved credential id. NOT a provider id — hidden from model-auth listings. */
export const FATIAO_ACCOUNT_CREDENTIAL_ID = 'fatiaoai-account'

// Account auth + /api/me live on the console origin (backend .env.production:
// PUBLIC_BASE_URL=https://console.example.com). `api.example.com` is the
// model upstream, not this API.
export const DEFAULT_FATIAO_ACCOUNT_BASE_URL = 'https://console.example.com'

/** Refresh 60s early so an in-flight request never starts on an expired token. */
export const ACCESS_TOKEN_SKEW_MS = 60_000

export type FatiaoAccountState = 'signed-out' | 'signed-in' | 'revoked'

export type FatiaoAccountUser = {
  id: string
  email: string
  displayName?: string
}

export type FatiaoAccountTenant = {
  id: string
  name: string
  role?: string
  isPersonal?: boolean
}

export type FatiaoAccountPlan = {
  slug: string
  name?: string
  interval?: string
}

export type FatiaoAccountQuota = {
  period?: string
  periodStart?: string
  periodEnd?: string
  creditsUsed?: number
  creditsPerPeriod?: number
  creditsRemaining?: number
}

export type FatiaoAccountModel = {
  id: string
  label?: string
  contextWindow?: number
  maxTokens?: number
}

/** Renderer-safe snapshot. Deliberately contains no token-shaped field. */
export type FatiaoAccountStatus = {
  state: FatiaoAccountState
  signedIn: boolean
  user?: FatiaoAccountUser
  tenant?: FatiaoAccountTenant
  plan?: FatiaoAccountPlan
  quota?: FatiaoAccountQuota
  models?: FatiaoAccountModel[]
  accessExpiresAt?: string
  /** `offline`: signed in but the last refresh failed on the network. */
  warning?: 'offline'
}

export type FatiaoAccountSnapshot = {
  user?: FatiaoAccountUser
  tenant?: FatiaoAccountTenant
  plan?: FatiaoAccountPlan
  quota?: FatiaoAccountQuota
  models?: FatiaoAccountModel[]
  gatewayBaseUrl?: string
}

export type StoredFatiaoAccount = {
  refreshToken: string
  accessToken?: string
  /** Epoch ms for the access token. */
  expiresAtMs?: number
  snapshot?: FatiaoAccountSnapshot
}

/** Durable layer. Production is the sealed credentials.enc; tests pass a Map. */
export type FatiaoAccountPersistence = {
  read: () => StoredFatiaoAccount | undefined
  write: (credential: StoredFatiaoAccount) => void
  clear: () => void
}

export type FatiaoAccountErrorCode =
  | 'E_ACCOUNT_SIGNED_OUT'
  | 'E_ACCOUNT_REVOKED'
  | 'E_ACCOUNT_NETWORK'
  | 'E_ACCOUNT_LOGIN_FAILED'
  | 'E_ACCOUNT_STORE_FAILED'
  | 'E_ACCOUNT_BAD_RESPONSE'

export class FatiaoAccountError extends Error {
  readonly code: FatiaoAccountErrorCode
  /** Backend `error.code` when one was returned (e.g. E_INVALID_CREDENTIALS). */
  readonly backendCode?: string

  constructor(code: FatiaoAccountErrorCode, message: string, backendCode?: string) {
    super(message)
    this.name = 'FatiaoAccountError'
    this.code = code
    this.backendCode = backendCode
  }
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export type FatiaoAccountClientOptions = {
  /** Account API origin, e.g. https://api.example.com (no /v1 suffix). */
  baseUrl?: string
  fetchImpl?: FetchLike
  now?: () => number
  persistence: FatiaoAccountPersistence
  /** Request timeout. Login/refresh are small JSON calls. */
  timeoutMs?: number
}

export type FatiaoAccountClient = {
  /** Cold-start: read the sealed credential, refresh when the access token is stale. */
  load: () => Promise<FatiaoAccountStatus>
  /**
   * Website sign-in, desktop half: spend the `fatiao://` callback's one-time code.
   * There is no email/password path — the desktop never sees a credential.
   *
   * `codeVerifier` is the RFC 7636 PKCE secret generated by MAIN for the sign-in
   * click (`pkce.ts`); it never crosses the preload bridge and is only ever put in
   * this POST body. Without it a desktop code minted against a challenge is refused.
   */
  loginWithCode: (code: string, codeVerifier?: string) => Promise<FatiaoAccountStatus>
  logout: () => Promise<FatiaoAccountStatus>
  /** Rotate explicitly (Settings' refresh action / boot). */
  refresh: () => Promise<FatiaoAccountStatus>
  status: () => FatiaoAccountStatus
  isSignedIn: () => boolean
  /** Fresh access token for the host gateway. Never expose this to the renderer. */
  getAccessToken: () => Promise<string>
  /**
   * After a 401 from the gateway: refresh only when the caller actually used the
   * current access token (another caller may already have rotated it).
   */
  refreshIfAccessTokenMatches: (usedToken: string) => Promise<string>
  /** Where the gateway lives (from /api/me/connection, else <base>/v1). */
  gatewayBaseUrl: () => string
  /** Compatibility alias for the shipped provider's single `auto` model id. */
  modelAlias: () => string | undefined
  onStatus: (listener: (status: FatiaoAccountStatus) => void) => () => void
}

// ── parsing (tolerant: the backend may add fields, the desktop only needs these) ──

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}
function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v : undefined
}
function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

function parseUser(raw: unknown): FatiaoAccountUser | undefined {
  const o = asRecord(raw)
  if (!o) return undefined
  const id = str(o['id'])
  const email = str(o['email'])
  if (!id || !email) return undefined
  const displayName = str(o['displayName'])
  return { id, email, ...(displayName ? { displayName } : {}) }
}

function parseTenant(raw: unknown): FatiaoAccountTenant | undefined {
  const o = asRecord(raw)
  if (!o) return undefined
  const id = str(o['id'])
  const name = str(o['name'])
  if (!id || !name) return undefined
  const role = str(o['role'])
  const isPersonal = o['isPersonal'] === true
  return { id, name, ...(role ? { role } : {}), ...(isPersonal ? { isPersonal } : {}) }
}

function parsePlan(raw: unknown): FatiaoAccountPlan | undefined {
  const o = asRecord(raw)
  if (!o) return undefined
  const slug = str(o['slug'])
  if (!slug) return undefined
  const name = str(o['name'])
  const interval = str(o['interval'])
  return { slug, ...(name ? { name } : {}), ...(interval ? { interval } : {}) }
}

function parseQuota(raw: unknown): FatiaoAccountQuota | undefined {
  const o = asRecord(raw)
  if (!o) return undefined
  const quota: FatiaoAccountQuota = {}
  const period = str(o['quotaPeriod'])
  const periodStart = str(o['periodStart'])
  const periodEnd = str(o['periodEnd'])
  const creditsUsed = num(o['creditsUsed'])
  const creditsPerPeriod = num(o['creditsPerPeriod'])
  const creditsRemaining = num(o['creditsRemaining'])
  if (period) quota.period = period
  if (periodStart) quota.periodStart = periodStart
  if (periodEnd) quota.periodEnd = periodEnd
  if (creditsUsed !== undefined) quota.creditsUsed = creditsUsed
  if (creditsPerPeriod !== undefined) quota.creditsPerPeriod = creditsPerPeriod
  if (creditsRemaining !== undefined) quota.creditsRemaining = creditsRemaining
  return Object.keys(quota).length > 0 ? quota : undefined
}

function parseModels(raw: unknown): FatiaoAccountModel[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: FatiaoAccountModel[] = []
  for (const entry of raw) {
    const o = asRecord(entry)
    const id = o ? str(o['id']) : undefined
    if (!o || !id) continue
    const label = str(o['label'])
    const contextWindow = num(o['contextWindow']) ?? num(o['context_length'])
    const maxTokens = num(o['maxTokens']) ?? num(o['max_output_tokens'])
    out.push({
      id,
      ...(label ? { label } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
    })
  }
  return out.length > 0 ? out : undefined
}

/** Login/refresh payload → account snapshot. Tenant is the ACTIVE one. */
export function snapshotFromAccountPayload(raw: unknown): FatiaoAccountSnapshot | undefined {
  const o = asRecord(raw)
  if (!o) return undefined
  const user = parseUser(o['user'])
  const tenants = Array.isArray(o['tenants']) ? o['tenants'] : []
  const activeId = str(o['activeTenantId'])
  const active = tenants
    .map(parseTenant)
    .find((t) => t && (activeId ? t.id === activeId : true))
  const entitlement = asRecord(o['entitlement'])
  const plan = entitlement ? parsePlan(entitlement['plan']) : undefined
  const quota = entitlement ? parseQuota(entitlement) : undefined
  const models = entitlement ? parseModels(entitlement['models']) : undefined
  const snapshot: FatiaoAccountSnapshot = {
    ...(user ? { user } : {}),
    ...(active ? { tenant: active } : {}),
    ...(plan ? { plan } : {}),
    ...(quota ? { quota } : {}),
    ...(models ? { models } : {}),
  }
  return Object.keys(snapshot).length > 0 ? snapshot : undefined
}

/** /api/me/connection → the gateway origin the desktop should talk to. */
export function snapshotFromConnection(raw: unknown): FatiaoAccountSnapshot | undefined {
  const o = asRecord(raw)
  if (!o) return undefined
  const baseUrl = str(o['baseUrl'])
  const planSlug = str(o['plan'])
  const models = parseModels(o['models'])
  const tenantId = str(o['tenantId'])
  const snapshot: FatiaoAccountSnapshot = {
    ...(baseUrl ? { gatewayBaseUrl: baseUrl } : {}),
    ...(planSlug ? { plan: { slug: planSlug } } : {}),
    ...(models ? { models } : {}),
    ...(tenantId ? { tenant: { id: tenantId, name: '' } } : {}),
  }
  return Object.keys(snapshot).length > 0 ? snapshot : undefined
}

function mergeSnapshots(a: FatiaoAccountSnapshot | undefined, b: FatiaoAccountSnapshot | undefined): FatiaoAccountSnapshot | undefined {
  if (!a) return b
  if (!b) return a
  return {
    ...a,
    ...b,
    user: b.user ?? a.user,
    // connection only knows the tenant id; keep the richer login tenant.
    tenant: a.tenant && b.tenant && a.tenant.id === b.tenant.id ? { ...b.tenant, ...a.tenant } : b.tenant ?? a.tenant,
    plan: a.plan && b.plan ? { ...a.plan, ...b.plan } : b.plan ?? a.plan,
    quota: b.quota ?? a.quota,
    models: b.models ?? a.models,
    gatewayBaseUrl: b.gatewayBaseUrl ?? a.gatewayBaseUrl,
  }
}

function tokensFromPayload(raw: unknown, nowMs: number): {
  accessToken: string
  refreshToken: string
  expiresAtMs: number
} | undefined {
  const o = asRecord(raw)
  if (!o) return undefined
  const accessToken = str(o['accessToken'])
  const refreshToken = str(o['refreshToken'])
  if (!accessToken || !refreshToken) return undefined
  const expiresIn = num(o['expiresIn'])
  // Backend sends seconds in expiresIn. Legacy shapes may only have refreshExpiresAt,
  // which is NOT the access expiry — fall back to a conservative 5 minutes.
  const expiresAtMs = nowMs + (expiresIn !== undefined && expiresIn > 0 ? expiresIn * 1000 : 5 * 60_000)
  return { accessToken, refreshToken, expiresAtMs }
}

function errorCodeFromBody(raw: unknown): string | undefined {
  const o = asRecord(raw)
  const err = asRecord(o?.['error'])
  const code = err ? str(err['code']) ?? str(err['type']) : undefined
  return code
}

function errorMessageFromBody(raw: unknown): string | undefined {
  const o = asRecord(raw)
  const err = asRecord(o?.['error'])
  return err ? str(err['message']) : undefined
}

function isRevokedResponse(status: number, code: string | undefined): boolean {
  if (status === 401 || status === 403) return true
  return code === 'E_TOKEN_EXPIRED' || code === 'E_UNAUTHORIZED'
}

// ── default persistence: the OS-encrypted credential store ─────────────────────

export function encryptedAccountPersistence(dataRoot: string): FatiaoAccountPersistence {
  return {
    read: () => {
      // Fail closed on the credential store's plaintext fallback (no OS keyring):
      // account tokens must never be read back from a plaintext blob.
      const entry = readStoredEntry(dataRoot, FATIAO_ACCOUNT_CREDENTIAL_ID)
      if (!entry || isPlaintextFallbackBlob(entry.blob)) return undefined
      const cred = readCredentialSync(dataRoot, FATIAO_ACCOUNT_CREDENTIAL_ID)
      if (!cred || cred.type !== 'oauth') return undefined
      const refreshToken = str(cred.refresh)
      if (!refreshToken) return undefined
      const accessToken = str(cred.access)
      const expiresAtMs = num(cred.expires)
      const account = asRecord(cred['fatiaoAccount'])
      return {
        refreshToken,
        ...(accessToken ? { accessToken } : {}),
        ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
        ...(account ? { snapshot: account as FatiaoAccountSnapshot } : {}),
      }
    },
    write: (credential) => {
      // Pre-check so the token is never even written in a plaintext envelope.
      let available = false
      try {
        available = resolveSecretBackend()?.available() === true
      } catch {
        available = false
      }
      if (!available) {
        throw new FatiaoAccountError(
          'E_ACCOUNT_STORE_FAILED',
          'OS-encrypted credential storage is unavailable',
        )
      }
      const out: Credential = {
        type: 'oauth',
        refresh: credential.refreshToken,
        access: credential.accessToken ?? '',
        expires: credential.expiresAtMs ?? 0,
        ...(credential.snapshot ? { fatiaoAccount: credential.snapshot } : {}),
      }
      const result = writeCredentialSync(dataRoot, FATIAO_ACCOUNT_CREDENTIAL_ID, out)
      if (result.fallback) {
        // The existing store tolerates a plaintext fallback for provider keys;
        // an account refresh token must not. Drop it and let login fail visibly.
        deleteCredentialSync(dataRoot, FATIAO_ACCOUNT_CREDENTIAL_ID)
        throw new FatiaoAccountError(
          'E_ACCOUNT_STORE_FAILED',
          'OS-encrypted credential storage is unavailable',
        )
      }
    },
    clear: () => deleteCredentialSync(dataRoot, FATIAO_ACCOUNT_CREDENTIAL_ID),
  }
}

// ── client ────────────────────────────────────────────────────────────────────

export function createFatiaoAccountClient(opts: FatiaoAccountClientOptions): FatiaoAccountClient {
  const fetchImpl: FetchLike = opts.fetchImpl ?? ((input, init) => fetch(input, init))
  const now = opts.now ?? (() => Date.now())
  const baseUrl = (opts.baseUrl ?? DEFAULT_FATIAO_ACCOUNT_BASE_URL).replace(/\/+$/, '')
  const timeoutMs = opts.timeoutMs ?? 15_000
  const persistence = opts.persistence

  let refreshToken: string | undefined
  let accessToken: string | undefined
  let expiresAtMs = 0
  let snapshot: FatiaoAccountSnapshot | undefined
  let state: FatiaoAccountState = 'signed-out'
  let offline = false
  let refreshInFlight: Promise<void> | null = null
  let loadInFlight: Promise<FatiaoAccountStatus> | null = null
  const listeners = new Set<(status: FatiaoAccountStatus) => void>()

  function emit(): void {
    const current = status()
    for (const listener of listeners) {
      try {
        listener(current)
      } catch {
        /* a renderer push must never break the account state machine */
      }
    }
  }

  function status(): FatiaoAccountStatus {
    if (state === 'signed-out') return { state, signedIn: false }
    if (state === 'revoked') {
      return {
        state,
        signedIn: false,
        ...(snapshot?.user ? { user: snapshot.user } : {}),
      }
    }
    return {
      state,
      signedIn: true,
      ...(snapshot?.user ? { user: snapshot.user } : {}),
      ...(snapshot?.tenant ? { tenant: snapshot.tenant } : {}),
      ...(snapshot?.plan ? { plan: snapshot.plan } : {}),
      ...(snapshot?.quota ? { quota: snapshot.quota } : {}),
      ...(snapshot?.models ? { models: snapshot.models } : {}),
      ...(expiresAtMs > 0 ? { accessExpiresAt: new Date(expiresAtMs).toISOString() } : {}),
      ...(offline ? { warning: 'offline' as const } : {}),
    }
  }

  function clearLocal(nextState: FatiaoAccountState): void {
    refreshToken = undefined
    accessToken = undefined
    expiresAtMs = 0
    offline = false
    state = nextState
    try {
      persistence.clear()
    } catch {
      /* storage is already being dropped; a failed delete must not resurrect it */
    }
  }

  function persist(): void {
    if (!refreshToken) return
    try {
      persistence.write({
        refreshToken,
        ...(accessToken ? { accessToken } : {}),
        ...(expiresAtMs > 0 ? { expiresAtMs } : {}),
        ...(snapshot ? { snapshot } : {}),
      })
    } catch {
      // Rotation already revoked the old row server-side; a token we cannot persist
      // must not keep pretending to be a session (a restart would spend a dead token).
      clearLocal('signed-out')
      throw new FatiaoAccountError('E_ACCOUNT_STORE_FAILED', 'cannot store the FatiaoAI account credential')
    }
  }

  async function readJson(res: Response): Promise<unknown> {
    try {
      return await res.json()
    } catch {
      return undefined
    }
  }

  async function post(path: string, body: unknown, bearer?: string): Promise<Response> {
    return fetchImpl(`${baseUrl}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
  }

  async function get(path: string, bearer: string): Promise<Response> {
    return fetchImpl(`${baseUrl}${path}`, {
      method: 'GET',
      headers: { accept: 'application/json', authorization: `Bearer ${bearer}` },
      signal: AbortSignal.timeout(timeoutMs),
    })
  }

  /** Cache the gateway origin + plan/models. Failure is non-fatal: never fail a login. */
  async function loadConnection(): Promise<void> {
    if (!accessToken) return
    try {
      const res = await get('/api/me/connection', accessToken)
      if (!res.ok) return
      const next = snapshotFromConnection(await readJson(res))
      if (!next) return
      snapshot = mergeSnapshots(snapshot, next)
      try {
        persist()
      } catch {
        /* validated by the caller's own persist path */
      }
    } catch {
      /* offline: the login itself already succeeded; keep the default gateway */
    }
  }

  async function applyTokens(payload: unknown, fromRefresh: boolean): Promise<void> {
    const tokens = tokensFromPayload(payload, now())
    if (!tokens) {
      if (fromRefresh) throw new FatiaoAccountError('E_ACCOUNT_BAD_RESPONSE', 'refresh response had no tokens')
      throw new FatiaoAccountError('E_ACCOUNT_BAD_RESPONSE', 'login response had no tokens')
    }
    accessToken = tokens.accessToken
    refreshToken = tokens.refreshToken
    expiresAtMs = tokens.expiresAtMs
    state = 'signed-in'
    offline = false
    const next = snapshotFromAccountPayload(payload)
    snapshot = mergeSnapshots(snapshot, next)
    persist()
    await loadConnection()
    persist()
    emit()
  }

  async function doRefresh(): Promise<void> {
    if (!refreshToken) {
      clearLocal('signed-out')
      throw new FatiaoAccountError('E_ACCOUNT_SIGNED_OUT', 'not signed in')
    }
    let res: Response
    try {
      res = await post('/api/auth/refresh', { refreshToken })
    } catch {
      offline = true
      emit()
      throw new FatiaoAccountError('E_ACCOUNT_NETWORK', 'cannot reach the FatiaoAI account service')
    }
    const body = await readJson(res)
    if (!res.ok) {
      const code = errorCodeFromBody(body)
      if (isRevokedResponse(res.status, code)) {
        clearLocal('revoked')
        emit()
        throw new FatiaoAccountError('E_ACCOUNT_REVOKED', 'the FatiaoAI session is no longer valid', code)
      }
      // 5xx / rate limit: keep the session, let the caller retry.
      offline = true
      emit()
      throw new FatiaoAccountError('E_ACCOUNT_NETWORK', errorMessageFromBody(body) ?? 'refresh failed', code)
    }
    await applyTokens(body, true)
  }

  function refreshAccessToken(): Promise<void> {
    if (refreshInFlight) return refreshInFlight
    refreshInFlight = doRefresh().finally(() => {
      refreshInFlight = null
    })
    return refreshInFlight
  }

  return {
    async load() {
      if (loadInFlight) return loadInFlight
      loadInFlight = (async () => {
        if (refreshToken) return status()
        let stored: StoredFatiaoAccount | undefined
        try {
          stored = persistence.read()
        } catch {
          stored = undefined
        }
        if (!stored?.refreshToken) {
          state = 'signed-out'
          return status()
        }
        refreshToken = stored.refreshToken
        accessToken = stored.accessToken
        expiresAtMs = stored.expiresAtMs ?? 0
        snapshot = stored.snapshot
        state = 'signed-in'
        if (accessToken && expiresAtMs > now() + ACCESS_TOKEN_SKEW_MS) {
          await loadConnection()
          emit()
          return status()
        }
        try {
          await refreshAccessToken()
        } catch (err) {
          if (err instanceof FatiaoAccountError && err.code === 'E_ACCOUNT_REVOKED') return status()
          // Offline at boot: remain signed-in so the UI can offer retry; the next
          // model request refreshes again.
          if (state === 'signed-in') offline = true
          emit()
        }
        return status()
      })().finally(() => {
        loadInFlight = null
      })
      return loadInFlight
    },

    async loginWithCode(code, codeVerifier) {
      let res: Response
      try {
        res = await post(
          '/api/auth/exchange',
          codeVerifier ? { code, codeVerifier } : { code },
        )
      } catch {
        throw new FatiaoAccountError('E_ACCOUNT_NETWORK', 'cannot reach the FatiaoAI account service')
      }
      const body = await readJson(res)
      if (!res.ok) {
        const code = errorCodeFromBody(body)
        throw new FatiaoAccountError(
          'E_ACCOUNT_LOGIN_FAILED',
          errorMessageFromBody(body) ?? 'login failed',
          code,
        )
      }
      snapshot = undefined
      await applyTokens(body, false)
      return status()
    },

    async logout() {
      const token = refreshToken
      // Drop local state first: a hung network call must never leave a UI that
      // still claims to be signed in. Server-side revocation is best effort.
      clearLocal('signed-out')
      emit()
      if (token) {
        try {
          await post('/api/auth/logout', { refreshToken: token })
        } catch {
          /* offline logout is still a local logout */
        }
      }
      return status()
    },

    async refresh() {
      if (!refreshToken) {
        state = 'signed-out'
        return status()
      }
      try {
        await refreshAccessToken()
      } catch (err) {
        if (err instanceof FatiaoAccountError && err.code === 'E_ACCOUNT_REVOKED') return status()
        // keep the offline warning visible but still answer with the status
      }
      return status()
    },

    status,

    isSignedIn: () => state === 'signed-in',

    async getAccessToken() {
      if (state !== 'signed-in' || !refreshToken) {
        throw new FatiaoAccountError('E_ACCOUNT_SIGNED_OUT', 'not signed in')
      }
      if (accessToken && expiresAtMs > now() + ACCESS_TOKEN_SKEW_MS) return accessToken
      await refreshAccessToken()
      if (!accessToken) throw new FatiaoAccountError('E_ACCOUNT_SIGNED_OUT', 'not signed in')
      return accessToken
    },

    async refreshIfAccessTokenMatches(usedToken) {
      if (accessToken && accessToken !== usedToken && expiresAtMs > now() + ACCESS_TOKEN_SKEW_MS) {
        return accessToken
      }
      await refreshAccessToken()
      if (!accessToken) throw new FatiaoAccountError('E_ACCOUNT_SIGNED_OUT', 'not signed in')
      return accessToken
    },

    gatewayBaseUrl: () => snapshot?.gatewayBaseUrl ?? `${baseUrl}/v1`,
    modelAlias: () => snapshot?.models?.[0]?.id,
    onStatus: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}
