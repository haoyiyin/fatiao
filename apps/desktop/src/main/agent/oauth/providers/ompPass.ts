/**
 * OMP Pass (Stencil Cloud) OAuth adapter — id: 'omp-pass'.
 *
 * Browser PKCE sign-in against auth.stencil.so, token refresh with rotation,
 * model discovery from cloud.stencil.so, request forwarding for the OpenAI
 * completions/responses and Anthropic messages protocols, and active + passive
 * quota reporting.
 *
 * Invariants:
 *  - Credentials are persisted only via credentialStore.modify('omp-pass', …).
 *  - Loopback callback binds 127.0.0.1 and is always torn down.
 *  - Errors never echo tokens or raw upstream bodies.
 */

import * as http from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import type { Credential } from '@earendil-works/pi-ai'
import {
  OAuthCredentialExpiredError,
  type FatiaoCredentialStore,
  type OAuthAdapterContext,
  type OAuthForwardContext,
  type OAuthForwardRequest,
  type OAuthLoginContext,
  type OAuthModelDef,
  type OAuthStoredCredential,
  type OAuthSubscriptionAdapter,
  type QuotaSnapshot,
  type QuotaWindow,
} from '../types'
import { getOAuthCredentialStore } from '../storeRef'
import { markFallbackModelList, sanitizeOAuthError as sanitizeSharedError } from './shared'
import { singleFlightRefresh } from './shared'

export const OMP_PASS_PROVIDER_ID = 'omp-pass'
export const OMP_PASS_DEFAULT_CLIENT_VERSION = '19.8.2'
export const OMP_PASS_USAGE_URL = 'https://pass.omp.sh'

const DEFAULT_AUTH_BASE_URL = 'https://auth.stencil.so'
const DEFAULT_CLOUD_BASE_URL = 'https://cloud.stencil.so'
const DEFAULT_CLIENT_ID = 'omp'
const DEFAULT_CALLBACK_PORT = 54547
const SCOPES = 'openid profile email offline_access'
const REFRESH_SKEW_MS = 300_000
const LIST_MODELS_TIMEOUT_MS = 8_000
const REQUEST_TIMEOUT_MS = 15_000

let clientVersion = OMP_PASS_DEFAULT_CLIENT_VERSION

export function setOmpPassClientVersion(version: string): void {
  if (typeof version !== 'string') throw new Error('OMP Pass client version must be a string')
  const trimmed = version.trim()
  if (!trimmed) throw new Error('OMP Pass client version must not be empty')
  clientVersion = trimmed
}

export function getOmpPassClientVersion(): string {
  return clientVersion
}

function platformLabel(): string {
  return process.platform === 'win32' ? 'windows' : process.platform
}

function clientHeader(): string {
  return `omp/${getOmpPassClientVersion()} (${platformLabel()}-${process.arch})`
}

function anthropicModelMeta(id: string): Pick<OAuthModelDef, 'compat' | 'thinkingLevelMap'> | undefined {
  if (!id.toLowerCase().startsWith('anthropic/')) return undefined
  const bare = id.replace(/^anthropic\//i, '').toLowerCase()
  if (/^claude-haiku-5(?:[.-]|$)/.test(bare)) {
    return {
      compat: { forceAdaptiveThinking: true, supportsTemperature: false },
      thinkingLevelMap: { minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
    }
  }
  if (/^claude-fable-5(?:[.-]|$)/.test(bare)) {
    return {
      compat: { forceAdaptiveThinking: true, supportsTemperature: false },
      thinkingLevelMap: { off: null, xhigh: 'xhigh', max: 'max' },
    }
  }
  if (/^claude-(?:opus|sonnet)-5(?:[.-]|$)/.test(bare)) {
    return {
      compat: { forceAdaptiveThinking: true, supportsTemperature: false },
      thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
    }
  }
  if (/^claude-opus-4-[78](?:[.-]|$)/.test(bare)) {
    return {
      compat: { forceAdaptiveThinking: true, supportsTemperature: false },
      thinkingLevelMap: { xhigh: 'xhigh', max: 'max' },
    }
  }
  if (/^claude-(?:opus|sonnet)-4-6(?:[.-]|$)/.test(bare)) {
    return {
      compat: { forceAdaptiveThinking: true },
      thinkingLevelMap: { max: 'max' },
    }
  }
  return undefined
}

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isAdaptiveOnlyClaudeModel(modelId: unknown): boolean {
  if (typeof modelId !== 'string') return false
  const bare = modelId.trim().replace(/^anthropic\//i, '').toLowerCase()
  if (/^claude-(?:opus|sonnet|haiku|fable)-5(?:[.-]|$)/.test(bare)) return true
  if (/^claude-opus-4-[78](?:[.-]|$)/.test(bare)) return true
  return false
}

function normalizeMessagesBody(bodyBytes: Buffer | undefined): Buffer | undefined {
  if (!bodyBytes || bodyBytes.byteLength === 0) return bodyBytes
  let parsed: unknown
  try {
    parsed = JSON.parse(bodyBytes.toString('utf8'))
  } catch {
    return bodyBytes
  }
  if (!isPlainObj(parsed)) return bodyBytes
  if (!isAdaptiveOnlyClaudeModel(parsed.model)) return bodyBytes
  let mutated = false
  if (isPlainObj(parsed.thinking) && parsed.thinking.type === 'enabled') {
    const nextThinking: Record<string, unknown> = { type: 'adaptive' }
    if (typeof parsed.thinking.display === 'string' && parsed.thinking.display.trim()) {
      nextThinking.display = parsed.thinking.display
    }
    const budget = finiteNumber(parsed.thinking.budget_tokens)
    parsed.thinking = nextThinking
    const existingOutputConfig = isPlainObj(parsed.output_config) ? parsed.output_config : undefined
    const existingEffort =
      existingOutputConfig && typeof existingOutputConfig.effort === 'string' && existingOutputConfig.effort.trim()
        ? existingOutputConfig.effort
        : undefined
    if (!existingEffort && budget !== undefined && budget > 0) {
      const effort = budget <= 2048 ? 'low' : budget <= 8192 ? 'medium' : budget <= 16384 ? 'high' : 'max'
      parsed.output_config = { ...(isPlainObj(parsed.output_config) ? parsed.output_config : {}), effort }
    }
    mutated = true
  }
  if (parsed.temperature !== undefined) {
    delete parsed.temperature
    mutated = true
  }
  return mutated ? Buffer.from(JSON.stringify(parsed), 'utf8') : bodyBytes
}

export const OMP_PASS_FALLBACK_MODELS: readonly OAuthModelDef[] = [
  {
    id: 'openai/gpt-6.3-astra',
    name: 'GPT-6.3 Astra',
    api: 'openai-responses',
    reasoning: true,
    input: ['text', 'image'],
    contextWindow: 400_000,
    maxTokens: 128_000,
  },
  {
    id: 'openai/gpt-6.2-sol',
    name: 'GPT-6.2 Sol',
    api: 'openai-responses',
    reasoning: true,
    input: ['text', 'image'],
    contextWindow: 400_000,
    maxTokens: 128_000,
  },
  {
    id: 'anthropic/claude-opus-5-5',
    name: 'Claude Opus 5.5',
    api: 'anthropic-messages',
    reasoning: true,
    input: ['text', 'image'],
    contextWindow: 200_000,
    maxTokens: 64_000,
    ...(anthropicModelMeta('anthropic/claude-opus-5-5') ?? {}),
  },
  {
    id: 'anthropic/claude-sonnet-5-5',
    name: 'Claude Sonnet 5.5',
    api: 'anthropic-messages',
    reasoning: true,
    input: ['text', 'image'],
    contextWindow: 200_000,
    maxTokens: 64_000,
    ...(anthropicModelMeta('anthropic/claude-sonnet-5-5') ?? {}),
  },
  {
    id: 'anthropic/claude-haiku-5-5',
    name: 'Claude Haiku 5.5',
    api: 'anthropic-messages',
    reasoning: true,
    input: ['text', 'image'],
    contextWindow: 200_000,
    maxTokens: 64_000,
    ...(anthropicModelMeta('anthropic/claude-haiku-5-5') ?? {}),
  },
  {
    id: 'google/gemini-4-neon',
    name: 'Gemini 4 Neon',
    api: 'openai-completions',
    reasoning: true,
    input: ['text', 'image'],
    contextWindow: 1_000_000,
    maxTokens: 65_536,
  },
  {
    id: 'google/gemini-4-carbon',
    name: 'Gemini 4 Carbon',
    api: 'openai-completions',
    reasoning: true,
    input: ['text', 'image'],
    contextWindow: 1_000_000,
    maxTokens: 65_536,
  },
  {
    id: 'google/gemini-4-hydrogen',
    name: 'Gemini 4 Hydrogen',
    api: 'openai-completions',
    reasoning: true,
    input: ['text', 'image'],
    contextWindow: 1_000_000,
    maxTokens: 65_536,
  },
  {
    id: 'deepseek/deepseek-v4.1-flash',
    name: 'DeepSeek V4.1 Flash',
    api: 'openai-completions',
    reasoning: true,
    input: ['text'],
    contextWindow: 128_000,
    maxTokens: 32_768,
  },
]

export interface OmpPassAdapterOptions {
  authBaseUrl?: string
  cloudBaseUrl?: string
  clientId?: string
  callbackPort?: number
  fetchImpl?: typeof fetch
  nowMs?: () => number
  credentialStore?: FatiaoCredentialStore
}

type FetchLike = typeof fetch

function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {}
}

function finiteNumber(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    if (Number.isFinite(n)) return n
  }
  return undefined
}

function round1(v: number): number {
  return Math.round(v * 10) / 10
}

function clampPercent(v: number): number {
  return round1(Math.min(100, Math.max(0, v)))
}

function thresholdStatus(used: number): QuotaWindow['status'] {
  if (used >= 100) return 'rejected'
  if (used >= 80) return 'warn'
  return 'ok'
}

function toIsoReset(v: unknown): string | undefined {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
    const ms = v < 1e12 ? v * 1000 : v
    const d = new Date(ms)
    if (Number.isFinite(d.getTime())) return d.toISOString()
    return undefined
  }
  if (typeof v === 'string' && v.trim() !== '') {
    const trimmed = v.trim()
    const asNum = Number(trimmed)
    if (Number.isFinite(asNum) && asNum > 0) return toIsoReset(asNum)
    const parsed = Date.parse(trimmed)
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
  }
  return undefined
}

function sanitizeMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return sanitizeSharedError(raw)
}

function base64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function parseTokenError(text: string): { code?: string; message: string } {
  const trimmed = text.trim()
  if (!trimmed) return { message: '' }
  try {
    const data = asRecord(JSON.parse(trimmed))
    const nested = asRecord(data.error)
    const code =
      (typeof data.error === 'string' ? data.error : undefined) ??
      (typeof data.code === 'string' ? data.code : undefined) ??
      (typeof nested.code === 'string' ? nested.code : undefined) ??
      (typeof nested.type === 'string' ? nested.type : undefined)
    const desc =
      (typeof data.error_description === 'string' ? data.error_description : undefined) ??
      (typeof data.message === 'string' ? data.message : undefined) ??
      (typeof nested.message === 'string' ? nested.message : undefined) ??
      trimmed
    return { code: code?.toLowerCase(), message: sanitizeSharedError(desc) }
  } catch {
    return { message: sanitizeSharedError(trimmed) }
  }
}

const EXPIRY_CODES = new Set(['invalid_grant', 'invalid_token', 'unauthorized_client', 'invalid_client'])

function apiForModelId(id: string): string {
  if (id.startsWith('openai/')) return 'openai-responses'
  if (id.startsWith('anthropic/')) return 'anthropic-messages'
  return 'openai-completions'
}

function mapLiveModel(entry: unknown): OAuthModelDef | undefined {
  if (!entry || typeof entry !== 'object') return undefined
  const e = entry as Record<string, unknown>
  if (e.available === false) return undefined
  const caps = Array.isArray(e.capabilities)
    ? e.capabilities.filter((c): c is string => typeof c === 'string').map((c) => c.toLowerCase())
    : undefined
  if (caps && !caps.includes('streaming')) return undefined
  const id = (typeof e.id === 'string' ? e.id : typeof e.name === 'string' ? e.name : '').trim()
  if (!id) return undefined
  const displayName =
    (typeof e.display_name === 'string' && e.display_name.trim()) ||
    (typeof e.displayName === 'string' && e.displayName.trim()) ||
    (typeof e.name === 'string' && e.name.trim() && e.name.trim() !== id ? e.name.trim() : id)
  const reasoning =
    (typeof e.reasoning === 'boolean' ? e.reasoning : undefined) ??
    (caps ? caps.includes('reasoning') : undefined)
  const vision =
    (typeof e.vision === 'boolean' ? e.vision : undefined) ??
    (caps ? caps.includes('vision') || caps.includes('image') : undefined)
  const contextWindow = finiteNumber(e.contextWindow) ?? finiteNumber(e.context_window)
  const maxTokens = finiteNumber(e.maxTokens) ?? finiteNumber(e.max_tokens)
  const model: OAuthModelDef = {
    id,
    name: displayName,
    api: apiForModelId(id),
    ...(reasoning !== undefined ? { reasoning } : {}),
    input: vision ? ['text', 'image'] : ['text'],
    ...(contextWindow !== undefined && contextWindow > 0 ? { contextWindow } : {}),
    ...(maxTokens !== undefined && maxTokens > 0 ? { maxTokens } : {}),
    ...(anthropicModelMeta(id) ?? {}),
  }
  return model
}

function parseQuotaWindow(
  raw: unknown,
  fixed: { id: string; name: string; spanSeconds: number },
): QuotaWindow | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const w = raw as Record<string, unknown>
  const frac = finiteNumber(w.usedFraction) ?? finiteNumber(w.used_fraction)
  if (frac === undefined) return undefined
  const used = clampPercent(frac * 100)
  const resetsAt = toIsoReset(w.resetsAt ?? w.resets_at ?? w.reset)
  const rawStatus = typeof w.status === 'string' ? w.status.toLowerCase() : ''
  let status: QuotaWindow['status']
  if (rawStatus === 'exhausted') status = 'rejected'
  else if (rawStatus === 'warning' || rawStatus === 'warn') status = 'warn'
  else status = thresholdStatus(used)
  const out: QuotaWindow = {
    id: fixed.id,
    name: fixed.name,
    used,
    spanSeconds: fixed.spanSeconds,
    status,
  }
  if (resetsAt) out.resetsAt = resetsAt
  return out
}

function parseUsageSnapshot(
  payload: unknown,
  opts: { nowMs: number; accountLabel?: string },
): QuotaSnapshot {
  const root = asRecord(payload)
  const windowsObj = asRecord(root.windows)
  const windows: QuotaWindow[] = []
  const fiveH = parseQuotaWindow(windowsObj.rolling5h, { id: '5h', name: '5 Hour', spanSeconds: 18_000 })
  if (fiveH) windows.push(fiveH)
  const weekly = parseQuotaWindow(windowsObj.weekly7d, { id: '7d', name: 'Weekly', spanSeconds: 604_800 })
  if (weekly) windows.push(weekly)

  let plan: string | undefined
  if (root.plan && typeof root.plan === 'object') {
    const p = root.plan as Record<string, unknown>
    const planName = typeof p.name === 'string' ? p.name.trim() : ''
    const planStatus = typeof p.status === 'string' ? p.status.toLowerCase() : undefined
    if (planName && planStatus !== 'none') plan = planName
  } else if (typeof root.plan === 'string' && root.plan.trim()) {
    plan = root.plan.trim()
  }

  const email = typeof root.email === 'string' && root.email.trim() ? root.email.trim() : opts.accountLabel
  return {
    providerId: OMP_PASS_PROVIDER_ID,
    status: windows.length > 0 ? 'ok' : 'unavailable',
    ...(plan ? { plan } : {}),
    ...(email ? { accountLabel: email } : {}),
    windows,
    source: windows.length > 0 ? 'active' : 'unavailable',
    readAt: new Date(opts.nowMs).toISOString(),
    usageUrl: OMP_PASS_USAGE_URL,
  }
}

function parsePassiveFraction(raw: string | null): number | undefined {
  if (raw === null) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const n = Number(trimmed)
  if (!Number.isFinite(n)) return undefined
  const percent = n <= 1 ? n * 100 : n
  return clampPercent(percent)
}

function parseRedirectInput(value: string, expectedState: string): string | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  let code: string | null = null
  let state: string | null = null
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      throw new Error('Invalid redirect URL')
    }
    const err = parsed.searchParams.get('error')
    if (err) {
      const desc = parsed.searchParams.get('error_description')
      throw new Error(sanitizeSharedError(`Sign-in failed: ${err}${desc ? ` (${desc})` : ''}`))
    }
    code = parsed.searchParams.get('code')
    state = parsed.searchParams.get('state')
  } else if (trimmed.includes('#')) {
    const idx = trimmed.indexOf('#')
    code = trimmed.slice(0, idx)
    state = trimmed.slice(idx + 1)
  } else {
    code = trimmed
  }
  if (!code || !code.trim()) throw new Error('Missing authorization code')
  if (state !== null && state !== expectedState) throw new Error('OAuth state mismatch')
  return code.trim()
}

function makeAbortError(): Error {
  const err = new Error('Login cancelled')
  err.name = 'AbortError'
  return err
}

export function createOmpPassOAuthAdapter(opts?: OmpPassAdapterOptions): OAuthSubscriptionAdapter {
  const authBaseUrl = (opts?.authBaseUrl ?? DEFAULT_AUTH_BASE_URL).replace(/\/+$/, '')
  const cloudBaseUrl = (opts?.cloudBaseUrl ?? DEFAULT_CLOUD_BASE_URL).replace(/\/+$/, '')
  const clientId = opts?.clientId ?? DEFAULT_CLIENT_ID
  const callbackPort = opts?.callbackPort ?? DEFAULT_CALLBACK_PORT
  const nowMs = opts?.nowMs ?? ((): number => Date.now())
  const fetchFn: FetchLike =
    opts?.fetchImpl ??
    (((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init)) as FetchLike)

  const activeServers = new Set<http.Server>()
  const etagCache = new Map<string, { etag: string; snapshot: QuotaSnapshot }>()

  const resolveStore = (ctx?: unknown): FatiaoCredentialStore | undefined =>
    opts?.credentialStore ??
    (ctx as { credentialStore?: FatiaoCredentialStore } | undefined)?.credentialStore ??
    getOAuthCredentialStore()

  const abortAwareTimeout = (parent?: AbortSignal, timeoutMs = REQUEST_TIMEOUT_MS): AbortSignal => {
    const timeout = AbortSignal.timeout(timeoutMs)
    if (!parent) return timeout
    return AbortSignal.any([parent, timeout])
  }

  const postRefreshToken = async (
    refreshToken: string,
    signal: AbortSignal,
  ): Promise<{ access: string; refresh?: string; expiresIn?: number }> => {
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: clientId,
    }).toString()
    let res: Response
    try {
      res = await fetchFn(`${authBaseUrl}/oauth/token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
          'X-Stencil-Client': clientHeader(),
        },
        body,
        redirect: 'error',
        signal,
      })
    } catch (e) {
      throw new Error(`OMP Pass token refresh failed: ${sanitizeMessage(e)}`)
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      const parsed = parseTokenError(text)
      if (
        (res.status === 400 || res.status === 401) &&
        parsed.code !== undefined &&
        EXPIRY_CODES.has(parsed.code)
      ) {
        throw new OAuthCredentialExpiredError(
          sanitizeSharedError(`OMP Pass credentials expired (${res.status}: ${parsed.code})`),
        )
      }
      throw new Error(sanitizeSharedError(`OMP Pass token refresh failed (${res.status})`))
    }
    const data = asRecord(await res.json().catch(() => ({})))
    const access = typeof data.access_token === 'string' ? data.access_token : ''
    if (!access) throw new Error('OMP Pass token refresh returned no access token')
    return {
      access,
      refresh: typeof data.refresh_token === 'string' && data.refresh_token ? data.refresh_token : undefined,
      expiresIn: finiteNumber(data.expires_in),
    }
  }

  const refreshCredential = async (
    ctx: OAuthAdapterContext,
    cred: OAuthStoredCredential,
  ): Promise<OAuthStoredCredential> => {
    const store = resolveStore(ctx)
    if (!store) throw new Error('No credential store available')
    try {
      return await singleFlightRefresh(
        OMP_PASS_PROVIDER_ID,
        async (sharedSignal): Promise<OAuthStoredCredential> => {
          const storedRaw = await store.read(OMP_PASS_PROVIDER_ID)
          if (storedRaw && storedRaw.type === 'oauth') {
            const stored = storedRaw as unknown as OAuthStoredCredential
            if (
              stored.access !== cred.access ||
              (stored.refresh ?? '') !== (cred.refresh ?? '')
            ) {
              return stored
            }
          }
          const snapshot: OAuthStoredCredential =
            storedRaw && storedRaw.type === 'oauth'
              ? (storedRaw as unknown as OAuthStoredCredential)
              : cred
          if (!snapshot.refresh) {
            throw new OAuthCredentialExpiredError('No refresh token available')
          }
          const token = await postRefreshToken(
            snapshot.refresh,
            abortAwareTimeout(sharedSignal),
          )
          const nextExpires = nowMs() + (token.expiresIn ?? 3600) * 1000
          let saved: OAuthStoredCredential | undefined
          await store.modify(OMP_PASS_PROVIDER_ID, async (current: Credential | undefined) => {
            if (!current || current.type !== 'oauth') return current
            const c = current as unknown as OAuthStoredCredential
            const updated: OAuthStoredCredential = {
              ...c,
              type: 'oauth',
              access: token.access,
              refresh: token.refresh ?? snapshot.refresh,
              expires: nextExpires,
            }
            saved = updated
            return updated as unknown as Credential
          })
          if (!saved) {
            throw new OAuthCredentialExpiredError('OMP Pass account signed out')
          }
          return saved
        },
        ctx.signal,
      )
    } catch (e) {
      if (e instanceof OAuthCredentialExpiredError) throw e
      throw new Error(`Refresh error: ${sanitizeMessage(e)}`)
    }
  }

  const startCallbackServer = async (
    preferredPort: number,
    state: string,
    signal: AbortSignal,
  ): Promise<{
    server: http.Server
    port: number
    result: Promise<string>
  }> => {
    let resolveCode!: (code: string) => void
    let rejectCode!: (err: Error) => void
    const result = new Promise<string>((resolve, reject) => {
      resolveCode = resolve
      rejectCode = reject
    })
    // Avoid unhandled rejection if nobody awaits yet.
    result.catch(() => {})

    const server = http.createServer((req, res) => {
      try {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (req.method !== 'GET' || url.pathname !== '/callback') {
          res.statusCode = 404
          res.setHeader('Content-Type', 'text/plain')
          res.end('Not found')
          return
        }
        const err = url.searchParams.get('error')
        if (err) {
          const desc = url.searchParams.get('error_description')
          res.statusCode = 400
          res.setHeader('Content-Type', 'text/plain')
          res.end('Sign-in failed. You can close this window.')
          rejectCode(new Error(sanitizeSharedError(`Sign-in failed: ${err}${desc ? ` (${desc})` : ''}`)))
          return
        }
        const code = url.searchParams.get('code')
        const gotState = url.searchParams.get('state')
        if (gotState !== state) {
          res.statusCode = 400
          res.setHeader('Content-Type', 'text/plain')
          res.end('Invalid state. You can close this window.')
          rejectCode(new Error('OAuth state mismatch'))
          return
        }
        if (!code) {
          res.statusCode = 400
          res.setHeader('Content-Type', 'text/plain')
          res.end('Missing code. You can close this window.')
          rejectCode(new Error('Missing authorization code'))
          return
        }
        res.statusCode = 200
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        res.end('<!doctype html><html><body>Sign-in complete. You can close this window.</body></html>')
        resolveCode(code)
      } catch (e) {
        res.statusCode = 500
        res.end('Sign-in failed')
        rejectCode(e instanceof Error ? e : new Error(String(e)))
      }
    })

    const listen = (port: number): Promise<number> =>
      new Promise<number>((resolve, reject) => {
        const onError = (err: NodeJS.ErrnoException): void => {
          server.removeListener('listening', onListening)
          reject(err)
        }
        const onListening = (): void => {
          server.removeListener('error', onError)
          const addr = server.address()
          if (addr && typeof addr === 'object') resolve(addr.port)
          else reject(new Error('Callback server has no port'))
        }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen(port, '127.0.0.1')
      })

    let boundPort: number
    try {
      boundPort = await listen(preferredPort)
    } catch (firstErr) {
      const code = (firstErr as NodeJS.ErrnoException).code
      if (code === 'EADDRINUSE' || code === 'EACCES') {
        boundPort = await listen(0)
      } else {
        throw firstErr
      }
    }
    activeServers.add(server)

    const onAbort = (): void => rejectCode(makeAbortError())
    if (signal.aborted) {
      onAbort()
    } else {
      signal.addEventListener('abort', onAbort, { once: true })
    }
    const cleanupAbort = (): void => signal.removeEventListener('abort', onAbort)
    result.finally(cleanupAbort).catch(() => {})

    return { server, port: boundPort, result }
  }

  const closeServer = (server: http.Server): void => {
    activeServers.delete(server)
    try {
      server.close(() => {})
    } catch {
      // already closed
    }
  }

  const exchangeCode = async (
    ctx: OAuthLoginContext,
    code: string,
    verifier: string,
    redirectUri: string,
  ): Promise<{ access: string; refresh: string; expiresIn: number }> => {
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: verifier,
    }).toString()
    const res = await fetchFn(`${authBaseUrl}/oauth/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        'X-Stencil-Client': clientHeader(),
      },
      body,
      redirect: 'error',
      signal: abortAwareTimeout(ctx.signal),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      const parsed = parseTokenError(text)
      throw new Error(
        sanitizeSharedError(`OMP Pass token exchange failed (${res.status}${parsed.message ? `: ${parsed.message}` : ''})`),
      )
    }
    const data = asRecord(await res.json().catch(() => ({})))
    const access = typeof data.access_token === 'string' ? data.access_token : ''
    if (!access) throw new Error('OMP Pass token exchange returned no access token')
    return {
      access,
      refresh: typeof data.refresh_token === 'string' ? data.refresh_token : '',
      expiresIn: finiteNumber(data.expires_in) ?? 3600,
    }
  }

  const fetchUserInfo = async (
    ctx: OAuthLoginContext,
    access: string,
  ): Promise<{ email?: string; sub?: string }> => {
    try {
      const res = await fetchFn(`${authBaseUrl}/oauth/userinfo`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${access}`,
          Accept: 'application/json',
          'X-Stencil-Client': clientHeader(),
        },
        redirect: 'error',
        signal: abortAwareTimeout(ctx.signal),
      })
      if (!res.ok) return {}
      const data = asRecord(await res.json().catch(() => ({})))
      return {
        email: typeof data.email === 'string' && data.email.trim() ? data.email.trim() : undefined,
        sub: typeof data.sub === 'string' && data.sub.trim() ? data.sub.trim() : undefined,
      }
    } catch {
      return {}
    }
  }

  const promptForCode = async (ctx: OAuthLoginContext, state: string): Promise<string> => {
    for (;;) {
      if (ctx.signal.aborted) throw makeAbortError()
      const input = await ctx.prompt({
        type: 'text',
        message: 'Paste the OMP Pass sign-in redirect URL or authorization code',
        placeholder: 'http://127.0.0.1:54547/callback?code=…&state=…',
        signal: ctx.signal,
      })
      const parsed = parseRedirectInput(input ?? '', state)
      if (parsed) return parsed
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          ctx.signal.removeEventListener('abort', onAbort)
          resolve()
        }, 300)
        const onAbort = (): void => {
          clearTimeout(timer)
          reject(makeAbortError())
        }
        ctx.signal.addEventListener('abort', onAbort, { once: true })
      })
    }
  }

  const adapter: OAuthSubscriptionAdapter = {
    id: OMP_PASS_PROVIDER_ID,
    displayName: 'OMP Pass',
    authKinds: ['pkce'] as const,
    quotaSupport: 'hybrid' as const,
    defaultApi: 'openai-completions',
    usageUrl: OMP_PASS_USAGE_URL,
    // OMP Pass official onboarding & subscription portal
    subscribeUrl: 'https://pass.omp.sh',

    async login(ctx: OAuthLoginContext): Promise<void> {
      const verifier = base64Url(randomBytes(48))
      const challenge = base64Url(createHash('sha256').update(verifier).digest())
      const state = base64Url(randomBytes(24))

      let serverInfo: { server: http.Server; port: number; result: Promise<string> } | undefined
      try {
        if (callbackPort > 0) {
          serverInfo = await startCallbackServer(callbackPort, state, ctx.signal)
        } else {
          serverInfo = await startCallbackServer(0, state, ctx.signal)
        }
      } catch (e) {
        if (e instanceof Error && e.name === 'AbortError') throw e
        serverInfo = undefined
      }

      const port = serverInfo?.port ?? callbackPort
      const redirectUri = `http://127.0.0.1:${port}/callback`
      const authorizeUrl = new URL(`${authBaseUrl}/oauth/authorize`)
      authorizeUrl.searchParams.set('response_type', 'code')
      authorizeUrl.searchParams.set('client_id', clientId)
      authorizeUrl.searchParams.set('redirect_uri', redirectUri)
      authorizeUrl.searchParams.set('scope', SCOPES)
      authorizeUrl.searchParams.set('state', state)
      authorizeUrl.searchParams.set('code_challenge', challenge)
      authorizeUrl.searchParams.set('code_challenge_method', 'S256')
      const authUrl = authorizeUrl.toString()

      ctx.notify({ type: 'auth_url', url: authUrl })
      if (ctx.openExternal) {
        try {
          await ctx.openExternal(authUrl)
        } catch {
          // Opening the browser is best-effort; manual paste still works.
        }
      }

      let code: string
      try {
        if (serverInfo) {
          const promptPromise = promptForCode(ctx, state)
          promptPromise.catch(() => {})
          try {
            code = await Promise.race([serverInfo.result, promptPromise])
          } catch (e) {
            if (e instanceof Error && e.name === 'AbortError') throw e
            throw e
          }
        } else {
          code = await promptForCode(ctx, state)
        }
      } finally {
        if (serverInfo) closeServer(serverInfo.server)
      }

      if (ctx.signal.aborted) throw makeAbortError()
      const tokens = await exchangeCode(ctx, code, verifier, redirectUri)
      const user = await fetchUserInfo(ctx, tokens.access)
      const accountLabel = user.email ?? user.sub
      const expires = nowMs() + tokens.expiresIn * 1000
      const store = resolveStore(ctx as unknown as { credentialStore?: FatiaoCredentialStore })
      if (!store) throw new Error('No credential store available')
      const saved = await store.modify(OMP_PASS_PROVIDER_ID, async () => {
        const cred: OAuthStoredCredential = {
          type: 'oauth',
          access: tokens.access,
          refresh: tokens.refresh,
          expires,
          ...(accountLabel ? { accountLabel } : {}),
          extra: { accountId: user.sub, email: user.email },
        }
        return cred as unknown as Credential
      })
      if (!saved) throw new OAuthCredentialExpiredError('OMP Pass login was not persisted')
    },

    needsRefresh(cred: OAuthStoredCredential, atMs: number): boolean {
      return typeof cred.expires === 'number' && cred.expires - atMs <= REFRESH_SKEW_MS
    },

    async refresh(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<OAuthStoredCredential> {
      return refreshCredential(ctx, cred)
    },

    async logout(ctx: OAuthAdapterContext): Promise<void> {
      etagCache.clear()
      const store = resolveStore(ctx)
      if (!store) return
      await store.modify(OMP_PASS_PROVIDER_ID, async () => undefined)
    },

    async status(_ctx: OAuthAdapterContext, cred: OAuthStoredCredential) {
      return {
        signedIn: true,
        status: 'connected' as const,
        accountLabel: cred.accountLabel,
        plan: cred.plan,
      }
    },

    async listModels(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<OAuthModelDef[]> {
      const fallback = (): OAuthModelDef[] =>
        markFallbackModelList([...OMP_PASS_FALLBACK_MODELS])
      const fetchModels = async (access: string): Promise<Response> =>
        fetchFn(`${cloudBaseUrl}/v1/models`, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${access}`,
            Accept: 'application/json',
            'X-Stencil-Client': clientHeader(),
          },
          redirect: 'error',
          signal: abortAwareTimeout(ctx.signal, LIST_MODELS_TIMEOUT_MS),
        })
      try {
        let access = cred.access
        let res = await fetchModels(access)
        if (res.status === 401 && cred.refresh) {
          const refreshed = await refreshCredential(ctx, cred)
          access = refreshed.access
          res = await fetchModels(access)
        }
        if (!res.ok) return fallback()
        const data = await res.json().catch(() => ({}))
        const root = asRecord(data)
        const rows: unknown[] = Array.isArray(data)
          ? data
          : Array.isArray(root.data)
            ? root.data
            : Array.isArray(root.models)
              ? root.models
              : []
        const seen = new Set<string>()
        const mapped: OAuthModelDef[] = []
        for (const row of rows) {
          const model = mapLiveModel(row)
          if (!model || seen.has(model.id)) continue
          seen.add(model.id)
          mapped.push(model)
        }
        if (mapped.length > 0) return mapped
        return fallback()
      } catch {
        return fallback()
      }
    },

    async forwardRequest(ctx: OAuthForwardContext, req: OAuthForwardRequest): Promise<Response> {
      const rawPath = req.path ?? ''
      if (rawPath.includes('..') || rawPath.includes('\\') || rawPath.includes('%2e') || rawPath.includes('%2E')) {
        return new Response(JSON.stringify({ error: { message: 'Unsupported OAuth proxy path', type: 'invalid_request_error' } }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      const PATH_MAP: Record<string, string> = {
        '/chat/completions': 'chat/completions',
        '/v1/chat/completions': 'chat/completions',
        '/responses': 'responses',
        '/v1/responses': 'responses',
        '/responses/compact': 'responses/compact',
        '/v1/responses/compact': 'responses/compact',
        '/messages': 'messages',
        '/v1/messages': 'messages',
        '/models': 'models',
        '/v1/models': 'models',
      }
      const subpath = PATH_MAP[rawPath]
      if (!subpath) {
        return new Response(JSON.stringify({ error: { message: 'Unsupported OAuth proxy path', type: 'invalid_request_error' } }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      const search = req.search ?? ''
      if (search.includes('..') || search.includes('\\')) {
        return new Response(JSON.stringify({ error: { message: 'Unsupported OAuth proxy path', type: 'invalid_request_error' } }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        })
      }

      const cred = await ctx.getCredential()
      const targetUrl = `${cloudBaseUrl}/v1/${subpath}${search}`

      const sessionKeys = ['x-fatiao-session-id', 'x-session-id', 'x-claude-code-session-id', 'session-id']
      const stripHeaders = new Set([
        'authorization',
        'x-api-key',
        'cookie',
        'host',
        'content-length',
        'x-fatiao-session-id',
        'x-session-id',
        'x-claude-code-session-id',
        'session-id',
      ])

      let sessionId: string | undefined
      const lowerHeaders = new Map<string, string>()
      for (const [k, v] of Object.entries(req.headers)) {
        const lower = k.toLowerCase()
        lowerHeaders.set(lower, v)
      }
      for (const key of sessionKeys) {
        const v = lowerHeaders.get(key)
        if (typeof v === 'string' && v.trim()) {
          sessionId = v.trim()
          break
        }
      }

      const outHeaders: Record<string, string> = {}
      for (const [k, v] of Object.entries(req.headers)) {
        if (stripHeaders.has(k.toLowerCase())) continue
        outHeaders[k] = v
      }
      outHeaders.Authorization = `Bearer ${cred.access}`
      outHeaders['X-Stencil-Client'] = clientHeader()
      if (sessionId) {
        outHeaders['X-Session-ID'] = sessionId
        if (subpath === 'messages') outHeaders['X-Claude-Code-Session-Id'] = sessionId
      }

      const rawBody = req.body && req.body.byteLength > 0 ? Buffer.from(req.body) : undefined
      const normalizedBody =
        subpath === 'messages' && req.method.toUpperCase() === 'POST'
          ? normalizeMessagesBody(rawBody)
          : rawBody
      const bodyBytes = normalizedBody as unknown as BodyInit | undefined
      let res = await fetchFn(targetUrl, {
        method: req.method,
        headers: outHeaders,
        body: bodyBytes,
        redirect: 'error',
        signal: ctx.signal,
      })

      if (res.status === 403) {
        let text = ''
        try {
          text = await res.clone().text()
        } catch {
          text = ''
        }
        if (text.includes('grant_client_restricted')) {
          res = new Response(
            JSON.stringify({
              error: {
                code: 'grant_client_restricted',
                message: 'This model is not available for this sign-in.',
              },
            }),
            { status: 403, headers: { 'Content-Type': 'application/json' } },
          )
        }
      }

      await ctx.onResponse(res)
      return res
    },

    async readQuota(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<QuotaSnapshot> {
      const requestUsage = async (
        access: string,
        etag?: string,
      ): Promise<Response> => {
        const headers: Record<string, string> = {
          Authorization: `Bearer ${access}`,
          Accept: 'application/json',
          'X-Stencil-Client': clientHeader(),
        }
        if (etag) headers['If-None-Match'] = etag
        return fetchFn(`${cloudBaseUrl}/v1/usage`, {
          method: 'GET',
          headers,
          redirect: 'error',
          signal: abortAwareTimeout(ctx.signal),
        })
      }

      let current = cred
      let access = cred.access
      let cached = etagCache.get(access)
      let res = await requestUsage(access, cached?.etag)

      if (res.status === 401) {
        current = await refreshCredential(ctx, current)
        access = current.access
        cached = etagCache.get(access)
        res = await requestUsage(access, cached?.etag)
        if (res.status === 401) {
          throw new OAuthCredentialExpiredError('OMP Pass credentials expired')
        }
      }

      if (res.status === 304) {
        if (cached) {
          return cached.snapshot
        }
        throw new Error('OMP Pass usage returned not-modified without a cached snapshot')
      }
      if (res.status === 403 || res.status === 404) {
        return {
          providerId: OMP_PASS_PROVIDER_ID,
          status: 'unavailable',
          windows: [],
          source: 'unavailable',
          readAt: new Date(nowMs()).toISOString(),
          usageUrl: OMP_PASS_USAGE_URL,
        }
      }
      if (!res.ok) {
        throw new Error(sanitizeSharedError(`OMP Pass usage fetch failed: ${res.status}`))
      }

      const payload = await res.json().catch(() => ({}))
      const snapshot = parseUsageSnapshot(payload, { nowMs: nowMs(), accountLabel: current.accountLabel })
      const etag = res.headers.get('etag')
      if (etag) etagCache.set(access, { etag, snapshot })
      return snapshot
    },

    async onPassiveResponse(ctx: OAuthAdapterContext, res: Response): Promise<QuotaSnapshot | null> {
      const used5h = parsePassiveFraction(res.headers.get('stencil-limit-5h-used'))
      const used7d = parsePassiveFraction(res.headers.get('stencil-limit-7d-used'))
      const reset5h = toIsoReset(res.headers.get('stencil-limit-5h-reset'))
      const reset7d = toIsoReset(res.headers.get('stencil-limit-7d-reset'))
      const at = new Date(nowMs()).toISOString()

      const windows: QuotaWindow[] = []
      if (used5h !== undefined) {
        const w: QuotaWindow = {
          id: '5h',
          name: '5 Hour',
          used: used5h,
          spanSeconds: 18_000,
          status: thresholdStatus(used5h),
        }
        if (reset5h) w.resetsAt = reset5h
        windows.push(w)
      }
      if (used7d !== undefined) {
        const w: QuotaWindow = {
          id: '7d',
          name: 'Weekly',
          used: used7d,
          spanSeconds: 604_800,
          status: thresholdStatus(used7d),
        }
        if (reset7d) w.resetsAt = reset7d
        windows.push(w)
      }
      if (windows.length > 0) {
        return {
          providerId: OMP_PASS_PROVIDER_ID,
          status: 'ok',
          windows,
          source: 'passive',
          readAt: at,
          usageUrl: OMP_PASS_USAGE_URL,
        }
      }
      if (res.status === 429) {
        const retryAfterRaw = res.headers.get('retry-after')
        const secs = retryAfterRaw !== null ? Number(retryAfterRaw.trim()) : NaN
        const windows429: QuotaWindow[] = []
        if (Number.isFinite(secs) && secs > 0) {
          windows429.push({
            id: 'rate-limit',
            name: 'Rate limit',
            used: 100,
            status: 'rejected',
            resetsAt: new Date(nowMs() + secs * 1000).toISOString(),
          })
        }
        return {
          providerId: OMP_PASS_PROVIDER_ID,
          status: 'error',
          windows: windows429,
          source: 'passive',
          readAt: at,
          usageUrl: OMP_PASS_USAGE_URL,
          error: 'Rate limit exceeded',
        }
      }
      void ctx
      return null
    },

    dispose(): void {
      for (const server of Array.from(activeServers)) {
        activeServers.delete(server)
        try {
          server.close(() => {})
        } catch {
          // already closed
        }
      }
      etagCache.clear()
    },
  }

  return adapter
}

export const ompPassOAuthAdapter = createOmpPassOAuthAdapter()
