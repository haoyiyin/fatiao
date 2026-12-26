/**
 * OAuth types — shared DTOs and errors for the standalone OAuth gateway.
 *
 * House conventions from accountGateway.ts + credentialStore.ts:
 *  - Bearer token is process-scoped secret (never persisted, never exposed).
 *  - Credential writes go through CredentialStore.modify() only.
 *  - Error messages strip secrets; never echo upstream body or tokens.
 */

import type { Credential } from '@earendil-works/pi-ai'

export type OAuthAuthKind = 'pkce' | 'device_code' | 'cli_bridge' | 'email_password'

export type OAuthQuotaSupport = 'active' | 'passive' | 'hybrid' | 'unavailable'

export type QuotaWindowStatus = 'ok' | 'warn' | 'rejected' | 'unlimited' | 'unavailable'

export type QuotaWindow = {
  id: string
  name: string
  used?: number
  resetsAt?: string
  spanSeconds?: number
  status?: QuotaWindowStatus
  display?: string
  amount?: number
  limit?: number
  unit?: string
  pool?: string
  model?: string
  aside?: boolean
  models?: string[]
  note?: string
}

export type QuotaSnapshot = {
  providerId: string
  status: 'ok' | 'loading' | 'unavailable' | 'expired' | 'error'
  plan?: string
  accountLabel?: string
  windows: QuotaWindow[]
  source: 'active' | 'passive' | 'unavailable'
  readAt?: string
  stale?: boolean
  usageUrl?: string
  error?: string
  actionUrl?: string
  actionLabel?: string
}

export type OAuthStoredCredential = {
  type: 'oauth'
  access: string
  refresh?: string
  expires?: number
  accountLabel?: string
  plan?: string
  email?: string
  subject?: string
  clientId?: string
  hostId?: string
  idToken?: string
  region?: string
  enterpriseDomain?: string
  authMode?: string
  extra?: Record<string, unknown>
}

export type OAuthProviderStatus = {
  providerId: string
  displayName: string
  authKinds: readonly OAuthAuthKind[]
  quotaSupport: OAuthQuotaSupport
  usageUrl?: string
  subscribeUrl?: string
  signedIn: boolean
  status: 'connected' | 'signed_out' | 'expired' | 'action_required'
  accountLabel?: string
  plan?: string
  region?: string
  enterpriseDomain?: string
  error?: string
  actionUrl?: string
  actionLabel?: string
  cliAvailable?: boolean
  cliHint?: string
  modelsCount?: number
}

export type OAuthModelDef = {
  id: string
  name: string
  api?: string
  reasoning?: boolean
  input?: ('text' | 'image')[]
  contextWindow?: number
  maxTokens?: number
  cost?: {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
  }
  thinkingLevelMap?: Partial<Record<'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max', string | null>>
  compat?: Record<string, unknown>
}

export type WorkerOAuthProviderConfig = {
  id: string
  displayName: string
  api: string
  models: OAuthModelDef[]
}

export type WorkerOAuthBridge = {
  gatewayBaseUrl: string
  gatewayBearer: string
  providers: WorkerOAuthProviderConfig[]
}

export type OAuthAdapterContext = {
  dataRoot: string
  signal?: AbortSignal
  /** True for automatic background polls (quota/model refresh); adapters should avoid interactive prompts or browser launches. */
  background?: boolean
}

export type OAuthLoginPrompt = {
  type: 'text' | 'select' | 'confirm'
  message: string
  placeholder?: string
  options?: readonly { id: string; label: string; description?: string }[]
  signal?: AbortSignal
}

export type OAuthLoginNotifyEvent =
  | { type: 'auth_url'; url: string }
  | { type: 'device_code'; userCode: string; verificationUri: string; expiresIn?: number }
  | { type: 'info'; message: string }

export type OAuthLoginContext = {
  dataRoot: string
  signal: AbortSignal
  method?: string
  region?: string
  enterpriseDomain?: string
  /** Credential inputs for `email_password` providers only. Never logged. */
  email?: string
  password?: string
  /** Verification code for email-binding flows, never logged. */
  code?: string
  prompt: (p: OAuthLoginPrompt) => Promise<string>
  notify: (ev: OAuthLoginNotifyEvent) => void
  openExternal?: (url: string) => Promise<boolean> | boolean
}

export type OAuthForwardRequest = {
  method: string
  path: string
  search: string
  headers: Record<string, string>
  body: Uint8Array
}

export type OAuthGatewayOptions = {
  dataRoot: string
  credentialStore: FatiaoCredentialStore
  port?: number
  bearer?: string
  onPassiveQuota?: (snap: QuotaSnapshot) => void
  isProviderBlocked?: (providerId: string) => { code: string; message: string } | null
}

export type OAuthGateway = {
  baseUrl: string
  bearer: string
  port: number
  close: () => Promise<void>
  getInFlightCount: (providerId: string) => number
}

export type OAuthForwardContext = {
  dataRoot: string
  signal: AbortSignal
  getCredential: () => Promise<OAuthStoredCredential>
  forceRefresh: (usedAccessToken: string) => Promise<OAuthStoredCredential>
  onResponse: (res: Response) => Promise<void> | void
}

export type OAuthSubscriptionAdapter = {
  readonly id: string
  readonly displayName: string
  readonly authKinds: readonly OAuthAuthKind[]
  readonly quotaSupport: OAuthQuotaSupport
  readonly usageUrl?: string
  readonly subscribeUrl?: string
  readonly defaultApi: string
  readonly defaultModelCompat?: Record<string, unknown>
  login(ctx: OAuthLoginContext): Promise<void>
  logout?(ctx: OAuthAdapterContext): Promise<void>
  refresh?(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<OAuthStoredCredential>
  needsRefresh?(cred: OAuthStoredCredential, nowMs: number): boolean
  status?(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<{
    signedIn: boolean
    status: 'connected' | 'signed_out' | 'expired' | 'action_required'
    accountLabel?: string
    plan?: string
    error?: string
    actionUrl?: string
    actionLabel?: string
  }>
  listModels?(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<OAuthModelDef[]>
  forwardRequest(ctx: OAuthForwardContext, req: OAuthForwardRequest): Promise<Response>
  readQuota?(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<QuotaSnapshot>
  onPassiveResponse?(ctx: OAuthAdapterContext, res: Response): Promise<QuotaSnapshot | null>
  dispose?(): void | Promise<void>
  /** Tear down per-session resources (e.g. one ACP subprocess in the pool). */
  disposeSession?(sessionId: string): Promise<void> | void
}

export class OAuthCredentialExpiredError extends Error {
  readonly code = 'E_OAUTH_EXPIRED' as const
  constructor(message?: string) {
    super(message ?? 'OAuth credential expired')
    this.name = 'OAuthCredentialExpiredError'
  }
}

export type FatiaoCredentialStore = {
  read(providerId: string): Promise<Credential | undefined>
  list(): Promise<readonly { providerId: string; type: Credential['type'] }[]>
  modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
  ): Promise<Credential | undefined>
  delete(providerId: string): Promise<void>
}

/** Strip any secret substrings from err message; return concise safe string. */
export function sanitizeOAuthError(err: unknown, secrets?: readonly (string | undefined)[]): string {
  const msg = (err instanceof Error ? err.message : String(err)) ?? 'unknown error'
  if (!secrets || secrets.length === 0) return msg.slice(0, 200)
  let out = msg
  for (const s of secrets.filter((x): x is string => typeof x === 'string')) {
    if (s.length > 0) out = out.split(s).join('***')
  }
  return out.slice(0, 200)
}
