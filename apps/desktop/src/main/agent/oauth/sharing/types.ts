import { getActiveDesktopRuntimePolicy } from '../runtimePolicy'

/**
 * FatiaoAI desktop model-sharing DTOs (Lane B1).
 *
 * These shapes are the frozen IPC contract shared with the renderer
 * (Lane B2 mirrors them verbatim in env.d.ts). The node enrollment secret
 * (`fatiao_node_*`) and OAuth tokens NEVER appear in any of these DTOs.
 */

export type SharingDisplayState = 'on' | 'paused'
export type SharingProviderDisplayState = 'on' | 'paused' | 'cooling_down' | 'downgraded'

export const DEFAULT_PROVIDER_MAX_CONCURRENCY = 3
export const DEFAULT_PROVIDER_MAX_RPM = 20
export const MIN_PROVIDER_MAX_CONCURRENCY = 1
export const MAX_PROVIDER_MAX_CONCURRENCY = 16
export const MIN_PROVIDER_MAX_RPM = 1
export const MAX_PROVIDER_MAX_RPM = 120
export const DEEPSEEK_DEFAULT_MAX_CONCURRENCY = 500
export const DEEPSEEK_DEFAULT_MAX_RPM = 2000
export const DEEPSEEK_MAX_PROVIDER_CONCURRENCY = 500
export const DEEPSEEK_MAX_PROVIDER_RPM = 2000
export const CHATGPT_PROBE_COOLDOWN_MS = 10 * 60 * 1000
export const CHATGPT_AUTO_PROBE_INTERVAL_MS = 72 * 60 * 60 * 1000

export type ProviderSharingLimits = {
  maxConcurrency: number
  maxRpm: number
}

export const PROVIDER_DEFAULT_SHARING_LIMITS: Readonly<Record<string, ProviderSharingLimits>> = {
  'google-antigravity-acp': { maxConcurrency: 5, maxRpm: 30 },
  'deepseek-oauth': { maxConcurrency: DEEPSEEK_DEFAULT_MAX_CONCURRENCY, maxRpm: DEEPSEEK_DEFAULT_MAX_RPM },
}

export type ProviderLimitBounds = {
  minConcurrency: number
  maxConcurrency: number
  minRpm: number
  maxRpm: number
}

function activeProviderLimitRule(providerId?: string): {
  defaultConcurrency: number
  maxConcurrency: number
  defaultRpm: number
  maxRpm: number
} | undefined {
  try {
    const limits = getActiveDesktopRuntimePolicy().sharing.providerLimits
    if (providerId && Object.prototype.hasOwnProperty.call(limits, providerId)) return limits[providerId]
    if (Object.prototype.hasOwnProperty.call(limits, 'default')) return limits.default
  } catch {
    // fall back to built-in constants below
  }
  return undefined
}

export function providerLimitBounds(providerId: string): ProviderLimitBounds {
  const rule = activeProviderLimitRule(providerId)
  if (rule) {
    return {
      minConcurrency: MIN_PROVIDER_MAX_CONCURRENCY,
      maxConcurrency: Math.max(MIN_PROVIDER_MAX_CONCURRENCY, Math.trunc(rule.maxConcurrency)),
      minRpm: MIN_PROVIDER_MAX_RPM,
      maxRpm: Math.max(MIN_PROVIDER_MAX_RPM, Math.trunc(rule.maxRpm)),
    }
  }
  if (providerId === 'deepseek-oauth') {
    return {
      minConcurrency: MIN_PROVIDER_MAX_CONCURRENCY,
      maxConcurrency: DEEPSEEK_MAX_PROVIDER_CONCURRENCY,
      minRpm: MIN_PROVIDER_MAX_RPM,
      maxRpm: DEEPSEEK_MAX_PROVIDER_RPM,
    }
  }
  return {
    minConcurrency: MIN_PROVIDER_MAX_CONCURRENCY,
    maxConcurrency: MAX_PROVIDER_MAX_CONCURRENCY,
    minRpm: MIN_PROVIDER_MAX_RPM,
    maxRpm: MAX_PROVIDER_MAX_RPM,
  }
}

export function defaultProviderSharingLimits(providerId?: string): ProviderSharingLimits {
  const rule = activeProviderLimitRule(providerId)
  if (rule) {
    return {
      maxConcurrency: Math.max(1, Math.trunc(rule.defaultConcurrency)),
      maxRpm: Math.max(1, Math.trunc(rule.defaultRpm)),
    }
  }
  if (providerId && Object.prototype.hasOwnProperty.call(PROVIDER_DEFAULT_SHARING_LIMITS, providerId)) {
    return { ...PROVIDER_DEFAULT_SHARING_LIMITS[providerId] }
  }
  return { maxConcurrency: DEFAULT_PROVIDER_MAX_CONCURRENCY, maxRpm: DEFAULT_PROVIDER_MAX_RPM }
}

export type ChatgptDowngradeStatus = {
  downgraded: boolean
  requestedModel?: string
  actualModel?: string
  reason?: string
  detectedAt?: string
  source?: 'passive' | 'probe'
  lastProbeAt?: string
  probeCooldownUntil?: string
  lastAutoProbeAt?: string
}

export type ChatgptObservation = {
  kind: 'downgraded' | 'healthy'
  requestedModel: string
  actualModel?: string
  reason?: string
  source: 'passive' | 'probe'
  observedAt: string
}

export type ChatgptProbeResult = {
  downgraded: boolean
  requestedModel: string
  actualModel?: string
  reason?: string
  ttftMs?: number
  reasoningTokens?: number
}

export type ProtocolConfigUpdate = {
  codexClientVersion?: string
  ompClientVersion?: string
  grokClientVersion?: string
}

export type FatiaoSharingAvailableModelItem = {
  id: string
  displayName?: string
  enabled: boolean
  coolingDown?: boolean
}

export type FatiaoSharingProviderItem = {
  providerId: string
  displayName: string
  signedIn: boolean
  state: SharingProviderDisplayState
  paused: boolean
  matchedModelCount: number
  matchedModels: string[]
  availableModels?: FatiaoSharingAvailableModelItem[]
  excludedModels?: string[]
  maxConcurrency: number
  maxRpm: number
  maxConcurrencyLimit?: number
  maxRpmLimit?: number
  autoPauseReason?: string
  autoResumeAt?: string
  downgrade?: ChatgptDowngradeStatus
  policyDisabled?: boolean
}

export type FatiaoSharingGiftCardStatus = 'active' | 'redeemed' | 'voided'

export type FatiaoSharingGiftCardItem = {
  id: string
  code?: string | null
  codePrefix: string
  amountUnits: string
  amountUsd: string
  status: FatiaoSharingGiftCardStatus
  note: string | null
  createdAt: string
  redeemedAt: string | null
  voidedAt: string | null
}

export type FatiaoGiftCardRedeemResult = {
  redemption: {
    id: string
    codePrefix: string
    amountUnits: string
    amountUsd: string
    redeemedAt: string
  }
  balance: {
    availableUnits: string
    availableUsd: string
  }
}

export type FatiaoSharingEarningsSummary = {
  settledUsd: string
  committedUsd: string
  availableUsd: string
  availableUnits: string
  minPayoutUnits: string
  minPayoutUsd: string
  bscPayoutsEnabled: boolean
  shareBps: number
  minGiftCardUnits?: string
  minGiftCardUsd?: string
  maxActiveGiftCards?: number
  activeGiftCardCount?: number
}

export type FatiaoSharingPayoutItem = {
  id: string
  status: string
  asset: string
  chain: string
  destinationAddress: string
  grossUsd: string
  netUsd: string
  txHash: string | null
  failureReason: string | null
  createdAt: string
  completedAt: string | null
}

export type FatiaoSharingTransferItem = {
  id: string
  amountUnits: string
  amountUsd: string
  createdAt: string
}

export type DesktopSharingConfig = {
  enabled: boolean
  pausedProviders: Record<string, boolean>
  excludedModels: Record<string, string[]>
  providerLimits?: Record<string, ProviderSharingLimits>
}

export type DesktopReportedModel = {
  id: string
  displayName?: string
  enabled: boolean
  coolingDown?: boolean
}

export type DesktopReportedQuotaWindow = {
  id: string
  name: string
  used?: number
  limit?: number
  amount?: number
  unit?: string
  display?: string
  resetsAt?: string
  spanSeconds?: number
  status?: 'ok' | 'warn' | 'rejected' | 'unlimited' | 'unavailable'
  pool?: string
  model?: string
  models?: string[]
  aside?: boolean
  note?: string
}

export type DesktopReportedQuota = {
  status: 'ok' | 'unavailable' | 'expired' | 'error'
  source?: 'active' | 'passive' | 'unavailable'
  readAt?: string
  stale?: boolean
  plan?: string
  error?: string
  windows?: DesktopReportedQuotaWindow[]
}

export type DesktopReportedProvider = {
  providerId: string
  displayName: string
  maskedAccount?: string
  signedIn: boolean
  state: SharingProviderDisplayState | 'signed_out'
  paused: boolean
  autoPauseReason?: string
  autoResumeAt?: string
  models: DesktopReportedModel[]
  maxConcurrency: number
  maxRpm: number
  quota?: DesktopReportedQuota
}

export type DesktopReportedInventory = {
  reportedAt: string
  appliedConfigVersion: number
  localEnabled: boolean
  providers: DesktopReportedProvider[]
}

export type RemoteDesiredConfigPayload = {
  configVersion: number
  desiredConfig: DesktopSharingConfig
}

export type FatiaoDesktopVersionGateStatus = {
  status: 'ok' | 'update_available' | 'blocked'
  currentVersion: string
  recommendedVersion?: string
  minSharingVersion?: string
  noticeZh?: string
  noticeEn?: string
}

export type FatiaoSharingStatusSnapshot = {
  fatiaoSignedIn: boolean
  desktopSharingEnabled: boolean
  enabled: boolean
  state: SharingDisplayState
  providers: FatiaoSharingProviderItem[]
  earnings: FatiaoSharingEarningsSummary | null
  payouts: FatiaoSharingPayoutItem[]
  transfers: FatiaoSharingTransferItem[]
  payoutAddress?: string | null
  payoutAddressUpdatedAt?: string | null
  boundEmail?: string | null
  emailBound?: boolean
  giftCards?: FatiaoSharingGiftCardItem[]
  chatgptDowngrade?: ChatgptDowngradeStatus
  versionGate?: FatiaoDesktopVersionGateStatus
  policyVersion?: number
  error?: string
}

export type RelayVendor = 'openai' | 'anthropic'

export type NativeApi = 'openai-completions' | 'anthropic-messages' | 'openai-responses'

export type RelayErrorDetail = {
  adapter_id?: string
  native_api?: NativeApi
  upstream_status?: number
  error_class?: string
  retryable?: boolean
}

/** Canonical usage emitted on provider.done / provider.response. */
export type RelayUsage = {
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
}

export type RelayErrorCode =
  | 'busy'
  | 'invalid_request'
  | 'provider_unavailable'
  | 'upstream_error'
  | 'upstream_timeout'
  | 'response_too_large'
  | 'cancelled'

/** One catalog(model) -> upstream(adapter) routing row. */
export type SharableModelMapping = {
  catalogModelId: string
  upstreamModelId: string
  adapterId: string
  nativeApi: NativeApi
  /** Relay vendor the catalog entry was advertised for, when known. */
  vendor?: RelayVendor
}

export const SHARING_NODE_CREDENTIAL_KEY = 'fatiaoai-sharing-node'

export type SharingNodeSecret = {
  secret: string
  nodeId?: string
  nodePublicId?: string
}
