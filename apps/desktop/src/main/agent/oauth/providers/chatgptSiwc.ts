/**
 * ChatGPT Official OpenAI Sign in with ChatGPT (SIWC) OAuth adapter — id: 'chatgpt-api'.
 *
 * PKCE + dynamic client registration flow to auth.openai.com.
 * Persist credentials via credentialStore.modify() only; never leak access/refresh/idToken.
 */

import { sanitizeOAuthError, type FatiaoCredentialStore, type OAuthAdapterContext, type OAuthForwardContext, type OAuthForwardRequest, type OAuthLoginContext, type OAuthLoginNotifyEvent, type OAuthModelDef, type OAuthStoredCredential, type OAuthSubscriptionAdapter } from '../types'
import { OAuthCredentialExpiredError } from '../types'
import type { Server } from 'node:http'
import type { Credential } from '@earendil-works/pi-ai'
import * as http from 'node:http'
import { join } from 'node:path'
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'

const AUTH_BASE_URL = 'https://auth.openai.com/api/accounts'
const API_BASE_URL = 'https://api.openai.com/v1'
const CALLBACK_HOST = '127.0.0.1'
const CALLBACK_PORT = 1455
const HOST_ID_FILE = 'oauth-chatgpt-host-id'
const CLIENT_ID_KEY = 'clientId'
const HOST_ID_KEY = 'hostId'
const SUBJECT_KEY = 'subject'
const EMAIL_KEY = 'email'
const ID_TOKEN_KEY = 'idToken'
const LOGIN_HINT_KEY = 'login_hint'
const PLAN_KEY = 'plan'
const ACCOUNT_LABEL_KEY = 'accountLabel'

export function createChatgptSiwcAdapter(opts?: {
  fetchFn?: typeof globalThis.fetch
  authBaseUrl?: string
  apiBaseUrl?: string
  callbackPort?: number
  credentialStore?: FatiaoCredentialStore
}): OAuthSubscriptionAdapter {
  const fetchFn = opts?.fetchFn ?? globalThis.fetch
  const authBaseUrl = opts?.authBaseUrl ?? AUTH_BASE_URL
  const apiBaseUrl = opts?.apiBaseUrl ?? API_BASE_URL
  const callbackPort = opts?.callbackPort ?? CALLBACK_PORT
  const credentialStore = opts?.credentialStore

  let server: Server | undefined

  async function ensureHostId(dataRoot: string): Promise<string> {
    const hostIdPath = join(dataRoot, HOST_ID_FILE)
    try {
      if (existsSync(hostIdPath)) {
        const content = readFileSync(hostIdPath, 'utf8').trim()
        if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(content)) {
          return content
        }
      }
    } catch {
      // ignore read errors
    }
    const uuid = randomUUID()
    try {
      mkdirSync(dataRoot, { recursive: true })
      writeFileSync(hostIdPath, uuid, { mode: 0o600 })
    } catch {
      // ignore write errors
    }
    return uuid
  }

  async function generatePkce(): Promise<{ verifier: string; challenge: string }> {
    const randomBytes = new Uint8Array(32)
    crypto.getRandomValues(randomBytes)
    const verifier = Array.from(randomBytes)
      .map((b) => String.fromCharCode(b + 97))
      .join('')
    const encoder = new TextEncoder()
    const data = encoder.encode(verifier)
    const hash = await crypto.subtle.digest('SHA-256', data)
    const hashBuffer = Array.from(new Uint8Array(hash))
    const challenge = btoa(String.fromCharCode(...hashBuffer))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
    return { verifier, challenge }
  }

  async function decodeJwt(token: string): Promise<Record<string, unknown>> {
    const parts = token.split('.')
    if (parts.length !== 3) throw new Error('Invalid JWT format')
    const payload = parts[1]
    const decoder = new TextDecoder()
    const json = decoder.decode(Buffer.from(payload, 'base64'))
    return JSON.parse(json)
  }

  async function validateIdToken(idToken: string, clientId: string, nonce: string, expectedSub?: string): Promise<{ email: string; plan: string; subject: string }> {
    const claims = await decodeJwt(idToken)
    const iss = claims.iss as string
    if (!iss.startsWith('https://auth.openai.com')) throw new Error('Invalid issuer')
    const aud = claims.aud as string | string[]
    const audList = Array.isArray(aud) ? aud : [aud]
    if (!audList.includes(clientId)) throw new Error('Invalid audience')
    if (claims.nonce !== nonce) throw new Error('Nonce mismatch')
    const sub = claims.sub as string
    if (!sub) throw new Error('Missing subject')
    if (expectedSub && sub !== expectedSub) throw new Error('Subject mismatch on reconnect')
    const email = claims.email as string
    if (!email) throw new Error('Missing email')
    let plan = claims.chatgpt_plan_type as string
    if (!plan) {
      try {
        const res = await fetchFn('https://api.openai.com/auth', { headers: { Authorization: `Bearer ${claims.at}` } })
        if (res.ok) {
          const data = await res.json()
          plan = data.plan || plan
        }
      } catch {
        // ignore fetch errors
      }
    }
    return { email, plan, subject: sub }
  }

  let callbackServer: Server | undefined
  let callbackResolve: ((value: { code: string; clientId?: string }) => void) | null = null
  let callbackReject: ((reason: Error) => void) | null = null

  async function createCallbackServer(state: string, signal: AbortSignal): Promise<{ server: Server; boundPort: number }> {
    return new Promise((resolve, reject) => {
      const srv = http.createServer(async (req, res) => {
        try {
          const url = new URL(req.url!, `http://${CALLBACK_HOST}:${callbackPort}`)
          if (url.pathname !== '/callback') {
            res.writeHead(404)
            res.end('Not found')
            return
          }
          const code = url.searchParams.get('code')
          const clientId = url.searchParams.get('client_id') ?? 'dynamic_agent_client'
          const error = url.searchParams.get('error')
          if (error) {
            res.writeHead(400)
            res.end('Authorization failed')
            reject(new Error(`OAuth error: ${error}`))
            return
          }
          if (!code) {
            res.writeHead(400)
            res.end('Missing code')
            reject(new Error('Missing authorization code'))
            return
          }
          const receivedState = url.searchParams.get('state')
          if (receivedState !== state) {
            res.writeHead(400)
            res.end('State mismatch')
            reject(new Error('State mismatch'))
            return
          }
          res.writeHead(200)
          res.end('Authorized')
          callbackResolve?.({ code, clientId })
        } finally {
          req.destroy()
        }
      })
      srv.on('error', reject)
      srv.listen(callbackPort, CALLBACK_HOST, async () => {
        let boundPort = (srv.address() as import('net').AddressInfo).port
        if (boundPort === 0) {
          srv.close()
          try {
            await new Promise<void>((res, rej) => {
              srv.listen(0, CALLBACK_HOST, () => {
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
          reject(new Error('Login aborted'))
        })
        callbackServer = srv
        resolve({ server: srv, boundPort })
      })
    })
  }

  async function waitForCallback(): Promise<{ code: string; clientId?: string }> {
    return new Promise((resolve, reject) => {
      callbackResolve = resolve
      callbackReject = reject
    })
  }

  async function exchangeCode(code: string, clientId: string, verifier: string, signal: AbortSignal): Promise<{ access: string; refresh: string; expires: number; idToken: string }> {
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      redirect_uri: `http://${CALLBACK_HOST}:${callbackPort}/callback`,
      code_verifier: verifier,
    })
    const res = await fetchFn(`${authBaseUrl}/oauth/token`, {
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
      idToken: data.id_token ?? '',
    }
  }

  const adapter: OAuthSubscriptionAdapter = {
    id: 'chatgpt-api',
    displayName: 'ChatGPT',
    authKinds: ['pkce'] as const,
    quotaSupport: 'unavailable' as const,
    usageUrl: 'https://chatgpt.com/settings/usage',
    defaultApi: 'openai-responses',

    async login(ctx: OAuthLoginContext): Promise<void> {
      const hostId = await ensureHostId(ctx.dataRoot)
      const { verifier, challenge } = await generatePkce()
      const state = randomUUID()
      const nonce = randomUUID()
      const cbPromise = waitForCallback()
      const { server, boundPort } = await createCallbackServer(state, ctx.signal)
      const authorizeUrl = new URL(`${authBaseUrl}/authorize`)
      authorizeUrl.searchParams.set('response_type', 'code')
      authorizeUrl.searchParams.set('client_id', 'dynamic_agent_client')
      authorizeUrl.searchParams.set('agent_name_hint', 'fatiao')
      authorizeUrl.searchParams.set('redirect_uri', `http://${CALLBACK_HOST}:${boundPort}/callback`)
      authorizeUrl.searchParams.set('scope', 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct')
      authorizeUrl.searchParams.set('resource', 'https://api.openai.com/v1')
      authorizeUrl.searchParams.set('state', state)
      authorizeUrl.searchParams.set('nonce', nonce)
      authorizeUrl.searchParams.set('code_challenge', challenge)
      authorizeUrl.searchParams.set('code_challenge_method', 'S256')
      authorizeUrl.searchParams.set('host_id', hostId)
      if (ctx.signal.aborted) throw new Error('Login aborted')
      ctx.notify({ type: 'auth_url', url: authorizeUrl.toString() })
      const opened = await ctx.openExternal?.(authorizeUrl.toString())
      if (opened === false) {
        ctx.notify({ type: 'info', message: 'Opening browser failed. Please visit the URL manually.' })
      }
      const { code, clientId: returnedClientId } = await cbPromise
      const finalClientId = returnedClientId ?? 'dynamic_agent_client'
      const tokens = await exchangeCode(code, finalClientId, verifier, ctx.signal)
      const { email, plan, subject } = await validateIdToken(tokens.idToken, finalClientId, nonce)
      const credStore = credentialStore ?? getOAuthCredentialStore()
      if (!credStore) throw new Error('Credential store not configured')
      const saved = await credStore.modify('chatgpt-api', async (current: import('@earendil-works/pi-ai').Credential | undefined) => {
        const existing = current as OAuthStoredCredential | undefined
        const loginHint = existing?.[EMAIL_KEY]
        const idTokenHint = existing?.[ID_TOKEN_KEY]
        const newCred: OAuthStoredCredential = {
          type: 'oauth',
          access: tokens.access,
          refresh: tokens.refresh ?? '',
          expires: tokens.expires ?? 0,
          idToken: tokens.idToken,
          clientId: finalClientId,
          hostId,
          subject,
          email,
          [ACCOUNT_LABEL_KEY]: email,
          [PLAN_KEY]: plan,
        }
        if (existing?.[CLIENT_ID_KEY]) {
          newCred.clientId = existing.clientId
          if (loginHint) newCred.email = loginHint
          if (idTokenHint) newCred.idToken = idTokenHint
        }
        return newCred as unknown as import('@earendil-works/pi-ai').Credential
      })
      if (!saved) throw new OAuthCredentialExpiredError('Login failed')
    },

    async logout(ctx: OAuthAdapterContext): Promise<void> {
      const credStore = credentialStore ?? getOAuthCredentialStore()
      if (!credStore) return
      const cred = await credStore.read('chatgpt-api')
      if (!cred || cred.type !== 'oauth') return
      const oauthCred = cred as OAuthStoredCredential
      if (!oauthCred.refresh || !oauthCred.clientId) return
      try {
        const body = new URLSearchParams({
          token: oauthCred.refresh,
          client_id: oauthCred.clientId,
        })
        await fetchFn(`${authBaseUrl}/oauth/revoke`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body,
        })
      } catch {
        // Best-effort revoke, ignore failures
      }
    },

    needsRefresh(cred: OAuthStoredCredential, nowMs: number): boolean {
      if (!cred.expires) return false
      return cred.expires - nowMs <= 180_000
    },

    async refresh(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<OAuthStoredCredential> {
      if (!cred.refresh || !cred.clientId) throw new Error('No refresh token')
      try {
        const body = new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: cred.refresh,
          client_id: cred.clientId,
        })
        const res = await fetchFn(`${authBaseUrl}/oauth/token`, {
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
        const saved = await credStore.modify('chatgpt-api', async (current: import('@earendil-works/pi-ai').Credential | undefined) => {
          const c = current as OAuthStoredCredential | undefined
          const updated: OAuthStoredCredential = {
            ...c,
            type: 'oauth',
            access: data.access_token,
            refresh: data.refresh_token ?? cred.refresh ?? '',
            expires: Date.now() + (data.expires_in ?? 3600) * 1000,
            idToken: data.id_token ?? c?.idToken,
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
        { id: 'gpt-5.4', name: 'GPT-5.4', api: 'openai-responses' },
        { id: 'gpt-5.4-mini', name: 'GPT-5.4 Mini', api: 'openai-responses' },
        { id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex', api: 'openai-responses' },
        { id: 'o3', name: 'o3', api: 'openai-responses' },
        { id: 'gpt-4.1', name: 'GPT-4.1', api: 'openai-responses' },
      ]
    },

    async forwardRequest(ctx: OAuthForwardContext, req: OAuthForwardRequest): Promise<Response> {
      const credStore = credentialStore ?? getOAuthCredentialStore()
      if (!credStore) throw new Error('Credential store not configured')
      const cred = await credStore.read('chatgpt-api')
      if (!cred || cred.type !== 'oauth') throw new Error('Not signed in')
      const oauthCred = cred as OAuthStoredCredential
      const headers = new Headers(req.headers)
      for (const k of ['authorization', 'cookie']) headers.delete(k)
      headers.set('Authorization', `Bearer ${oauthCred.access}`)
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
      const credStore = credentialStore ?? getOAuthCredentialStore()
      if (!credStore) throw new Error('Credential store not configured')
      const openaiCred = await credStore.read('openai-codex')
      if (openaiCred?.type === 'oauth') {
        const snap = _quotaCache.get('openai-codex')
        if (snap && snap.windows && snap.windows.length > 0) {
          return {
            providerId: 'chatgpt-api',
            status: 'ok',
            plan: cred.plan,
            accountLabel: cred.email,
            windows: snap.windows,
            source: 'passive',
            readAt: new Date().toISOString(),
            usageUrl: 'https://chatgpt.com/settings/usage',
          }
        }
      }
      return {
        providerId: 'chatgpt-api',
        status: 'unavailable',
        plan: cred.plan,
        accountLabel: cred.email,
        windows: [],
        source: 'unavailable',
        readAt: new Date().toISOString(),
        usageUrl: 'https://chatgpt.com/settings/usage',
      }
    },

    async onPassiveResponse(ctx: OAuthAdapterContext, res: Response): Promise<import('../types').QuotaSnapshot | null> {
      if (res.status !== 429) return null
      const retryAfter = res.headers.get('Retry-After')
      const resetsAt = retryAfter ? new Date(Date.now() + Number(retryAfter) * 1000).toISOString() : undefined
      return {
        providerId: 'chatgpt-api',
        status: 'ok',
        plan: ctx.dataRoot ? undefined : undefined,
        accountLabel: undefined,
        windows: [{ id: 'rate_limit', name: 'Rate limit', used: 100, resetsAt, spanSeconds: Number(retryAfter) ?? 60, status: 'rejected' }],
        source: 'passive',
        readAt: new Date().toISOString(),
        usageUrl: 'https://chatgpt.com/settings/usage',
      }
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

let _singleton: import('../types').OAuthSubscriptionAdapter | undefined

export function getOAuthCredentialStore(): import('../types').FatiaoCredentialStore | undefined {
  try {
    const idx = require('../index') as { getOAuthCredentialStore?: () => import('../types').FatiaoCredentialStore }
    return idx?.getOAuthCredentialStore?.()
  } catch {
    return undefined
  }
}

const _quotaCache = new Map<string, import('../types').QuotaSnapshot>()

export const chatgptSiwcAdapter = createChatgptSiwcAdapter()
