/**
 * Claude OAuth + CLI sign-in adapter — id: 'claude-oauth'.
 *
 * PKCE flow to claude.ai + optional CLI bridge mode.
 * Persist credentials via credentialStore.modify() only; never touch user's anthropic API key.
 */

import { sanitizeOAuthError, type FatiaoCredentialStore, type OAuthAdapterContext, type OAuthForwardContext, type OAuthForwardRequest, type OAuthLoginContext, type OAuthLoginNotifyEvent, type OAuthModelDef, type OAuthStoredCredential } from '../types'
import { parseClaudeRateLimitHeaders, parseClaudeCliUsageOutput } from './claudeLimits'
import { OAuthCredentialExpiredError } from '../types'
import type { Server } from 'node:http'
import type { Credential } from '@earendil-works/pi-ai'
import * as http from 'node:http'
import { join } from 'node:path'
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { getOAuthCredentialStore } from '../storeRef'

const AUTH_BASE_URL = 'https://claude.ai/oauth/authorize'
const API_BASE_URL = 'https://api.anthropic.com'
const CALLBACK_PORT = 53692
const CLI_CONFIG_DIR = 'claude-cli-config'
const CLI_TIMEOUT_MS = 45_000

export function createClaudeOAuthAdapter(opts?: {
  fetchFn?: typeof globalThis.fetch
  apiBaseUrl?: string
  execCli?: (cmd: string, args: string[], opts?: any) => Promise<{ stdout: string; stderr: string; exitCode: number }>
  callbackPort?: number
  credentialStore?: FatiaoCredentialStore
}): import('../types').OAuthSubscriptionAdapter {
  const fetchFn = opts?.fetchFn ?? globalThis.fetch
  const apiBaseUrl = opts?.apiBaseUrl ?? API_BASE_URL
  const execCli = opts?.execCli
  const callbackPort = opts?.callbackPort ?? CALLBACK_PORT
  const credentialStore = opts?.credentialStore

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
          const url = new URL(req.url!, `http://127.0.0.1:${callbackPort}`)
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
      srv.on('error', (err) => { reject(err); callbackReject?.(err) })
      srv.listen(callbackPort, '127.0.0.1', async () => {
        let boundPort = (srv.address() as import('net').AddressInfo).port
        if (boundPort === 0) {
          srv.close()
          try {
            await new Promise<void>((res, rej) => {
              srv.listen(0, '127.0.0.1', () => {
                boundPort = (srv.address() as import('net').AddressInfo).port
                res()
              })
              srv.on('error', rej)
            })
          } catch (err) {
            reject(err)
            return
          }
        }
        signal.addEventListener('abort', () => {
          srv.close(() => {})
          callbackReject?.(new Error('Login aborted'))
        })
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

  async function exchangeCode(code: string, clientId: string, verifier: string, boundPort: number, signal: AbortSignal): Promise<{ access: string; refresh: string; expires: number; accountLabel: string }> {
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      redirect_uri: `http://127.0.0.1:${boundPort}/callback`,
      code_verifier: verifier,
    })
    const res = await fetchFn(`${AUTH_BASE_URL.replace('/authorize', '/token')}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal,
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(sanitizeOAuthError(text))
    }
    const data = await res.json()
    return {
      access: data.access_token,
      refresh: data.refresh_token ?? '',
      expires: Date.now() + (data.expires_in ?? 3600) * 1000,
      accountLabel: data.account_label ?? data.email ?? 'Claude user',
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
    child.stdout.on('data', d => { stdout += d })
    child.stderr.on('data', d => { stderr += d })
    ctx.notify({ type: 'info', message: 'Running CLI login... Open the URL in your browser.' })
    const authUrlMatch = stdout.match(/https:\/\/[^\s]+/)
    if (authUrlMatch) {
      ctx.notify({ type: 'auth_url', url: authUrlMatch[0] })
    }
    const timeoutId = setTimeout(() => { child.kill('SIGTERM') }, CLI_TIMEOUT_MS)
    await new Promise<void>((resolve, reject) => {
      child.on('close', (code) => {
        clearTimeout(timeoutId)
        if (code === 0) resolve()
        else reject(new Error(`CLI login failed with code ${code}: ${stderr}`))
      })
      ctx.signal.addEventListener('abort', () => {
        clearTimeout(timeoutId)
        child.kill('SIGTERM')
        reject(new Error('Login aborted'))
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
        const cbPromise = waitForCallback()
        const { server, boundPort } = await createCallbackServer(state, signal)
        const authorizeUrl = `${AUTH_BASE_URL}?response_type=code&client_id=fatiao-client&redirect_uri=http://127.0.0.1:${boundPort}/callback&scope=profile+email&state=${state}&code_challenge=${challenge}&code_challenge_method=S256`
        ctx.notify({ type: 'auth_url', url: authorizeUrl })
        const opened = await ctx.openExternal?.(authorizeUrl)
        if (opened === false) {
          ctx.notify({ type: 'info', message: 'Opening browser failed. Please visit the URL manually.' })
        }
        try {
          const { code } = await cbPromise
          tokens = await exchangeCode(code, 'fatiao-client', verifier, boundPort, signal)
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
      try {
        const body = new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: cred.refresh,
          client_id: 'fatiao-client',
        })
        const res = await fetchFn(`${AUTH_BASE_URL.replace('/authorize', '/token')}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body,
        })
        if (!res.ok) {
          const text = await res.text().catch(() => '')
          const msg = sanitizeOAuthError(text)
          if (/invalid_grant|invalid_token|401/.test(msg)) throw new OAuthCredentialExpiredError(msg)
          throw new Error(msg)
        }
        const data = await res.json()
        const credStore = credentialStore ?? getOAuthCredentialStore()
        if (!credStore) throw new Error('Credential store not configured')
        const saved = await credStore.modify('claude-oauth', async (current: import('@earendil-works/pi-ai').Credential | undefined) => {
          const c = current as OAuthStoredCredential | undefined
          const updated = {
            ...c,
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
    },

    async listModels(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<OAuthModelDef[]> {
      return [
        { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', api: 'anthropic-messages' },
        { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', api: 'anthropic-messages' },
        { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', api: 'anthropic-messages' },
      ]
    },

    async forwardRequest(ctx: OAuthForwardContext, req: OAuthForwardRequest): Promise<Response> {
      const credStore = credentialStore ?? getOAuthCredentialStore()
      if (!credStore) throw new Error('Credential store not configured')
      const cred = await credStore.read('claude-oauth')
      if (!cred || cred.type !== 'oauth') throw new Error('Not signed in')
      const oauthCred = cred as OAuthStoredCredential
      const headers = new Headers(req.headers)
      for (const k of ['authorization', 'cookie']) headers.delete(k)
      headers.set('Authorization', `Bearer ${oauthCred.access}`)
      headers.set('anthropic-version', '2023-06-01')
      const url = `${apiBaseUrl}${req.path}${req.search}`
      const res = await fetchFn(url, {
        method: req.method,
        headers: Object.fromEntries(headers.entries()),
        body: req.body.byteLength > 0 ? (Buffer.from(req.body) as unknown as BodyInit) : undefined,
      })
      await ctx.onResponse(res)
      return res
    },

    async readQuota(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<import('../types').QuotaSnapshot> {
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
        const result = await execCli('claude', ['-p', '/usage'], { cwd: join(ctx.dataRoot, CLI_CONFIG_DIR), env: cleanEnv(), timeout: CLI_TIMEOUT_MS })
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
    if (!/^CLAUDECODE$/i.test(k) && !/^HTTPS?_PROXY$/i.test(k)) env[k] = process.env[k]!
  }
  return env
}

let _singleton: import('../types').OAuthSubscriptionAdapter | undefined

export const claudeOAuthAdapter = createClaudeOAuthAdapter()
