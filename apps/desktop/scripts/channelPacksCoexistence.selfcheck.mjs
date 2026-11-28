#!/usr/bin/env node
// channelPacksCoexistence.selfcheck -- all five channel adapters in ONE process.
//
// The five standalone packs AND the `agents` pack are gone (#251): the adapters
// live in `src/main/bots/channels/<id>/index.js` and the HOST gateway
// (`bots/channels/manager.ts`) loads ALL of them into the main process, where a
// channel account and a desktop bot are one entity. Each adapter's own selfcheck
// proves its transport alone; this file is the cross-channel gate:
//
//   1. registry discovery finds exactly the five adapters, id === directory;
//   2. every adapter builds a runtime from the same deps object, and `status()`
//      never throws (a fresh install has no data at all);
//   3. unknown `service(method)` fails closed with the channel named;
//   4. every PORT A method name is host-legal (the multi-bot lane once shipped
//      `bots.list`, which the host regex rejects and which would kill the pack);
//   5. unbound bots resolve to no agent (fail-closed routing);
//   6. the same peer yields different session ids in every channel, `/new`
//      rotation changes the id, and sticky ids are per channel dir;
//   7. start()/stop() on every runtime resolves and leaves no interval behind
//      (tracked globally: unref'd timers are invisible to the runtime APIs).
//
// Offline: a stub deps object, temp data dirs, no host, no network. No adapter
// opens a connection because every data dir starts empty.
//
// Run: node apps/desktop/scripts/channelPacksCoexistence.selfcheck.mjs

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createStickyStore, newSessionId, roomKeyFor } from '../src/main/bots/channels/sessionmap-core.js'
import { discoverChannels } from '../src/main/bots/channels/registry.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..', '..')
const CHANNELS = join(REPO_ROOT, 'apps', 'desktop', 'src', 'main', 'bots', 'channels')

export const EXPECTED = ['feishu', 'qq', 'signal', 'telegram', 'wechat']
const SERVICE_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/

let pass = 0
let fail = 0
async function check(name, fn) {
  try {
    await fn()
    pass += 1
    console.log(`ok - ${name}`)
  } catch (err) {
    fail += 1
    console.error(`FAIL - ${name}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

// -- timer tracking ---------------------------------------------------------
const timing = { on: false, intervals: new Set(), longTimeouts: new Set() }
{
  const realSetInterval = globalThis.setInterval
  const realClearInterval = globalThis.clearInterval
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  globalThis.setInterval = function (fn, ms, ...rest) {
    const handle = realSetInterval(fn, ms, ...rest)
    if (timing.on) timing.intervals.add(handle)
    return handle
  }
  globalThis.clearInterval = function (handle) {
    timing.intervals.delete(handle)
    return realClearInterval(handle)
  }
  globalThis.setTimeout = function (fn, ms, ...rest) {
    const track = timing.on && typeof fn === 'function' && Number(ms) >= 1000
    if (!track) return realSetTimeout(fn, ms, ...rest)
    const handle = realSetTimeout(function (...args) {
      timing.longTimeouts.delete(handle)
      return fn.apply(this, args)
    }, ms, ...rest)
    timing.longTimeouts.add(handle)
    return handle
  }
  globalThis.clearTimeout = function (handle) {
    timing.longTimeouts.delete(handle)
    return realClearTimeout(handle)
  }
}

const TMP = mkdtempSync(join(tmpdir(), 'fatiao-channels-coexist-'))

/** The deps object CONTRACT.md freezes, stubbed for offline loading. */
function createDeps(tag) {
  const dirs = new Map()
  const dataDir = (channel) => {
    const id = String(channel)
    if (!dirs.has(id)) {
      const dir = join(TMP, tag, id)
      dirs.set(id, dir)
      createStickyStore({
        sessionIdsFile: join(dir, 'session-ids.json'),
        roomsFile: join(dir, 'rooms.json'),
      })
    }
    return dirs.get(id)
  }
  const sticky = new Map()
  const stickyFor = (channel) => {
    const id = String(channel)
    if (!sticky.has(id)) {
      sticky.set(
        id,
        createStickyStore({
          sessionIdsFile: join(dataDir(id), 'session-ids.json'),
          roomsFile: join(dataDir(id), 'rooms.json'),
        }),
      )
    }
    return sticky.get(id)
  }
  const log = []
  return {
    dataRoot: TMP,
    channelsRoot: join(TMP, tag, 'channels'),
    dataDir,
    log: (line) => log.push(String(line)),
    warns: [],
    warn(line) {
      this.warns.push(String(line))
    },
    hostRequire: async () => {
      throw new Error('hostRequire is not available in this test')
    },
    readConfig: () => ({}),
    writeConfig: async () => ({}),
    listAgents: () => [],
    getAgent: () => null,
    addAgent: () => {
      throw new Error('addAgent must not run at start')
    },
    listBindings: () => [],
    bind: () => {
      throw new Error('bind must not run at start')
    },
    unbind: () => {},
    unbindAgent: () => {},
    resolveAgentForBot: () => null,
    roomKeyFor,
    sessionIdFor: (roomKey, channel) => stickyFor(channel).sessionId(roomKey),
    rememberSessionId: (roomKey, sessionId, channel) => stickyFor(channel).remember(roomKey, sessionId),
    rotateRoom: (roomKey, channel) => stickyFor(channel).rotate(roomKey),
    rememberSession: () => {},
    sessionContext: () => null,
    sessionCount: () => 0,
    clearSessionContexts: () => 0,
    ensureSession: async () => ({}),
    runAgent: async () => ({ ok: true }),
    cancelAgent: async () => ({ ok: true }),
    progressLevelFor: () => 'verbose',
    onInbound: () => {},
    calls: [],
  }
}

// ── discovery ───────────────────────────────────────────────────────────────

let discovered
let modules
await check('registry discovers exactly the five adapters (id === directory)', async () => {
  modules = await discoverChannels(CHANNELS, { log: () => {} })
  discovered = [...modules.keys()].sort()
  assert.deepEqual(discovered, EXPECTED, `discovered ${discovered.join(', ')}`)
  for (const [id, mod] of modules) {
    assert.equal(mod.id, id, `${id}: module id must equal the directory`)
    assert.equal(typeof mod.createRuntime, 'function', `${id}: createRuntime missing`)
    assert.ok(mod.label && typeof mod.label.zh === 'string' && typeof mod.label.en === 'string', `${id}: label missing`)
    assert.equal(typeof mod.caps, 'object', `${id}: caps missing`)
  }
})

// ── one process, five runtimes ──────────────────────────────────────────────

let runtimes
let deps
await check('one deps object builds all five runtimes; status() never throws', () => {
  deps = createDeps('a')
  runtimes = new Map()
  timing.on = true
  for (const [id, mod] of modules) {
    const runtime = mod.createRuntime(deps)
    runtimes.set(id, runtime)
    for (const member of ['start', 'stop', 'status', 'service', 'agentIdForBot']) {
      assert.equal(typeof runtime[member], 'function', `${id}: runtime.${member} missing`)
    }
    const status = runtime.status()
    assert.ok(status && typeof status === 'object', `${id}: status() must return an object`)
    assert.ok(Array.isArray(status.bots), `${id}: status().bots must be an array`)
  }
})

await check('unknown service methods fail closed and name the channel', () => {
  for (const [id, runtime] of runtimes) {
    assert.throws(() => runtime.service('definitely-not-a-method', {}), new RegExp(`${id}: unknown channel method`), `${id}: service(unknown) must throw`)
  }
})

await check('every PORT A method name is host-legal', () => {
  // Each adapter's `const services = { … }` map is the declared surface; the
  // host rejects any name that does not match its registerService regex.
  for (const id of EXPECTED) {
    const source = readFileSync(join(CHANNELS, id, 'index.js'), 'utf8')
    const start = source.indexOf('const services = {')
    assert.ok(start >= 0, `${id}: no services map`)
    const end = source.indexOf('\n  }', start)
    const block = source.slice(start, end < 0 ? undefined : end)
    const names = [...block.matchAll(/^\s{2,6}(?:'([^']+)'|([a-zA-Z][a-zA-Z0-9_]*))\s*:/gm)].map((m) => m[1] ?? m[2])
    assert.ok(names.length >= 3, `${id}: services map looks empty`)
    for (const name of names) assert.match(name, SERVICE_NAME_RE, `${id}: illegal PORT A name '${name}'`)
  }
})

await check('unbound bots resolve to no agent (fail-closed routing)', () => {
  for (const [id, runtime] of runtimes) {
    assert.equal(runtime.agentIdForBot('b1'), null, `${id}: unbound bot must resolve to null`)
  }
})

await check('session ids differ per channel and satisfy /new rotation', () => {
  const key = (channel) => roomKeyFor('a1', channel, 'b1', 'peer')
  const ids = new Map(EXPECTED.map((channel) => [channel, deps.sessionIdFor(key(channel), channel)]))
  assert.equal(new Set(ids.values()).size, EXPECTED.length, `channel collision: ${[...ids].join(' ')}`)
  for (const [channel, sid] of ids) {
    assert.match(sid, /^plugin_sess_bot_[0-9a-f]{16}$/, `${channel}: unexpected id format ${sid}`)
    // sticky: asking again returns the same id
    assert.equal(deps.sessionIdFor(key(channel), channel), sid, `${channel}: sticky id drifted`)
    const rotated = deps.rotateRoom(key(channel), channel)
    const after = deps.sessionIdFor(key(channel), channel)
    assert.notEqual(after, sid, `${channel}: /new must derive a new id`)
    assert.equal(after, rotated, `${channel}: rotation must agree with the derived id`)
  }
  assert.equal(newSessionId('x'), newSessionId('x'), 'session ids are deterministic')
})

await check('start() + stop() resolves on every runtime without leaking timers', async () => {
  for (const [id, runtime] of runtimes) {
    await runtime.start()
    assert.ok(runtime.status(), `${id}: status() after start`)
  }
  for (const [id, runtime] of runtimes) {
    await runtime.stop()
    await runtime.stop() // stop must be idempotent
    assert.ok(runtime.status(), `${id}: status() after stop`)
  }
  timing.on = false
  const leaked = [...timing.intervals].length + [...timing.longTimeouts].length
  assert.equal(leaked, 0, `leaked timers after stop: ${leaked}`)
})

await check('two independent deps sets give independent runtimes (no shared state)', async () => {
  const depsA = createDeps('b1')
  const depsB = createDeps('b2')
  const a = modules.get('telegram').createRuntime(depsA)
  const b = modules.get('telegram').createRuntime(depsB)
  assert.notEqual(a, b, 'two createRuntime calls return two instances')
  const keyA = roomKeyFor('a1', 'telegram', 'b1', 'peer')
  depsA.sessionIdFor(keyA, 'telegram')
  const idB = depsB.sessionIdFor(keyA, 'telegram')
  assert.match(idB, /^plugin_sess_bot_[0-9a-f]{16}$/, 'the second deps set derives its own id')
  await a.start()
  await b.start()
  await a.stop()
  await b.stop()
})

rmSync(TMP, { recursive: true, force: true })

console.log(`\nchannelPacksCoexistence: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
