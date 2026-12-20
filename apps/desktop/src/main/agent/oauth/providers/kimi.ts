/**
 * Kimi OAuth adapter — device flow + real-time quota.
 *
 * Protocol: https://auth.kimi.com with official OAuth device code flow.
 */

import { parseKimiUsageResponse } from './kimiUsage.js'
import type {
  OAuthAdapterContext,
  OAuthLoginContext,
  OAuthStoredCredential,
  OAuthForwardRequest,
  OAuthForwardContext,
  OAuthSubscriptionAdapter,
  QuotaSnapshot,
  FatiaoCredentialStore,
} from '../types.js'
import { sanitizeOAuthError, OAuthCredentialExpiredError } from '../types.js'
import { fetchWithTimeout, markFallbackModelList } from './shared.js'
import { getOAuthCredentialStore } from '../storeRef'
import { singleFlightRefresh } from './shared'
import os from 'node:os'
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

const DEFAULT_HOST = 'https://auth.kimi.com' as const
const DEFAULT_CLIENT_ID = '17e5f671-d194-4dfb-9706-5516cb48c098' as const

const AUTH_HOSTS = {
  'mainland-cn': 'https://auth.kimi.com',
  global: 'https://auth.kimi.ai',
} as const

const BASE_URLS = {
  'mainland-cn': 'https://api.kimi.com/coding/v1',
  global: 'https://api.kimi.ai/coding/v1',
} as const

const ENDPOINTS = {
  deviceAuth: '/api/oauth/device_authorization',
  token: '/api/oauth/token',
} as const

type DeviceAuthResponse = {
  device_code?: string
  user_code?: string
  verification_uri?: string
  verification_uri_complete?: string
  interval?: number
  expires_in?: number
}

type Region = 'mainland-cn' | 'global'

export function createKimiOAuthAdapter(opts?: {
  dataRoot?: string
  credentialStore?: FatiaoCredentialStore
  host?: string
  clientId?: string
}): OAuthSubscriptionAdapter {
  const dataRoot = opts?.dataRoot ?? process.env.FATIAO_DATA_ROOT
  const host = opts?.host ?? DEFAULT_HOST
  const clientId = opts?.clientId ?? DEFAULT_CLIENT_ID

  function getDeviceId(dir?: string): string {
    const actualDir = dir ?? ''
    if (actualDir === '') {
      return randomUUID()
    }
    const deviceIdPath = join(actualDir, '.oauth-kimi-device-id')
    try {
      mkdirSync(actualDir, { recursive: true })
      let id = readFileSync(deviceIdPath, 'utf8').trim()
      if (!id) throw new Error('empty')
      return id
    } catch {
      const newId = randomUUID()
      writeFileSync(deviceIdPath, newId + '\n', { mode: 0o600 })
      return newId
    }
  }

  function sanitizeAscii(str: string): string {
    return str.replace(/[^\x20-\x7E]/g, '_')
  }

  function kimiCommonHeaders(dataRoot?: string): Record<string, string> {
    return {
      'X-Msh-Platform': 'kimi_cli',
      'X-Msh-Version': '1.0.0',
      'X-Msh-Device-Name': sanitizeAscii(os.hostname()),
      'X-Msh-Device-Model': sanitizeAscii(`${os.platform()} ${os.arch()}`),
      'X-Msh-Os-Version': sanitizeAscii(os.release()),
      'X-Msh-Device-Id': getDeviceId(dataRoot),
      'User-Agent': 'kimi-cli/1.0.0',
    }
  }

  const adapter: OAuthSubscriptionAdapter = {
    id: 'kimi-oauth',
    displayName: 'Kimi',
    authKinds: ['device_code'] as const,
    quotaSupport: 'active' as const,
    defaultApi: 'openai-completions',

    async login(ctx: OAuthLoginContext): Promise<void> {
      const getStore = () => opts?.credentialStore ?? getOAuthCredentialStore()
      if (!getStore()) throw new Error('OAuth credential store not available')

      let region: Region
      if (ctx.region === 'mainland-cn' || ctx.region === 'global') {
        region = ctx.region
      } else {
        const regionRaw = await ctx.prompt({
          type: 'select',
          message: 'Select Kimi region:',
          options: [
            { id: 'mainland-cn', label: 'Mainland China (api.kimi.com)', description: 'Default for CN users' },
            { id: 'global', label: 'Global (api.kimi.ai)', description: 'For international users' },
          ],
          signal: ctx.signal,
        })
        region = (regionRaw === 'mainland-cn' || regionRaw === 'global') ? regionRaw : 'mainland-cn'
      }
      const baseUrl = BASE_URLS[region]
      const authHost = opts?.host ?? AUTH_HOSTS[region]

      ctx.notify({ type: 'info', message: 'Requesting device authorization...' })

      const authRespRaw = await fetchJsonSafe(`${authHost}${ENDPOINTS.deviceAuth}`, {
        method: 'POST',
        headers: { ...kimiCommonHeaders(ctx.dataRoot), 'Accept': 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: clientId }).toString(),
        signal: ctx.signal,
      })

      if (!authRespRaw || typeof authRespRaw !== 'object') throw new Error('Invalid device authorization response')

      const authResp = authRespRaw as DeviceAuthResponse

      const deviceCode = (authResp as any).device_code
      const userCode = (authResp as any).user_code || deviceCode
      const verificationUri = (authResp as any).verification_uri_complete || (authResp as any).verification_uri
      const expiresIn = (authResp as any).expires_in ?? 900

      if (!deviceCode || !userCode || !verificationUri) throw new Error('Missing device code or verification URI')

      ctx.notify({ type: 'device_code', userCode, verificationUri, expiresIn })

      if (ctx.openExternal) {
        try {
          await ctx.openExternal(verificationUri)
        } catch {
          console.warn('Open browser failed; user must navigate manually.')
        }
      }

      let tokenResp: Record<string, unknown> | undefined
      let interval = Math.max(1, Number(authResp.interval) || 5)
      const expiresInRaw = authResp.expires_in
      const expiresAtMs = typeof expiresInRaw === 'number' && expiresInRaw > 0 ? Date.now() + (expiresInRaw < 100_000 ? expiresInRaw * 1000 : expiresInRaw) : Date.now() + 900_000

      while (!tokenResp) {
        if (ctx.signal.aborted) throw new Error('Device flow cancelled by user')
        if (Date.now() >= expiresAtMs) throw new Error('Device code expired')

        try {
          const pollResp = await fetch(`${authHost}${ENDPOINTS.token}`, {
            method: 'POST',
            headers: { ...kimiCommonHeaders(ctx.dataRoot), 'Accept': 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: clientId, device_code: deviceCode }).toString(),
            signal: ctx.signal,
          })

          const text = await pollResp.text().catch(() => '')
          let json: Record<string, unknown>
          try {
            json = JSON.parse(text.slice(0, 10_000))
          } catch {
            throw new Error(`Invalid token response: ${sanitizeOAuthError(text.slice(0, 200))}`)
          }

          if (pollResp.ok && json.access_token) {
            tokenResp = json
            break
          }

          const err = (json as any)?.error
          if (err === 'authorization_pending') {
            // keep polling without changing interval
          } else if (err === 'slow_down') {
            interval += 5
          } else if (err === 'expired_token' || err === 'access_denied') {
            throw new Error('Device code expired or access denied')
          } else if (err === 'invalid_grant') {
            throw new OAuthCredentialExpiredError('Invalid grant')
          } else if (!pollResp.ok) {
            throw new Error(`${pollResp.status}: ${sanitizeOAuthError(text.slice(0, 200))}`)
          }
        } catch (err) {
          const msg = sanitizeOAuthError(err)
          if (/invalid_grant|401/i.test(msg)) throw new OAuthCredentialExpiredError(msg)
          throw err
        }

        await abortAwareSleep(ctx.signal, interval * 1000)
      }

      const accessToken = (tokenResp as any).access_token
      const refreshToken = (tokenResp as any).refresh_token
      const rawLifetime = (tokenResp as any).expires_in
      const lifetimeMs = typeof rawLifetime === 'number' && rawLifetime > 0 ? (rawLifetime < 100_000 ? rawLifetime * 1000 : rawLifetime) : 3600_000

      const plan = region === 'global' ? 'Kimi Code · Global' : 'Kimi Code · CN'
      const store = getStore()
      if (!store) throw new Error('OAuth credential store not available')
      await store.modify('kimi-oauth', async () => ({
        type: 'oauth',
        access: accessToken,
        refresh: refreshToken,
        expires: Date.now() + lifetimeMs,
        region,
        plan,
        extra: { lifetimeMs, region },
      }))
    },

    needsRefresh(cred: OAuthStoredCredential, nowMs: number): boolean {
      const lifetimeMs = typeof cred.extra?.lifetimeMs === 'number' ? cred.extra.lifetimeMs : 0
      const threshold = Math.max(300_000, lifetimeMs * 0.5)
      const expires = cred.expires ?? 0
      return nowMs + threshold >= expires
    },

    async refresh(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<OAuthStoredCredential> {
      if (!cred.refresh) throw new Error('No refresh token available')
      const refreshTokenIn = cred.refresh
      return singleFlightRefresh('kimi-oauth', async (sharedSignal) => {
        const getStore = () => opts?.credentialStore ?? getOAuthCredentialStore()
        const store = getStore()
        if (!store) throw new Error('OAuth credential store not available')

        const region = ((cred.region ?? cred.extra?.region) as Region) ?? 'mainland-cn'
        const authHost = opts?.host ?? AUTH_HOSTS[region]
        const resp = await fetchWithTimeout(`${authHost}${ENDPOINTS.token}`, {
          method: 'POST',
          headers: { ...kimiCommonHeaders(ctx.dataRoot), 'Accept': 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ grant_type: 'refresh_token', client_id: clientId, refresh_token: refreshTokenIn }).toString(),
        }, sharedSignal)

        if (resp.status === 401 || resp.status === 400) {
          const text = await resp.text().catch(() => '')
          if (/invalid_grant|unauthorized_client/i.test(text)) {
            throw new OAuthCredentialExpiredError('Refresh rejected: credential invalid')
          }
        }

        if (!resp.ok) throw new Error(`Refresh failed: ${resp.status}`)

        const data = await resp.json().catch(() => ({}))
        const accessToken = (data as any).access_token || cred.access
        const refreshToken = (data as any).refresh_token ?? refreshTokenIn
        const rawLifetime = (data as any).expires_in
        const lifetimeMs = typeof rawLifetime === 'number' && rawLifetime > 0 ? (rawLifetime < 100_000 ? rawLifetime * 1000 : rawLifetime) : 3600_000
        const plan = region === 'global' ? 'Kimi Code · Global' : 'Kimi Code · CN'

        const expires = Date.now() + lifetimeMs
        let saved: OAuthStoredCredential | undefined
        await store.modify('kimi-oauth', async (current) => {
          if (!current || current.type !== 'oauth') return current
          const base = current as OAuthStoredCredential
          const next = {
            ...base,
            type: 'oauth' as const,
            access: accessToken,
            refresh: refreshToken,
            expires,
            region,
            plan,
            extra: { ...(base.extra ?? {}), lifetimeMs, region },
          }
          saved = next
          return next
        })
        if (!saved) throw new OAuthCredentialExpiredError('Kimi account signed out')
        return saved
      }, ctx.signal)
    },

    async listModels(ctx: OAuthAdapterContext, cred: OAuthStoredCredential) {
      const fallback = () => markFallbackModelList([
        { id: 'kimi-for-coding', name: 'Kimi for Coding', api: 'openai-completions', contextWindow: 256000 },
        { id: 'kimi-k2.5', name: 'Kimi k2.5', api: 'openai-completions', reasoning: true, contextWindow: 256000 },
      ])
      const region = ((cred.region ?? cred.extra?.region) as Region) ?? 'mainland-cn'
      const baseUrl = BASE_URLS[region]

      const requestModels = (c: OAuthStoredCredential) => fetchWithTimeout(`${baseUrl}/models`, {
        headers: { ...kimiCommonHeaders(ctx.dataRoot), Authorization: `Bearer ${c.access}` },
      }, ctx.signal)

      try {
        let resp = await requestModels(cred)
        // A 401 on model discovery means the access token went stale: refresh
        // once with the refresh token and retry a single time before falling
        // back to the static model list.
        if (resp.status === 401 && typeof cred.refresh === 'string' && cred.refresh !== '' && adapter.refresh) {
          const renewed = await adapter.refresh(ctx, cred)
          resp = await requestModels(renewed ?? cred)
        }

        if (!resp.ok) throw new Error(`listModels failed: ${resp.status}`)

        const data = await resp.json().catch(() => ({}))
        const models = Array.isArray(data.data) ? data.data : []

        const mapped: any[] = []
        const seenKimi = new Set<string>()
        for (const m of models) {
          const rawId = typeof m?.id === 'string' ? m.id.trim() : typeof m?.model === 'string' ? m.model.trim() : '';
          if (!rawId || seenKimi.has(rawId)) continue;
          seenKimi.add(rawId);
          const input = Array.isArray(m.input_modalities) ? m.input_modalities : (m.supports_vision === true || /k2\.5|vision|vl/i.test(rawId) ? ['text', 'image'] : ['text']);
          mapped.push({
            id: rawId,
            name: m.name || m.display_name || rawId || 'Unknown Model',
            api: 'openai-completions',
            reasoning: typeof m.reasoning === 'boolean' ? m.reasoning : (m.supports_reasoning === true || m.thinking === true || /k2\.5|thinking|reason|coding/i.test(rawId)),
            input,
            contextWindow: m.context_window || m.context_length || m.max_input_tokens || 256000,
            maxTokens: m.max_output_tokens || 8192,
          })
        }

        return mapped.length > 0 ? mapped : fallback()
      } catch {
        return fallback()
      }
    },

    async forwardRequest(ctx: OAuthForwardContext, req: OAuthForwardRequest): Promise<Response> {
      const cred = await ctx.getCredential()
      const region = ((cred.region ?? cred.extra?.region) as Region) ?? 'mainland-cn'
      const baseUrl = BASE_URLS[region]

      let path = req.path
      if (path === '/v1' || path.startsWith('/v1/')) {
        path = path.slice(3)
      }
      const url = `${baseUrl}${path}${req.search}`

      const headers: Record<string, string> = {}
      for (const [k, v] of Object.entries(req.headers)) {
        const lk = k.toLowerCase()
        if (lk === 'authorization' || lk === 'cookie') continue
        headers[k] = v
      }
      headers['Authorization'] = `Bearer ${cred.access}`

      const resp = await fetch(url, {
        method: req.method,
        headers: { ...kimiCommonHeaders(ctx.dataRoot), ...headers },
        body: req.body && req.body.byteLength > 0 ? (Buffer.from(req.body) as unknown as BodyInit) : undefined,
        signal: ctx.signal,
      })

      await ctx.onResponse(resp)
      return resp
    },

    async readQuota(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<QuotaSnapshot> {
      const region = ((cred.region ?? cred.extra?.region) as Region) ?? 'mainland-cn'
      const baseUrl = BASE_URLS[region]

      try {
        const resp = await fetchWithTimeout(`${baseUrl}/usages`, {
          headers: { ...kimiCommonHeaders(ctx.dataRoot), Authorization: `Bearer ${cred.access}` },
        }, ctx.signal, 15_000)

        if (resp.status === 401) {
          throw new OAuthCredentialExpiredError('Quota check failed: credential invalid')
        }
        if (resp.status === 400) {
          const text = await resp.text().catch(() => '')
          if (/invalid_grant|unauthorized_client/i.test(text)) {
            throw new OAuthCredentialExpiredError('Quota check failed: credential invalid')
          }
        }

        if (!resp.ok) throw new Error(`Quota request failed: ${resp.status}`)

        const json = await resp.json().catch(() => ({}))
        return parseKimiUsageResponse(json)
      } catch (err) {
        const msg = sanitizeOAuthError(err)
        if (/invalid_grant|401|unauthorized_client/i.test(msg)) {
          throw new OAuthCredentialExpiredError(msg)
        }
        throw err
      }
    },

    async status(_ctx: OAuthAdapterContext, cred: OAuthStoredCredential) {
      const region = ((cred.region ?? cred.extra?.region) as Region) ?? 'mainland-cn'
      return {
        signedIn: true,
        status: 'connected',
        accountLabel: cred.accountLabel,
        plan: cred.plan ?? (region === 'global' ? 'Kimi Code · Global' : 'Kimi Code · CN'),
      }
    },

    dispose(): void {},
  }

  return adapter
}

async function fetchJsonSafe(url: string, init: RequestInit): Promise<unknown> {
  const resp = await fetch(url, init)
  if (!resp.ok) {
    const text = await resp.text().catch(() => '')
    throw new Error(`${resp.status}: ${text.slice(0, 200)}`)
  }
  return resp.json().catch(() => ({}))
}

function abortAwareSleep(signal: AbortSignal, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => { clearTimeout(timeout); reject(new Error('Aborted')) }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export const kimiOAuthAdapter = createKimiOAuthAdapter()
