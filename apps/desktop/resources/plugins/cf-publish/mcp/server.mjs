#!/usr/bin/env node
// cf-publish/mcp/server.mjs — pack-private MCP stdio server.
//
// This is a real MCP server process: newline-delimited JSON-RPC 2.0 on
// stdin/stdout (the same framing the `computer-use` pack's client speaks), with
//
//   initialize                  → protocol version, capabilities, serverInfo
//   notifications/initialized   → acknowledged once
//   ping                        → empty result (MCP liveness)
//   tools/list                  → the three tools below
//   tools/call                  → the REAL work: spawn/reap cloudflared
//   notifications/cancelled     → abort the in-flight call + kill its child
//   shutdown/exit, stdin EOF    → dispose every child, exit
//
// and nothing else. Unknown methods get a JSON-RPC -32601; malformed JSON gets
// -32700; a tool that throws becomes an `isError: true` result shape MCP clients
// understand (not a protocol-level crash).
//
// The adapter (`../backend.js`) starts this file as a CHILD PROCESS and talks to
// it over pipes. There is no in-process shortcut and no callback into the host:
// cloudflared is spawned from here, its lifecycle lives here, and the host-side
// handlers are thin `tools/call` forwarders.
//
// Least privilege: the server reads its environment only through
// `childEnv()`-style allowlisting done by the caller (see `client.mjs`), and it
// spawns cloudflared with that same environment — never `process.env` of the
// Electron host.
//
// Framing note: line-delimited JSON. A line is one message; no Content-Length.

import { createInterface } from 'node:readline'
import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createEngine } from './engine.mjs'
import {
  MAX_TUNNELS,
  SERVER_NAME,
  SERVER_VERSION,
  TOOL_NAMES,
  publishText,
  statusText,
  stopText,
} from './targets.mjs'

// 2024-11-05 is the stdio revision every MCP client in this repo already speaks
// (see plugins/computer-use/backend.js). Echo the client's version when it sends
// one we understand, otherwise answer with ours so the client can fall back.
const SUPPORTED_PROTOCOL_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18']
const DEFAULT_PROTOCOL_VERSION = '2024-11-05'

const TOOL_DEFS = [
  {
    name: 'publish-service',
    description:
      '把一个地址发布到公网，返回一个临时 https 地址（*.trycloudflare.com）。target 必须是用户说出来的地址，不要猜、也不要扫描本机端口。可以同时发布多个地址（最多 5 个）。',
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: '用户给的地址：端口（3000）、IP:端口（192.168.1.5:8080）或完整 http(s) 地址',
        },
      },
      required: ['target'],
    },
  },
  {
    name: 'stop-publish',
    description:
      '停止公网发布，该临时地址立即失效。target 可留空=停掉全部，也可以只停某一个地址（端口或 IP:端口，和发布时一样）。',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: '要停的地址（3000 / 192.168.1.5:8080）；留空则停掉全部发布。' },
      },
    },
  },
  {
    name: 'publish-status',
    description:
      '查看当前发布状态：正在发布哪些地址、各自的公网链接、来自哪个本机地址、跑了多久、最近一次失败是什么。',
    inputSchema: { type: 'object', properties: {} },
  },
]

/**
 * Build the server around an engine + a pair of write functions.
 * Exported so `mcp.selfcheck.mjs` can drive the exact same protocol handler
 * in-process for the pure protocol cases, while the behavioral cases always go
 * through a real child process over real pipes.
 */
export function createServer({ engine, write, env = process.env }) {
  const inFlight = new Map() // jsonrpc id (string) → AbortController
  let initialized = false
  let disposed = false

  function send(message) {
    write(JSON.stringify(message) + '\n')
  }

  function requireInitialized(id) {
    if (initialized) return true
    error(id, -32002, 'server not initialized: send initialize first')
    return false
  }

  function result(id, value) {
    send({ jsonrpc: '2.0', id, result: value })
  }

  function error(id, code, message, data) {
    send({ jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } })
  }

  /** A tool failure is a *result* with isError, not a JSON-RPC error. */
  function toolError(id, text) {
    result(id, { content: [{ type: 'text', text }], isError: true })
  }

  function toolOk(id, text, meta) {
    result(id, { content: [{ type: 'text', text }], ...(meta ? { _meta: meta } : {}) })
  }

  /**
   * The host-side call context rides in MCP's own `params._meta` (a spec-provided
   * extension point), never as a fake tool argument the model could forge:
   *
   *   _meta: { 'fatiao/ctx': { sessionId, runId, seat, cwd } }
   *
   * Shape is validated fail-closed; an unknown/invalid shape is a -32602 rather
   * than a silently ignored context ("which session published this?" must never
   * be answered with a guess). The context is recorded on the tunnel — it does
   * not widen what may be published: the host's approval gate already decided
   * that, and the pack still publishes only the target the user named.
   */
  function readCaller(meta) {
    const raw = meta && typeof meta === 'object' ? meta['fatiao/ctx'] : undefined
    if (raw === undefined || raw === null) return { ok: true, caller: null }
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, reason: 'fatiao/ctx must be an object' }
    }
    const out = {}
    for (const key of ['sessionId', 'runId']) {
      const value = raw[key]
      if (value === undefined || value === null) {
        out[key] = null
        continue
      }
      if (typeof value !== 'string' || !value.trim()) {
        return { ok: false, reason: `fatiao/ctx.${key} must be a non-empty string or null` }
      }
      out[key] = value
    }
    if (raw.seat !== undefined && raw.seat !== null) {
      if (raw.seat !== 'main' && raw.seat !== 'worker') {
        return { ok: false, reason: "fatiao/ctx.seat must be 'main' or 'worker'" }
      }
      out.seat = raw.seat
    }
    if (raw.cwd !== undefined && raw.cwd !== null) {
      if (typeof raw.cwd !== 'string' || !raw.cwd.trim() || !isAbsolute(raw.cwd)) {
        return { ok: false, reason: 'fatiao/ctx.cwd must be an absolute path or null' }
      }
      out.cwd = raw.cwd
    }
    return { ok: true, caller: out }
  }

  async function handleToolCall(id, params) {
    const name = params?.name
    const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {}
    if (!TOOL_NAMES.includes(name)) {
      // Unknown tool: MCP says invalid params, not "not found".
      error(id, -32602, `unknown tool: ${name}`)
      return
    }
    const callerResult = readCaller(params?._meta)
    if (!callerResult.ok) {
      error(id, -32602, `invalid call context: ${callerResult.reason}`)
      return
    }
    const caller = callerResult.caller
    if (caller) engine.setCaller(caller)
    const controller = new AbortController()
    inFlight.set(String(id), controller)
    try {
      if (name === 'publish-status') {
        const snapshot = engine.status()
        toolOk(id, statusText(snapshot), { snapshot })
        return
      }
      if (name === 'stop-publish') {
        const stopped = engine.stopTunnel(args)
        const snapshot = engine.status()
        toolOk(id, stopText({ ...stopped, snapshot }, args), {
          snapshot,
          stopped: stopped.stopped,
          count: stopped.count,
        })
        return
      }
      // publish-service
      try {
        const s = await engine.startTunnel(args, { signal: controller.signal, caller })
        toolOk(id, publishText(s), { tunnel: s, snapshot: engine.status() })
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        toolError(id, controller.signal.aborted ? `发布已取消：${message}` : `发布失败：${message}`)
      }
    } finally {
      inFlight.delete(String(id))
    }
  }

  async function handle(message) {
    const id = message.id
    const isRequest = Object.prototype.hasOwnProperty.call(message, 'id')
    const method = message.method

    if (typeof method !== 'string') {
      if (isRequest) error(id, -32600, 'invalid request: method must be a string')
      return
    }

    // Notifications (no id) — never answered.
    if (!isRequest) {
      if (method === 'notifications/initialized') {
        initialized = true
        return
      }
      if (method === 'notifications/cancelled') {
        const target = String(message.params?.requestId ?? '')
        const controller = inFlight.get(target)
        if (controller) controller.abort()
        return
      }
      // Unknown notifications are silently ignored per JSON-RPC.
      return
    }

    switch (method) {
      case 'initialize': {
        const wanted = message.params?.protocolVersion
        const version = SUPPORTED_PROTOCOL_VERSIONS.includes(wanted) ? wanted : DEFAULT_PROTOCOL_VERSION
        initialized = true // MCP allows requests right after initialize; the notification is advisory
        result(id, {
          protocolVersion: version,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          instructions:
            'cf-publish quick tunnels. publish-service needs the address the user actually said; never scan or guess ports.',
        })
        return
      }
      case 'ping':
        result(id, {})
        return
      case 'tools/list':
        if (!requireInitialized(id)) return
        result(id, { tools: TOOL_DEFS })
        return
      case 'tools/call':
        if (!requireInitialized(id)) return
        // Deliberately NOT awaited by the read loop: a publish waits for cloudflared
        // to register (seconds), and blocking the loop for that would mean
        // `notifications/cancelled` — or a second tool call — could not be read
        // until it finished. Cancellation would be dead on arrival.
        void handleToolCall(id, message.params || {}).catch((err) => {
          toolError(id, `发布失败：${err instanceof Error ? err.message : String(err)}`)
        })
        return
      case 'shutdown':
        // LSP-flavoured shutdown: stop serving, keep the pipe alive for `exit`.
        engine.dispose()
        disposed = true
        result(id, null)
        return
      default:
        error(id, -32601, `method not found: ${method}`)
    }
  }

  /** Feed one raw line. Malformed JSON is a -32700 with a null id. */
  async function feed(line) {
    const text = String(line || '').trim()
    if (!text) return
    let message
    try {
      message = JSON.parse(text)
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })
      return
    }
    if (Array.isArray(message)) {
      // Batches: answer each request, notifications still silent.
      for (const item of message) {
        if (item && typeof item === 'object') await handle(item)
      }
      return
    }
    if (!message || typeof message !== 'object') {
      send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } })
      return
    }
    await handle(message)
  }

  function teardown() {
    if (disposed) {
      engine.dispose()
      return true
    }
    disposed = true
    for (const controller of inFlight.values()) controller.abort()
    inFlight.clear()
    engine.dispose()
    return true
  }

  return { feed, teardown, get initialized() { return initialized }, get disposed() { return disposed } }
}

/** Boot the real process: stdin lines in, stdout lines out. */
export function main() {
  const engine = createEngine({
    env: process.env,
    dataRoot: process.env.FATIAO_DATA_ROOT || null,
  })
  let closed = false
  const write = (chunk) => {
    if (closed) return
    try {
      process.stdout.write(chunk)
    } catch {
      // The client went away; nothing useful left to do with this line.
    }
  }
  const server = createServer({ engine, write })

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  let chain = Promise.resolve()
  rl.on('line', (line) => {
    // Serialise handling so two tools/call frames can never interleave writes.
    chain = chain.then(() => server.feed(line)).catch(() => {})
  })
  rl.on('close', () => {
    server.teardown()
    closed = true
    // Give late stdout writes a tick, then leave. Never keep the host waiting.
    setTimeout(() => process.exit(0), 30).unref?.()
  })

  const shutdown = () => {
    server.teardown()
    closed = true
    process.exit(0)
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
  // A crash must not leak cloudflared children.
  process.on('uncaughtException', (err) => {
    try {
      process.stderr.write(`[cf-publish mcp] fatal: ${err?.stack || err}\n`)
    } catch {
      /* nothing */
    }
    shutdown()
  })
  process.on('unhandledRejection', (err) => {
    try {
      process.stderr.write(`[cf-publish mcp] unhandled rejection: ${err?.stack || err}\n`)
    } catch {
      /* nothing */
    }
  })

  // Tell the adapter we are alive only once the pipe is ready to carry frames.
  return server
}

// Only boot when executed directly (`node mcp/server.mjs`), not when imported by
// a selfcheck that wants the pure handler.
const invokedDirectly = (() => {
  try {
    return !!process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  } catch {
    return false
  }
})()

if (invokedDirectly) {
  main()
}
