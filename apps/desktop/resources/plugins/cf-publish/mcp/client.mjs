// cf-publish/mcp/client.mjs — minimal MCP stdio client used by `backend.js`.
//
// The host loads `backend.js` in-process (pluginRuntime → import). That file may
// NOT do the tunnel work itself: it starts `server.mjs` as a child process and
// speaks newline-delimited JSON-RPC to it. This module is that transport.
//
// Real protocol, no custom RPC relabelled:
//   initialize → notifications/initialized → tools/list → tools/call → close
// plus: per-call timeout, AbortSignal → notifications/cancelled, child exit
// detection, and a bounded, prompt restart policy. All MCP-level failures surface
// as Error objects the adapter can turn into a JSON-RPC-ish tool failure.
//
// Environment: the child gets `childEnv()`'s allowlist, never `process.env`. A
// provider API key sitting in the Electron process is not readable by this
// server or by the cloudflared process it spawns.

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { childEnv, SERVER_VERSION } from './targets.mjs'

export const SERVER_PATH = fileURLToPath(new URL('./server.mjs', import.meta.url))

/** Never let a wedged server block a tool call forever. */
export const DEFAULT_CALL_TIMEOUT_MS = 60000
const INIT_TIMEOUT_MS = 15000
const CLOSE_GRACE_MS = 1500

/**
 * @param {{
 *   env?: Record<string, string>,
 *   dataRoot?: string|null,
 *   cwd?: string|null,
 *   callTimeoutMs?: number,
 *   nodeCommand?: { command: string, args?: string[] },
 * }} [opts]
 */
export function createClient(opts = {}) {
  const callTimeoutMs = Number(opts.callTimeoutMs) > 0 ? Number(opts.callTimeoutMs) : DEFAULT_CALL_TIMEOUT_MS
  // Electron's execPath is the Electron binary; ELECTRON_RUN_AS_NODE makes it a
  // plain node for this child only. Under a bare node (selfchecks) it is a no-op.
  const isElectron = !!process.versions.electron
  const node = opts.nodeCommand || {
    command: process.execPath,
    args: isElectron ? [] : ['--no-warnings'],
    env: isElectron ? { ELECTRON_RUN_AS_NODE: '1' } : {},
  }
  const extraEnv = childEnv(opts.env || process.env, {
    ...(opts.dataRoot ? { FATIAO_DATA_ROOT: opts.dataRoot } : {}),
    ...(node.env || {}),
  })

  let child = null
  let closed = false
  let nextId = 1
  const pending = new Map() // id → { resolve, reject, timer, method }
  let buffer = ''
  let starting = null
  // Bumped for every spawn. A superseded process keeps firing exit/error long
  // after we replaced it; without this guard its exit handler would null the
  // NEW child and every later call would fail with "server is not running".
  let generation = 0
  let initialized = false
  let serverInfo = null
  let exited = null

  function failAll(err) {
    for (const [, entry] of pending) {
      clearTimeout(entry.timer)
      entry.reject(err)
    }
    pending.clear()
  }

  function handleLine(line) {
    const text = String(line || '').trim()
    if (!text) return
    let msg
    try {
      msg = JSON.parse(text)
    } catch {
      return // a non-JSON banner line on stdout is not a protocol frame
    }
    if (msg && typeof msg === 'object' && msg.id !== undefined && msg.id !== null) {
      const entry = pending.get(msg.id)
      if (!entry) return
      pending.delete(msg.id)
      clearTimeout(entry.timer)
      if (msg.error) {
        const err = new Error(String(msg.error.message || 'MCP error'))
        err.code = msg.error.code
        err.data = msg.error.data
        err.method = entry.method
        entry.reject(err)
      } else {
        entry.resolve(msg.result)
      }
      return
    }
    // Server-initiated notifications (none today) are ignored deliberately.
  }

  function write(message) {
    if (!child || closed || !child.stdin || child.stdin.destroyed) {
      throw new Error('MCP server is not running')
    }
    child.stdin.write(JSON.stringify(message) + '\n')
  }

  function start() {
    if (child && !closed) return Promise.resolve()
    if (starting) return starting
    const gen = ++generation
    starting = new Promise((resolve, reject) => {
      const proc = spawn(node.command, [...(node.args || []), SERVER_PATH], {
        env: extraEnv,
        cwd: opts.cwd || undefined,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
      child = proc
      closed = false
      exited = null
      buffer = ''
      proc.stdout.setEncoding('utf8')
      proc.stdout.on('data', (chunk) => {
        buffer += chunk
        let idx
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx)
          buffer = buffer.slice(idx + 1)
          handleLine(line)
        }
      })
      // stderr is diagnostics only; draining it keeps the pipe from filling.
      proc.stderr.setEncoding('utf8')
      proc.stderr.on('data', () => {})
      proc.on('error', (err) => {
        exited = err
        if (gen !== generation) return
        failAll(err)
        reject(err)
      })
      proc.on('exit', (code, signal) => {
        exited = new Error(`MCP server exited (code=${code ?? 'null'} signal=${signal ?? 'none'})`)
        // A process we already replaced is history: its death must not touch the
        // live child, its handshake state, or another call's pending request.
        if (gen !== generation) return
        const wasClosed = closed
        child = null
        failAll(exited)
        if (!wasClosed) {
          initialized = false
          serverInfo = null
        }
      })
      resolve()
    }).finally(() => {
      starting = null
    })
    return starting
  }

  function request(method, params, { timeoutMs = callTimeoutMs, signal } = {}) {
    return new Promise((resolve, reject) => {
      const id = nextId++
      const entry = { resolve, reject, method, timer: null }
      entry.timer = setTimeout(() => {
        pending.delete(id)
        const err = new Error(`${method} timed out after ${timeoutMs}ms`)
        err.code = 'ETIMEDOUT'
        err.method = method
        reject(err)
        // Best-effort cancellation so the server can reap its child.
        try {
          write({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'timeout' } })
        } catch {
          /* server already gone */
        }
      }, timeoutMs)
      if (typeof entry.timer.unref === 'function') entry.timer.unref()
      pending.set(id, entry)
      if (signal) {
        if (signal.aborted) {
          pending.delete(id)
          clearTimeout(entry.timer)
          reject(new Error(`${method} aborted`))
          return
        }
        signal.addEventListener(
          'abort',
          () => {
            if (!pending.has(id)) return
            pending.delete(id)
            clearTimeout(entry.timer)
            const err = new Error(`${method} aborted`)
            err.code = 'EABORTED'
            err.method = method
            reject(err)
            try {
              write({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'aborted' } })
            } catch {
              /* server already gone */
            }
          },
          { once: true },
        )
      }
      try {
        write({ jsonrpc: '2.0', id, method, params })
      } catch (err) {
        pending.delete(id)
        clearTimeout(entry.timer)
        reject(err)
      }
    })
  }

  async function ensureInitialized() {
    if (initialized && child && !closed) return
    await start()
    const res = await request(
      'initialize',
      {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        clientInfo: { name: 'fatiao-cf-publish-adapter', version: SERVER_VERSION },
      },
      { timeoutMs: INIT_TIMEOUT_MS },
    )
    serverInfo = res?.serverInfo || null
    initialized = true
    // The notification has no id and is never answered.
    write({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
  }

  async function listTools() {
    await ensureInitialized()
    const res = await request('tools/list', {}, { timeoutMs: INIT_TIMEOUT_MS })
    return Array.isArray(res?.tools) ? res.tools : []
  }

  async function callTool(name, args = {}, { signal, timeoutMs, meta } = {}) {
    await ensureInitialized()
    return request('tools/call', { name, arguments: args, ...(meta ? { _meta: meta } : {}) }, { signal, timeoutMs })
  }

  /** Flatten an MCP tools/call result to text + the isError flag. */
  function textOf(result) {
    const content = Array.isArray(result?.content) ? result.content : []
    const text = content
      .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text)
      .join('\n')
    return { text, isError: result?.isError === true }
  }

  async function close() {
    closed = true
    // Retire the generation first: the exit handler below is a bystander now.
    generation++
    starting = null
    if (!child) return
    const proc = child
    child = null
    initialized = false
    serverInfo = null
    try {
      proc.stdin.end()
    } catch {
      /* already closed */
    }
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGKILL')
        } catch {
          /* gone */
        }
        resolve()
      }, CLOSE_GRACE_MS)
      if (typeof timer.unref === 'function') timer.unref()
      proc.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    })
    failAll(new Error('MCP client closed'))
  }

  return {
    start,
    listTools,
    callTool,
    textOf,
    close,
    get ready() {
      return !!child && !closed && initialized
    },
    get serverInfo() {
      return serverInfo
    },
    /** Live server pid, or null. Diagnostics/tests only — never a control surface. */
    get pid() {
      return child ? child.pid : null
    },
    get lastExit() {
      return exited
    },
  }
}
