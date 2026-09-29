#!/usr/bin/env node
// cf-publish/backend.selfcheck.mjs — plain node, no framework, no network egress.
//
// Proves the parts that break silently in production:
//   - binary/port resolution answers the right thing and says something a user
//     can act on when it cannot
//   - register() wires every service and tool name tools.json declares
//     (a name mismatch is a boot-time failure the pack UI cannot show)
//   - host options are read from <pluginDir>/config.json with sane defaults
//   - local-service detection parses /proc/net/tcp, netstat and lsof, and only
//     ever probes 127.0.0.1
//   - the start/stop state machine parses the trycloudflare URL, refuses a second
//     tunnel, kills the child on stop, and does NOT call a tunnel ready before the
//     connector registered (a URL that hangs is worse than no URL)
//
// Paths resolve from import.meta.url: the host harness runs selfchecks from the
// repo root, so process.cwd() is not this pack.

import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  __test,
  detectServices,
  dispose,
  normalizeTarget,
  parseLsof,
  parseNetstat,
  parseProcNetTcp,
  probeHttp,
  readOptions,
  register,
  resolveBinary,
  startTunnel,
  status,
  stopTunnel,
} from './backend.js'

const HERE = dirname(fileURLToPath(import.meta.url))

let passed = 0
const failures = []
const dirs = []
const servers = []

function check(name, fn) {
  try {
    globalThis.__checkName = name
    if (process.env.CF_SELFCHECK_VERBOSE) console.log(`→ ${name}`)
    const r = fn()
    if (r && typeof r.then === 'function') throw new Error('async check must be registered with checkAsync')
    passed++
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function checkAsync(name, fn) {
  try {
    globalThis.__checkName = name
    if (process.env.CF_SELFCHECK_VERBOSE) console.log(`→ ${name}`)
    await fn()
    passed++
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    // Every check starts from a clean machine: one leaked stub child would make
    // the next check fail with "已经在发布了" instead of its own message.
    try {
      dispose()
      stopTunnel()
    } catch {
      // cleanup must never mask a real failure
    }
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg)
}

function assertThrows(fn, needle, msg) {
  let threw = null
  try {
    fn()
  } catch (err) {
    threw = err instanceof Error ? err.message : String(err)
  }
  if (threw === null) throw new Error(`${msg}: expected a throw`)
  if (needle && !threw.includes(needle)) throw new Error(`${msg}: message missing "${needle}" (got "${threw}")`)
}

async function assertRejects(fn, needle, msg) {
  try {
    await fn()
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err)
    if (needle && !text.includes(needle)) throw new Error(`${msg}: message missing "${needle}" (got "${text}")`)
    return
  }
  throw new Error(`${msg}: expected a rejection`)
}

function tmpDir(prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(d)
  return d
}

/** A stub cloudflared: a shell script that prints the given lines, then idles. */
function stubBinary(lines, { exitEarly = false } = {}) {
  const dir = tmpDir('cf-publish-stub-')
  const stub = join(dir, 'cloudflared')
  const body = ['#!/bin/sh', ...lines, exitEarly ? 'exit 3' : 'while true; do sleep 1; done'].join('\n')
  writeFileSync(stub, body)
  chmodSync(stub, 0o755)
  return stub
}

/** Run fn with the given env vars set, restoring the previous values after. */
async function withEnv(env, fn) {
  const prev = {}
  for (const [k, v] of Object.entries(env)) {
    prev[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  try {
    return await fn()
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

// ── binary resolution ──

check('bundled binary for this platform exists, is executable, and sits in the pack', () => {
  const key = `${process.platform}-${process.arch}`
  let resolved
  try {
    resolved = resolveBinary()
  } catch (err) {
    // A platform we do not ship still has to fail with actionable wording.
    assert(String(err.message).includes('CLOUDFLARED_PATH'), `unexpected failure on ${key}: ${err.message}`)
    return
  }
  if (resolved.source === 'bundled') {
    assert(existsSync(resolved.path), `bundled path missing: ${resolved.path}`)
    assert(resolved.path.startsWith(join(HERE, 'bin')), `bundled binary escaped the pack: ${resolved.path}`)
    if (process.platform !== 'win32') {
      assert((statSync(resolved.path).mode & 0o111) !== 0, 'bundled binary is not executable')
    }
  }
})

check('all four bundled binaries are staged (bin/ is gitignored — a clean clone must fetch)', () => {
  const wanted = [
    'darwin-arm64/cloudflared',
    'darwin-x64/cloudflared',
    'linux-x64/cloudflared',
    'win32-x64/cloudflared.exe',
  ]
  const missing = wanted.filter((rel) => {
    const p = join(HERE, 'bin', rel)
    return !existsSync(p) || statSync(p).size < 1024 * 1024
  })
  assert(
    missing.length === 0,
    `缺少内置 cloudflared: ${missing.join(', ')} —— 二进制不进 git，干净 clone 先跑 ` +
      'node apps/desktop/resources/plugins/cf-publish/scripts/fetch-cloudflared.mjs',
  )
})

check('unsupported platform falls back to CLOUDFLARED_PATH or fails with a hint', () => {
  const key = `${process.platform}-${process.arch}`
  if (key === 'linux-x64' || key === 'darwin-arm64' || key === 'darwin-x64' || key === 'win32-x64') return
  assertThrows(() => resolveBinary('sunos', 'sparc'), 'CLOUDFLARED_PATH', 'unsupported platform')
})

check('CLOUDFLARED_PATH wins for platforms we do not bundle', () => {
  const stub = stubBinary([])
  const prev = process.env.CLOUDFLARED_PATH
  process.env.CLOUDFLARED_PATH = stub
  try {
    const resolved = resolveBinary('sunos', 'sparc')
    assert(resolved.path === stub, `expected the override, got ${resolved.path}`)
    assert(resolved.source === 'env', `expected source env, got ${resolved.source}`)
  } finally {
    if (prev === undefined) delete process.env.CLOUDFLARED_PATH
    else process.env.CLOUDFLARED_PATH = prev
  }
})

check('CLOUDFLARED_PATH also overrides the bundled binary (explicit beats default)', () => {
  const stub = stubBinary([])
  const prev = process.env.CLOUDFLARED_PATH
  process.env.CLOUDFLARED_PATH = stub
  try {
    const resolved = resolveBinary()
    assert(resolved.source === 'env', `expected env to win over bundled, got ${resolved.source}`)
    assert(resolved.path === stub, `expected the override path, got ${resolved.path}`)
  } finally {
    if (prev === undefined) delete process.env.CLOUDFLARED_PATH
    else process.env.CLOUDFLARED_PATH = prev
  }
})

// ── target normalization ──

check('port input becomes a loopback URL', () => {
  assert(normalizeTarget('3000').url === 'http://127.0.0.1:3000', 'port 3000')
  assert(normalizeTarget(' 8080 ').url === 'http://127.0.0.1:8080', 'padded port')
  assert(normalizeTarget(5173).url === 'http://127.0.0.1:5173', 'numeric port')
  assert(normalizeTarget('3000').label === '127.0.0.1:3000', 'label')
})

check('URL input is normalized and keeps its path', () => {
  assert(normalizeTarget('http://127.0.0.1:8080').url === 'http://127.0.0.1:8080/', 'bare url')
  const withPath = normalizeTarget('https://localhost:8443/app')
  assert(withPath.url === 'https://localhost:8443/app', 'path preserved')
  assert(withPath.label.includes('/app'), 'label carries the path')
})

check('junk input is refused with a readable message', () => {
  assertThrows(() => normalizeTarget(''), '端口或地址', 'empty')
  assertThrows(() => normalizeTarget('   '), '端口或地址', 'blank')
  assertThrows(() => normalizeTarget('abc'), '看不懂', 'not a url')
  assertThrows(() => normalizeTarget('0'), '端口不合法', 'port 0')
  assertThrows(() => normalizeTarget('99999'), '端口不合法', 'port too high')
  assertThrows(() => normalizeTarget('ftp://example.com'), '只支持 http/https', 'wrong scheme')
  assertThrows(() => normalizeTarget('file:///etc/passwd'), '只支持 http/https', 'file scheme')
})

// ── wiring ──

check('register() wires exactly the declared services and tools', () => {
  const services = new Map()
  const tools = new Map()
  const bridge = {
    slug: 'cf-publish',
    registerService: (name, fn) => services.set(name, fn),
    registerTool: (name, fn) => tools.set(name, fn),
    onLifecycle: () => {},
  }
  register(bridge)

  const wantServices = [
    'setDataRoot',
    'cfPublishStatus',
    'cfPublishStart',
    'cfPublishStop',
    'cfPublishDetect',
    'cfPublishOptions',
  ]
  for (const name of wantServices) assert(services.has(name), `missing service ${name}`)

  // Must match tools.json exactly: a name drift here is a silent boot failure.
  const wantTools = ['publish-service', 'stop-publish', 'publish-status', 'list-local-services']
  for (const name of wantTools) assert(tools.has(name), `missing tool ${name}`)
  assert(tools.size === wantTools.length, `unexpected extra tools: ${[...tools.keys()].join(', ')}`)
  assert(services.size === wantServices.length, `unexpected extra services: ${[...services.keys()].join(', ')}`)

  // tools.json must literally declare what backend.js registers.
  const declared = JSON.parse(readFileSync(join(HERE, 'tools.json'), 'utf-8')).tools.map((x) => x.name).sort()
  assert(
    JSON.stringify(declared) === JSON.stringify([...wantTools].sort()),
    `tools.json ${declared.join(',')} != backend ${wantTools.join(',')}`,
  )
  // Every declared tool must be callable through the agent seat.
  for (const name of wantTools) assert(typeof tools.get(name) === 'function', `tool ${name} is not a function`)
})

check('options.json declares what readOptions() understands', () => {
  const declared = JSON.parse(readFileSync(join(HERE, 'options.json'), 'utf-8')).options.map((o) => o.key).sort()
  const known = Object.keys(readOptions()).sort()
  assert(
    JSON.stringify(declared) === JSON.stringify(known),
    `options.json ${declared.join(',')} != readOptions ${known.join(',')}`,
  )
})

await checkAsync('readOptions() falls back to defaults, then honours the host config file', async () => {
  const root = tmpDir('cf-publish-root-')
  const result = await withEnv({ FATIAO_DATA_ROOT: root }, () => {
    const defaults = readOptions()
    assert(defaults.autoDetect === true, 'autoDetect should default on')
    assert(defaults.autoCopyLink === true, 'autoCopyLink should default on')
    assert(defaults.defaultPort === '', 'defaultPort should default empty')
    assert(String(defaults.ignorePorts).includes('3306'), 'ignorePorts should default to the db list')

    // The host owns <pluginDir>/config.json; a partial file must merge over defaults.
    const dir = join(root, 'agent', 'plugins', 'cf-publish')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ defaultPort: 5173, autoCopyLink: false }))
    const merged = readOptions()
    assert(merged.defaultPort === '5173', `defaultPort = ${merged.defaultPort}`)
    assert(merged.autoCopyLink === false, 'autoCopyLink override ignored')
    assert(merged.autoDetect === true, 'unspecified option must keep its default')

    // Garbage must not take the whole pack down.
    writeFileSync(join(dir, 'config.json'), '{not json')
    assert(readOptions().defaultPort === '', 'corrupt config should fall back to defaults')
    return true
  })
  assert(result === true, 'env helper should return the callback value')
})

check('status/idle semantics before anything runs', () => {
  const s = status()
  assert(s.status === 'stopped', `idle status should be stopped, got ${s.status}`)
  assert(s.url === null, 'idle status must not invent a URL')
  assert(s.ready === false, 'idle status must not claim readiness')
  assert(s.platform === `${process.platform}-${process.arch}`, 'platform reported')
  const stop = stopTunnel()
  assert(stop.stopped === false, 'stopping nothing reports stopped:false')
})

await checkAsync('data dir follows the documented <root>/agent/plugins/<slug>/{,data} layout', async () => {
  await withEnv({ FATIAO_DATA_ROOT: null }, () => {
    register({ slug: 'cf-publish', registerService: () => {}, registerTool: () => {}, onLifecycle: () => {} })
  })
  const root = tmpDir('cf-publish-root2-')
  await withEnv({ FATIAO_DATA_ROOT: root }, () => {
    assert(
      __test.packDir() === join(root, 'agent', 'plugins', 'cf-publish'),
      `packDir() = ${__test.packDir()}`,
    )
    assert(
      __test.packDataDir() === join(root, 'agent', 'plugins', 'cf-publish', 'data'),
      `packDataDir() = ${__test.packDataDir()}`,
    )
  })
})

// ── discovery parsers (filenames / OS output formats are the whole risk here) ──

check('/proc/net/tcp LISTEN rows are read, non-listening rows are not', () => {
  const sample = [
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    '   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12345 1 0000000000000000 100 0 0 10 0',
    '   1: 00000000:0CEA 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12346 1 0000000000000000 100 0 0 10 0',
    '   2: 0100007F:9C4E 0100007F:1F90 01 00000000:00000000 00:00000000 00000000  1000        0 12347 1 0000000000000000 100 0 0 10 0',
  ].join('\n')
  const ports = parseProcNetTcp(sample).sort((a, b) => a - b)
  assert(JSON.stringify(ports) === JSON.stringify([3306, 8080]), `parsed ${JSON.stringify(ports)}`)
})

check('netstat handles the Windows and BSD spellings', () => {
  const win = [
    '  Proto  Local Address          Foreign Address        State           PID',
    '  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       1234',
    '  TCP    0.0.0.0:8080           0.0.0.0:0              LISTENING       4321',
    '  TCP    127.0.0.1:51000        127.0.0.1:5173         ESTABLISHED     1234',
  ].join('\r\n')
  const winPorts = parseNetstat(win).sort((a, b) => a - b)
  assert(JSON.stringify(winPorts) === JSON.stringify([5173, 8080]), `windows parse: ${JSON.stringify(winPorts)}`)

  const bsd = [
    'tcp4       0      0  127.0.0.1.5000         *.*                    LISTEN',
    'tcp6       0      0  *.7000                 *.*                    LISTEN',
    'tcp4       0      0  127.0.0.1.51000        127.0.0.1.5000         ESTABLISHED',
  ].join('\n')
  const bsdPorts = parseNetstat(bsd).sort((a, b) => a - b)
  assert(JSON.stringify(bsdPorts) === JSON.stringify([5000, 7000]), `bsd parse: ${JSON.stringify(bsdPorts)}`)
})

check('lsof output is read (macOS path)', () => {
  const sample = [
    'COMMAND   PID USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME',
    'node    12345   me   21u  IPv6 0x1234567890abcdef      0t0  TCP *:5173 (LISTEN)',
    'node    12345   me   23u  IPv4 0x1234567890abcdee      0t0  TCP 127.0.0.1:3000 (LISTEN)',
    'node    12345   me   25u  IPv4 0x1234567890abcdff      0t0  TCP 127.0.0.1:51000->127.0.0.1:5173 (ESTABLISHED)',
  ].join('\n')
  const ports = parseLsof(sample).sort((a, b) => a - b)
  assert(JSON.stringify(ports) === JSON.stringify([3000, 5173]), `lsof parse: ${JSON.stringify(ports)}`)
})

await checkAsync('detection finds a real local HTTP server, reads its title, and honours ignorePorts', async () => {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<!doctype html><title>自检页面 Selfcheck</title><h1>hi</h1>')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  servers.push(server)
  const port = server.address().port

  const probe = await probeHttp(port)
  assert(probe.http === true, 'loopback probe should speak HTTP')
  assert(probe.status === 200, `probe status ${probe.status}`)
  assert(String(probe.title).includes('Selfcheck'), `probe title: ${probe.title}`)

  const root = tmpDir('cf-publish-detect-')
  const found = await withEnv({ FATIAO_DATA_ROOT: root }, () => detectServices())
  const self = found.services.find((s) => s.port === port)
  assert(self, `our server on :${port} was not detected (found ${found.services.map((s) => s.port).join(',')})`)
  assert(self.http === true, 'detected service should be marked HTTP')
  assert(String(self.suggestedName).includes('Selfcheck'), `suggested name: ${self.suggestedName}`)

  // ignorePorts must actually filter before probing.
  const dir = join(root, 'agent', 'plugins', 'cf-publish')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ ignorePorts: String(port) }))
  const filtered = await withEnv({ FATIAO_DATA_ROOT: root }, () => detectServices())
  assert(
    !filtered.services.some((s) => s.port === port),
    'ignored port was still offered for publishing',
  )
  assert(filtered.ignoredPorts.includes(port), 'ignoredPorts not reported back to the UI')
})

// ── state machine, driven by a stub cloudflared (offline) ──

if (process.platform === 'win32') {
  console.log('skip: live state-machine checks are POSIX-only (stub binary is a shell script)')
} else {
  await checkAsync('start parses the public URL, refuses a second tunnel, stop kills and forgets nothing', async () => {
    const stub = stubBinary([
      'echo "2026-01-01T00:00:00Z INF Requesting new quick Tunnel on trycloudflare.com..."',
      'echo "2026-01-01T00:00:02Z INF |  https://selfcheck-words-here.trycloudflare.com  |"',
      'echo "2026-01-01T00:00:03Z INF Registered tunnel connection connIndex=0 location=iad20 protocol=quic"',
    ])
    const root = tmpDir('cf-publish-state-')
    await withEnv({ CLOUDFLARED_PATH: stub, FATIAO_DATA_ROOT: root }, async () => {
      const started = await startTunnel({ target: '3000' })
      assert(started.status === 'running', `expected running, got ${started.status} (${started.error || ''})`)
      assert(started.ready === true, 'connector registration must set ready')
      assert(started.url === 'https://selfcheck-words-here.trycloudflare.com', `parsed URL wrong: ${started.url}`)
      assert(started.target === '127.0.0.1:3000', `target label wrong: ${started.target}`)
      assert(started.protocol === 'quic', `protocol not parsed: ${started.protocol}`)
      assert(started.location === 'iad20', `location not parsed: ${started.location}`)
      assert(started.binary === 'env', `binary source: ${started.binary}`)

      const live = status()
      assert(live.status === 'running' && live.url === started.url, 'status() should report the live tunnel')

      // Second start while running must refuse, not fork a second tunnel.
      await assertRejects(() => startTunnel({ target: '4000' }), '已经在发布了', 'second start')

      const stopped = stopTunnel()
      assert(stopped.status === 'stopped', `after stop: ${stopped.status}`)
      assert(stopped.url === null, 'stopped state must drop the URL')
      assert(stopped.ready === false, 'stopped state must clear readiness')

      // The remembered port is what the panel prefills from; it lives in pack-owned state.
      const remembered = JSON.parse(
        readFileSync(join(root, 'agent', 'plugins', 'cf-publish', 'data', 'state.json'), 'utf-8'),
      )
      assert(remembered.lastTarget === '3000', `state.lastTarget = ${remembered.lastTarget}`)
      assert(status().lastTarget === '3000', `status.lastTarget = ${status().lastTarget}`)
      // …and it must not be written into the host's config.json.
      assert(
        !existsSync(join(root, 'agent', 'plugins', 'cf-publish', 'config.json')),
        'pack wrote into the host-owned config.json',
      )
      return true
    })
  })

  await checkAsync('a URL without connector registration is reported as not-ready, never as running', async () => {
    const stub = stubBinary([
      'echo "2026-01-01T00:00:02Z INF |  https://selfcheck-dialing-only.trycloudflare.com  |"',
    ])
    const root = tmpDir('cf-publish-dialing-')
    await withEnv(
      { CLOUDFLARED_PATH: stub, FATIAO_DATA_ROOT: root, FATIAO_CF_READY_TIMEOUT_MS: '1200' },
      async () => {
        const text = await callTool('publish-service', { target: '8080' })
        assert(!text.includes('已发布：'), 'tool text must not claim success while dialing')
        assert(text.includes('还没接通'), `tool text should pass the warning through, got: ${text}`)
        assert(text.includes('https://selfcheck-dialing-only.trycloudflare.com'), 'the URL itself should still be shown')

        const s = status()
        assert(s.url === 'https://selfcheck-dialing-only.trycloudflare.com', `url: ${s.url}`)
        assert(s.ready === false, 'must not claim ready without a registered connection')
        assert(s.status === 'dialing', `status should be dialing, got ${s.status}`)
        assert(String(s.warning || '').includes('还没接通'), 'the user needs to be told the link is not live yet')
      },
    )
    dispose()
    stopTunnel()
  })

  await checkAsync('cloudflared dying before any URL rejects with the log tail', async () => {
    const stub = stubBinary(['echo "2026-01-01T00:00:00Z ERR failed to dial edge"'], { exitEarly: true })
    const root = tmpDir('cf-publish-dead-')
    await withEnv({ CLOUDFLARED_PATH: stub, FATIAO_DATA_ROOT: root, FATIAO_CF_READY_TIMEOUT_MS: '1500' }, async () => {
      await assertRejects(() => startTunnel({ target: '9000' }), 'cloudflared 退出', 'dead stub')
      assert(status().status === 'failed', `status after a dead child: ${status().status}`)
      assert(status().error, 'the failure must carry a reason for the log panel')
    })
    dispose()
  })

  await checkAsync('an unusable port fails fast instead of leaving a half-started tunnel', async () => {
    const stub = stubBinary([])
    const root = tmpDir('cf-publish-badport-')
    await withEnv({ CLOUDFLARED_PATH: stub, FATIAO_DATA_ROOT: root }, async () => {
      await assertRejects(() => startTunnel({ target: 'nope' }), '看不懂', 'bad target')
      assert(status().status === 'stopped', 'a refused start must leave the machine idle')
      assert(status().url === null, 'a refused start must not hold a URL')
    })
    dispose()
  })
}

async function callTool(name, args) {
  const tools = new Map()
  register({
    slug: 'cf-publish',
    registerService: () => {},
    registerTool: (n, fn) => tools.set(n, fn),
    onLifecycle: () => {},
  })
  return tools.get(name)(args)
}

for (const server of servers) {
  await new Promise((resolve) => server.close(resolve))
}
for (const d of dirs) {
  try {
    rmSync(d, { recursive: true, force: true })
  } catch {
    // best effort; never fail the check on cleanup
  }
}

if (failures.length) {
  console.error(`cf-publish backend selfcheck: ${passed} passed, ${failures.length} failed`)
  for (const f of failures) console.error(`  ✗ ${f}`)
  process.exit(1)
}
console.log(`cf-publish backend selfcheck: ${passed} passed`)
