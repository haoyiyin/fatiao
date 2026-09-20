/**
 * networkLock — worker-side network lockdown.
 *
 * Installs BEFORE the pi agent session initializes. Patches:
 *   1. globalThis.fetch — only allowlisted hosts succeed; routed through main proxy.
 *   2. net.Socket.prototype.connect — non-allowlisted destinations throw.
 *
 * Rollback: main doesn't pass proxyPort/allowlist → installNetworkLock is a no-op.
 */

import * as net from 'node:net'
import * as tls from 'node:tls'
import * as http from 'node:http'
import * as https from 'node:https'

// ── State ──────────────────────────────────────────────────────────────────────

let installed = false
let _originalFetch: typeof globalThis.fetch | null = null
let _originalSocketConnect: typeof net.Socket.prototype.connect | null = null

// ── Helpers ────────────────────────────────────────────────────────────────────

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1'])

function isLoopback(host: string): boolean {
  return LOOPBACK.has(host.toLowerCase())
}

/**
 * Normalise connect() arguments into { host, port } | { path } | null.
 * Returns null for IPC (path-only) connections which are always allowed.
 */
function normaliseConnectArgs(args: unknown[]): { host: string; port: number } | { path: string } | null {
  // options object: connect({ host, port, ... }, cb)
  if (args.length > 0 && typeof args[0] === 'object' && args[0] !== null) {
    const opts = args[0] as Record<string, unknown>
    if (typeof opts.path === 'string') return { path: opts.path }
    if (typeof opts.host === 'string' && typeof opts.port === 'number') {
      return { host: opts.host, port: opts.port }
    }
    if (typeof opts.port === 'number') {
      return { host: opts.host as string || '127.0.0.1', port: opts.port }
    }
    return null
  }
  // connect(port, host?, cb)
  if (args.length > 0 && typeof args[0] === 'number') {
    const port = args[0]
    const host = (args.length > 1 && typeof args[1] === 'string') ? args[1] : '127.0.0.1'
    return { host, port }
  }
  // connect(path, cb)
  if (args.length > 0 && typeof args[0] === 'string') {
    return { path: args[0] }
  }
  return null
}

// ── CONNECT-proxied fetch ──────────────────────────────────────────────────────

function fetchViaProxy(
  url: URL,
  init: RequestInit | undefined,
  proxyPort: number,
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const host = url.hostname
    const port = url.port ? parseInt(url.port, 10) : 443

    // 1. Connect to localhost proxy
    const proxySocket = net.connect({ host: '127.0.0.1', port: proxyPort })

    const onProxyError = (err: Error): void => {
      try { proxySocket.destroy() } catch { /* ignore */ }
      reject(err)
    }
    proxySocket.once('error', onProxyError)

    // 2. AbortSignal → destroy proxy socket
    if (init?.signal) {
      const onAbort = (): void => {
        try { proxySocket.destroy() } catch { /* ignore */ }
        reject(new DOMException('The operation was aborted', 'AbortError'))
      }
      if (init.signal.aborted) {
        onAbort()
        return
      }
      init.signal.addEventListener('abort', onAbort, { once: true })
    }

    proxySocket.once('connect', () => {
      // Remove generic error handler — more specific handlers below
      proxySocket.removeListener('error', onProxyError)

      // 3. CONNECT handshake
      proxySocket.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`)

      let handshakeDone = false
      const onHandshakeError = (err: Error): void => {
        if (handshakeDone) return
        handshakeDone = true
        try { proxySocket.destroy() } catch { /* ignore */ }
        reject(err)
      }
      proxySocket.once('error', onHandshakeError)

      // Accumulate response until the header terminator (may arrive in segments)
      let headBuf = Buffer.alloc(0)
      const onHeadData = (chunk: Buffer): void => {
        if (handshakeDone) return
        headBuf = Buffer.concat([headBuf, chunk])
        const head = headBuf.toString('utf8')
        const statusMatch = head.match(/^HTTP\/\d\.\d\s+(\d+)/)
        const statusCode = statusMatch ? parseInt(statusMatch[1], 10) : 0
        const headerEnd = head.indexOf('\r\n\r\n')
        if (headerEnd < 0) {
          // Header not complete yet — wait for more data (cap to avoid unbounded memory)
          if (headBuf.length > 1 << 20) {
            handshakeDone = true
            try { proxySocket.destroy() } catch { /* ignore */ }
            reject(new Error('Proxy CONNECT response headers too large'))
          }
          return
        }
        proxySocket.removeListener('error', onHandshakeError)
        proxySocket.removeListener('data', onHeadData)

        if (statusCode !== 200) {
          handshakeDone = true
          try { proxySocket.destroy() } catch { /* ignore */ }
          reject(new Error(`Proxy CONNECT refused: HTTP ${statusCode}`))
          return
        }

        void statusCode

        handshakeDone = true
        // Pause + unshift any bytes past the header terminator back into the
        // socket's readable buffer so the TLS/HTTP layer below sees them.
        proxySocket.pause()
        const remaining = headBuf.subarray(headerEnd + 4)
        if (remaining.length > 0) proxySocket.unshift(remaining)
        const isHttps = url.protocol === 'https:'

        // 6. Issue HTTP request over the tunnel (TLS for https, plain TCP for http)
        const requestOverTunnel = (tunnelSocket: net.Socket): void => {
          const method = init?.method ?? 'GET'
          const reqHeaders: Record<string, string> = {
            'Host': url.host,
          }

          // Copy init headers
          if (init?.headers) {
            if (init.headers instanceof Headers) {
              init.headers.forEach((v, k) => { reqHeaders[k] = v })
            } else if (Array.isArray(init.headers)) {
              for (const [k, v] of init.headers) {
                reqHeaders[k] = v
              }
            } else {
              Object.assign(reqHeaders, init.headers)
            }
          }

          // `tunnelSocket` is already TLS-wrapped for https and connected to the
          // egress proxy. A request-level `createConnection` is IGNORED whenever an
          // agent is involved (`agent:false` builds a default one), so Node dialled
          // the target itself — impossible inside the macOS Seatbelt sandbox where
          // outbound is pinned to the proxy port (EPERM), and any hostname resolves
          // to ENOTFOUND there. Override the AGENT hook instead (always honoured)
          // and speak plain http over the socket: node:https would try to own the
          // TLS upgrade a second time.
          const tunnelAgent = new http.Agent({ keepAlive: false })
          ;(tunnelAgent as any).createConnection = () => tunnelSocket

          const req = http.request({
            method,
            hostname: '127.0.0.1', // never dialled: the agent hook supplies the socket
            port,
            path: url.pathname + url.search,
            headers: reqHeaders,
            agent: tunnelAgent,
          } as any, (res) => {
            const chunks: Buffer[] = []
            res.on('data', (chunk: Buffer) => chunks.push(chunk))
            res.on('end', () => {
              const body = Buffer.concat(chunks)
              const respHeaders = new Headers()
              for (const [k, v] of Object.entries(res.headers)) {
                if (v === undefined) continue
                if (Array.isArray(v)) {
                  for (const item of v) respHeaders.append(k, item)
                } else {
                  respHeaders.append(k, v)
                }
              }
              resolve(new Response(
                res.statusCode === 204 || res.statusCode === 304 ? null : body,
                {
                  status: res.statusCode ?? 200,
                  statusText: res.statusMessage ?? '',
                  headers: respHeaders,
                },
              ))
            })
            res.on('error', (err) => {
              try { tunnelSocket.destroy() } catch { /* ignore */ }
              reject(err)
            })
          })

          req.on('error', (err) => {
            try { tunnelSocket.destroy() } catch { /* ignore */ }
            reject(err)
          })

          // A plain-http tunnel socket arrives explicitly pause()d (see the CONNECT
          // handshake above) and Node's http client does NOT resume a paused socket
          // when it installs its listeners (`tickOnSocket`) — the request gets
          // written, the response arrives, and the caller then hangs until it
          // aborts (2026-09-20: loopback plugin providers — freeai / deepseek-web —
          // were dead in sandbox mode while https provider keys worked, because
          // tls.connect() resumes its socket itself and only this branch was
          // affected). 'socket' fires after those listeners are installed, so
          // resuming there cannot lose early bytes.
          if (!isHttps) {
            req.once('socket', (s: net.Socket) => {
              try { s.resume() } catch { /* ignore */ }
            })
          }

          // Write body
          if (init?.body) {
            if (typeof init.body === 'string') {
              req.write(init.body)
            } else if (init.body instanceof ArrayBuffer || ArrayBuffer.isView(init.body)) {
              req.write(new Uint8Array(
                init.body instanceof ArrayBuffer ? init.body : init.body.buffer,
                init.body instanceof ArrayBuffer ? 0 : init.body.byteOffset,
                init.body instanceof ArrayBuffer ? init.body.byteLength : init.body.byteLength,
              ))
            }
            // Other body types (Blob, FormData, ReadableStream) are rare in LLM API calls;
            // fall through — empty body is better than crashing.
          }

          req.end()
        }

        // 5. Establish the tunnel: TLS handshake for https, raw TCP for http
        if (isHttps) {
          const tlsSocket = tls.connect({
            socket: proxySocket,
            servername: host,
            rejectUnauthorized: true,
          })
          const onTlsError = (err: Error): void => {
            try { tlsSocket.destroy() } catch { /* ignore */ }
            reject(err)
          }
          tlsSocket.once('error', onTlsError)
          tlsSocket.once('secureConnect', () => {
            tlsSocket.removeListener('error', onTlsError)
            requestOverTunnel(tlsSocket)
          })
        } else {
          requestOverTunnel(proxySocket)
        }
      }
      proxySocket.on('data', onHeadData)
    })
  })
}

// ── Public API ─────────────────────────────────────────────────────────────────

export interface NetworkLockOptions {
  allowlist: string[]
  proxyPort: number
  /** When false, loopback connections are also blocked. Default true (agent worker). */
  allowLoopback?: boolean
}

/**
 * Install network lock.
 *
 * If proxyPort <= 0 or allowlist is empty, installs a deny-all lock
 * (fetch throws for any host; sockets only allow loopback if allowLoopback
 * is true, otherwise sockets are fully denied too).
 *
 * @returns `true` if installed, `false` if already installed or nothing to do.
 */
export function installNetworkLock(opts: NetworkLockOptions): boolean {
  if (installed) return false

  const { allowlist, proxyPort, allowLoopback = true } = opts
  const allowed = new Set(
    allowlist.map((h) => {
      const e = h.toLowerCase()
      // entries may be 'host' (⇒ host:443) or 'host:port'
      return e.includes(':') ? e : `${e}:443`
    }),
  )
  const hasProxy = proxyPort > 0 && allowlist.length > 0

  // ── Patch net.Socket.prototype.connect ─────────────────────────────────

  if (!_originalSocketConnect) {
    _originalSocketConnect = net.Socket.prototype.connect
  }

  const originalConnect = _originalSocketConnect as typeof net.Socket.prototype.connect

  net.Socket.prototype.connect = function patchedConnect(this: net.Socket, ...args: any[]): net.Socket {
    const info = normaliseConnectArgs(args)

    // IPC / named pipe — always allow
    if (info && 'path' in info) {
      return originalConnect.apply(this, args as any) as net.Socket
    }

    // TCP connection — check destination
    if (info && 'host' in info) {
      const hostLower = info.host.toLowerCase()
      const isLoop = isLoopback(hostLower)
      if (!allowLoopback && isLoop) {
        const s = this
        process.nextTick(() => {
          s.emit('error', new Error(
            `E_ACCESS_DENIED: network access to ${info.host}:${info.port} is blocked by sandbox lock`,
          ))
        })
        return s
      }
      if (!isLoop && !allowed.has(`${hostLower}:${info.port}`)) {
        // Defer error to next tick so it surfaces as 'error' event, not a throw
        const s = this
        process.nextTick(() => {
          s.emit('error', new Error(
            `E_ACCESS_DENIED: network access to ${info.host}:${info.port} is blocked by sandbox lock`,
          ))
        })
        return s
      }
    }

    // Allow: loopback (when allowLoopback) or allowlisted host
    return originalConnect.apply(this, args as any) as net.Socket
  }

  // ── Patch globalThis.fetch ─────────────────────────────────────────────

  if (!_originalFetch) {
    _originalFetch = globalThis.fetch
  }

  const originalFetch = _originalFetch as typeof globalThis.fetch

  globalThis.fetch = function patchedFetch(
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    const urlStr = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input instanceof Request
          ? input.url
          : String(input)

    let url: URL
    try {
      url = new URL(urlStr)
    } catch {
      return originalFetch.call(globalThis, input, init)
    }

    const hostLower = url.hostname.toLowerCase()

    // Data:, blob:, file: etc. — passthrough
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      return originalFetch.call(globalThis, input, init)
    }

    if (!allowLoopback && isLoopback(hostLower)) {
      throw new Error(
        `E_ACCESS_DENIED: network access to ${url.hostname} is blocked by sandbox lock`,
      )
    }

    if (!allowed.has(`${hostLower}:${url.port || (url.protocol === 'http:' ? '80' : '443')}`)) {
      throw new Error(
        `E_ACCESS_DENIED: network access to ${url.hostname} is blocked by sandbox lock`,
      )
    }

    if (!hasProxy) {
      // No proxy configured — deny-all: this shouldn't happen in normal operation
      // since proxy is always started for non-empty allowlists; but safe-guard.
      throw new Error(
        `E_ACCESS_DENIED: no egress proxy available for ${url.hostname}`,
      )
    }

    return fetchViaProxy(url, init, proxyPort)
  }

  installed = true
  return true
}

/**
 * Uninstall network lock (restore original fetch + socket.connect).
 * Used when the sandboxNetwork setting is 'open'.
 */
export function uninstallNetworkLock(): void {
  if (!installed) return

  if (_originalSocketConnect) {
    net.Socket.prototype.connect = _originalSocketConnect
    _originalSocketConnect = null
  }

  if (_originalFetch) {
    globalThis.fetch = _originalFetch
    _originalFetch = null
  }

  installed = false
}

/**
 * Returns whether the lock is currently installed.
 */
export function isNetworkLockInstalled(): boolean {
  return installed
}
