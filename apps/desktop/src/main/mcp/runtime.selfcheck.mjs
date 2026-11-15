#!/usr/bin/env node
/**
 * apps/desktop/src/main/mcp/runtime.selfcheck.mjs — run from the repo root:
 *
 *   node --import tsx apps/desktop/src/main/mcp/runtime.selfcheck.mjs
 *
 * Integration selfcheck for the MCP runtime + config IPC lane. REAL everywhere
 * it matters:
 *   · a real `<dataRoot>/agent/mcp.json` on a real temp filesystem (byte-compared
 *     before/after every rejected write);
 *   · a real stdio MCP server child (`node` speaking newline-delimited JSON-RPC
 *     over OS pipes) and a real `node:http` streamable-HTTP server;
 *   · the real `tools/registry` — "disabled/deleted removes tools" is asserted on
 *     the same seam the agent uses (`registry.isRegistered`);
 *   · the real `mcp:list` / `mcp:save` / `mcp:refresh` handlers, invoked through
 *     the exact `ipcMain.handle` callbacks `registerMcpIpc` installs.
 *
 * Only `electron` is stubbed (a capture-only `ipcMain.handle`, as in
 * `pluginsIpc.staleRemove.selfcheck.mjs`): the handlers under test are the real
 * ones, and every client actually connects.
 *
 * Covered:
 *   · boot: `startMcpRuntime` returns before any server answers, the sync is
 *     background, and the first `mcp:list` reports connected/disabled + counts;
 *   · save replaces the COMPLETE list, syncs it, and a disabled entry loses its
 *     client AND its registry tools; a deleted entry does too; re-enabling
 *     reconnects with a new child;
 *   · an invalid save is refused BEFORE the disk write: the previous config
 *     stays byte-identical (bad id, duplicate id, unknown top-level key);
 *   · a corrupt / wrong-version config is surfaced as `E_MCP_CONFIG` with the
 *     store's actionable message, is never rewritten/reset, and the last-good
 *     tools keep working;
 *   · `mcp:refresh` re-reads the file (external hand-edit is picked up);
 *   · sender trust gate on all three channels (`E_UNTRUSTED_SENDER`);
 *   · quit closes exactly the children this host spawned — a bystander child
 *     started by this script survives — and forgets the singleton;
 *   · the host is scoped to the CURRENT data root: switching roots closes the
 *     old host (its tools and child go away) and serves the new one;
 *   · a corrupt config at boot never becomes an unhandled rejection;
 *   · status rows are counts only (no tool names leak into the payload).
 */

import { registerHooks } from 'node:module'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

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
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Unhandled rejections are a FAILURE mode of this lane: the boot sync runs in
// the background, so `startMcpRuntime` must swallow everything it starts.
const unhandled = []
process.on('unhandledRejection', (reason) => {
  unhandled.push(reason instanceof Error ? reason.message : String(reason))
})

// ── electron stub (capture-only) ──

const STUB_DIR = await mkdtemp(join(tmpdir(), 'fatiao-mcp-runtime-stub-'))
const ELECTRON_STUB = join(STUB_DIR, 'electron.mjs')
await writeFile(
  ELECTRON_STUB,
  [
    'globalThis.__MCP_IPC_HANDLERS__ = new Map()',
    'export const ipcMain = {',
    '  handle(channel, fn) { globalThis.__MCP_IPC_HANDLERS__.set(channel, fn) },',
    '}',
    'export class BrowserWindow {}',
    '',
  ].join('\n'),
  'utf8',
)
const ELECTRON_URL = pathToFileURL(ELECTRON_STUB).href
// Only OUR source tree gets the extension appended — a global `./x` → `./x.ts`
// rewrite would break CommonJS requires inside node_modules (cross-spawn's
// `./lib/parse`), which resolve through the same hook.
const SOURCE_TREE_URL = pathToFileURL(join(HERE, '..')).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: ELECTRON_URL, shortCircuit: true }
    // `main/**` imports are extensionless. `--import tsx` resolves those on its
    // own; plain `node` (the repo runner's retry path, and Node's own type
    // stripping) needs the extension spelled out.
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

// ── run dirs + config helpers ──

const RUN_DIR = await mkdtemp(join(tmpdir(), 'fatiao-mcp-runtime-selfcheck-'))
const ROOT_A = join(RUN_DIR, 'profile-a')
const ROOT_B = join(RUN_DIR, 'profile-b')
const configPath = (root) => join(root, 'agent', 'mcp.json')

async function writeConfig(root, servers) {
  await mkdir(join(root, 'agent'), { recursive: true })
  await writeFile(configPath(root), `${JSON.stringify({ version: 1, servers }, null, 2)}\n`, 'utf8')
}
async function readConfigBytes(root) {
  try {
    return await readFile(configPath(root))
  } catch {
    return null
  }
}
async function exists(path) {
  try {
    await readFile(path)
    return true
  } catch {
    return false
  }
}

// ── stdio fixture: a real MCP server child ──
//
// argv: <log> <toolsJson> <initializeDelayMs>
// The fixture appends `start <pid>` + one line per request, so the selfcheck can
// prove (a) which child belongs to which server, (b) that a disabled entry never
// spawned, (c) that a replaced/disabled entry's child is really gone.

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
          serverInfo: { name: "runtime-selfcheck-stdio", version: "0.0.1" },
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
          tools: TOOLS.map((name) => ({
            name,
            description: name + " tool",
            inputSchema: { type: "object", properties: { message: { type: "string" } } },
          })),
        },
      }
    case "tools/call": {
      note("call " + String(params?.name))
      return {
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "stdio:" + String(params?.name) }] },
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
    // A slow initialize is how the "boot must not block" leg is measured.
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
const logA = join(RUN_DIR, 'server-a.log')
const logB = join(RUN_DIR, 'server-b.log')
const logSlow = join(RUN_DIR, 'server-slow.log')
const logB2 = join(RUN_DIR, 'server-b2.log')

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

async function pidOf(log) {
  try {
    const text = await readFile(log, 'utf8')
    const pids = text
      .split('\n')
      .filter((line) => line.startsWith('start '))
      .map((line) => Number(line.slice(6)))
        .filter((pid) => Number.isInteger(pid) && pid > 0)
    return pids.length > 0 ? pids[pids.length - 1] : 0
  } catch {
    return 0
  }
}
function isAlive(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
async function waitDead(pid, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true
    await delay(50)
  }
  return !isAlive(pid)
}

// ── HTTP fixture: a real streamable-HTTP MCP server ──

function createHttpFixture() {
  const state = { seen: [], deletes: 0, sessionId: 'runtime-selfcheck-session' }
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      if (req.method === 'GET') {
        res.writeHead(405, { allow: 'POST, DELETE' }).end()
        return
      }
      if (req.method === 'DELETE') {
        state.deletes += 1
        state.seen.push('DELETE')
        res.writeHead(204).end()
        return
      }
      let message
      try {
        message = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        res.writeHead(400).end()
        return
      }
      state.seen.push(message.method ?? '(response)')
      let reply
      switch (message.method) {
        case 'initialize':
          reply = {
            jsonrpc: '2.0',
            id: message.id,
            result: {
              protocolVersion: message.params?.protocolVersion ?? '2025-11-25',
              capabilities: { tools: {} },
              serverInfo: { name: 'runtime-selfcheck-http', version: '0.0.1' },
            },
          }
          break
        case 'tools/list':
          reply = {
            jsonrpc: '2.0',
            id: message.id,
            result: {
              tools: [
                {
                  name: 'http_echo',
                  description: 'HTTP echo.',
                  inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
                },
              ],
            },
          }
          break
        case 'tools/call':
          reply = {
            jsonrpc: '2.0',
            id: message.id,
            result: { content: [{ type: 'text', text: 'http:' + String(message.params?.arguments?.text) }] },
          }
          break
        default:
          if (message.id === undefined) {
            res.writeHead(202).end()
            return
          }
          reply = { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'unknown method' } }
      }
      const headers = { 'content-type': 'application/json' }
      // A session id makes `close()` send a real DELETE — the assertion that the
      // exact owned HTTP client was torn down (and not somebody else's).
      if (message.method === 'initialize') headers['mcp-session-id'] = state.sessionId
      res.writeHead(200, headers).end(JSON.stringify(reply))
    })
  })
  return { server, state }
}

const httpFixture = createHttpFixture()
await new Promise((resolve) => httpFixture.server.listen(0, '127.0.0.1', resolve))
const HTTP_PORT = httpFixture.server.address().port

function httpEntry(id, name, enabled = true) {
  return { id, name, enabled, transport: 'http', url: `http://127.0.0.1:${HTTP_PORT}/mcp` }
}

// ── real modules under test ──

const registry = await import('../tools/registry.ts')
const runtime = await import('./runtime.ts')
const { registerMcpIpc } = await import('./ipc.ts')

// The handlers get the same closure shape `main/index.ts` passes.
let currentRoot = ROOT_A
const MAIN_WINDOW = { webContents: { id: 1 } }
registerMcpIpc(
  () => MAIN_WINDOW,
  () => currentRoot,
)
const TRUSTED = { sender: { id: 1 } }
const UNTRUSTED = { sender: { id: 2 } }

async function call(channel, params, event = TRUSTED) {
  const handler = globalThis.__MCP_IPC_HANDLERS__.get(channel)
  if (!handler) throw new Error(`no handler registered for ${channel}`)
  return handler(event, params)
}
const statusOf = (value, id) => value?.status?.find((row) => row.id === id)

// ── 1. boot: background sync, frozen payload ──

section('boot: background sync + frozen mcp:list payload')
await writeConfig(ROOT_A, [
  stdioEntry('stdio-a', 'stdio-a', ['echo', 'alpha'], logA),
  httpEntry('http-a', 'http-a', true),
  stdioEntry('stdio-b', 'stdio-b', ['beta'], logB, { enabled: false }),
])

const bootStartedAt = Date.now()
runtime.startMcpRuntime(ROOT_A)
const bootMs = Date.now() - bootStartedAt
check('startMcpRuntime returns immediately (no server awaited)', bootMs < 250, bootMs)
check('runtime is created synchronously', runtime.mcpRuntimeInfo()?.started === true, runtime.mcpRuntimeInfo())

let listed
try {
  check('boot sync settles', (await runtime.whenMcpReady(30_000)) === true)
  listed = await call('mcp:list')
} catch (error) {
  check('mcp:list did not throw', false, String(error))
}
check('mcp:list answers the ok envelope', listed?.ok === true, listed)
const initial = listed?.value
check('payload has exactly servers + status', JSON.stringify(Object.keys(initial ?? {}).sort()) === '["servers","status"]', initial && Object.keys(initial))
check('all three configured servers are listed', initial?.servers.length === 3, initial?.servers?.map((s) => s.id))
check('enabled stdio server connected', statusOf(initial, 'stdio-a')?.state === 'connected', statusOf(initial, 'stdio-a'))
check('enabled http server connected', statusOf(initial, 'http-a')?.state === 'connected', statusOf(initial, 'http-a'))
check('disabled server reported as disabled', statusOf(initial, 'stdio-b')?.state === 'disabled', statusOf(initial, 'stdio-b'))
check('connected server reports a tool COUNT', statusOf(initial, 'stdio-a')?.toolCount === 2, statusOf(initial, 'stdio-a'))
check('disabled server reports 0 tools', statusOf(initial, 'stdio-b')?.toolCount === 0, statusOf(initial, 'stdio-b'))
check(
  'status rows carry no tool names',
  initial?.status.every((row) => {
    const keys = Object.keys(row).sort().join(',')
    return keys === 'id,state,toolCount' || keys === 'error,id,state,toolCount'
  }),
  initial?.status,
)
check('stdio tools reached the real registry', registry.isRegistered('mcp__stdio_a__echo') && registry.isRegistered('mcp__stdio_a__alpha'), registry.listTools().map((t) => t.name))
check('http tool reached the real registry', registry.isRegistered('mcp__http_a__http_echo'))
check('http fixture really served initialize', httpFixture.state.seen.includes('initialize'), httpFixture.state.seen)
check('a disabled entry never spawned its child', !(await exists(logB)))
const pidA1 = await pidOf(logA)
check('stdio child really started', pidA1 > 0, pidA1)

// ── 2. save: disable everything → clients + tools go away ──

section('mcp:save disables entries: client closed, tools removed')
const disabledSave = await call('mcp:save', {
  servers: [
    stdioEntry('stdio-a', 'stdio-a', ['echo', 'alpha'], logA, { enabled: false }),
    httpEntry('http-a', 'http-a', false),
    stdioEntry('stdio-b', 'stdio-b', ['beta'], logB, { enabled: false }),
  ],
})
check('save answered ok', disabledSave.ok === true, disabledSave)
check('status shows every entry disabled', disabledSave.value?.status.every((row) => row.state === 'disabled'), disabledSave.value?.status)
check('stdio tools unregistered', !registry.isRegistered('mcp__stdio_a__echo'))
check('http tool unregistered', !registry.isRegistered('mcp__http_a__http_echo'))
check('the owned stdio child was killed', await waitDead(pidA1), pidA1)
check('the owned http client sent DELETE', httpFixture.state.deletes >= 1, httpFixture.state)
const afterDisable = JSON.parse((await readFile(configPath(ROOT_A), 'utf8')))
check('saved list has 3 entries, all disabled', afterDisable.servers.length === 3 && afterDisable.servers.every((s) => s.enabled === false), afterDisable.servers)
check('nothing was auto-enabled on the way to disk', afterDisable.servers.every((s) => s.enabled === false))

// ── 3. save: delete + re-enable ──

section('mcp:save deletes an entry and re-enables another')
const reenabled = await call('mcp:save', {
  servers: [stdioEntry('stdio-a', 'stdio-a', ['echo', 'alpha'], logA), stdioEntry('stdio-b', 'stdio-b', ['beta'], logB, { enabled: false })],
})
check('save answered ok', reenabled.ok === true, reenabled)
check('deleted http server is gone from the list', reenabled.value?.servers.map((s) => s.id).join(',') === 'stdio-a,stdio-b', reenabled.value?.servers.map((s) => s.id))
check('re-enabled stdio server reconnected', statusOf(reenabled.value, 'stdio-a')?.state === 'connected', statusOf(reenabled.value, 'stdio-a'))
check('its tools came back', registry.isRegistered('mcp__stdio_a__echo'))
check('the deleted http tool stayed gone', !registry.isRegistered('mcp__http_a__http_echo'))
const pidA2 = await pidOf(logA)
check('re-enable spawned a NEW child', pidA2 > 0 && pidA2 !== pidA1, { before: pidA1, after: pidA2 })
const afterDelete = JSON.parse((await readFile(configPath(ROOT_A), 'utf8')))
check('on-disk list is exactly the two retained entries', afterDelete.servers.length === 2, afterDelete.servers)

// ── 4. invalid saves never touch the disk ──

section('invalid saves are refused before the write (old config preserved)')
const bytesBefore = await readConfigBytes(ROOT_A)
const badId = await call('mcp:save', {
  servers: [{ id: 'Bad Id!', name: 'x', enabled: true, transport: 'stdio', command: 'node' }],
})
check('bad id refused', badId.ok === false && badId.fatiaoCode === 'E_INVALID_PARAMS', badId)
check('bad id message names the field', typeof badId.message === 'string' && /servers\.0\.id/.test(badId.message), badId.message)
const dupEntry = stdioEntry('dup', 'dup-one', ['echo'], logA)
const duplicate = await call('mcp:save', { servers: [dupEntry, { ...dupEntry, name: 'dup-two' }] })
check('duplicate id refused by the store', duplicate.ok === false && duplicate.fatiaoCode === 'E_MCP_SAVE', duplicate)
check('duplicate id message is actionable', typeof duplicate.message === 'string' && /duplicate id/.test(duplicate.message), duplicate.message)
const secretUrl = await call('mcp:save', {
  servers: [{ id: 'leaky', name: 'leaky', enabled: true, transport: 'http', url: 'https://user:pass@example.com/mcp' }],
})
check('credential-bearing URL refused', secretUrl.ok === false && secretUrl.fatiaoCode === 'E_INVALID_PARAMS', secretUrl)
const extraKey = await call('mcp:save', { servers: [], path: '/etc/passwd' })
check('unknown top-level key refused (no generic fs channel)', extraKey.ok === false && extraKey.fatiaoCode === 'E_INVALID_PARAMS', extraKey)
const bytesAfter = await readConfigBytes(ROOT_A)
check('config file byte-identical after every rejected save', bytesBefore !== null && bytesAfter !== null && Buffer.compare(bytesBefore, bytesAfter) === 0)
const stillLive = await call('mcp:list')
check('failed saves left the runtime untouched', statusOf(stillLive.value, 'stdio-a')?.state === 'connected', statusOf(stillLive.value, 'stdio-a'))

// ── 5. corrupt config: actionable, never reset ──

section('corrupt config is surfaced and never rewritten')
await writeFile(configPath(ROOT_A), '{ "version": 1, "servers": [ { "id": "broken"', 'utf8')
const corruptBytes = await readConfigBytes(ROOT_A)
const corruptRefresh = await call('mcp:refresh')
check('refresh fails with E_MCP_CONFIG', corruptRefresh.ok === false && corruptRefresh.fatiaoCode === 'E_MCP_CONFIG', corruptRefresh)
check(
  'message names the file and promises it was left alone',
  typeof corruptRefresh.message === 'string' &&
    corruptRefresh.message.includes(configPath(ROOT_A)) &&
    /left untouched/.test(corruptRefresh.message),
  corruptRefresh.message,
)
const corruptList = await call('mcp:list')
check('list reports the same config error', corruptList.ok === false && corruptList.fatiaoCode === 'E_MCP_CONFIG', corruptList)
const corruptBytesAfter = await readConfigBytes(ROOT_A)
check('corrupt file was not reset or rewritten', Buffer.compare(corruptBytes, corruptBytesAfter) === 0)
check('last-known-good tools still registered', registry.isRegistered('mcp__stdio_a__echo'))
await writeFile(configPath(ROOT_A), `${JSON.stringify({ version: 2, servers: [] })}\n`, 'utf8')
const wrongVersion = await call('mcp:refresh')
check(
  'unsupported version is refused, file untouched',
  wrongVersion.ok === false && wrongVersion.fatiaoCode === 'E_MCP_CONFIG' && /unsupported version/.test(String(wrongVersion.message)),
  wrongVersion,
)

// ── 6. refresh picks up an external hand-edit ──

section('mcp:refresh re-reads the file from disk')
await writeConfig(ROOT_A, [stdioEntry('stdio-a', 'stdio-a', ['echo', 'alpha'], logA), stdioEntry('hand-added', 'hand-added', ['gamma'], logB)])
const refreshed = await call('mcp:refresh')
check('refresh answered ok', refreshed.ok === true, refreshed)
check('hand-edited server is now connected', statusOf(refreshed.value, 'hand-added')?.state === 'connected', refreshed.value?.status)
check('hand-added tools registered', registry.isRegistered('mcp__hand_added__gamma'))
check('the removed entry kept its client closed', !registry.isRegistered('mcp__stdio_b__beta'))
const pidHand = await pidOf(logB)
check('hand-added child really started', pidHand > 0, pidHand)

// ── 7. sender trust gate ──

section('sender trust gate on all three channels')
const bytesBeforeGate = await readConfigBytes(ROOT_A)
for (const [channel, params] of [
  ['mcp:list', undefined],
  ['mcp:save', { servers: [] }],
  ['mcp:refresh', undefined],
]) {
  const rejected = await call(channel, params, UNTRUSTED)
  check(`${channel} rejects a foreign sender`, rejected.ok === false && rejected.fatiaoCode === 'E_UNTRUSTED_SENDER', rejected)
}
check('a rejected save wrote nothing', Buffer.compare(bytesBeforeGate, await readConfigBytes(ROOT_A)) === 0)

// ── 8. a slow server never blocks boot ──

section('boot is background: a slow server does not block the caller')
await runtime.shutdownMcpRuntime()
check('shutdown forgets the singleton', runtime.mcpRuntimeInfo() === undefined, runtime.mcpRuntimeInfo())
await writeConfig(ROOT_A, [stdioEntry('slow-a', 'slow-a', ['echo'], logSlow, { initDelayMs: 2000 })])
const slowStartMs = Date.now()
runtime.startMcpRuntime(ROOT_A)
const slowReturnMs = Date.now() - slowStartMs
check('startMcpRuntime returned while the server was still initializing', slowReturnMs < 250, slowReturnMs)
const earlyReadiness = await runtime.whenMcpReady(50)
check('a bounded ready-wait reports not-ready instead of hanging', earlyReadiness === false, earlyReadiness)
const slowWaitMs = Date.now()
const slowReady = await runtime.whenMcpReady(30_000)
check('the same wait completes once the server answers', slowReady === true && Date.now() - slowWaitMs >= 900, {
  ready: slowReady,
  waitedMs: Date.now() - slowWaitMs,
})
const slowList = await call('mcp:list')
check('slow server ends up connected', statusOf(slowList.value, 'slow-a')?.state === 'connected', slowList.value?.status)
check('the slow server still got its tools registered', registry.isRegistered('mcp__slow_a__echo'))

// ── 9. corrupt config AT BOOT: no unhandled rejection ──

section('corrupt config at boot: logged, actionable, no unhandled rejection')
await runtime.shutdownMcpRuntime()
await writeFile(configPath(ROOT_A), 'this is not json', 'utf8')
const bootCorruptBytes = await readConfigBytes(ROOT_A)
unhandled.length = 0
runtime.startMcpRuntime(ROOT_A)
await delay(400)
check('boot sync did not raise an unhandled rejection', unhandled.length === 0, unhandled)
check(
  'the runtime records the store message',
  /left untouched/.test(String(runtime.mcpRuntimeInfo()?.configError ?? '')),
  runtime.mcpRuntimeInfo(),
)
check('boot did not rewrite the corrupt file', Buffer.compare(bootCorruptBytes, await readConfigBytes(ROOT_A)) === 0)

// ── 10. quit closes exactly the owned children ──

section('quit closes exactly the children this host spawned')
await runtime.shutdownMcpRuntime()
await writeConfig(ROOT_A, [stdioEntry('stdio-a', 'stdio-a', ['echo', 'alpha'], logA), stdioEntry('stdio-b', 'stdio-b', ['beta'], logB)])
runtime.startMcpRuntime(ROOT_A)
check('both servers synced', (await runtime.whenMcpReady(30_000)) === true)
const ownedPids = [await pidOf(logA), await pidOf(logB)].filter((pid) => pid > 0)
check('two owned children are running', ownedPids.length === 2, ownedPids)
const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
await delay(200)
check('bystander child is running', isAlive(bystander.pid), bystander.pid)
await runtime.shutdownMcpRuntime()
const dead = await Promise.all(ownedPids.map((pid) => waitDead(pid)))
check('quit killed both owned MCP children', dead.every(Boolean), { ownedPids, dead })
check('quit left an unrelated child alone', isAlive(bystander.pid), bystander.pid)
try {
  bystander.kill()
} catch {
  /* already gone */
}
check('quit removed their tools', !registry.isRegistered('mcp__stdio_a__echo') && !registry.isRegistered('mcp__stdio_b__beta'))

// ── 11. singleton is scoped to the current data root ──

section('the host is scoped to the current data root')
const restarted = await call('mcp:list')
check('a list after quit starts a fresh host from disk', restarted.ok === true && restarted.value.servers.length === 2, restarted.value?.servers?.map((s) => s.id))
check('the resumed host reconnects', statusOf(restarted.value, 'stdio-a')?.state === 'connected', restarted.value?.status)
const pidRootA = await pidOf(logA)
await writeConfig(ROOT_B, [stdioEntry('other-a', 'profile-b-server', ['gamma'], logB2)])
currentRoot = ROOT_B
const scoped = await call('mcp:list')
check('the new data root lists ITS servers', scoped.ok === true && scoped.value.servers.map((s) => s.id).join(',') === 'other-a', scoped.value?.servers)
check('the runtime reports the new root', runtime.mcpRuntimeInfo()?.dataRoot === ROOT_B, runtime.mcpRuntimeInfo())
check('the new root tools are registered', registry.isRegistered('mcp__profile_b_server__gamma'))
check('the previous root child was closed', await waitDead(pidRootA), pidRootA)
check('the previous root tools were dropped', !registry.isRegistered('mcp__stdio_a__echo'))

// ── cleanup ──

await runtime.shutdownMcpRuntime()
check('final shutdown is idempotent', (await runtime.shutdownMcpRuntime().then(() => true).catch(() => false)) === true)
check('no unhandled rejections for the whole run', unhandled.length === 0, unhandled)

await new Promise((resolve) => httpFixture.server.close(resolve))
await rm(RUN_DIR, { recursive: true, force: true })
await rm(STUB_DIR, { recursive: true, force: true })

console.log(`\n${failed === 0 ? 'OK' : 'FAILED'} — ${failed} failure(s)`)
process.exit(failed === 0 ? 0 : 1)
