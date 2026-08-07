/**
 * egressProxy — main-process localhost HTTP CONNECT proxy for sandboxed workers.
 *
 * Accepts CONNECT host:port; only allowlisted hosts on port 443 are tunneled.
 * All other destinations get HTTP 407 and connection close.
 * No payload inspection — logs are host + outcome only.
 */

import * as http from 'node:http'
import * as net from 'node:net'

import { appendDiag } from '../agentDiag'

// ── State ──────────────────────────────────────────────────────────────────────

let server: http.Server | null = null
let activeDataRoot: string | null = null

// ── Helpers ────────────────────────────────────────────────────────────────────

function logDiag(entry: Record<string, unknown>): void {
  if (activeDataRoot) {
    appendDiag(activeDataRoot, { subsystem: 'egressProxy', ...entry })
  }
}

// ── Public API ─────────────────────────────────────────────────────────────────

export interface EgressProxyHandle {
  port: number
  close: () => Promise<void>
}

/**
 * Start the egress CONNECT proxy on 127.0.0.1 with a random port.
 * Only hosts in `allowlist` are permitted; dest must be port 443.
 *
 * @param allowlist  hostnames allowed for CONNECT (e.g. ['api.openai.com'])
 * @param dataRoot   path for diagnostic logging
 */
export async function startEgressProxy(
  allowlist: string[],
  dataRoot: string,
): Promise<EgressProxyHandle> {
  if (server) {
    throw new Error('egressProxy already running')
  }

  activeDataRoot = dataRoot
  const allowed = new Set(
    allowlist.map((h) => {
      const e = h.toLowerCase()
      // entries may be 'host' (⇒ host:443) or 'host:port'
      return e.includes(':') ? e : `${e}:443`
    }),
  )

  server = http.createServer((_req, res) => {
    res.writeHead(405, { 'Content-Type': 'text/plain' })
    res.end('Only CONNECT allowed')
    return
  })

  // CONNECT requests surface on the server's `connect` event (NOT `request`)
  server.on('connect', (req, clientSocket, head) => {
    const raw = req.url ?? ''
    let host = raw
    let destPort = 443
    const idx = raw.lastIndexOf(':')
    if (idx >= 0) {
      const maybePort = raw.slice(idx + 1)
      if (/^\d+$/.test(maybePort)) {
        host = raw.slice(0, idx)
        destPort = parseInt(maybePort, 10)
      }
    }
    host = host.toLowerCase()

    // Validate: allowlisted host:port (allowlist may carry non-443 LLM endpoints)
    if (!allowed.has(`${host}:${destPort}`)) {
      logDiag({ phase: 'egress.denied', host, port: destPort })
      clientSocket.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
      clientSocket.destroy()
      return
    }

    logDiag({ phase: 'egress.allowed', host, port: destPort })

    // Transparent TCP tunnel — the CLIENT performs TLS through it (CONNECT semantics)
    const upstream = net.connect({ host, port: destPort }, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head && head.length > 0) {
        upstream.write(head)
      }
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })

    upstream.on('error', () => {
      try { clientSocket.destroy() } catch { /* ignore */ }
    })
    clientSocket.on('error', () => {
      try { upstream.destroy() } catch { /* ignore */ }
    })
  })

  return new Promise<EgressProxyHandle>((resolve, reject) => {
    server!.once('error', reject)

    // Listen on 127.0.0.1:0 (random port)
    server!.listen(0, '127.0.0.1', () => {
      const addr = server!.address()
      if (!addr || typeof addr === 'string') {
        reject(new Error('egressProxy failed to bind'))
        return
      }
      const port = addr.port
      logDiag({ phase: 'egress.started', port })
      resolve({
        port,
        close: () => stopEgressProxy(),
      })
    })
  })
}

/**
 * Stop the egress proxy. Safe to call multiple times.
 */
export function stopEgressProxy(): Promise<void> {
  return new Promise<void>((resolve) => {
    if (!server) {
      resolve()
      return
    }
    logDiag({ phase: 'egress.stopped' })
    server.close(() => {
      server = null
      activeDataRoot = null
      resolve()
    })
    // Force-close after timeout
    setTimeout(() => {
      if (server) {
        try { server.closeAllConnections?.() } catch { /* ignore */ }
        server = null
        activeDataRoot = null
      }
      resolve()
    }, 2000)
  })
}
