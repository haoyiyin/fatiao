#!/usr/bin/env node
// cf-publish/mcp.selfcheck.mjs — the MCP *behaviour* gate, plain node, offline.
//
// `backend.selfcheck.mjs` proves the adapter's wiring and the tunnel state machine.
// This file proves the thing that migration actually hinges on: the pack's tunnel
// operations live in a REAL MCP server process, spoken to over REAL pipes, and the
// adapter is nothing but a forwarder. So every check here spawns a process:
//
//   part A — protocol, against `mcp/server.mjs` directly, with a raw client written
//            in this file (no import of mcp/client.mjs: the transport must be
//            validated by something that does not share its assumptions).
//   part B — the shipped adapter (`../backend.js`) driving a `tools/call` through a
//            spawned server, with the child tree inspected: cloudflared's parent
//            must be the server, not the process that loaded backend.js. Also the
//            first-call path (a cold adapter fires initialize + tools/call back to
//            back) and the packaged shape of the pipe: this pack ships as a
//            workshop item under <install>/resources/plugins/…, so the server is
//            spawned by absolute path from a non-asar directory, never through a
//            shell or a repo-relative path.
//
// Fixtures: cloudflared is absent from a clean clone (bin/ is gitignored), and no
// check here reaches the network. Instead a stub POSIX script stands in for
// cloudflared: it prints the quick-tunnel banner, optionally registers a
// connection, optionally dies, and ignores SIGINT so a kill really has to happen.
// The points proven are lifecycle ones — spawn, readiness, cap, stop, cancel,
// timeout, teardown — none of which need a public tunnel.
//
// run: node apps/desktop/resources/plugins/cf-publish/mcp.selfcheck.mjs

import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SERVER = join(HERE, 'mcp', 'server.mjs')

let passed = 0
const failures = []
const dirs = []

function assert(cond, msg) {
  if (!cond) throw new Error(msg)
}

async function checkAsync(name, fn) {
  try {
    await fn()
    passed++
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    // A leaked child would fail the *next* check with a confusing message.
    try {
      await disposeAdapter()
      clearEnv()
    } catch {
      /* cleanup never masks a real failure */
    }
  }
}

function tmpDir(prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(d)
  return d
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Is `pid` still alive? (POSIX: kill 0 throws ESRCH for a reaped process.) */
function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitGone(pid, timeoutMs = 6000) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    if (!alive(pid)) return true
    await sleep(50)
  }
  return !alive(pid)
}

// ── env helpers ──

const ENV_KEYS = ['CLOUDFLARED_PATH', 'FATIAO_DATA_ROOT', 'FATIAO_CF_READY_TIMEOUT_MS']
function setEnv(vars) {
  for (const [k, v] of Object.entries(vars)) {
    if (!ENV_KEYS.includes(k)) throw new Error(`refusing to set unexpected env ${k}`)
    if (v === undefined || v === null) delete process.env[k]
    else process.env[k] = v
  }
}
function clearEnv() {
  for (const k of ENV_KEYS) delete process.env[k]
}

/**
 * A stub cloudflared. `mode`:
 *   'ready'   — banner + registered connection, then idles
 *   'dialing' — banner only (URL published, no connector yet)
 *   'dead'    — logs an error and exits 3 (never a URL)
 * The pid file lets the test prove the process really existed and really died.
 */
function stubBinary(mode) {
  const dir = tmpDir('cf-publish-mcp-stub-')
  const stub = join(dir, 'cloudflared')
  const log = join(dir, 'pids')
  const envFile = join(dir, 'env.txt')
  const cwdFile = join(dir, 'cwd.txt')
  // Record pid + the whole environment it was handed, so both the lifecycle and
  // the least-privilege claim are checkable from outside the process. The cwd is
  // recorded too: a caller cwd must be honoured, and a stale one must not be
  // handed to spawn() at all.
  const lines = [
    '#!/bin/sh',
    `echo $$ >> ${JSON.stringify(log)}`,
    `env > ${JSON.stringify(envFile)}`,
    `pwd > ${JSON.stringify(cwdFile)}`,
  ]
  if (mode === 'ready' || mode === 'dialing') {
    lines.push('echo "2026-01-01T00:00:00Z INF Requesting new quick Tunnel on trycloudflare.com..."')
    lines.push('echo "2026-01-01T00:00:02Z INF |  https://mcp-selfcheck-words.trycloudflare.com  |"')
  }
  if (mode === 'ready') {
    lines.push('echo "2026-01-01T00:00:03Z INF Registered tunnel connection connIndex=0 location=iad20 protocol=quic"')
  }
  if (mode === 'dead') {
    lines.push('echo "2026-01-01T00:00:04Z ERR failed to dial edge: no route"')
    lines.push('exit 3')
  } else {
    // Ignore SIGINT: a stop must be a real SIGTERM, not a signal the stub shrugs off.
    lines.push('trap "" INT', 'while true; do sleep 0.2; done')
  }
  writeFileSync(stub, lines.join('\n'))
  chmodSync(stub, 0o755)
  return { stub, dir, pidLog: log, envFile, cwdFile }
}

function pidsFrom(log) {
  try {
    return readFileSync(log, 'utf-8')
      .split('\n')
      .map((x) => Number(x.trim()))
      .filter((n) => Number.isInteger(n) && n > 1)
  } catch {
    return []
  }
}

// ── part A: a raw MCP client over pipes (deliberately not mcp/client.mjs) ──

function connectRaw(env) {
  const proc = spawn(process.execPath, ['--no-warnings', SERVER], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const pending = new Map()
  const seen = []
  let buf = ''
  let nextId = 1
  let stderr = ''
  let exited = null

  proc.stdout.setEncoding('utf8')
  proc.stdout.on('data', (chunk) => {
    buf += chunk
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      if (!line.trim()) continue
      let msg = null
      try {
        msg = JSON.parse(line)
      } catch {
        seen.push({ unparseable: line })
        continue
      }
      seen.push(msg)
      if (msg.id !== undefined && msg.id !== null && pending.has(msg.id)) {
        const { resolve } = pending.get(msg.id)
        pending.delete(msg.id)
        resolve(msg)
      }
    }
  })
  proc.stderr.setEncoding('utf8')
  proc.stderr.on('data', (c) => {
    stderr += c
  })
  proc.on('exit', (code, signal) => {
    exited = { code, signal, stderr }
    for (const [, { resolve }] of pending) resolve({ exited })
    pending.clear()
  })

  function send(message) {
    proc.stdin.write(JSON.stringify(message) + '\n')
  }
  function raw(line) {
    proc.stdin.write(line)
  }
  function request(method, params, timeoutMs = 15000) {
    const id = nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`${method} timed out`))
      }, timeoutMs)
      if (timer.unref) timer.unref()
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer)
          resolve(msg)
        },
      })
      send({ jsonrpc: '2.0', id, method, params })
    })
  }
  async function handshake({ withInitialized = true } = {}) {
    const res = await request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      clientInfo: { name: 'cf-publish-mcp-selfcheck', version: '1.0.0' },
    })
    if (withInitialized) send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
    return res
  }
  return {
    proc,
    seen,
    request,
    send,
    raw,
    handshake,
    get stderr() {
      return stderr
    },
    get exited() {
      return exited
    },
    async shutdown() {
      try {
        proc.stdin.end()
      } catch {
        /* already gone */
      }
      if (!exited) await new Promise((resolve) => proc.once('exit', resolve))
      try {
        proc.kill('SIGKILL')
      } catch {
        /* already gone */
      }
    },
  }
}

const META = { 'fatiao/ctx': { sessionId: 'session-A', runId: 'run-1', seat: 'main', cwd: '/tmp' } }

// ── A1: the process is a real MCP server ──

await checkAsync('server answers initialize/tools/list with MCP shapes (real process, real pipes)', async () => {
  const root = tmpDir('cf-publish-mcp-init-')
  const c = connectRaw({ FATIAO_DATA_ROOT: root })
  try {
    const init = await c.handshake()
    assert(init.result, `initialize must succeed, got ${JSON.stringify(init)}`)
    assert(init.result.protocolVersion === '2024-11-05', `protocolVersion: ${init.result.protocolVersion}`)
    assert(init.result.serverInfo?.name === 'cf-publish', `serverInfo.name: ${JSON.stringify(init.result.serverInfo)}`)
    assert(init.result.capabilities?.tools, 'the server must advertise tool capability')

    const list = await c.request('tools/list', {})
    const names = (list.result?.tools || []).map((t) => t.name)
    assert(
      JSON.stringify(names.slice().sort()) === JSON.stringify(['publish-service', 'publish-status', 'stop-publish']),
      `tools/list names: ${names.join(',')}`,
    )

    // The server's own names must equal what tools.json tells the host to expect.
    const declared = JSON.parse(readFileSync(join(HERE, 'tools.json'), 'utf-8')).tools.map((t) => t.name).sort()
    assert(JSON.stringify(declared) === JSON.stringify(names.slice().sort()), 'tools.json drifted from tools/list')

    for (const tool of list.result.tools) {
      assert(tool.inputSchema && tool.inputSchema.type === 'object', `tool ${tool.name} needs an object inputSchema`)
      assert(typeof tool.description === 'string' && tool.description.length > 8, `tool ${tool.name} needs a description`)
    }

    // ping is part of MCP and costs nothing to get right.
    const ping = await c.request('ping', {})
    assert(ping.result && !ping.error, 'ping must return an empty result')
  } finally {
    await c.shutdown()
  }
})

// ── A2: the initialized gate and protocol error codes ──

await checkAsync('tools/* before initialize is refused; unknown method is -32601; bad JSON is -32700', async () => {
  const root = tmpDir('cf-publish-mcp-errors-')
  const c = connectRaw({ FATIAO_DATA_ROOT: root })
  try {
    const early = await c.request('tools/list', {})
    assert(early.error, 'tools/list must be refused before initialize')
    assert(early.error.code === -32002, `expected -32002 not-initialized, got ${JSON.stringify(early.error)}`)

    await c.handshake()

    const unknownMethod = await c.request('tools/nonexistent', {})
    assert(unknownMethod.error?.code === -32601, `expected -32601, got ${JSON.stringify(unknownMethod.error)}`)

    const unknownTool = await c.request('tools/call', { name: 'no-such-tool', arguments: {}, _meta: META })
    assert(unknownTool.error?.code === -32602, `expected -32602, got ${JSON.stringify(unknownTool.error)}`)

    // Malformed JSON: the server must not die, and must report a parse error.
    c.raw('{ this is not json\n')
    await sleep(150)
    const parseError = c.seen.find((m) => m.error && m.error.code === -32700)
    assert(parseError, `expected a -32700 parse error, saw ${JSON.stringify(c.seen.slice(-3))}`)

    // …and stay usable afterwards.
    const after = await c.request('tools/call', { name: 'publish-status', arguments: {} })
    assert(after.result && !after.error, 'the server must survive a malformed line')

    // An invalid call context is a protocol error, not a silent default.
    for (const badMeta of [
      { 'fatiao/ctx': 'nope' },
      { 'fatiao/ctx': { sessionId: 42 } },
      { 'fatiao/ctx': { seat: 'root' } },
      { 'fatiao/ctx': { cwd: 'relative/path' } },
    ]) {
      const res = await c.request('tools/call', { name: 'publish-status', arguments: {}, _meta: badMeta })
      assert(res.error?.code === -32602, `bad ctx ${JSON.stringify(badMeta)} must be -32602, got ${JSON.stringify(res)}`)
    }
  } finally {
    await c.shutdown()
  }
})

// ── A3: publish spawns a real child, inside the server process ──

await checkAsync('publish-service spawns cloudflared from the server process and reports the URL', async () => {
  const root = tmpDir('cf-publish-mcp-publish-')
  const { stub, pidLog, envFile } = stubBinary('ready')
  const c = connectRaw({ FATIAO_DATA_ROOT: root, CLOUDFLARED_PATH: stub })
  try {
    await c.handshake()
    const res = await c.request('tools/call', {
      name: 'publish-service',
      arguments: { target: '3000' },
      _meta: META,
    })
    assert(res.result, `tools/call must return a result, got ${JSON.stringify(res)}`)
    assert(res.result.isError !== true, `publish failed: ${res.result.content?.[0]?.text}`)
    const text = res.result.content.map((x) => x.text).join('\n')
    assert(text.includes('https://mcp-selfcheck-words.trycloudflare.com'), `tool text lost the URL: ${text}`)
    assert(text.includes('127.0.0.1:3000'), `tool text lost the target: ${text}`)

    // The tunnel snapshot is machine-readable for the adapter, the text is for the model.
    const tunnel = res.result._meta?.tunnel
    assert(tunnel?.url === 'https://mcp-selfcheck-words.trycloudflare.com', `_meta.tunnel.url: ${JSON.stringify(tunnel)}`)
    assert(tunnel.ready === true, `_meta.tunnel.ready: ${JSON.stringify(tunnel)}`)
    assert(tunnel.caller?.sessionId === 'session-A', 'the call context must be recorded on the tunnel')

    const pids = pidsFrom(pidLog)
    assert(pids.length === 1, `expected exactly one stub spawn, saw ${pids.join(',')}`)
    const childPid = pids[0]
    const serverPid = c.proc.pid
    assert(alive(childPid), 'cloudflared must still be running when the tool says it is')
    assert(childPid !== serverPid, 'cloudflared must be a child of the server, not the server itself')

    // Least privilege: the child env is the allowlist, not the host's whole env.
    const childEnvText = readFileSync(envFile, 'utf-8')
    assert(!/FATIAO_TEST_SECRET|OPENAI_API_KEY|ANTHROPIC_API_KEY/.test(childEnvText), 'a host secret leaked into cloudflared')

    // status is served by the same process, so it sees the same tunnel.
    const snap = await c.request('tools/call', { name: 'publish-status', arguments: {} })
    assert(snap.result._meta?.snapshot?.count === 1, 'status must report the live tunnel')

    // …and stop really reaps it.
    const stop = await c.request('tools/call', { name: 'stop-publish', arguments: {} })
    assert(stop.result._meta?.count === 1, `stop should report one stopped tunnel: ${JSON.stringify(stop.result._meta)}`)
    assert(await waitGone(childPid), `stop must kill cloudflared (pid ${childPid} still alive)`)
  } finally {
    await c.shutdown()
  }
})

await checkAsync('the server is a plain node script: absolute path, no shell, no host env needed', async () => {
  // How the packaged app launches it. resources/plugins ships as a workshop item
  // outside app.asar (electron-builder extraResources, filter excludes cf-publish
  // from the bundled installer), so SERVER_PATH is a real absolute file under
  // <install>/resources/plugins/cf-publish/mcp/ — never a repo-relative path, an
  // asar member, or a command string a shell would re-parse.
  assert(isAbsolute(SERVER), `the server path must be absolute, got ${SERVER}`)
  assert(existsSync(SERVER), 'the server file must exist at that path')
  assert(SERVER.endsWith(join('mcp', 'server.mjs')), `unexpected server path: ${SERVER}`)
  // …and it really is this pack's server, not some other file that happens to match.
  const packRoot = dirname(dirname(SERVER))
  assert(existsSync(join(packRoot, 'plugin.json')), `the server must live inside a pack dir, got ${packRoot}`)
  assert(
    JSON.parse(readFileSync(join(packRoot, 'plugin.json'), 'utf-8')).id === 'cf-publish',
    `the server must belong to cf-publish, got ${packRoot}`,
  )

  const root = tmpDir('cf-publish-mcp-standalone-')
  const { stub } = stubBinary('ready')
  // Spawned exactly like a packaged install would: absolute script path, a cwd that
  // is NOT the pack (nothing may resolve relative to it), and a minimal env.
  const proc = spawn(process.execPath, ['--no-warnings', SERVER], {
    cwd: root,
    env: { PATH: process.env.PATH || '', HOME: root, FATIAO_DATA_ROOT: root, CLOUDFLARED_PATH: stub },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const seen = []
  let buf = ''
  proc.stdout.setEncoding('utf8')
  proc.stdout.on('data', (chunk) => {
    buf += chunk
    const parts = buf.split('\n')
    buf = parts.pop() || ''
    for (const line of parts) {
      if (line.trim()) seen.push(JSON.parse(line))
    }
  })
  try {
    proc.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } }) +
        '\n',
    )
    const until = Date.now() + 8000
    while (Date.now() < until && !seen.some((m) => m.id === 1)) await sleep(50)
    const init = seen.find((m) => m.id === 1)
    assert(init?.result?.serverInfo?.name === 'cf-publish', `standalone boot failed: ${JSON.stringify(seen.slice(-2))}`)
  } finally {
    try {
      proc.stdin.end()
    } catch {
      /* already gone */
    }
    await new Promise((resolve) => {
      if (proc.exitCode !== null) resolve()
      else proc.once('exit', resolve)
      setTimeout(resolve, 3000).unref?.()
    })
    try {
      proc.kill('SIGKILL')
    } catch {
      /* already gone */
    }
  }
})

await checkAsync('the call context never leaks into the child process environment', async () => {
  const root = tmpDir('cf-publish-mcp-env-')
  const { stub, envFile } = stubBinary('ready')
  process.env.FATIAO_TEST_SECRET = 'secret-that-must-not-reach-cloudflared'
  process.env.OPENAI_API_KEY = 'sk-test-not-a-real-key'
  const c = connectRaw({ FATIAO_DATA_ROOT: root, CLOUDFLARED_PATH: stub })
  try {
    await c.handshake()
    await c.request('tools/call', {
      name: 'publish-service',
      arguments: { target: '4173' },
      _meta: { 'fatiao/ctx': { sessionId: 's-env', runId: null, seat: 'worker', cwd: '/tmp' } },
    })
    const text = readFileSync(envFile, 'utf-8')
    assert(!text.includes('secret-that-must-not-reach-cloudflared'), 'FATIAO_TEST_SECRET reached cloudflared')
    assert(!text.includes('sk-test-not-a-real-key'), 'OPENAI_API_KEY reached cloudflared')
    assert(/^PATH=/m.test(text), 'PATH must survive the allowlist or nothing can spawn')
    await c.request('tools/call', { name: 'stop-publish', arguments: {} })
  } finally {
    delete process.env.FATIAO_TEST_SECRET
    delete process.env.OPENAI_API_KEY
    await c.shutdown()
  }
})

await checkAsync('a caller cwd is context, not a precondition: honoured when real, inherited when gone', async () => {
  const root = tmpDir('cf-publish-mcp-cwd-')
  const { stub, cwdFile } = stubBinary('ready')
  const workdir = tmpDir('cf-publish-mcp-workdir-')
  const missing = join(workdir, 'deleted-project-dir')
  const c = connectRaw({ FATIAO_DATA_ROOT: root, CLOUDFLARED_PATH: stub })
  const cwdOf = () => realpathSync(readFileSync(cwdFile, 'utf-8').trim())
  try {
    await c.handshake()

    // (a) A session cwd that exists is where cloudflared actually runs: the
    // context the host hands us is real, not decorative.
    await c.request('tools/call', {
      name: 'publish-service',
      arguments: { target: '3000' },
      _meta: { 'fatiao/ctx': { sessionId: 's-cwd', runId: null, seat: 'main', cwd: workdir } },
    })
    assert(cwdOf() === realpathSync(workdir), `cloudflared should run in the caller cwd, saw ${cwdOf()}`)

    // (b) Same call, cwd already deleted. `spawn({cwd})` into a missing dir is
    // ENOENT, which used to surface as a failed publish over an unrelated cause:
    // the tunnel is a URL, so the cwd is context and must degrade to inherit.
    const gone = await c.request('tools/call', {
      name: 'publish-service',
      arguments: { target: '3001' },
      _meta: { 'fatiao/ctx': { sessionId: 's-cwd-gone', runId: 'r-gone', seat: 'main', cwd: missing } },
    })
    assert(gone.result, `publish must answer, got ${JSON.stringify(gone)}`)
    assert(gone.result.isError !== true, `a stale cwd must not fail a publish: ${gone.result.content?.[0]?.text}`)
    assert(
      gone.result.content.map((x) => x.text).join('\n').includes('https://mcp-selfcheck-words.trycloudflare.com'),
      'the second publish must still report its URL',
    )
    assert(cwdOf() !== missing, 'a missing cwd must never be handed to spawn()')

    // …while the context itself is still recorded: "which session, from where"
    // must not be answered with a guess just because the directory is gone.
    const snap = await c.request('tools/call', { name: 'publish-status', arguments: {} })
    assert(snap.result._meta.snapshot.caller?.cwd === missing, 'the reported caller cwd must survive a missing dir')
    assert(snap.result._meta.snapshot.caller?.sessionId === 's-cwd-gone', 'the reported session must be the last caller')

    await c.request('tools/call', { name: 'stop-publish', arguments: {} })
  } finally {
    await c.shutdown()
  }
})

// ── A4: negative controls — no guessed targets, cap, dead binary ──
await checkAsync('no target means no tunnel: refusing beats guessing a port', async () => {
  const root = tmpDir('cf-publish-mcp-notarget-')
  const { stub, pidLog } = stubBinary('ready')
  const c = connectRaw({ FATIAO_DATA_ROOT: root, CLOUDFLARED_PATH: stub })
  try {
    await c.handshake()
    for (const args of [{}, { target: '   ' }, { target: 'localhost' }, { target: 'ftp://example.com' }]) {
      const res = await c.request('tools/call', { name: 'publish-service', arguments: args })
      assert(res.result?.isError === true, `${JSON.stringify(args)} must fail, got ${JSON.stringify(res.result)}`)
      const text = res.result.content.map((x) => x.text).join('\n')
      assert(/发布失败/.test(text), `failure text should be readable Chinese: ${text}`)
    }
    assert(pidsFrom(pidLog).length === 0, 'a refused publish must not spawn cloudflared at all')
    const snap = await c.request('tools/call', { name: 'publish-status', arguments: {} })
    assert(snap.result._meta.snapshot.count === 0, 'a refused publish must leave no tunnel behind')
  } finally {
    await c.shutdown()
  }
})

await checkAsync('the concurrent cap is enforced by the server, and refused starts leave no orphan', async () => {
  const root = tmpDir('cf-publish-mcp-cap-')
  const { stub, pidLog } = stubBinary('ready')
  const c = connectRaw({ FATIAO_DATA_ROOT: root, CLOUDFLARED_PATH: stub })
  try {
    await c.handshake()
    const max = 5
    for (let i = 1; i <= max; i++) {
      const res = await c.request('tools/call', { name: 'publish-service', arguments: { target: String(7100 + i) } })
      assert(res.result?.isError !== true, `tunnel ${i} should start: ${JSON.stringify(res.result?.content)}`)
    }
    const pids = pidsFrom(pidLog)
    assert(pids.length === max, `expected ${max} cloudflared children, saw ${pids.length}`)

    const over = await c.request('tools/call', { name: 'publish-service', arguments: { target: '7999' } })
    assert(over.result?.isError === true, 'the sixth publish must be refused')
    assert(/最多/.test(over.result.content.map((x) => x.text).join('\n')), 'the refusal must explain the cap')
    assert(pidsFrom(pidLog).length === max, 'a refused publish must not spawn another cloudflared')

    // Idempotent publish of an address already published must not double-spawn.
    const again = await c.request('tools/call', { name: 'publish-service', arguments: { target: '7101' } })
    assert(again.result?.isError !== true, 'republishing a live address is not an error')
    assert(pidsFrom(pidLog).length === max, 'republishing must reuse the existing child')

    await c.request('tools/call', { name: 'stop-publish', arguments: {} })
    for (const pid of pids) assert(await waitGone(pid), `stop-publish must reap every child (leak: ${pid})`)
  } finally {
    await c.shutdown()
  }
})

await checkAsync('cloudflared dying before a URL is a tool failure carrying the log tail', async () => {
  const root = tmpDir('cf-publish-mcp-dead-')
  const { stub } = stubBinary('dead')
  const c = connectRaw({ FATIAO_DATA_ROOT: root, CLOUDFLARED_PATH: stub })
  try {
    await c.handshake()
    const res = await c.request('tools/call', { name: 'publish-service', arguments: { target: '3000' } })
    assert(res.result?.isError === true, 'a dead cloudflared must not look like success')
    const text = res.result.content.map((x) => x.text).join('\n')
    assert(text.includes('cloudflared 退出'), `expected an exit explanation, got: ${text}`)
    assert(text.includes('no route'), `the log tail should be shown, got: ${text}`)
    const snap = await c.request('tools/call', { name: 'publish-status', arguments: {} })
    assert(snap.result._meta.snapshot.count === 0, 'a dead tunnel must not stay listed')
  } finally {
    await c.shutdown()
  }
})

// ── A5: cancellation and teardown ──

await checkAsync('notifications/cancelled aborts the waiting call and kills its child', async () => {
  const root = tmpDir('cf-publish-mcp-cancel-')
  const { stub, pidLog } = stubBinary('dialing')
  const c = connectRaw({ FATIAO_DATA_ROOT: root, CLOUDFLARED_PATH: stub })
  try {
    await c.handshake()
    // A dialing stub never registers, so this call waits for readiness.
    const id = 900
    c.send({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name: 'publish-service', arguments: { target: '3000' } },
    })
    for (let i = 0; i < 100 && pidsFrom(pidLog).length === 0; i++) await sleep(30)
    const pids = pidsFrom(pidLog)
    assert(pids.length === 1, `expected the stub to be spawned before cancelling, saw ${pids.length}`)

    c.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'test' } })

    // Wait for the reply to that id.
    const until = Date.now() + 8000
    let reply = null
    while (Date.now() < until && !reply) {
      reply = c.seen.find((m) => m.id === id)
      if (!reply) await sleep(50)
    }
    assert(reply, 'a cancelled call must still be answered')
    const text = (reply.result?.content || []).map((x) => x.text).join('\n')
    assert(reply.result?.isError === true, `a cancelled publish is a tool error, got ${JSON.stringify(reply.result)}`)
    assert(/取消/.test(text), `the message should say it was cancelled, got: ${text}`)
    assert(await waitGone(pids[0]), `cancelling must kill the child (pid ${pids[0]} still alive)`)

    // No half-tunnel may survive the cancellation.
    const snap = await c.request('tools/call', { name: 'publish-status', arguments: {} })
    assert(snap.result._meta.snapshot.count === 0, `a cancelled publish left a tunnel: ${JSON.stringify(snap.result._meta.snapshot)}`)
  } finally {
    await c.shutdown()
  }
})

await checkAsync('closing stdin reaps every cloudflared the server owns', async () => {
  const root = tmpDir('cf-publish-mcp-teardown-')
  const { stub, pidLog } = stubBinary('ready')
  const c = connectRaw({ FATIAO_DATA_ROOT: root, CLOUDFLARED_PATH: stub })
  await c.handshake()
  await c.request('tools/call', { name: 'publish-service', arguments: { target: '3000' } })
  const pids = pidsFrom(pidLog)
  assert(pids.length === 1 && alive(pids[0]), 'the fixture must have a live child before teardown')

  c.proc.stdin.end()
  const exited = await Promise.race([new Promise((r) => c.proc.once('exit', () => r(true))), sleep(8000).then(() => false)])
  assert(exited, 'the server must exit when its stdin closes (an orphaned server is a leak)')
  assert(await waitGone(pids[0]), `server teardown must kill cloudflared (pid ${pids[0]} still alive)`)
  await c.shutdown()
})

await checkAsync('a set-but-missing CLOUDFLARED_PATH is refused, never silently replaced', async () => {
  // `CLOUDFLARED_PATH` names WHICH cloudflared to run, so pointing it at nothing
  // must be a refusal rather than a hint to go looking for another binary. The
  // fall-through this pins down used to make the same tree behave two ways: with
  // the gitignored `bin/` payload unstaged the call failed fast, but with it
  // staged the server found a *different* cloudflared, spawned it, and then sat in
  // the readiness window past the client's own request timeout.
  const root = tmpDir('cf-publish-mcp-bad-override-')
  const emptyPath = tmpDir('cf-publish-empty-path-')
  const missing = join(root, 'nope', 'cloudflared')
  const c = connectRaw({
    FATIAO_DATA_ROOT: root,
    CLOUDFLARED_PATH: missing,
    PATH: emptyPath,
    HOME: emptyPath,
  })
  try {
    await c.handshake()
    const startedAt = Date.now()
    const res = await c.request('tools/call', { name: 'publish-service', arguments: { target: '3000' } })
    const elapsed = Date.now() - startedAt
    assert(res.result?.isError === true, 'a broken override is a tool error, not a protocol error')
    const text = res.result.content.map((x) => x.text).join('\n')
    assert(text.includes(missing), `the error must name the broken override: ${text}`)
    assert(/cloudflared/.test(text), `the error must name the missing piece: ${text}`)
    assert(elapsed < 5000, `a broken override must be refused promptly (no spawn, no ready wait): ${elapsed}ms`)
    const after = await c.request('tools/call', { name: 'publish-status', arguments: {} })
    assert(after.result && !after.error, 'the server must still answer after the refusal')
    assert(!c.exited, 'the server must not have exited')
  } finally {
    await c.shutdown()
  }
})

await checkAsync('a tool that fails does not take the server down', async () => {
  const root = tmpDir('cf-publish-mcp-survive-')
  // A machine with no cloudflared anywhere: no override, no bundled payload, an
  // empty PATH. The server must answer with an actionable isError, never crash —
  // and must not reach for some other cloudflared it happens to find.
  const emptyPath = tmpDir('cf-publish-empty-path-')
  const c = connectRaw({
    FATIAO_DATA_ROOT: root,
    CLOUDFLARED_PATH: join(root, 'nope', 'cloudflared'),
    PATH: emptyPath,
    HOME: emptyPath,
  })
  try {
    await c.handshake()
    const res = await c.request('tools/call', { name: 'publish-service', arguments: { target: '3000' } })
    assert(res.result?.isError === true, 'a missing binary is a tool error')
    const text = res.result.content.map((x) => x.text).join('\n')
    assert(/cloudflared/.test(text), `the error must name the missing piece: ${text}`)
    const after = await c.request('tools/call', { name: 'publish-status', arguments: {} })
    assert(after.result && !after.error, 'the server must still answer after a tool failure')
    assert(!c.exited, 'the server must not have exited')
  } finally {
    await c.shutdown()
  }
})

// ── part B: the adapter drives the server, it does not embed it ──

let adapter = null
async function loadAdapter() {
  if (!adapter) adapter = await import('./backend.js')
  return adapter
}
async function disposeAdapter() {
  if (adapter) await adapter.dispose()
}

await checkAsync('first call wins a pipelined tools/call: a cold adapter never fails on its own pipe', async () => {
  // The adapter's first call fires `initialize`, then `notifications/initialized`,
  // then `tools/call` without waiting, because MCP's stdio framing allows it. That
  // burst lands in a pipe the child may not be reading from yet, and a client that
  // treats a write failure as fatal answers with a spawn/ENOENT-looking error that
  // says nothing about the real cause. Cold concurrent starts must all resolve.
  const root = tmpDir('cf-publish-adapter-cold-')
  const { stub, pidLog } = stubBinary('ready')
  setEnv({ FATIAO_DATA_ROOT: root, CLOUDFLARED_PATH: stub })
  const mod = await loadAdapter()
  mod.register({ slug: 'cf-publish', registerService: () => {}, registerTool: () => {}, onLifecycle: () => {} })
  try {
    await mod.dispose() // nothing live: the coldest possible start
    const settled = await Promise.allSettled([
      mod.status(),
      mod.startTunnel({ target: '3500' }, { sessionId: 's-cold', runId: 'r-cold', seat: 'main', cwd: '/tmp' }),
      mod.status(),
    ])
    for (const s of settled) {
      if (s.status === 'rejected') {
        const message = String(s.reason?.message || s.reason)
        assert(!/ENOENT/.test(message), `a cold start must not surface ENOENT from our own pipe: ${message}`)
        throw new Error(`a cold concurrent call failed: ${message}`)
      }
    }
    assert(pidsFrom(pidLog).length === 1, `cold concurrent calls must spawn exactly one cloudflared, saw ${pidsFrom(pidLog).length}`)
    const snap = await mod.status()
    assert(snap.count === 1, `the tunnel from the cold call must be listed: ${snap.count}`)
    assert(snap.caller?.sessionId === 's-cold', 'the caller context must survive a cold start')
    await mod.stopTunnel({})
  } finally {
    await mod.dispose()
  }
})

await checkAsync('adapter tools/call is a real MCP round trip to a separate process', async () => {
  const root = tmpDir('cf-publish-adapter-mcp-')
  const { stub, pidLog } = stubBinary('ready')
  setEnv({ FATIAO_DATA_ROOT: root, CLOUDFLARED_PATH: stub })
  const mod = await loadAdapter()

  const tools = new Map()
  mod.register({
    slug: 'cf-publish',
    registerService: () => {},
    registerTool: (name, fn) => tools.set(name, fn),
    onLifecycle: () => {},
  })

  const text = await tools.get('publish-service')({ target: '3000' }, { sessionId: 's-adapter', runId: 'r-9', seat: 'main', cwd: '/tmp' })
  assert(text.includes('https://mcp-selfcheck-words.trycloudflare.com'), `tool text: ${text}`)

  const pids = pidsFrom(pidLog)
  assert(pids.length === 1, `expected one cloudflared spawn, saw ${pids.length}`)
  const childPid = pids[0]
  assert(alive(childPid), 'cloudflared should be running')

  // The load-bearing assertion of the whole migration: cloudflared was spawned by
  // the MCP SERVER process, not by the process that imported backend.js. If the
  // adapter still owned the spawn, the parent would be this process.
  const statPath = `/proc/${childPid}/stat`
  if (existsSync(statPath)) {
    // field 4 of /proc/<pid>/stat is ppid; fields after "(comm) " start at state.
    const ppid = Number(readFileSync(statPath, 'utf-8').split(') ').pop().split(' ')[1])
    assert(ppid !== process.pid, 'cloudflared must NOT be spawned by the adapter process (that would be a fake migration)')
    assert(alive(ppid), 'cloudflared must be parented by a live server process')
  } else {
    console.log('note: /proc is unavailable here — parentage proof limited to "not this process"')
  }

  const snapshot = await mod.status({ sessionId: 's-adapter', runId: 'r-9', seat: 'main', cwd: '/tmp' })
  assert(snapshot.count === 1, `status through the adapter should list the tunnel: ${snapshot.count}`)
  assert(snapshot.caller?.sessionId === 's-adapter', 'the session context must reach the server through _meta')

  const stopped = await mod.stopTunnel({})
  assert(stopped.count === 1, `adapter stop should report one tunnel: ${stopped.count}`)
  assert(await waitGone(childPid), 'adapter stop must reap the child')
})

await checkAsync('adapter keeps host secrets out of the server and out of cloudflared', async () => {
  // The production path: backend.js is loaded in the Electron main process, which
  // holds provider keys and session material. None of it may cross the pipe.
  const root = tmpDir('cf-publish-adapter-env-')
  const { stub, envFile } = stubBinary('ready')
  setEnv({ FATIAO_DATA_ROOT: root, CLOUDFLARED_PATH: stub })
  process.env.OPENAI_API_KEY = 'sk-adapter-secret'
  process.env.FATIAO_SESSION_TOKEN = 'session-secret'
  try {
    const mod = await loadAdapter()
    mod.register({ slug: 'cf-publish', registerService: () => {}, registerTool: () => {}, onLifecycle: () => {} })
    await mod.startTunnel({ target: '3000' }, { sessionId: 's-env-adapter', runId: 'r-1', seat: 'main', cwd: '/tmp' })
    const childEnvText = readFileSync(envFile, 'utf-8')
    assert(!childEnvText.includes('sk-adapter-secret'), 'OPENAI_API_KEY crossed the pipe into cloudflared')
    assert(!childEnvText.includes('session-secret'), 'FATIAO_SESSION_TOKEN crossed the pipe into cloudflared')
    assert(/^PATH=/m.test(childEnvText), 'PATH must survive the allowlist')
    assert(/^CLOUDFLARED_PATH=/m.test(childEnvText), 'the documented override must survive the allowlist')
    await mod.dispose()
  } finally {
    delete process.env.OPENAI_API_KEY
    delete process.env.FATIAO_SESSION_TOKEN
  }
})

await checkAsync('adapter dispose kills the server and its tunnels (no orphan after plugin disable)', async () => {
  const root = tmpDir('cf-publish-adapter-dispose-')
  const { stub, pidLog } = stubBinary('ready')
  setEnv({ FATIAO_DATA_ROOT: root, CLOUDFLARED_PATH: stub })
  const mod = await loadAdapter()
  mod.register({ slug: 'cf-publish', registerService: () => {}, registerTool: () => {}, onLifecycle: () => {} })

  await mod.startTunnel({ target: '3000' }, { sessionId: 's-dispose', runId: null, seat: 'main', cwd: '/tmp' })
  const pids = pidsFrom(pidLog)
  assert(pids.length === 1 && alive(pids[0]), 'fixture must have a live child')

  await mod.dispose()
  assert(await waitGone(pids[0]), `dispose must kill cloudflared (pid ${pids[0]} still alive)`)

  // A fresh call after dispose must work: the adapter restarts lazily, and must not
  // hand back a client whose process it already killed.
  const again = await mod.status()
  assert(again.count === 0, 'after dispose the state is a fresh server with no tunnels')
  await mod.startTunnel({ target: '3100' }, { sessionId: 's-dispose-2', runId: null, seat: 'main', cwd: '/tmp' })
  assert(pidsFrom(pidLog).length === 2, 'the restarted server must spawn its own child')
  await mod.dispose()
  for (const pid of pidsFrom(pidLog)) assert(await waitGone(pid), `no orphan may survive dispose (pid ${pid})`)
})

await checkAsync('register() returns a disposer, so the host teardown path reaps the tunnel too', async () => {
  // The host disposes a pack backend by running the disposers registered during
  // load (`disposePackBackend`) — that path does NOT emit a lifecycle event, and
  // it is what rollback/reload uses. An MCP server whose client was forgotten
  // keeps a public URL alive, so register() has to hand one over.
  const root = tmpDir('cf-publish-adapter-register-')
  const { stub, pidLog } = stubBinary('ready')
  setEnv({ FATIAO_DATA_ROOT: root, CLOUDFLARED_PATH: stub })
  const mod = await loadAdapter()
  const fromRegister = mod.register({
    slug: 'cf-publish',
    registerService: () => {},
    registerTool: () => {},
    onLifecycle: () => {},
  })
  assert(typeof fromRegister === 'function', 'register() must return a disposer for the host')

  await mod.startTunnel({ target: '3000' }, { sessionId: 's-register', runId: null, seat: 'main', cwd: '/tmp' })
  const pids = pidsFrom(pidLog)
  assert(pids.length === 1 && alive(pids[0]), 'fixture must have a live child before teardown')

  await fromRegister()
  assert(await waitGone(pids[0]), `the register() disposer must reap cloudflared (pid ${pids[0]} still alive)`)
  const after = await mod.status()
  assert(after.count === 0, 'the restarted server owns no tunnel from before')
})

await checkAsync('adapter per-call timeout cancels the server-side call and reaps its child', async () => {
  const root = tmpDir('cf-publish-adapter-timeout-')
  const { stub, pidLog } = stubBinary('dialing')
  setEnv({ FATIAO_DATA_ROOT: root, CLOUDFLARED_PATH: stub, FATIAO_CF_READY_TIMEOUT_MS: '60000' })
  const mod = await loadAdapter()

  // Drive the transport directly: this is the timeout path the adapter inherits,
  // and the point is that the server kills the child when the caller gives up.
  const { createClient } = await import('./mcp/client.mjs')
  const client = createClient({ dataRoot: root, callTimeoutMs: 600 })
  try {
    let failed = null
    try {
      await client.callTool('publish-service', { target: '3000' }, { timeoutMs: 600 })
    } catch (err) {
      failed = err
    }
    assert(failed, 'the call must time out rather than hang')
    assert(/timed out/i.test(failed.message), `unexpected timeout error: ${failed.message}`)
    const pids = pidsFrom(pidLog)
    assert(pids.length === 1, `the stub should have been spawned before the timeout, saw ${pids.length}`)
    assert(await waitGone(pids[0]), `cancelling on timeout must kill the child (pid ${pids[0]} still alive)`)
  } finally {
    await client.close()
    await mod.dispose()
  }
})

await checkAsync('a killed server is detected: reported as exited, then restarted, never hung', async () => {
  const root = tmpDir('cf-publish-adapter-kill-')
  const { stub, pidLog } = stubBinary('ready')
  setEnv({ FATIAO_DATA_ROOT: root, CLOUDFLARED_PATH: stub })
  const { createClient } = await import('./mcp/client.mjs')
  const client = createClient({ dataRoot: root })
  try {
    await client.listTools()
    const firstPid = client.pid
    assert(firstPid, 'the client should expose the live server pid for diagnostics')
    assert(pidsFrom(pidLog).length === 0, 'no tunnel yet')

    process.kill(firstPid, 'SIGKILL')
    await sleep(300)
    assert(client.lastExit, 'a dead server must be recorded as lastExit, not silently forgotten')
    assert(!client.ready, 'a killed server cannot still report ready')

    // The contract: the next call either fails loudly or transparently starts a
    // fresh server — but it must never hang, and it must never pretend the old
    // process (with its tunnels) is still there.
    const before = Date.now()
    let outcome = null
    try {
      const res = await client.callTool('publish-status', {}, { timeoutMs: 8000 })
      outcome = { ok: true, res }
    } catch (err) {
      outcome = { ok: false, message: err.message }
    }
    assert(Date.now() - before < 8000, 'a call after the server died must not hang')
    if (outcome.ok) {
      assert(outcome.res?._meta?.snapshot?.count === 0, 'a restarted server knows nothing about the old tunnels')
      assert(client.pid && client.pid !== firstPid, 'a successful call means a fresh server process')
    } else {
      assert(/exited|not running|timed out/i.test(outcome.message), `unexpected error: ${outcome.message}`)
    }
  } finally {
    await client.close()
  }
})

// ── report ──

for (const d of dirs) {
  try {
    rmSync(d, { recursive: true, force: true })
  } catch {
    /* best effort */
  }
}

if (failures.length) {
  console.error(`cf-publish MCP selfcheck: ${passed} passed, ${failures.length} failed`)
  for (const f of failures) console.error(`  ✗ ${f}`)
  process.exit(1)
}
console.log(`cf-publish MCP selfcheck: ${passed} passed`)
