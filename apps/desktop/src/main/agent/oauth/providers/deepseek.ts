/**
 * DeepSeek Account OAuth adapter — id: 'deepseek-oauth'.
 *
 * Browser PKCE (S256) sign-in against the DeepSeek Platform API, mirroring the
 * DeepSeek Harness (`deepseek-ai/deepseek-harness`) desktop flow.
 *
 * Invariants (see AGENTS.md §7):
 *  - Account tokens are held only by the credential store; they never reach the
 *    renderer and are never echoed in errors.
 *  - The only write path is `credentialStore.modify('deepseek-oauth', …)`. An
 *    existing `deepseek` API-key credential is never touched.
 *  - The local callback server binds 127.0.0.1 and is always torn down.
 *  - DeepSeek account grants carry no refresh token, so this adapter
 *    intentionally omits `refresh` (gateway.ts forwards upstream 401 as-is).
 */

import * as http from 'node:http'
import * as os from 'node:os'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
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
import { OAUTH_LIST_MODELS_TIMEOUT_MS } from './shared'
import { getOAuthCredentialStore } from '../storeRef'

const DEFAULT_PLATFORM_ORIGIN = 'https://platform.deepseek.com'
const DEFAULT_API_BASE_URL = 'https://api.deepseek.com/anthropic'
const DEFAULT_MODELS_URL = 'https://api.deepseek.com/models'
const DEFAULT_ATTEMPT_TIMEOUT_MS = 600_000
const AUX_REQUEST_TIMEOUT_MS = 5_000
const CALLBACK_HOST = '127.0.0.1'
const CALLBACK_PATH = '/oauth/callback'
const DEVICE_ID_FILE = '.oauth-deepseek-device-id'
export const DEEPSEEK_DEFAULT_CLIENT_VERSION = '0.2.3'
const CLIENT_VERSION = DEEPSEEK_DEFAULT_CLIENT_VERSION

let _deepseekClientVersion = DEEPSEEK_DEFAULT_CLIENT_VERSION

export function setDeepSeekClientVersion(version: string): void {
  if (typeof version !== 'string') throw new Error('DeepSeek client version must be a string')
  const trimmed = version.trim()
  if (!trimmed) throw new Error('DeepSeek client version must not be empty')
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) throw new Error('DeepSeek client version must not contain whitespace or control characters')
  _deepseekClientVersion = trimmed
}

export function getDeepSeekClientVersion(): string {
  return _deepseekClientVersion
}

function harnessUserAgent(): string {
  return `deepseek-harness/${getDeepSeekClientVersion()} (+https://github.com/deepseek-ai/deepseek-harness)`
}

const HARNESS_USER_AGENT = harnessUserAgent()
const DEFAULT_CONTEXT_WINDOW = 1_048_576
const DEFAULT_MAX_TOKENS = 65_536
const ACCOUNT_LABEL_FALLBACK = 'DeepSeek Account'

const CURRENCY_SYMBOLS: Record<string, string> = {
  CNY: '¥',
  RMB: '¥',
  USD: '$',
  EUR: '€',
  GBP: '£',
  JPY: '¥',
}

/**
 * DeepSeek OAuth uses `anthropic-messages`. pi-ai's legacy budget path clamps
 * `xhigh`/`max` to the `high` budget (no effort string is sent), while adaptive
 * models consult `thinkingLevelMap[level]`; identity entries keep all positive
 * product levels resolvable without sending an unsupported effort value.
 */
export const DEEPSEEK_THINKING_LEVEL_MAP = Object.freeze({
  minimal: 'minimal',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
} as const)

export const DEEPSEEK_FALLBACK_MODELS: readonly OAuthModelDef[] = [
  {
    id: 'deepseek-flash',
    name: 'DeepSeek-V4.1-Flash',
    api: 'anthropic-messages',
    reasoning: true,
    thinkingLevelMap: { ...DEEPSEEK_THINKING_LEVEL_MAP },
    input: ['text', 'image'],
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    maxTokens: DEFAULT_MAX_TOKENS,
  },
  {
    id: 'deepseek-v4-pro',
    name: 'DeepSeek-V4-Pro',
    api: 'anthropic-messages',
    reasoning: true,
    thinkingLevelMap: { ...DEEPSEEK_THINKING_LEVEL_MAP },
    input: ['text'],
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    maxTokens: DEFAULT_MAX_TOKENS,
  },
]

export interface DeepSeekOAuthOptions {
  fetchFn?: typeof globalThis.fetch
  platformOrigin?: string
  apiBaseUrl?: string
  modelsUrl?: string
  callbackPort?: number
  allowLoopbackHttp?: boolean
  credentialStore?: FatiaoCredentialStore
  attemptTimeoutMs?: number
}

type PlatformEnvelope<T> = {
  code: number
  data?: {
    biz_code?: number
    biz_msg?: string
    biz_data?: T
  }
}

type CallbackSettlement =
  | { ok: true; location: string }
  | { ok: false; message: string }

type CallbackController = {
  bind: (port: number) => Promise<number>
  waitForCode: () => Promise<string>
  cancelWait: (reason: Error) => void
  settle: (outcome: CallbackSettlement) => void
  close: () => Promise<void>
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message || err.name
  return String(err)
}

/** Strip caller-known secrets plus common credential header/JSON shapes. */
function redactSecrets(message: string, secrets: readonly (string | undefined)[] = []): string {
  let out = message
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) out = out.split(secret).join('***')
  }
  out = out
    .replace(/(x-dsh-auth-token|x-api-key|authorization|cookie)["']?\s*[:=]\s*["']?[^"',;\s}]+/gi, '$1:***')
    .replace(/"token"\s*:\s*"[^"]*"/gi, '"token":"***"')
    .replace(/"access_token"\s*:\s*"[^"]*"/gi, '"access_token":"***"')
  return out.slice(0, 300)
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

function clientLocale(): 'zh_CN' | 'en_US' {
  try {
    const locale = Intl.DateTimeFormat().resolvedOptions().locale ?? ''
    return locale.toLowerCase().startsWith('zh') ? 'zh_CN' : 'en_US'
  } catch {
    return 'zh_CN'
  }
}

function platformHeaders(): Record<string, string> {
  return {
    'x-client-bundle-id': '',
    'x-client-platform':
      process.platform === 'win32' ? 'desktop-win' : process.platform === 'darwin' ? 'desktop-mac' : 'web',
    'x-client-version': getDeepSeekClientVersion(),
    'x-client-locale': clientLocale(),
    'x-client-timezone-offset': String(-new Date().getTimezoneOffset() * 60),
    accept: 'application/json',
    'content-type': 'application/json',
  }
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost'
}

/** Validate + normalize the platform origin; loopback HTTP only for tests. */
function resolvePlatformOrigin(raw: string, allowLoopbackHttp: boolean): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('DeepSeek platform origin is not a valid URL')
  }
  if (url.username || url.password) throw new Error('DeepSeek platform origin must not contain credentials')
  const https = url.protocol === 'https:'
  const loopbackHttp = url.protocol === 'http:' && allowLoopbackHttp && isLoopbackHost(url.hostname)
  if (!https && !loopbackHttp) throw new Error('DeepSeek platform origin must use https')
  return url.origin
}

function generatePkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}

function rawStringField(value: unknown, key: string): string | undefined {
  if (!value || typeof value !== 'object') return undefined
  const raw = (value as Record<string, unknown>)[key]
  return typeof raw === 'string' ? raw : undefined
}

function trimmedStringField(value: unknown, key: string): string | undefined {
  const raw = rawStringField(value, key)
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function numberField(value: unknown, key: string): number | undefined {
  if (!value || typeof value !== 'object') return undefined
  const raw = (value as Record<string, unknown>)[key]
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined
}

function validateAuthorizeUrl(raw: string, origin: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('DeepSeek auth_init returned an invalid authorize_url')
  }
  if (url.origin !== origin) {
    throw new Error('DeepSeek auth_init returned an authorize_url with a mismatched origin')
  }
  if (url.pathname !== '/dsh/authorize') {
    throw new Error('DeepSeek auth_init returned an authorize_url with an unexpected path')
  }
  if (url.username || url.password || url.hash) {
    throw new Error('DeepSeek auth_init returned an unsafe authorize_url')
  }
  return url
}

function buildCompletionUrl(raw: string, origin: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('DeepSeek auth_exchange returned an invalid authorized_url')
  }
  if (url.origin !== origin) {
    throw new Error('DeepSeek auth_exchange returned an authorized_url with a mismatched origin')
  }
  if (url.pathname !== '/dsh/authorized') {
    throw new Error('DeepSeek auth_exchange returned an authorized_url with an unexpected path')
  }
  if (url.username || url.password || url.hash) {
    throw new Error('DeepSeek auth_exchange returned an unsafe authorized_url')
  }
  url.searchParams.set('login_source', 'desktop')
  return url.toString()
}

function envelopeBizData(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object') return undefined
  const data = (payload as Record<string, unknown>).data
  if (!data || typeof data !== 'object') return undefined
  return (data as Record<string, unknown>).biz_data
}

function deriveAccountLabel(user: unknown): string | undefined {
  if (!user || typeof user !== 'object') return undefined
  const record = user as Record<string, unknown>
  const profile =
    record.id_profile && typeof record.id_profile === 'object'
      ? (record.id_profile as Record<string, unknown>)
      : undefined
  const candidates = [profile?.name, record.mobile, record.mobile_number, record.email]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim()
  }
  return undefined
}

function formatCurrencyAmount(amount: number, currency: string): string {
  const symbol = CURRENCY_SYMBOLS[currency]
  const fixed = amount.toFixed(2)
  return symbol ? `${symbol}${fixed}` : `${currency} ${fixed}`
}

function formatWalletLabel(data: unknown): string | undefined {
  if (!data || typeof data !== 'object') return undefined
  const record = data as Record<string, unknown>
  // An account can hold several wallets (e.g. CNY 0.00 plus USD 12.50); the
  // most informative label is the first one that actually carries a balance.
  let first: { currency: string; balance: number } | undefined
  for (const group of [record.normal_wallets, record.bonus_wallets]) {
    if (!Array.isArray(group)) continue
    for (const wallet of group) {
      if (!wallet || typeof wallet !== 'object') continue
      const entry = wallet as Record<string, unknown>
      const currency = typeof entry.currency === 'string' ? entry.currency.trim().toUpperCase() : ''
      const rawBalance = entry.balance
      const balance =
        typeof rawBalance === 'number'
          ? rawBalance
          : typeof rawBalance === 'string' && rawBalance.trim().length > 0
            ? Number(rawBalance)
            : Number.NaN
      if (currency.length === 0 || !Number.isFinite(balance) || balance < 0) continue
      if (balance > 0) return `${ACCOUNT_LABEL_FALLBACK} · ${formatCurrencyAmount(balance, currency)}`
      if (!first) first = { currency, balance }
    }
  }
  if (!first) return undefined
  return `${ACCOUNT_LABEL_FALLBACK} · ${formatCurrencyAmount(first.balance, first.currency)}`
}

function walletAmount(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim().length > 0 ? Number(value) : Number.NaN
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

export function parseDeepSeekBalanceQuota(bizData: unknown, opts?: { nowMs?: number; usageUrl?: string }): QuotaSnapshot {
  const nowMs = opts?.nowMs ?? Date.now()
  const usageUrl = opts?.usageUrl ?? 'https://platform.deepseek.com/usage'
  const windows: QuotaWindow[] = []
  if (bizData && typeof bizData === 'object') {
    const record = bizData as Record<string, unknown>
    const byCurrency = new Map<string, { total: number; bonus: number; order: number }>()
    let order = 0
    const add = (group: unknown, isBonus: boolean) => {
      if (!Array.isArray(group)) return
      for (const wallet of group) {
        if (!wallet || typeof wallet !== 'object') continue
        const entry = wallet as Record<string, unknown>
        const currency = typeof entry.currency === 'string' ? entry.currency.trim().toUpperCase() : ''
        const balance = walletAmount(entry.balance)
        if (!currency || balance === undefined) continue
        const existing = byCurrency.get(currency) ?? { total: 0, bonus: 0, order: order++ }
        existing.total += balance
        if (isBonus) existing.bonus += balance
        byCurrency.set(currency, existing)
      }
    }
    add(record.normal_wallets, false)
    add(record.bonus_wallets, true)
    const entries = [...byCurrency.entries()]
    const positive = entries.filter(([, v]) => v.total > 0)
    const chosen = positive.length > 0 ? positive : entries.slice(0, 1)
    for (const [currency, v] of chosen) {
      windows.push({
        id: `deepseek-balance-${currency.toLowerCase()}`,
        name: 'Balance',
        display: formatCurrencyAmount(v.total, currency),
        amount: v.total,
        unit: currency,
        status: v.total > 0 ? 'ok' : 'warn',
        ...(v.bonus > 0 ? { note: `Bonus ${formatCurrencyAmount(v.bonus, currency)}` } : {}),
      })
    }
  }
  return {
    providerId: 'deepseek-oauth',
    status: windows.length > 0 ? 'ok' : 'unavailable',
    windows,
    source: windows.length > 0 ? 'active' : 'unavailable',
    readAt: new Date(nowMs).toISOString(),
    usageUrl,
  }
}

function positiveSafeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

/**
 * `api_capabilities` arrives in two wire shapes: a legacy string array, and an
 * object map (`{ anthropic_messages: { system_prompt_update: 'in-history' } }`)
 * as the real `GET /models` endpoint returns it. Accept both; treat absent
 * metadata as permissive and anything else as unsupported.
 */
function supportsAnthropicMessages(capabilities: unknown): boolean {
  if (capabilities === undefined || capabilities === null) return true
  if (Array.isArray(capabilities)) return capabilities.includes('anthropic_messages')
  if (typeof capabilities === 'object') {
    const value = (capabilities as Record<string, unknown>).anthropic_messages
    return value !== null && value !== undefined && value !== false
  }
  return false
}

function mapInputModalities(raw: unknown): ('text' | 'image')[] {
  if (Array.isArray(raw)) {
    const allowed: ('text' | 'image')[] = []
    for (const item of raw) {
      if ((item === 'text' || item === 'image') && !allowed.includes(item)) allowed.push(item)
    }
    if (allowed.length > 0) return allowed
  }
  return ['text']
}

function resolveDeviceId(dataRoot: string | undefined): string {
  const root = typeof dataRoot === 'string' ? dataRoot.trim() : ''
  // No data root ⇒ in-memory identity only. Never write to '.'.
  if (root.length === 0) return randomUUID()
  const devicePath = join(root, DEVICE_ID_FILE)
  try {
    if (existsSync(devicePath)) {
      const existing = readFileSync(devicePath, 'utf8').trim()
      if (existing.length > 0) return existing
    }
  } catch {
    // Fall through and regenerate.
  }
  const deviceId = randomUUID()
  try {
    mkdirSync(root, { recursive: true })
    writeFileSync(devicePath, `${deviceId}\n`, { mode: 0o600 })
  } catch {
    // Keep the in-memory value; a read-only data root must not break login.
  }
  return deviceId
}

/** fetch + per-call abort/timeout, works for both injected and global fetch. */
async function fetchWithDeadline(
  fetchFn: typeof globalThis.fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  parentSignal?: AbortSignal,
): Promise<Response> {
  const controller = new AbortController()
  const onAbort = (): void => controller.abort()
  // A pre-aborted call aborts immediately and arms no timer: nothing to await.
  if (parentSignal?.aborted) {
    controller.abort()
    return await fetchFn(url, { ...init, signal: controller.signal })
  }
  parentSignal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs))
  try {
    return await fetchFn(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
    parentSignal?.removeEventListener('abort', onAbort)
  }
}

/**
 * Call a Platform API endpoint and unwrap the `{ code, data: { biz_code, biz_data } }`
 * envelope. Every failure is sanitized: no raw body and no token is echoed.
 */
async function callPlatform<T>(
  fetchFn: typeof globalThis.fetch,
  url: string,
  init: RequestInit,
  secrets: readonly (string | undefined)[],
): Promise<T | undefined> {
  let res: Response
  try {
    res = await fetchFn(url, { ...init, redirect: 'error' })
  } catch (err) {
    throw new Error(redactSecrets(`DeepSeek platform request failed: ${errorText(err)}`, secrets))
  }
  if (res.status === 401) {
    throw new OAuthCredentialExpiredError('DeepSeek sign-in expired (HTTP 401)')
  }
  if (!res.ok) {
    throw new Error(`DeepSeek platform request failed (HTTP ${res.status})`)
  }
  let payload: unknown
  try {
    payload = await res.json()
  } catch {
    throw new Error('DeepSeek platform returned an invalid JSON response')
  }
  if (!payload || typeof payload !== 'object') {
    throw new Error('DeepSeek platform returned an invalid response envelope')
  }
  const envelope = payload as PlatformEnvelope<T>
  const code = typeof envelope.code === 'number' ? envelope.code : Number(envelope.code)
  if (code === 40003) {
    throw new OAuthCredentialExpiredError('DeepSeek sign-in expired')
  }
  const bizCode = envelope.data?.biz_code
  if (code !== 0 || (bizCode !== undefined && bizCode !== 0)) {
    const parts = [`code=${Number.isFinite(code) ? code : 'unknown'}`]
    if (bizCode !== undefined) parts.push(`biz_code=${bizCode}`)
    throw new Error(redactSecrets(`DeepSeek platform error (${parts.join(', ')})`, secrets))
  }
  return envelope.data?.biz_data
}

async function fetchCurrentAccountLabel(
  fetchFn: typeof globalThis.fetch,
  origin: string,
  token: string,
): Promise<string | undefined> {
  try {
    const res = await fetchWithDeadline(
      fetchFn,
      `${origin}/auth-api/v0/users/current`,
      {
        method: 'GET',
        headers: { ...platformHeaders(), 'x-dsh-auth-token': token },
        redirect: 'error',
      },
      AUX_REQUEST_TIMEOUT_MS,
    )
    if (!res.ok) return undefined
    const payload: unknown = await res.json().catch(() => undefined)
    const bizData = envelopeBizData(payload)
    if (!bizData || typeof bizData !== 'object') return undefined
    const record = bizData as Record<string, unknown>
    return deriveAccountLabel(record.user ?? bizData)
  } catch {
    return undefined
  }
}

async function fetchBalanceLabel(
  fetchFn: typeof globalThis.fetch,
  origin: string,
  token: string,
): Promise<string | undefined> {
  try {
    const res = await fetchWithDeadline(
      fetchFn,
      `${origin}/api/v0/users/get_user_summary`,
      {
        method: 'GET',
        headers: { ...platformHeaders(), 'x-dsh-auth-token': token },
        redirect: 'error',
      },
      AUX_REQUEST_TIMEOUT_MS,
    )
    if (!res.ok) return undefined
    const payload: unknown = await res.json().catch(() => undefined)
    return formatWalletLabel(envelopeBizData(payload))
  } catch {
    return undefined
  }
}

async function requestAuthCancel(
  fetchFn: typeof globalThis.fetch,
  origin: string,
  authorizeId: string,
  verifier: string,
): Promise<void> {
  try {
    await fetchWithDeadline(
      fetchFn,
      `${origin}/auth-api/v0/dsh/auth_cancel`,
      {
        method: 'POST',
        headers: platformHeaders(),
        body: JSON.stringify({ authorize_id: authorizeId, code_verifier: verifier }),
        redirect: 'error',
      },
      AUX_REQUEST_TIMEOUT_MS,
    )
  } catch {
    // Best-effort: cancellation must never be delayed or reversed.
  }
}

function sendPlain(res: http.ServerResponse, status: number, message: string): void {
  try {
    res.statusCode = status
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Type', 'text/plain; charset=utf-8')
    res.end(message)
  } catch {
    try {
      res.destroy()
    } catch {
      // Socket already gone.
    }
  }
}

function createCallbackController(expectedState: string): CallbackController {
  let accepted = false
  let settled = false
  let pendingRes: http.ServerResponse | undefined
  let resolveCode: ((code: string) => void) | undefined
  let rejectCode: ((err: Error) => void) | undefined

  const codePromise = new Promise<string>((resolve, reject) => {
    resolveCode = resolve
    rejectCode = reject
  })
  // The wait can be abandoned on error; never surface an unhandled rejection.
  codePromise.catch(() => {})

  const server = http.createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Connection', 'close')

    if (req.method !== 'GET') {
      sendPlain(res, 400, 'Invalid sign-in callback')
      return
    }

    let url: URL
    try {
      url = new URL(req.url ?? '/', `http://${CALLBACK_HOST}`)
    } catch {
      sendPlain(res, 400, 'Invalid sign-in callback')
      return
    }
    if (url.pathname !== CALLBACK_PATH) {
      sendPlain(res, 404, 'Not found')
      return
    }
    if (settled || accepted) {
      sendPlain(res, 410, 'Sign-in callback already handled')
      return
    }

    const codes = url.searchParams.getAll('code')
    const states = url.searchParams.getAll('state')
    if (codes.length !== 1 || states.length !== 1 || codes[0] === '' || states[0] === '') {
      sendPlain(res, 400, 'Invalid sign-in callback')
      return
    }
    if (!constantTimeEqual(states[0]!, expectedState)) {
      sendPlain(res, 400, 'Sign-in state mismatch')
      return
    }

    accepted = true
    pendingRes = res
    resolveCode?.(codes[0]!)
  })
  server.on('error', () => {
    // Attempt-level listeners reject the bind promise; keep the process alive
    // for socket-level errors that arrive after listening.
  })
  server.on('clientError', (_err, socket) => {
    try {
      socket.destroy()
    } catch {
      // Already closed.
    }
  })

  const bind = async (requestedPort: number): Promise<number> => {
    const attempt = (port: number): Promise<number> =>
      new Promise<number>((resolve, reject) => {
        const onError = (err: Error): void => {
          server.removeListener('listening', onListening)
          reject(err)
        }
        const onListening = (): void => {
          server.removeListener('error', onError)
          const address = server.address()
          resolve(typeof address === 'object' && address ? address.port : port)
        }
        server.once('error', onError)
        server.once('listening', onListening)
        try {
          server.listen(port, CALLBACK_HOST)
        } catch (err) {
          server.removeListener('error', onError)
          server.removeListener('listening', onListening)
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      })
    try {
      return await attempt(requestedPort)
    } catch (err) {
      if (requestedPort !== 0 && (err as NodeJS.ErrnoException).code === 'EADDRINUSE') {
        return await attempt(0)
      }
      throw err
    }
  }

  const settle = (outcome: CallbackSettlement): void => {
    settled = true
    const res = pendingRes
    pendingRes = undefined
    if (!res) return
    try {
      if (outcome.ok) {
        res.statusCode = 302
        res.setHeader('Location', outcome.location)
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('Connection', 'close')
        res.end()
      } else {
        res.statusCode = 200
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        res.setHeader('Connection', 'close')
        res.end(
          `<!doctype html><meta charset="utf-8"><title>DeepSeek sign-in</title><p>${escapeHtml(outcome.message)}</p>`,
        )
      }
    } catch {
      try {
        res.destroy()
      } catch {
        // Already gone.
      }
    }
  }

  const close = async (): Promise<void> => {
    await new Promise<void>((resolve) => {
      let finished = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (): void => {
        if (finished) return
        finished = true
        if (timer !== undefined) clearTimeout(timer)
        resolve()
      }
      try {
        server.close(() => finish())
      } catch {
        finish()
        return
      }
      // A held/abandoned callback must never keep the process alive.
      timer = setTimeout(() => {
        try {
          ;(server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.()
        } catch {
          // Ignore.
        }
        finish()
      }, 250)
    })
  }

  return {
    bind,
    waitForCode: () => codePromise,
    cancelWait: (reason) => rejectCode?.(reason),
    settle,
    close,
  }
}

function waitForCode(
  code: Promise<string>,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  onInterrupt: (reason: 'abort' | 'timeout') => void,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let done = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      signal?.removeEventListener('abort', onAbort)
    }
    const succeed = (value: string): void => {
      if (done) return
      done = true
      cleanup()
      resolve(value)
    }
    const fail = (err: Error, reason?: 'abort' | 'timeout'): void => {
      if (done) return
      done = true
      cleanup()
      if (reason) onInterrupt(reason)
      reject(err)
    }
    function onAbort(): void {
      fail(new Error('DeepSeek sign-in cancelled'), 'abort')
    }

    if (signal?.aborted) {
      fail(new Error('DeepSeek sign-in cancelled'), 'abort')
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => fail(new Error('DeepSeek sign-in timed out'), 'timeout'), Math.max(1, timeoutMs))
    code.then(succeed, (err: unknown) => fail(err instanceof Error ? err : new Error(String(err))))
  })
}

export function createDeepSeekOAuthAdapter(opts?: DeepSeekOAuthOptions): OAuthSubscriptionAdapter {
  const fetchFn: typeof globalThis.fetch = opts?.fetchFn ?? ((url, init) => globalThis.fetch(url, init))
  const platformOrigin = opts?.platformOrigin ?? DEFAULT_PLATFORM_ORIGIN
  const apiBaseUrl = (opts?.apiBaseUrl ?? DEFAULT_API_BASE_URL).trim().replace(/\/+$/, '')
  const modelsUrl = opts?.modelsUrl ?? DEFAULT_MODELS_URL
  const allowLoopbackHttp = opts?.allowLoopbackHttp === true
  const callbackPortRaw = opts?.callbackPort ?? 0
  const callbackPort =
    Number.isSafeInteger(callbackPortRaw) && callbackPortRaw >= 0 && callbackPortRaw <= 65_535 ? callbackPortRaw : 0
  const attemptTimeoutMs =
    typeof opts?.attemptTimeoutMs === 'number' && opts.attemptTimeoutMs > 0
      ? opts.attemptTimeoutMs
      : DEFAULT_ATTEMPT_TIMEOUT_MS

  function resolveStore(): FatiaoCredentialStore {
    const store = opts?.credentialStore ?? getOAuthCredentialStore()
    if (!store) throw new Error('Credential store not configured')
    return store
  }

  const adapter: OAuthSubscriptionAdapter = {
    id: 'deepseek-oauth',
    displayName: 'DeepSeek',
    authKinds: ['pkce'] as const,
    quotaSupport: 'active' as const,
    usageUrl: 'https://platform.deepseek.com/usage',
    // DeepSeek API/account balance top-up page
    subscribeUrl: 'https://platform.deepseek.com/top_up',
    defaultApi: 'anthropic-messages',

    async login(ctx: OAuthLoginContext): Promise<void> {
      const credStore = resolveStore()
      const origin = resolvePlatformOrigin(platformOrigin, allowLoopbackHttp)
      const { verifier, challenge } = generatePkce()
      const state = randomBytes(32).toString('base64url')
      const callback = createCallbackController(state)
      let boundPort: number
      try {
        boundPort = await callback.bind(callbackPort)
      } catch (err) {
        await callback.close()
        throw new Error(redactSecrets(`DeepSeek sign-in could not open a local callback port: ${errorText(err)}`))
      }
      const redirectUri = `http://${CALLBACK_HOST}:${boundPort}${CALLBACK_PATH}`
      let authorizeId: string | undefined
      let interrupted: 'abort' | 'timeout' | undefined
      try {
        const initData = await callPlatform<Record<string, unknown>>(
          fetchFn,
          `${origin}/auth-api/v0/dsh/auth_init`,
          {
            method: 'POST',
            headers: platformHeaders(),
            body: JSON.stringify({
              code_challenge: challenge,
              code_challenge_method: 'S256',
              state,
              redirect_uri: redirectUri,
              locale: clientLocale(),
              login_source: 'desktop',
            }),
            signal: ctx.signal,
          },
          [verifier],
        )

        const authorizeUrlRaw = rawStringField(initData, 'authorize_url')
        const authorizeIdValue = trimmedStringField(initData, 'authorize_id')
        const expiresIn = numberField(initData, 'expires_in')
        if (!authorizeUrlRaw) throw new Error('DeepSeek auth_init did not return an authorize_url')
        if (!authorizeIdValue) throw new Error('DeepSeek auth_init did not return an authorize_id')
        if (expiresIn === undefined || expiresIn <= 0) {
          throw new Error('DeepSeek auth_init returned an invalid expires_in')
        }
        const authorizeUrl = validateAuthorizeUrl(authorizeUrlRaw, origin)
        authorizeId = authorizeIdValue

        const deadlineMs = Math.min(attemptTimeoutMs, expiresIn * 1000)
        const authorizeUrlText = authorizeUrl.toString()
        ctx.notify({ type: 'auth_url', url: authorizeUrlText })
        try {
          await ctx.openExternal?.(authorizeUrlText)
        } catch {
          // Opening the browser is best-effort; the URL was already notified.
        }

        const code = await waitForCode(callback.waitForCode(), ctx.signal, deadlineMs, (reason) => {
          interrupted = reason
        })

        const deviceId = resolveDeviceId(ctx.dataRoot)
        const exchangeData = await callPlatform<Record<string, unknown>>(
          fetchFn,
          `${origin}/auth-api/v0/dsh/auth_exchange`,
          {
            method: 'POST',
            headers: platformHeaders(),
            body: JSON.stringify({
              code,
              code_verifier: verifier,
              redirect_uri: redirectUri,
              device_id: deviceId,
              device_model: `${os.platform()}-${os.arch()}`,
              os_version: `${os.platform()} ${os.release()}`,
            }),
            signal: ctx.signal,
          },
          [verifier],
        )

        const token = rawStringField(exchangeData, 'token')
        if (!token || !/^[\x21-\x7e]+$/.test(token)) {
          throw new Error('DeepSeek auth_exchange did not return a valid access token')
        }
        const authorizedUrlRaw = rawStringField(exchangeData, 'authorized_url')
        if (!authorizedUrlRaw) {
          throw new Error('DeepSeek auth_exchange did not return an authorized_url')
        }
        const completionUrl = buildCompletionUrl(authorizedUrlRaw, origin)

        const user = exchangeData && typeof exchangeData === 'object'
          ? (exchangeData as Record<string, unknown>).user
          : undefined
        let accountLabel = deriveAccountLabel(user)
        if (!accountLabel) accountLabel = await fetchCurrentAccountLabel(fetchFn, origin, token)
        const plan = (await fetchBalanceLabel(fetchFn, origin, token)) ?? ACCOUNT_LABEL_FALLBACK

        const saved = await credStore.modify(
          'deepseek-oauth',
          async () =>
            ({
              type: 'oauth',
              access: token,
              refresh: '',
              accountLabel,
              plan,
              extra: { issuer: origin, deviceId },
            }) as unknown as Credential,
        )
        if (!saved) throw new OAuthCredentialExpiredError('DeepSeek sign-in did not complete')

        // Only after the credential is committed do we let the browser continue.
        callback.settle({ ok: true, location: completionUrl })
      } catch (err) {
        const message = redactSecrets(errorText(err), [verifier])
        callback.settle({ ok: false, message })
        if (authorizeId && (interrupted || ctx.signal.aborted)) {
          await requestAuthCancel(fetchFn, origin, authorizeId, verifier)
        }
        if (err instanceof OAuthCredentialExpiredError) throw new OAuthCredentialExpiredError(message)
        throw new Error(message)
      } finally {
        callback.cancelWait(new Error('DeepSeek sign-in finished'))
        await callback.close()
      }
    },

    async logout(ctx: OAuthAdapterContext): Promise<void> {
      const credStore = opts?.credentialStore ?? getOAuthCredentialStore()
      if (!credStore) return
      let cred: Credential | undefined
      try {
        cred = await credStore.read('deepseek-oauth')
      } catch {
        return
      }
      if (!cred || cred.type !== 'oauth') return
      const access = typeof cred.access === 'string' ? cred.access : ''
      if (access.length === 0) return
      const stored = cred as OAuthStoredCredential
      const issuer =
        stored.extra && typeof stored.extra.issuer === 'string' && stored.extra.issuer.trim().length > 0
          ? stored.extra.issuer
          : platformOrigin
      let origin: string
      try {
        origin = resolvePlatformOrigin(issuer, allowLoopbackHttp)
      } catch {
        return
      }
      try {
        await fetchWithDeadline(
          fetchFn,
          `${origin}/auth-api/v0/users/logout`,
          {
            method: 'POST',
            headers: { ...platformHeaders(), 'x-dsh-auth-token': access },
            redirect: 'error',
          },
          AUX_REQUEST_TIMEOUT_MS,
          ctx.signal,
        )
      } catch {
        // Remote revocation is best-effort; local logout always proceeds.
      }
    },

    async status(_ctx: OAuthAdapterContext, cred: OAuthStoredCredential) {
      return {
        signedIn: true,
        status: 'connected' as const,
        accountLabel: cred.accountLabel,
        plan: cred.plan ?? ACCOUNT_LABEL_FALLBACK,
      }
    },

    async listModels(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<OAuthModelDef[]> {
      try {
        const res = await fetchWithDeadline(
          fetchFn,
          modelsUrl,
          {
            method: 'GET',
            headers: {
              'x-dsh-auth-token': cred.access,
              accept: 'application/json',
              'user-agent': harnessUserAgent(),
            },
            redirect: 'error',
          },
          OAUTH_LIST_MODELS_TIMEOUT_MS,
          ctx.signal,
        )
        if (!res.ok) return [...DEEPSEEK_FALLBACK_MODELS]
        const payload: unknown = await res.json()
        if (!payload || typeof payload !== 'object') return [...DEEPSEEK_FALLBACK_MODELS]
        const rows = (payload as Record<string, unknown>).data
        if (!Array.isArray(rows)) return [...DEEPSEEK_FALLBACK_MODELS]

        const models: OAuthModelDef[] = []
        const seen = new Set<string>()
        for (const row of rows) {
          if (!row || typeof row !== 'object') continue
          const entry = row as Record<string, unknown>
          const id = typeof entry.id === 'string' ? entry.id.trim() : ''
          if (id.length === 0 || seen.has(id)) continue
          if (!supportsAnthropicMessages(entry.api_capabilities)) continue
          seen.add(id)
          const name =
            typeof entry.name === 'string' && entry.name.trim().length > 0 ? entry.name.trim() : id
          models.push({
            id,
            name,
            api: 'anthropic-messages',
            reasoning: true,
            thinkingLevelMap: { ...DEEPSEEK_THINKING_LEVEL_MAP },
            input: mapInputModalities(entry.input_modalities),
            contextWindow: positiveSafeInteger(entry.context_window) ?? DEFAULT_CONTEXT_WINDOW,
            maxTokens: positiveSafeInteger(entry.max_output_tokens) ?? DEFAULT_MAX_TOKENS,
          })
        }
        return models.length > 0 ? models : [...DEEPSEEK_FALLBACK_MODELS]
      } catch {
        return [...DEEPSEEK_FALLBACK_MODELS]
      }
    },

    async readQuota(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<QuotaSnapshot> {
      const origin = resolvePlatformOrigin(platformOrigin, allowLoopbackHttp)
      let res: Response
      try {
        res = await fetchWithDeadline(fetchFn, `${origin}/api/v0/users/get_user_summary`, { method: 'GET', headers: { ...platformHeaders(), 'x-dsh-auth-token': cred.access }, redirect: 'error' }, 10_000, ctx.signal)
      } catch (err) {
        if (err instanceof OAuthCredentialExpiredError) throw err
        throw new Error(redactSecrets(`DeepSeek balance request failed: ${errorText(err)}`, [cred.access]))
      }
      if (res.status === 401) throw new OAuthCredentialExpiredError('DeepSeek sign-in expired (HTTP 401)')
      if (!res.ok) throw new Error(`DeepSeek balance request failed (HTTP ${res.status})`)
      const payload: unknown = await res.json().catch(() => undefined)
      if (payload && typeof payload === 'object' && Number((payload as PlatformEnvelope<unknown>).code) === 40003) {
        throw new OAuthCredentialExpiredError('DeepSeek sign-in expired')
      }
      return parseDeepSeekBalanceQuota(envelopeBizData(payload))
    },

    async forwardRequest(ctx: OAuthForwardContext, req: OAuthForwardRequest): Promise<Response> {
      const cred = await ctx.getCredential()
      if (!cred || cred.type !== 'oauth') throw new Error('DeepSeek sign-in required')

      const headers = new Headers(req.headers)
      for (const name of ['authorization', 'x-api-key', 'x-dsh-auth-token', 'cookie']) headers.delete(name)
      headers.set('x-dsh-auth-token', cred.access)
      const inboundVersion = headers.get('anthropic-version')
      headers.set(
        'anthropic-version',
        inboundVersion && inboundVersion.trim().length > 0 ? inboundVersion : '2023-06-01',
      )
      headers.set('user-agent', harnessUserAgent())

      let path = req.path.startsWith('/') ? req.path : `/${req.path}`
      if (apiBaseUrl.endsWith('/v1') && (path === '/v1' || path.startsWith('/v1/'))) {
        path = path.slice(3) || '/'
      } else if (!apiBaseUrl.endsWith('/v1') && path !== '/v1' && !path.startsWith('/v1/')) {
        path = `/v1${path}`
      }
      const url = `${apiBaseUrl}${path}${req.search}`

      try {
        const res = await fetchFn(url, {
          method: req.method,
          headers: Object.fromEntries(headers.entries()),
          body: req.body.byteLength > 0 ? (Buffer.from(req.body) as unknown as BodyInit) : undefined,
          signal: ctx.signal,
          redirect: 'error',
        })
        await ctx.onResponse(res)
        return res
      } catch (err) {
        throw new Error(redactSecrets(`DeepSeek upstream request failed: ${errorText(err)}`, [cred.access]))
      }
    },
  }

  return adapter
}

export const deepseekOAuthAdapter = createDeepSeekOAuthAdapter()
