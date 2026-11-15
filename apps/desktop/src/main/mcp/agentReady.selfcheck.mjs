#!/usr/bin/env node
/**
 * apps/desktop/src/main/mcp/agentReady.selfcheck.mjs — run from the repo root:
 *
 *   node --import tsx apps/desktop/src/main/mcp/agentReady.selfcheck.mjs
 *
 * Goal under test: a CONFIGURED MCP tool is connected into the shared
 * `tools/registry` BEFORE either agent seat snapshots its tool list, and a later
 * `mcp:save` / `mcp:refresh` is visible to the NEXT run (disabled/deleted tools
 * gone), while a wedged server can never block a run past the readiness budget.
 *
 * Real everywhere it matters — no source-text assertions:
 *   · a real `<dataRoot>/agent/mcp.json` on a temp filesystem;
 *   · real stdio MCP server children (`node` speaking newline-delimited
 *     JSON-RPC), including a SLOW one (initialize delayed), a FAILING one
 *     (missing executable) and a HUNG one (initialize never answers);
 *   · the real `mcp/runtime` (`startMcpRuntime` / `whenMcpReady` /
 *     `saveMcpServers` / `refreshMcpServers` / `mcpRuntimeInfo`) and `mcp/host`;
 *   · the real tool registry (`tools/registry`);
 *   · the INPROC snapshot taken the way the product takes it: a real pi
 *     `DefaultResourceLoader` built with `extensionFactories: [fatiaoToolsExtension]`,
 *     `await reload()`, then `getExtensions().extensions[].tools` — the exact
 *     factory list + registration path `createAgentSession` in
 *     `agent/piSession.ts` uses;
 *   · the SANDBOX snapshot taken with the exact calls `workerHost.buildStart()`
 *     makes per tool (`listBridgedToolNames()` → `fromApiToolName()` →
 *     `getTool()` → `parametersForRegistry()`), i.e. the address the worker's
 *     tool list is built from;
 *   · both name directions: `fromApiToolName` / `toApiToolName` round-trip, and a
 *     real `tools/call` through the registry, so "registered" is never claimed
 *     without a live answer from the server.
 *
 * Only `electron` is stubbed (side-effect-free module, as in
 * `runtime.selfcheck.mjs`) — `agent/piSession.ts` is imported for its exported
 * decision helpers and its module graph reaches `electron` through
 * `settings/store`.
 *
 * The last two sections close the "does the dispatch actually wait?" gap:
 *   · RUN DISPATCH — a real `runAgentGoal`, i.e. the product's own
 *     `executeGoal` → seat dispatch → `runPiGoal`, against a local
 *     OpenAI-compatible SSE server registered as a custom provider (no
 *     credentials, no network). The assertion is the MODEL-FACING tool list in
 *     the HTTP request body, which is the real end of the snapshot chain; the
 *     same section re-runs on the SAME session after a same-name schema change
 *     to prove the resident session is rebuilt.
 *   · WIRING — a structural source guard (explicitly labelled structural, not
 *     E2E) pinning `await whenMcpReady()` between `beginAskUserRunContext()` and
 *     the seat dispatch in `agentIpc.ts`, so deleting the await fails even in a
 *     checkout where the dispatch section cannot run.
 */

import { registerHooks } from 'node:module'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { z } from 'zod'

const HERE = dirname(fileURLToPath(import.meta.url))
const DESKTOP_ROOT = resolve(HERE, '..', '..', '..') // apps/desktop
const SOURCE_TREE_URL = pathToFileURL(join(DESKTOP_ROOT, 'src')).href

// ── verdict plumbing ──

let failed = 0
function check(name, cond, detail) {
  if (cond) {
    console.log(`PASS  ${name}`)
  } else {
    failed++
    console.log(`FAIL  ${name}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`)
  }
}
function section(title) {
  console.log(`\n# ${title}`)
}
const delay = (ms) => new Promise((r) => setTimeout(r, ms))

// The background boot sync must never surface as an unhandled rejection, and a
// readiness wait must never reject into a run.
const unhandled = []
process.on('unhandledRejection', (reason) => {
  unhandled.push(reason instanceof Error ? reason.message : String(reason))
})

// ── electron stub (side-effect free) ──

const RUN_DIR = await mkdtemp(join(tmpdir(), 'fatiao-mcp-agentready-'))
const STUB_DIR = join(RUN_DIR, 'stub')
await mkdir(STUB_DIR, { recursive: true })
const ELECTRON_STUB = join(STUB_DIR, 'electron.mjs')
await writeFile(
  ELECTRON_STUB,
  [
    'export const ipcMain = { handle() {}, removeHandler() {}, on() {} }',
    'export class BrowserWindow { static getAllWindows() { return [] } }',
    `export const app = { getPath: () => ${JSON.stringify(RUN_DIR)}, getName: () => "fatiao-agentready", isPackaged: false, getAppPath: () => ${JSON.stringify(RUN_DIR)}, on() {}, whenReady: async () => {} }`,
    'export const dialog = {}',
    'export const shell = { openExternal() {} }',
    'export const nativeTheme = { on() {}, shouldUseDarkColors: false }',
    'export default { ipcMain, BrowserWindow, app, dialog, shell, nativeTheme }',
    '',
  ].join('\n'),
  'utf8',
)
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: pathToFileURL(ELECTRON_STUB).href, shortCircuit: true }
    // `main/**` imports are extensionless; tsx handles that, but the explicit
    // append keeps this working under plain `node` type stripping too.
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier) &&
      typeof context.parentURL === 'string' &&
      context.parentURL.startsWith(SOURCE_TREE_URL + '/')
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

// ── real modules under test ──

const runtime = await import('../mcp/runtime.ts')
const registry = await import('../tools/registry.ts')
const { fatiaoToolsExtension, fromApiToolName, toApiToolName, listBridgedToolNames } = await import(
  '../agent/piTools.ts'
)
const { parametersForRegistry } = await import('../agent/toolTypebox.ts')
const { mcpToolsetSignature, mcpToolsetNeedsRebuild } = await import('../agent/piSession.ts')
const { DefaultResourceLoader } = await import('@earendil-works/pi-coding-agent')

// ── stdio MCP fixture: a real server child ──
//
// argv: <log> <toolsJson> <initializeDelayMs>
// One line per request is appended to <log>, so this gate can prove which child
// belongs to which entry and that a disabled entry never spawned.

const STDIO_FIXTURE = String.raw`
import fs from "node:fs"

const LOG = process.argv[2]
const TOOLS = JSON.parse(process.argv[3] ?? "[]")
const INIT_DELAY = Number(process.argv[4] ?? 0)

const send = (message) => process.stdout.write(JSON.stringify(message) + "\n")
const note = (line) => {
  try { fs.appendFileSync(LOG, line + "\n") } catch {}
}
note("start " + process.pid)

function handle(message) {
  const { id, method, params } = message
  switch (method) {
    case "initialize":
      note("initialize")
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion ?? "2025-11-25",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "agentready-stdio", version: "0.0.1" },
        },
      }
    case "ping":
      return { jsonrpc: "2.0", id, result: {} }
    case "tools/list":
      note("tools/list")
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: TOOLS.map((spec) => {
            const tool = typeof spec === "string" ? { name: spec } : spec
            return {
              name: tool.name,
              description: tool.description ?? tool.name + " tool",
              inputSchema:
                tool.inputSchema ?? { type: "object", properties: { message: { type: "string" } } },
            }
          }),
        },
      }
    case "tools/call": {
      const called = String(params?.name)
      const arg = params?.arguments?.message
      note("call " + called)
      return {
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "stdio:" + called + ":" + String(arg ?? "") }] },
      }
    }
    default:
      if (id === undefined) return undefined
      return { jsonrpc: "2.0", id, error: { code: -32601, message: "unknown method " + String(method) } }
  }
}

let buffer = ""
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (!line) continue
    let message
    try {
      message = JSON.parse(line)
    } catch {
      continue
    }
    if (message.id === undefined) continue
    const reply = handle(message)
    if (reply === undefined) continue
    // A slow initialize is how "readiness is real, but bounded" is measured.
    if (INIT_DELAY > 0 && message.method === "initialize") {
      setTimeout(() => send(reply), INIT_DELAY)
    } else {
      send(reply)
    }
  }
})
process.stdin.on("end", () => process.exit(0))
process.on("SIGTERM", () => process.exit(0))
`

const fixturePath = join(RUN_DIR, 'stdio-fixture.mjs')
await writeFile(fixturePath, STDIO_FIXTURE, 'utf8')

// ── run roots + config helpers ──

const ROOT_MAIN = join(RUN_DIR, 'profile-main')
const ROOT_EMPTY = join(RUN_DIR, 'profile-unconfigured')
const configPath = (root) => join(root, 'agent', 'mcp.json')

async function writeConfig(root, servers) {
  await mkdir(join(root, 'agent'), { recursive: true })
  await writeFile(configPath(root), `${JSON.stringify({ version: 1, servers }, null, 2)}\n`, 'utf8')
}

function stdioEntry(id, name, tools, log, options = {}) {
  return {
    id,
    name,
    enabled: options.enabled ?? true,
    transport: 'stdio',
    command: process.execPath,
    args: [fixturePath, log, JSON.stringify(tools), String(options.initDelayMs ?? 0)],
  }
}

const logSlow = join(RUN_DIR, 'server-slow.log')
const logFast = join(RUN_DIR, 'server-fast.log')
const logExtra = join(RUN_DIR, 'server-extra.log')
const logHung = join(RUN_DIR, 'server-hung.log')

// The tool name the desktop shows for a plain (non-MCP) tool — registered here
// to prove the bridge snapshot still carries ordinary registry tools, i.e. the
// MCP path did not replace or filter anything.
const PLAIN_TOOL = 'agentready.plain'
registry.register({
  name: PLAIN_TOOL,
  description: 'agent-ready selfcheck plain tool',
  schema: z.object({ text: z.string().optional() }),
  fn: async () => ({ ok: true, value: 'plain' }),
})

// ── the two real snapshots ──

/**
 * INPROC: the exact registration path `createAgentSession` drives in
 * `agent/piSession.ts` — a real pi `DefaultResourceLoader` over the real
 * `fatiaoToolsExtension` factory, which reads `listToolDefs()` and calls
 * `pi.registerTool`.
 */
async function inprocSnapshot(dataRoot) {
  const agentDir = join(dataRoot, 'agent')
  await mkdir(agentDir, { recursive: true })
  const loader = new DefaultResourceLoader({
    cwd: dataRoot,
    agentDir,
    extensionFactories: [fatiaoToolsExtension],
    noExtensions: true,
    noSkills: true,
    noContextFiles: true,
    noPromptTemplates: true,
    noThemes: true,
  })
  await loader.reload()
  const loaded = loader.getExtensions()
  const entries = loaded.extensions.flatMap((ext) => [...ext.tools.entries()])
  const tools = entries.map(([name]) => name)
  // What `pi.registerTool` actually carried — the description the model sees.
  const descriptions = Object.fromEntries(entries.map(([name, tool]) => [name, tool?.description ?? '']))
  return { tools, descriptions, errors: loaded.errors, agentDir }
}

/**
 * SANDBOX: the exact per-tool calls `workerHost.buildStart()` makes to build the
 * list it ships to the worker (`listBridgedToolNames` → `fromApiToolName` →
 * `getTool` / `parametersForRegistry`).
 */
function sandboxSnapshot() {
  const rows = []
  for (const apiName of listBridgedToolNames()) {
    const reg = fromApiToolName(apiName)
    const def = registry.getTool(reg)
    let params
    let paramsError
    try {
      params = parametersForRegistry(reg)
    } catch (error) {
      paramsError = error instanceof Error ? error.message : String(error)
    }
    rows.push({ apiName, reg, def, params, paramsError })
  }
  return rows
}

const mcpNamesOf = (names) => names.filter((name) => name.startsWith('mcp__')).sort()

/** The MCP tool names the agent may call right now (same filter the signature uses). */
const mcpNamesNow = () => mcpNamesOf(listBridgedToolNames())

// pi's `defineTool` is preloaded asynchronously by `agent/piTools.ts`; the
// product guarantees it landed by the time a factory runs (`createRunModelRuntime`
// awaited the same module). Same wait here, done by probing the real factory.
async function awaitPiBridge() {
  for (let i = 0; i < 200; i++) {
    try {
      fatiaoToolsExtension({ registerTool() {} })
      return
    } catch (error) {
      if (!/pi-coding-agent not loaded yet/.test(String(error?.message ?? error))) throw error
      await delay(25)
    }
  }
  throw new Error('pi defineTool never loaded')
}
await awaitPiBridge()

// Every readiness wait goes through here: it must resolve (never reject) and the
// caller gets both the verdict and how long it cost.
const readyCalls = []
async function ready(timeoutMs) {
  const started = Date.now()
  try {
    const value = timeoutMs === undefined ? await runtime.whenMcpReady() : await runtime.whenMcpReady(timeoutMs)
    const elapsed = Date.now() - started
    readyCalls.push({ timeoutMs, value, elapsed, threw: false })
    return { value, elapsed, threw: false }
  } catch (error) {
    const elapsed = Date.now() - started
    readyCalls.push({ timeoutMs, elapsed, threw: true, message: String(error?.message ?? error) })
    return { value: undefined, elapsed, threw: true }
  }
}

const statusOf = (snapshot, id) => snapshot.status.find((row) => row.id === id)

// ─────────────────────────────────────────────────────────────────────────────
// 1. the exported contract of the seam
// ─────────────────────────────────────────────────────────────────────────────

section('readiness seam contract')
check('whenMcpReady is exported', typeof runtime.whenMcpReady === 'function')
check('startMcpRuntime is exported', typeof runtime.startMcpRuntime === 'function')
check('the default budget is the documented 15s', runtime.MCP_READY_TIMEOUT_MS === 15_000, runtime.MCP_READY_TIMEOUT_MS)
check('no runtime yet ⇒ ready is immediate, not an error', (await ready()).value === true && (await ready()).elapsed < 200)

// ─────────────────────────────────────────────────────────────────────────────
// 2. slow server: boot does not block, readiness is real, snapshot is not stale
// ─────────────────────────────────────────────────────────────────────────────

section('slow server: startMcpRuntime returns first; the tool appears only after readiness')
await runtime.shutdownMcpRuntime()
await writeConfig(ROOT_MAIN, [
  stdioEntry('slow-a', 'slow', ['echo', 'slow'], logSlow, { initDelayMs: 2000 }),
])

const bootStart = Date.now()
runtime.startMcpRuntime(ROOT_MAIN)
const bootReturnMs = Date.now() - bootStart
check('startMcpRuntime returned while the server was still initializing', bootReturnMs < 250, bootReturnMs)

const early = await ready(60)
check('a bounded ready-wait reports not-ready instead of hanging', early.value === false, early)
check('  …and it returned inside its budget', early.elapsed < 1000, early.elapsed)

// The hazard the fix removes: a snapshot taken NOW is genuinely stale — the real
// registration path cannot see a server that has not answered yet.
const staleInproc = await inprocSnapshot(ROOT_MAIN)
check(
  'a pre-readiness inproc snapshot does NOT contain the slow server tool',
  !staleInproc.tools.includes('mcp__slow__echo'),
  mcpNamesOf(staleInproc.tools),
)
check(
  'a pre-readiness sandbox snapshot does NOT contain the slow server tool',
  !sandboxSnapshot().some((row) => row.apiName === 'mcp__slow__echo'),
)

const waited = await ready(30_000)
check('the same wait completes once the server answers', waited.value === true, waited)
check('  …and it really waited for the delayed initialize', waited.elapsed >= 1_000, waited.elapsed)
check('the slow server is connected in the runtime status', statusOf(await runtime.listMcpServers(ROOT_MAIN), 'slow-a')?.state === 'connected')

const readyInproc = await inprocSnapshot(ROOT_MAIN)
check('the loader path reported no extension errors', readyInproc.errors.length === 0, readyInproc.errors.length)
check(
  'a post-readiness inproc snapshot DOES contain the slow server tool',
  readyInproc.tools.includes('mcp__slow__echo'),
  mcpNamesOf(readyInproc.tools),
)
check('the pre-readiness snapshot is still stale (not retroactively usable)', !staleInproc.tools.includes('mcp__slow__echo'))
check('ordinary registry tools still reach the same snapshot', readyInproc.tools.includes('agentready_plain'), readyInproc.tools)

// ─────────────────────────────────────────────────────────────────────────────
// 3. sandbox address: the same tool, same params, name round-trip
// ─────────────────────────────────────────────────────────────────────────────

section('sandbox build address: name reverse-mapping + parameters')
const sandboxRows = sandboxSnapshot()
const echoRow = sandboxRows.find((row) => row.apiName === 'mcp__slow__echo')
check('the worker tool list carries the MCP tool', echoRow !== undefined)
check('reverse-mapping is the identity for mcp__ names', echoRow?.reg === 'mcp__slow__echo', echoRow?.reg)
check('the registry holds a real ToolDef for it', typeof echoRow?.def?.fn === 'function', echoRow?.def?.name)
check('parametersForRegistry resolved a schema', echoRow?.paramsError === undefined && typeof echoRow?.params?.type === 'string', echoRow?.paramsError ?? echoRow?.params?.type)
check('that schema is the fixture tool schema', echoRow?.params?.properties?.message?.type === 'string', echoRow?.params?.properties)
check('toApiToolName round-trips back to the tool name', toApiToolName(fromApiToolName('mcp__slow__echo')) === 'mcp__slow__echo')
check('no sandbox row is missing its parameters', sandboxRows.every((row) => row.paramsError === undefined && row.def !== undefined))

// ─────────────────────────────────────────────────────────────────────────────
// 4. the tool is not just registered — the server really answers
// ─────────────────────────────────────────────────────────────────────────────

section('a registered MCP tool answers through the real registry')
const call = await registry.invokeTool('mcp__slow__echo', { message: 'hi' })
check('the call succeeded', call.ok === true, call)
check('the answer came from the fixture server', String(call.value ?? '').includes('stdio:echo:hi'), call.value)

// ─────────────────────────────────────────────────────────────────────────────
// 5. later save: the NEXT run sees the new list
// ─────────────────────────────────────────────────────────────────────────────

section('mcp:save adds a server — the next snapshot has it, the old one must not')
const sigBeforeSave = mcpToolsetSignature()
const beforeSaveNames = mcpNamesNow()
const saved = await runtime.saveMcpServers(ROOT_MAIN, [
  stdioEntry('slow-a', 'slow', ['echo', 'slow'], logSlow),
  stdioEntry('fast-b', 'fast', ['ping'], logFast),
])
check('both servers are listed as connected after save', statusOf(saved, 'slow-a')?.state === 'connected' && statusOf(saved, 'fast-b')?.state === 'connected', saved.status)

const afterAddInproc = await inprocSnapshot(ROOT_MAIN)
check('the new server tool reaches a fresh inproc snapshot', afterAddInproc.tools.includes('mcp__fast__ping'), mcpNamesOf(afterAddInproc.tools))
check('the old snapshot stays stale (never claimed usable)', !readyInproc.tools.includes('mcp__fast__ping'))
const sigAfterAdd = mcpToolsetSignature()
check('the toolset signature changed', sigAfterAdd !== sigBeforeSave, { sigBeforeSave, sigAfterAdd })
check(
  'the signature covers every bridged MCP tool',
  mcpNamesOf(afterAddInproc.tools).every((name) => sigAfterAdd.includes(JSON.stringify(name))) &&
    mcpNamesOf(afterAddInproc.tools).length === 2,
  { sigAfterAdd, names: mcpNamesOf(afterAddInproc.tools) },
)
check(
  'the live signature matches the live bridged list',
  mcpToolsetSignature(mcpNamesNow()) === sigAfterAdd,
  { live: mcpToolsetSignature(mcpNamesNow()), sigAfterAdd },
)
check(
  'the run-site call (this run\'s bridged list) equals the live signature',
  mcpToolsetSignature(listBridgedToolNames()) === sigAfterAdd,
  { fromList: mcpToolsetSignature(listBridgedToolNames()), sigAfterAdd },
)
check(
  'a non-MCP tool never enters the MCP signature',
  !mcpToolsetSignature([PLAIN_TOOL]).includes(PLAIN_TOOL) &&
    mcpToolsetSignature([PLAIN_TOOL]) === mcpToolsetSignature([]),
  mcpToolsetSignature([PLAIN_TOOL]),
)
check(
  'the signature is order-stable for the same set',
  mcpToolsetSignature(['mcp__fast__ping', 'mcp__slow__echo']) ===
    mcpToolsetSignature(['mcp__slow__echo', 'mcp__fast__ping']) &&
    mcpToolsetSignature(['mcp__fast__ping', 'mcp__slow__echo']) === sigAfterAdd,
  { a: mcpToolsetSignature(['mcp__fast__ping', 'mcp__slow__echo']), sigAfterAdd },
)

section('resident-session rebuild decision (agent/piSession)')
check('a cached session built with the old set rebuilds', mcpToolsetNeedsRebuild(sigBeforeSave, sigAfterAdd) === true)
check('an unchanged set reuses the resident session', mcpToolsetNeedsRebuild(sigAfterAdd, sigAfterAdd) === false)
check('an unrecorded set rebuilds rather than trusting it', mcpToolsetNeedsRebuild(undefined, sigAfterAdd) === true)
check(
  '  …and production records the exact signature it compares',
  beforeSaveNames.length === 1 && sigBeforeSave === mcpToolsetSignature(beforeSaveNames),
  { beforeSaveNames, sigBeforeSave },
)
check('a removed set rebuilds too', mcpToolsetNeedsRebuild(sigAfterAdd, mcpToolsetSignature([])) === true)

section('mcp:refresh re-reads the file — an external edit reaches the next snapshot')
await writeConfig(ROOT_MAIN, [
  stdioEntry('slow-a', 'slow', ['echo', 'slow'], logSlow),
  stdioEntry('fast-b', 'fast', ['ping'], logFast),
  stdioEntry('extra-c', 'extra', ['gamma'], logExtra),
])
const refreshed = await runtime.refreshMcpServers(ROOT_MAIN)
check('refresh connected the hand-edited server', statusOf(refreshed, 'extra-c')?.state === 'connected', refreshed.status)
const afterRefreshInproc = await inprocSnapshot(ROOT_MAIN)
check('the refreshed server tool reaches the next snapshot', afterRefreshInproc.tools.includes('mcp__extra__gamma'), mcpNamesOf(afterRefreshInproc.tools))
const sigAfterRefresh = mcpToolsetSignature()
check('the signature tracks the refresh', sigAfterRefresh !== sigAfterAdd && mcpToolsetNeedsRebuild(sigAfterAdd, sigAfterRefresh) === true, { sigAfterAdd, sigAfterRefresh })

// ─────────────────────────────────────────────────────────────────────────────
// 5b. a server changes ONE tool in place: same name, new schema + description
//
// The case a name-only fingerprint misses: the registry entry is replaced, so
// `clearParametersCache()` refreshes the schema — but a resident pi session that
// already registered the OLD schema keeps sending it to the model unless the
// rebuild decision looks past the tool names.
// ─────────────────────────────────────────────────────────────────────────────

section('same-name schema contract: the signature must cover schema + description')
const echoBefore = {
  description: registry.getTool('mcp__slow__echo')?.description,
  parameters: parametersForRegistry('mcp__slow__echo'),
}
check('the tool is registered under its name', registry.isRegistered('mcp__slow__echo') === true)
check(
  '  …with the schema the server declared (v1: message)',
  JSON.stringify(echoBefore.parameters).includes('message'),
  echoBefore.parameters,
)
const sigBeforeShape = mcpToolsetSignature()
const reshapedTools = [
  {
    name: 'echo',
    description: 'echo v2 — takes text',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' }, loud: { type: 'boolean' } },
    },
  },
  'slow',
]
const reshapedEntry = stdioEntry('slow-a', 'slow', reshapedTools, logSlow)
const reshaped = await runtime.saveMcpServers(ROOT_MAIN, [
  reshapedEntry,
  stdioEntry('fast-b', 'fast', ['ping'], logFast),
  stdioEntry('extra-c', 'extra', ['gamma'], logExtra),
])
check('the re-configured server connected', statusOf(reshaped, 'slow-a')?.state === 'connected', reshaped.status)
check('the tool kept its name — nothing was renamed', registry.isRegistered('mcp__slow__echo') === true)
const echoAfter = {
  description: registry.getTool('mcp__slow__echo')?.description,
  parameters: parametersForRegistry('mcp__slow__echo'),
}
check(
  'the model-facing schema is the new one (v2: text + loud)',
  JSON.stringify(echoAfter.parameters).includes('text') &&
    JSON.stringify(echoAfter.parameters).includes('loud') &&
    !JSON.stringify(echoAfter.parameters).includes('message'),
  echoAfter.parameters,
)
check(
  'the model-facing description changed too',
  echoAfter.description !== echoBefore.description && /v2/.test(String(echoAfter.description)),
  { before: echoBefore.description, after: echoAfter.description },
)
const sigAfterShape = mcpToolsetSignature()
check('a same-name change moves the toolset signature', sigAfterShape !== sigBeforeShape, {
  sigBeforeShape,
  sigAfterShape,
})
check(
  '  …so the resident session rebuilds on the next run',
  mcpToolsetNeedsRebuild(sigBeforeShape, sigAfterShape) === true,
)
const shapeInproc = await inprocSnapshot(ROOT_MAIN)
check(
  '  …and a fresh inproc snapshot registers the new description',
  shapeInproc.descriptions['mcp__slow__echo'] === echoAfter.description,
  shapeInproc.descriptions['mcp__slow__echo'],
)
const shapeSandbox = sandboxSnapshot().find((row) => row.apiName === 'mcp__slow__echo')
check(
  '  …and the sandbox build ships the new schema',
  JSON.stringify(shapeSandbox?.params ?? {}).includes('text'),
  shapeSandbox?.params,
)
check(
  'an unchanged description/schema does not move the signature (no churn)',
  mcpToolsetSignature() === sigAfterShape,
)
const reshapedAgain = await runtime.saveMcpServers(ROOT_MAIN, [
  reshapedEntry,
  stdioEntry('fast-b', 'fast', ['ping'], logFast),
  stdioEntry('extra-c', 'extra', ['gamma'], logExtra),
])
check('re-saving identical defs keeps the server connected', statusOf(reshapedAgain, 'slow-a')?.state === 'connected')
const sigAfterReSave = mcpToolsetSignature()
check('re-saving identical defs leaves the signature alone', sigAfterReSave === sigAfterShape, {
  sigAfterShape,
  sigAfterReSave,
})
check(
  '  …so an identical re-save forces no rebuild',
  mcpToolsetNeedsRebuild(sigAfterShape, sigAfterReSave) === false,
)

// ─────────────────────────────────────────────────────────────────────────────
// 6. disabling a server: its tools are GONE, not just unlisted
// ─────────────────────────────────────────────────────────────────────────────

section('disabling a server removes its tools from the registry and both snapshots')
const disabled = await runtime.saveMcpServers(ROOT_MAIN, [
  stdioEntry('slow-a', 'slow', ['echo', 'slow'], logSlow),
  stdioEntry('fast-b', 'fast', ['ping'], logFast, { enabled: false }),
  stdioEntry('extra-c', 'extra', ['gamma'], logExtra),
])
check('the disabled row is reported as disabled', statusOf(disabled, 'fast-b')?.state === 'disabled', disabled.status)
check('the disabled server tool is unregistered', registry.isRegistered('mcp__fast__ping') === false)
check('the disabled tool is gone from the worker tool list', !listBridgedToolNames().includes('mcp__fast__ping'))
const afterDisableInproc = await inprocSnapshot(ROOT_MAIN)
check('the disabled tool is gone from a fresh inproc snapshot', !afterDisableInproc.tools.includes('mcp__fast__ping'), mcpNamesOf(afterDisableInproc.tools))
check('the disabled tool is gone from the sandbox snapshot', !sandboxSnapshot().some((row) => row.apiName === 'mcp__fast__ping'))
const sigAfterDisable = mcpToolsetSignature()
check('the toolset signature drops the disabled tool', sigAfterDisable !== sigAfterRefresh && !sigAfterDisable.includes('mcp__fast__ping'), sigAfterDisable)
check('the resident session is told to rebuild for the disabled tool', mcpToolsetNeedsRebuild(sigAfterRefresh, sigAfterDisable) === true)
check('the still-enabled servers keep their tools', afterDisableInproc.tools.includes('mcp__slow__echo') && afterDisableInproc.tools.includes('mcp__extra__gamma'), mcpNamesOf(afterDisableInproc.tools))
check('the surviving tools still answer', (await registry.invokeTool('mcp__extra__gamma', { message: 'again' })).ok === true)

// ─────────────────────────────────────────────────────────────────────────────
// 7. a FAILING server: readiness settles, the run is not blocked, no tools
// ─────────────────────────────────────────────────────────────────────────────

section('a server that cannot start: readiness settles instead of hanging')
await runtime.shutdownMcpRuntime()
await writeConfig(ROOT_MAIN, [
  {
    id: 'broken-a',
    name: 'broken',
    enabled: true,
    transport: 'stdio',
    command: join(RUN_DIR, 'definitely-not-a-real-binary'),
    args: [],
  },
])
runtime.startMcpRuntime(ROOT_MAIN)
const broken = await ready(15_000)
check('the readiness wait resolved (never rejects)', broken.threw === false && broken.value === true, broken)
check('  …and it did not burn the whole budget waiting', broken.elapsed < 10_000, broken.elapsed)
const brokenList = await runtime.listMcpServers(ROOT_MAIN)
check('the failing server is reported as an error row', statusOf(brokenList, 'broken-a')?.state === 'error', brokenList.status)
check('the failing server registered no tools', listBridgedToolNames().every((name) => !name.startsWith('mcp__broken__')), listBridgedToolNames().filter((n) => n.startsWith('mcp__')))
check('a snapshot still works with a failing server configured', (await inprocSnapshot(ROOT_MAIN)).errors.length === 0)

// ─────────────────────────────────────────────────────────────────────────────
// 8. a HUNG server: the run-start wait is bounded, quit stays bounded
// ─────────────────────────────────────────────────────────────────────────────

section('a server that never answers: the wait is bounded by the caller budget')
await runtime.shutdownMcpRuntime()
await writeConfig(ROOT_MAIN, [stdioEntry('hung-a', 'hung', ['never'], logHung, { initDelayMs: 120_000 })])
runtime.startMcpRuntime(ROOT_MAIN)
const bounded = await ready(300)
check('a bounded wait returns not-ready for a wedged server', bounded.value === false && bounded.threw === false, bounded)
check('  …inside the caller budget (a run can never hang here)', bounded.elapsed < 1_500, bounded.elapsed)
const quitStart = Date.now()
const quitOk = await runtime.shutdownMcpRuntime({ timeoutMs: 5_000 }).then(() => true).catch(() => false)
check('quit closes a wedged host inside its own budget', quitOk === true && Date.now() - quitStart < 6_000, Date.now() - quitStart)
check('after quit the ready seam is immediately true', (await ready()).value === true)

// ─────────────────────────────────────────────────────────────────────────────
// 9. no config at all: no extra run-start delay
// ─────────────────────────────────────────────────────────────────────────────

section('no MCP config: readiness costs nothing')
await mkdir(join(ROOT_EMPTY, 'agent'), { recursive: true })
runtime.startMcpRuntime(ROOT_EMPTY)
const empty = await ready()
check('an unconfigured profile is ready immediately', empty.value === true && empty.threw === false, empty)
check('  …with no measurable delay', empty.elapsed < 300, empty.elapsed)
const emptyAgain = await ready()
check('a second run on the same settled runtime pays nothing', emptyAgain.value === true && emptyAgain.elapsed < 100, emptyAgain.elapsed)
check('the runtime reports an empty server list', runtime.mcpRuntimeInfo()?.serverCount === 0, runtime.mcpRuntimeInfo())
check(
  'no MCP tool is claimed when nothing is configured',
  mcpToolsetSignature() === '[]' && mcpNamesNow().length === 0,
  mcpToolsetSignature(),
)
check('the plain registry tool still bridges with no MCP config', (await inprocSnapshot(ROOT_EMPTY)).tools.includes('agentready_plain'))

// ─────────────────────────────────────────────────────────────────────────────
// 10. teardown + whole-run invariants
// ─────────────────────────────────────────────────────────────────────────────

section('teardown')
await runtime.shutdownMcpRuntime()
check('every readiness call resolved without throwing', readyCalls.every((c) => c.threw === false), readyCalls.filter((c) => c.threw))
check('the bounded waits really returned not-ready at least once', readyCalls.some((c) => c.value === false))
check('no unhandled rejections for the whole run', unhandled.length === 0, unhandled)

await rm(RUN_DIR, { recursive: true, force: true })

console.log(`\n${failed === 0 ? 'OK' : 'FAILED'} — ${failed} failure(s)`)
process.exit(failed === 0 ? 0 : 1)