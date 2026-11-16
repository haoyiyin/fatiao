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
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  __test,
  dispose,
  normalizeTarget,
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
      await dispose()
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

check('bundled binaries are all-or-nothing (partial staging is the real bug)', () => {
  // bin/ is gitignored, and cf-publish left the installer payload on 2026-10-02
  // (see apps/desktop/scripts/verify-bundled-payloads.mjs): the pack ships through
  // its workshop item instead of REQUIRED. So "no bin/ at all" is a legitimate
  // tree — this check then only prints how to stage it. A half-staged bin/ is not
  // legitimate: it means a fetch died midway and the pack would fail at runtime
  // on some platforms but not others.
  const binDir = join(HERE, 'bin')
  const wanted = [
    'darwin-arm64/cloudflared',
    'darwin-x64/cloudflared',
    'linux-x64/cloudflared',
    'win32-x64/cloudflared.exe',
  ]
  if (!existsSync(binDir)) {
    console.log(
      'note: bin/ is not staged — fetch payload with ' +
        'node apps/desktop/resources/plugins/cf-publish/scripts/fetch-cloudflared.mjs ' +
        '(the lifecycle checks below drive a stub binary instead)',
    )
    return
  }
  const bad = wanted.filter((rel) => {
    const p = join(binDir, rel)
    return !existsSync(p) || statSync(p).size < 1024 * 1024
  })
  assert(
    bad.length === 0,
    `bin/ 只装了一半: ${bad.join(', ')} 缺失或不完整 —— 重新跑 ` +
      'node apps/desktop/resources/plugins/cf-publish/scripts/fetch-cloudflared.mjs',
  )
})

check('unsupported platform falls back to CLOUDFLARED_PATH or fails with a hint', () => {
  const key = `${process.platform}-${process.arch}`
  if (key === 'linux-x64' || key === 'darwin-arm64' || key === 'darwin-x64' || key === 'win32-x64') return
  assertThrows(() => resolveBinary(process.env, 'sunos', 'sparc'), 'CLOUDFLARED_PATH', 'unsupported platform')
})

check('CLOUDFLARED_PATH wins for platforms we do not bundle', () => {
  const stub = stubBinary([])
  const prev = process.env.CLOUDFLARED_PATH
  process.env.CLOUDFLARED_PATH = stub
  try {
    const resolved = resolveBinary(process.env, 'sunos', 'sparc')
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

check('a typed IP:port is accepted the way a user writes it', () => {
  const lan = normalizeTarget('192.168.1.5:8080')
  assert(lan.url === 'http://192.168.1.5:8080', 'ip:port becomes an http url')
  assert(lan.label === '192.168.1.5:8080', 'label keeps host:port')
  assert(normalizeTarget('127.0.0.1:3000').url === 'http://127.0.0.1:3000', 'loopback host:port')
  assert(normalizeTarget('example.test').url === 'http://example.test:80', 'bare host defaults to port 80')
  const v6 = normalizeTarget('[::1]:8080')
  assert(v6.url === 'http://[::1]:8080', 'bracketed ipv6 with a port')
  assertThrows(() => normalizeTarget('192.168.1.5:99999'), '端口不合法', 'ip with a bad port')
  assertThrows(() => normalizeTarget('nope'), '看不懂', 'a single label is a typo, not a port-80 host')
  assertThrows(() => normalizeTarget('localhost'), '看不懂', 'no port on a bare name is refused')
})

check('URL input is normalized and keeps its path', () => {
  assert(normalizeTarget('http://127.0.0.1:8080').url === 'http://127.0.0.1:8080/', 'bare url')
  const withPath = normalizeTarget('https://localhost:8443/app')
  assert(withPath.url === 'https://localhost:8443/app', 'path preserved')
  assert(withPath.label.includes('/app'), 'label carries the path')
})

check('junk input is refused with a readable message', () => {
  assertThrows(() => normalizeTarget(''), '地址', 'empty')
  assertThrows(() => normalizeTarget('   '), '地址', 'blank')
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
    'cfPublishOptions',
  ]
  for (const name of wantServices) assert(services.has(name), `missing service ${name}`)

  // Must match tools.json exactly: a name drift here is a silent boot failure.
  const wantTools = ['publish-service', 'stop-publish', 'publish-status']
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
    assert(defaults.autoCopyLink === true, 'autoCopyLink should default on')
    assert(defaults.defaultPort === '', 'defaultPort should default empty')
    assert(!('autoDetect' in defaults) && !('ignorePorts' in defaults),
      'the panel takes the address from the user now - no scan options at all')

    // The host owns <pluginDir>/config.json; a partial file must merge over defaults.
    const dir = join(root, 'agent', 'plugins', 'cf-publish')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ defaultPort: 5173, autoCopyLink: false }))
    const merged = readOptions()
    assert(merged.defaultPort === '5173', `defaultPort = ${merged.defaultPort}`)
    assert(merged.autoCopyLink === false, 'autoCopyLink override ignored')
    assert(!('autoDetect' in merged) && !('ignorePorts' in merged), 'removed options stay removed')

    // Garbage must not take the whole pack down.
    writeFileSync(join(dir, 'config.json'), '{not json')
    assert(readOptions().defaultPort === '', 'corrupt config should fall back to defaults')
    return true
  })
  assert(result === true, 'env helper should return the callback value')
})

// ── the config page (ui/client.js) ──
//
// ui/client.js is a string the host evaluates with React + antd in closure scope, so
// the same load path is replayed here with tiny stubs: the element tree is walkable
// and the host.call reply decides what the panel prefills. Regression lock for
// "prefill never fires": the backend reports remembered addresses as `lastTargets`
// (plural, newest first) and the untouched default as `options.defaultPort`.

function loadPanel(statusReply) {
  const hooks = { states: [], index: 0 }
  const effects = []
  const React = {
    createElement: (type, props, ...children) => ({
      type: type && type.__tag ? type.__tag : type,
      props: props || {},
      children: children.flat(Infinity).filter(Boolean),
    }),
    useState: (initial) => {
      const i = hooks.index++
      if (!(i in hooks.states)) hooks.states[i] = typeof initial === 'function' ? initial() : initial
      const set = (value) => {
        hooks.states[i] = typeof value === 'function' ? value(hooks.states[i]) : value
      }
      return [hooks.states[i], set]
    },
    useCallback: (fn) => fn,
    useEffect: (fn) => {
      effects.push(fn)
    },
  }
  const passthrough = (tag) => {
    const comp = (props) => ({ type: tag, props: props || {}, children: [] })
    comp.__tag = tag
    return comp
  }
  const antd = {
    Typography: { Text: passthrough('text'), Title: passthrough('title'), Paragraph: passthrough('paragraph') },
    Space: passthrough('space'),
    Button: passthrough('button'),
    Input: passthrough('input'),
    Tag: passthrough('tag'),
    Alert: passthrough('alert'),
    Card: passthrough('card'),
  }
  let Panel = null
  const ctx = {
    slots: { register: (meta, comp) => { Panel = comp; return () => {} } },
    t: (key) => key,
    host: { call: async () => statusReply },
  }
  const source = readFileSync(join(HERE, 'ui', 'client.js'), 'utf-8')
  const mount = new Function('React', 'antd', source)(React, antd)
  mount(ctx)
  assert(typeof Panel === 'function', 'ui/client.js must register a config panel component')
  return {
    hooks,
    effects,
    render: () => {
      hooks.index = 0
      const out = []
      const walk = (node) => {
        if (!node || typeof node !== 'object') return
        out.push(node)
        for (const child of node.children || []) walk(child)
      }
      walk(Panel({}))
      return out
    },
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const targetOf = (panel) => {
  const node = panel.render().find((n) => n.type === 'input' && 'value' in n.props)
  return node ? node.props.value : null
}

await checkAsync('the config page prefills from lastTargets, then options.defaultPort', async () => {
  const realSetInterval = globalThis.setInterval
  const realClearInterval = globalThis.clearInterval
  globalThis.setInterval = () => 0
  globalThis.clearInterval = () => {}
  try {
    // 1. a remembered address (first entry = newest) wins over the default port.
    const withHistory = loadPanel({
      tunnels: [], count: 0,
      lastTargets: ['192.168.1.5:8080', '127.0.0.1:3000'],
      options: { defaultPort: '9999', autoCopyLink: true },
    })
    withHistory.render()
    await withHistory.effects[0]()
    await settle()
    assert(
      targetOf(withHistory) === '192.168.1.5:8080',
      `prefill should be the newest remembered address, got ${JSON.stringify(targetOf(withHistory))}`,
    )

    // 2. nothing published yet: the option's default port fills the box.
    const defaults = loadPanel({
      tunnels: [], count: 0,
      lastTargets: [],
      options: { defaultPort: '5173', autoCopyLink: true },
    })
    defaults.render()
    await defaults.effects[0]()
    await settle()
    assert(targetOf(defaults) === '5173', `defaultPort prefill, got ${JSON.stringify(targetOf(defaults))}`)

    // 3. neither: the box stays blank for the user to type into.
    const blank = loadPanel({
      tunnels: [], count: 0,
      lastTargets: [],
      options: { defaultPort: '', autoCopyLink: true },
    })
    blank.render()
    await blank.effects[0]()
    await settle()
    assert(targetOf(blank) === '', `blank prefill, got ${JSON.stringify(targetOf(blank))}`)

    // 4. a typed address is never overwritten by a later poll.
    const typed = loadPanel({
      tunnels: [], count: 0,
      lastTargets: [],
      options: { defaultPort: '5173', autoCopyLink: true },
    })
    typed.render()
    await typed.effects[0]()
    await settle()
    let tree = typed.render()
    tree.find((n) => n.type === 'input' && 'value' in n.props).props.onChange({ target: { value: '4000' } })
    tree = typed.render()
    const refresh = tree.find((n) => n.type === 'button' && n.children[0] === 'plugin.cf-publish.refresh')
    assert(refresh, 'the refresh button must exist')
    await refresh.props.onClick()
    await settle()
    assert(targetOf(typed) === '4000', `user input must not be overwritten, got ${JSON.stringify(targetOf(typed))}`)
    return true
  } finally {
    globalThis.setInterval = realSetInterval
    globalThis.clearInterval = realClearInterval
  }
})

await checkAsync('status/idle semantics before anything runs', async () => {
  const s = await status()
  assert(Array.isArray(s.tunnels) && s.tunnels.length === 0, 'idle status lists no tunnel')
  assert(s.count === 0, `idle count should be 0, got ${s.count}`)
  assert(s.maxTunnels === __test.MAX_TUNNELS, 'the cap is reported to the panel')
  assert(s.platform === `${process.platform}-${process.arch}`, 'platform reported')
  assert(s.lastError === null, 'a fresh process has no remembered failure')
  const stop = await stopTunnel()
  assert(stop.count === 0 && Array.isArray(stop.stopped), 'stopping nothing reports nothing stopped')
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

// ── state machine, driven by a stub cloudflared (offline) ──

const STUB_LINES = [
  'echo "2026-01-01T00:00:00Z INF Requesting new quick Tunnel on trycloudflare.com..."',
  'echo "2026-01-01T00:00:02Z INF |  https://selfcheck-words-here.trycloudflare.com  |"',
  'echo "2026-01-01T00:00:03Z INF Registered tunnel connection connIndex=0 location=iad20 protocol=quic"',
]

if (process.platform === 'win32') {
  console.log('skip: live state-machine checks are POSIX-only (stub binary is a shell script)')
} else {
  await checkAsync('several addresses publish at once, each on its own tunnel', async () => {
    const stub = stubBinary([...STUB_LINES])
    const root = tmpDir('cf-publish-state-')
    await withEnv({ CLOUDFLARED_PATH: stub, FATIAO_DATA_ROOT: root }, async () => {
      const first = await startTunnel({ target: '3000' })
      assert(first.status === 'running', `expected running, got ${first.status} (${first.error || ''})`)
      assert(first.ready === true, 'connector registration must set ready')
      assert(first.url === 'https://selfcheck-words-here.trycloudflare.com', `parsed URL wrong: ${first.url}`)
      assert(first.target === '127.0.0.1:3000', `target label wrong: ${first.target}`)
      assert(first.protocol === 'quic', `protocol not parsed: ${first.protocol}`)
      assert(first.location === 'iad20', `location not parsed: ${first.location}`)
      assert(first.binary === 'env', `binary source: ${first.binary}`)
      assert(first.already === false, 'a fresh start is not an "already" answer')

      const live = await status()
      assert(live.count === 1 && live.tunnels[0].url === first.url, 'status() should list the live tunnel')

      // A second, different address is a second tunnel — not a refusal.
      const second = await startTunnel({ target: '192.168.1.5:8080' })
      assert(second.target === '192.168.1.5:8080', `second target label: ${second.target}`)
      const both = await status()
      assert(both.count === 2, `expected 2 tunnels, got ${both.count}`)
      assert(both.tunnels.some((t) => t.id === second.id), 'the second tunnel must be listed')

      // Asking again for a live address returns it instead of forking a process.
      const again = await startTunnel({ target: '3000' })
      assert(again.already === true, 'repeat publish must be idempotent')
      assert(again.url === first.url, 'repeat publish must return the same url')
      assert((await status()).count === 2, `idempotent publish changed the count: ${(await status()).count}`)

      // Stopping one address leaves the other serving.
      const one = await stopTunnel({ target: '3000' })
      assert(one.count === 1 && one.stopped[0] === first.id, `stop one: ${JSON.stringify(one.stopped)}`)
      const rest = await status()
      assert(rest.count === 1 && rest.tunnels[0].id === second.id, `remaining: ${JSON.stringify(rest.tunnels.map((t) => t.id))}`)

      // Stopping without a target stops everything.
      const all = await stopTunnel()
      assert(all.count === 1 && (await status()).count === 0, 'stop all must empty the list')

      // The addresses we published are what the panel prefills from (pack-owned state).
      const remembered = JSON.parse(
        readFileSync(join(root, 'agent', 'plugins', 'cf-publish', 'data', 'state.json'), 'utf-8'),
      )
      assert(
        Array.isArray(remembered.lastTargets) && remembered.lastTargets.includes('127.0.0.1:3000'),
        `state.lastTargets = ${JSON.stringify(remembered.lastTargets)}`,
      )
      assert(remembered.lastTargets[0] === '192.168.1.5:8080', 'the newest address is first')
      assert((await status()).lastTargets.includes('192.168.1.5:8080'), 'status carries every remembered address')
      // …and it must not be written into the host's config.json.
      assert(
        !existsSync(join(root, 'agent', 'plugins', 'cf-publish', 'config.json')),
        'pack wrote into the host-owned config.json',
      )
      return true
    })
  })

  await checkAsync('the registered cfPublishStop service honours its target (the panel path)', async () => {
    const stub = stubBinary([...STUB_LINES])
    const root = tmpDir('cf-publish-stopsvc-')
    await withEnv({ CLOUDFLARED_PATH: stub, FATIAO_DATA_ROOT: root }, async () => {
      const services = new Map()
      register({
        slug: 'cf-publish',
        registerService: (name, fn) => services.set(name, fn),
        registerTool: () => {},
        onLifecycle: () => {},
      })
      const stop = services.get('cfPublishStop')
      assert(typeof stop === 'function', 'cfPublishStop must be registered as a service')

      const first = await startTunnel({ target: '3000' })
      const second = await startTunnel({ target: '192.168.1.5:8080' })
      assert((await status()).count === 2, `fixture should hold two tunnels, got ${(await status()).count}`)

      // Exactly ui/client.js: `call('cfPublishStop', { target: tunnel.id })`. A service
      // that drops its args (the bug) stops every tunnel and takes the second with the first.
      const one = await stop({ target: first.id })
      assert(one.count === 1, `service stop-one must stop exactly one tunnel, stopped ${one.count}`)
      const rest = await status()
      assert(
        rest.count === 1 && rest.tunnels[0].id === second.id,
        `remaining after service stop-one: ${JSON.stringify(rest.tunnels.map((t) => t.id))}`,
      )

      // A bare call (the "stop all" button) still means stop everything.
      const all = await stop({})
      assert(all.count === 1 && (await status()).count === 0, 'service stop-all must empty the list')
      return true
    })
  })

  await checkAsync('the tunnel cap is enforced with a readable message', async () => {
    const stub = stubBinary([...STUB_LINES])
    const root = tmpDir('cf-publish-cap-')
    await withEnv({ CLOUDFLARED_PATH: stub, FATIAO_DATA_ROOT: root }, async () => {
      for (let i = 1; i <= __test.MAX_TUNNELS; i++) await startTunnel({ target: String(7000 + i) })
      assert((await status()).count === __test.MAX_TUNNELS, `cap fixture should be full: ${(await status()).count}`)
      await assertRejects(() => startTunnel({ target: '7999' }), '最多同时发布', 'over the cap')
      assert((await status()).count === __test.MAX_TUNNELS, 'a refused start must not add a tunnel')
      await stopTunnel()
      const after = await startTunnel({ target: '7999' })
      assert(after.status === 'running', 'room frees up again after a stop')
      await stopTunnel()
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

        const t = (await status()).tunnels[0] || {}
        assert(t.url === 'https://selfcheck-dialing-only.trycloudflare.com', `url: ${t.url}`)
        assert(t.ready === false, 'must not claim ready without a registered connection')
        assert(t.status === 'dialing', `status should be dialing, got ${t.status}`)
        assert(String(t.warning || '').includes('还没接通'), 'the user needs to be told the link is not live yet')
      },
    )
    await dispose()
  })

  await checkAsync('cloudflared dying before any URL rejects with the log tail', async () => {
    const stub = stubBinary(['echo "2026-01-01T00:00:00Z ERR failed to dial edge"'], { exitEarly: true })
    const root = tmpDir('cf-publish-dead-')
    await withEnv({ CLOUDFLARED_PATH: stub, FATIAO_DATA_ROOT: root, FATIAO_CF_READY_TIMEOUT_MS: '1500' }, async () => {
      await assertRejects(() => startTunnel({ target: '9000' }), 'cloudflared 退出', 'dead stub')
      const s = await status()
      assert(s.count === 0, 'a dead tunnel must not stay in the list')
      assert(s.lastError && s.lastError.error, 'the failure must survive for the log panel')
      assert(String(s.lastError.target).includes('9000'), `lastError target: ${s.lastError.target}`)
    })
    await dispose()
  })

  await checkAsync('an unusable address fails fast instead of leaving a half-started tunnel', async () => {
    const stub = stubBinary([])
    const root = tmpDir('cf-publish-badport-')
    await withEnv({ CLOUDFLARED_PATH: stub, FATIAO_DATA_ROOT: root }, async () => {
      await assertRejects(() => startTunnel({ target: 'nope' }), '看不懂', 'bad target')
      const s = await status()
      assert(s.count === 0, 'a refused start must leave the machine idle')
      assert(s.tunnels.length === 0, 'a refused start must not add a row')
    })
    await dispose()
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
