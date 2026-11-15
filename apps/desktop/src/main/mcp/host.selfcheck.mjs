#!/usr/bin/env node
/**
 * apps/desktop/src/main/mcp/host.selfcheck.mjs — run from the repo root:
 *
 *   node --import tsx apps/desktop/src/main/mcp/host.selfcheck.mjs
 *
 * Real dependencies, no fake client: the stdio leg spawns a `node` child that
 * speaks newline-delimited JSON-RPC over OS pipes, the HTTP leg is a real
 * node:http server on 127.0.0.1, and every assertion goes through the host's
 * real registry path (`listToolDefs` / `getTool` / `invokeTool`) — the exact
 * seam pi and the sandbox worker use.
 *
 * Covered:
 *   · stdio + HTTP initialize, tools/list into the shared registry, tools/call
 *   · untrusted inputSchema reaches the model verbatim (parametersForRegistry)
 *     while bad declared args are rejected before the call reaches the server
 *   · text / image content, isError → failure, oversized output truncation
 *   · cancellation (AbortSignal → notifications/cancelled at the server),
 *     protocol error, timeout
 *   · removal / disable / child exit unregister that server's tools only
 *   · changed schema and changed tool set on re-sync; a failed tools/list
 *     refresh keeps the earlier tools callable until the next good refresh
 *   · name collision never overwrites an already-registered tool, and a server
 *     that loses the duplicate-name race is torn down with its client
 *   · stdio env carries the OS allowlist and never provider credentials
 */

import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const RUN_DIR = await mkdtemp(join(tmpdir(), 'fatiao-mcp-host-selfcheck-'))
const LOG_PATH = join(RUN_DIR, 'server-events.log')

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

// The host pulls in the real registry + toolTypebox; nothing is stubbed.
const { createMcpHost, stdioEnv } = await import('./host.ts')
const registry = await import('../tools/registry.ts')
const { parametersForRegistry } = await import('../agent/toolTypebox.ts')

// ── stdio fixture: a real MCP server child process ──
//
// argv[2] = event log path (the fixture appends one line per notable event, so
// the selfcheck can prove `notifications/cancelled` really reached the server
// without reaching into the transport's private stderr buffer).
// argv includes "--v2" ⇒ a different schema and a different tool set.

const STDIO_FIXTURE = String.raw`
import fs from "node:fs"

const LOG = process.argv[2]
const V2 = process.argv.includes("--v2")
const FAIL_LIST_MARKER = LOG + ".fail-list"
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n")
const note = (line) => {
  try { fs.appendFileSync(LOG, line + "\n") } catch {}
}

const PNG_1x1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg=="

function tools() {
  const base = [
    {
      name: "echo",
      description: "Returns the message it was given.",
      // No "type" on purpose: the host must normalize it for the model.
      inputSchema: { properties: { message: { type: "string" } }, required: ["message"] },
    },
    {
      name: "shot",
      description: "One 1x1 PNG plus a text block.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "big",
      description: "Long text, to exercise output limiting.",
      inputSchema: { type: "object", properties: { bytes: { type: "number" } } },
    },
    {
      name: "slow",
      description: "Sleeps, to exercise abort and timeout.",
      inputSchema: { type: "object", properties: { ms: { type: "number" } } },
    },
    {
      name: "fail_tool",
      description: "Returns isError: true.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "fail_protocol",
      description: "Answers with a JSON-RPC error.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "die",
      description: "Answers, then exits — a server crash.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "colliding",
      description: "Same name a pre-registered core tool takes.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "typed",
      description: "A nested schema with enum, oneOf, pattern and uniqueItems.",
      inputSchema: {
        type: "object",
        properties: {
          mode: { enum: ["fast", "slow"] },
          count: { type: "integer", minimum: 0, maximum: 10 },
          target: {
            oneOf: [
              { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false },
              { type: "object", properties: { url: { type: "string" } }, required: ["url"], additionalProperties: false },
            ],
          },
          tags: { type: "array", items: { type: "string" }, uniqueItems: true, minItems: 1 },
        },
        required: ["mode", "target"],
        additionalProperties: false,
      },
    },
  ]
  if (V2) {
    // v2: "echo" has a different schema, "shot" is gone, "extra" is new.
    return [
      {
        name: "echo",
        description: "Returns the message it was given.",
        inputSchema: {
          type: "object",
          properties: { message: { type: "string" }, shout: { type: "boolean" } },
          required: ["message"],
          additionalProperties: false,
        },
      },
      {
        name: "extra",
        description: "Only in v2.",
        inputSchema: { type: "object", properties: { beta: { type: "number" } }, required: ["beta"] },
      },
    ]
  }
  return base
}

const pending = new Map()

function handle(request) {
  const { id, method, params } = request
  switch (method) {
    case "initialize":
      note("initialize")
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion ?? "2025-11-25",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "selfcheck-stdio", version: "0.0.1" },
        },
      }
    case "ping":
      return { jsonrpc: "2.0", id, result: {} }
    case "tools/list":
      if (fs.existsSync(FAIL_LIST_MARKER)) {
        note("tools/list failed on purpose")
        return { jsonrpc: "2.0", id, error: { code: -32603, message: "fixture tools/list failure" } }
      }
      return { jsonrpc: "2.0", id, result: { tools: tools() } }
    case "tools/call": {
      const name = params?.name
      const args = params?.arguments ?? {}
      note("call " + String(name) + " " + JSON.stringify(args))
      if (name === "fail_protocol") {
        return { jsonrpc: "2.0", id, error: { code: -32602, message: "fixture says no", data: { tool: name } } }
      }
      if (name === "fail_tool") {
        return {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "fixture failed on purpose" }], isError: true },
        }
      }
      if (name === "die") {
        send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "dying now" }] } })
        setTimeout(() => process.exit(0), 20)
        return undefined
      }
      if (name === "typed") {
        return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "typed:" + String(args.mode) }] } }
      }
      if (name === "colliding") {
        return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "collision-target-called" }] } }
      }
      if (name === "echo") {
        const envNames = Object.keys(process.env).sort()
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              { type: "text", text: "echo:" + String(args.message) },
              { type: "text", text: "env:" + envNames.join(",") },
            ],
          },
        }
      }
      if (name === "shot") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              { type: "image", data: PNG_1x1, mimeType: "image/png" },
              { type: "text", text: "one 1x1 png" },
            ],
          },
        }
      }
      if (name === "big") {
        return {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: "x".repeat(Number(args.bytes ?? 40960)) }] },
        }
      }
      if (name === "slow") {
        const timer = setTimeout(() => {
          pending.delete(String(id))
          send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "slept " + Number(args.ms ?? 300) }] } })
        }, Number(args.ms ?? 300))
        pending.set(String(id), timer)
        return undefined
      }
      return { jsonrpc: "2.0", id, error: { code: -32601, message: "unknown tool " + String(name) } }
    }
    default:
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
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } })
      continue
    }
    if (message.id === undefined) {
      if (message.method === "notifications/cancelled") {
        note("cancelled " + String(message.params?.requestId))
        const timer = pending.get(String(message.params?.requestId))
        if (timer) {
          clearTimeout(timer)
          pending.delete(String(message.params?.requestId))
        }
      }
      continue
    }
    const response = handle(message)
    if (response !== undefined) send(response)
  }
})
process.stdin.on("end", () => process.exit(0))
`

const fixturePath = join(RUN_DIR, 'stdio-fixture.mjs')
await writeFile(fixturePath, STDIO_FIXTURE, 'utf8')

const HOST_ENV_SECRET = 'sk-selfcheck-must-not-leak'
process.env.FATIAO_SELFCHECK_SECRET = HOST_ENV_SECRET

function stdioEntry(id, name, extra = [], overrides = {}) {
  return {
    id,
    name,
    enabled: true,
    transport: 'stdio',
    command: process.execPath,
    args: [fixturePath, LOG_PATH, ...extra],
    ...overrides,
  }
}

async function readLog() {
  try {
    return await readFile(LOG_PATH, 'utf8')
  } catch {
    return ''
  }
}

// ── HTTP fixture: real node:http server on 127.0.0.1 ──

function createHttpFixture() {
  const state = { seen: [] }
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      if (req.method === 'GET') {
        res.writeHead(405, { allow: 'POST, DELETE' }).end()
        return
      }
      if (req.method === 'DELETE') {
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
              serverInfo: { name: 'selfcheck-http', version: '0.0.1' },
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
                  inputSchema: {
                    type: 'object',
                    properties: { text: { type: 'string' } },
                    required: ['text'],
                    additionalProperties: false,
                  },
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
      if (state.sessionId) headers['mcp-session-id'] = state.sessionId
      res.writeHead(200, headers).end(JSON.stringify(reply))
    })
  })
  return { server, state }
}

// ── stdio: connect + registry presence ──

const host = createMcpHost({ timeoutMs: 6000, outputDir: join(RUN_DIR, 'output') })

section('stdio: connect + tools/list into the real registry')
try {
  await host.sync([stdioEntry('s1', 'fixture')])
  const status = host.status()
  check('sync connects the stdio server', status[0]?.state === 'connected', status)
  check('tools counted', status[0]?.toolCount === 9, status[0])
  const names = registry.listToolDefs().map((d) => d.name)
  check('registry has prefixed tools', names.includes('mcp__fixture__echo'), names)
  check('every MCP name is mcp__<server>__<tool>', names.filter((n) => n.startsWith('mcp')).every((n) => /^mcp__[A-Za-z0-9_]+__[A-Za-z0-9_]+$/.test(n)), names)
  check('server really received initialize', (await readLog()).includes('initialize'))
} catch (error) {
  check('stdio sync did not throw', false, String(error))
}

section('model-facing schema is the untrusted JSON document')
{
  const params = parametersForRegistry('mcp__fixture__echo')
  check('params normalized to type:object', params.type === 'object', params)
  check('property schema preserved', params.properties?.message?.type === 'string', params)
  check('required preserved', Array.isArray(params.required) && params.required.includes('message'), params)

  // The untrusted document must reach the model losslessly: keywords zod does
  // not model (uniqueItems, enum, oneOf, additionalProperties:false) have to
  // survive the ToolDef.schema → parametersForRegistry round trip.
  const declared = {
    type: 'object',
    properties: {
      mode: { enum: ['fast', 'slow'] },
      count: { type: 'integer', minimum: 0, maximum: 10 },
      target: {
        oneOf: [
          { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
          { type: 'object', properties: { url: { type: 'string' } }, required: ['url'], additionalProperties: false },
        ],
      },
      tags: { type: 'array', items: { type: 'string' }, uniqueItems: true, minItems: 1 },
    },
    required: ['mode', 'target'],
    additionalProperties: false,
  }
  const typedParams = parametersForRegistry('mcp__fixture__typed')
  check(
    'model-facing schema is the declared document verbatim',
    JSON.stringify(typedParams) === JSON.stringify(declared),
    typedParams,
  )
}

section('registry invoke: real tools/call through the shared seam')
{
  const obs = await registry.invokeTool('mcp__fixture__echo', { message: 'hi' })
  check('echo ok', obs.ok === true, obs)
  check('echo text preserved', typeof obs.value === 'string' && obs.value.startsWith('echo:hi'), obs)
  check('server saw the call', (await readLog()).includes('call echo {"message":"hi"}'))
}

section('argument validation at the trust boundary (before the server sees it)')
{
  const before = await registry.invokeTool('mcp__fixture__echo', { message: 123 })
  check('wrong type rejected', before.ok === false, before)
  check('rejection names the path', typeof before.message === 'string' && before.message.includes('message'), before)

  const missing = await registry.invokeTool('mcp__fixture__echo', {})
  check('missing required rejected', missing.ok === false, missing)

  const wrongKind = await registry.invokeTool('mcp__fixture__big', { bytes: 'lots' })
  check('non-numeric rejected', wrongKind.ok === false, wrongKind)

  const enumBad = await registry.invokeTool('mcp__fixture__typed', { mode: 'medium', target: { path: '/x' } })
  check('enum rejected', enumBad.ok === false && /mode/.test(String(enumBad.message)), enumBad)
  const nestedBad = await registry.invokeTool('mcp__fixture__typed', {
    mode: 'fast',
    target: { path: 5 },
  })
  check('nested property type rejected', nestedBad.ok === false && /target/.test(String(nestedBad.message)), nestedBad)
  const unionBad = await registry.invokeTool('mcp__fixture__typed', {
    mode: 'fast',
    target: { neither: true },
  })
  check('oneOf variant rejected', unionBad.ok === false && /target/.test(String(unionBad.message)), unionBad)
  const integerBad = await registry.invokeTool('mcp__fixture__typed', {
    mode: 'fast',
    target: { path: '/x' },
    count: 2.5,
  })
  check('integer constraint rejected', integerBad.ok === false && /count/.test(String(integerBad.message)), integerBad)
  const uniqueBad = await registry.invokeTool('mcp__fixture__typed', {
    mode: 'fast',
    target: { path: '/x' },
    tags: ['a', 'a'],
  })
  check('uniqueItems rejected', uniqueBad.ok === false && /tags/.test(String(uniqueBad.message)), uniqueBad)
  const extraBad = await registry.invokeTool('mcp__fixture__typed', {
    mode: 'fast',
    target: { path: '/x' },
    surplus: 1,
  })
  check('additionalProperties rejected at the root', extraBad.ok === false && /surplus/.test(String(extraBad.message)), extraBad)
  const typedOk = await registry.invokeTool('mcp__fixture__typed', {
    mode: 'fast',
    target: { path: '/x' },
    count: 3,
    tags: ['a', 'b'],
  })
  check('valid nested args accepted', typedOk.ok === true, typedOk)

  const logAfter = await readLog()
  check('invalid args never reached the server', !logAfter.includes('call echo {"message":123}'), logAfter.slice(-300))
}

section('content mapping: text, image, structured failure')
{
  const shot = await registry.invokeTool('mcp__fixture__shot', {})
  check('image tool ok', shot.ok === true, shot)
  const value = String(shot.value ?? '')
  check('text part preserved', value.includes('one 1x1 png'), value)
  check('image preserved as a saved file reference', /\[image saved: .+\.png/.test(value), value)
  const match = value.match(/\[image saved: (.+?) /)
  if (match) {
    const bytes = await readFile(match[1])
    check('saved PNG has real bytes', bytes.length > 0 && bytes.subarray(1, 4).toString() === 'PNG', bytes.length)
  } else {
    check('saved PNG has real bytes', false, value)
  }

  const fail = await registry.invokeTool('mcp__fixture__fail_tool', {})
  check('isError becomes a failed Observation', fail.ok === false, fail)
  check('server message preserved', String(fail.message ?? '').includes('fixture failed on purpose'), fail)
}

section('protocol error / cancellation')
{
  const protocol = await registry.invokeTool('mcp__fixture__fail_protocol', {})
  check('McpError surfaces code + message', protocol.ok === false && String(protocol.message).includes('-32602'), protocol)
}
{
  const controller = new AbortController()
  const pending = registry.invokeTool('mcp__fixture__slow', { ms: 5000 }, { signal: controller.signal })
  setTimeout(() => controller.abort(), 150)
  const cancelled = await pending
  check('abort becomes a cancelled failure', cancelled.ok === false && /cancel/i.test(String(cancelled.message)), cancelled)
  await delay(300)
  check('server saw notifications/cancelled', (await readLog()).includes('cancelled'), (await readLog()).slice(-300))
  const after = await registry.invokeTool('mcp__fixture__echo', { message: 'after-cancel' })
  check('connection usable after cancel', after.ok === true, after)
}

section('timeout: McpTimeoutError becomes a failed Observation')
{
  const fast = createMcpHost({ timeoutMs: 250, outputDir: join(RUN_DIR, 'output') })
  try {
    await fast.sync([stdioEntry('t1', 'fastfix')])
    const rows = fast.status()
    check('fast host connected', rows[0]?.state === 'connected', rows)
    const def = registry.getTool('mcp__fastfix__slow')
    check('timeout override carried on the ToolDef', def?.timeoutMs === 250, def?.timeoutMs)
    const started = Date.now()
    const timedOut = await registry.invokeTool('mcp__fastfix__slow', { ms: 4000 })
    const elapsed = Date.now() - started
    check('timed out call is a failure', timedOut.ok === false, timedOut)
    check('timeout message is explicit', /timed out/i.test(String(timedOut.message ?? '')), timedOut)
    check('timeout fired near the bound, not after the tool', elapsed < 3000, elapsed)
  } finally {
    await fast.close()
  }
}

section('oversized output is bounded')
{
  const big = await registry.invokeTool('mcp__fixture__big', { bytes: 60000 })
  check('big tool ok', big.ok === true, big)
  const value = String(big.value ?? '')
  check('truncation is reported', value.includes('truncated output'), value.slice(0, 160))
  check('bounded length', Buffer.byteLength(value) < 30000, Buffer.byteLength(value))
  const saved = value.match(/\[full output: (.+?)\]/)
  if (saved) {
    const full = await readFile(saved[1], 'utf8')
    check('full output saved on disk', full.length === 60000, full.length)
  } else {
    check('full output saved on disk', false, value.slice(-200))
  }
}

section('stdio env allowlist (no credential leak)')
{
  const echo = await registry.invokeTool('mcp__fixture__echo', { message: 'env' })
  const lines = String(echo.value ?? '').split('\n')
  const envLine = lines.find((line) => line.startsWith('env:')) ?? ''
  const seen = envLine.slice(4).split(',').filter(Boolean)
  check('child saw an env allowlist', seen.length > 0 && seen.length < 20, seen)
  check('PATH forwarded', seen.includes('PATH'), seen)
  check('host secret not in child env', !seen.includes('FATIAO_SELFCHECK_SECRET'), seen)
  const allow = stdioEnv({
    PATH: '/bin',
    HOME: '/home/x',
    OPENAI_API_KEY: 'sk-should-not-leak',
    ANTHROPIC_API_KEY: 'sk-should-not-leak',
    FATIAO_SELFCHECK_SECRET: 'nope',
  })
  check(
    'stdioEnv drops provider credentials',
    allow.OPENAI_API_KEY === undefined &&
      allow.ANTHROPIC_API_KEY === undefined &&
      allow.FATIAO_SELFCHECK_SECRET === undefined,
    allow,
  )
  check('stdioEnv keeps operational vars', allow.PATH === '/bin' && allow.HOME === '/home/x', allow)
  const raw = JSON.stringify(echo.value ?? '')
  check('no secret value in the model-facing result', !raw.includes(HOST_ENV_SECRET), raw.slice(0, 200))
}

section('collision safety: never overwrite an existing tool')
{
  // Simulate a core/plugin tool that already owns the name the fixture's
  // `colliding` tool would otherwise get: drop the host's current owner first so
  // the collision is the *next* sync's problem, exactly as at app start.
  const previousOwner = registry.getTool('mcp__fixture__colliding')
  check('host had registered the colliding tool', previousOwner !== undefined, previousOwner?.description)
  registry.unregister('mcp__fixture__colliding')
  const victim = {
    name: 'mcp__fixture__colliding',
    description: 'core tool that must survive',
    schema: { safeParse: () => ({ success: true, data: {} }) },
    fn: () => ({ ok: true, value: 'core' }),
  }
  registry.register(victim)
  try {
    await host.sync([stdioEntry('s1', 'fixture')])
    check('core tool untouched', registry.getTool('mcp__fixture__colliding') === victim, registry.getTool('mcp__fixture__colliding'))
    const suffixed = registry
      .listToolDefs()
      .map((d) => d.name)
      .filter((n) => n.startsWith('mcp__fixture__colliding') && n !== 'mcp__fixture__colliding')
    check('MCP tool got a collision-suffixed name', suffixed.length === 1 && /_[0-9a-f]{8}$/.test(suffixed[0]), suffixed)
    if (suffixed.length === 1) {
      const viaSuffix = await registry.invokeTool(suffixed[0], {})
      check('suffixed tool is the MCP one', viaSuffix.ok === true && String(viaSuffix.value).includes('collision-target-called'), viaSuffix)
      check('core tool still answers under its own name', (await registry.invokeTool('mcp__fixture__colliding', {})).value === 'core')
    }
  } finally {
    registry.unregister(victim.name)
  }
}

section('a failing tools/list refresh keeps the earlier tools callable')
{
  const refreshHost = createMcpHost({ timeoutMs: 6000, outputDir: join(RUN_DIR, 'output') })
  try {
    await refreshHost.sync([stdioEntry('g1', 'grow')])
    check('refresh host connected', registry.getTool('mcp__grow__echo') !== undefined)
    const failMarker = `${LOG_PATH}.fail-list`
    await writeFile(failMarker, '1', 'utf8')
    await refreshHost.sync([stdioEntry('g1', 'grow')])
    const rows = refreshHost.status()
    check('refresh failure is reported', rows[0]?.state === 'connected' && typeof rows[0]?.error === 'string', rows)
    check('previous tools survive a failed refresh', registry.getTool('mcp__grow__echo') !== undefined)
    const stillWorks = await registry.invokeTool('mcp__grow__echo', { message: 'post-refresh' })
    check('previous tools remain invokable', stillWorks.ok === true, stillWorks)
    await rm(failMarker, { force: true })
    await refreshHost.sync([stdioEntry('g1', 'grow')])
    check('error clears after a healthy refresh', refreshHost.status()[0]?.error === undefined, refreshHost.status())
  } finally {
    await refreshHost.close()
  }
  check('closing the refresh host unregisters', registry.getTool('mcp__grow__echo') === undefined)
}

section('a server that loses the duplicate-name race is torn down')
{
  const dupHost = createMcpHost({ timeoutMs: 6000, outputDir: join(RUN_DIR, 'output') })
  try {
    await dupHost.sync([stdioEntry('d1', 'dupe')])
    check('name holder connected', registry.getTool('mcp__dupe__echo') !== undefined)
    // Re-sync: a NEW id now claims the name first, so d1 loses the race. Its
    // client and tools must go, not just its status row.
    await dupHost.sync([stdioEntry('d2', 'dupe'), stdioEntry('d1', 'dupe')])
    const rows = dupHost.status()
    check('loser reported as error', rows.find((r) => r.id === 'd1')?.state === 'error', rows)
    check('duplicate-name message', /duplicate server name/.test(rows.find((r) => r.id === 'd1')?.error ?? ''), rows)
    check('winner connected', rows.find((r) => r.id === 'd2')?.state === 'connected', rows)
    check('name kept usable by the winner', registry.getTool('mcp__dupe__echo') !== undefined)
    const ok = await registry.invokeTool('mcp__dupe__echo', { message: 'winner' })
    check('winner invokable', ok.ok === true, ok)
    // Exactly one tool under that name — the loser's def must not linger.
    check('only one tool with the shared name', registry.listToolDefs().filter((d) => d.name === 'mcp__dupe__echo').length === 1)
  } finally {
    await dupHost.close()
  }
  check('duplicate-name host closes clean', registry.getTool('mcp__dupe__echo') === undefined)
}

section('changed schema + changed tool set on re-sync')
{
  const before = parametersForRegistry('mcp__fixture__echo')
  check('v1 schema has no shout', before.properties?.shout === undefined, before)
  // A different argv changes the fingerprint → the host restarts the child with
  // the v2 fixture, whose schema and tool list both differ.
  await host.sync([stdioEntry('s1', 'fixture', ['--v2'])])
  const after = parametersForRegistry('mcp__fixture__echo')
  check('changed schema is visible after re-sync', after.properties?.shout?.type === 'boolean', after)
  check('parameters cache cleared for the new schema', JSON.stringify(before) !== JSON.stringify(after))
  check('removed tool unregistered', registry.getTool('mcp__fixture__shot') === undefined)
  check('added tool registered', registry.getTool('mcp__fixture__extra') !== undefined)
  const validated = await registry.invokeTool('mcp__fixture__extra', { beta: 'nope' })
  check('new schema validates too', validated.ok === false, validated)
  // Back to v1 for the remaining legs.
  await host.sync([stdioEntry('s1', 'fixture')])
  check('restored tool set', registry.getTool('mcp__fixture__shot') !== undefined)
}

section('disable / delete unregisters only that server')
{
  await host.sync([stdioEntry('s1', 'fixture', [], { enabled: false })])
  const status = host.status()
  check('disabled reported', status[0]?.state === 'disabled', status)
  check('tools removed on disable', registry.getTool('mcp__fixture__echo') === undefined)
  check('parameters cache dropped on disable', (() => {
    try {
      parametersForRegistry('mcp__fixture__echo')
      return false
    } catch {
      return true
    }
  })())

  await host.sync([stdioEntry('s1', 'fixture')])
  check('re-enabled reconnects', registry.getTool('mcp__fixture__echo') !== undefined)
  await host.sync([])
  check('deleted server unregisters', registry.getTool('mcp__fixture__echo') === undefined)
  check('status empty after delete', host.status().length === 0, host.status())
}

section('multiple servers: one failing does not stop the others')
{
  const multi = createMcpHost({ timeoutMs: 6000, outputDir: join(RUN_DIR, 'output') })
  try {
    await multi.sync([
      { id: 'bad', name: 'bad name!', enabled: true, transport: 'stdio', command: process.execPath },
      { id: 'nosuch', name: 'nosuch', enabled: true, transport: 'stdio', command: join(RUN_DIR, 'does-not-exist') },
      stdioEntry('good1', 'good'),
    ])
    const rows = multi.status()
    check('three rows reported', rows.length === 3, rows)
    check('invalid name is an error', rows.find((r) => r.id === 'bad')?.state === 'error', rows)
    check('unspawnable command is an error', rows.find((r) => r.id === 'nosuch')?.state === 'error', rows)
    check('error rows carry a message', typeof rows.find((r) => r.id === 'nosuch')?.error === 'string', rows)
    check('healthy server still connected', rows.find((r) => r.id === 'good1')?.state === 'connected', rows)
    check('healthy tools registered', registry.getTool('mcp__good__echo') !== undefined)
    const ok = await registry.invokeTool('mcp__good__echo', { message: 'multi' })
    check('healthy server invokable', ok.ok === true, ok)
  } finally {
    await multi.close()
  }
  check('closing unregisters all of its tools', registry.getTool('mcp__good__echo') === undefined)
}

section('HTTP transport: real socket, registry invoke')
{
  const { server, state } = createHttpFixture()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const httpHost = createMcpHost({ timeoutMs: 6000, outputDir: join(RUN_DIR, 'output') })
  try {
    await httpHost.sync([
      { id: 'h1', name: 'remote', enabled: true, transport: 'http', url: `http://127.0.0.1:${port}/mcp` },
    ])
    const status = httpHost.status()
    check('http connected', status[0]?.state === 'connected', status)
    check('http tool registered', registry.getTool('mcp__remote__http_echo') !== undefined)
    const obs = await registry.invokeTool('mcp__remote__http_echo', { text: 'hello' })
    check('http invoke ok', obs.ok === true, obs)
    check('http result text', String(obs.value ?? '').includes('http:hello'), obs)
    const bad = await registry.invokeTool('mcp__remote__http_echo', { text: 5 })
    check('http args validated too', bad.ok === false, bad)
    check('real round trip hit the socket', state.seen.filter((m) => m === 'tools/call').length === 1, state.seen)
    check('http initialize went over the wire', state.seen.includes('initialize'), state.seen)
  } finally {
    await httpHost.close()
    check('http close unregisters tools', registry.getTool('mcp__remote__http_echo') === undefined)
    await new Promise((resolve) => server.close(resolve))
  }
}

section('child exit marks the server down and unregisters its tools')
{
  const exitHost = createMcpHost({ timeoutMs: 6000, outputDir: join(RUN_DIR, 'output') })
  try {
    await exitHost.sync([stdioEntry('x1', 'crashy')])
    check('crashy connected', registry.getTool('mcp__crashy__echo') !== undefined)
    const die = await registry.invokeTool('mcp__crashy__die', {})
    check('dying tool answered first', die.ok === true, die)
    // onClose flips the state; give the child-exit event a moment.
    for (let i = 0; i < 40 && exitHost.status()[0]?.state !== 'error'; i++) await delay(50)
    const status = exitHost.status()
    check('child exit reported as error', status[0]?.state === 'error', status)
    check('tools unregistered on child exit', registry.getTool('mcp__crashy__echo') === undefined)
    const call = await registry.invokeTool('mcp__crashy__echo', { message: 'x' })
    check('unreachable tool is a failure', call.ok === false, call)
    // No automatic reconnect: the next sync reconnects, nothing else does.
    await delay(300)
    check('no auto-reconnect', exitHost.status()[0]?.state === 'error', exitHost.status())
    await exitHost.sync([stdioEntry('x1', 'crashy')])
    check('next sync reconnects', exitHost.status()[0]?.state === 'connected', exitHost.status())
  } finally {
    await exitHost.close()
  }
}

section('close() is idempotent and leaves no tools behind')
{
  const finalHost = createMcpHost({ timeoutMs: 6000, outputDir: join(RUN_DIR, 'output') })
  await finalHost.sync([stdioEntry('f1', 'final')])
  check('final connected', registry.getTool('mcp__final__echo') !== undefined)
  await finalHost.close()
  await finalHost.close()
  check('closed host unregisters', registry.getTool('mcp__final__echo') === undefined)
  let threw = ''
  try {
    await finalHost.sync([stdioEntry('f1', 'final')])
  } catch (error) {
    threw = error instanceof Error ? error.message : String(error)
  }
  check('sync after close rejects', threw.includes('closed'), threw)
}

section('serial sync: overlapping calls do not interleave')
{
  const serialHost = createMcpHost({ timeoutMs: 6000, outputDir: join(RUN_DIR, 'output') })
  try {
    const a = serialHost.sync([stdioEntry('z1', 'zeta')])
    const b = serialHost.sync([stdioEntry('z1', 'zeta')])
    await Promise.all([a, b])
    const rows = serialHost.status()
    check('one connected server', rows.length === 1 && rows[0].state === 'connected', rows)
    check('exactly one tool set', registry.getTool('mcp__zeta__echo') !== undefined)
    const invokes = await registry.invokeTool('mcp__zeta__echo', { message: 'serial' })
    check('server still usable after overlapping syncs', invokes.ok === true, invokes)
  } finally {
    await serialHost.close()
  }
}

section('close() reaps the child process')
{
  await host.close()
  const reapHost = createMcpHost({ timeoutMs: 6000, outputDir: join(RUN_DIR, 'output') })
  await reapHost.sync([stdioEntry('r1', 'reap')])
  const pidFile = join(RUN_DIR, 'reap.pid')
  // The fixture cannot report its own pid, so ask the OS: the only child
  // running the fixture path is this server.
  const { execFileSync } = await import('node:child_process')
  let pids = []
  try {
    pids = execFileSync('pgrep', ['-f', fixturePath], { encoding: 'utf8' })
      .split('\n')
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0)
  } catch {
    // pgrep missing: skip the liveness assertion rather than pass it falsely.
  }
  await writeFile(pidFile, JSON.stringify(pids))
  await reapHost.close()
  await delay(400)
  let alive = []
  for (const pid of pids) {
    try {
      process.kill(pid, 0)
      alive.push(pid)
    } catch {
      // dead — what we want
    }
  }
  if (pids.length === 0) {
    console.log('SKIP  child pid lookup unavailable on this host')
  } else {
    check('close() killed the server child', alive.length === 0, { started: pids, alive })
  }
  let removed = true
  try {
    await stat(pidFile)
  } catch {
    removed = false
  }
  check('pid bookkeeping written', removed)
}

await rm(RUN_DIR, { recursive: true, force: true })
console.log(`\n${failed === 0 ? 'OK' : 'FAILED'} — ${failed} failure(s)`)
process.exit(failed === 0 ? 0 : 1)
