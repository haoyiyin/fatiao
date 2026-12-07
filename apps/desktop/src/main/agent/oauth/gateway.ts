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

      async function getFreshCredential(): Promise<OAuthStoredCredential> {
        return (await credentialStore.modify(providerId, async (cur: Credential | undefined): Promise<Credential | undefined> => {
          if (!cur || cur.type !== 'oauth') return cur
          const now = Date.now()
          const needsRefresh =
            activeAdapter.needsRefresh?.(cur, now) ?? (cur.expires ? cur.expires - now <= 60_000 : false)
          if (!needsRefresh) return cur
          if (!activeAdapter.refresh) return cur
          try {
            const refreshed = await activeAdapter.refresh({ dataRoot, signal: controller.signal }, cur)
            return { ...cur, ...refreshed, type: 'oauth' } as Credential
          } catch (err) {
            throw err
          }
        })) as OAuthStoredCredential
      }

      async function forceRefreshCredential(usedAccess: string): Promise<OAuthStoredCredential> {
        return (await credentialStore.modify(providerId, async (cur: Credential | undefined): Promise<Credential | undefined> => {
          if (!cur || cur.type !== 'oauth') return cur
          if (cur.access !== usedAccess) return cur
          if (!activeAdapter.refresh) return cur
          try {
            const refreshed = await activeAdapter.refresh({ dataRoot, signal: controller.signal }, cur)
            return { ...cur, ...refreshed, type: 'oauth' } as Credential
          } catch (err) {
            throw err
          }
        })) as OAuthStoredCredential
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
            forceRefresh: forceRefreshCredential,
            onResponse: async (res) => {
              if (opts.onPassiveQuota && adapter.onPassiveResponse) {
                const snap = await adapter.onPassiveResponse({ dataRoot, signal: controller.signal }, res)
                if (snap) opts.onPassiveQuota(snap)
              }
            },
          },
          forwardReq,
        )
        if (upstream.status === 401) {
          await upstream.body?.cancel().catch(() => {})
          try {
            const refreshedCred = await forceRefreshCredential(accessToken)
            accessToken = refreshedCred.access
            upstream = await adapter.forwardRequest(
              {
                dataRoot,
                signal: controller.signal,
                getCredential: () => Promise.resolve(refreshedCred),
                forceRefresh: forceRefreshCredential,
                onResponse: async (res) => {
                  if (opts.onPassiveQuota && adapter.onPassiveResponse) {
                    const snap = await adapter.onPassiveResponse({ dataRoot, signal: controller.signal }, res)
                    if (snap) opts.onPassiveQuota(snap)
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
