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
import type { OAuthForwardRequest, OAuthModelDef, OAuthStoredCredential } from './types'
import type { QuotaSnapshot } from './types'
import type {
  OAuthLoginContext,
  OAuthProviderStatus,
  OAuthSubscriptionAdapter,
  WorkerOAuthBridge,
  WorkerOAuthProviderConfig,
} from './types'
import { isFallbackModelList, markFallbackModelList, OAUTH_LIST_MODELS_TIMEOUT_MS, sanitizeOAuthError } from './providers/shared'
import { tryAutoConnectFatiaoAiWithSteam, getFreshFatiaoAiAccessToken, resolveFatiaoAiOrigin, redeemFatiaoAiGiftCard } from './providers/fatiaoai'
import { SharingManager, type SharingManagerDeps } from './sharing/sharingManager'
import { isEligibleProviderId } from './sharing/modelMatcher'
import { getSharingSettings } from '../../settings/store'
import type { FatiaoGiftCardRedeemResult, FatiaoSharingGiftCardItem, FatiaoSharingStatusSnapshot } from './sharing/types'
import { setOAuthCredentialStore, getOAuthCredentialStore as getRefOAuthCredentialStore } from './storeRef'
import { clearRefreshSingleFlight, singleFlightRefresh } from './providers/shared'
import { getCodexProtocolVersion, setCodexProtocolVersion, setChatgptDowngradeObserver } from './providers/chatgptSiwc'
import { CHATGPT_PROBE_FLAGSHIP_MODELS, runChatgptDowngradeProbe } from './providers/chatgptDowngrade'
import { getOmpPassClientVersion, setOmpPassClientVersion } from './providers/ompPass'
import { getGrokClientVersion, setGrokClientVersion } from './providers/grok'
import { getDeepSeekClientVersion, setDeepSeekClientVersion } from './providers/deepseek'
import { getKimiClientVersion, setKimiClientVersion } from './providers/kimi'
import { getMiniMaxClientVersion, setMiniMaxClientVersion } from './providers/minimax'
import {
  GITHUB_COPILOT_DEFAULT_PROTOCOL_CONFIG,
  getGithubCopilotProtocolConfig,
  setGithubCopilotProtocolConfig,
} from './providers/githubCopilot'
import { getMinAgyVersion, setMinAgyVersion } from './providers/antigravityUsage'
import {
  getChatgptDowngradePolicy,
  setChatgptDowngradePolicy,
} from './providers/chatgptDowngrade'
import {
  DEFAULT_DESKTOP_RUNTIME_POLICY,
  DesktopRuntimePolicyManager,
  evaluateDesktopVersionGate,
  getActiveDesktopRuntimePolicy,
  resetActiveDesktopRuntimePolicy,
  resolveCompatOverridesForModel,
  sanitizeDesktopRuntimePolicy,
  setActiveDesktopRuntimePolicy,
  type DesktopRuntimePolicy,
  type DesktopRuntimePolicySource,
  type DesktopRuntimePolicyStatus,
  type DesktopVersionGateStatus,
} from './runtimePolicy'
import { getOAuthModelOverrides, setOAuthModelOverrides } from '../../settings/store'
import {
  applyAddOAuthCustomModel,
  applyRemoveOAuthModel,
  applyRestoreOAuthModel,
  isValidOAuthModelId,
  mergeOAuthProviderModels,
} from './modelOverrides'
import type {
  OAuthApiType,
  OAuthCustomModelEntry,
  OAuthManagedModelItem,
  OAuthProviderModelOverrides,
} from './modelOverrides'

let _dataRoot: string | undefined
let _credStore: FatiaoCredentialStore | undefined
let _gateway: Awaited<ReturnType<typeof startOAuthGateway>> | null = null
let _quotaService: ReturnType<typeof createOAuthQuotaService> | null = null
let _sendEvent: ((payload: unknown) => void) | undefined
let _pollingActive = false
let _initPromise: Promise<void> | null = null
let _onBeforeProvidersChanged: (() => void) | undefined
let _fatiaoAiAutoConnectController: AbortController | null = null
let _sharingManager: SharingManager | null = null
let _appVersion: string | undefined
let _runtimePolicyManager: DesktopRuntimePolicyManager | null = null
let _lastAppliedRuntimePolicy: DesktopRuntimePolicy | null = null

/** User-facing lockout descriptor while ChatGPT is downgraded; null when healthy or settings unavailable. */
export function getChatgptDowngradeBlock(): { code: string; message: string } | null {
  try {
    if (getActiveDesktopRuntimePolicy().chatgptDowngrade.enabled === false) return null
  } catch {
    // fall through to settings check
  }
  let downgraded = false
  try {
    downgraded = getSharingSettings().chatgptDowngrade?.downgraded === true
  } catch {
    return null
  }
  if (!downgraded) return null
  return {
    code: 'E_CHATGPT_DOWNGRADED',
    message: 'E_CHATGPT_DOWNGRADED: ChatGPT account is currently downgraded; sharing and local use are paused until recovered.',
  }
}

function applyRuntimePolicyToProviders(policy: DesktopRuntimePolicy): string[] {
  const affected = new Set<string>()
  try {
    if (getDeepSeekClientVersion() !== policy.clientVersions.deepseek) {
      setDeepSeekClientVersion(policy.clientVersions.deepseek)
      affected.add('deepseek-oauth')
    }
  } catch {}
  try {
    if (getKimiClientVersion() !== policy.clientVersions.kimi) {
      setKimiClientVersion(policy.clientVersions.kimi)
      affected.add('kimi-oauth')
    }
  } catch {}
  try {
    if (getMiniMaxClientVersion() !== policy.clientVersions.minimax) {
      setMiniMaxClientVersion(policy.clientVersions.minimax)
      affected.add('minimax-oauth')
    }
  } catch {}
  try {
    const copilot = getGithubCopilotProtocolConfig()
    const desired = {
      clientVersion: policy.clientVersions.githubCopilot,
      editorVersion: policy.clientVersions.githubCopilotEditor,
      pluginVersion: policy.clientVersions.githubCopilotPlugin,
      apiVersion: policy.clientVersions.githubCopilotApiVersion,
    }
    if (
      copilot.clientVersion !== desired.clientVersion ||
      copilot.editorVersion !== desired.editorVersion ||
      copilot.pluginVersion !== desired.pluginVersion ||
      copilot.apiVersion !== desired.apiVersion
    ) {
      setGithubCopilotProtocolConfig(desired)
      affected.add('github-copilot')
    }
  } catch {}
  try {
    if (getMinAgyVersion() !== policy.clientVersions.antigravityMinAgy) {
      setMinAgyVersion(policy.clientVersions.antigravityMinAgy)
      affected.add('google-antigravity-acp')
    }
  } catch {}
  try {
    if (getCodexProtocolVersion() !== policy.clientVersions.codex) {
      setCodexProtocolVersion(policy.clientVersions.codex)
      affected.add('chatgpt-api')
    }
  } catch {}
  try {
    if (getOmpPassClientVersion() !== policy.clientVersions.omp) {
      setOmpPassClientVersion(policy.clientVersions.omp)
      affected.add('omp-pass')
    }
  } catch {}
  try {
    if (getGrokClientVersion() !== policy.clientVersions.grok) {
      setGrokClientVersion(policy.clientVersions.grok)
      affected.add('grok-oauth')
    }
  } catch {}
  try {
    const downgrade = policy.chatgptDowngrade
    const current = getChatgptDowngradePolicy()
    const desired = {
      enabled: downgrade.enabled,
      flagshipModels: [...downgrade.flagshipModels],
      autoProbeIntervalMs: Math.max(1, Math.trunc(downgrade.autoProbeIntervalHours * 3_600_000)),
      manualProbeCooldownMs: Math.max(1, Math.trunc(downgrade.manualProbeCooldownMinutes * 60_000)),
      maxAttempts: Math.max(1, Math.trunc(downgrade.maxAttempts)),
    }
    const same =
      current.enabled === desired.enabled &&
      current.autoProbeIntervalMs === desired.autoProbeIntervalMs &&
      current.manualProbeCooldownMs === desired.manualProbeCooldownMs &&
      current.maxAttempts === desired.maxAttempts &&
      JSON.stringify(current.flagshipModels) === JSON.stringify(desired.flagshipModels)
    if (!same) setChatgptDowngradePolicy(desired)
  } catch {}
  return [...affected]
}

export function getRuntimePolicyStatus(): DesktopRuntimePolicyStatus {
  const policy = _runtimePolicyManager?.getPolicy() ?? getActiveDesktopRuntimePolicy()
  const source = _runtimePolicyManager?.getSource() ?? 'default'
  let versionGate: DesktopVersionGateStatus
  try {
    versionGate = _sharingManager?.getDesktopVersionGateStatus() ?? evaluateDesktopVersionGate(_appVersion, policy.desktopRelease, false)
  } catch {
    versionGate = evaluateDesktopVersionGate(_appVersion, policy.desktopRelease, false)
  }
  return {
    policyVersion: policy.policyVersion,
    updatedAt: policy.updatedAt,
    source,
    versionGate,
  }
}

function handleHostRuntimePolicyApplied(policy: DesktopRuntimePolicy, source?: DesktopRuntimePolicySource): void {
  try {
    setActiveDesktopRuntimePolicy(policy)
  } catch {}
  const affected = applyRuntimePolicyToProviders(policy)
  const previous = _lastAppliedRuntimePolicy
  const modelRulesChanged =
    !previous ||
    JSON.stringify(previous.modelRules) !== JSON.stringify(policy.modelRules)
  if (modelRulesChanged) {
    invalidateOAuthModelsCache()
  } else {
    for (const providerId of affected) invalidateOAuthModelsCache(providerId)
    if (affected.length === 0) {
      // Version bumps that do not map to a cached provider still refresh the UI.
      invalidateOAuthModelsCache()
    }
  }
  _lastAppliedRuntimePolicy = JSON.parse(JSON.stringify(policy)) as DesktopRuntimePolicy
  notifyOAuthProvidersChanged()
  if (_sharingManager && source !== 'ws') {
    void _sharingManager.applyRuntimePolicy(policy).catch(() => {})
  }
  const status = getRuntimePolicyStatus()
  try {
    _sendEvent?.({
      type: 'runtime-policy-updated',
      versionGate: status.versionGate,
      policyVersion: status.policyVersion,
    })
  } catch {}
}

function importRuntimePolicyFallback(raw: unknown): DesktopRuntimePolicy | null {
  const root = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null
  const unwrapped = root && root.policy && typeof root.policy === 'object' ? root.policy : raw
  return sanitizeDesktopRuntimePolicy(unwrapped)
}

function policyFallbackModelsForProvider(providerId: string): OAuthModelDef[] {
  const policy = getActiveDesktopRuntimePolicy()
  const defs = policy.modelRules.fallbackModels[providerId]
  if (!Array.isArray(defs) || defs.length === 0) return []
  return defs.map((def) => ({
    id: def.id,
    name: def.name,
    api: def.api,
    ...(def.reasoning !== undefined ? { reasoning: def.reasoning } : {}),
    ...(def.contextWindow !== undefined ? { contextWindow: def.contextWindow } : {}),
    ...(def.maxTokens !== undefined ? { maxTokens: def.maxTokens } : {}),
    ...(def.compat ? { compat: { ...def.compat } } : {}),
  }))
}

function applyPolicyCompatToModels(providerId: string, models: OAuthModelDef[]): OAuthModelDef[] {
  const policy = getActiveDesktopRuntimePolicy()
  return models.map((model) => {
    const override = resolveCompatOverridesForModel(policy, providerId, model.id)
    if (!override) return model
    return {
      ...model,
      compat: { ...(model.compat ?? {}), ...override },
    }
  })
}

function createSharingManagerForHost(): SharingManager {
  let mgr: SharingManager
  mgr = new SharingManager({
    dataRoot: _dataRoot ?? '',
    clientVersion: _appVersion,
    credentialStore: _credStore as never,
    getAccessToken: async () => getFreshFatiaoAiAccessToken(_credStore as never, { dataRoot: _dataRoot }),
    listProviders: async () => listOAuthProviderStatuses().then((rows) => rows.map((r) => ({ providerId: r.providerId, displayName: r.displayName, signedIn: r.signedIn, accountLabel: r.accountLabel, defaultApi: getOAuthAdapter(r.providerId)?.defaultApi }))),
    listAdapterModels: async (providerId) => {
      const adapter = getOAuthAdapter(providerId)
      const cred = _credStore ? await _credStore.read(providerId).catch(() => undefined) : undefined
      if (!adapter || !cred || cred.type !== 'oauth') return []
      const discovered = await discoverProviderModels(adapter, cred as unknown as OAuthStoredCredential).catch(() => ({ models: [] as OAuthModelDef[] }))
      const merged = mergeOAuthProviderModels(discovered.models, getOAuthModelOverrides(adapter.id), toApiType(adapter.defaultApi), adapter.defaultModelCompat)
      return merged.effectiveModels
    },
    getCredential: async (providerId) => _credStore?.read(providerId),
    getLocalInFlightCount: (providerId) => _gateway?.getInFlightCount(providerId) ?? 0,
    callAdapter: async (providerId, args) => {
      const adapter = getOAuthAdapter(providerId)
      if (!adapter) throw new Error(`Unknown provider: ${providerId}`)
      let cred = (await _credStore?.read(providerId)) as OAuthStoredCredential | undefined
      if (!cred || cred.type !== 'oauth') throw new Error('Not signed in')
      const needs = adapter.needsRefresh?.(cred, Date.now())
      if (needs && adapter.refresh) {
        try { cred = await refreshInFlight(adapter, { dataRoot: _dataRoot ?? '', signal: args.signal }, cred) } catch {}
      }
      let current: OAuthStoredCredential = cred
      const headers: Record<string, string> = { 'content-type': 'application/json' }
      if (providerId === 'google-antigravity-acp') headers['x-fatiao-sharing'] = '1'
      const doForward = (c: OAuthStoredCredential) => adapter.forwardRequest({ dataRoot: _dataRoot ?? '', signal: args.signal, getCredential: async () => c, forceRefresh: async (used: string) => forceRefreshForAdapter(adapter, used), onResponse: async () => {} }, { method: 'POST', path: args.path, search: '', headers, body: args.body })
      return doForward(current)
    },
    refreshCredentialOnce: async (providerId, used) => {
      const adapter = getOAuthAdapter(providerId)
      if (!adapter?.refresh || !_credStore) return undefined
      const cur = (await _credStore.read(providerId)) as OAuthStoredCredential | undefined
      if (!cur || cur.type !== 'oauth') return undefined
      const usedAccess = (used as OAuthStoredCredential | undefined)?.access
      if (usedAccess && cur.access !== usedAccess) return cur
      return refreshInFlight(adapter, { dataRoot: _dataRoot ?? '', signal: AbortSignal.timeout(15000) }, cur)
    },
    refreshFatiaoQuota: async () => { await refreshOAuthQuota({ providerId: 'fatiaoai-oauth', force: true }) },
    emitEvent: (payload) => _sendEvent?.(payload),
    onChatgptDowngradeChanged: () => { notifyOAuthProvidersChanged() },
    getRuntimePolicy: () => getActiveDesktopRuntimePolicy(),
    onRuntimePolicy: (raw) => {
      if (_runtimePolicyManager) {
        _runtimePolicyManager.applyRemotePolicy(raw, { source: 'ws', force: true })
      } else {
        const sanitized = importRuntimePolicyFallback(raw)
        if (sanitized) handleHostRuntimePolicyApplied(sanitized, 'ws')
      }
    },
    onProtocolConfig: (cfg) => {
      let changed = false
      if (cfg.codexClientVersion && cfg.codexClientVersion !== getCodexProtocolVersion()) {
        setCodexProtocolVersion(cfg.codexClientVersion)
        _discoveredModelsCache.delete('chatgpt-api')
        changed = true
      }
      if (cfg.ompClientVersion && cfg.ompClientVersion !== getOmpPassClientVersion()) {
        setOmpPassClientVersion(cfg.ompClientVersion)
        _discoveredModelsCache.delete('omp-pass')
        changed = true
      }
      if (cfg.grokClientVersion && cfg.grokClientVersion !== getGrokClientVersion()) {
        setGrokClientVersion(cfg.grokClientVersion)
        _discoveredModelsCache.delete('grok-oauth')
        changed = true
      }
      if (changed) {
        notifyOAuthProvidersChanged()
        void mgr.resyncProviders().catch(() => {})
      }
    },
    onPassiveResponse: async (providerId, res) => {
      const adapter = getOAuthAdapter(providerId)
      const snap = (await adapter?.onPassiveResponse?.({ dataRoot: _dataRoot ?? '', signal: AbortSignal.timeout(15_000) }, res)) ?? null
      if (snap) await _quotaService?.recordPassiveSnapshot(snap)
      return snap
    },
    getQuotaSnapshot: (providerId) => _quotaService?.snapshots.get(providerId),
    refreshProviderQuota: async (providerId) => {
      try { await refreshOAuthQuota({ providerId, force: true, background: true }) } catch {}
      return _quotaService?.snapshots.get(providerId)
    },
    runChatgptProbe: async (opts) => {
      const adapter = getOAuthAdapter('chatgpt-api')
      const cred = _credStore ? await _credStore.read('chatgpt-api') : undefined
      if (!adapter || !cred || cred.type !== 'oauth') throw new Error('ChatGPT is not signed in')
      let current = cred as unknown as OAuthStoredCredential
      if (adapter.needsRefresh?.(current, Date.now()) && adapter.refresh) {
        try {
          current = await refreshInFlight(adapter, { dataRoot: _dataRoot ?? '', signal: AbortSignal.timeout(15_000) }, current)
        } catch {}
      }
      let requestedModel = typeof opts?.requestedModel === 'string' ? opts.requestedModel.trim() : ''
      if (!requestedModel) {
        const discovered = await discoverProviderModels(adapter, current).catch(() => ({ models: [] as OAuthModelDef[] }))
        const ids = discovered.models.map((m) => m.id)
        const flagshipModels = getChatgptDowngradePolicy().flagshipModels
        requestedModel = flagshipModels.find((id) => ids.includes(id)) ?? ids[0] ?? flagshipModels[0] ?? 'gpt-5.4'
      }
      return runChatgptDowngradeProbe({
        requestedModel,
        forwardRequest: async (req) =>
          adapter.forwardRequest(
            {
              dataRoot: _dataRoot ?? '',
              signal: AbortSignal.timeout(45_000),
              getCredential: async () => current,
              forceRefresh: async (used) => forceRefreshForAdapter(adapter, used),
              onResponse: async () => {},
            },
            req,
          ),
      })
    },
  })
  return mgr
}

async function forceRefreshForAdapter(adapter: OAuthSubscriptionAdapter, usedAccess: string): Promise<OAuthStoredCredential> {
  const cur = _credStore ? await _credStore.read(adapter.id) : undefined
  if (!cur || cur.type !== 'oauth') throw new Error('Not signed in')
  const oauth = cur as unknown as OAuthStoredCredential
  if (oauth.access !== usedAccess) return oauth
  if (!adapter.refresh) return oauth
  return refreshInFlight(adapter, { dataRoot: _dataRoot ?? '', signal: AbortSignal.timeout(15000) }, oauth)
}

export function getSharingManager(): SharingManager | null { return _sharingManager }
export async function sharingGetStatus(opts?: { refresh?: boolean }): Promise<FatiaoSharingStatusSnapshot> {
  if (!_sharingManager) _sharingManager = createSharingManagerForHost()
  return _sharingManager.getStatus(opts)
}
export async function sharingSetEnabled(enabled: boolean): Promise<FatiaoSharingStatusSnapshot> {
  if (!_sharingManager) _sharingManager = createSharingManagerForHost()
  return _sharingManager.setEnabled(enabled)
}
export async function sharingSetProviderPaused(providerId: string, paused: boolean): Promise<FatiaoSharingStatusSnapshot> {
  if (!_sharingManager) _sharingManager = createSharingManagerForHost()
  return _sharingManager.setProviderPaused(providerId, paused)
}
export async function sharingSendPayoutAddressCode(params: { email?: string; destinationAddress?: string }) {
  if (!_sharingManager) _sharingManager = createSharingManagerForHost()
  return _sharingManager.sendPayoutAddressCode(params)
}
export async function sharingSetPayoutAddress(params: { destinationAddress: string; code: string; email?: string }) {
  if (!_sharingManager) _sharingManager = createSharingManagerForHost()
  return _sharingManager.setPayoutAddress(params)
}
export async function sharingRequestPayout(params: { amountUsd: string; destinationAddress?: string; idempotencyKey?: string }) {
  if (!_sharingManager) _sharingManager = createSharingManagerForHost()
  return _sharingManager.requestPayout(params)
}
export async function sharingTransferToBalance(params: { amountUsd: string; idempotencyKey?: string }) {
  if (!_sharingManager) _sharingManager = createSharingManagerForHost()
  return _sharingManager.transferToBalance(params)
}
export async function sharingListGiftCards(): Promise<{
  giftCards: FatiaoSharingGiftCardItem[]
  activeCount: number
  maxActive: number
  minAmountUnits: string
  minAmountUsd: string
  status: FatiaoSharingStatusSnapshot
}> {
  if (!_sharingManager) _sharingManager = createSharingManagerForHost()
  return _sharingManager.listGiftCards()
}
export async function sharingCreateGiftCard(params: { amountUsd: string; note?: string; idempotencyKey?: string }) {
  if (!_sharingManager) _sharingManager = createSharingManagerForHost()
  return _sharingManager.createGiftCard(params)
}
export async function sharingDeleteGiftCard(params: { id: string }) {
  if (!_sharingManager) _sharingManager = createSharingManagerForHost()
  return _sharingManager.deleteGiftCard(params)
}
export async function fatiaoAiRedeemGiftCard(params: { code: string }): Promise<FatiaoGiftCardRedeemResult> {
  const result = await redeemFatiaoAiGiftCard(_credStore, { code: params.code, dataRoot: _dataRoot })
  try { await refreshOAuthQuota({ providerId: 'fatiaoai-oauth', force: true }) } catch {}
  if (_sharingManager) {
    try { await _sharingManager.getStatus({ refresh: true }) } catch {}
  }
  return result
}
export async function pauseSharingForSuspend(): Promise<void> { await _sharingManager?.pauseForSuspend().catch(() => {}) }
export async function resumeSharingAfterSuspend(): Promise<void> { await _sharingManager?.resumeFromSuspend().catch(() => {}) }
export async function sharingSetProviderLimits(params: { providerId: string; maxConcurrency: number; maxRpm: number }): Promise<FatiaoSharingStatusSnapshot> {
  if (!_sharingManager) _sharingManager = createSharingManagerForHost()
  return _sharingManager.setProviderLimits(params.providerId, { maxConcurrency: params.maxConcurrency, maxRpm: params.maxRpm })
}
export async function sharingSetProviderExcludedModels(params: { providerId: string; excludedModels: string[] }): Promise<FatiaoSharingStatusSnapshot> {
  if (!_sharingManager) _sharingManager = createSharingManagerForHost()
  return _sharingManager.setProviderExcludedModels(params.providerId, params.excludedModels)
}
export async function sharingRecheckChatgptDowngrade() {
  if (!_sharingManager) _sharingManager = createSharingManagerForHost()
  return _sharingManager.recheckChatgptDowngrade()
}

/** How long a discovered model list stays usable before `/models` is asked again. */
export const OAUTH_MODELS_CACHE_TTL_MS = 5 * 60 * 1000

/**
 * Per-provider cache of discovered models.
 *
 * Why: the worker bridge is rebuilt on every turn, and each rebuild used to pay a
 * full `/models` round-trip per signed-in provider (1–10 s) before the composer
 * could show a model list. Discovery is user-invisible state, so a short-lived
 * cache is enough — login/logout, an explicit refresh from the model-management
 * UI (`invalidateOAuthModelsCache`) and host dispose clear it eagerly.
 */
const _discoveredModelsCache = new Map<string, { models: OAuthModelDef[]; fetchedAt: number }>()

/** Signature of the model list last applied to ModelRuntime, per provider. */
const _lastAppliedModelsSig = new Map<string, string>()

/** Last emitted exhausted-quota fingerprint per provider, used to trigger sharing sync on change. */
const _lastQuotaBackoffFingerprint = new Map<string, string>()

function modelsSignature(models: readonly OAuthModelDef[]): string {
  return JSON.stringify(
    models.map((m) => [
      m.id,
      m.name,
      m.api ?? null,
      m.reasoning ?? null,
      m.input ? [...m.input] : null,
      m.contextWindow ?? null,
      m.maxTokens ?? null,
      m.compat ?? null,
      m.thinkingLevelMap ?? null,
    ]),
  )
}

/**
 * Sync externally discovered models (e.g. FatiaoAI public catalog) into the
 * discovered-model cache. If the list differs from what was last registered
 * in ModelRuntime, invalidate the runtime immediately.
 */
export function syncDiscoveredOAuthModels(providerId: string, models: readonly OAuthModelDef[]): { changed: boolean } {
  const id = typeof providerId === 'string' ? providerId.trim() : ''
  if (id.length === 0 || models.length === 0) return { changed: false }
  const nextSig = modelsSignature(models)
  const cached = _discoveredModelsCache.get(id)
  const prevSig = _lastAppliedModelsSig.get(id) ?? (cached ? modelsSignature(cached.models) : undefined)
  _discoveredModelsCache.set(id, {
    models: models.map((m) => ({ ...m, ...(m.input ? { input: [...m.input] } : {}) })),
    fetchedAt: Date.now(),
  })
  _lastAppliedModelsSig.set(id, nextSig)
  if (prevSig !== undefined && prevSig !== nextSig) {
    _onBeforeProvidersChanged?.()
    return { changed: true }
  }
  return { changed: false }
}

/**
 * Drop one provider's discovered-model cache entry, or the whole cache.
 *
 * Called by login/logout/dispose (state changed under us) and by the IPC refresh
 * path (the user asked for a fresh `/models` answer).
 */
export function invalidateOAuthModelsCache(providerId?: string): void {
  if (typeof providerId === 'string' && providerId.trim().length > 0) {
    _discoveredModelsCache.delete(providerId.trim())
    _lastAppliedModelsSig.delete(providerId.trim())
    return
  }
  _discoveredModelsCache.clear()
  _lastAppliedModelsSig.clear()
}

/**
 * Coerce an adapter's `defaultApi` (a plain string on the adapter type) into one
 * of the three wire API families the merge layer understands. An unrecognized
 * value falls back to chat-completions, the same default the bridge uses.
 */
function toApiType(api: unknown): OAuthApiType {
  return api === 'openai-completions' || api === 'openai-responses' || api === 'anthropic-messages'
    ? api
    : 'openai-completions'
}

export function configureOAuthHost(
  dataRoot: string,
  opts?: { sendEvent?: (payload: unknown) => void; credentialStore?: FatiaoCredentialStore; appVersion?: string },
): void {
  _dataRoot = dataRoot
  _sendEvent = opts?.sendEvent
  _appVersion = opts?.appVersion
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
    const policyManager = new DesktopRuntimePolicyManager({
      dataRoot: _dataRoot!,
      onPolicyApplied: (policy, meta) => { handleHostRuntimePolicyApplied(policy, meta?.source) },
    })
    _runtimePolicyManager = policyManager
    try {
      await policyManager.init()
    } catch {
      // Policy cache/fetch are best-effort and must never block host startup.
    }
    const initialPolicy = policyManager.getPolicy()
    setActiveDesktopRuntimePolicy(initialPolicy)
    applyRuntimePolicyToProviders(initialPolicy)
    _lastAppliedRuntimePolicy = JSON.parse(JSON.stringify(initialPolicy)) as DesktopRuntimePolicy
    const gateway = await startOAuthGateway({
      dataRoot: _dataRoot!,
      credentialStore: _credStore!,
      isProviderBlocked: (providerId) => (providerId === 'chatgpt-api' ? getChatgptDowngradeBlock() : null),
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
      // Delegate to the single-flight helper. NEVER wrap adapter.refresh() in
      // _credStore.modify(): refresh() calls store.modify() itself and the
      // store's per-provider chain is non-reentrant, so wrapping deadlocks.
      refreshCredential: async (providerId, cred) => {
        const adapter = getOAuthAdapter(providerId)
        if (!adapter?.refresh) return cred
        return refreshInFlight(
          adapter,
          { dataRoot: _dataRoot!, signal: AbortSignal.timeout(15_000) },
          cred,
        )
      },
      onSnapshotUpdated: (snap) => {
        _sendEvent?.({ type: 'oauth_quota_updated', providerId: snap.providerId, snapshot: snap })
        if (_sharingManager && isEligibleProviderId(snap.providerId)) {
          _sharingManager.evaluateQuotaBackoff(snap.providerId, snap)
          void _sharingManager.handleQuotaSnapshotUpdated(snap).catch(() => {})
          const nextFp = (Array.isArray(snap.windows) ? snap.windows : [])
            .filter((w) => !w.aside && ((Number.isFinite(Number(w.used)) && Number(w.used) >= 95) || w.status === 'rejected'))
            .map((w) => `${w.pool ?? ''}:${w.id}`)
            .sort()
            .join('|')
          const prev = _lastQuotaBackoffFingerprint.get(snap.providerId)
          _lastQuotaBackoffFingerprint.set(snap.providerId, nextFp)
          if (_sharingManager.isConnected() && nextFp !== prev && (prev !== undefined || nextFp !== '')) {
            void _sharingManager.sync().catch(() => {})
          }
        }
      },
      onPassiveQuota: (snap) => {
        // duplicate removed
      },
    })
    if (!_sharingManager) {
      _sharingManager = createSharingManagerForHost()
      if (getSharingSettings().enabled) {
        void _sharingManager.reconcileAndConnect().catch(() => {})
      }
    }
    // Always arm the 72h automatic downgrade probe, even when sharing is
    // disabled or the app is in headless resident-sharer mode.
    _sharingManager.startChatgptAutoProbeScheduler()
    _sharingManager.startAutoResumeScheduler()
    setChatgptDowngradeObserver((obs) => {
      if (!_sharingManager) _sharingManager = createSharingManagerForHost()
      void _sharingManager.handleChatgptObservation(obs).catch(() => {})
    })
    _fatiaoAiAutoConnectController = new AbortController()
    void tryAutoConnectFatiaoAiWithSteam({
      dataRoot: _dataRoot!,
      credStore: _credStore!,
      loginProvider: (id, loginCtx) => loginOAuthProvider(id, loginCtx),
      signal: _fatiaoAiAutoConnectController.signal,
    }).catch(() => {})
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
      subscribeUrl: adapter.subscribeUrl,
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
  // A manual FatiaoAI login supersedes any in-flight background auto-connect:
  // abort it so its late credential write cannot clobber the manual sign-in.
  // The background path itself passes `autoConnect: true` on the context.
  const isAutoConnect = (loginCtx as OAuthLoginContext & { autoConnect?: boolean }).autoConnect === true
  if (providerId === 'fatiaoai-oauth' && !isAutoConnect) {
    try { _fatiaoAiAutoConnectController?.abort() } catch {}
  }
  await adapter.login(loginCtx)
  invalidateOAuthModelsCache(providerId)
  if (_sharingManager) {
    _sharingManager.clearProviderRuntimeState(providerId)
    void _sharingManager.resyncProviders().catch(() => {})
  }
  if (providerId === 'chatgpt-api' && _sharingManager) {
    _sharingManager.startChatgptAutoProbeScheduler()
  }
  void _quotaService?.refreshProvider(providerId, { force: true }).catch(() => {})
  notifyOAuthProvidersChanged(opts?.beforeNotify)
}

export async function logoutOAuthProvider(providerId: string, opts?: { beforeNotify?: () => void }): Promise<void> {
  // Logout must cancel a racing background auto-connect before it can
  // resurrect the just-deleted credential.
  if (providerId === 'fatiaoai-oauth') {
    try { _fatiaoAiAutoConnectController?.abort() } catch {}
  }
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
  invalidateOAuthModelsCache(providerId)
  _quotaService?.clearProvider(providerId)
  if (providerId === 'fatiaoai-oauth') {
    if (_sharingManager) await _sharingManager.deleteNodeSecretForLogout().catch(() => {})
  } else if (_sharingManager) {
    _sharingManager.clearProviderRuntimeState(providerId)
    void _sharingManager.resyncProviders().catch(() => {})
  }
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

export function refreshOAuthQuota(opts?: { providerId?: string; force?: boolean; background?: boolean }): Promise<void> {
  if (!opts?.providerId) {
    const promises: Promise<void>[] = []
    for (const adapter of listOAuthAdapters()) {
      promises.push(_quotaService?.refreshProvider(adapter.id, { force: opts?.force, background: opts?.background }) ?? Promise.resolve())
    }
    return Promise.allSettled(promises).then(() => {})
  }
  return _quotaService?.refreshProvider(opts.providerId, { force: opts.force, background: opts.background }) ?? Promise.resolve()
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
      const oauthCred = cred as OAuthStoredCredential

      // Discovery is cached (5 min) so a chat turn does NOT pay `/models` again;
      // the cache is cleared on login/logout/refresh/dispose.
      const discovered = await discoverProviderModels(adapter, oauthCred)
      _lastAppliedModelsSig.set(adapter.id, modelsSignature(discovered.models))

      // User overrides (hidden discovered models, custom additions) are applied
      // here, not only in the management UI: the picker and the worker must see
      // exactly what the user chose.
      const merged = mergeOAuthProviderModels(
        discovered.models,
        getOAuthModelOverrides(adapter.id),
        toApiType(adapter.defaultApi),
        adapter.defaultModelCompat,
      )
      // Nothing left to offer (all discovered models hidden, no custom model):
      // omit the provider instead of registering an empty model list.
      if (merged.effectiveModels.length === 0) return null
      return {
        id: adapter.id,
        displayName: adapter.displayName,
        api: adapter.defaultApi,
        models: merged.effectiveModels,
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

/** Per-phase ceiling for `/models` network calls (refresh + discovery are sequential cross-region HTTPS). */
const OAUTH_LIST_MODELS_PHASE_TIMEOUT_MS = 12_000
/** Antigravity ACP cold-starts `agy models` (~10-15s); allow 30s with headroom to fall back. */
const OAUTH_ACP_LIST_MODELS_PHASE_TIMEOUT_MS = 30_000

/**
 * Run one network phase under its own abort budget linked to the caller's signal.
 *
 * Why: discovery performs sequential HTTPS phases (pre-refresh, listModels,
 * optional 401 refresh, optional listModels retry). Sharing one timer across
 * all of them cancelled `/models` mid-flight when refresh + discovery each
 * took 4–5s, silently degrading Copilot to its static fallback list. Each
 * phase now gets a fresh timer while still honoring parent cancellation.
 */
async function withOperationTimeout<T>(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const ctrl = new AbortController()
  const onParentAbort = (): void => ctrl.abort()
  if (parentSignal) {
    if (parentSignal.aborted) ctrl.abort()
    else parentSignal.addEventListener('abort', onParentAbort, { once: true })
  }
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    return await new Promise<T>((resolve, reject) => {
      let settled = false
      const cleanup = (): void => {
        ctrl.signal.removeEventListener('abort', onPhaseAbort)
      }
      const onPhaseAbort = (): void => {
        if (settled) return
        settled = true
        cleanup()
        reject(ctrl.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
      }
      ctrl.signal.addEventListener('abort', onPhaseAbort, { once: true })
      let result: Promise<T>
      try {
        result = Promise.resolve(fn(ctrl.signal))
      } catch (err) {
        settled = true
        cleanup()
        reject(err)
        return
      }
      result.then(
        (value) => {
          if (settled) return
          settled = true
          cleanup()
          resolve(value)
        },
        (err) => {
          if (settled) return
          settled = true
          cleanup()
          reject(err)
        },
      )
      if (ctrl.signal.aborted) onPhaseAbort()
    })
  } finally {
    clearTimeout(timer)
    parentSignal?.removeEventListener('abort', onParentAbort)
  }
}

/**
 * Discover one provider's models, reusing the 5-minute cache unless forced.
 *
 * The expired-token refresh happens BEFORE listModels: an expired GitHub
 * Copilot/Claude token makes `/models` answer 401, so the provider would be
 * dropped instead of listed. Fail-soft: an offline refresh falls back to the
 * stale credential so listModels can still return its static default.
 *
 * A failed/empty discovery is NEVER cached (returned with `models: []`), so the
 * next turn retries instead of pinning an empty catalog for five minutes.
 * Offline fallback lists are also never cached, so recovery is picked up on
 * the next discovery attempt instead of pinning stale fallback models.
 */
export async function discoverProviderModels(
  adapter: OAuthSubscriptionAdapter,
  oauthCred: OAuthStoredCredential,
  opts?: { forceRefresh?: boolean; signal?: AbortSignal },
): Promise<{ models: OAuthModelDef[]; fetchedAt: number }> {
  const cached = _discoveredModelsCache.get(adapter.id)
  if (!opts?.forceRefresh && cached && Date.now() - cached.fetchedAt < OAUTH_MODELS_CACHE_TTL_MS) {
    return { models: applyPolicyCompatToModels(adapter.id, cached.models), fetchedAt: cached.fetchedAt }
  }

  const parentSignal = opts?.signal
  const listPhaseTimeoutMs =
    adapter.id === 'google-antigravity-acp' ? OAUTH_ACP_LIST_MODELS_PHASE_TIMEOUT_MS : OAUTH_LIST_MODELS_PHASE_TIMEOUT_MS
  const dataRoot = _dataRoot ?? ''
  let cred = oauthCred
  let didRefresh = false
  const needsRefresh =
    adapter.needsRefresh?.(cred, Date.now()) ??
    (cred.expires ? cred.expires - Date.now() <= 60_000 : false)
  if (needsRefresh && adapter.refresh) {
    try {
      cred = await withOperationTimeout(parentSignal, OAUTH_LIST_MODELS_TIMEOUT_MS, (signal) =>
        refreshInFlight(adapter, { dataRoot, signal }, cred))
      didRefresh = true
    } catch {
      // keep the stale credential — listModels still has a static fallback
    }
  }
  let models: OAuthModelDef[] = []
  try {
    models = (await withOperationTimeout(parentSignal, listPhaseTimeoutMs, (signal) =>
      adapter.listModels?.({ dataRoot, signal }, cred) ?? Promise.resolve([]))) ?? []
  } catch (err) {
    // A token that looked fresh locally can still be rejected upstream (401).
    // Refresh once and retry `/models`; only give up on the second failure.
    if ((err as { code?: unknown })?.code === 'E_OAUTH_EXPIRED' && !didRefresh && adapter.refresh) {
      try {
        cred = await withOperationTimeout(parentSignal, OAUTH_LIST_MODELS_TIMEOUT_MS, (signal) =>
          refreshInFlight(adapter, { dataRoot, signal }, cred))
        didRefresh = true
        models = (await withOperationTimeout(parentSignal, listPhaseTimeoutMs, (signal) =>
          adapter.listModels?.({ dataRoot, signal }, cred) ?? Promise.resolve([]))) ?? []
      } catch {
        models = []
      }
    } else {
      models = []
    }
  }
  const wasFallback = isFallbackModelList(models)
  if (models.length === 0 || wasFallback) {
    const policyFallback = policyFallbackModelsForProvider(adapter.id)
    let fallbackModels: OAuthModelDef[] = []
    if (policyFallback.length > 0) {
      const seen = new Set(policyFallback.map((m) => m.id))
      fallbackModels = [...policyFallback, ...models.filter((m) => !seen.has(m.id))]
    } else if (wasFallback) {
      fallbackModels = [...models]
    }
    if (fallbackModels.length === 0) {
      _discoveredModelsCache.delete(adapter.id)
      return { models: [], fetchedAt: Date.now() }
    }
    const withCompat = applyPolicyCompatToModels(adapter.id, fallbackModels)
    const marked = markFallbackModelList(withCompat)
    _discoveredModelsCache.delete(adapter.id)
    return { models: marked, fetchedAt: Date.now() }
  }
  models = applyPolicyCompatToModels(adapter.id, models)
  const fetchedAt = Date.now()
  _discoveredModelsCache.set(adapter.id, { models, fetchedAt })
  return { models, fetchedAt }
}

/** What the model-management modal renders for one provider. */
export interface OAuthManagedModelsSnapshot {
  providerId: string
  displayName: string
  defaultApi: OAuthApiType
  models: OAuthManagedModelItem[]
  discoveredCount: number
  customCount: number
  hiddenCount: number
  refreshedAt: number
}

function requireOAuthAdapter(providerId: string): OAuthSubscriptionAdapter {
  if (!isValidOAuthModelId(providerId)) throw new Error(`Invalid OAuth provider id: ${JSON.stringify(providerId)}`)
  const adapter = getOAuthAdapter(providerId)
  if (!adapter) throw new Error(`Unknown OAuth provider: ${providerId}`)
  return adapter
}

async function requireSignedInCredential(adapter: OAuthSubscriptionAdapter): Promise<OAuthStoredCredential> {
  const cred = await _credStore?.read(adapter.id)
  if (!cred || cred.type !== 'oauth') {
    throw new Error(`Not signed in to ${adapter.displayName}`)
  }
  return cred as OAuthStoredCredential
}

/**
 * Read side of the model-management modal: discovered models merged with the
 * user's overrides, plus the counts the header/table need.
 *
 * Throws for an unknown provider or a signed-out one — the modal only opens for a
 * connected row, so an error here is a real drift, not a UI state.
 */
export async function listOAuthManagedModels(
  providerId: string,
  opts?: { refresh?: boolean },
): Promise<OAuthManagedModelsSnapshot> {
  const adapter = requireOAuthAdapter(providerId)
  const oauthCred = await requireSignedInCredential(adapter)
  const discovered = await discoverProviderModels(adapter, oauthCred, { forceRefresh: opts?.refresh === true })
  const defaultApi = toApiType(adapter.defaultApi)
  const merged = mergeOAuthProviderModels(discovered.models, getOAuthModelOverrides(adapter.id), defaultApi, adapter.defaultModelCompat)
  return {
    providerId: adapter.id,
    displayName: adapter.displayName,
    defaultApi,
    models: merged.managedItems,
    discoveredCount: merged.discoveredCount,
    customCount: merged.customCount,
    hiddenCount: merged.hiddenCount,
    refreshedAt: discovered.fetchedAt,
  }
}

/** Add (or update) a user-defined model and un-hide its id. */
export function addOAuthCustomModel(
  providerId: string,
  input: OAuthCustomModelEntry,
  hooks?: { beforeNotify?: () => void },
): OAuthProviderModelOverrides {
  const adapter = requireOAuthAdapter(providerId)
  if (!input || typeof input !== 'object' || !isValidOAuthModelId(input.id)) {
    throw new Error(`Invalid OAuth model id: ${JSON.stringify((input as { id?: unknown } | undefined)?.id)}`)
  }
  const next = applyAddOAuthCustomModel(getOAuthModelOverrides(adapter.id), input)
  setOAuthModelOverrides(adapter.id, next)
  hooks?.beforeNotify?.()
  notifyOAuthProvidersChanged()
  return next
}

/**
 * Remove a model: a custom entry is deleted, a discovered one is hidden (the next
 * discovery would resurrect it, so deleting is not an option there).
 */
export function removeOAuthModel(
  providerId: string,
  modelId: string,
  hooks?: { beforeNotify?: () => void },
): { action: 'deleted_custom' | 'hidden_discovered'; overrides: OAuthProviderModelOverrides } {
  const adapter = requireOAuthAdapter(providerId)
  if (!isValidOAuthModelId(modelId)) throw new Error(`Invalid OAuth model id: ${JSON.stringify(modelId)}`)
  const { next, action } = applyRemoveOAuthModel(getOAuthModelOverrides(adapter.id), modelId)
  setOAuthModelOverrides(adapter.id, next)
  hooks?.beforeNotify?.()
  notifyOAuthProvidersChanged()
  return { action, overrides: next }
}

/** Restore one hidden model, or every hidden model of the provider. */
export function restoreOAuthModel(
  providerId: string,
  modelId?: string,
  hooks?: { beforeNotify?: () => void },
): OAuthProviderModelOverrides {
  const adapter = requireOAuthAdapter(providerId)
  if (modelId !== undefined && !isValidOAuthModelId(modelId)) {
    throw new Error(`Invalid OAuth model id: ${JSON.stringify(modelId)}`)
  }
  const next = applyRestoreOAuthModel(getOAuthModelOverrides(adapter.id), modelId)
  setOAuthModelOverrides(adapter.id, next)
  hooks?.beforeNotify?.()
  notifyOAuthProvidersChanged()
  return next
}

/**
 * Single-flight refresh per provider id through the shared coordinator.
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
  if (!adapter.refresh) return Promise.resolve(cred)
  return singleFlightRefresh(adapter.id, (signal) => adapter.refresh!({ ...ctx, signal }, cred), ctx.signal)
}

export async function registerOAuthProvidersInRuntime(runtime: { registerProvider: (id: string, cfg: any) => void; setRuntimeApiKey: (id: string, key: string) => Promise<void> }, bridge: WorkerOAuthBridge, opts?: { sessionId?: string }): Promise<void> {
  const sessionId = typeof opts?.sessionId === 'string' && opts.sessionId.length > 0 ? opts.sessionId : undefined
  for (const p of bridge.providers) {
    const cfg: Record<string, unknown> = {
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
    // Session identity rides as a fixed header so the gateway can route to
    // (and isolate) the right per-session adapter resource (e.g. one `agy
    // acp` subprocess per Fatiao session in the ACP pool).
    if (sessionId) cfg.headers = { 'x-fatiao-session-id': sessionId }
    runtime.registerProvider(p.id, cfg)
    await runtime.setRuntimeApiKey(p.id, bridge.gatewayBearer)
  }
}

export function getOAuthDataRoot(): string | undefined {
  return _dataRoot
}

export { getOAuthCredentialStore } from './storeRef'

/**
 * Best-effort per-session teardown fan-out: every registered adapter drops
 * whatever resources it keyed by this Fatiao session id (e.g. the adapter's
 * isolated `agy acp` subprocess in the session pool). Never throws — session
 * deletion must not fail because an adapter's teardown did.
 */
export async function disposeOAuthSession(sessionId: string): Promise<void> {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return
  for (const adapter of listOAuthAdapters()) {
    try {
      await adapter.disposeSession?.(sessionId)
    } catch {
      // best-effort: one adapter's failure must not block the others
    }
  }
}

export async function disposeOAuthHost(): Promise<void> {
  setChatgptDowngradeObserver(null)
  try { _runtimePolicyManager?.dispose() } catch {}
  _runtimePolicyManager = null
  _lastAppliedRuntimePolicy = null
  resetActiveDesktopRuntimePolicy()
  applyRuntimePolicyToProviders(DEFAULT_DESKTOP_RUNTIME_POLICY)
  if (_sharingManager) { const m = _sharingManager; _sharingManager = null; try { m.stopChatgptAutoProbeScheduler(); m.stopAutoResumeScheduler(); await m.stopAndDrain(5000).catch(() => {}) } catch {} }
  try { _fatiaoAiAutoConnectController?.abort() } catch {}
  _fatiaoAiAutoConnectController = null
  // Tear down adapter-owned subprocesses (e.g. the Antigravity ACP pool) and
  // the local OAuth gateway, AWAITING both: before-quit must not complete
  // while detached `agy` children or callback servers are still shutting
  // down. Callers that fire-and-forget wrap with Promise.resolve(...).
  const pending: Promise<unknown>[] = []
  for (const adapter of listOAuthAdapters()) {
    try {
      const result = adapter.dispose?.()
      if (result) pending.push(Promise.resolve(result))
    } catch {}
  }
  if (_gateway) {
    const gateway = _gateway
    _gateway = null
    try { pending.push(Promise.resolve(gateway.close())) } catch {}
  }
  await Promise.allSettled(pending)
  _quotaService?.dispose()
  _quotaService = null
  _pollingActive = false
  _lastAppliedModelsSig.clear()
  _lastQuotaBackoffFingerprint.clear()
  invalidateOAuthModelsCache()
  clearOAuthAdapters()
  clearRefreshSingleFlight()
  _dataRoot = undefined
  setOAuthCredentialStore(undefined)
  _credStore = undefined
  _sendEvent = undefined
  _appVersion = undefined
  _initPromise = null
}
