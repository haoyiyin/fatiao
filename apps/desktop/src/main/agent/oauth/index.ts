/**
 * OAuth host singleton — facade over registry, gateway, quotaService.
 *
 * House conventions from credentialStore.ts:
 *  - Credential writes go through CredentialStore.modify() only.
 *  - listOAuthProviderStatuses() is strictly secret-free (no access/refresh/idToken).
 *  - buildWorkerOAuthBridge() contains ZERO real OAuth tokens.
 */
import type { FatiaoCredentialStore } from '../credentials/credentialStore'
import { createCredentialStore } from '../credentials/credentialStore'
import { startOAuthGateway } from './gateway'
import { createOAuthQuotaService } from './quotaService'
import { clearOAuthAdapters, ensureBuiltinOAuthAdaptersRegistered, getOAuthAdapter, listOAuthAdapters } from './registry'
import type { FatiaoCredentialStore as FCS } from '../credentials/credentialStore'
import type { OAuthForwardRequest, OAuthStoredCredential } from './types'
import type { QuotaSnapshot } from './types'
import type {
  OAuthLoginContext,
  OAuthProviderStatus,
  OAuthSubscriptionAdapter,
  WorkerOAuthBridge,
  WorkerOAuthProviderConfig,
} from './types'
import { OAUTH_LIST_MODELS_TIMEOUT_MS, sanitizeOAuthError } from './providers/shared'
import { setOAuthCredentialStore, getOAuthCredentialStore as getRefOAuthCredentialStore } from './storeRef'

let _dataRoot: string | undefined
let _credStore: FatiaoCredentialStore | undefined
let _gateway: Awaited<ReturnType<typeof startOAuthGateway>> | null = null
let _quotaService: ReturnType<typeof createOAuthQuotaService> | null = null
let _sendEvent: ((payload: unknown) => void) | undefined
let _pollingActive = false
let _initPromise: Promise<void> | null = null
let _onBeforeProvidersChanged: (() => void) | undefined
/** Single-flight per-provider refresh so concurrent listModels calls refresh once. */
const _refreshInFlight = new Map<string, Promise<OAuthStoredCredential>>()

export function configureOAuthHost(
  dataRoot: string,
  opts?: { sendEvent?: (payload: unknown) => void; credentialStore?: FatiaoCredentialStore },
): void {
  _dataRoot = dataRoot
  _sendEvent = opts?.sendEvent
  _credStore = opts?.credentialStore ?? createCredentialStore(dataRoot)
  setOAuthCredentialStore(_credStore)
  ensureBuiltinOAuthAdaptersRegistered()
}

export function isOAuthGatewayBaseUrl(providerId: string, baseUrl: string | undefined): boolean {
  const info = getOAuthGatewayInfo()
  if (!info || !baseUrl) return false
  return baseUrl === `${info.baseUrl.replace(/\/+$/, '')}/${encodeURIComponent(providerId)}`
}

export function setOAuthRuntimeInvalidator(fn: (() => void) | undefined): void {
  _onBeforeProvidersChanged = fn
}

export function notifyOAuthProvidersChanged(beforeNotify?: () => void): void {
  beforeNotify?.()
  _onBeforeProvidersChanged?.()
  _sendEvent?.({ type: 'oauth_providers_changed' })
}

export async function initOAuthHost(): Promise<void> {
  if (_initPromise) return _initPromise
  if (!_dataRoot || !_credStore) throw new Error('configureOAuthHost not called')
  _initPromise = (async () => {
    const gateway = await startOAuthGateway({
      dataRoot: _dataRoot!,
      credentialStore: _credStore!,
      onPassiveQuota: (snap) => {
        _quotaService?.recordPassiveSnapshot(snap)
      },
    })
    _gateway = gateway
    _quotaService = createOAuthQuotaService({
      dataRoot: _dataRoot!,
      getCredential: async (providerId) => {
        const c = await _credStore!.read(providerId)
        return c && c.type === 'oauth' ? (c as import('@earendil-works/pi-ai').Credential) : undefined
      },
      onSnapshotUpdated: (snap) => {
        _sendEvent?.({ type: 'oauth_quota_updated', providerId: snap.providerId, snapshot: snap })
      },
      onPassiveQuota: (snap) => {
        // duplicate removed
      },
    })
  })()
  try {
    await _initPromise
  } catch (err) {
    _initPromise = null
    throw err
  }
}

export function ensureOAuthGateway(): Awaited<ReturnType<typeof startOAuthGateway>> | null {
  return _gateway
}

export function ensureOAuthHostReady(): Promise<void> {
  return _initPromise ?? Promise.resolve()
}

export function getOAuthGatewayInfo(): { baseUrl: string; bearer: string } | null {
  if (!_gateway) return null
  return { baseUrl: _gateway.baseUrl, bearer: _gateway.bearer }
}

export async function listOAuthProviderStatuses(): Promise<readonly OAuthProviderStatus[]> {
  const adapters = listOAuthAdapters()
  const result: OAuthProviderStatus[] = []
  for (const adapter of adapters) {
    let signedIn = false
    let status: OAuthProviderStatus['status'] = 'signed_out'
    let accountLabel: string | undefined
    let plan: string | undefined
    let region: string | undefined
    let enterpriseDomain: string | undefined
    let error: string | undefined
    let actionUrl: string | undefined
    let actionLabel: string | undefined
    try {
      const cred = await _credStore?.read(adapter.id)
      if (cred && cred.type === 'oauth') {
        const oauthCred = cred as OAuthStoredCredential
        region = oauthCred.region ?? (typeof oauthCred.extra?.region === 'string' ? oauthCred.extra.region : undefined)
        enterpriseDomain = oauthCred.enterpriseDomain
        accountLabel = oauthCred.accountLabel
        plan = oauthCred.plan
        const st = await adapter.status?.({ dataRoot: _dataRoot! }, oauthCred)
        if (st) {
          signedIn = st.signedIn
          status = st.status
          accountLabel = st.accountLabel ?? oauthCred.accountLabel
          plan = st.plan ?? oauthCred.plan
          error = st.error
          actionUrl = st.actionUrl
          actionLabel = st.actionLabel
        } else {
          signedIn = true
          status = 'connected'
        }
      }
    } catch (err) {
      error = sanitizeOAuthError(err instanceof Error ? err.message : 'unknown')
    }
    result.push({
      providerId: adapter.id,
      displayName: adapter.displayName,
      authKinds: adapter.authKinds,
      quotaSupport: adapter.quotaSupport,
      usageUrl: adapter.usageUrl,
      signedIn,
      status,
      accountLabel,
      plan,
      region,
      enterpriseDomain,
      error,
      actionUrl,
      actionLabel,
    })
  }
  return result
}

export async function loginOAuthProvider(providerId: string, loginCtx: OAuthLoginContext, opts?: { beforeNotify?: () => void }): Promise<void> {
  const adapter = getOAuthAdapter(providerId)
  if (!adapter) throw new Error(`Unknown provider: ${providerId}`)
  await adapter.login(loginCtx)
  void _quotaService?.refreshProvider(providerId, { force: true }).catch(() => {})
  notifyOAuthProvidersChanged(opts?.beforeNotify)
}

export async function logoutOAuthProvider(providerId: string, opts?: { beforeNotify?: () => void }): Promise<void> {
  const adapter = getOAuthAdapter(providerId)
  if (adapter?.logout) {
    try {
      await adapter.logout({ dataRoot: _dataRoot!, signal: undefined })
    } catch {
      // ignore
    }
  }
  if (_credStore) {
    await _credStore.delete(providerId)
  }
  _quotaService?.clearProvider(providerId)
  notifyOAuthProvidersChanged(opts?.beforeNotify)
}

export function getOAuthQuotas(opts?: { subscribe?: boolean }): Record<string, QuotaSnapshot> {
  if (!_quotaService) return {}
  const result: Record<string, QuotaSnapshot> = {}
  for (const [providerId, snap] of _quotaService.snapshots) {
    result[providerId] = snap
  }
  return result
}

export function refreshOAuthQuota(opts?: { providerId?: string; force?: boolean }): Promise<void> {
  if (!opts?.providerId) {
    const promises: Promise<void>[] = []
    for (const adapter of listOAuthAdapters()) {
      promises.push(_quotaService?.refreshProvider(adapter.id, { force: opts?.force }) ?? Promise.resolve())
    }
    return Promise.allSettled(promises).then(() => {})
  }
  return _quotaService?.refreshProvider(opts.providerId, { force: opts.force }) ?? Promise.resolve()
}

export function setOAuthQuotaPolling(active: boolean): void {
  _quotaService?.setPollingActive(active)
  _pollingActive = active
}

export async function buildWorkerOAuthBridge(): Promise<WorkerOAuthBridge | undefined> {
  if (!_gateway || !_credStore) return undefined
  // Signed-in adapters run concurrently, but the output array keeps adapter
  // registration order (the composer's fallback order depends on it).
  const signedIn = listOAuthAdapters()
  const results = await Promise.all(
    signedIn.map(async (adapter): Promise<WorkerOAuthProviderConfig | null> => {
      const cred = await _credStore!.read(adapter.id)
      if (!cred || cred.type !== 'oauth') return null
      let oauthCred = cred as OAuthStoredCredential

      // Expired token must be refreshed BEFORE listModels: an expired GitHub
      // Copilot/Claude token makes /models answer 401, so the provider would be
      // dropped instead of listed. Fail-soft: an offline refresh falls back to
      // the stale credential so listModels can still return its static default.
      const needsRefresh =
        adapter.needsRefresh?.(oauthCred, Date.now()) ??
        (oauthCred.expires ? oauthCred.expires - Date.now() <= 60_000 : false)
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), OAUTH_LIST_MODELS_TIMEOUT_MS)
      try {
        if (needsRefresh && adapter.refresh) {
          const ctx = { dataRoot: _dataRoot!, signal: ctrl.signal }
          try {
            oauthCred = await refreshInFlight(adapter, ctx, oauthCred)
          } catch {
            // keep the stale credential — listModels still has a static fallback
          }
        }
        let models: import('./types').OAuthModelDef[] = []
        try {
          models = await adapter.listModels?.({ dataRoot: _dataRoot!, signal: ctrl.signal }, oauthCred) ?? []
        } catch {
          return null
        }
        if (models.length === 0) return null
        return {
          id: adapter.id,
          displayName: adapter.displayName,
          api: adapter.defaultApi,
          models,
        }
      } finally {
        clearTimeout(timer)
      }
    }),
  )
  const providers = results.filter((p): p is WorkerOAuthProviderConfig => p !== null)
  if (providers.length === 0) return undefined
  return {
    gatewayBaseUrl: _gateway.baseUrl,
    gatewayBearer: _gateway.bearer,
    providers,
  }
}

/**
 * Single-flight refresh per provider id.
 *
 * MUST NOT wrap `adapter.refresh()` in `_credStore.modify(...)`: the store's
 * modify uses a non-reentrant per-provider promise chain, and the adapters call
 * `store.modify(providerId, ...)` themselves inside `refresh()` — wrapping would
 * deadlock.
 */
function refreshInFlight(
  adapter: OAuthSubscriptionAdapter,
  ctx: { dataRoot: string; signal: AbortSignal },
  cred: OAuthStoredCredential,
): Promise<OAuthStoredCredential> {
  const existing = _refreshInFlight.get(adapter.id)
  if (existing) return existing
  const p = Promise.resolve(adapter.refresh!(ctx, cred)).finally(() => {
    _refreshInFlight.delete(adapter.id)
  })
  _refreshInFlight.set(adapter.id, p)
  return p
}

export async function registerOAuthProvidersInRuntime(runtime: { registerProvider: (id: string, cfg: any) => void; setRuntimeApiKey: (id: string, key: string) => Promise<void> }, bridge: WorkerOAuthBridge): Promise<void> {
  for (const p of bridge.providers) {
    const cfg = {
      name: p.displayName,
      authHeader: true,
      baseUrl: `${bridge.gatewayBaseUrl.replace(/\/+$/, '')}/${encodeURIComponent(p.id)}`,
      apiKey: bridge.gatewayBearer,
      api: p.api,
      models: p.models.map((m) => ({
        ...m,
        reasoning: m.reasoning ?? false,
        input: m.input ?? ['text', 'image'],
        cost: m.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: m.contextWindow ?? 128000,
        maxTokens: m.maxTokens ?? 16384,
      })),
    }
    runtime.registerProvider(p.id, cfg)
    await runtime.setRuntimeApiKey(p.id, bridge.gatewayBearer)
  }
}

export function getOAuthDataRoot(): string | undefined {
  return _dataRoot
}

export { getOAuthCredentialStore } from './storeRef'

export function disposeOAuthHost(): void {
  if (_gateway) {
    void _gateway.close().catch(() => {})
    _gateway = null
  }
  _quotaService?.dispose()
  _quotaService = null
  _pollingActive = false
  clearOAuthAdapters()
  _refreshInFlight.clear()
  _dataRoot = undefined
  setOAuthCredentialStore(undefined)
  _credStore = undefined
  _sendEvent = undefined
  _initPromise = null
}
