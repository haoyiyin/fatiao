#!/usr/bin/env node
// mcp-server.mjs — the pack's PRIVATE MCP server (stdio, JSON-RPC 2.0).
//
// This process owns the work. backend.js only transports bytes to it; if a tool
// implementation lives in backend.js and this file merely echoes the answer of
// some unchanged handler, the migration is fake and the gate will say so.
//
// Contract
//   transport  newline-delimited JSON-RPC 2.0 on stdin/stdout (MCP stdio
//              framing: one JSON object per line, no Content-Length header)
//   stdout     the wire — nothing else may be written there
//   stderr     diagnostics; the adapter keeps the last lines for tool errors
//   lifecycle  initialize → notifications/initialized → tools/list & tools/call
//              → notifications/cancelled (per request) → stdin close = exit 0
//
// Dependencies: Node standard library only (this file is copied into a plugin
// pack that ships without node_modules). It must stay runnable from any cwd:
// `node mcp-server.mjs` outside the repo is a supported way to debug it.

import { createHash } from 'node:crypto'

const NAME = 'pack-private-mcp'
const VERSION = '1.0.0'
const PROTOCOL_VERSION = '2025-06-18'
const SUPPORTED_PROTOCOLS = new Set(['2025-06-18', '2025-03-26', '2024-11-05'])
const MAX_SLEEP_MS = 60_000

// ── tools: the real execution lives HERE ────────────────────────────────────
//
// Each tool is a pure function of its arguments (plus an AbortSignal for
// cancellation). Replace these four with the pack's actual tools; keep the
// shape: { description, inputSchema, run(args, { signal }) → JSON value }.
// The inputSchema here is private to the child — the *model-facing* schema the
// host validates is the one in tools.json.

const TOOLS = {
  'word-count': {
    description: 'Count the words and characters of a text. Deterministic, no network.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: 'The text to measure' } },
      required: ['text'],
    },
    run(args) {
      const text = typeof args?.text === 'string' ? args.text : ''
      if (!text.trim()) throw toolError('text must be a non-empty string')
      return {
        words: text.trim().split(/\s+/u).filter(Boolean).length,
        characters: text.length,
        server: NAME,
        serverPid: process.pid,
      }
    },
  },

  sha256: {
    description: 'SHA-256 of a text. Deterministic, no network.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: 'The text to hash' } },
      required: ['text'],
    },
    run(args) {
      const text = typeof args?.text === 'string' ? args.text : ''
      if (!text) throw toolError('text must be a non-empty string')
      return {
        sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
        bytes: Buffer.byteLength(text, 'utf8'),
        server: NAME,
        serverPid: process.pid,
      }
    },
  },

  sleep: {
    description: 'Example long-running tool: waits ms (max 60000) and honours cancellation.',
    inputSchema: {
      type: 'object',
      properties: { ms: { type: 'integer', description: 'How long to wait, in milliseconds' } },
      required: ['ms'],
    },
    async run(args, { signal }) {
      const raw = Number(args?.ms)
      if (!Number.isFinite(raw) || raw < 0) throw toolError('ms must be a non-negative integer')
      const ms = Math.min(Math.round(raw), MAX_SLEEP_MS)
      await delay(ms, signal)
      return { sleptMs: ms, server: NAME, serverPid: process.pid }
    },
  },

  'env-audit': {
    description:
      'Diagnostic: report which environment variable NAMES this server can see. Values are never returned.',
    inputSchema: { type: 'object', properties: {} },
    run() {
      return { keys: Object.keys(process.env).sort(), server: NAME, serverPid: process.pid }
    },
  },
}

// ── JSON-RPC plumbing ───────────────────────────────────────────────────────

let initialized = false
let ready = false
let shuttingDown = false
const inflight = new Map() // requestId → AbortController

function send(message) {
  if (shuttingDown && message.id === undefined) return
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
}

function log(line) {
  process.stderr.write(`[${NAME}] ${line}\n`)
}

function toolError(message) {
  const err = new Error(message)
  err.isToolError = true
  return err
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError())
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError())
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function abortError() {
  const err = new Error('request cancelled')
  err.name = 'AbortError'
  return err
}

function rpcError(id, code, message) {
  send({ id, error: { code, message } })
}

function cancel(params) {
  const requestId = params?.requestId
  const controller = inflight.get(requestId)
  if (!controller) return
  inflight.delete(requestId)
  controller.abort()
  log(`cancelled ${String(requestId)}${params?.reason ? ` (${String(params.reason)})` : ''}`)
}

async function handleRequest(id, method, params) {
  if (method === 'ping') return send({ id, result: {} })

  if (method === 'initialize') {
    const asked = String(params?.protocolVersion ?? '')
    const protocolVersion = SUPPORTED_PROTOCOLS.has(asked) ? asked : PROTOCOL_VERSION
    initialized = true
    log(`initialize ${asked || '(none)'} → ${protocolVersion}`)
    return send({
      id,
      result: {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: NAME, version: VERSION },
      },
    })
  }

  // Requests before the handshake completes are a protocol violation; fail
  // closed instead of pretending the server is usable.
  if (!ready) return rpcError(id, -32002, 'server not initialized')

  if (method === 'tools/list') {
    return send({
      id,
      result: {
        tools: Object.entries(TOOLS).map(([name, tool]) => ({
          name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })),
      },
    })
  }

  if (method === 'tools/call') {
    const name = String(params?.name ?? '')
    const tool = Object.hasOwn(TOOLS, name) ? TOOLS[name] : null
    if (!tool) return rpcError(id, -32602, `unknown tool: ${name || '(missing name)'}`)
    const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {}
    const controller = new AbortController()
    inflight.set(id, controller)
    try {
      const value = await tool.run(args, { signal: controller.signal })
      if (controller.signal.aborted) return // cancelled: no response is owed
      send({
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(value) }], isError: false },
      })
    } catch (err) {
      if (controller.signal.aborted || err?.name === 'AbortError') return
      const text = err instanceof Error ? err.message : String(err)
      if (err?.isToolError) {
        // Tool-level failure: a result with isError, not a protocol error.
        send({ id, result: { content: [{ type: 'text', text }], isError: true } })
      } else {
        log(`tool ${name} failed: ${text}`)
        send({ id, result: { content: [{ type: 'text', text }], isError: true } })
      }
    } finally {
      inflight.delete(id)
    }
    return
  }

  return rpcError(id, -32601, `unknown method: ${method}`)
}

function handle(message) {
  if (!message || typeof message !== 'object' || typeof message.method !== 'string') return
  const { id, method, params } = message

  if (method === 'notifications/initialized') {
    if (!initialized) return
    ready = true
    log('notifications/initialized')
    return
  }
  if (method === 'notifications/cancelled') return cancel(params)
  if (method === 'exit') return shutdown(0)
  if (id === undefined) return // any other notification: ignored by design

  handleRequest(id, method, params).catch((err) => {
    log(`internal error: ${err instanceof Error ? err.stack ?? err.message : String(err)}`)
    rpcError(id, -32603, 'internal error')
  })
}

// ── stdin framing / shutdown ────────────────────────────────────────────────

function shutdown(code) {
  if (shuttingDown) return
  shuttingDown = true
  for (const [, controller] of inflight) controller.abort()
  inflight.clear()
  // Flush the wire before leaving: process.exit() drops queued stdout on a pipe.
  try {
    process.stdout.write('', () => process.exit(code))
  } catch {
    process.exit(code)
  }
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let newline
  while ((newline = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, newline).replace(/\r$/, '')
    buffer = buffer.slice(newline + 1)
    if (!line.trim()) continue
    let message
    try {
      message = JSON.parse(line)
    } catch {
      log('dropped a non-JSON stdin line')
      send({ id: null, error: { code: -32700, message: 'parse error' } })
      continue
    }
    handle(message)
  }
})
process.stdin.on('end', () => shutdown(0))
process.on('SIGTERM', () => shutdown(0))
process.on('SIGINT', () => shutdown(0))
process.on('uncaughtException', (err) => {
  log(`uncaught: ${err instanceof Error ? err.stack ?? err.message : String(err)}`)
  shutdown(1)
})
process.on('unhandledRejection', (reason) => {
  log(`unhandled rejection: ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}`)
  shutdown(1)
})
