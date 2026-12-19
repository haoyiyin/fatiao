/**
 * FatiaoAI desktop model-sharing DTOs (Lane B1).
 *
 * These shapes are the frozen IPC contract shared with the renderer
 * (Lane B2 mirrors them verbatim in env.d.ts). The node enrollment secret
 * (`fatiao_node_*`) and OAuth tokens NEVER appear in any of these DTOs.
 */

export type SharingDisplayState = 'on' | 'paused'

export type FatiaoSharingProviderItem = {
  providerId: string
  displayName: string
  signedIn: boolean
  state: SharingDisplayState
  paused: boolean
  matchedModelCount: number
  matchedModels: string[]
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

export type FatiaoSharingStatusSnapshot = {
  fatiaoSignedIn: boolean
  desktopSharingEnabled: boolean
  enabled: boolean
  state: SharingDisplayState
  providers: FatiaoSharingProviderItem[]
  earnings: FatiaoSharingEarningsSummary | null
  payouts: FatiaoSharingPayoutItem[]
  transfers: FatiaoSharingTransferItem[]
  error?: string
}

export type RelayVendor = 'openai' | 'anthropic'

export type NativeApi = 'openai-completions' | 'anthropic-messages' | 'openai-responses'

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
