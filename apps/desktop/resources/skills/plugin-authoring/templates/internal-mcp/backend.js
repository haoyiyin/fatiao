// backend.js — thin adapter. The private MCP server (mcp-server.mjs) does the work.
//
// The host only ever calls `registerTool('<name>', fn)`, so the pack keeps its
// public tool contract in tools.json and pipes each handler call to a stdio MCP
// server it spawns itself:
//
//   args → tools/call(child) → { ok:true, value } | { ok:false, message }
//
// This file must stay a pipe. The moment a handler starts implementing
// behaviour instead of forwarding it, the public tool and the MCP tool diverge,
// and any other MCP client gets a different plugin than the model inside Fatiao
// does. Rejected shapes:
//
//   x tools.json tools whose handlers still call the old in-process functions
//   x the server shelling back out to `backend.js --call` for the real answer
//   x two copies of the logic kept in step by hand
//
// Legitimate pack-owned concerns that stay here: reading config.json, UI
// services, and lifecycle cleanup.

import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { McpClient, childEnv } from './mcp-client.mjs'

const PACK_DIR = dirname(fileURLToPath(import.meta.url))
const SERVER_PATH = join(PACK_DIR, 'mcp-server.mjs')
const REQUEST_TIMEOUT_MS = 30_000

let client = null

function getClient() {
  if (client && client.running) return client
  client = new McpClient({
    command: process.execPath, // the Node/Electron binary already running the host
    args: [SERVER_PATH],
    cwd: PACK_DIR,
    // Explicit allowlist. Never `...process.env`: that hands the child every
    // provider key the app holds.
    env: childEnv(),
    name: 'my-pack',
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
    closeGraceMs: 1_500,
  })
  return client
}

/** Forward one model-visible tool to the private server, preserving ctx. */
function bridged(toolName) {
  return async (args, ctx) => {
    const c = getClient()
    try {
      await c.start()
      const out = await c.callTool(toolName, normalizeArgs(args), {
        signal: ctx?.signal,
        timeoutMs: REQUEST_TIMEOUT_MS,
      })
      if (out.ok) return out
      const tail = c.stderrTail.slice(-3).join(' | ')
      return { ok: false, message: tail ? `${out.message} (${tail})` : out.message }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  }
}

/**
 * The host validates args against tools.json before they arrive, so a straight
 * pass-through is correct. A flat schema forces structured data into a JSON
 * string; if your server wants it parsed, do that HERE (never in a tool
 * implementation — that lives in mcp-server.mjs).
 */
function normalizeArgs(args) {
  return args && typeof args === 'object' ? args : {}
}

export async function register(bridge) {
  bridge.registerTool('word-count', bridged('word-count'))
  bridge.registerTool('sha256', bridged('sha256'))
  bridge.registerTool('status', async () => {
    const c = client
    if (!c?.running) return { ok: true, value: { server: 'stopped', tools: [] } }
    try {
      const tools = await c.listTools()
      return {
        ok: true,
        value: { server: 'running', pid: c.pid, protocolVersion: c.protocolVersion, tools: tools.map((t) => t.name) },
      }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  if (typeof bridge.onLifecycle === 'function') {
    bridge.onLifecycle((event) => {
      if (event.type === 'before-quit' || event.type === 'plugin-disabled') {
        const dying = client
        client = null
        void dying?.close()
      }
    })
  }
}
