#!/usr/bin/env node
// mcp.selfcheck — the crawl4ai pack must speak real MCP to its own worker.
//
// Every assertion below reads a frame that actually came out of a spawned
// `worker.py` process, or a rejection produced by the pack's own client module
// talking to that process. No MCP response is stubbed and no scraping success is
// invented: on a machine without the pack venv the engine is genuinely missing,
// and the checks assert the honest failure (isError, actionable text, no
// `markdown` field) instead of a fake result.
//
// Sections
//   1. protocol   — a raw pipe to the shipped server: initialize, initialized,
//                   tools/list, ping, tools/call, unknown tool/method, parse
//                   error, not-initialized, cancellation, EOF shutdown.
//   2. client     — ./mcpClient.mjs against the same real server, plus the two
//                   failure paths (call timeout, child crash) exercised with a
//                   deliberately stubborn fixture child.
//   3. adapter    — backend.js registers exactly the tools.json surface and is
//                   wired to the MCP client instead of a private transport.
//   4. live       — only with a real engine: set FATIAO_CRAWL4AI_SELFCHECK_PYTHON
//                   to the pack venv python, or FATIAO_DATA_ROOT so the prepared
//                   <dataRoot>/crawl4ai/venv is picked up automatically. Runs a real
//                   fetch + crawl of a local HTTP page and an in-flight cancellation.

import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const workerPy = join(here, 'worker.py')
const manifest = JSON.parse(readFileSync(join(here, 'plugin.json'), 'utf8'))
const toolsJson = JSON.parse(readFileSync(join(here, 'tools.json'), 'utf8'))
const declaredTools = (toolsJson.tools || []).map((t) => t.name)

let pass = 0
let fail = 0
let skipped = 0

// A protocol regression must read as a counted FAIL, not as an unhandled throw
// halfway through the script (which would exit 1 with no summary line).
process.on('uncaughtException', (err) => {
  console.error('  FAIL: selfcheck crashed: ' + String(err?.stack || err).split('\n').slice(0, 4).join('\n        '))
  fail++
  console.log(`\nmcp.selfcheck: ${pass} pass / ${fail} fail / ${skipped} skip`)
  process.exit(1)
})
function ok(cond, label) {
  if (cond) {
    console.log('  pass: ' + label)
    pass++
  } else {
    console.error('  FAIL: ' + label)
    fail++
  }
}
function skip(label) {
  console.log('  skip: ' + label)
  skipped++
}
function section(name) {
  console.log('\n[' + name + ']')
}
/** Mirrors worker.py's detection so a claimed bundle can be verified independently. */
function hasChromiumBinary(root, depth = 0) {
  if (!root || depth > 4) return false
  if (existsSync(join(root, 'chromium-1243', 'INSTALLATION_COMPLETE'))) return true
  const names = new Set(['chrome.exe', 'headless_shell.exe', 'chrome', 'Google Chrome for Testing', 'Chromium'])
  let entries = []
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return false
  }
  for (const e of entries) {
    if (names.has(e.name)) return true
    if (e.isDirectory() && hasChromiumBinary(join(root, e.name), depth + 1)) return true
  }
  return false
}

function sameJson(a, b) {
  const canon = (v) => {
    if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']'
    if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}'
    return JSON.stringify(v)
  }
  return canon(a) === canon(b)
}

// ── interpreters ─────────────────────────────────────────────────────────────

function usablePython(bin) {
  if (!bin) return false
  const probe = spawnSync(bin, ['-c', 'import sys; sys.stdout.write("%d.%d" % sys.version_info[:2])'], { encoding: 'utf8', timeout: 60_000 })
  return probe.status === 0
}

/** Absolute interpreter path (a bare `python3` is useless as a venv symlink target). */
function resolvePython(bin) {
  if (!bin) return null
  const probe = spawnSync(bin, ['-c', 'import sys; sys.stdout.write(sys.executable)'], { encoding: 'utf8', timeout: 60_000 })
  if (probe.status !== 0) return null
  const out = String(probe.stdout || '').trim()
  return out || null
}

function pythonBin() {
  const explicit = process.env.FATIAO_CRAWL4AI_SELFCHECK_PYTHON
  if (explicit) return resolvePython(explicit)
  // A prepared pack venv (the real runtime) is preferred over the system python:
  // then sections 1-3 run against the interpreter the app actually uses.
  const dataRoot = process.env.FATIAO_DATA_ROOT
  if (dataRoot) {
    const venvPy = process.platform === 'win32'
      ? join(dataRoot, 'crawl4ai', 'venv', 'Scripts', 'python.exe')
      : join(dataRoot, 'crawl4ai', 'venv', 'bin', 'python3')
    if (existsSync(venvPy)) {
      const resolved = resolvePython(venvPy)
      if (resolved) return resolved
    }
  }
  for (const candidate of ['python3', 'python']) {
    const resolved = resolvePython(candidate)
    if (resolved) return resolved
  }
  return null
}

const python = pythonBin()
if (!python) {
  console.error('mcp.selfcheck: FAIL — no python interpreter found (the MCP server is python)')
  console.error('mcp.selfcheck: 0 pass / 1 fail / 0 skip')
  process.exit(1)
}
const engineAvailable = usablePython(python) && spawnSync(python, ['-c', 'import crawl4ai'], { encoding: 'utf8', timeout: 120_000 }).status === 0

// ── a raw MCP pipe: JSON-RPC 2.0 frames, one per line, no client library ─────

class McpPipe {
  constructor({ env = {}, cwd = here } = {}) {
    this.proc = spawn(python, [workerPy], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.pid = this.proc.pid
    this.frames = []
    this.waiters = []
    this.stderr = ''
    this.rawLines = 0
    this.badLines = []
    this.buf = ''
    this.proc.stdout.setEncoding('utf8')
    this.proc.stdout.on('data', (chunk) => {
      this.buf += chunk
      let idx
      while ((idx = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, idx)
        this.buf = this.buf.slice(idx + 1)
        if (!line.trim()) continue
        this.rawLines++
        let msg = null
        try {
          msg = JSON.parse(line)
        } catch {
          this.badLines.push(line.slice(0, 200))
          continue
        }
        const waiter = this.waiters.shift()
        if (waiter) waiter(msg)
        else this.frames.push(msg)
      }
    })
    this.proc.stderr.setEncoding('utf8')
    this.proc.stderr.on('data', (chunk) => {
      this.stderr = (this.stderr + chunk).slice(-8000)
    })
    this.exited = new Promise((resolve) => this.proc.on('close', (code, signal) => resolve({ code, signal })))
  }

  send(obj) {
    this.proc.stdin.write(JSON.stringify(obj) + '\n')
  }

  next(timeoutMs = 20_000) {
    if (this.frames.length) return Promise.resolve(this.frames.shift())
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const at = this.waiters.indexOf(waiter)
        if (at >= 0) this.waiters.splice(at, 1)
        reject(new Error('no frame within ' + timeoutMs + 'ms'))
      }, timeoutMs)
      const waiter = (msg) => {
        clearTimeout(timer)
        resolve(msg)
      }
      this.waiters.push(waiter)
    })
  }

  async request(id, method, params, timeoutMs = 20_000) {
    this.send({ jsonrpc: '2.0', id, method, params })
    const frame = await this.next(timeoutMs)
    if (frame.id !== id) throw new Error(`expected reply to id ${id}, got ${JSON.stringify(frame).slice(0, 160)}`)
    return frame
  }

  notify(method, params) {
    this.send({ jsonrpc: '2.0', method, params })
  }

  /** No frame at all within the window (notifications must never be answered). */
  async silent(ms = 250) {
    try {
      const frame = await this.next(ms)
      return { silent: false, frame }
    } catch {
      return { silent: true }
    }
  }

  async handshake(version = '2025-11-25') {
    const init = await this.request(1, 'initialize', { protocolVersion: version, capabilities: {}, clientInfo: { name: 'selfcheck', version: '1' } })
    this.notify('notifications/initialized', {})
    return init.result
  }

  async shutdown() {
    try {
      this.proc.stdin.end()
    } catch {
      /* already gone */
    }
    const done = await Promise.race([this.exited, new Promise((r) => setTimeout(() => r({ code: 'timeout' }), 8000))])
    if (done.code === 'timeout') {
      try {
        this.proc.kill('SIGKILL')
      } catch {
        /* ignore */
      }
    }
    return done
  }
}

const tmp = mkdtempSync(join(tmpdir(), 'crawl4ai-mcp-selfcheck-'))
const dataDir = join(tmp, 'data')

// ── 1. protocol ─────────────────────────────────────────────────────────────

section('1. protocol (raw pipe to the shipped worker.py)')
let pipe = new McpPipe({ env: { FATIAO_CRAWL4AI_DIR: dataDir } })

// Deliberately a *non-default* supported version: a server that hardcodes its
// own default (or ignores the request) fails this immediately.
const NEGOTIATED = '2025-03-26'
const init = await pipe.handshake(NEGOTIATED)
ok(init.protocolVersion === NEGOTIATED, 'initialize echoes the requested protocol version (' + NEGOTIATED + ')')
ok(init.serverInfo?.name === 'crawl4ai', 'serverInfo.name is crawl4ai')
ok(init.serverInfo?.version === manifest.version, 'serverInfo.version matches plugin.json')
ok(!!init.capabilities?.tools, 'capabilities.tools advertised')

const beforeList = await pipe.silent(250)
ok(beforeList.silent, 'notifications/initialized is never answered with a frame')

const list = (await pipe.request(2, 'tools/list', {})).result
const listedNames = (list.tools || []).map((t) => t.name)
ok(listedNames.length === declaredTools.length && listedNames.every((n, i) => n === declaredTools[i]), 'tools/list exposes exactly the tools.json surface: ' + declaredTools.join(','))
ok(
  (list.tools || []).every((t) => {
    const declared = toolsJson.tools.find((d) => d.name === t.name)
    return declared && sameJson(t.inputSchema, declared.parameters)
  }),
  'MCP inputSchema is byte-equal to the tools.json schema (one schema source)',
)

const ping = await pipe.request(3, 'ping', {})
ok(ping.error === undefined && sameJson(ping.result, {}), 'ping answers an empty result')

const check = await pipe.request(4, 'tools/call', { name: 'status', arguments: { action: 'check' } })
const checkValue = JSON.parse(check.result.content[0].text)
ok(check.result.isError === false, 'status action=check is not an error')
ok(/^\d+\.\d+/.test(String(checkValue.python?.version)), 'status reports the real interpreter: ' + checkValue.python?.version)
ok(checkValue.server?.protocol === NEGOTIATED, 'status reports the negotiated protocol, not a hardcoded default')
ok(typeof checkValue.engine?.installed === 'boolean', 'status reports whether crawl4ai is importable')
ok(checkValue.engine?.installed === true || typeof checkValue.engine?.error === 'string', 'a missing engine is reported with its import error, not hidden')
ok(typeof checkValue.browsers?.pack_chromium === 'boolean', 'status reports pack Chromium presence as a boolean')
// The label must not be fabricated in either direction: a bundle it claims is
// present has to exist on disk, and a machine without the payload must say false.
const browserPath = String(checkValue.browsers?.path || '')
const browserDirExists = browserPath !== '' && existsSync(browserPath)
ok(
  browserDirExists || checkValue.browsers?.pack_chromium === false,
  'no browsers dir on disk ⇒ pack_chromium is false, not fabricated (' + (browserDirExists ? browserPath : 'absent') + ')',
)
ok(
  checkValue.browsers?.pack_chromium !== true || (browserDirExists && hasChromiumBinary(browserPath)),
  'a pack Chromium reported present really is on disk',
)
ok(checkValue.pong === true, 'status action=check pongs')

const state = JSON.parse((await pipe.request(5, 'tools/call', { name: 'status', arguments: { action: 'state' } })).result.content[0].text)
ok(state.server?.pid === pipe.pid, 'the answering process is the spawned child (pid ' + pipe.pid + ')')

const lifecycle = await pipe.request(6, 'tools/call', { name: 'status', arguments: { action: 'install' } })
ok(lifecycle.result.isError === true, 'status action=install is refused by the server (lifecycle is adapter work)')
ok(/plugin\.crawl4ai\.status/.test(lifecycle.result.content[0].text), 'the refusal names the adapter call to use instead')

const noUrl = await pipe.request(7, 'tools/call', { name: 'fetch', arguments: {} })
ok(noUrl.result.isError === true && /url is required/.test(noUrl.result.content[0].text), 'fetch without a url is a tool error')

const crawlNoUrl = await pipe.request(8, 'tools/call', { name: 'crawl', arguments: {} })
ok(crawlNoUrl.result.isError === true && /url is required/.test(crawlNoUrl.result.content[0].text), 'crawl without a url is a tool error')

const scrape = await pipe.request(
  9,
  'tools/call',
  { name: 'fetch', arguments: { url: 'http://127.0.0.1:9/', 'out-dir': join(dataDir, 'out') } },
  180_000,
)
if (engineAvailable) {
  ok(scrape.result.isError === true && /browser unavailable|net::|ERR_|connection/i.test(scrape.result.content[0].text), 'an unreachable URL fails as a tool error (live engine)')
} else {
  const text = scrape.result.content[0].text
  ok(scrape.result.isError === true, 'fetch is a tool error on a machine without the engine')
  ok(/crawl4ai/i.test(text) && /install/i.test(text), 'the error says what is missing and how to fix it')
  let leaked = null
  try {
    leaked = JSON.parse(text)
  } catch {
    /* plain text error is the expected shape */
  }
  ok(!leaked || leaked.markdown === undefined, 'no markdown field is fabricated when the engine is missing')
}

const unknownTool = await pipe.request(10, 'tools/call', { name: 'definitely-not-a-tool', arguments: {} })
ok(unknownTool.error?.code === -32602, 'unknown tool → JSON-RPC -32602')

const unknownMethod = await pipe.request(11, 'bogus/method', {})
ok(unknownMethod.error?.code === -32601, 'unknown method → JSON-RPC -32601')

pipe.proc.stdin.write('this is not json\n')
const parseErr = await pipe.next()
ok(parseErr.error?.code === -32700, 'a malformed frame → JSON-RPC -32700 and the server keeps running')
const afterParse = await pipe.request(13, 'ping', {})
ok(afterParse.error === undefined, 'the server still answers after a malformed frame')

pipe.notify('notifications/cancelled', { requestId: 999_999, reason: 'selfcheck: unknown id' })
const afterCancel = await pipe.silent(250)
ok(afterCancel.silent, 'cancelling an unknown request id produces no frame and no crash')
const afterCancelPing = await pipe.request(14, 'ping', {})
ok(afterCancelPing.error === undefined, 'the server still answers after a stray cancellation')

ok(pipe.badLines.length === 0, 'every stdout line was a JSON-RPC frame (' + pipe.rawLines + ' lines, 0 stray)')
const closed = await pipe.shutdown()
ok(closed.code === 0, 'closing stdin shuts the server down cleanly (exit code ' + closed.code + ')')
ok(!/Traceback/.test(pipe.stderr), 'no python traceback on stderr during a clean session')

// initialize gate on a fresh child
pipe = new McpPipe({ env: { FATIAO_CRAWL4AI_DIR: dataDir } })
const early = await pipe.request(1, 'tools/list', {})
ok(early.error?.code === -32002, 'tools/list before initialize → -32002 (no implicit session)')
const fallback = await pipe.handshake('1999-01-01')
ok(fallback.protocolVersion === '2025-11-25', 'an unsupported protocol version falls back to the newest supported one')
await pipe.shutdown()

// ── 2. client ───────────────────────────────────────────────────────────────

section('2. client (pack mcpClient.mjs against the real server)')
const clientMod = await import(new URL('./mcpClient.mjs', import.meta.url).href)

const envProbe = clientMod.childEnv(
  { FATIAO_CRAWL4AI_DIR: dataDir },
  {
    PATH: '/usr/bin:/bin',
    HOME: '/home/someone',
    OPENAI_API_KEY: 'sk-should-not-leak',
    ANTHROPIC_API_KEY: 'sk-ant-should-not-leak',
    FATIAO_LLM_TOKEN: 'tok-should-not-leak',
    DATABASE_URL: 'postgres://secret',
  },
)
ok(envProbe.PATH === '/usr/bin:/bin' && envProbe.HOME === '/home/someone', 'childEnv keeps machine basics (PATH, HOME)')
ok(envProbe.FATIAO_CRAWL4AI_DIR === dataDir, 'childEnv applies explicit pack overrides')
ok(!('OPENAI_API_KEY' in envProbe) && !('ANTHROPIC_API_KEY' in envProbe) && !('FATIAO_LLM_TOKEN' in envProbe) && !('DATABASE_URL' in envProbe), 'childEnv drops provider credentials and unrelated secrets')
ok(envProbe.PYTHONUNBUFFERED === '1' && envProbe.PYTHONIOENCODING === 'utf-8', 'childEnv pins unbuffered utf-8 stdio')
const keysWithSecrets = Object.keys(clientMod.childEnv({}, process.env)).filter((k) => /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(k))
ok(keysWithSecrets.length === 0, 'no secret-looking variable survives the allowlist (checked against this machine)')

// Spawn-level proof, not just the helper: read the real child's own environment.
// /proc/<pid>/environ is the kernel's copy of what the process actually got, so a
// client that quietly forwards process.env fails here.
process.env.CRAWL4AI_SELFCHECK_FAKE_API_KEY = 'sk-selfcheck-must-not-leak'
const envClient = new clientMod.McpWorker({
  python,
  script: workerPy,
  cwd: here,
  env: { FATIAO_CRAWL4AI_DIR: dataDir },
  log: () => {},
})
await envClient.ready()
const childPid = envClient.proc?.pid
let childEnviron = null
try {
  childEnviron = childPid ? readFileSync('/proc/' + childPid + '/environ', 'utf8') : null
} catch {
  childEnviron = null
}
delete process.env.CRAWL4AI_SELFCHECK_FAKE_API_KEY
envClient.dispose()
if (!childEnviron) {
  skip('spawned-child environment inspection (needs /proc/<pid>/environ)')
} else {
  const childEnvKeys = childEnviron.split('\0').filter(Boolean).map((kv) => kv.slice(0, kv.indexOf('=')))
  ok(!childEnvKeys.includes('CRAWL4AI_SELFCHECK_FAKE_API_KEY'), 'a credential in the app environment is NOT inherited by the spawned worker')
  ok(childEnvKeys.includes('PATH'), 'the spawned worker still inherits PATH (the check is not vacuous)')
  ok(childEnviron.includes('FATIAO_CRAWL4AI_DIR='), 'explicit pack env does reach the spawned worker')
}

const client = new clientMod.McpWorker({
  python,
  script: workerPy,
  cwd: here,
  env: { FATIAO_CRAWL4AI_DIR: dataDir },
  client: { name: 'crawl4ai-selfcheck', version: '1' },
  log: () => {},
})
const readyInfo = await client.ready()
ok(readyInfo.protocolVersion === clientMod.PROTOCOL_VERSION, 'client negotiates ' + clientMod.PROTOCOL_VERSION)
ok(readyInfo.serverInfo?.name === 'crawl4ai', 'client sees the real serverInfo')
ok(readyInfo.tools.map((t) => t.name).join(',') === declaredTools.join(','), 'client tools/list matches tools.json')

const pingResult = await client.ping()
ok(sameJson(pingResult, {}), 'client ping round-trips')

const clientState = await client.callTool('status', { action: 'state' })
ok(clientState?.server?.name === 'crawl4ai', 'client tools/call returns the parsed tool value')

let clientScrapeError = null
try {
  await client.callTool('fetch', { url: 'http://127.0.0.1:9/', 'out-dir': join(dataDir, 'out') }, 120_000)
} catch (e) {
  clientScrapeError = e
}
if (engineAvailable) {
  ok(!!clientScrapeError, 'client rejects on an unreachable URL (live engine)')
} else {
  ok(!!clientScrapeError && /crawl4ai/i.test(clientScrapeError.message), 'client surfaces the missing-engine error verbatim: ' + String(clientScrapeError?.message).slice(0, 90))
}
ok(client.alive === true, 'the worker survives a failed tool call')
const afterError = await client.callTool('status', { action: 'state' })
ok(afterError?.server?.name === 'crawl4ai', 'the worker still answers after a failed tool call')

// failure paths, with a fixture child that answers the handshake then misbehaves
const fixturePath = join(tmp, 'stubborn-mcp-child.mjs')
writeFileSync(
  fixturePath,
  [
    'const mode = process.argv[2]',
    'let buf = ""',
    'const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n")',
    'process.stdin.setEncoding("utf8")',
    'process.stdin.on("data", (chunk) => {',
    '  buf += chunk',
    '  let i',
    '  while ((i = buf.indexOf("\\n")) >= 0) {',
    '    const line = buf.slice(0, i); buf = buf.slice(i + 1)',
    '    if (!line.trim()) continue',
    '    let msg = null; try { msg = JSON.parse(line) } catch { continue }',
    '    if (msg.id === undefined || msg.id === null) continue',
    '    if (msg.method === "initialize") reply(msg.id, { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "0" } })',
    '    else if (msg.method === "tools/list") reply(msg.id, { tools: [{ name: "fetch", inputSchema: { type: "object" } }] })',
    '    else if (msg.method === "ping") reply(msg.id, {})',
    '    else if (msg.method === "tools/call" && mode === "crash") process.exit(7)',
    '  }',
    '})',
    '',
  ].join('\n'),
)

const launcherPath = join(tmp, 'hang-launcher.mjs')
writeFileSync(launcherPath, `process.argv[2] = 'hang'\nawait import(${JSON.stringify(fixturePath)})\n`)
const hang = new clientMod.McpWorker({ python: process.execPath, script: launcherPath, cwd: tmp, log: () => {}, env: {} })
await hang.ready()
const startedAt = Date.now()
let timeoutError = null
try {
  await hang.callTool('fetch', { url: 'http://127.0.0.1:9/' }, 1200)
} catch (e) {
  timeoutError = e
}
const elapsed = Date.now() - startedAt
ok(/timed out after 1s \(fetch\)/.test(String(timeoutError?.message)), 'a hung call rejects with the preserved timeout text: ' + String(timeoutError?.message))
ok(elapsed >= 1000 && elapsed < 15_000, 'the timeout fires on budget (' + elapsed + 'ms)')
ok(hang.alive === false, 'a timed-out call kills the worker so the next call starts clean')

const launcherCrash = join(tmp, 'crash-launcher.mjs')
writeFileSync(launcherCrash, `process.argv[2] = 'crash'\nawait import(${JSON.stringify(fixturePath)})\n`)
const crash = new clientMod.McpWorker({ python: process.execPath, script: launcherCrash, cwd: tmp, log: () => {}, env: {} })
await crash.ready()
let crashError = null
try {
  await crash.callTool('fetch', { url: 'http://127.0.0.1:9/' }, 20_000)
} catch (e) {
  crashError = e
}
ok(/python worker exited/.test(String(crashError?.message)), 'a dying worker rejects pending calls with the preserved exit text')

client.dispose()
ok(client.alive === false, 'dispose() stops the server process')

// ── 3. adapter ──────────────────────────────────────────────────────────────

section('3. adapter (backend.js registration surface)')
const backendSource = readFileSync(join(here, 'backend.js'), 'utf8')
ok(backendSource.includes("from './mcpClient.mjs'"), 'backend.js imports the MCP client')
ok(!/new PyWorker\(/.test(backendSource), 'backend.js no longer spawns the private transport directly')
ok(/callTool\('fetch'/.test(backendSource) && /callTool\('crawl'/.test(backendSource), 'fetch/crawl go through MCP tools/call')
ok(backendSource.includes('FETCH_TIMEOUT_MS = 90_000') && backendSource.includes('CRAWL_TIMEOUT_MS = 115_000'), 'call budgets are unchanged (90s fetch / 115s crawl)')
ok(backendSource.includes('PLAYWRIGHT_BROWSERS_PATH') && backendSource.includes('FATIAO_CRAWL4AI_DIR'), 'the worker still gets its browsers + data env')

const workerSource = readFileSync(workerPy, 'utf8')
ok(!/async def dispatch\(req, data_dir\)/.test(workerSource), 'the private op-dispatch loop is gone')
ok(/"op":/.test(workerSource) === false, 'no private {"op"} dialect left in worker.py')
ok(/tools\/call/.test(workerSource) && /initialize/.test(workerSource) && /tools\/list/.test(workerSource), 'worker.py implements the MCP methods it claims')
ok(workerSource.includes('def _pack_chromium_ready(') && workerSource.includes('order = [None]'), 'pack-Chromium preference survives the rewrite')

const backend = await import(new URL('./backend.js', import.meta.url).href)
const registered = []
const lifecycleHooks = []
const bridge = {
  registerTool(name, fn) {
    registered.push({ name, fn })
  },
  onLifecycle(fn) {
    lifecycleHooks.push(fn)
  },
}
const dispose = await backend.register(bridge)
ok(registered.map((r) => r.name).join(',') === declaredTools.join(','), 'register() exposes exactly ' + declaredTools.join(','))
ok(registered.every((r) => typeof r.fn === 'function'), 'every registered tool is callable')
ok(lifecycleHooks.length === 1, 'register() wires one lifecycle hook')
ok(typeof dispose === 'function', 'register() returns a dispose function')
dispose()

// ── 3b. adapter end-to-end through a real MCP round trip ────────────────────
//
// A fake venv (real system python + the shipped deps marker) is enough for the
// adapter to pass its readiness gate, so `fetch`/`status` run the whole path:
// register() → getWorker() → spawn worker.py → MCP handshake → tools/call.
// The crawl engine is genuinely absent here, so the assertions are about the
// honest failure and about the live status round trip — never a fake scrape.

section('3b. adapter end-to-end (fake venv, real MCP subprocess)')
const fakeRoot = join(tmp, 'appdata')
const fakeVenv = join(fakeRoot, 'crawl4ai', 'venv')
mkdirSync(process.platform === 'win32' ? join(fakeVenv, 'Scripts') : join(fakeVenv, 'bin'), { recursive: true })
const fakePython = process.platform === 'win32' ? join(fakeVenv, 'Scripts', 'python.exe') : join(fakeVenv, 'bin', 'python3')
try {
  symlinkSync(python, fakePython)
} catch {
  copyFileSync(python, fakePython)
}
writeFileSync(join(fakeVenv, '.fatiao-deps-ok'), JSON.stringify({ deps: ['crawl4ai==0.9.3'] }))
process.env.FATIAO_DATA_ROOT = fakeRoot

const reg2 = []
const bridge2 = { registerTool: (name, fn) => reg2.push({ name, fn }), onLifecycle: () => {} }
const dispose2 = await backend.register(bridge2)
const tools2 = Object.fromEntries(reg2.map((t) => [t.name, t.fn]))
ok(reg2.length === 3, 'the adapter mounts fetch/crawl/status against a ready runtime')

const stateOut = await tools2.status({ action: 'state' })
ok(stateOut.installed === true, 'status action=state sees the runtime as installed')

const checkOut = await tools2.status({ action: 'check' })
ok(checkOut.status === 'ok' && checkOut.pong === true, 'status action=check completes a real MCP handshake + ping + tools/call')
ok((checkOut.mcp?.tools || []).join(',') === declaredTools.join(','), 'the adapter reports the MCP tool list it actually got')
ok(checkOut.mcp?.protocolVersion === '2025-11-25', 'the adapter negotiated the current MCP protocol version')
ok(checkOut.mcp?.engine?.installed === engineAvailable, 'the adapter reports the engine state truthfully')

let adapterFetchError = null
try {
  await tools2.fetch({ url: 'http://127.0.0.1:9/' })
} catch (e) {
  adapterFetchError = e
}
if (engineAvailable) {
  ok(!!adapterFetchError, 'adapter fetch fails loudly on an unreachable URL (live engine)')
} else {
  ok(/crawl4ai is not importable/.test(String(adapterFetchError?.message)), 'adapter fetch fails loudly when the engine is missing: ' + String(adapterFetchError?.message).slice(0, 80))
}
const stillUp = await tools2.status({ action: 'state' })
ok(stillUp.worker === true, 'the adapter keeps one long-lived MCP worker across calls')

const stopped = await tools2.status({ action: 'stop' })
ok(stopped.worker === false, 'status action=stop disposes the MCP worker')
const afterStop = await tools2.status({ action: 'state' })
ok(afterStop.worker === false, 'a stopped worker is not resurrected by a state query')
dispose2()
delete process.env.FATIAO_DATA_ROOT

// ── 4. live engine (optional) ───────────────────────────────────────────────

section('4. live scrape (needs a real crawl4ai + browser)')
if (!engineAvailable) {
  skip('live fetch/crawl — set FATIAO_CRAWL4AI_SELFCHECK_PYTHON to the pack venv python to run this section')
  skip('live in-flight cancellation — same reason')
} else {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html><body><h1>mcp selfcheck marker 4217</h1><p>real browser render</p><a href="/second">next</a></body></html>')
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = 'http://127.0.0.1:' + server.address().port

  const live = new clientMod.McpWorker({
    python,
    script: workerPy,
    cwd: here,
    env: { FATIAO_CRAWL4AI_DIR: dataDir },
    log: () => {},
  })
  const fetched = await live.callTool('fetch', { url: base + '/', 'out-dir': join(dataDir, 'live') }, 120_000)
  ok(/mcp selfcheck marker 4217/.test(JSON.stringify(fetched)), 'live fetch returns the rendered page text')
  ok(fetched?.effective?.url === base + '/' || fetched?.url === base + '/', 'live fetch echoes the effective params')

  const crawled = await live.callTool('crawl', { url: base + '/', 'out-dir': join(dataDir, 'live-crawl'), 'max-pages': 2, 'time-budget': 30 }, 150_000)
  ok(existsSync(join(dataDir, 'live-crawl', 'index.md')), 'live crawl writes index.md')
  ok((crawled?.pages || []).length >= 1 && (crawled.pages || []).some((p) => p.file && existsSync(p.file)), 'live crawl writes one markdown file per page')

  const cancelPipe = new McpPipe({ env: { FATIAO_CRAWL4AI_DIR: dataDir } })
  await cancelPipe.handshake()
  cancelPipe.send({ jsonrpc: '2.0', id: 90, method: 'tools/call', params: { name: 'crawl', arguments: { url: base + '/', 'out-dir': join(dataDir, 'cancel'), 'time-budget': 60 } } })
  await new Promise((r) => setTimeout(r, 400))
  cancelPipe.notify('notifications/cancelled', { requestId: 90, reason: 'selfcheck' })
  let cancelFrame = null
  try {
    const frame = await cancelPipe.next(20_000)
    if (frame.id === 90) cancelFrame = frame
  } catch {
    /* no frame: cancellation accepted silently */
  }
  ok(cancelFrame === null || cancelFrame.error?.code === -32800, 'an in-flight call can be cancelled (-32800 or no frame)')
  const cancelPing = await cancelPipe.request(91, 'ping', {})
  ok(cancelPing.error === undefined, 'the server survives a cancelled call')
  await cancelPipe.shutdown()

  live.dispose()
  server.close()
}

// ── 5. stub-engine subprocess suite ─────────────────────────────────────────
//
// tests/test_worker_mcp.py spawns the same real server with a stubbed crawl4ai
// library and asserts the *success* shapes (payload, out-dir files, screenshot
// naming, truncation, crawl index) that cannot be produced on a box with no
// browser. The MCP exchange there is real; only the library is stubbed.

section('5. stub-engine subprocess suite (success-path shapes)')
const pySuite = spawnSync(python, [join(here, 'tests', 'test_worker_mcp.py')], { encoding: 'utf8', timeout: 300_000 })
if (pySuite.status === null) {
  ok(false, 'tests/test_worker_mcp.py did not finish: ' + String(pySuite.error?.message || 'unknown'))
} else {
  if (pySuite.status !== 0) console.error((pySuite.stdout || '') + (pySuite.stderr || ''))
  const summary = /test_worker_mcp: (\d+) pass \/ (\d+) fail/.exec(pySuite.stdout || '')
  ok(pySuite.status === 0 && summary && Number(summary[2]) === 0, 'tests/test_worker_mcp.py passes (' + (summary ? summary[1] + ' checks' : 'no summary line') + ')')
}

try {
  rmSync(tmp, { recursive: true, force: true })
} catch {
  /* temp dir cleanup is best effort */
}

console.log(`\nmcp.selfcheck: ${pass} pass / ${fail} fail / ${skipped} skip`)
process.exit(fail ? 1 : 0)
