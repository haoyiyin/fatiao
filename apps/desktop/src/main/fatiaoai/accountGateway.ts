/**
 * accountGateway.ts — the host-owned loopback gateway for FatiaoAI account runs.
 *
 * WHY THIS EXISTS
 * pi's runtime talks OpenAI-compatible HTTP directly, and it holds its provider
 * key in memory/disk (`Bearer public` for the shipped plugin). The account's
 * access token is a 15-minute secret that must rotate and must never reach the
 * renderer or a pack. So the runtime is pointed at THIS local server instead of
 * the public endpoint:
 *
 *   pi ──Bearer public──► 127.0.0.1:<ephemeral>/<unguessable-prefix>/v1
 *                              │  injects the account access token
 *                              │  refreshes once on 401 (single-use rotation)
 *                              └──► <gatewayBaseUrl>/chat/completions
 *
 * The prefix is random per process, so another local app cannot spend the
 * signed-in user's quota by poking the fixed port the plugin proxy uses. The
 * listener binds 127.0.0.1 only and has no credential endpoint.
 *
 * Deterministic offline coverage: accountGateway.selfcheck.mjs starts this
 * server with a fake account + fake upstream and asserts path rewriting, the
 * injected Authorization header, streaming passthrough and the 401→refresh→retry
 * path. No live credentials, no network.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export type GatewayAccountLike = {
  isSignedIn: () => boolean
  getAccessToken: () => Promise<string>
  refreshIfAccessTokenMatches: (usedToken: string) => Promise<string>
  gatewayBaseUrl: () => string
  modelAlias: () => string | undefined
}

export type AccountGatewayOptions = {
  account: GatewayAccountLike
  fetchImpl?: FetchLike
  /** Test seam: deterministic prefix. Production uses 24 random bytes. */
  secret?: string
  /** Optional port (0 = OS-assigned, the production default). */
  port?: number
}

export type AccountGateway = {
  /** `http://127.0.0.1:<port>/<secret>/v1` — the provider base URL. */
  baseUrl: string
  close: () => Promise<void>
}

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

/** Copy client headers minus credential/hop-by-hop ones; Authorization is ours. */
function forwardedHeaders(req: IncomingMessage, accessToken: string): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(req.headers)) {
    const lower = name.toLowerCase()
    if (lower === 'authorization' || lower === 'host' || lower === 'content-length') continue
    // fetch already decompresses; forwarding accept-encoding would mislabel the body.
    if (lower === 'accept-encoding') continue
    if (HOP_BY_HOP.has(lower) || value === undefined) continue
    headers[name] = Array.isArray(value) ? value.join(', ') : value
  }
  headers['authorization'] = `Bearer ${accessToken}`
  return headers
}

function outboundPath(secret: string, url: URL): string | null {
  const prefix = `/${secret}`
  if (!url.pathname.startsWith(prefix)) return null
  let rest = url.pathname.slice(prefix.length)
  if (!rest.startsWith('/')) rest = `/${rest}`
  // Provider base URL already ends in /v1, so strip a leading /v1 from the
  // runtime's request (pi calls `<baseUrl>/chat/completions`, which means the
  // path we see here is `/v1/chat/completions`).
  if (rest === '/v1') rest = '/'
  else if (rest.startsWith('/v1/')) rest = rest.slice('/v1'.length)
  return rest + url.search
}

export async function startAccountGateway(opts: AccountGatewayOptions): Promise<AccountGateway> {
  const fetchImpl: FetchLike = opts.fetchImpl ?? ((input, init) => fetch(input, init))
  const secret = opts.secret ?? randomBytes(24).toString('base64url')
  const account = opts.account

  async function upstreamResponse(
    req: IncomingMessage,
    url: URL,
    body: Uint8Array,
    accessToken: string,
    signal: AbortSignal,
  ): Promise<Response> {
    const path = outboundPath(secret, url)
    if (path === null) throw new Error('bad prefix')
    let payload: Uint8Array = body
    // The shipped pack's single model id is `auto` (a client-side alias). The
    // account gateway only accepts emitted plan model ids, so resolve the alias
    // at the host boundary instead of asking the user to re-pick after login.
    if (req.method === 'POST' && path.startsWith('/chat/completions') && body.length > 0) {
      const alias = account.modelAlias()
      if (alias) {
        try {
          const parsed = JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>
          if (parsed && typeof parsed === 'object' && parsed['model'] === 'auto') {
            payload = new TextEncoder().encode(JSON.stringify({ ...parsed, model: alias }))
          }
        } catch {
          /* not JSON: forward byte-identical */
        }
      }
    }
    const target = `${account.gatewayBaseUrl().replace(/\/+$/, '')}${path}`
    return fetchImpl(target, {
      method: req.method,
      headers: forwardedHeaders(req, accessToken),
      signal,
      ...(req.method === 'GET' || req.method === 'HEAD' ? {} : { body: payload as unknown as BodyInit }),
    })
  }

  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const path = outboundPath(secret, url)
      if (path === null) {
        json(res, 404, { error: { message: 'not found', type: 'invalid_request_error' } })
        return
      }
      if (req.method === 'GET' && path === '/_fatiao-ai/health') {
        json(res, 200, { ok: true, signedIn: account.isSignedIn() })
        return
      }
      const isModels = req.method === 'GET' && path === '/models'
      const isChat = req.method === 'POST' && path === '/chat/completions'
      if (!isModels && !isChat) {
        json(res, 404, { error: { message: 'not found', type: 'invalid_request_error' } })
        return
      }
      if (!account.isSignedIn()) {
        json(res, 401, { error: { message: 'E_FATIAO_ACCOUNT_SIGNED_OUT', type: 'invalid_request_error' } })
        return
      }

      const controller = new AbortController()
      const onClose = (): void => {
        if (!res.writableEnded) controller.abort()
      }
      res.once('close', onClose)
      req.once('aborted', () => controller.abort())

      let body: Uint8Array = new Uint8Array(0)
      if (isChat) {
        try {
          body = await collectBody(req)
        } catch {
          json(res, 400, { error: { message: 'cannot read request body', type: 'invalid_request_error' } })
          return
        }
      }

      try {
        let accessToken = await account.getAccessToken()
        let upstream = await upstreamResponse(req, url, body, accessToken, controller.signal)
        if (upstream.status === 401) {
          // Single-use refresh; another request may have rotated already.
          await upstream.body?.cancel().catch(() => {})
          try {
            accessToken = await account.refreshIfAccessTokenMatches(accessToken)
            upstream = await upstreamResponse(req, url, body, accessToken, controller.signal)
          } catch (err) {
            const code = (err as { code?: unknown } | null)?.code
            if (code === 'E_ACCOUNT_NETWORK' || code === 'E_ACCOUNT_STORE_FAILED') {
              json(res, 502, { error: { message: 'E_FATIAO_ACCOUNT_GATEWAY_UNAVAILABLE', type: 'upstream_error' } })
            } else {
              json(res, 401, { error: { message: 'E_FATIAO_ACCOUNT_SIGNED_OUT', type: 'invalid_request_error' } })
            }
            return
          }
        }

        const headers: Record<string, string> = {}
        for (const [name, value] of upstream.headers) {
          const lower = name.toLowerCase()
          // fetch decompressed the body, so the original length/encoding are a lie.
          if (lower === 'content-encoding' || lower === 'content-length') continue
          if (HOP_BY_HOP.has(lower)) continue
          headers[name] = value
        }
        res.writeHead(upstream.status, headers)
        if (!upstream.body) {
          res.end()
          return
        }
        Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0])
          .on('error', () => res.destroy())
          .pipe(res)
      } catch (err) {
        if (controller.signal.aborted || res.destroyed) return
        if (!res.headersSent) {
          // Never echo the upstream message: it can contain a URL/request id.
          json(res, 502, { error: { message: 'E_FATIAO_ACCOUNT_GATEWAY_UNAVAILABLE', type: 'upstream_error' } })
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
    baseUrl: `http://127.0.0.1:${port}/${secret}/v1`,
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
