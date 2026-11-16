// web/mcpClient.mjs — the pack's MCP client for its own private stdio server.
//
// The host main process never executes web network I/O any more: it spawns
// `mcpServer.mjs` as a child (node, one process per app session, lazily), runs
// the real MCP handshake over the child's stdin/stdout, and forwards
// `tools/call` for web.fetch / web.search. The child owns webCore.mjs.
//
// This module is transport only. It deliberately has no knowledge of SSRF,
// redirects, search engines or Markdown: those live in the child. The single
// host-only concession is a narrow server→client request
// (`internal/browser_render`) which the caller answers through
// `onBrowserRender` — used for the hidden-Electron-window fallback, which
// cannot exist in a plain node child. It is not a generic callback into host
// tool handlers; unknown server→client methods are answered with an error.
//
// No npm dependency: the MCP client here is ~200 lines of JSON-RPC over pipes,
// which keeps the pack installable offline and audit-able.
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
export const SERVER_PATH = join(HERE, 'mcpServer.mjs')

const PROTOCOL_VERSION = '2025-06-18'
const CLIENT_INFO = { name: 'fatiao-web-adapter', version: '1.1.0' }
const START_TIMEOUT_MS = 15_000
const CALL_TIMEOUT_MS = 120_000
const MAX_STDERR_CHARS = 8_192

/** Thrown when the child is unusable (spawn/handshake/death). */
export class WebMcpTransportError extends Error {
  constructor(message, code = 'E_WEB_MCP_TRANSPORT') {
    super(message)
    this.name = 'WebMcpTransportError'
    this.code = code
  }
}

/**
 * Build the child's environment: an ALLOWLIST, never a copy of process.env.
 * Provider API keys, tokens and unrelated host secrets must not leak into a
 * process that fetches arbitrary URLs.
 */
export function buildChildEnv({ dataRoot, uiLocale, moduleRoot, testAllowLoopback, testSearchOrigins, testExtraCaCert } = {}) {
  const env = {
    // Enough PATH for nothing (we never run subprocesses) but node itself may
    // read it; keep it only so a custom node install still starts.
    PATH: process.env.PATH ?? '',
    // Keep the child's own diagnostics quiet unless the host asked for them.
    NODE_NO_WARNINGS: '1',
  }
  if (dataRoot) env.FATIAO_DATA_ROOT = String(dataRoot)
  if (uiLocale) env.FATIAO_UI_LOCALE = String(uiLocale)
  if (moduleRoot) env.FATIAO_WEB_MODULE_ROOT = String(moduleRoot)
  // Test seams — only set by the pack's own selfcheck, never in production.
  if (testAllowLoopback) env.FATIAO_WEB_TEST_ALLOW_LOOPBACK = '1'
  if (testSearchOrigins) env.FATIAO_WEB_TEST_SEARCH_ORIGINS = JSON.stringify(testSearchOrigins)
  if (testExtraCaCert) env.NODE_EXTRA_CA_CERTS = String(testExtraCaCert)
  return env
}

/**
 * One MCP connection to the private server.
 *
 * Lifecycle: `start()` → (many `callTool`) → `close()`. After a transport
 * failure the instance is dead; callers discard it and a fresh one is created
 * on the next tool call (see `sharedClient` at the bottom).
 */
export class WebMcpClient {
  constructor(options = {}) {
    this.options = options
    this.child = null
    this.nextId = 0
    this.pending = new Map()
    this.buffer = ''
    this.stderr = ''
    this.dead = false
    this.started = false
    this.startPromise = null
    this.serverInfo = null
    this.negotiated = null
  }

  #log(...parts) {
    if (this.options.debug) process.stderr.write(`[web-mcp-client] ${parts.join(' ')}\n`)
  }

  /** Spawn + MCP handshake. Idempotent and single-flight. */
  async start() {
    if (this.started) return
    if (this.startPromise) return this.startPromise
    this.startPromise = this.#startOnce().finally(() => {
      this.startPromise = null
    })
    return this.startPromise
  }

  async #startOnce() {
    if (this.dead) throw new WebMcpTransportError('web mcp client already closed')
    const env = buildChildEnv({
      dataRoot: this.options.dataRoot,
      uiLocale: this.options.uiLocale,
      moduleRoot: this.options.moduleRoot,
      testAllowLoopback: this.options.testAllowLoopback,
      testSearchOrigins: this.options.testSearchOrigins,
      testExtraCaCert: this.options.testExtraCaCert,
    })
    const child = spawn(process.execPath, [SERVER_PATH], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child = child

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => this.#onStdout(chunk))
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      this.stderr = (this.stderr + chunk).slice(-MAX_STDERR_CHARS)
      this.#log('child stderr:', String(chunk).trim())
    })
    child.on('error', (err) => this.#failAll(new WebMcpTransportError(`web mcp server failed: ${err.message}`)))
    child.on('exit', (code, signal) => {
      const detail = this.stderr.trim().split('\n').slice(-3).join(' | ')
      this.#failAll(
        new WebMcpTransportError(
          `web mcp server exited (code=${code ?? 'null'} signal=${signal ?? 'null'})${detail ? `: ${detail}` : ''}`,
        ),
      )
    })
    // A wedged pipe write must not crash the host with EPIPE.
    child.stdin.on('error', () => {})

    const init = await this.#request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: CLIENT_INFO,
    }, START_TIMEOUT_MS)
    if (!init || typeof init !== 'object') {
      this.dead = true
      throw new WebMcpTransportError('web mcp server returned no initialize result')
    }
    this.negotiated = init.protocolVersion ?? null
    this.serverInfo = init.serverInfo ?? null
    // Required by the spec: the initialized notification follows the response.
    this.#notify('notifications/initialized')
    this.started = true
  }

  #onStdout(chunk) {
    this.buffer += chunk
    let nl
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl).trim()
      this.buffer = this.buffer.slice(nl + 1)
      if (!line) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        this.#log('non-JSON line from child (ignored):', line.slice(0, 200))
        continue
      }
      this.#onMessage(msg)
    }
  }

  #onMessage(msg) {
    if (!msg || typeof msg !== 'object') return
    // Response to one of our requests.
    if (msg.method === undefined && msg.id !== undefined && msg.id !== null) {
      const entry = this.pending.get(msg.id)
      if (!entry) return
      this.pending.delete(msg.id)
      clearTimeout(entry.timer)
      if (msg.error) entry.reject(new WebMcpTransportError(String(msg.error.message ?? 'rpc error')))
      else entry.resolve(msg.result)
      return
    }
    if (typeof msg.method !== 'string') return
    // Server→client request. Only the narrow render bridge is served.
    if (msg.id !== undefined && msg.id !== null) {
      this.#handleServerRequest(msg)
      return
    }
    this.#log('notification from child:', msg.method)
  }

  async #handleServerRequest(msg) {
    const reply = (payload) => this.#send({ jsonrpc: '2.0', id: msg.id, ...payload })
    if (msg.method !== 'internal/browser_render') {
      reply({ error: { code: -32601, message: `unsupported server request: ${msg.method}` } })
      return
    }
    const handler = this.options.onBrowserRender
    if (typeof handler !== 'function') {
      reply({ error: { code: -32603, message: 'hidden browser render is not available in this host' } })
      return
    }
    try {
      const result = await handler(msg.params ?? {})
      reply({ result })
    } catch (err) {
      reply({ error: { code: -32603, message: err instanceof Error ? err.message : String(err) } })
    }
  }

  #send(msg) {
    if (this.dead || !this.child?.stdin?.writable) return false
    try {
      this.child.stdin.write(JSON.stringify(msg) + '\n')
      return true
    } catch {
      return false
    }
  }

  #notify(method, params) {
    this.#send({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) })
  }

  #request(method, params, timeoutMs, id = ++this.nextId) {
    if (this.dead) return Promise.reject(new WebMcpTransportError('web mcp client already closed'))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new WebMcpTransportError(`web mcp ${method} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, timer })
      if (!this.#send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(new WebMcpTransportError(`web mcp ${method}: child stdin is not writable`))
      }
    })
  }

  #failAll(err) {
    if (this.dead) return
    this.dead = true
    this.started = false
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(err)
      this.pending.delete(id)
    }
  }

  /** `tools/list` — real round trip, used by the selfcheck and diagnostics. */
  async listTools(timeoutMs = START_TIMEOUT_MS) {
    await this.start()
    const res = await this.#request('tools/list', undefined, timeoutMs)
    return Array.isArray(res?.tools) ? res.tools : []
  }

  /**
   * `tools/call`. Returns the MCP CallToolResult verbatim; the adapter decides
   * how to map it onto the plugin's `{ok,value}|{ok:false,message,fatiaoCode}`
   * contract (see toPluginResult in backend.js).
   */
  async callTool(name, args, { timeoutMs = CALL_TIMEOUT_MS, signal } = {}) {
    await this.start()
    if (signal?.aborted) throw new WebMcpTransportError('web mcp call aborted')
    // Per-request cancellation (MCP `notifications/cancelled`): the server
    // aborts THIS call and writes no response for it. The connection and any
    // sibling calls stay up — closing the shared child here would fail them.
    const id = ++this.nextId
    const onAbort = () => {
      this.#notify('notifications/cancelled', { requestId: id, reason: 'client aborted' })
      const entry = this.pending.get(id)
      if (!entry) return
      clearTimeout(entry.timer)
      this.pending.delete(id)
      entry.reject(new WebMcpTransportError('web mcp call cancelled'))
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    try {
      return await this.#request('tools/call', { name, arguments: args }, timeoutMs, id)
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort)
    }
  }

  /** Polite shutdown: `shutdown` → `exit` → SIGTERM → SIGKILL, all bounded. */
  async close(graceMs = 2_000) {
    const child = this.child
    if (!child) {
      this.dead = true
      return
    }
    this.dead = true
    this.started = false
    try {
      this.#notify('exit')
    } catch {
      /* pipe already gone */
    }
    try {
      child.stdin.end()
    } catch {
      /* ignore */
    }
    await new Promise((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          /* ignore */
        }
        finish()
      }, graceMs)
      timer.unref?.()
      child.once('exit', finish)
      try {
        child.kill('SIGTERM')
      } catch {
        finish()
      }
    })
    this.child = null
  }
}

// ── shared client ───────────────────────────────────────────────────────────
//
// One child per host process and data root: a per-call spawn would pay the
// node boot + module load every time. A dead client is discarded and rebuilt on
// demand, so a crashed child costs one failed call, not the feature.

let shared = null

export function getSharedWebClient(options) {
  const key = `${options?.dataRoot ?? ''}\u0000${options?.uiLocale ?? ''}`
  if (shared && shared.key === key && !shared.client.dead) return shared.client
  if (shared) void shared.client.close()
  const client = new WebMcpClient(options)
  shared = { key, client }
  return client
}

export async function closeSharedWebClient() {
  if (!shared) return
  const { client } = shared
  shared = null
  await client.close()
}
