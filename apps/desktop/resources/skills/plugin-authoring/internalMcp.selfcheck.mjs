#!/usr/bin/env node
/**
 * internalMcp.selfcheck.mjs — the pack-private MCP template must be a real MCP server.
 *
 * WHAT THIS PROVES (all of it with real child processes, no mocked success)
 *   1. the template's server speaks the MCP stdio wire: newline-delimited JSON-RPC 2.0,
 *      initialize → notifications/initialized → tools/list → tools/call, protocol errors
 *      (-32002 before the handshake, -32601 / -32602 / -32700), tool-level isError,
 *      notifications/cancelled, stdin EOF → exit 0, and pure-JSON stdout;
 *   2. the tool's work runs INSIDE the child: the value the model would see carries the
 *      child's pid, and a wrapper fixture that answers locally is rejected by the same
 *      assertion (negative control) — "it speaks MCP" is not the test, "the logic moved"
 *      is;
 *   3. the adapter (backend.js) keeps the public contract — `registerTool('<name>', fn)`
 *      literals for every declared tool, `{ok,value}` / `{ok,false,message}`, ctx.signal
 *      forwarded — while forwarding to the child;
 *   4. least privilege: the child env is an explicit allowlist (a planted provider key is
 *      absent from the child), and the same probe DOES see a key when the server is
 *      spawned with one leaked in, so the assertion is not vacuous;
 *   5. it is standalone: everything below runs from a copy under os.tmpdir(), outside the
 *      repo, with `node:` builtins only — no monorepo import, no package.json.
 *
 * Run: node apps/desktop/resources/skills/plugin-authoring/internalMcp.selfcheck.mjs
 */
import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const TEMPLATE = join(HERE, 'templates', 'internal-mcp')
const REFERENCE = join(HERE, 'references', 'internal-mcp.md')

let passed = 0
const failures = []
function check(ok, label, detail) {
  if (ok) {
    passed++
    console.log(`  ok  ${label}`)
  } else {
    failures.push(label)
    console.log(`FAIL  ${label}${detail ? `\n        ${String(detail).slice(0, 400)}` : ''}`)
  }
}
const read = (p) => readFileSync(p, 'utf8')
const SAFE_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const SCALARS = new Set(['string', 'number', 'integer', 'boolean'])

// A child env that is only what the OS needs — the point of childEnv().
const baseEnv = () => {
  const env = {}
  for (const key of ['PATH', 'HOME', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'LANG', 'TZ', 'ComSpec', 'PATHEXT']) {
    if (typeof process.env[key] === 'string') env[key] = process.env[key]
  }
  return env
}

/** True once the pid is gone (polled: exit is asynchronous). */
async function pidGone(pid, timeoutMs = 4_000) {
  if (typeof pid !== "number") return false
  const started = Date.now()
  for (;;) {
    try {
      process.kill(pid, 0)
    } catch {
      return true
    }
    if (Date.now() - started > timeoutMs) return false
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

// ── 0. templates exist and are self-contained ────────────────────────────────

const FILES = ['plugin.json', 'tools.json', 'mcp-server.mjs', 'mcp-client.mjs', 'backend.js']
check(existsSync(TEMPLATE) && statSync(TEMPLATE).isDirectory(), 'templates/internal-mcp/ exists')
for (const f of FILES) check(existsSync(join(TEMPLATE, f)), `template ships ${f}`)

const serverSrc = read(join(TEMPLATE, 'mcp-server.mjs'))
const clientSrc = read(join(TEMPLATE, 'mcp-client.mjs'))
const backendSrc = read(join(TEMPLATE, 'backend.js'))
const toolsJson = JSON.parse(read(join(TEMPLATE, 'tools.json')))
const pluginJson = JSON.parse(read(join(TEMPLATE, 'plugin.json')))
const referenceMd = read(REFERENCE)
const skillMd = read(join(HERE, 'SKILL.md'))

// comments legitimately name the forbidden shapes ("never ...process.env")
const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

for (const [name, src] of [['mcp-server.mjs', serverSrc], ['mcp-client.mjs', clientSrc], ['backend.js', backendSrc]]) {
  const body = code(src)
  const specifiers = [...body.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1])
  check(specifiers.every((s) => s.startsWith('node:') || s.startsWith('./')), `${name} imports only node: builtins and siblings`, specifiers.join(', '))
  check(!/\brequire\s*\(/.test(body), `${name} uses no require()`)
}
check(!/Content-Length/.test(code(serverSrc) + code(clientSrc)), 'transport is newline-delimited (no Content-Length framing)')
check(/\\n/.test(code(clientSrc)) && /indexOf\('\\n'\)/.test(code(clientSrc)), 'client frames by newline')
check(!/\.\.\/\.\.\//.test(code(backendSrc) + code(clientSrc)), 'no escaping import into the monorepo (../../)')

// The child env must be built from an allowlist, never spread from process.env.
check(!/\.\.\.\s*process\.env/.test(code(clientSrc) + code(backendSrc)), 'child env is never {...process.env} (no credential inheritance)')
check(/OS_ENV_ALLOWLIST/.test(code(clientSrc)) && /export function childEnv/.test(code(clientSrc)), 'mcp-client.mjs exposes childEnv() built from an allowlist')
check(/env:\s*childEnv\(\)/.test(code(backendSrc)), 'backend.js spawns with childEnv()')

// No new manifest fields, no MCP management surface in the pack.
const MANIFEST_KEYS = new Set(['id', 'name', 'nameEn', 'description', 'descriptionEn', 'version', 'api', 'bricks', 'capabilities'])
check(Object.keys(pluginJson).every((k) => MANIFEST_KEYS.has(k)), 'plugin.json uses only existing manifest fields (no MCP field)', Object.keys(pluginJson).join(', '))
check(!Object.keys(pluginJson).some((k) => /mcp/i.test(k)), 'plugin.json adds no MCP knob (no manifest change)', Object.keys(pluginJson).join(', '))
check(/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(String(pluginJson.id)), 'plugin.json id is a safe slug')
check(/^\d+\.\d+\.\d+/.test(String(pluginJson.version)), 'plugin.json carries a version (bump it for installed updates)')
check(Array.isArray(pluginJson.bricks) && pluginJson.bricks.includes('tools'), 'plugin.json keeps the tools brick')

// tools.json: same public contract a pre-MCP pack had.
check(Array.isArray(toolsJson.tools) && toolsJson.tools.length >= 2, 'tools.json declares the public tools')
for (const tool of toolsJson.tools) {
  const p = tool.parameters ?? {}
  const flat =
    p.type === 'object' &&
    !p.$ref &&
    !p.anyOf &&
    Object.entries(p.properties ?? {}).every(([k, v]) => SAFE_SLUG.test(k) && SCALARS.has(String(v?.type)))
  check(flat, `tools.json ${tool.name}: flat host-seat schema with safe-slug keys`)
  check(tool.kind === 'native', `tools.json ${tool.name}: kind native (the pack executes it)`)
  check(backendSrc.includes(`registerTool('${tool.name}'`), `backend.js registers ${tool.name} literally (pluginPacks gate)`)
  check(typeof tool.description === 'string' && tool.description.length > 20, `tools.json ${tool.name}: actionable description`)
}

// ── 1. guidance: execution lives in the server, not in a wrapper ─────────────

check(existsSync(REFERENCE), 'references/internal-mcp.md exists (guidance for chat-generated packs)')
check(/inside the server process/i.test(referenceMd), 'guidance states the work runs inside the server process')
check(/not compute the answer/i.test(referenceMd) || /wrapper/i.test(referenceMd), 'guidance rejects the wrapper shape explicitly')
check(/Never `\.\.\.process\.env`/.test(referenceMd), 'guidance forbids inheriting process.env')
check(/notifications\/cancelled/.test(referenceMd) && /tools\/call/.test(referenceMd) && /initialize/.test(referenceMd), 'guidance documents the wire methods')
check(/stdio only/i.test(referenceMd), 'guidance says stdio only (private, no port)')
check(/tools\.json/.test(referenceMd) && /ui\/client\.js/.test(referenceMd), 'guidance preserves the public tools + UI contract')
check(/status/.test(referenceMd), 'guidance marks the pack-side diagnostic tool as the one non-forwarding handler')
check(skillMd.includes('references/internal-mcp.md'), 'SKILL.md points at references/internal-mcp.md')
check(skillMd.includes('templates/internal-mcp'), 'SKILL.md points at templates/internal-mcp')

// ── copy outside the repo: everything below must run from there ──────────────

const workRoot = mkdtempSync(join(tmpdir(), 'fatiao-internal-mcp-'))
const pack = join(workRoot, 'internal-mcp')
let raw = null
let client = null

/** Minimal independent MCP client: the server is tested against a second
 *  implementation, not against the template's own mcp-client.mjs. */
function startRaw(entry, { cwd, env } = {}) {
  const child = spawn(process.execPath, [entry], {
    cwd: cwd ?? dirname(entry),
    env: env ?? baseEnv(),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const messages = new Map()
  const nullId = []
  const waiters = new Map()
  const stderr = []
  const badLines = []
  let buffer = ''
  let count = 0

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    let nl
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).replace(/\r$/, '')
      buffer = buffer.slice(nl + 1)
      if (!line.trim()) continue
      count++
      let message
      try {
        message = JSON.parse(line)
      } catch {
        badLines.push(line.slice(0, 200))
        continue
      }
      const resolve = waiters.get(message.id)
      if (resolve) {
        waiters.delete(message.id)
        resolve(message)
      } else if (message.id === null) {
        nullId.push(message)
      } else if (message.id !== undefined) {
        messages.set(message.id, message)
      }
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => stderr.push(...String(chunk).split(/\r?\n/).filter(Boolean)))

  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })))
  let nextId = 1
  const send = (payload) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...payload }) + '\n')
  const notify = (method, params) => send({ method, params })
  const request = (method, params, timeoutMs = 8_000) => {
    const id = nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(id)
        reject(new Error(`no response to ${method} (id ${id}) within ${timeoutMs}ms`))
      }, timeoutMs)
      waiters.set(id, (message) => {
        clearTimeout(timer)
        resolve(message)
      })
      send({ id, method, params })
    })
  }
  const closeStdin = () => child.stdin.end()
  const kill = () => {
    try {
      child.kill('SIGKILL')
    } catch {
      /* gone */
    }
  }
  return { child, request, notify, send, exited, closeStdin, kill, stderr, messages, nullId, badLines, get lines() { return count } }
}

/** The one assertion that separates a real migration from a pipe in front of it. */
const ranInChild = (value) =>
  !!value &&
  typeof value.serverPid === 'number' &&
  value.serverPid !== process.pid &&
  typeof value.server === 'string' &&
  value.server.startsWith('pack-private-mcp')

try {
  cpSync(TEMPLATE, pack, { recursive: true })
  check(pack.startsWith(tmpdir()) && !pack.includes(join('apps', 'desktop', 'resources')), 'fixture copy lives outside the repo tree (os.tmpdir(), not the worktree)')

  // ── 2. real MCP wire, straight against the server ──────────────────────────
  raw = startRaw(join(pack, 'mcp-server.mjs'), { cwd: pack })
  const childPid = raw.child.pid

  const preInit = await raw.request('tools/list', {})
  check(preInit.error?.code === -32002, 'tools/list before the handshake is rejected with -32002', JSON.stringify(preInit))

  const init = await raw.request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'internalMcp.selfcheck', version: '0.0.0' },
  })
  check(init.result?.protocolVersion === '2025-06-18', 'initialize echoes a supported protocolVersion', JSON.stringify(init))
  check(init.result?.capabilities?.tools !== undefined, 'initialize advertises the tools capability')
  check(typeof init.result?.serverInfo?.name === 'string', 'initialize identifies serverInfo.name')
  raw.notify('notifications/initialized', {})

  const list = await raw.request('tools/list', {})
  const advertised = (list.result?.tools ?? []).map((t) => t.name)
  check(advertised.includes('word-count') && advertised.includes('sha256'), 'tools/list advertises the tools the adapter forwards', advertised.join(', '))
  check((list.result?.tools ?? []).every((t) => t.inputSchema?.type === 'object'), 'tools/list entries carry an object inputSchema')
  check(toolsJson.tools.filter((t) => t.name !== 'status').every((t) => advertised.includes(t.name)), 'every declared forwarding tool is advertised by the server')

  const counted = await raw.request('tools/call', { name: 'word-count', arguments: { text: 'one two three' } })
  const countedValue = JSON.parse(counted.result?.content?.[0]?.text ?? '{}')
  check(counted.result?.isError === false, 'tools/call succeeds with isError:false')
  check(countedValue.words === 3 && countedValue.characters === 13, 'tools/call returns the real computed value', JSON.stringify(countedValue))
  check(countedValue.serverPid === childPid, 'the value carries the CHILD pid (work ran inside the server)', `child=${childPid} got=${countedValue.serverPid}`)
  check(ranInChild(countedValue) === true, 'ranInChild() accepts a genuine in-server result')

  const hashed = await raw.request('tools/call', { name: 'sha256', arguments: { text: 'abc' } })
  const hashedValue = JSON.parse(hashed.result?.content?.[0]?.text ?? '{}')
  check(
    hashedValue.sha256 === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    'tools/call computes the real digest in the child',
    JSON.stringify(hashedValue),
  )

  const toolFailure = await raw.request('tools/call', { name: 'word-count', arguments: { text: '   ' } })
  check(toolFailure.result?.isError === true && !!toolFailure.error === false, 'a tool-level failure is a result with isError:true, not a JSON-RPC error', JSON.stringify(toolFailure))

  const unknownTool = await raw.request('tools/call', { name: 'nope', arguments: {} })
  check(unknownTool.error?.code === -32602, 'unknown tool → -32602', JSON.stringify(unknownTool))

  const unknownMethod = await raw.request('resources/list', {})
  check(unknownMethod.error?.code === -32601, 'unknown method → -32601', JSON.stringify(unknownMethod))

  raw.child.stdin.write('this is not json\n')
  await new Promise((resolve) => setTimeout(resolve, 150))
  check(raw.nullId.some((m) => m.error?.code === -32700), 'a malformed line answers -32700 instead of crashing', JSON.stringify(raw.nullId))
  const afterBadLine = await raw.request('tools/call', { name: 'word-count', arguments: { text: 'still alive' } })
  check(afterBadLine.result?.isError === false, 'the channel survives a malformed line')

  // cancellation: the long tool must stop and owe no response
  const sleepId = 4_242
  raw.send({ id: sleepId, method: 'tools/call', params: { name: 'sleep', arguments: { ms: 30_000 } } })
  await new Promise((resolve) => setTimeout(resolve, 120))
  raw.notify('notifications/cancelled', { requestId: sleepId, reason: 'selfcheck' })
  await new Promise((resolve) => setTimeout(resolve, 400))
  check(!raw.messages.has(sleepId), 'a cancelled tools/call is left unanswered (no stale result)')
  check(raw.stderr.some((line) => /cancelled 4242/.test(line)), 'the server observed notifications/cancelled for that request')
  const afterCancel = await raw.request('tools/call', { name: 'word-count', arguments: { text: 'a b' } })
  check(afterCancel.result?.isError === false, 'the server keeps serving after a cancellation')

  check(raw.badLines.length === 0, 'stdout carries only JSON-RPC lines (nothing else was printed to the wire)')
  check(raw.lines >= 8, `stdout delivered every response (${raw.lines} lines)`)

  raw.closeStdin()
  const rawExit = await Promise.race([raw.exited, new Promise((resolve) => setTimeout(() => resolve({ code: 'timeout' }), 5_000))])
  check(rawExit.code === 0, 'stdin EOF closes the server with exit code 0', JSON.stringify(rawExit))
  raw = null

  // ── 3. negative controls: the gate rejects the fake shapes ─────────────────
  const wrapperValue = {
    words: 3,
    characters: 13,
    server: 'pack-private-mcp',
    serverPid: process.pid,
  }
  check(ranInChild(wrapperValue) === false, 'NEGATIVE CONTROL: a locally-computed result (parent pid) is rejected')

  // A protocol-correct server whose tool answers a constant: the shape a pack gets
  // when someone keeps the old implementation beside an MCP-shaped pipe.
  const fakeServer = join(pack, 'fixture-canned-server.mjs')
  const realServerSrc = read(join(pack, 'mcp-server.mjs'))
  const serverLines = realServerSrc.split('\n')
  const countLine = serverLines.findIndex((line) => line.includes('words: text.trim()'))
  if (countLine >= 0) {
    const canned = [...serverLines.slice(0, countLine), '        words: 0,', ...serverLines.slice(countLine + 1)].join('\n')
    writeFileSync(fakeServer, canned)
    raw = startRaw(fakeServer, { cwd: pack })
    await raw.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} })
    raw.notify('notifications/initialized', {})
    const cannedRes = await raw.request('tools/call', { name: 'word-count', arguments: { text: 'one two three' } })
    const cannedValue = JSON.parse(cannedRes.result?.content?.[0]?.text ?? '{}')
    check(
      cannedRes.result?.isError === false && cannedValue.words !== 3,
      'NEGATIVE CONTROL: the canned fixture is protocol-valid but its value assertion fails (a pipe is not a migration)',
      JSON.stringify(cannedValue),
    )
    check(
      ranInChild(cannedValue) === true,
      'NEGATIVE CONTROL: a canned server inside a real child still passes the pid probe — only the value assertion catches it',
    )
    raw.kill()
    raw = null
  } else {
    check(false, 'NEGATIVE CONTROL: canned-server fixture could not be generated from the template')
  }

  // ── 4. the adapter: public contract preserved, ctx.signal forwarded ────────
  const backend = await import(pathToFileURL(join(pack, 'backend.js')).href)
  const { McpClient, childEnv, OS_ENV_ALLOWLIST } = await import(pathToFileURL(join(pack, 'mcp-client.mjs')).href)

  const handlers = new Map()
  const lifecycle = []
  const bridge = {
    registerTool(name, fn) {
      if (handlers.has(name)) throw new Error(`duplicate tool ${name}`)
      handlers.set(name, fn)
    },
    onLifecycle(fn) {
      lifecycle.push(fn)
    },
  }
  await backend.register(bridge)
  check([...handlers.keys()].sort().join(',') === toolsJson.tools.map((t) => t.name).sort().join(','), 'register() registers exactly the tools tools.json declares', [...handlers.keys()].join(', '))
  check(lifecycle.length === 1, 'register() subscribes one lifecycle handler (child cleanup)')

  const ctx = { sessionId: 'selfcheck-session', runId: 'selfcheck-run', seat: 'main', cwd: pack }
  const viaAdapter = await handlers.get('word-count')({ text: 'alpha beta' }, ctx)
  check(viaAdapter.ok === true, 'adapter word-count returns {ok:true}', JSON.stringify(viaAdapter))
  check(viaAdapter.value?.words === 2, 'adapter returns the server-computed value through the public envelope', JSON.stringify(viaAdapter.value))
  check(ranInChild(viaAdapter.value), 'adapter result carries a pid that is NOT the caller\'s (execution is in the child)', JSON.stringify(viaAdapter.value))
  check(backendSrc.includes('signal: ctx?.signal'), 'adapter forwards ctx.signal into the MCP call')

  const emptyText = await handlers.get('word-count')({ text: '' }, ctx)
  check(emptyText.ok === false && /text/.test(String(emptyText.message)), 'a server-side tool error becomes {ok:false,message} for the model', JSON.stringify(emptyText))

  const status = await handlers.get('status')({}, ctx)
  check(status.ok === true && status.value?.server === 'running', 'status reports the live server', JSON.stringify(status.value))
  check(Array.isArray(status.value?.tools) && status.value.tools.includes('word-count'), 'status lists the tools the server advertises')
  const adapterChildPid = status.value?.pid
  check(typeof adapterChildPid === 'number' && adapterChildPid !== process.pid, 'status reports the child pid', String(adapterChildPid))

  const ctxLifecycle = lifecycle[0]
  ctxLifecycle({ type: 'before-quit' })
  check(await pidGone(adapterChildPid), 'before-quit closes the child (no orphan)', `pid=${adapterChildPid}`)
  const afterQuit = await handlers.get('status')({}, ctx)
  check(afterQuit.value?.server === 'stopped', 'status reports the stopped server after teardown', JSON.stringify(afterQuit.value))

  // ── 5. timeout + cancellation keep request ids honest ─────────────────────
  client = new McpClient({
    command: process.execPath,
    args: [join(pack, 'mcp-server.mjs')],
    cwd: pack,
    env: childEnv(),
    name: 'selfcheck',
    requestTimeoutMs: 150,
    closeGraceMs: 800,
  })
  const timedOut = await client.callTool('sleep', { ms: 30_000 })
  check(timedOut.ok === false && /timed out/i.test(timedOut.message), 'a slow call fails closed on the request timeout', JSON.stringify(timedOut))
  const afterTimeout = await client.callTool('word-count', { text: 'one two' })
  check(afterTimeout.ok === true && afterTimeout.value?.words === 2, 'the late answer to a timed-out request is dropped, not consumed by the next call', JSON.stringify(afterTimeout))

  const controller = new AbortController()
  const aborted = client.callTool('sleep', { ms: 30_000 }, { signal: controller.signal })
  setTimeout(() => controller.abort(), 100)
  const abortedResult = await aborted
  check(abortedResult.ok === false && /cancell?ed/i.test(abortedResult.message), 'ctx.signal abort cancels the call', JSON.stringify(abortedResult))
  check(client.running === true, 'the client stays usable after an abort')
  check(client.stderrTail.some((line) => /cancelled/i.test(line)), 'the child received notifications/cancelled', client.stderrTail.slice(-3).join(' | '))

  // Regression: an already-aborted signal must reject immediately instead of
  // registering a pending entry after onAbort has already run (which hung).
  const preAbortStarted = Date.now()
  const preAbortedResult = await client.callTool('sleep', { ms: 30_000 }, { signal: AbortSignal.abort() })
  const preAbortElapsed = Date.now() - preAbortStarted
  check(
    preAbortedResult.ok === false && /^cancelled:/.test(String(preAbortedResult.message)),
    'an already-aborted signal cancels the call immediately',
    JSON.stringify(preAbortedResult),
  )
  check(preAbortElapsed < 1_000, 'an already-aborted signal does not hang waiting for a timeout', `${preAbortElapsed}ms`)
  check(client.running === true, 'the client stays usable after a pre-aborted call')

  // Regression: a short per-call timeout must not starve the initialize handshake,
  // and a failed initialize must tear the child down so a later start() recovers.
  const flakyServer = join(pack, 'fixture-flaky-init.mjs')
  const flakyMarker = join(pack, '.flaky-init-marker')
  writeFileSync(
    flakyServer,
    [
      "import { existsSync, writeFileSync } from 'node:fs'",
      `const marker = ${JSON.stringify(flakyMarker)}`,
      'if (!existsSync(marker)) {',
      "  writeFileSync(marker, '1')",
      '  process.exit(1)',
      '}',
      "await import('./mcp-server.mjs')",
      '',
    ].join('\n'),
  )
  const shortClient = new McpClient({
    command: process.execPath,
    args: [flakyServer],
    cwd: pack,
    env: childEnv(),
    name: 'selfcheck-short-init',
    requestTimeoutMs: 120,
    closeGraceMs: 500,
  })
  let startupFailed = false
  try {
    await shortClient.start()
  } catch {
    startupFailed = true
  }
  check(startupFailed && shortClient.running === false, 'a failed initialize tears down the child and leaves the client not running', `running=${shortClient.running}`)
  let recoveryError = null
  try {
    await shortClient.start()
  } catch (err) {
    recoveryError = err
  }
  check(
    !recoveryError &&
      shortClient.running === true &&
      shortClient.protocolVersion === '2025-06-18' &&
      shortClient.serverInfo?.name === 'pack-private-mcp',
    'a short requestTimeoutMs completes initialize and recovers after a failed startup',
    recoveryError instanceof Error ? recoveryError.message : JSON.stringify(shortClient.serverInfo),
  )
  await shortClient.close()

  // ── 6. least privilege: no credential inheritance, and the probe is real ───
  const CANARY = 'FATIAO_SELFCHECK_CANARY'
  const canaryValue = 'sk-must-not-reach-the-child'
  const restore = process.env[CANARY]
  process.env[CANARY] = canaryValue
  try {
    const envKeys = childEnv()
    check(!(CANARY in envKeys), 'childEnv() drops a planted credential from the parent env', Object.keys(envKeys).join(', '))
    check(OS_ENV_ALLOWLIST.includes('PATH'), 'the allowlist still carries PATH (the child can run)')
    check(envKeys.ELECTRON_RUN_AS_NODE === '1', 'childEnv() sets ELECTRON_RUN_AS_NODE (execPath runs as Node, not a second app)')

    // A client built WHILE the canary is live, so the env snapshot really contains it.
    const sandboxed = new McpClient({
      command: process.execPath,
      args: [join(pack, 'mcp-server.mjs')],
      cwd: pack,
      env: childEnv(),
      name: 'selfcheck-sandboxed',
      requestTimeoutMs: 5_000,
      closeGraceMs: 800,
    })
    const probe = await sandboxed.callTool('env-audit', {})
    check(probe.ok === true, 'env-audit answers through the sandboxed client', JSON.stringify(probe))
    check(
      Array.isArray(probe.value?.keys) && !probe.value.keys.includes(CANARY),
      'the real child does NOT see the planted credential (spawned while it was live in the parent)',
      JSON.stringify(probe.value?.keys ?? []).slice(0, 200),
    )
    check(probe.value?.keys?.includes('PATH'), 'the real child still sees PATH')
    await sandboxed.close()

    // non-vacuity control: spawn the same server WITH the key leaked in → probe sees it
    const leaky = new McpClient({
      command: process.execPath,
      args: [join(pack, 'mcp-server.mjs')],
      cwd: pack,
      env: { ...baseEnv(), [CANARY]: canaryValue },
      name: 'selfcheck-leaky',
      requestTimeoutMs: 5_000,
      closeGraceMs: 800,
    })
    const leaked = await leaky.callTool('env-audit', {})
    check(leaked.ok === true && leaked.value?.keys?.includes(CANARY), 'NEGATIVE CONTROL: the same probe DOES see a leaked key (assertion is not vacuous)')
    await leaky.close()
  } finally {
    if (restore === undefined) delete process.env[CANARY]
    else process.env[CANARY] = restore
  }

  // ── 7. close is transport-level and leaves nothing behind ─────────────────
  const childPidBefore = client.pid
  await client.close()
  check(await pidGone(childPidBefore), 'close() reaps the child process', `pid=${childPidBefore}`)
  check(client.running === false, 'the closed client reports not running')
  await client.close()
  check(true, 'close() is idempotent')
  client = null
} catch (err) {
  check(false, 'selfcheck threw before finishing', err instanceof Error ? (err.stack ?? err.message) : String(err))
} finally {
  try {
    raw?.kill()
  } catch {
    /* gone */
  }
  try {
    await client?.close()
  } catch {
    /* gone */
  }
  try {
    rmSync(workRoot, { recursive: true, force: true })
  } catch {
    /* best effort */
  }
}

console.log(`\ninternalMcp.selfcheck: ${passed} passed, ${failures.length} failed`)
if (failures.length) {
  console.log('failed checks:')
  for (const f of failures) console.log(`  - ${f}`)
  process.exitCode = 1
}
