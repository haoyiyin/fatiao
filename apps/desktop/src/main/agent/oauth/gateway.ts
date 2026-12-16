/**
 * OAuth gateway — host-owned loopback server for OAuth provider runs.
 *
 * Modeled on accountGateway.ts:
 *  - Listens on 127.0.0.1:<port>, generates 24-byte base64url bearer if not given.
 *  - Routes /oauth/<providerId>/<rest> (and /oauth/<providerId>).
 *  - Reads credential from CredentialStore; returns 401 JSON if absent/not oauth.
 *  - Single-flight refresh via CredentialStore.modify().
 *  - Strips hop-by-hop/credential headers before forwarding.
 *  - Streams upstream Response back cleanly; on error returns sanitized 401/502.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { Readable } from 'node:stream'
import { getOAuthAdapter } from './registry'
import { singleFlightRefresh } from './providers/claude'
import type { Credential } from '@earendil-works/pi-ai'
import type { FatiaoCredentialStore } from '../credentials/credentialStore'
import type { OAuthForwardRequest, OAuthGatewayOptions, OAuthGateway, OAuthStoredCredential, QuotaSnapshot } from './types'

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

function json(res: import('node:http').ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

async function collectBody(req: IncomingMessage): Promise<Buffer> {
  return await new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.once('end', () => resolve(Buffer.concat(chunks)))
    req.once('error', reject)
  })
}

function constantTimeEqual(a: string, b: string): boolean {
  const bufA = new TextEncoder().encode(a)
  const bufB = new TextEncoder().encode(b)
  if (bufA.length !== bufB.length) {
    // Still do a dummy compare to avoid early-exit timing leak
    let sum = 0
    for (let i = 0; i < Math.max(bufA.length, bufB.length); i++) {
      sum |= bufA[i % bufA.length] ^ bufB[i % bufB.length]
    }
    return false
  }
  return timingSafeEqual(bufA, bufB)
}

export async function startOAuthGateway(opts: OAuthGatewayOptions): Promise<OAuthGateway> {
  const bearerToken = opts.bearer ?? randomBytes(24).toString('base64url')
  const dataRoot = opts.dataRoot
  const credentialStore = opts.credentialStore

  /**
   * Persist a refreshed credential when the adapter did not already do so.
   * Runs AFTER `adapter.refresh()` has returned, so it never nests inside the
   * adapter's own `modify()` (that would deadlock the per-provider chain).
   */
  async function persistRefreshed(
    providerId: string,
    fromAccess: string,
    refreshed: OAuthStoredCredential,
  ): Promise<void> {
    try {
      await credentialStore.modify(providerId, async (cur: Credential | undefined) => {
        if (!cur || cur.type !== 'oauth') return cur
        const current = cur as unknown as OAuthStoredCredential
        if (current.access !== fromAccess) return cur
        return { ...current, ...refreshed, type: 'oauth' } as Credential
      })
    } catch {
      // Persistence is best-effort; the in-memory refreshed credential is still usable.
    }
  }

  const server: Server = createServer(async (req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const match = url.pathname.match(/^\/oauth\/([^/]+)(?:\/(.+))?$/)
      if (!match) {
        json(res, 404, { error: { message: 'not found', type: 'invalid_request_error' } })
        return
      }
      const [_, providerId, restPath] = match
      const adapter = getOAuthAdapter(providerId)
      if (!adapter) {
        json(res, 404, { error: { message: 'not found', type: 'invalid_request_error' } })
        return
      }
      const activeAdapter = adapter

      const authHeader = req.headers.authorization
      if (!authHeader || !authHeader.startsWith('Bearer ')) {
        json(res, 401, { error: { message: 'E_OAUTH_EXPIRED', type: 'invalid_request_error' } })
        return
      }
      const providedBearer = authHeader.slice(7)
      if (!constantTimeEqual(providedBearer, bearerToken)) {
        json(res, 401, { error: { message: 'E_OAUTH_EXPIRED', type: 'invalid_request_error' } })
        return
      }

      const isStatus = req.method === 'GET' && !restPath
      const isHealth = req.method === 'GET' && restPath === '_fatiao-ai/health'
      if (isStatus || isHealth) {
        try {
          const cred = await credentialStore.read(providerId)
          const signedIn = cred?.type === 'oauth'
          if (!signedIn) {
            json(res, 401, { error: { message: 'E_OAUTH_SIGNED_OUT', type: 'invalid_request_error' } })
            return
          }
          const resp = {
            signedIn,
            status: 'connected',
          } as Record<string, unknown>
          if (isHealth) {
            resp.ok = true
          }
          json(res, 200, resp)
        } catch {
          json(res, 500, { error: { message: 'internal error', type: 'server_error' } })
        }
        return
      }

      let cred: Credential | undefined
      try {
        cred = await credentialStore.read(providerId)
      } catch {
        json(res, 401, { error: { message: 'E_OAUTH_SIGNED_OUT', type: 'invalid_request_error' } })
        return
      }
      if (!cred || cred.type !== 'oauth') {
        json(res, 401, { error: { message: 'E_OAUTH_SIGNED_OUT', type: 'invalid_request_error' } })
        return
      }

      const controller = new AbortController()
      const onClose = (): void => {
        if (!res.writableEnded) controller.abort()
      }
      res.once('close', onClose)
      req.once('aborted', () => controller.abort())

      function needsRefreshNow(cred: Credential): boolean {
        const oauth = cred as unknown as OAuthStoredCredential
        const now = Date.now()
        const expires = 'expires' in cred && typeof cred.expires === 'number' ? cred.expires : undefined
        return (
          activeAdapter.needsRefresh?.(oauth, now) ??
          (expires ? expires - now <= 60_000 : false)
        )
      }

      /**
       * Returns a usable credential, refreshing it first if it is close to
       * expiry. Reads through `credentialStore.read()` (NOT `modify()`): the
       * adapter's refresh persists on its own, and nesting refresh inside
       * modify() would deadlock against that same per-provider chain.
       *
       * Returns undefined when no OAuth credential exists (caller → 401).
       */
      async function getFreshCredential(): Promise<OAuthStoredCredential | undefined> {
        const cur = (await credentialStore.read(providerId)) as Credential | undefined
        if (!cur || cur.type !== 'oauth') return undefined
        const current = cur as unknown as OAuthStoredCredential
        if (!needsRefreshNow(cur) || !activeAdapter.refresh) return current
        return await singleFlightRefresh(providerId, async (sharedSignal) => {
          // Re-read inside the single-flight slot: another request may have
          // refreshed already while we were queued.
          const latest = (await credentialStore.read(providerId)) as Credential | undefined
          if (!latest || latest.type !== 'oauth') return undefined
          const latestOauth = latest as unknown as OAuthStoredCredential
          if (!needsRefreshNow(latest) || !activeAdapter.refresh) return latestOauth
          const refreshed = await activeAdapter.refresh(
            { dataRoot, signal: sharedSignal },
            latestOauth,
          )
          const merged = { ...latestOauth, ...refreshed, type: 'oauth' } as OAuthStoredCredential
          await persistRefreshed(providerId, latestOauth.access, merged)
          return merged
        }, controller.signal)
      }

      /**
       * Force a refresh after an upstream 401. Returns:
       *  - the newer credential untouched when it already changed (`cur.access !== usedAccess`),
       *  - undefined when the credential was deleted (logout) mid-flight,
       *  - the refreshed credential otherwise.
       * Never throws a TypeError for adapters without a refresh path.
       */
      async function forceRefreshCredential(usedAccess: string): Promise<OAuthStoredCredential | undefined> {
        const cur = (await credentialStore.read(providerId)) as Credential | undefined
        if (!cur || cur.type !== 'oauth') return undefined
        const current = cur as unknown as OAuthStoredCredential
        if (current.access !== usedAccess) return current
        if (!activeAdapter.refresh) return current
        return await singleFlightRefresh(providerId, async (sharedSignal) => {
          const latest = (await credentialStore.read(providerId)) as Credential | undefined
          if (!latest || latest.type !== 'oauth') return undefined
          const latestOauth = latest as unknown as OAuthStoredCredential
          if (latestOauth.access !== usedAccess) return latestOauth
          if (!activeAdapter.refresh) return latestOauth
          const staleConsumerKey =
            providerId === 'fatiaoai-oauth' &&
            typeof latestOauth.extra?.consumerApiKey === 'string'
              ? latestOauth.extra.consumerApiKey
              : undefined
          const refreshed = await activeAdapter.refresh(
            { dataRoot, signal: sharedSignal },
            latestOauth,
          )
          let merged = { ...latestOauth, ...refreshed, type: 'oauth' } as OAuthStoredCredential
          await persistRefreshed(providerId, latestOauth.access, merged)
          if (providerId === 'fatiaoai-oauth' && staleConsumerKey !== undefined) {
            // A 401 on `/v1/*` can mean the minted consumer key was revoked
            // while the console JWT is still valid. Drop that stale key so the
            // retry lazily mints a fresh one instead of looping 401 forever.
            const clearStale = (cred: OAuthStoredCredential): OAuthStoredCredential => {
              if (cred.extra?.consumerApiKey !== staleConsumerKey) return cred
              const extra = { ...(cred.extra ?? {}) }
              delete extra.consumerApiKey
              delete extra.consumerKeyId
              return { ...cred, extra }
            }
            merged = clearStale(merged)
            try {
              await credentialStore.modify(providerId, async (cur: Credential | undefined) => {
                if (!cur || cur.type !== 'oauth') return cur
                const oauth = cur as unknown as OAuthStoredCredential
                const cleared = clearStale(oauth)
                return cleared === oauth ? cur : (cleared as unknown as Credential)
              })
            } catch {
              // Best effort; the returned merged credential is already cleared and will re-mint.
            }
          }
          return merged
        }, controller.signal)
      }

      let body: Uint8Array = new Uint8Array(0)
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        try {
          body = await collectBody(req)
        } catch {
          json(res, 400, { error: { message: 'cannot read request body', type: 'invalid_request_error' } })
          return
        }
      }

      const inboundHeaders = req.headers
      const forwardHeaders: Record<string, string> = {}
      for (const [name, value] of Object.entries(inboundHeaders)) {
        const lower = name.toLowerCase()
        if (lower === 'authorization' || lower === 'host' || lower === 'content-length') continue
        if (lower === 'accept-encoding') continue
        if (lower === 'x-api-key' || lower === 'cookie') continue
        if (HOP_BY_HOP.has(lower) || value === undefined) continue
        forwardHeaders[name] = Array.isArray(value) ? value.join(', ') : value
      }

      const forwardPath = restPath ? '/' + restPath : '/'
      const forwardReq: OAuthForwardRequest = {
        method: req.method ?? 'GET',
        path: forwardPath,
        search: url.search,
        headers: forwardHeaders,
        body,
      }

      try {
        const activeCred = await getFreshCredential()
        if (!activeCred || activeCred.type !== 'oauth') {
          json(res, 401, { error: { message: 'E_OAUTH_SIGNED_OUT', type: 'invalid_request_error' } })
          return
        }
        let accessToken = activeCred.access
        let upstream = await activeAdapter.forwardRequest(
          {
            dataRoot,
            signal: controller.signal,
            getCredential: () => Promise.resolve(activeCred),
            forceRefresh: forceRefreshCredential as (token: string) => Promise<OAuthStoredCredential>,
            onResponse: async (res) => {
              if (opts.onPassiveQuota && adapter.onPassiveResponse) {
                try {
                  const snap = await adapter.onPassiveResponse({ dataRoot, signal: controller.signal }, res)
                  if (snap) opts.onPassiveQuota(snap)
                } catch {
                  // A passive quota parse failure must never turn an otherwise
                  // good upstream response into a 502.
                }
              }
            },
          },
          forwardReq,
        )
        // Adapters without a refresh path cannot get a new token, so retrying
        // would just make a second identical upstream call with the same dead
        // token — forward the upstream 401 as-is instead.
        if (upstream.status === 401 && activeAdapter.refresh) {
          await upstream.body?.cancel().catch(() => {})
          try {
            const refreshedCred = await forceRefreshCredential(accessToken)
            if (!refreshedCred || refreshedCred.type !== 'oauth') {
              json(res, 401, { error: { message: 'E_OAUTH_SIGNED_OUT', type: 'invalid_request_error' } })
              return
            }
            accessToken = refreshedCred.access
            upstream = await adapter.forwardRequest(
              {
                dataRoot,
                signal: controller.signal,
                getCredential: () => Promise.resolve(refreshedCred),
                forceRefresh: forceRefreshCredential as (token: string) => Promise<OAuthStoredCredential>,
                onResponse: async (res) => {
                  if (opts.onPassiveQuota && adapter.onPassiveResponse) {
                    try {
                      const snap = await adapter.onPassiveResponse({ dataRoot, signal: controller.signal }, res)
                      if (snap) opts.onPassiveQuota(snap)
                    } catch {
                      // See above: passive quota must not poison the response.
                    }
                  }
                },
              },
              forwardReq,
            )
          } catch (err) {
            const code = (err as { code?: unknown } | null)?.code
            if (code === 'E_OAUTH_EXPIRED') {
              json(res, 401, { error: { message: 'E_OAUTH_EXPIRED', type: 'invalid_request_error' } })
            } else {
              json(res, 502, { error: { message: 'E_OAUTH_GATEWAY_UNAVAILABLE', type: 'upstream_error' } })
            }
            return
          }
        }

        const headers: Record<string, string> = {}
        for (const [name, value] of upstream.headers) {
          const lower = name.toLowerCase()
          if (lower === 'content-encoding' || lower === 'content-length') continue
          if (HOP_BY_HOP.has(lower)) continue
          headers[name] = value
        }
        res.writeHead(upstream.status, headers)
        if (!upstream.body) {
          res.end()
          return
        }
        const upstreamStream = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0])
        const onStreamClose = (): void => {
          if (!res.writableEnded) {
            controller.abort()
            upstreamStream.destroy()
          }
        }
        res.once('close', onStreamClose)
        req.once('aborted', onStreamClose)
        await new Promise<void>((resolve) => {
          let settled = false
          const finish = (): void => {
            if (settled) return
            settled = true
            res.off('close', onStreamClose)
            req.off('aborted', onStreamClose)
            resolve()
          }
          upstreamStream.on('error', () => {
            res.destroy()
            finish()
          })
          res.once('finish', finish)
          res.once('close', finish)
          upstreamStream.pipe(res)
        })
      } catch (err) {
        if (controller.signal.aborted || res.destroyed) return
        if (!res.headersSent) {
          const code = (err as { code?: unknown } | null)?.code
          if (code === 'E_OAUTH_EXPIRED') {
            json(res, 401, { error: { message: 'E_OAUTH_EXPIRED', type: 'invalid_request_error' } })
          } else {
            json(res, 502, { error: { message: 'E_OAUTH_GATEWAY_UNAVAILABLE', type: 'upstream_error' } })
          }
        } else res.destroy(err as Error)
      } finally {
        res.off('close', onClose)
      }
    })()
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(opts.port ?? 0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0

  return {
    baseUrl: `http://127.0.0.1:${port}/oauth`,
    bearer: bearerToken,
    port,
    close: () =>
      new Promise<void>((resolve) => {
        try {
          server.closeAllConnections?.()
          server.close(() => resolve())
        } catch {
          resolve()
        }
      }),
  }
}
