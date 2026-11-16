// crawl4ai/mcpClient.mjs — minimal MCP stdio client for the pack's private
// worker process.
//
// The worker (`worker.py`) is a real MCP server: newline-delimited JSON-RPC 2.0
// on stdin/stdout. This module owns the lifecycle the host does not: spawn the
// venv interpreter with a least-privilege environment, `initialize` →
// `notifications/initialized` → `tools/list`, then `tools/call` per tool. It
// deliberately does NOT import `apps/desktop/src/main/mcp/host.ts`: packs are
// copied into user data verbatim and may not import the app source tree.
//
// Behaviour kept from the previous `PyWorker` transport so the pack's public
// tools do not change underneath the model:
//   * calls are serialized (one browser at a time),
//   * a call that exceeds its budget sends `notifications/cancelled`, kills the
//     child and rejects with the same message text as before,
//   * a child that dies rejects pending calls with `python worker exited`.
//
// The child never inherits `process.env`: provider credentials and unrelated
// app secrets stay out of the scraping process. Only an allowlist of machine
// basics (PATH/HOME/proxy/TLS/codepage) plus explicit overrides is passed.

import { spawn } from 'node:child_process'

export const PROTOCOL_VERSION = '2025-11-25'
export const CLIENT_INFO = { name: 'fatiao-desktop', version: '0' }

// Machine basics only — no credentials, no tokens, no app internals.
const ENV_ALLOW = [
  'PATH',
  'HOME',
  'USER',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LANGUAGE',
  'TMPDIR',
  'TEMP',
  'TMP',
  // Windows
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'NUMBER_OF_PROCESSORS',
  // outbound network for the scraper itself
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  // extra CA bundles a corporate proxy may require
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'REQUESTS_CA_BUNDLE',
  'CURL_CA_BUNDLE',
]

/**
 * Environment for the MCP child process.
 * Exported for the selfcheck: the credential-exclusion contract is testable.
 */
export function childEnv(overrides = {}, source = process.env) {
  const env = {
    PYTHONUNBUFFERED: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONDONTWRITEBYTECODE: '1',
  }
  for (const key of ENV_ALLOW) {
    const value = source[key]
    if (typeof value === 'string' && value) env[key] = value
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined || value === null) continue
    env[key] = String(value)
  }
  return env
}

export class McpWorker {
  /**
   * @param {object} opts
   * @param {string} opts.python   venv interpreter
   * @param {string} opts.script   worker.py (the MCP server)
   * @param {string} [opts.cwd]
   * @param {Record<string,string>} [opts.env]  overrides on top of the allowlist
   * @param {(line: string) => void} [opts.log]
   * @param {{name: string, version: string}} [opts.client]
   */
  constructor({ python, script, cwd, env, log, client } = {}) {
    this.python = python
    this.script = script
    this.cwd = cwd
    this.env = env || {}
    this.log = log || (() => {})
    this.clientInfo = client || CLIENT_INFO
    this.proc = null
    this.pending = new Map()
    this.seq = 0
    this.buf = ''
    this.stderrTail = ''
    this.chain = Promise.resolve()
    this.handshake = null
    this.protocolVersion = null
    this.serverInfo = null
    this.tools = []
  }

  get alive() {
    return !!this.proc && this.proc.exitCode === null
  }

  /** Spawn + `initialize` + `notifications/initialized` + `tools/list`. */
  async ready(timeoutMs = 60_000) {
    if (this.handshake) return this.handshake
    const run = async () => {
      this._spawn()
      const init = await this._request(
        'initialize',
        {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: this.clientInfo,
        },
        timeoutMs,
        'initialize',
      )
      this.protocolVersion = String(init?.protocolVersion || '')
      this.serverInfo = init?.serverInfo || null
      this._notify('notifications/initialized', {})
      const list = await this._request('tools/list', {}, timeoutMs, 'tools/list')
      this.tools = Array.isArray(list?.tools) ? list.tools : []
      return { protocolVersion: this.protocolVersion, serverInfo: this.serverInfo, tools: this.tools }
    }
    const next = this.chain.then(run, run)
    this.chain = next.catch(() => {})
    this.handshake = next
    next.catch(() => {
      // A failed handshake must not poison the next attempt.
      if (this.handshake === next) this.handshake = null
      this.dispose()
    })
    return next
  }

  /** Serialized MCP tools/call; resolves the parsed tool value. */
  callTool(name, args, timeoutMs = 60_000) {
    const run = async () => {
      await this.ready()
      const result = await this._request('tools/call', { name, arguments: args ?? {} }, timeoutMs, name)
      const text = Array.isArray(result?.content)
        ? result.content.filter((c) => c && c.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('\n')
        : ''
      if (result?.isError) throw new Error(text || 'tool error')
      if (result && result.structuredContent && typeof result.structuredContent === 'object') return result.structuredContent
      try {
        return text ? JSON.parse(text) : null
      } catch {
        return { text }
      }
    }
    const next = this.chain.then(run, run)
    this.chain = next.catch(() => {})
    return next
  }

  /** MCP `ping` — liveness of the protocol channel, not of the browser. */
  ping(timeoutMs = 20_000) {
    const run = async () => {
      await this.ready()
      return this._request('ping', {}, timeoutMs, 'ping')
    }
    const next = this.chain.then(run, run)
    this.chain = next.catch(() => {})
    return next
  }

  dispose() {
    if (this.proc) {
      try {
        this.proc.stdin.end()
      } catch {
        /* already gone */
      }
      try {
        this.proc.kill()
      } catch {
        /* ignore */
      }
      this.proc = null
    }
    this.handshake = null
    this.buf = ''
  }

  // ── internals ──

  _spawn() {
    if (this.alive) return
    const proc = spawn(this.python, [this.script], {
      cwd: this.cwd,
      env: childEnv(this.env),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.proc = proc
    proc.stdout.on('data', (b) => this._onData(b))
    proc.stderr.on('data', (b) => {
      const s = b.toString('utf-8')
      this.stderrTail = (this.stderrTail + s).slice(-2000)
      this.log(s.trim().split('\n').slice(-3).join(' | '))
    })
    proc.on('error', (err) => {
      this.log(`mcp worker spawn failed: ${err?.message ?? err}`)
    })
    proc.on('close', () => {
      this.proc = null
      this.handshake = null
      for (const [, p] of this.pending) {
        clearTimeout(p.timer)
        p.reject(new Error('python worker exited'))
      }
      this.pending.clear()
    })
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
        this.log(`non-json from worker: ${line.slice(0, 200)}`)
        continue
      }
      if (!msg || typeof msg !== 'object') continue
      // Server → client request: this pack needs no sampling/roots.
      if (typeof msg.method === 'string' && msg.id !== undefined && msg.id !== null) {
        this._write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `unsupported: ${msg.method}` } })
        continue
      }
      const p = this.pending.get(msg.id)
      if (!p) {
        if (msg.method) continue // notification from the server: nothing to do
        continue
      }
      clearTimeout(p.timer)
      this.pending.delete(msg.id)
      if (msg.error) p.reject(new Error(String(msg.error.message || `mcp error ${msg.error.code}`)))
      else p.resolve(msg.result)
    }
  }

  _write(obj) {
    if (!this.proc) throw new Error('python worker exited')
    this.proc.stdin.write(JSON.stringify(obj) + '\n')
  }

  _notify(method, params) {
    this._write({ jsonrpc: '2.0', method, params })
  }

  /**
   * One request/response pair. `label` keeps the timeout text identical to the
   * pre-MCP transport: `python worker timed out after 90s (fetch)`.
   */
  _request(method, params, timeoutMs = 60_000, label = method) {
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        try {
          this._notify('notifications/cancelled', { requestId: id, reason: 'timeout' })
        } catch {
          /* child already gone */
        }
        this.dispose()
        reject(new Error(`python worker timed out after ${Math.round(timeoutMs / 1000)}s (${label})`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this._write({ jsonrpc: '2.0', id, method, params })
      } catch (e) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(e)
      }
    })
  }
}
