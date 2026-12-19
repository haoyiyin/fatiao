/**
 * Claude OAuth + CLI sign-in adapter — id: 'claude-oauth'.
 *
 * PKCE flow to claude.ai + optional CLI bridge mode.
 * Persist credentials via credentialStore.modify() only; never touch user's anthropic API key.
 */

import { sanitizeOAuthError, type FatiaoCredentialStore, type OAuthAdapterContext, type OAuthForwardContext, type OAuthForwardRequest, type OAuthLoginContext, type OAuthLoginNotifyEvent, type OAuthModelDef, type OAuthStoredCredential } from '../types'
import { parseClaudeRateLimitHeaders, parseClaudeCliUsageOutput, parseClaudeOAuthUsageResponse } from './claudeLimits'
import { OAUTH_LIST_MODELS_TIMEOUT_MS } from './shared'
import { OAuthCredentialExpiredError } from '../types'
import type { Server } from 'node:http'
import type { Credential } from '@earendil-works/pi-ai'
import * as http from 'node:http'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { getOAuthCredentialStore } from '../storeRef'

/**
 * Process-wide OAuth refresh single-flight coordinator.
 *
 * Concurrent gateway, quota and model-discovery refreshes for the same provider
 * MUST share one refresh request: rotating refresh tokens invalidate each
 * other, so a duplicate refresh with the same token can log the account out.
 * Caller cancellation only rejects that caller's await; the shared refresh runs
 * with its own internal AbortSignal so one cancelled request cannot abort the
 * refresh other waiters depend on.
 *
 * Kept in this existing provider module so every adapter/gateway/index caller
 * shares one map without introducing a circular import through the registry.
 */
const inFlight = new Map<string, Promise<unknown>>()
/**
 * Tracks the provider id currently being refreshed in this async chain so a
 * nested wrapper (index/gateway wrapping `adapter.refresh`, while the adapter
 * itself also calls singleFlightRefresh) reuses the same slot instead of
 * waiting on its own promise and deadlocking.
 */
const activeRefreshes = new AsyncLocalStorage<Map<string, AbortSignal>>()

export function singleFlightRefresh<T>(
  providerId: string,
  run: (signal: AbortSignal) => Promise<T>,
  callerSignal?: AbortSignal,
): Promise<T> {
  const active = activeRefreshes.getStore()
  const activeSignal = active?.get(providerId)
  if (activeSignal) {
    // Re-entrant call from inside this provider's active refresh slot: run the
    // inner operation directly with the shared signal (no second slot).
    return Promise.resolve().then(() => run(activeSignal))
  }
  if (callerSignal?.aborted) {
    return Promise.reject(callerSignal.reason ?? new Error('Aborted'))
  }

  let shared = inFlight.get(providerId) as Promise<T> | undefined
  if (!shared) {
    const controller = new AbortController()
    const nextActive = new Map(active ?? [])
    nextActive.set(providerId, controller.signal)
    let created: Promise<T>
    created = activeRefreshes
      .run(nextActive, () => Promise.resolve().then(() => run(controller.signal)))
      .finally(() => {
        if (inFlight.get(providerId) === created) inFlight.delete(providerId)
      })
    shared = created
    inFlight.set(providerId, created)
  }

  if (!callerSignal) return shared
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(callerSignal.reason ?? new Error('Aborted'))
    }
    callerSignal.addEventListener('abort', onAbort, { once: true })
    shared.then(
      (value) => {
        callerSignal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err) => {
        callerSignal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

/** Drop all in-flight entries (host dispose / tests). Running fetches still settle. */
export function clearRefreshSingleFlight(): void {
  inFlight.clear()
}

const CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e'
const AUTH_BASE_URL = 'https://claude.ai/oauth/authorize'
const TOKEN_URL = 'https://console.anthropic.com/v1/oauth/token'
const API_BASE_URL = 'https://api.anthropic.com'
const CALLBACK_PORT = 53692
const REDIRECT_HOST = 'localhost'
const SCOPES = 'org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload'
const CLI_CONFIG_DIR = 'claude-cli-config'
const CLI_TIMEOUT_MS = 45_000

let _claudeClientVersion = '2.1.75'
export function setClaudeClientVersion(version: string): void {
  if (typeof version === 'string' && version.trim()) _claudeClientVersion = version.trim()
}
export function getClaudeClientVersion(): string {
  return _claudeClientVersion
}

const THINKING_SIGNATURE_CACHE_MAX = 512
const thinkingSignatureCache = new Map<string, string>()
function thinkingSignatureKey(sessionKey: string, thinkingText: string): string {
  const hash = createHash('sha256').update(thinkingText ?? '').digest('hex')
  return `${sessionKey ?? ''}::${hash}`
}
export function cacheThinkingSignature(sessionKey: string, thinkingText: string, signature: string): void {
  if (typeof signature !== 'string' || !signature.trim()) return
  if (typeof thinkingText !== 'string') return
  const key = thinkingSignatureKey(sessionKey ?? '', thinkingText)
  if (thinkingSignatureCache.has(key)) thinkingSignatureCache.delete(key)
  else if (thinkingSignatureCache.size >= THINKING_SIGNATURE_CACHE_MAX) {
    const oldest = thinkingSignatureCache.keys().next().value
    if (oldest !== undefined) thinkingSignatureCache.delete(oldest)
  }
  thinkingSignatureCache.set(key, signature)
}
export function lookupThinkingSignature(sessionKey: string, thinkingText: string): string | undefined {
  if (typeof thinkingText !== 'string') return undefined
  const key = thinkingSignatureKey(sessionKey ?? '', thinkingText)
  const found = thinkingSignatureCache.get(key)
  if (found === undefined) return undefined
  thinkingSignatureCache.delete(key)
  thinkingSignatureCache.set(key, found)
  return found
}
export function clearThinkingSignatureCache(): void {
  thinkingSignatureCache.clear()
}

function restoreThinkingSignatures(body: Record<string, unknown>, sessionKey: string): void {
  const messages = Array.isArray(body.messages) ? body.messages : []
  for (const rawMsg of messages) {
    if (!rawMsg || typeof rawMsg !== 'object') continue
    const msg = rawMsg as Record<string, unknown>
    if (msg.role !== 'assistant' || !Array.isArray(msg.content)) continue
    for (const rawBlock of msg.content) {
      if (!rawBlock || typeof rawBlock !== 'object') continue
      const block = rawBlock as Record<string, unknown>
      if (block.type !== 'thinking') continue
      if (typeof block.signature === 'string' && block.signature.trim()) continue
      const thinking = typeof block.thinking === 'string' ? block.thinking : ''
      const signature = lookupThinkingSignature(sessionKey, thinking)
      if (signature) block.signature = signature
    }
  }
}

function stripThinkingBlocks(body: Record<string, unknown>): void {
  if (!Array.isArray(body.messages)) return
  const keptMessages: unknown[] = []
  for (const rawMsg of body.messages) {
    if (!rawMsg || typeof rawMsg !== 'object') { keptMessages.push(rawMsg); continue }
    const msg = rawMsg as Record<string, unknown>
    if (msg.role !== 'assistant' || !Array.isArray(msg.content)) { keptMessages.push(rawMsg); continue }
    const filtered = msg.content.filter((rawBlock) => {
      if (!rawBlock || typeof rawBlock !== 'object') return true
      const type = (rawBlock as Record<string, unknown>).type
      return type !== 'thinking' && type !== 'redacted_thinking'
    })
    if (filtered.length === 0) continue
    msg.content = filtered
    keptMessages.push(msg)
  }
  body.messages = keptMessages
}

function observeAnthropicJsonSignatures(json: unknown, sessionKey: string): void {
  if (!json || typeof json !== 'object') return
  const content = (json as Record<string, unknown>).content
  if (!Array.isArray(content)) return
  for (const rawBlock of content) {
    if (!rawBlock || typeof rawBlock !== 'object') continue
    const block = rawBlock as Record<string, unknown>
    if (block.type === 'thinking' && typeof block.thinking === 'string' && typeof block.signature === 'string') {
      cacheThinkingSignature(sessionKey, block.thinking, block.signature)
    }
  }
}

function createThinkingSignatureObserverStream(sessionKey: string): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder()
  let lineBuf = ''
  const thinkingByIndex = new Map<number, string>()

  const processLine = (line: string): void => {
    try {
      const trimmed = line.trim()
      if (!trimmed.startsWith('data:')) return
      const payload = trimmed.slice(5).trim()
      if (!payload || !payload.startsWith('{')) return
      const obj = JSON.parse(payload) as Record<string, unknown>
      const type = typeof obj.type === 'string' ? obj.type : ''
      const index = typeof obj.index === 'number' ? obj.index : 0
      if (type === 'content_block_start') {
        const block = obj.content_block as Record<string, unknown> | undefined
        if (block && block.type === 'thinking') {
          const text = typeof block.thinking === 'string' ? block.thinking : ''
          thinkingByIndex.set(index, text)
          if (typeof block.signature === 'string' && block.signature.trim()) {
            cacheThinkingSignature(sessionKey, text, block.signature)
          }
        }
      } else if (type === 'content_block_delta') {
        const delta = obj.delta as Record<string, unknown> | undefined
        if (!delta) return
        if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
          thinkingByIndex.set(index, (thinkingByIndex.get(index) ?? '') + delta.thinking)
        } else if (delta.type === 'signature_delta' && typeof delta.signature === 'string') {
          const text = thinkingByIndex.get(index)
          if (text !== undefined) cacheThinkingSignature(sessionKey, text, delta.signature)
        }
      }
    } catch { /* ignore parse errors */ }
  }

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      try {
        const text = decoder.decode(chunk, { stream: true })
        lineBuf += text
        const lines = lineBuf.split(/\r?\n/)
        lineBuf = lines.pop() ?? ''
        for (const line of lines) processLine(line)
      } catch { /* ignore */ }
      controller.enqueue(chunk)
    },
    flush() {
      try {
        const tail = decoder.decode()
        lineBuf += tail
        if (lineBuf) processLine(lineBuf)
      } catch { /* ignore */ }
    },
  })
}

export const CLAUDE_FALLBACK_MODELS: readonly OAuthModelDef[] = [
  { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', api: 'anthropic-messages', reasoning: true, input: ['text', 'image'], contextWindow: 200_000, maxTokens: 64_000 },
  { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', api: 'anthropic-messages', reasoning: true, input: ['text', 'image'], contextWindow: 200_000, maxTokens: 64_000 },
  { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', api: 'anthropic-messages', reasoning: true, input: ['text', 'image'], contextWindow: 200_000, maxTokens: 64_000 },
]

function positivityInt(...vals: unknown[]): number | undefined {
  for (const v of vals) {
    if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) return v
    if (typeof v === 'string' && v.trim() !== '') { const n = Number(v); if (Number.isSafeInteger(n) && n > 0) return n }
  }
  return undefined
}
function stripTrailingV1(base: string): string { return base.replace(/\/+$/, '').replace(/\/v1$/, '') }

export function createClaudeOAuthAdapter(opts?: {
  fetchFn?: typeof globalThis.fetch
  apiBaseUrl?: string
  execCli?: (cmd: string, args: string[], opts?: any) => Promise<{ stdout: string; stderr: string; exitCode: number }>
  callbackPort?: number
  credentialStore?: FatiaoCredentialStore
  tokenUrl?: string
}): import('../types').OAuthSubscriptionAdapter {
  const resolveFetchFn = (): typeof globalThis.fetch => opts?.fetchFn ?? ((url, init) => globalThis.fetch(url, init))
  const apiBaseUrl = opts?.apiBaseUrl ?? API_BASE_URL
  // Distinguish "no execCli option supplied" (→ real CLI bridge) from an
  // explicit `execCli: undefined` (tests that exercise the degrade path).
  const execCli = opts && 'execCli' in opts ? opts.execCli : defaultExecCli
  const callbackPort = opts?.callbackPort ?? CALLBACK_PORT
  const credentialStore = opts?.credentialStore
  const tokenUrl = opts?.tokenUrl ?? TOKEN_URL

  async function generatePkce(): Promise<{ verifier: string; challenge: string }> {
    const randomBytes = new Uint8Array(32)
    crypto.getRandomValues(randomBytes)
    const verifier = Buffer.from(randomBytes).toString('base64url')
    const encoder = new TextEncoder()
    const data = encoder.encode(verifier)
    const hash = await crypto.subtle.digest('SHA-256', data)
    const hashBuffer = Array.from(new Uint8Array(hash))
    const challenge = Buffer.from(hashBuffer).toString('base64url')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
    return { verifier, challenge }
  }

  let callbackServer: Server | undefined
  let callbackResolve: ((value: { code: string }) => void) | null = null
  let callbackReject: ((reason: Error) => void) | null = null

  async function createCallbackServer(state: string, signal: AbortSignal): Promise<{ server: Server; boundPort: number }> {
    return new Promise((resolve, reject) => {
      const srv = http.createServer(async (req, res) => {
        try {
          const url = new URL(req.url!, `http://${REDIRECT_HOST}:${callbackPort}`)
          if (url.pathname !== '/callback') {
            res.writeHead(404)
            res.end('Not found')
            return
          }
          const code = url.searchParams.get('code')
          const error = url.searchParams.get('error')
          if (error) {
            res.writeHead(400)
            res.end('Authorization failed')
            callbackReject?.(new Error(`OAuth error: ${error}`))
            return
          }
          if (!code) {
            res.writeHead(400)
            res.end('Missing code')
            callbackReject?.(new Error('Missing authorization code'))
            return
          }
          const receivedState = url.searchParams.get('state')
          if (receivedState !== state) {
            res.writeHead(400)
            res.end('State mismatch')
            callbackReject?.(new Error('State mismatch'))
            return
          }
          res.writeHead(200)
          res.end('Authorized')
          callbackResolve?.({ code })
        } finally {
          req.destroy()
        }
      })
      srv.on('error', (err) => {
        if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE' && callbackPort !== 0) {
          srv.listen(0, '127.0.0.1', () => {
            const bp = (srv.address() as import('net').AddressInfo).port
            signal.addEventListener('abort', () => { srv.close(() => {}); callbackReject?.(new Error('Login aborted')) })
            callbackServer = srv
            resolve({ server: srv, boundPort: bp })
          })
          return
        }
        reject(err)
        callbackReject?.(err)
      })
      srv.listen(callbackPort, '127.0.0.1', () => {
        const boundPort = (srv.address() as import('net').AddressInfo).port
        signal.addEventListener('abort', () => { srv.close(() => {}); callbackReject?.(new Error('Login aborted')) })
        callbackServer = srv
        resolve({ server: srv, boundPort })
      })
    })
  }

  async function waitForCallback(): Promise<{ code: string }> {
    return new Promise((resolve, reject) => {
      callbackResolve = resolve
      callbackReject = reject
    })
  }

  async function exchangeCode(code: string, clientId: string, verifier: string, boundPort: number, state: string, signal: AbortSignal): Promise<{ access: string; refresh: string; expires: number; accountLabel: string }> {
    const body = JSON.stringify({
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      state,
      redirect_uri: `http://${REDIRECT_HOST}:${boundPort}/callback`,
      code_verifier: verifier,
    })
    const res = await resolveFetchFn()(tokenUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body,
      signal,
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      const msg = sanitizeOAuthError(text)
      if (/invalid_grant|invalid_token|401/.test(msg)) throw new OAuthCredentialExpiredError(msg)
      throw new Error(`Claude token exchange failed (${res.status}): ${msg}`)
    }
    const data = await res.json()
    return {
      access: data.access_token,
      refresh: data.refresh_token ?? '',
      expires: Date.now() + (data.expires_in ?? 3600) * 1000,
      accountLabel: data.account?.email_address ?? data.account_label ?? data.email ?? 'Claude user',
    }
  }

  async function runCliLogin(ctx: OAuthLoginContext, cliConfigDir: string): Promise<{ access: string; accountLabel: string }> {
    if (!execCli) throw new Error('CLI execution not supported')
    const { spawn } = await import('node:child_process')
    mkdirSync(cliConfigDir, { recursive: true })
    const env = cleanEnv()
    const child = spawn('claude', ['auth', 'login'], { cwd: cliConfigDir, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let urlNotified = false

    child.stdout.on('data', (d) => {
      stdout += d
      if (!urlNotified) {
        const authUrlMatch = stdout.match(/https:\/\/[^\s]+/)
        if (authUrlMatch) {
          urlNotified = true
          void ctx.openExternal?.(authUrlMatch[0])
        }
      }
    })
    child.stderr.on('data', (d) => {
      stderr += d
      if (!urlNotified) {
        const authUrlMatch = stderr.match(/https:\/\/[^\s]+/)
        if (authUrlMatch) {
          urlNotified = true
          void ctx.openExternal?.(authUrlMatch[0])
        }
      }
    })
    ctx.notify({ type: 'info', message: 'Running CLI login... Open the URL in your browser.' })
    const timeoutId = setTimeout(() => { child.kill('SIGTERM') }, CLI_TIMEOUT_MS)
    await new Promise<void>((resolve, reject) => {
      child.on('close', (code) => {
        clearTimeout(timeoutId)
        if (code === 0) resolve()
        else reject(new Error(`CLI login failed with code ${code}: ${stderr}`))
      })
      child.on('error', (err) => {
        clearTimeout(timeoutId)
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          reject(new Error('Claude CLI (claude) not found in PATH'))
        } else {
          reject(err)
        }
      })
    })
    const credPath = join(cliConfigDir, 'credentials.json')
    if (!existsSync(credPath)) throw new Error('CLI credentials file not found')
    const creds = JSON.parse(readFileSync(credPath, 'utf8'))
    return { access: creds.api_key, accountLabel: 'CLI user' }
  }

  const adapter: import('../types').OAuthSubscriptionAdapter = {
    id: 'claude-oauth',
    displayName: 'Claude',
    authKinds: ['pkce', 'cli_bridge'] as const,
    quotaSupport: 'hybrid' as const,
    usageUrl: 'https://claude.ai/settings/usage',
    defaultApi: 'anthropic-messages',

    async login(ctx: OAuthLoginContext): Promise<void> {
      const signal = ctx.signal
      const method = ctx.method ?? 'pkce'
      const cliConfigDir = join(ctx.dataRoot, CLI_CONFIG_DIR)
      let tokens: { access: string; refresh: string; expires: number; accountLabel: string }
      if (method === 'cli') {
        const cliTokens = await runCliLogin(ctx, cliConfigDir)
        tokens = { ...cliTokens, refresh: '', expires: Date.now() + 3600_000 }
      } else {
        const { verifier, challenge } = await generatePkce()
        const state = randomUUID()
        const { server, boundPort } = await createCallbackServer(state, signal)
        const cbPromise = waitForCallback()
        // Swallow an abort rejection that never gets awaited (early error path).
        cbPromise.catch(() => {})
        try {
        const authorizeUrl = new URL(AUTH_BASE_URL)
        authorizeUrl.searchParams.set('response_type', 'code')
        authorizeUrl.searchParams.set('client_id', CLIENT_ID)
        authorizeUrl.searchParams.set('redirect_uri', `http://${REDIRECT_HOST}:${boundPort}/callback`)
        authorizeUrl.searchParams.set('scope', SCOPES)
        authorizeUrl.searchParams.set('state', state)
        authorizeUrl.searchParams.set('code_challenge', challenge)
        authorizeUrl.searchParams.set('code_challenge_method', 'S256')
        authorizeUrl.searchParams.set('code', 'true')
        ctx.notify({ type: 'auth_url', url: authorizeUrl.toString() })
        const opened = await ctx.openExternal?.(authorizeUrl.toString())
        if (opened === false) {
          ctx.notify({ type: 'info', message: 'Opening browser failed. Please visit the URL manually.' })
        }
          const { code } = await cbPromise
          tokens = await exchangeCode(code, CLIENT_ID, verifier, boundPort, state, signal)
        } finally {
          server.close(() => {})
          callbackServer = undefined
          callbackResolve = null
          callbackReject = null
        }
      }
      const credStore = credentialStore ?? getOAuthCredentialStore()
      if (!credStore) throw new Error('Credential store not configured')
      const saved = await credStore.modify('claude-oauth', async (current: import('@earendil-works/pi-ai').Credential | undefined) => {
        const now = Date.now()
        return {
          type: 'oauth',
          access: tokens.access,
          refresh: tokens.refresh ?? '',
          expires: tokens.expires ?? (now + 3600_000),
          accountLabel: tokens.accountLabel,
          email: tokens.accountLabel,
          authMode: method,
        } as unknown as import('@earendil-works/pi-ai').Credential
      })
      if (!saved) throw new OAuthCredentialExpiredError('Login failed')
    },

    needsRefresh(cred: OAuthStoredCredential, nowMs: number): boolean {
      if (!cred.expires) return false
      return cred.expires - nowMs <= 180_000
    },

    async refresh(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<OAuthStoredCredential> {
      if (!cred.refresh) throw new Error('No refresh token for Claude')
      return singleFlightRefresh('claude-oauth', async (sharedSignal) => {
        try {
          const body = JSON.stringify({
            grant_type: 'refresh_token',
            client_id: CLIENT_ID,
            refresh_token: cred.refresh,
          })
          const signal = AbortSignal.any([sharedSignal, AbortSignal.timeout(20_000)])
          const res = await resolveFetchFn()(tokenUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Accept': 'application/json',
            },
            body,
            signal,
          })
          if (!res.ok) {
            const text = await res.text().catch(() => '')
            const msg = sanitizeOAuthError(text)
            if (res.status === 401 || /invalid_grant|invalid_token|401/.test(msg)) throw new OAuthCredentialExpiredError(msg)
            throw new Error(`Claude token refresh failed (${res.status}): ${msg}`)
          }
          const data = await res.json()
          const credStore = credentialStore ?? getOAuthCredentialStore()
          if (!credStore) throw new Error('Credential store not configured')
          const saved = await credStore.modify('claude-oauth', async (current: import('@earendil-works/pi-ai').Credential | undefined) => {
            if (!current || current.type !== 'oauth') return current
            const c = current as OAuthStoredCredential
            const updated = {
              ...c,
              type: 'oauth' as const,
              access: data.access_token,
              refresh: data.refresh_token ?? cred.refresh,
              expires: Date.now() + (data.expires_in ?? 3600) * 1000,
            }
            return updated as unknown as import('@earendil-works/pi-ai').Credential
          })
          if (!saved) throw new OAuthCredentialExpiredError('Refresh failed')
          return saved as unknown as OAuthStoredCredential
        } catch (err) {
          if (err instanceof OAuthCredentialExpiredError) throw err
          throw err
        }
      }, ctx.signal)
    },

    async listModels(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<OAuthModelDef[]> {
      const origin = stripTrailingV1(apiBaseUrl)
      const fetchPage = async (access: string, afterId?: string): Promise<Response> => {
        const fetchFn = resolveFetchFn()
        const url = new URL(`${origin}/v1/models`)
        url.searchParams.set('limit', '100')
        if (afterId) url.searchParams.set('after_id', afterId)
        const signals: AbortSignal[] = [AbortSignal.timeout(OAUTH_LIST_MODELS_TIMEOUT_MS)]
        if (ctx.signal) signals.push(ctx.signal)
        const signal = signals.length === 1 ? signals[0]! : AbortSignal.any(signals)
        return fetchFn(url.toString(), {
          headers: {
            Authorization: `Bearer ${access}`,
            'anthropic-version': '2023-06-01',
            'anthropic-beta': 'oauth-2025-04-20,claude-code-20250219',
            Accept: 'application/json',
          },
          signal,
          redirect: 'error',
        })
      }
      try {
        let access = cred.access
        let res = await fetchPage(access)
        if (res.status === 401 && typeof cred.refresh === 'string' && cred.refresh !== '') {
          try {
            const refreshed = await adapter.refresh!(ctx, cred)
            access = refreshed.access
            res = await fetchPage(access)
          } catch {
            return [...CLAUDE_FALLBACK_MODELS]
          }
        }
        if (!res.ok) return [...CLAUDE_FALLBACK_MODELS]
        const seen = new Set<string>()
        const models: OAuthModelDef[] = []
        let afterId: string | undefined
        for (let page = 0; page < 5; page++) {
          let data: any
          if (page === 0) {
            data = await res.json().catch(() => undefined)
          } else {
            const nextRes = await fetchPage(access, afterId)
            if (!nextRes.ok) break
            data = await nextRes.json().catch(() => undefined)
          }
          if (!data || !Array.isArray(data.data)) break
          for (const m of data.data) {
            if (!m || typeof m !== 'object') continue
            const id = typeof m.id === 'string' ? m.id.trim() : ''
            if (!id || seen.has(id)) continue
            if (m.lifecycle === 'retired') continue
            seen.add(id)
            const displayName = typeof m.display_name === 'string' && m.display_name.trim() !== '' ? m.display_name.trim() : undefined
            const nameField = typeof m.name === 'string' && m.name.trim() !== '' ? m.name.trim() : undefined
            const thinkingSupported = typeof m.capabilities?.thinking?.supported === 'boolean' ? m.capabilities.thinking.supported : undefined
            models.push({
              id,
              name: displayName ?? nameField ?? id,
              api: 'anthropic-messages',
              reasoning: thinkingSupported !== undefined ? thinkingSupported : !/claude-3-haiku|haiku-3/i.test(id),
              input: m.capabilities?.image_input?.supported === false ? ['text'] : ['text', 'image'],
              contextWindow: positivityInt(m.max_input_tokens, m.context_window) ?? 200_000,
              maxTokens: positivityInt(m.max_tokens, m.max_output_tokens) ?? 64_000,
            })
          }
          if (data.has_more === true && typeof data.last_id === 'string' && data.last_id !== '') afterId = data.last_id
          else if (data.has_more === true && models.length > 0) afterId = models[models.length - 1]!.id
          else break
          if (!afterId) break
        }
        if (models.length === 0) return [...CLAUDE_FALLBACK_MODELS]
        return models
      } catch {
        return [...CLAUDE_FALLBACK_MODELS]
      }
    },

    async forwardRequest(ctx: OAuthForwardContext, req: OAuthForwardRequest): Promise<Response> {
      const credStore = credentialStore ?? getOAuthCredentialStore()
      if (!credStore) throw new Error('Credential store not configured')
      const cred = await ctx.getCredential()
      if (!cred || cred.type !== 'oauth') throw new Error('Not signed in')
      const oauthCred = cred as OAuthStoredCredential
      const headers = new Headers(req.headers)
      const sessionHeader = headers.get('x-fatiao-session-id') ||
        headers.get('x-claude-code-session-id') ||
        headers.get('session_id') ||
        headers.get('session-id') ||
        headers.get('x-session-id') ||
        undefined
      for (const k of ['authorization', 'x-api-key', 'cookie']) headers.delete(k)
      for (const key of [...headers.keys()]) {
        if (key.toLowerCase().startsWith('x-fatiao-')) headers.delete(key)
      }
      headers.set('Authorization', `Bearer ${oauthCred.access}`)
      headers.set('anthropic-version', '2023-06-01')
      headers.set('user-agent', `claude-cli/${getClaudeClientVersion()}`)
      headers.set('x-app', 'cli')
      if (!headers.has('x-stainless-lang')) headers.set('x-stainless-lang', 'js')
      if (!headers.has('x-stainless-runtime')) headers.set('x-stainless-runtime', 'node')
      if (!headers.has('x-stainless-os')) headers.set('x-stainless-os', process.platform)
      if (!headers.has('x-stainless-arch')) headers.set('x-stainless-arch', process.arch)
      if (sessionHeader) headers.set('x-claude-code-session-id', sessionHeader)

      const existingBeta = headers.get('anthropic-beta')
      const betaFlags: string[] = []
      const addBeta = (flag: string): void => {
        const trimmed = flag.trim()
        if (trimmed && !betaFlags.includes(trimmed)) betaFlags.push(trimmed)
      }
      addBeta('oauth-2025-04-20')
      addBeta('claude-code-20250219')
      if (existingBeta) {
        for (const flag of existingBeta.split(',')) addBeta(flag)
      }
      headers.set('anthropic-beta', betaFlags.join(','))

      let path = req.path
      if (!apiBaseUrl.endsWith('/v1') && !path.startsWith('/v1')) {
        path = `/v1${path}`
      }
      const url = `${apiBaseUrl}${path}${req.search}`
      const isMessagesPath = /\/messages\/?$/.test(path) || /\/messages\//.test(path)

      let parsedBody: Record<string, unknown> | undefined
      if (req.body.byteLength > 0) {
        try {
          const parsed = JSON.parse(Buffer.from(req.body).toString())
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) parsedBody = parsed as Record<string, unknown>
        } catch { parsedBody = undefined }
      }
      const sessionKey = sessionHeader ||
        (parsedBody && typeof parsedBody.prompt_cache_key === 'string' ? parsedBody.prompt_cache_key : '') ||
        (parsedBody && typeof (parsedBody.metadata as Record<string, unknown> | undefined)?.user_id === 'string'
          ? String((parsedBody.metadata as Record<string, unknown>).user_id)
          : '') ||
        ''

      let bodyBytes = req.body
      if (isMessagesPath && parsedBody) {
        restoreThinkingSignatures(parsedBody, sessionKey)
        bodyBytes = new TextEncoder().encode(JSON.stringify(parsedBody))
      }

      const doFetch = async (): Promise<Response> => resolveFetchFn()(url, {
        method: req.method,
        headers: Object.fromEntries(headers.entries()),
        body: bodyBytes.byteLength > 0 ? (Buffer.from(bodyBytes) as unknown as BodyInit) : undefined,
        signal: ctx.signal,
      })

      let res = await doFetch()
      if (isMessagesPath && res.status === 400) {
        let errText = ''
        try {
          if (typeof (res as Response).clone === 'function') {
            errText = await res.clone().text()
          } else if (typeof (res as Response).text === 'function') {
            errText = await res.text()
            res = new Response(errText, { status: res.status, statusText: res.statusText, headers: res.headers })
          }
        } catch { /* ignore body read */ }
        if (parsedBody && /thinking/i.test(errText) && /signature/i.test(errText)) {
          await res.body?.cancel().catch(() => {})
          stripThinkingBlocks(parsedBody)
          bodyBytes = new TextEncoder().encode(JSON.stringify(parsedBody))
          res = await doFetch()
        }
      }

      let finalRes = res
      if (isMessagesPath && res.ok) {
        const contentType = res.headers?.get?.('content-type') || ''
        const isStreaming = !!res.body && (contentType.includes('text/event-stream') || parsedBody?.stream === true)
        if (isStreaming && res.body) {
          try {
            const observer = createThinkingSignatureObserverStream(sessionKey)
            const observedBody = res.body.pipeThrough(observer)
            finalRes = new Response(observedBody, {
              status: res.status,
              statusText: res.statusText,
              headers: res.headers,
            })
          } catch {
            finalRes = res
          }
        } else if (typeof (res as Response).clone === 'function') {
          try {
            const json = await res.clone().json()
            observeAnthropicJsonSignatures(json, sessionKey)
          } catch { /* non-JSON or unreadable body: ignore */ }
        }
      }

      await ctx.onResponse(finalRes)
      return finalRes
    },

    async readQuota(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<import('../types').QuotaSnapshot> {
      // Live OAuth usage API first (non-CLI accounts with a bearer token).
      if (cred.authMode !== 'cli' && typeof cred.access === 'string' && cred.access !== '') {
        const apiOrigin = stripTrailingV1(apiBaseUrl)
        const fetchUsage = async (access: string) => {
          const signals: AbortSignal[] = [AbortSignal.timeout(10_000)]
          if (ctx.signal) signals.push(ctx.signal)
          const signal = signals.length === 1 ? signals[0]! : AbortSignal.any(signals)
          return resolveFetchFn()(`${apiOrigin}/api/oauth/usage`, {
            headers: {
              Authorization: `Bearer ${access}`,
              'anthropic-beta': 'oauth-2025-04-20',
              Accept: 'application/json',
              'User-Agent': 'claude-code/2.1.0',
            },
            signal,
            redirect: 'error',
          })
        }
        try {
          let res = await fetchUsage(cred.access)
          if (res.status === 401 && typeof cred.refresh === 'string' && cred.refresh !== '') {
            let refreshedCred: OAuthStoredCredential | undefined
            try {
              refreshedCred = await adapter.refresh!(ctx, cred)
            } catch (err) {
              // A rejected refresh token means the account must re-authenticate:
              // surface it instead of degrading to a CLI/passive snapshot.
              if (err instanceof OAuthCredentialExpiredError) throw err
              refreshedCred = undefined
            }
            if (refreshedCred) {
              res = await fetchUsage(refreshedCred.access)
              if (res.status === 401) throw new OAuthCredentialExpiredError('Claude quota unauthorized')
            }
            // Refresh failed/unavailable: fall through to CLI degrade below.
          }
          if (res.status === 200) {
            const payload = await res.json().catch(() => undefined)
            const snap = parseClaudeOAuthUsageResponse(payload)
            if (snap.windows.length > 0) return snap
          } // 401 without a refresh token is a non-200: fall through to CLI degrade.
        } catch (err) {
          if (err instanceof OAuthCredentialExpiredError) throw err
          // Network/abort/non-200: fall through to CLI degrade below.
          if (ctx.signal?.aborted) throw err
        }
      }
      if (!execCli) {
        return {
          providerId: 'claude-oauth',
          status: 'unavailable',
          windows: [],
          source: 'passive',
          usageUrl: 'https://claude.ai/settings/usage',
        }
      }
      try {
        const cliConfigDir = join(ctx.dataRoot, CLI_CONFIG_DIR)
        let cliCwd = cliConfigDir
        if (!existsSync(cliCwd)) {
          cliCwd = existsSync(ctx.dataRoot) ? ctx.dataRoot : cliConfigDir
          if (!existsSync(cliCwd)) mkdirSync(cliCwd, { recursive: true })
        }
        const result = await execCli('claude', ['-p', '/usage'], { cwd: cliCwd, env: cleanEnv(), timeout: CLI_TIMEOUT_MS })
        const parsed = parseClaudeCliUsageOutput(result.stdout)
        return {
          providerId: 'claude-oauth',
          status: parsed.enterpriseUsageBased ? 'ok' : (parsed.windows.length > 0 ? 'ok' : 'unavailable'),
          plan: parsed.plan,
          windows: parsed.windows,
          source: 'active',
          readAt: new Date().toISOString(),
          usageUrl: 'https://claude.ai/settings/usage',
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          return {
            providerId: 'claude-oauth',
            status: 'unavailable',
            windows: [],
            source: 'passive',
            usageUrl: 'https://claude.ai/settings/usage',
          }
        }
        throw err
      }
    },

    async onPassiveResponse(ctx: OAuthAdapterContext, res: Response): Promise<import('../types').QuotaSnapshot | null> {
      const windows = parseClaudeRateLimitHeaders(res.headers)
      if (windows.length === 0) return null
      return {
        providerId: 'claude-oauth',
        status: 'ok',
        windows,
        source: 'passive',
        readAt: new Date().toISOString(),
        usageUrl: 'https://claude.ai/settings/usage',
      }
    },

    async status(_ctx, cred) {
      return { signedIn: true, status: 'connected', accountLabel: cred.accountLabel ?? cred.email, plan: cred.plan };
    },

    dispose() {
      if (callbackServer) {
        callbackServer.close(() => {})
        callbackServer = undefined
      }
    },
  }
  return adapter
}

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const k of Object.keys(process.env)) {
    if (!/^CLAUDECODE$/i.test(k)) env[k] = process.env[k]!
  }
  return env
}

/** Real CLI bridge used when the adapter is constructed with no options. */
function defaultExecCli(
  cmd: string,
  args: string[],
  opts?: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      { cwd: opts?.cwd, env: opts?.env, timeout: opts?.timeout, maxBuffer: 10 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          // Preserve ENOENT so readQuota's "CLI missing" branch still degrades.
          reject(err)
          return
        }
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), exitCode: 0 })
      },
    )
  })
}

let _singleton: import('../types').OAuthSubscriptionAdapter | undefined

export const claudeOAuthAdapter = createClaudeOAuthAdapter()
