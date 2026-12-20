// mcp-client.mjs — pack-private stdio MCP client: the only code that talks to
// the child server.
//
// Used by
//   templates/internal-mcp/backend.js  as `./mcp-client.mjs`
//
// Properties this file exists to guarantee:
//   · newline-delimited JSON-RPC 2.0 — one request object per stdout line, no
//     Content-Length framing (the MCP stdio transport)
//   · bounded timeout per request; an AbortSignal cancels with
//     `notifications/cancelled` and the late answer is dropped by request id,
//     never mistaken for the next request's result
//   · close() ends stdin (the server exits 0), then SIGTERM, then SIGKILL after a
//     short grace — no orphan survives a wedged child. There is no `close` RPC
//     method in MCP: closing the transport IS the close.
//   · the child environment is an explicit allowlist — never `...process.env`
//     (provider credentials and the app's key material live there)
//   · one client instance owns one child; the adapter never opens a second
//
// Node standard library only, so it runs from a copied pack directory outside
// the repo.

import { spawn } from 'node:child_process'

// Mirrors apps/desktop/src/main/mcp/host.ts#STDIO_ENV_ALLOWLIST — the environment
// a program needs to run, and nothing that carries a secret.
export const OS_ENV_ALLOWLIST = Object.freeze([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'SystemRoot',
  'SYSTEMROOT',
  'windir',
  'ComSpec',
  'PATHEXT',
  'APPDATA',
  'LOCALAPPDATA',
  'USERPROFILE',
  'USERNAME',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'PROGRAMW6432',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'OS',
])

/** Build the child env from the allowlist. `extra` is for non-secret settings only. */
export function childEnv(extra = {}, base = process.env) {
  const env = {}
  for (const key of OS_ENV_ALLOWLIST) {
    const value = base[key]
    if (typeof value === 'string') env[key] = value
  }
  for (const [key, value] of Object.entries(extra)) {
    if (typeof value === 'string') env[key] = value
  }
  // Inside the app, process.execPath is the Electron binary: this flag makes it run
  // as plain Node instead of booting a second app window. `node` ignores it.
  env.ELECTRON_RUN_AS_NODE = '1'
  return env
}

export class McpProtocolError extends Error {
  constructor(message, code, data) {
    super(message)
    this.name = 'McpProtocolError'
    this.code = code
    this.data = data
  }
}

export class McpClient {
  /**
   * @param {object} options
   * @param {string} options.command              executable (usually process.execPath)
   * @param {string[]} options.args               argv, e.g. [serverPath]
   * @param {string} [options.cwd]                working directory (the pack dir)
   * @param {Record<string,string>} [options.env] full child env (use childEnv())
   * @param {string} [options.name]               human label for error messages
   * @param {number} [options.requestTimeoutMs]   default per-request timeout
   * @param {number} [options.initTimeoutMs]      initialize handshake timeout (never shorter than requestTimeoutMs)
   * @param {number} [options.closeGraceMs]       stdin-close → SIGTERM grace
   */
  constructor(options) {
    if (!options || typeof options.command !== 'string' || !options.command) {
      throw new TypeError('McpClient needs a command')
    }
    this.name = options.name ?? 'pack-private-mcp'
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000
    this.initTimeoutMs = options.initTimeoutMs ?? Math.max(this.requestTimeoutMs, 10_000)
    this.closeGraceMs = options.closeGraceMs ?? 1_500
    this._command = options.command
    this._args = Array.isArray(options.args) ? options.args.slice() : []
    this._cwd = options.cwd
    this._env = options.env ?? childEnv()
    this._proc = null
    this._buffer = ''
    this._pending = new Map()
    this._nextId = 1
    this._stderrTail = []
    this._closed = false
    this._initialized = false
    this._startPromise = null
    this._serverInfo = null
    this._protocolVersion = null
    this._tools = null
  }

  get pid() {
    return this._proc?.pid ?? null
  }

  get running() {
    return !!this._proc && this._proc.exitCode === null && !this._closed
  }

  get stderrTail() {
    return this._stderrTail.slice()
  }

  get protocolVersion() {
    return this._protocolVersion
  }

  get serverInfo() {
    return this._serverInfo
  }

  /** Start the child (idempotent while it is alive and initialized) and complete the MCP handshake. */
  async start() {
    if (this._closed) throw new Error(`${this.name}: client is closed`)
    if (this.running && this._initialized) return this
    if (this._startPromise) return this._startPromise
    const promise = this._start()
    this._startPromise = promise
    try {
      return await promise
    } finally {
      if (this._startPromise === promise) this._startPromise = null
    }
  }

  async _start() {
    const proc = spawn(this._command, this._args, {
      cwd: this._cwd,
      env: this._env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this._proc = proc
    this._initialized = false
    this._buffer = ''
    this._pending = new Map()
    this._stderrTail = []
    this._tools = null

    proc.stdout.setEncoding('utf8')
    proc.stderr.setEncoding('utf8')
    proc.stdout.on('data', (chunk) => this._onStdout(chunk))
    proc.stderr.on('data', (chunk) => this._onStderr(chunk))
    proc.on('error', (err) => {
      this._initialized = false
      this._failAll(new Error(`${this.name}: spawn failed: ${err.message}`))
    })
    proc.on('exit', (code, signal) => {
      const reason = new Error(`${this.name}: server exited (code=${code ?? 'null'}, signal=${signal ?? 'none'})`)
      this._initialized = false
      this._failAll(reason)
      if (!this._closed && this._proc === proc) this._proc = null
    })

    // MCP handshake: initialize, then the initialized notification. The handshake
    // gets its own (longer) timeout so a short per-tool requestTimeoutMs cannot
    // starve startup.
    try {
      const init = await this.request(
        'initialize',
        {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'fatiao-pack-adapter', version: '1.0.0' },
        },
        { timeoutMs: this.initTimeoutMs },
      )
      this._protocolVersion = String(init?.protocolVersion ?? '')
      this._serverInfo = init?.serverInfo ?? null
      this.notify('notifications/initialized', {})
      this._initialized = true
    } catch (err) {
      this._initialized = false
      if (this._proc === proc) this._proc = null
      this._failAll(err instanceof Error ? err : new Error(String(err)))
      await this._shutdownProc(proc)
      throw err
    }
    return this
  }

  /** Resolve the server's tool list once; later calls are served from the cache. */
  async listTools({ refresh = false } = {}) {
    if (this._tools && !refresh) return this._tools
    await this.start()
    const result = await this.request('tools/list', {})
    const tools = Array.isArray(result?.tools) ? result.tools : []
    this._tools = tools
    return tools
  }

  /**
   * tools/call with MCP content flattening.
   * Returns { ok, value | message } — never throws for a tool-level failure.
   */
  async callTool(name, args = {}, { timeoutMs, signal } = {}) {
    let result
    try {
      await this.start() // spawn + handshake on first use; no-op while alive
      result = await this.request('tools/call', { name, arguments: args }, { timeoutMs, signal })
    } catch (err) {
      if (err?.name === 'AbortError') return { ok: false, message: `cancelled: ${name}` }
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
    const text = (Array.isArray(result?.content) ? result.content : [])
      .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('\n')
    if (result?.isError) return { ok: false, message: text || `${name} failed` }
    if (text) {
      try {
        return { ok: true, value: JSON.parse(text) }
      } catch {
        return { ok: true, value: text }
      }
    }
    return { ok: true, value: result?.structuredContent ?? null }
  }

  /** JSON-RPC request. Throws McpProtocolError on a JSON-RPC error object. */
  request(method, params, { timeoutMs = this.requestTimeoutMs, signal } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        const err = new Error(`${this.name}: ${method} cancelled`)
        err.name = 'AbortError'
        return reject(err)
      }
      if (this._closed) return reject(new Error(`${this.name}: client is closed`))
      const proc = this._proc
      if (!proc || proc.exitCode !== null || !proc.stdin.writable) {
        return reject(new Error(`${this.name}: server is not running`))
      }
      const id = this._nextId++
      const settle = (fn, value) => {
        if (!this._pending.has(id)) return
        this._pending.delete(id)
        clearTimeout(timer)
        if (onAbort) signal?.removeEventListener('abort', onAbort)
        fn(value)
      }
      const timer = setTimeout(() => {
        // Tell the server to stop working on this id, then drop the answer.
        this.notify('notifications/cancelled', { requestId: id, reason: 'timeout' })
        const err = new Error(`${this.name}: ${method} timed out after ${timeoutMs}ms`)
        settle(reject, err)
      }, Math.max(1, timeoutMs))
      let onAbort = null
      this._pending.set(id, {
        resolve: (value) => settle(resolve, value),
        reject: (err) => settle(reject, err),
      })
      if (signal) {
        onAbort = () => {
          this.notify('notifications/cancelled', { requestId: id, reason: 'caller aborted' })
          const err = new Error(`${this.name}: ${method} cancelled`)
          err.name = 'AbortError'
          settle(reject, err)
        }
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      this._write({ jsonrpc: '2.0', id, method, params })
    })
  }

  /** JSON-RPC notification (no id, no response expected). Best effort. */
  notify(method, params) {
    if (!this._proc || this._proc.exitCode !== null || this._closed) return
    this._write({ jsonrpc: '2.0', method, params })
  }

  /** Close the transport: end stdin → SIGTERM → SIGKILL. Idempotent. */
  async close() {
    if (this._closed) return
    this._closed = true
    this._initialized = false
    const proc = this._proc
    if (!proc) return
    await this._shutdownProc(proc)
    this._failAll(new Error(`${this.name}: client closed`))
    this._proc = null
  }

  // ── internals ──

  async _shutdownProc(proc) {
    if (!proc) return
    if (proc.exitCode !== null || proc.signalCode !== null || proc.pid === undefined) return
    const exited = new Promise((resolve) => {
      proc.once('exit', () => resolve())
    })
    try {
      proc.stdin.end()
    } catch {
      /* already gone */
    }
    const timedOut = await Promise.race([
      exited.then(() => false),
      new Promise((resolve) => setTimeout(() => resolve(true), this.closeGraceMs)),
    ])
    if (!timedOut) return
    try {
      proc.kill('SIGTERM')
    } catch {
      /* already gone */
    }
    const stillAlive = await Promise.race([
      exited.then(() => false),
      new Promise((resolve) => setTimeout(() => resolve(true), this.closeGraceMs)),
    ])
    if (stillAlive) {
      try {
        proc.kill('SIGKILL')
      } catch {
        /* already gone */
      }
    }
  }

  _write(message) {
    try {
      this._proc.stdin.write(JSON.stringify(message) + '\n')
    } catch (err) {
      this._failAll(err instanceof Error ? err : new Error(String(err)))
    }
  }

  _onStdout(chunk) {
    this._buffer += chunk
    let newline
    while ((newline = this._buffer.indexOf('\n')) >= 0) {
      const line = this._buffer.slice(0, newline).replace(/\r$/, '')
      this._buffer = this._buffer.slice(newline + 1)
      if (!line.trim()) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        // A non-JSON stdout line is a server bug; keep it in stderrTail for the
        // tool error instead of killing the whole pack silently.
        this._stderrTail.push(`non-JSON stdout: ${line.slice(0, 200)}`)
        continue
      }
      this._onMessage(message)
    }
  }

  _onStderr(chunk) {
    for (const line of String(chunk).split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      this._stderrTail.push(trimmed.slice(0, 500))
      if (this._stderrTail.length > 40) this._stderrTail.shift()
    }
  }

  _onMessage(message) {
    if (!message || typeof message !== 'object') return
    if (message.id === undefined) {
      // Server → client notification (e.g. a log message). Kept for diagnosis.
      if (typeof message.method === 'string') {
        this._stderrTail.push(`notification ${message.method}`)
        if (this._stderrTail.length > 40) this._stderrTail.shift()
      }
      return
    }
    const pending = this._pending.get(message.id)
    if (!pending) return // late answer to a cancelled/timed-out request
    if (message.error) {
      pending.reject(
        new McpProtocolError(
          `${this.name}: ${String(message.error.message ?? 'JSON-RPC error')}`,
          message.error.code,
          message.error.data,
        ),
      )
      return
    }
    pending.resolve(message.result)
  }

  _failAll(err) {
    for (const [, pending] of this._pending) {
      pending.reject(err)
    }
    this._pending.clear()
  }
}
