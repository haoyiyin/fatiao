#!/usr/bin/env node
/**
 * web/mcpServer.mjs — the web pack's PRIVATE stdio MCP server.
 *
 * Transport: JSON-RPC 2.0 over stdin/stdout, one JSON object per line — the
 * standard MCP stdio framing. This is the real protocol, not a relabelled
 * custom RPC: it answers `initialize`, `tools/list` and `tools/call`, tolerates
 * the `notifications/initialized` handshake, honours `notifications/cancelled`,
 * and speaks MCP's result shape (`content[]` + optional `structuredContent` +
 * `isError`).
 *
 * It exists so all real network execution happens OUT of the host main process.
 * This process owns webCore.mjs (SSRF guard, HTTPS-only, redirect re-validation,
 * cookie jar, HTML→Markdown, the three search engines). The only thing it cannot
 * do is drive an Electron BrowserWindow, so the hidden-browser fallback is a
 * narrow server→client request (`internal/browser_render`) that the adapter in
 * backend.js answers. That is the sole host-only escape hatch, not a generic
 * trampoline: the child never asks the host to run a tool.
 *
 * Environment (least privilege — the adapter passes exactly these, never the
 * host's whole env and never provider credentials):
 *   FATIAO_DATA_ROOT                  ui-locale lookup root (locale copy)
 *   FATIAO_UI_LOCALE                  locale fallback
 *   FATIAO_WEB_MODULE_ROOT            dir to resolve linkedom/turndown/readability
 *   FATIAO_WEB_CALL_TIMEOUT_MS        per tools/call deadline (default 120000)
 *   FATIAO_WEB_TEST_ALLOW_LOOPBACK=1  TEST ONLY: allow 127.0.0.1/::1 targets
 *   FATIAO_WEB_TEST_SEARCH_ORIGINS    TEST ONLY: JSON {ddg,bing,mojeek} origins
 *
 * Run directly: node apps/desktop/resources/plugins/web/mcpServer.mjs
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { TOOL_DEFINITIONS, executeFetch, executeSearch } from './webCore.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const PROTOCOL_VERSION = '2025-06-18'
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05'])
// One version, two places: plugin.json is the installed-update identity, and
// the MCP handshake reports the same string so a host can tell which child it
// is talking to without reading the pack directory.
const PACK_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(join(HERE, 'plugin.json'), 'utf8')).version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
})()
const SERVER_INFO = { name: 'fatiao-web', version: PACK_VERSION }
const DEFAULT_CALL_TIMEOUT_MS = 120_000

/** JSON-RPC error codes we use (spec: -32700..-32603 reserved). */
const RPC = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
}

// ── module port ─────────────────────────────────────────────────────────────
//
// linkedom / turndown / @mozilla/readability are host-bundled: a packaged pack
// ships no node_modules of its own, so the adapter passes the directory to
// resolve them from. Outside the host (tests) it defaults to this file's
// workspace, which resolves the repo's node_modules.
const moduleRoot = (process.env.FATIAO_WEB_MODULE_ROOT || '').trim() || join(HERE, '..', '..', '..', '..', '..')
const requireFromModuleRoot = createRequire(join(moduleRoot, 'package.json'))

/**
 * Resolve an allowed library. Allowlist, not open require: the port is meant to
 * hand over three parser libs, not to become general module access.
 */
const MODULE_ALLOWLIST = new Set(['linkedom', 'turndown', '@mozilla/readability'])
async function requireModule(id) {
  if (!MODULE_ALLOWLIST.has(id)) {
    throw new Error(`web mcp server: module '${id}' is not allowlisted`)
  }
  const resolved = requireFromModuleRoot.resolve(id)
  const mod = await import(resolved.startsWith('file:') ? resolved : 'file://' + resolved)
  return mod.default ?? mod
}

const allowLoopback = process.env.FATIAO_WEB_TEST_ALLOW_LOOPBACK === '1'
let searchOrigins
if (process.env.FATIAO_WEB_TEST_SEARCH_ORIGINS) {
  try {
    searchOrigins = JSON.parse(process.env.FATIAO_WEB_TEST_SEARCH_ORIGINS)
  } catch {
    process.stderr.write('[fatiao-web-mcp] ignoring malformed FATIAO_WEB_TEST_SEARCH_ORIGINS\n')
  }
}
const callTimeoutMs = (() => {
  const n = Number.parseInt(process.env.FATIAO_WEB_CALL_TIMEOUT_MS ?? '', 10)
  return Number.isFinite(n) && n >= 1000 ? n : DEFAULT_CALL_TIMEOUT_MS
})()

// ── stdio framing ───────────────────────────────────────────────────────────

let stdoutClosed = false
function writeMessage(msg) {
  if (stdoutClosed) return
  try {
    process.stdout.write(JSON.stringify(msg) + '\n')
  } catch {
    stdoutClosed = true
  }
}

function log(...parts) {
  // Diagnostics MUST go to stderr: stdout carries protocol frames only.
  process.stderr.write(`[fatiao-web-mcp] ${parts.join(' ')}\n`)
}

function errorResponse(id, code, message, data) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data === undefined ? {} : { data }) } }
}

function resultResponse(id, result) {
  return { jsonrpc: '2.0', id, result }
}

// ── server→client request (browser render) ──────────────────────────────────
//
// The one host-only operation. The child sends this request and waits for the
// adapter's response; it never asks the host to run a tool, and the adapter
// re-validates the URL with the same guard before opening a window.

let nextServerRequestId = 0
const pendingServerRequests = new Map()

function requestBrowserRender(params, signal) {
  return new Promise((resolve, reject) => {
    const id = `srv-${++nextServerRequestId}`
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      pendingServerRequests.delete(id)
      if (signal) signal.removeEventListener('abort', onAbort)
      fn(value)
    }
    const onAbort = () => finish(reject, { message: 'Render cancelled', fatiaoCode: 'E_FETCH_TIMEOUT' })
    if (signal) {
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    pendingServerRequests.set(id, { resolve: (v) => finish(resolve, v), reject: (e) => finish(reject, e) })
    writeMessage({ jsonrpc: '2.0', id, method: 'internal/browser_render', params })
  })
}

// ── tool dispatch ───────────────────────────────────────────────────────────

const TOOLS = new Map(TOOL_DEFINITIONS.map((t) => [t.name, t]))

/** Envelope for a failure that never reached a coded layer. */
function failure(message, fatiaoCode) {
  return { ok: false, message, fatiaoCode }
}

function validateToolArgs(def, args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return 'arguments must be an object'
  }
  const schema = def.inputSchema ?? {}
  for (const name of schema.required ?? []) {
    if (!(name in args)) return `missing required argument: ${name}`
  }
  const props = schema.properties ?? {}
  for (const [name, value] of Object.entries(args)) {
    const spec = props[name]
    if (!spec) {
      if (schema.additionalProperties === false) return `unexpected argument: ${name}`
      continue
    }
    if (spec.type === 'string' && typeof value !== 'string') return `${name} must be a string`
    if (spec.type === 'integer' && !Number.isInteger(value)) return `${name} must be an integer`
    if (typeof spec.minLength === 'number' && value.length < spec.minLength) return `${name} is too short`
    if (typeof spec.maxLength === 'number' && value.length > spec.maxLength) return `${name} is too long`
    if (typeof spec.minimum === 'number' && value < spec.minimum) return `${name} is below the minimum`
    if (typeof spec.maximum === 'number' && value > spec.maximum) return `${name} is above the maximum`
  }
  return null
}

async function runToolCall(name, args, signal) {
  const def = TOOLS.get(name)
  if (!def) return { unknown: true }
  const invalid = validateToolArgs(def, args)
  if (invalid) return { invalid }
  const deps = {
    requireModule,
    signal,
    allowLoopback,
    searchOrigins,
    renderWithBrowser: name === 'web.fetch' ? (opts) => requestBrowserRender(opts, signal) : undefined,
  }
  if (name === 'web.fetch') return { result: await executeFetch(args, deps) }
  if (name === 'web.search') return { result: await executeSearch(args, deps) }
  return { unknown: true }
}

/** Normalise an executor result into MCP's CallToolResult shape. */
function toCallToolResult(result) {
  const payload = result && typeof result === 'object' ? result : failure('tool returned no result', 'E_FETCH_NETWORK')
  const text = typeof payload.message === 'string' && payload.ok === false
    ? payload.message
    : JSON.stringify(payload.value ?? payload)
  return {
    content: [{ type: 'text', text }],
    structuredContent: payload,
    isError: payload.ok !== true,
  }
}

// ── cancellation ────────────────────────────────────────────────────────────

const inFlight = new Map() // request id → { controller, timer, cancelled }

function cancelRequest(id) {
  const entry = inFlight.get(id)
  if (!entry) return
  clearTimeout(entry.timer)
  entry.cancelled = true
  entry.controller.abort()
}

function finishRequest(id) {
  const entry = inFlight.get(id)
  if (!entry) return
  clearTimeout(entry.timer)
  inFlight.delete(id)
}

// ── method handlers ─────────────────────────────────────────────────────────

async function handleInitialize(id, params) {
  const requested = params?.protocolVersion
  const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : PROTOCOL_VERSION
  writeMessage(
    resultResponse(id, {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER_INFO,
      instructions:
        'Fatiao web pack: web.fetch (HTTPS page → Markdown) and web.search (multi-engine free search).',
    }),
  )
}

function handleToolsList(id) {
  writeMessage(
    resultResponse(id, {
      tools: TOOL_DEFINITIONS.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      })),
    }),
  )
}

async function handleToolsCall(id, params) {
  const name = params?.name
  if (typeof name !== 'string' || !name) {
    writeMessage(errorResponse(id, RPC.INVALID_PARAMS, 'tools/call requires a string `name`'))
    return
  }
  if (!TOOLS.has(name)) {
    writeMessage(errorResponse(id, RPC.INVALID_PARAMS, `unknown tool: ${name}`))
    return
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), callTimeoutMs)
  // Unref so a pending deadline can never keep the process alive after `exit`.
  timer.unref?.()
  const entry = { controller, timer, cancelled: false }
  inFlight.set(id, entry)
  let outcome
  try {
    outcome = await runToolCall(name, params?.arguments ?? {}, controller.signal)
  } catch (err) {
    outcome = { result: failure(err instanceof Error ? err.message : String(err), 'E_FETCH_NETWORK') }
  } finally {
    finishRequest(id)
  }
  if (outcome.unknown) {
    writeMessage(errorResponse(id, RPC.INVALID_PARAMS, `unknown tool: ${name}`))
    return
  }
  if (outcome.invalid) {
    writeMessage(errorResponse(id, RPC.INVALID_PARAMS, `invalid arguments for ${name}: ${outcome.invalid}`))
    return
  }
  // MCP: a cancelled request MUST NOT receive a response.
  if (entry.cancelled) {
    log('request cancelled by client:', id)
    return
  }
  if (controller.signal.aborted) {
    writeMessage(
      resultResponse(id, toCallToolResult(failure(`Tool call timed out after ${callTimeoutMs}ms`, 'E_FETCH_TIMEOUT'))),
    )
    return
  }
  writeMessage(resultResponse(id, toCallToolResult(outcome.result)))
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    writeMessage(errorResponse(null, RPC.INVALID_REQUEST, 'message must be a JSON object'))
    return
  }
  const { id, method, params } = msg
  const hasId = id !== undefined && id !== null

  // Responses to OUR requests (the browser-render round trip).
  if (method === undefined) {
    const pending = pendingServerRequests.get(id)
    if (!pending) return
    if (msg.error) pending.reject({ message: String(msg.error.message ?? 'render failed'), fatiaoCode: 'E_FETCH_NETWORK' })
    else pending.resolve(msg.result)
    return
  }

  if (typeof method !== 'string') {
    writeMessage(errorResponse(hasId ? id : null, RPC.INVALID_REQUEST, 'method must be a string'))
    return
  }

  // Notifications (no id) never get a response, per JSON-RPC.
  if (!hasId) {
    if (method === 'notifications/cancelled') {
      const target = params?.requestId
      if (target !== undefined && target !== null) cancelRequest(target)
      return
    }
    if (method === 'notifications/initialized') return
    if (method === 'exit') {
      sawExit = true
      for (const { controller } of inFlight.values()) controller.abort()
      // Flush the pipe before leaving so no response is cut in half.
      process.stdout.write('', () => process.exit(0))
      return
    }
    log('ignoring notification', method)
    return
  }

  switch (method) {
    case 'initialize':
      await handleInitialize(id, params)
      return
    case 'ping':
      writeMessage(resultResponse(id, {}))
      return
    case 'tools/list':
      handleToolsList(id)
      return
    case 'tools/call':
      await handleToolsCall(id, params)
      return
    case 'shutdown':
      writeMessage(resultResponse(id, null))
      return
    default:
      writeMessage(errorResponse(id, RPC.METHOD_NOT_FOUND, `method not found: ${method}`))
  }
}

// ── stdin loop ──────────────────────────────────────────────────────────────

let buffer = ''
const running = new Set()
let sawExit = false

process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let nl
  while ((nl = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, nl).trim()
    buffer = buffer.slice(nl + 1)
    if (!line) continue
    let msg
    try {
      msg = JSON.parse(line)
    } catch (err) {
      writeMessage(errorResponse(null, RPC.PARSE_ERROR, `parse error: ${err instanceof Error ? err.message : String(err)}`))
      continue
    }
    // Dispatch concurrently: a tools/call may run for seconds and the client
    // MUST still be able to send notifications/cancelled or ping on the same
    // pipe. Each message is independent; responses carry their own id.
    const task = handleMessage(msg)
      .catch((err) => {
        log('handler error', err instanceof Error ? err.stack ?? err.message : String(err))
      })
      .finally(() => running.delete(task))
    running.add(task)
  }
})

process.stdin.on('end', () => {
  // Client closed the pipe: drain in-flight work briefly, then leave. Never
  // linger (a wedged call must not keep the child alive after its parent).
  for (const { controller } of inFlight.values()) controller.abort()
  const deadline = setTimeout(() => process.exit(0), 1_000)
  deadline.unref?.()
  Promise.allSettled([...running]).finally(() => process.exit(0))
})

process.on('SIGTERM', () => {
  for (const { controller } of inFlight.values()) controller.abort()
  process.exit(0)
})
process.on('SIGINT', () => {
  for (const { controller } of inFlight.values()) controller.abort()
  process.exit(0)
})
// A closed stdout means the adapter is gone; nothing left to serve.
process.stdout.on('error', () => {
  stdoutClosed = true
  process.exit(0)
})
