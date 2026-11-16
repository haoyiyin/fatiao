// mcpClient.mjs — pack-private stdio MCP client used by ddgs/backend.js.
//
// The pack's Python worker is a REAL MCP server (JSON-RPC 2.0, newline-delimited
// stdio): this module is the matching client. It performs the mandatory
// `initialize` → `notifications/initialized` handshake, caches `tools/list`, and
// dispatches `tools/call` with per-call timeouts, cancellation notifications and
// loud errors. backend.js keeps only UI/config/lifecycle; engine execution can
// only happen behind this client.
//
// No host imports: node builtins only, so the pack stays self-contained.
//
// Child environment is LEAST-PRIVILEGE on purpose: an allowlist of OS/network
// variables, never the whole `process.env` (provider keys, tokens and other
// packs' secrets must not leak into a web-fetching child).

import { spawn } from 'node:child_process'

export const MCP_PROTOCOL_VERSION = '2025-11-25'

// Keep in sync with the pinned runtime contract in pythonenv.mjs.
const PROTOCOL_FALLBACK_MS = 20_000

/**
 * Variables the worker may legitimately need: interpreter/OS plumbing, temp
 * dirs, locale and TLS trust roots (corporate proxies install custom CAs via
 * these). Nothing that carries credentials is forwarded.
 */
const ENV_ALLOWLIST = [
  'PATH',
  'Path',
  'PATHEXT',
  'COMSPEC',
  'SYSTEMROOT',
  'SystemRoot',
  'WINDIR',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'REQUESTS_CA_BUNDLE',
  'CURL_CA_BUNDLE',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
]

/** Build the child environment from the allowlist (exported for the selfcheck). */
export function childEnv(extra = {}) {
  const env = {}
  for (const key of ENV_ALLOWLIST) {
    const value = process.env[key]
    if (value !== undefined) env[key] = value
  }
  env['PYTHONUNBUFFERED'] = '1'
  env['PYTHONIOENCODING'] = 'utf-8'
  env['PYTHONDONTWRITEBYTECODE'] = '1'
  env['PYTHONNOUSERSITE'] = '1'
  return { ...env, ...extra }
}

/** One stdio MCP server child. Recreate after a crash/timeout. */
export class McpStdioClient {
  /**
   * @param {object} opts
   * @param {string} opts.python  interpreter path (private venv)
   * @param {string} opts.script  MCP server script
   * @param {string} [opts.cwd]   server cwd (pack dir)
   * @param {object} [opts.env]   extra child env (test hooks only)
   * @param {(line: string) => void} [opts.log]
   * @param {string} [opts.clientName]
   */
  constructor({ python, script, cwd, env, log, clientName = 'fatiao-desktop' }) {
    this.python = python
    this.script = script
    this.cwd = cwd
    this.extraEnv = env || {}
    this.log = log || (() => {})
    this.clientName = clientName
    this.proc = null
    this.pending = new Map()
    this.seq = 0
    this.buf = ''
    this.stderrTail = ''
    this.chain = Promise.resolve()
    this.ready = null
    this.serverInfo = null
    this.tools = null
  }

  get alive() {
    return !!this.proc && this.proc.exitCode === null
  }

  get protocolVersion() {
    return this.serverInfo?.protocolVersion ?? null
  }

  /** Spawn + handshake; idempotent, retried once after a dead child. */
  async ensureReady(timeoutMs = PROTOCOL_FALLBACK_MS) {
    if (!this.ready) {
      this.ready = this._handshake(timeoutMs).catch((err) => {
        this.ready = null
        // A failed handshake must not leave a half-open child behind.
        this.dispose()
        throw err
      })
    }
    return this.ready
  }

  async _handshake(timeoutMs) {
    this.start()
    const result = await this.request(
      'initialize',
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: this.clientName, version: '0.2.0' },
      },
      timeoutMs,
    )
    if (!result || typeof result !== 'object') throw new Error('MCP initialize returned no result')
    if (typeof result.protocolVersion !== 'string') throw new Error('MCP initialize returned no protocolVersion')
    if (!result.serverInfo || typeof result.serverInfo.name !== 'string') {
      throw new Error('MCP initialize returned no serverInfo.name')
    }
    this.serverInfo = { ...result, serverInfo: result.serverInfo }
    this.notify('notifications/initialized')
    const listed = await this.request('tools/list', {}, timeoutMs)
    const tools = Array.isArray(listed?.tools) ? listed.tools : null
    if (!tools) throw new Error('MCP tools/list returned no tools array')
    this.tools = tools
    this.log(`mcp ready: ${result.serverInfo.name}@${result.serverInfo.version} (${result.protocolVersion}), ${tools.length} tools`)
    return this.serverInfo
  }

  start() {
    if (this.alive) return
    const proc = spawn(this.python, [this.script], {
      cwd: this.cwd,
      env: childEnv(this.extraEnv),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.proc = proc
    this.buf = ''
    proc.stdout.on('data', (b) => this._onData(b))
    // Idle children must not keep the host process (or a selfcheck) alive, and a
    // child we pipe stdin into must never die of a broken pipe before we notice.
    proc.unref?.()
    proc.stdin.on('error', () => {})
    proc.stdout.on('error', () => {})
    proc.stderr.on('error', () => {})
    proc.stderr.on('data', (b) => {
      const s = b.toString('utf-8')
      this.stderrTail = (this.stderrTail + s).slice(-2000)
      const line = s.trim().split('\n').slice(-3).join(' | ')
      if (line) this.log(line)
    })
    proc.on('error', (err) => {
      if (this.proc !== proc) return
      this.log(`mcp spawn error: ${err?.message ?? err}`)
      this._rejectAll(new Error(`ddgs MCP server failed to start: ${err?.message ?? err}`))
      this.proc = null
      this.ready = null
    })
    proc.on('close', (code) => {
      // A child replaced by start()/dispose() must not clobber its successor.
      if (this.proc !== proc) return
      this.proc = null
      this.ready = null
      this.serverInfo = null
      this.tools = null
      this._rejectAll(new Error(`ddgs MCP server exited (code ${code ?? 'unknown'})`))
    })
  }

  /** Fast path for teardown/test suites (no grace window). */
  _dropChild() {
    if (this.child) {
      try {
        this.child.kill()
      } catch {
        /* ignore */
      }
      this.child = null
    }
  }

  _onData(buf) {
    this.buf += buf.toString('utf-8')
    let idx
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx).trim()
      this.buf = this.buf.slice(idx + 1)
      if (!line) continue
      let msg = null
      try {
        msg = JSON.parse(line)
      } catch {
        this.log(`non-json from MCP server: ${line.slice(0, 200)}`)
        continue
      }
      if (msg && typeof msg === 'object' && msg.id !== undefined && ('result' in msg || 'error' in msg)) {
        const p = this.pending.get(msg.id)
        if (!p) continue
        clearTimeout(p.timer)
        this.pending.delete(msg.id)
        if (msg.error) {
          const err = new Error(String(msg.error.message || 'MCP error'))
          err.code = msg.error.code
          err.data = msg.error.data
          p.reject(err)
        } else {
          p.resolve(msg.result)
        }
        continue
      }
      // Server-initiated request or notification: we expose no client features.
      if (msg && msg.method && msg.id !== undefined) {
        this.send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'client has no handlers' } })
      }
    }
  }

  _rejectAll(error) {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(error)
    }
    this.pending.clear()
  }

  send(frame) {
    if (!this.alive) throw new Error('ddgs MCP server is not running')
    this.proc.stdin.write(JSON.stringify(frame) + '\n')
  }

  notify(method, params) {
    try {
      this.send({ jsonrpc: '2.0', method, ...(params ? { params } : {}) })
    } catch {
      /* notification to a dead child is a no-op */
    }
  }

  /** Raw JSON-RPC request over the MCP stdio transport. */
  request(method, params, timeoutMs = 60_000) {
    this.start()
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        // Protocol-correct cancellation before the hard kill.
        this.notify('notifications/cancelled', { requestId: id, reason: `timeout after ${Math.round(timeoutMs / 1000)}s` })
        this.dispose()
        reject(new Error(`ddgs MCP ${method} timed out after ${Math.round(timeoutMs / 1000)}s`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.send({ jsonrpc: '2.0', id, method, params: params ?? {} })
      } catch (e) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(e)
      }
    })
  }

  /** Serialized, timeout-guarded tools/call. Resolves the structured payload. */
  callTool(name, args, { timeoutMs = 60_000, signal } = {}) {
    const run = () => this._callTool(name, args, timeoutMs, signal)
    const next = this.chain.then(run, run)
    this.chain = next.catch(() => {})
    return next
  }

  async _callTool(name, args, timeoutMs, signal) {
    await this.ensureReady(Math.min(timeoutMs, PROTOCOL_FALLBACK_MS))
    if (signal?.aborted) throw new Error(`ddgs MCP ${name} aborted before send`)
    const id = ++this.seq
    const result = await new Promise((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer)
        this.pending.delete(id)
        this.notify('notifications/cancelled', { requestId: id, reason: 'aborted' })
        // The server is single-threaded: a wedged upstream call would block the
        // next request, so a cancelled call hard-stops the child; callTool()
        // restarts lazily on the next use (same behaviour as a timeout).
        this.dispose()
        reject(new Error(`ddgs MCP ${name} aborted`))
      }
      const timer = setTimeout(() => {
        this.pending.delete(id)
        this.notify('notifications/cancelled', { requestId: id, reason: `timeout after ${Math.round(timeoutMs / 1000)}s` })
        this.dispose()
        reject(new Error(`ddgs MCP ${name} timed out after ${Math.round(timeoutMs / 1000)}s`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (value) => {
          signal?.removeEventListener?.('abort', onAbort)
          resolve(value)
        },
        reject: (err) => {
          signal?.removeEventListener?.('abort', onAbort)
          reject(err)
        },
        timer,
      })
      signal?.addEventListener?.('abort', onAbort, { once: true })
      try {
        this.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args ?? {} } })
      } catch (e) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(e)
      }
    })
    return unwrapToolResult(result, name)
  }

  dispose() {
    const proc = this.proc
    this.proc = null
    if (proc) {
      try {
        proc.stdin.end()
      } catch {
        /* ignore */
      }
      try {
        proc.kill()
      } catch {
        /* ignore */
      }
    }
    this.ready = null
    this.serverInfo = null
    this.tools = null
    this._rejectAll(new Error('ddgs MCP server was stopped'))
  }
}

/** MCP tools/call result → the plain payload the pack tools return. */
export function unwrapToolResult(result, name = 'tool') {
  const text = Array.isArray(result?.content)
    ? result.content.find((c) => c && c.type === 'text' && typeof c.text === 'string')?.text
    : undefined
  if (result?.isError) {
    throw new Error(text || `${name} failed`)
  }
  if (result?.structuredContent && typeof result.structuredContent === 'object') return result.structuredContent
  if (typeof text === 'string') {
    try {
      return JSON.parse(text)
    } catch {
      return { content: text }
    }
  }
  return {}
}
