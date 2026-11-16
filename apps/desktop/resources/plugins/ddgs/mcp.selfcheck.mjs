#!/usr/bin/env node
// ddgs/mcp.selfcheck.mjs — real-subprocess MCP gate for the ddgs pack.
//
//   node --import tsx apps/desktop/resources/plugins/ddgs/mcp.selfcheck.mjs
//
// Why this file exists: the pack's execution used to be a custom JSONL loop. It
// is now a private stdio MCP server (`worker.py`) driven by `mcpClient.mjs`,
// with `backend.js` reduced to provisioning/config/UI/lifecycle. This gate
// proves the migration is REAL:
//   · it spawns the actual `worker.py` as a child process over OS pipes (no
//     mocked MCP frames, no stubbed client) and performs initialize /
//     notifications/initialized / tools/list / tools/call / ping against it;
//   · the upstream `ddgs` package is replaced by a deterministic fixture
//     (`DDGS_MCP_FIXTURE=tests/`, an explicit test-only hook in worker.py), so
//     no network, no provisioned venv and no real search engine is involved;
//   · negative controls assert the protocol/error/timeout paths actually fail:
//     the old custom-JSONL frame gets no answer, pre-initialize calls are
//     refused, unknown tools are JSON-RPC errors, upstream failures are
//     `isError` results (server survives), malformed frames get -32700, and a
//     hung call times out, kills the child and restarts cleanly;
//   · the pack backend is exercised end-to-end (fake bridge, fake ready venv
//     whose `python3` is a wrapper around the system interpreter): tool names,
//     option mapping, result shapes, config defaults, note/error paths, status
//     state/check/stop and least-privilege child env are all asserted.
//
// A skipped platform prints SKIP and never claims PASS.

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { McpStdioClient, childEnv } from './mcpClient.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const WORKER = join(HERE, 'worker.py')
const FIXTURE_DIR = join(HERE, 'tests')

let passed = 0
let failed = 0
let skipped = 0
const failures = []
const dirs = []

function check(name, cond, detail = '') {
  if (cond) {
    passed++
    console.log(`  ok   ${name}${detail ? ` — ${detail}` : ''}`)
  } else {
    failed++
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`)
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

function section(title) {
  console.log(`\n# ${title}`)
}

function skip(name, why) {
  skipped++
  console.log(`  SKIP ${name} — ${why}`)
}

function pythonExe() {
  for (const cand of [process.env.FATIAO_SELFCHECK_PYTHON, 'python3', 'python']) {
    if (!cand) continue
    const res = spawnSync(cand, ['-c', 'import sys; print(sys.version_info[0], sys.version_info[1])'], {
      encoding: 'utf-8',
    })
    if (res.status === 0 && /^3\s+/.test(String(res.stdout).trim())) return cand
  }
  return null
}

const PY = pythonExe()
if (!PY) {
  console.error('FAIL: no python3 interpreter on PATH — cannot run the ddgs MCP selfcheck')
  process.exit(1)
}
console.log(`pack    : ${HERE}`)
console.log(`python  : ${PY}`)

const fixtureEnv = { DDGS_MCP_FIXTURE: FIXTURE_DIR }

function makeClient() {
  return new McpStdioClient({
    python: PY,
    script: WORKER,
    cwd: HERE,
    env: fixtureEnv,
    log: process.env.DDGS_SELFCHECK_VERBOSE ? (line) => console.log(`    [mcp] ${line}`) : undefined,
    clientName: 'ddgs-selfcheck',
  })
}

/** Raw JSON-RPC pipe helper: proves the wire format without the pack client. */
function rawChild() {
  const proc = spawn(PY, [WORKER], {
    cwd: HERE,
    env: { ...childEnv(), ...fixtureEnv },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let buf = ''
  const frames = []
  const waiters = []
  proc.stdout.on('data', (b) => {
    buf += b.toString('utf-8')
    let idx
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) continue
      frames.push(line)
      const w = waiters.shift()
      if (w) w(line)
    }
  })
  return {
    proc,
    send: (frame) => proc.stdin.write((typeof frame === 'string' ? frame : JSON.stringify(frame)) + '\n'),
    next: (timeoutMs = 5000) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no MCP frame within ${timeoutMs}ms`)), timeoutMs)
        waiters.push((line) => {
          clearTimeout(timer)
          resolve(line)
        })
      }),
    close: () => {
      try {
        proc.stdin.end()
      } catch {
        /* ignore */
      }
      try {
        proc.kill()
      } catch {
        /* ignore */
      }
    },
    frames,
  }
}

function tempRoot(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

/** A "ready" fake venv: python3 wrapper that injects the fixture hook. */
function makeReadyVenv(dataRoot, meta) {
  const venvDir = join(dataRoot, 'ddgs', 'venv')
  const bin = join(venvDir, process.platform === 'win32' ? 'Scripts' : 'bin')
  mkdirSync(bin, { recursive: true })
  const pythonFile = join(bin, process.platform === 'win32' ? 'python.exe' : 'python3')
  if (process.platform === 'win32') {
    writeFileSync(pythonFile, `@echo off\r\nset DDGS_MCP_FIXTURE=${FIXTURE_DIR}\r\n"${PY}" %*\r\n`, 'utf-8')
  } else {
    writeFileSync(pythonFile, `#!/bin/sh\nexport DDGS_MCP_FIXTURE="${FIXTURE_DIR}"\nexec "${PY}" "$@"\n`, 'utf-8')
    chmodSync(pythonFile, 0o755)
  }
  writeFileSync(
    join(venvDir, '.fatiao-deps-ok'),
    JSON.stringify({ deps: ['ddgs==9.16.0'], at: new Date().toISOString() }) + '\n',
    'utf-8',
  )
  if (meta) {
    mkdirSync(join(dataRoot, 'agent', 'plugins', 'ddgs'), { recursive: true })
    writeFileSync(join(dataRoot, 'agent', 'plugins', 'ddgs', 'config.json'), JSON.stringify(meta), 'utf-8')
  }
  return venvDir
}

function fakeBridge() {
  const tools = new Map()
  return {
    tools,
    bridge: {
      registerTool: (name, fn) => tools.set(name, fn),
      registerIpcChannel: () => {},
      registerService: () => {},
      registerRetrieval: () => {},
      require: async () => {
        throw new Error('no host modules')
      },
      host: { call: async () => ({}) },
      onLifecycle: () => {},
    },
  }
}

async function waitFor(predicate, timeoutMs = 5000, stepMs = 25) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    if (predicate()) return true
    await new Promise((r) => setTimeout(r, stepMs))
  }
  return false
}

const thrown = (p) => p.then(() => null, (e) => e)

// ── 0. static shape: the pack still declares the same public surface ──

section('static pack surface')
const manifest = JSON.parse(readFileSync(join(HERE, 'plugin.json'), 'utf-8'))
const toolsJson = JSON.parse(readFileSync(join(HERE, 'tools.json'), 'utf-8'))
const toolNames = toolsJson.tools.map((t) => t.name).sort()
check('plugin.json id/version', manifest.id === 'ddgs' && /^\d+\.\d+\.\d+/.test(manifest.version), manifest.version)
check('public tools unchanged', JSON.stringify(toolNames) === JSON.stringify(['extract', 'search', 'status']), toolNames.join(','))
check('ui/client.js still present', existsSync(join(HERE, 'ui', 'client.js')))
const backendSrc = readFileSync(join(HERE, 'backend.js'), 'utf-8')
check(
  'backend.js keeps no engine logic (thin adapter)',
  !/from ['"]ddgs['"]/.test(backendSrc) && !/op_search|op_extract/.test(backendSrc),
)
const canary = 'FATIAO_SELFCHECK_SECRET_CANARY'
process.env[canary] = 'do-not-leak'
const polluted = childEnv()
delete process.env[canary]
check(
  'child env is least-privilege (no arbitrary secrets)',
  !(canary in polluted) && polluted['PYTHONUNBUFFERED'] === '1',
)

// ── 1. real MCP exchange through the pack client ──

section('real subprocess MCP handshake + tools')
{
  const client = makeClient()
  try {
    const info = await client.ensureReady(10_000)
    check('initialize: protocolVersion echoed', info.protocolVersion === '2025-11-25', info.protocolVersion)
    check('initialize: serverInfo', info.serverInfo?.name === 'fatiao-ddgs', JSON.stringify(info.serverInfo))
    check(
      'tools/list: internal tools',
      JSON.stringify((client.tools || []).map((t) => t.name).sort()) === JSON.stringify(['extract', 'search']),
      (client.tools || []).map((t) => t.name).join(','),
    )
    check(
      'tools/list: search requires query',
      JSON.stringify(client.tools.find((t) => t.name === 'search').inputSchema.required) === '["query"]',
    )
    check('ping over MCP', JSON.stringify(await client.request('ping', {}, 5000)) === '{}')

    const search = await client.callTool(
      'search',
      { query: 'fatiao mcp', backend: 'bing', 'max-results': 3, region: 'us-en' },
      { timeoutMs: 10_000 },
    )
    check('tools/call search: 3 rows', Array.isArray(search.results) && search.results.length === 3, `${search.results?.length} rows`)
    check(
      'tools/call search: row shape',
      /^fatiao mcp #1$/.test(search.results[0].title) && search.results[0].url === 'https://fixture.test/1',
    )
    const forwarded = JSON.parse(search.results[0].snippet)
    check(
      'tools/call search: options forwarded to upstream',
      forwarded.backend === 'bing' && forwarded.max_results === 3 && forwarded.region === 'us-en',
      JSON.stringify(forwarded),
    )

    const extract = await client.callTool(
      'extract',
      { url: 'https://fixture.test/article', format: 'text_plain' },
      { timeoutMs: 10_000 },
    )
    check(
      'tools/call extract: content + format',
      extract.content.startsWith('# fmt=text_plain') && extract.format === 'text_plain',
    )
    check('tools/call extract: url echoed', extract.url === 'https://fixture.test/article')

    const toolFailure = await thrown(client.callTool('search', { query: 'explode' }, { timeoutMs: 10_000 }))
    check('client surfaces isError as a rejection', !!toolFailure && /fixture engine exploded/.test(toolFailure.message), toolFailure?.message)
    const afterFailure = await client.callTool('search', { query: 'after failure' }, { timeoutMs: 10_000 })
    check('server survives a tool failure', afterFailure.results?.length === 3)
  } catch (err) {
    failed++
    const msg = err instanceof Error ? err.message : String(err)
    failures.push(`handshake with the real worker.py failed — ${msg}`)
    console.log(`  FAIL handshake with the real worker.py failed — ${msg}`)
  } finally {
    client.dispose()
  }
  check('dispose: child is gone', !client.alive)
}

// ── 2. negative controls (real protocol failures, not stubs) ──

section('negative controls')
{
  const raw = rawChild()
  try {
    // The pre-migration transport was {"id":N,"op":"search","args":{…}} — a REAL
    // MCP server must not answer it. The pre-init ping is the first reply, and
    // tools/list before initialize is refused: two independent negative controls.
    raw.send({ id: 100, op: 'search', args: { query: 'legacy' } })
    raw.send({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} })
    const first = JSON.parse(await raw.next(5000))
    check('legacy JSONL frame is not answered', first.id === 1 && JSON.stringify(first.result) === '{}', `first reply id=${first.id}`)

    raw.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
    const preInit = JSON.parse(await raw.next(5000))
    check('tools/list before initialize is refused', preInit.error?.code === -32002, preInit.error?.message)

    raw.send({ jsonrpc: '2.0', id: 3, method: 'initialize', params: { protocolVersion: '1999-01-01' } })
    const init = JSON.parse(await raw.next(5000))
    check('unknown protocolVersion falls back', init.result?.protocolVersion === '2025-11-25', init.result?.protocolVersion)
    raw.send({ jsonrpc: '2.0', method: 'notifications/initialized' })

    raw.send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'nope', arguments: {} } })
    const unknown = JSON.parse(await raw.next(5000))
    check(
      'unknown tool is a JSON-RPC error',
      unknown.error?.code === -32602 && /Unknown tool/.test(unknown.error?.message || ''),
      unknown.error?.message,
    )

    raw.send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'search', arguments: { query: 'explode' } } })
    const failedTool = JSON.parse(await raw.next(5000))
    check(
      'upstream failure becomes an isError result',
      failedTool.result?.isError === true && /RuntimeError: fixture engine exploded/.test(failedTool.result?.content?.[0]?.text || ''),
      failedTool.result?.content?.[0]?.text,
    )

    raw.send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'search', arguments: { query: 'after failure' } } })
    const after = JSON.parse(await raw.next(5000))
    check('server survives a tool failure', after.result?.isError === false && after.result?.structuredContent?.results?.length === 3)

    raw.send('{ this is not json')
    const parseErr = JSON.parse(await raw.next(5000))
    check('malformed frame → -32700', parseErr.error?.code === -32700, JSON.stringify(parseErr.error))

    raw.send({ jsonrpc: '2.0', method: 'some/notification', params: {} })
    raw.send({ jsonrpc: '2.0', id: 7, method: 'ping', params: {} })
    const afterNotification = JSON.parse(await raw.next(5000))
    check('notifications are never answered', afterNotification.id === 7, `id=${afterNotification.id}`)

    raw.send({ jsonrpc: '2.0', id: 8, method: 'no/such/method', params: {} })
    const noMethod = JSON.parse(await raw.next(5000))
    check('unknown method → -32601', noMethod.error?.code === -32601, noMethod.error?.message)

    // A stray upstream print must go to stderr; if it leaked to stdout it would
    // be the next "frame" and JSON.parse() below would fail.
    raw.send({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'search', arguments: { query: 'noisy' } } })
    const noisyLine = await raw.next(5000)
    let noisy = null
    try {
      noisy = JSON.parse(noisyLine)
    } catch {
      /* the assertion below reports the non-JSON stdout leak */
    }
    check(
      'upstream stdout noise cannot corrupt the protocol',
      noisy?.result?.isError === false && noisy?.result?.structuredContent?.results?.length === 3,
      noisy ? '' : `non-JSON stdout: ${noisyLine.slice(0, 60)}`,
    )

    raw.send({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'search', arguments: { query: 'none' } } })
    const noResults = JSON.parse(await raw.next(5000))
    check(
      'no-results path keeps note semantics',
      noResults.result?.isError === false &&
        noResults.result?.structuredContent?.results?.length === 0 &&
        /No results found/.test(noResults.result?.structuredContent?.note || ''),
      noResults.result?.structuredContent?.note,
    )
  } catch (err) {
    failed++
    const msg = err instanceof Error ? err.message : String(err)
    failures.push(`negative-control exchange failed — ${msg}`)
    console.log(`  FAIL negative-control exchange failed — ${msg}`)
  } finally {
    raw.close()
  }
}

section('timeout / restart')
{
  const client = makeClient()
  try {
    await client.ensureReady(10_000)
    const err = await thrown(client.callTool('search', { query: 'slow' }, { timeoutMs: 800 }))
    check('hung call rejects on timeout', !!err && /timed out after/.test(err.message), err?.message)
    check('timeout killed the MCP child', await waitFor(() => !client.alive, 3000))
    const fresh = await client.callTool('search', { query: 'after timeout' }, { timeoutMs: 10_000 })
    check('next call restarts a fresh child', fresh.results?.length === 3)
  } catch (err) {
    failed++
    const msg = err instanceof Error ? err.message : String(err)
    failures.push(`timeout/restart exchange failed — ${msg}`)
    console.log(`  FAIL timeout/restart exchange failed — ${msg}`)
  } finally {
    client.dispose()
  }
}

{
  const client = makeClient()
  try {
    await client.ensureReady(10_000)
    const ctrl = new AbortController()
    const p = client.callTool('search', { query: 'slow' }, { timeoutMs: 10_000, signal: ctrl.signal })
    setTimeout(() => ctrl.abort(), 150)
    const err = await thrown(p)
    check('abort rejects the in-flight call', !!err && /aborted/.test(err.message), err?.message)
    const ok = await client.callTool('search', { query: 'after abort' }, { timeoutMs: 10_000 }).catch((e) => ({ error: String(e) }))
    check('client still usable after abort', Array.isArray(ok.results) && ok.results.length === 3)
  } catch (err) {
    failed++
    const msg = err instanceof Error ? err.message : String(err)
    failures.push(`abort exchange failed — ${msg}`)
    console.log(`  FAIL abort exchange failed — ${msg}`)
  } finally {
    client.dispose()
  }
}

// ── 3. pack backend over the same real MCP child ──

section('backend adapter (real MCP subprocess through register())')
{
  const root = tempRoot('ddgs-mcp-check-')
  process.env.FATIAO_DATA_ROOT = root
  makeReadyVenv(root, { backend: 'wikipedia', 'max-results': 2, region: 'de', safesearch: 'off', timelimit: 'w' })

  const { tools, bridge } = fakeBridge()
  let dispose = null
  try {
    const mod = await import(pathToFileURL(join(HERE, 'backend.js')).href)
    dispose = await mod.register(bridge)
    check(
      'register(): tools.json names all registered',
      JSON.stringify([...tools.keys()].sort()) === JSON.stringify(toolNames),
      [...tools.keys()].join(','),
    )

    const state = await tools.get('status')({ action: 'state' })
    check(
      'status state: installed + engines preserved',
      state.installed === true && state.engines.length === 10 && state.status === 'ready',
      JSON.stringify({ status: state.status, engines: state.engines?.length }),
    )

    const search = await tools.get('search')({ query: 'backend path', 'max-results': 2 })
    check(
      'search: results sliced, count preserved',
      search.count === 3 && search.results.length === 2 && search.backend === 'wikipedia',
      JSON.stringify({ count: search.count, shown: search.results.length, backend: search.backend }),
    )
    const forwarded = JSON.parse(search.results[0].snippet)
    check(
      'search: options.json defaults reach upstream',
      forwarded.backend === 'wikipedia' &&
        forwarded.max_results === 2 &&
        forwarded.region === 'de' &&
        forwarded.safesearch === 'off' &&
        forwarded.timelimit === 'w',
      JSON.stringify(forwarded),
    )
    const aliased = await tools.get('search')({ query: 'alias', maxResults: 1 })
    check('search: kebab + camelCase aliases both accepted', aliased.results.length === 1)

    const note = await tools.get('search')({ query: 'none' })
    check(
      'search: note/empty preserved',
      note.count === 0 && Array.isArray(note.results) && /No results found/.test(note.note || ''),
      note.note,
    )

    const missing = await tools.get('search')({})
    check('search: missing query is a value error', missing.status === 'error' && missing.message === 'query is required')

    const failed = await thrown(tools.get('search')({ query: 'explode' }))
    check('search: upstream error still throws', !!failed && /fixture engine exploded/.test(failed.message), failed?.message)

    const ex = await tools.get('extract')({ url: 'https://fixture.test/a', 'max-chars': 500 })
    check(
      'extract: truncation preserved',
      ex.truncated === true && ex.chars > 500 && ex.content.length === 500,
      `chars=${ex.chars} len=${ex.content.length}`,
    )
    check('extract: format passed through', ex.format === 'text_markdown')
    const exBad = await thrown(tools.get('extract')({ url: 'https://fixture.test/explode' }))
    check('extract: failure still throws', !!exBad && /fixture extract exploded/.test(exBad.message), exBad?.message)

    const ctrl = new AbortController()
    const pendingSearch = tools.get('search')({ query: 'slow' }, { signal: ctrl.signal })
    setTimeout(() => ctrl.abort(), 150)
    const aborted = await thrown(pendingSearch)
    check('search: ctx.signal aborts the MCP call', !!aborted && /aborted/.test(aborted.message), aborted?.message)
    const afterAbort = await tools.get('search')({ query: 'after abort', 'max-results': 1 })
    check('search: usable after a host abort', afterAbort.results.length === 1)

    const checked = await tools.get('status')({ action: 'check' })
    check(
      'status check: real MCP ping',
      checked.status === 'ok' &&
        checked.pong === true &&
        checked.transport === 'mcp-stdio' &&
        JSON.stringify(checked.tools) === JSON.stringify(['search', 'extract']),
      JSON.stringify({ status: checked.status, protocolVersion: checked.protocolVersion }),
    )

    const stopped = await tools.get('status')({ action: 'stop' })
    check('status stop: MCP child stopped', stopped.worker === false && stopped.installed === true, JSON.stringify(stopped))
    const again = await tools.get('search')({ query: 'after stop', 'max-results': 1 })
    check('search: survives stop (fresh child)', again.results.length === 1)
  } catch (err) {
    failed++
    const msg = err instanceof Error ? err.message : String(err)
    failures.push(`backend adapter failed — ${msg}`)
    console.log(`  FAIL backend adapter failed — ${msg}`)
  } finally {
    dispose?.()
    delete process.env.FATIAO_DATA_ROOT
  }
}

// ── summary ──

for (const dir of dirs) {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    /* selfcheck cleanup */
  }
}
console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`)
if (failed) {
  for (const f of failures) console.error(`FAIL: ${f}`)
  process.exit(1)
}
