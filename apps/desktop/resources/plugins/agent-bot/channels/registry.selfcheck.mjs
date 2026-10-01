// channels/registry.selfcheck.mjs — auto-discovery + the deps surface.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { channelIds, createChannelDeps, discoverChannels, readEventRing } from './registry.js'

const here = dirname(fileURLToPath(import.meta.url))

let pass = 0
let fail = 0
async function check(name, fn) {
  try {
    await fn()
    pass++
    console.log('ok -', name)
  } catch (e) {
    fail++
    console.error('FAIL -', name + ':', e && e.message ? e.message : e)
  }
}

const root = mkdtempSync(join(tmpdir(), 'fatiao-agentbot-registry-'))
const packDir = join(root, 'agent', 'plugins', 'agent-bot')
mkdirSync(join(packDir, 'channels'), { recursive: true })

function writeChannel(name, source) {
  mkdirSync(join(packDir, 'channels', name), { recursive: true })
  writeFileSync(join(packDir, 'channels', name, 'index.js'), source)
}

writeChannel(
  'good',
  `export const id = 'good'
export const label = { zh: '好', en: 'Good' }
export const caps = { bots: true, pair: false, brands: false, multiAccount: true }
export function createRuntime(deps) { return { started: false, start() { this.started = true }, stop() { this.started = false }, status: () => ({ enabled: true, bots: [] }), service: () => null, agentIdForBot: () => deps.resolveAgentForBot('good', 'b1')?.id ?? null, hooks: {}, tools: {} } }
`,
)
writeChannel('badid', `export const id = 'other'\nexport function createRuntime() {}\n`)
writeChannel('nofn', `export const id = 'nofn'\n`)
// v2: a channel that does not declare the boolean `caps.multiAccount` is skipped
// (fail-closed: the pack cannot know whether the account is shared).
writeChannel('nomulti', `export const id = 'nomulti'\nexport const caps = { bots: true }\nexport function createRuntime() {}\n`)
writeChannel('broken', `this is not javascript {{{`)
mkdirSync(join(packDir, 'channels', 'noindex'), { recursive: true })

await check('channelIds lists only directories with an index.js', () => {
  assert.deepEqual(channelIds(packDir), ['badid', 'broken', 'good', 'nofn', 'nomulti'])
})

await check('discoverChannels loads the valid ones and skips the rest', async () => {
  const logs = []
  const mods = await discoverChannels(packDir, { log: (m) => logs.push(m) })
  assert.deepEqual([...mods.keys()], ['good'])
  assert.equal(typeof mods.get('good').createRuntime, 'function')
  assert.ok(logs.some((l) => l.includes('badid')), 'the id mismatch is reported')
  assert.ok(logs.some((l) => l.includes('nofn')), 'the missing factory is reported')
  assert.ok(logs.some((l) => l.includes('broken')), 'the syntax error is reported')
  assert.ok(logs.some((l) => l.includes('nomulti')), 'the missing caps.multiAccount is reported')
})

await check('a missing channels dir discovers nothing (fail-closed)', async () => {
  const empty = mkdtempSync(join(tmpdir(), 'fatiao-agentbot-registry-empty-'))
  try {
    assert.deepEqual(channelIds(empty), [])
    assert.equal((await discoverChannels(empty)).size, 0)
  } finally {
    rmSync(empty, { recursive: true, force: true })
  }
})

await check('the real pack ships at least the telegram adapter', () => {
  const realPack = join(here, '..')
  assert.ok(channelIds(realPack).includes('telegram'))
})

// ── the five channel adapters must conform to channels/CONTRACT.md ──

const REAL_PACK = join(here, '..')
const REAL_CHANNELS = ['wechat', 'telegram', 'qq', 'feishu', 'signal']

/** Stub deps: no disk writes outside a temp dir, no host, no network. */
function stubDeps(tmp) {
  const calls = []
  return {
    calls,
    deps: {
      dataRoot: tmp,
      packDir: tmp,
      dataDir: (ch) => join(tmp, 'data', 'channels', ch),
      log: () => {},
      warn: () => {},
      hostRequire: async () => {
        throw new Error('no host')
      },
      readConfig: () => ({ enabled: true }),
      writeConfig: async (p) => p,
      listAgents: () => [],
      getAgent: () => null,
      addAgent: (a) => ({ id: 'a1', ...a }),
      listBindings: () => [],
      bind: () => {},
      unbind: () => {},
      unbindAgent: () => {},
      resolveAgentForBot: (ch, botId) => {
        calls.push(['resolveAgentForBot', ch, botId])
        return { id: 'a1', replyProgress: 'verbose' }
      },
      roomKeyFor: (a, c, b, p) => `${a}|${c}|${b}|${p}`,
      sessionIdFor: (rk) => `plugin_sess_bot_${rk}`,
      rememberSessionId: () => {},
      rotateRoom: () => ({ sessionId: 'x' }),
      rememberSession: () => {},
      sessionContext: () => null,
      sessionCount: () => 0,
      clearSessionContexts: () => {},
      ensureSession: async () => ({}),
      runAgent: async () => ({ ok: true }),
      cancelAgent: async () => {},
      progressLevelFor: () => 'verbose',
      onInbound: () => {},
    },
  }
}

await check('every shipped channel exports the frozen contract surface (runtime shape)', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'fatiao-agentbot-contract-'))
  // v2: one account per bot (`multiAccount: true`) vs a single shared account.
  // Every shipped channel is now multi-account — wechat/signal too (one login /
  // one linked phone per bot record, bindable to a different agent each).
  const EXPECTED_MULTI_ACCOUNT = { feishu: true, qq: true, signal: true, telegram: true, wechat: true }
  try {
    for (const ch of REAL_CHANNELS) {
      const mod = await import(pathToFileURL(join(REAL_PACK, 'channels', ch, 'index.js')).href)
      assert.equal(mod.id, ch, `${ch}: id must equal the directory name`)
      assert.equal(typeof mod.createRuntime, 'function', `${ch}: createRuntime`)
      assert.equal(typeof mod.label?.zh, 'string', `${ch}: label.zh`)
      assert.equal(typeof mod.label?.en, 'string', `${ch}: label.en`)
      assert.ok(mod.caps && typeof mod.caps === 'object', `${ch}: caps`)
      assert.equal(typeof mod.caps.multiAccount, 'boolean', `${ch}: caps.multiAccount must be declared (fail-closed skip otherwise)`)
      assert.equal(mod.caps.multiAccount, EXPECTED_MULTI_ACCOUNT[ch], `${ch}: multiAccount`)
      const { deps, calls } = stubDeps(tmp)
      const rt = mod.createRuntime(deps)
      for (const key of ['start', 'stop', 'status', 'service', 'agentIdForBot', 'hooks', 'tools']) {
        assert.ok(rt[key] !== undefined, `${ch}: runtime.${key} missing`)
      }
      assert.equal(typeof rt.status(), 'object', `${ch}: status() returns a snapshot and never throws`)
      // v4 §11: the pack core spools the onboarding guidance into the channel's
      // outbox and kicks `drainOutbox` so it goes out NOW — a channel that does
      // not serve it turns the kick into a silent no-op (the guidance would wait
      // for the next poll cycle and could land after the agent's reply).
      await assert.doesNotReject(
        () => Promise.resolve(rt.service('drainOutbox', {})),
        `${ch}: runtime must serve drainOutbox (pack-core onboarding kick)`,
      )
      // Every channel routes its bot ids through deps.bindings; the legacy id a
      // single-account version used (`account` / `default`) must keep routing so
      // existing bindings and roomKeys are not orphaned (D2 back-compat).
      const probeBot = mod.ACCOUNT_BOT_ID || mod.BOT_ID || 'b1'
      assert.equal(rt.agentIdForBot(probeBot), 'a1', `${ch}: agentIdForBot routes through deps.bindings`)
      assert.ok(calls.some((c) => c[0] === 'resolveAgentForBot'), `${ch}: the binding lookup is the parent's`)
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

/** Top-level keys of the adapter's `services = { … }` object literal. */
function serviceKeys(source) {
  const at = source.indexOf('const services = {')
  if (at < 0) return []
  let depth = 0
  let i = source.indexOf('{', at)
  const start = i
  for (; i < source.length; i++) {
    if (source[i] === '{') depth++
    else if (source[i] === '}') {
      depth--
      if (depth === 0) break
    }
  }
  return [...source.slice(start + 1, i).matchAll(/^ {4}([A-Za-z0-9_]+)\s*:/gm)].map((m) => m[1])
}

await check('every channelCall the UI makes exists on that adapter (PORT A drift guard)', () => {
  const ui = readFileSync(join(REAL_PACK, 'ui', 'client.js'), 'utf8')
  for (const ch of REAL_CHANNELS) {
    const src = readFileSync(join(REAL_PACK, 'channels', ch, 'index.js'), 'utf8')
    const keys = new Set(serviceKeys(src))
    assert.ok(keys.size >= 5, `${ch}: services table not found (${[...keys].join(',')})`)
    const re = new RegExp(`callChannel\\('${ch}',\\s*'([A-Za-z0-9_]+)'`, 'g')
    const methods = new Set()
    let m
    while ((m = re.exec(ui))) methods.add(m[1])
    assert.ok(methods.size > 0, `${ch}: the UI never calls this adapter`)
    for (const method of methods) assert.ok(keys.has(method), `${ch}: UI calls missing service ${method}`)
  }
})

await check('no channel calls the host directly, imports a sibling, or ships its own QR/filekey', () => {
  for (const ch of REAL_CHANNELS) {
    const dir = join(REAL_PACK, 'channels', ch)
    for (const name of readdirSync(dir).filter((n) => n.endsWith('.js'))) {
      const src = readFileSync(join(dir, name), 'utf8')
      assert.ok(!/host\.call\s*\(/.test(src), `${ch}/${name}: must go through deps, not host.call`)
      assert.ok(!/hostCall\s*\(/.test(src), `${ch}/${name}: must go through deps.runAgent/ensureSession`)
      for (const other of REAL_CHANNELS) {
        if (other === ch) continue
        const sibling = new RegExp(`from '(\\.\\./)+${other}/`)
        assert.ok(!sibling.test(src), `${ch}/${name}: must not import the ${other} channel`)
      }
      assert.ok(!src.includes('data:image'), `${ch}/${name}: QR must travel as a matrix, not a data: URL`)
    }
    const hooks = readFileSync(join(dir, 'hooks.js'), 'utf8')
    assert.ok(hooks.includes('canonicalFilePath') && hooks.includes('absoluteFilePath'), `${ch}: hooks must dedupe + send via the shared helper`)
    assert.ok(hooks.includes('api?.cwd'), `${ch}: relative paths must resolve against the run cwd (both seats)`)
  }
})

await check('bot records never carry persona / replyProgress (they live on the AGENT)', () => {
  for (const ch of REAL_CHANNELS) {
    const dir = join(REAL_PACK, 'channels', ch)
    for (const botsFile of ['bots.js', 'store.js']) {
      const file = join(dir, botsFile)
      if (!existsSync(file)) continue
      const src = readFileSync(file, 'utf8')
      assert.ok(!/^\s*(persona|replyProgress)\s*[:=]/m.test(src), `${ch}/${botsFile}: the bot record must not carry persona/replyProgress`)
    }
  }
})

await check('createChannelDeps exposes the whole frozen surface', () => {
  const deps = createChannelDeps({ dataRoot: root, packDir, hostCall: async () => ({}), log: () => {}, warn: () => {} })
  const required = [
    'dataRoot',
    'packDir',
    'dataDir',
    'log',
    'warn',
    'hostRequire',
    'readConfig',
    'writeConfig',
    'listAgents',
    'getAgent',
    'addAgent',
    'listBindings',
    'bind',
    'unbind',
    'unbindAgent',
    'resolveAgentForBot',
    'roomKeyFor',
    'sessionIdFor',
    'rememberSessionId',
    'rotateRoom',
    'rememberSession',
    'sessionContext',
    'sessionCount',
    'clearSessionContexts',
    'ensureSession',
    'runAgent',
    'cancelAgent',
    'progressLevelFor',
    'onInbound',
  ]
  for (const key of required) {
    assert.equal(typeof deps[key], key === 'dataRoot' || key === 'packDir' ? 'string' : 'function', `deps.${key}`)
  }
  assert.equal(deps.dataDir('telegram'), join(packDir, 'data', 'channels', 'telegram'))
})

await check('readConfig/writeConfig only touch the declared keys', async () => {
  const patches = []
  const deps = createChannelDeps({
    dataRoot: root,
    packDir,
    hostCall: async (name, args) => {
      if (name === 'setPluginConfig') patches.push(args.patch)
      return {}
    },
    log: () => {},
    warn: () => {},
  })
  assert.deepEqual(deps.readConfig(), {})
  await deps.writeConfig({ enabled: true, bogus: 'drop me' })
  assert.deepEqual(patches, [{ enabled: true }])
  writeFileSync(join(packDir, 'config.json'), JSON.stringify({ enabled: true, bogus: 1 }))
  assert.deepEqual(deps.readConfig(), { enabled: true }, 'undeclared keys never surface')
})

await check('the event ring appends, reads and caps', () => {
  const deps = createChannelDeps({ dataRoot: root, packDir, hostCall: async () => ({}), log: () => {}, warn: () => {} })
  deps.onInbound({ channel: 'good', kind: 'inbound', botId: 'b1', peerKey: 'chat:1' })
  deps.onInbound({ channel: 'good', kind: 'inbound', botId: 'b1', peerKey: 'chat:2' })
  const events = readEventRing(packDir)
  assert.equal(events.length, 2)
  assert.equal(events.at(-1).peerKey, 'chat:2')
  assert.ok(events[0].ts > 0)
  for (let i = 0; i < 150; i++) deps.onInbound({ channel: 'good', kind: 'inbound', peerKey: `chat:${i}` })
  assert.equal(readEventRing(packDir).length, 100, 'ring capped at 100')
})

await check('a corrupt event ring reads as empty', () => {
  writeFileSync(join(packDir, 'data', 'events.json'), '{not json')
  assert.deepEqual(readEventRing(packDir), [])
})

await check('the fake channel runtime receives the deps (routing wiring)', async () => {
  const { addAgent } = await import('../agents.js')
  const { bind } = await import('../bindings.js')
  const deps = createChannelDeps({ dataRoot: root, packDir, hostCall: async () => ({}), log: () => {}, warn: () => {} })
  // Agents and bindings live in the PACK data dir; each channel keeps its own
  // bots under dataDir(<channel>).
  const agent = addAgent(join(packDir, 'data'), { name: 'A' })
  bind(join(packDir, 'data'), { agentId: agent.id, channel: 'good', botId: 'b1' })
  const mod = (await discoverChannels(packDir)).get('good')
  const runtime = mod.createRuntime(deps)
  assert.equal(runtime.agentIdForBot('b1'), agent.id)
})

rmSync(root, { recursive: true, force: true })
console.log(`\nchannels/registry.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
