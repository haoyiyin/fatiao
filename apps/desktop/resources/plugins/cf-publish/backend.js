// cf-publish/backend.js — the pack's host adapter.
//
// The tunnel work is NOT here. `mcp/server.mjs` is a real pack-private MCP stdio
// server that owns cloudflared: it spawns it, parses its output, decides when a
// tunnel is "running", enforces the concurrent-tunnel cap and reaps children on
// shutdown. This file only:
//
//   · starts that server as a child process and speaks MCP to it over pipes
//     (`initialize` → `notifications/initialized` → `tools/list` → `tools/call`,
//     `notifications/cancelled` on abort/timeout),
//   · keeps the names the host and the config panel already use — services
//     `setDataRoot` / `cfPublishStatus` / `cfPublishStart` / `cfPublishStop` /
//     `cfPublishOptions` and tools `publish-service` / `stop-publish` /
//     `publish-status` — as thin forwarders,
//   · reads the host-owned options file (config, not tunnel state), and
//   · disposes the child on plugin-disable/before-quit so no cloudflared is
//     orphaned with a live URL.
//
// Nothing in this file spawns cloudflared or knows what a tunnel record is. If
// the two ever disagree the server wins: there is exactly one state machine.
//
// Pure pack: plain ESM, node builtins only, no npm deps.

import { createClient } from './mcp/client.mjs'
import {
  MAX_TUNNELS,
  PACK_DIR,
  PACK_SLUG,
  normalizeTarget,
  packDataDir,
  packDir,
  readOptions as readOptionsAt,
  readyTimeoutMs,
  resolveBinary as resolveBinaryIn,
  resolveDataRoot,
} from './mcp/targets.mjs'

// Tools the host declares in tools.json. A server that does not answer all three
// is broken, and saying so here is far better than a tool that silently no-ops.
const REQUIRED_TOOLS = ['publish-service', 'stop-publish', 'publish-status']

let _dataRoot = null
let clientRef = null
/** What the live client was started with; a change means respawn. */
let clientKey = null
let verifiedTools = false

function dataRootNow() {
  return resolveDataRoot(process.env, _dataRoot)
}

/**
 * Spawn key: the child's world changes only through these. `cwd` is deliberately
 * NOT part of it — it is per-call context carried in MCP `_meta`, so a tool call
 * from a session with a different working directory can never restart the
 * server and silently kill the tunnels it is serving.
 */
function keyFor(root) {
  return JSON.stringify({
    root: root || null,
    cloudflared: process.env.CLOUDFLARED_PATH || null,
    readyMs: readyTimeoutMs(process.env),
  })
}

function callTimeoutFor(tool) {
  // A publish waits for connector registration (30s default), so its ceiling must
  // sit above that; everything else is a fast state read.
  const base = tool === 'publish-service' ? readyTimeoutMs(process.env) + 20000 : 30000
  return Math.max(base, 30000)
}

/**
 * The live MCP client, restarted when the data root / cloudflared override / ready
 * timeout changed (the host can switch profiles; the offline selfcheck swaps stubs).
 */
function getClient() {
  const root = dataRootNow()
  const key = keyFor(root)
  if (clientRef && clientKey === key) return clientRef
  if (clientRef) {
    // Fire-and-forget: the old child already lost its tunnels either way.
    void clientRef.close().catch(() => {})
  }
  clientRef = createClient({ dataRoot: root })
  clientKey = key
  verifiedTools = false
  return clientRef
}

/** Fail loudly if the server does not publish the three tools this pack declares. */
async function ensureTools(client) {
  if (verifiedTools) return
  const tools = await client.listTools()
  const names = tools.map((t) => t?.name).filter(Boolean)
  const missing = REQUIRED_TOOLS.filter((n) => !names.includes(n))
  if (missing.length) throw new Error(`cf-publish MCP server is missing tool(s): ${missing.join(', ')}`)
  verifiedTools = true
}

/** MCP `_meta` context: identity + cwd, never a forged tool argument. */
export function metaFor(ctx) {
  if (!ctx || typeof ctx !== 'object') return undefined
  const payload = {}
  if (ctx.sessionId !== undefined) payload.sessionId = ctx.sessionId ?? null
  if (ctx.runId !== undefined) payload.runId = ctx.runId ?? null
  if (ctx.seat !== undefined) payload.seat = ctx.seat
  if (ctx.cwd !== undefined) payload.cwd = ctx.cwd ?? null
  if (!Object.keys(payload).length) return undefined
  return { 'fatiao/ctx': payload }
}

/** One MCP tools/call, flattened to { text, isError, meta }. */
async function callTool(name, args = {}, ctx) {
  const client = getClient()
  await ensureTools(client)
  const result = await client.callTool(name, args, {
    signal: ctx?.signal,
    timeoutMs: callTimeoutFor(name),
    meta: metaFor(ctx),
  })
  return { ...client.textOf(result), meta: result?._meta || {} }
}

// ── operations (all through MCP) ──

/**
 * Publish one address. Resolves with the tunnel snapshot the server produced
 * (same shape the panel and the old in-process implementation had), or throws
 * with the server's message. `ctx` carries sessionId/runId/seat/cwd/signal.
 */
export async function startTunnel(args, ctx) {
  const { text, isError, meta } = await callTool('publish-service', args || {}, ctx)
  if (isError) throw new Error(text)
  return meta.tunnel
}

/** Stop one address (or all): { stopped, count, tunnels }. */
export async function stopTunnel(args, ctx) {
  const { text, isError, meta } = await callTool('stop-publish', args || {}, ctx)
  if (isError) throw new Error(text)
  return {
    stopped: meta.stopped || [],
    count: meta.count || 0,
    tunnels: meta.snapshot?.tunnels || [],
  }
}

/** The full snapshot the panel renders (tunnels, cap, options, lastTargets…). */
export async function status(ctx) {
  const { text, isError, meta } = await callTool('publish-status', {}, ctx)
  if (isError) throw new Error(text)
  return meta.snapshot
}

/** Host-owned options file. Config, not tunnel state: readable with no server. */
export function readOptions() {
  return readOptionsAt(dataRootNow())
}

export function resolveBinary(env = process.env, platform = process.platform, arch = process.arch) {
  return resolveBinaryIn(env, platform, arch)
}

/** Close the child server (which reaps every cloudflared it owns). */
export async function dispose() {
  verifiedTools = false
  const client = clientRef
  clientRef = null
  clientKey = null
  if (client) await client.close().catch(() => {})
}

// ── registration ──

export function register(bridge) {
  _dataRoot = _dataRoot || bridge?.dataRoot || null

  bridge.registerService('setDataRoot', (args) => {
    const next = args?.root || null
    if (next && next !== _dataRoot) {
      _dataRoot = next
      // A different profile means a different world: the old client is retired
      // lazily by getClient (its children die with it).
      verifiedTools = false
    }
    return dataRootNow()
  })
  bridge.registerService('cfPublishStatus', () => status())
  bridge.registerService('cfPublishStart', (args) => startTunnel(args))
  bridge.registerService('cfPublishStop', (args) => stopTunnel(args))
  bridge.registerService('cfPublishOptions', () => readOptions())

  bridge.registerTool('publish-service', async (args, ctx) => {
    try {
      const result = await callTool('publish-service', args || {}, ctx)
      return result.text
    } catch (err) {
      // The old tool answered with prose instead of throwing; keep that, so the
      // model sees a readable failure rather than a host-level tool error.
      return `发布失败：${err?.message || String(err)}`
    }
  })
  bridge.registerTool('stop-publish', async (args, ctx) => {
    const result = await callTool('stop-publish', args || {}, ctx)
    return result.text
  })
  bridge.registerTool('publish-status', async (_args, ctx) => {
    const result = await callTool('publish-status', {}, ctx)
    return result.text
  })

  bridge.onLifecycle?.((event) => {
    if (event?.type === 'before-quit' || event?.type === 'plugin-disabled') {
      void dispose().catch(() => {})
    }
  })

  // The host also disposes a pack backend by running its disposers (that is the
  // path taken on rollback and on a reload that skipped the disable event), so
  // hand it one: an MCP server whose client forgot about it keeps a public URL
  // alive. `dispose()` is idempotent, so both paths can fire.
  return () => dispose()
}

// Exposed for backend.selfcheck.mjs: pure helpers plus the paths the host layout
// promises. The tunnel state machine itself lives in mcp/engine.mjs.
export const __test = {
  MAX_TUNNELS,
  packDir: () => packDir(dataRootNow()),
  packDataDir: () => packDataDir(dataRootNow()),
  REQUIRED_TOOLS,
  metaFor,
}
export { PACK_DIR, PACK_SLUG, normalizeTarget, readyTimeoutMs }
