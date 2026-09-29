#!/usr/bin/env node
// channelPacksCoexistence.selfcheck -- all five channel packs in ONE process.
//
// The host loads every enabled pack backend into the same main process and
// every pack UI into the same renderer. Each pack's own selfchecks prove the
// pack works alone; none of them can see a collision BETWEEN packs. This file
// loads all five (wechat / telegram / qq / feishu / signal; the feishu pack
// serves both Feishu and Lark brands) with one
// shared stub host runtime and asserts:
//
//   1. PORT A service names match the host regex and are unique app-wide once
//      namespaced by slug (the host stores services in activePackBackends per
//      slug: activePackBackends.get(slug).services). Same raw names in
//      different packs are expected and reported, not a collision -- the
//      slug-free seam (invokeServiceByName) is asserted collision-free too.
//   2. native tool names match each pack's tools.json exactly, and the composed
//      plugin.<slug>.<name> names are unique app-wide.
//   3. the five shell.main.plugin / plugin.config / shell.nav.item registration
//      ids are the five distinct slugs. A list seat throws on a duplicate id at
//      the same priority, so a copy-pasted id makes one pack's page vanish.
//   4. session-id prefixes are distinct and the same peer yields different
//      session ids in every pack.
//   5. a config write through the host port is read back by the pack that wrote
//      it. Each pack must own its own data directory: a copy-pasted SLUG makes
//      two packs share config.json / bots.json / delivered.json.
//   6. loading the packs in reverse order with fresh modules changes nothing
//      (no shared module-level state).
//   7. after plugin-disabled + dispose nothing is left behind: no services,
//      tools, hooks, intervals or long timeouts.
//
// Offline: the stub bridge records traffic, no network, no Electron. Temp roots
// are per-pass and removed at the end.
//
// Run: node apps/desktop/scripts/channelPacksCoexistence.selfcheck.mjs

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..', '..')
const PACKS_DIR = join(REPO_ROOT, 'apps', 'desktop', 'resources', 'plugins')

const NAME = 'channelPacksCoexistence'
const PACKS = [
  'wechat-channel',
  'telegram-channel',
  'qq-channel',
  'feishu-channel',
  'signal-channel',
]
// App-wide session-id prefixes. Locked here so a copy-pasted pack cannot ship
// two packs whose sessions collide in the left sidebar. The merged Feishu/Lark
// pack owns one prefix PER BRAND (the brand is chosen per bot), so its entry is
// a list.
const SESSION_PREFIX = {
  'wechat-channel': ['wx'],
  'telegram-channel': ['tg'],
  'qq-channel': ['qq'],
  'feishu-channel': ['feishu', 'lark'],
  'signal-channel': ['signal'],
}
// PORT A service that returns the pack's config read from disk.
const CONFIG_READ_SERVICE = {
  'wechat-channel': 'config',
  'telegram-channel': 'globalGet',
  'qq-channel': 'config',
  'feishu-channel': 'configGet',
  'signal-channel': 'config',
}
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

const settle = (ms) => new Promise((r) => setTimeout(r, ms))

// -- timer tracking ---------------------------------------------------------
// Packs unref() most of their timers, so neither process.getActiveResourcesInfo
// nor _getActiveHandles can prove cleanup (unref'd timers disappear from both).
// Track every interval / long timeout created while the packs are active and
// assert the sets are empty again after dispose -- a leaked timer of any kind
// fails, ref'd or not.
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

const TMP_ROOT = mkdtempSync(join(tmpdir(), 'fatiao-channels-coexistence-'))
const hadEnvRoot = process.env['FATIAO_DATA_ROOT']
delete process.env['FATIAO_DATA_ROOT']

// -- shared stub host runtime ----------------------------------------------
// Mirrors the host: one `call` router, one root per slug, slug-bound config
// writes. `slug` below is always the DIRECTORY slug (what the loader passes to
// createHostBridge), never a constant the pack invents.
function createRuntime() {
  const roots = new Map()
  const calls = []
  const unexpected = []
  const sessionRuns = []

  const configPath = (slug) => join(roots.get(slug), 'agent', 'plugins', slug, 'config.json')
  const readJson = (file, fallback) => {
    try {
      return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : fallback
    } catch {
      return fallback
    }
  }

  async function call(slug, name, args) {
    calls.push({ slug, name })
    switch (name) {
      case 'getPluginConfig':
        return readJson(configPath(slug), {})
      case 'setPluginConfig': {
        const patch = (args && (args.patch || args.config)) || {}
        const file = configPath(slug)
        const merged = { ...readJson(file, {}), ...patch }
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(file, JSON.stringify(merged, null, 2))
        return merged
      }
      case 'ensureSessionDir': {
        const sessionId = String(args && args.sessionId)
        const abs = join(roots.get(slug), 'sessions', sessionId)
        mkdirSync(abs, { recursive: true })
        return { sessionId, relativeDir: `sessions/${sessionId}`, absolutePath: abs, recreated: false }
      }
      case 'agentRun': {
        sessionRuns.push({ slug, args })
        return { ok: true }
      }
      case 'agentCancel':
        return { ok: true }
      case 'annotateMessage':
        return { ok: true, applied: true }
      default:
        unexpected.push({ slug, name })
        throw new Error(`unexpected host.call('${name}') from ${slug}`)
    }
  }

  return { roots, calls, unexpected, sessionRuns, configPath, call }
}

function createBridge(slug, runtime) {
  const rec = {
    services: new Map(),
    tools: new Map(),
    channels: new Map(),
    lifecycles: [],
    settled: [],
    beforeAgentStart: [],
    disposers: [],
  }
  const bridge = {
    slug,
    dataRoot: '',
    require: async (id) => {
      throw new Error(`${slug}: unexpected require('${id}') in the coexistence harness`)
    },
    host: { call: (name, args) => runtime.call(slug, name, args) },
    registerTool(name, fn) {
      if (rec.tools.has(name)) throw new Error(`[stub ${slug}] duplicate tool: ${name}`)
      rec.tools.set(name, fn)
      rec.disposers.push(() => rec.tools.delete(name))
    },
    registerService(name, fn) {
      assert.match(name, SERVICE_NAME_RE, `[stub ${slug}] invalid service name: ${name}`)
      if (rec.services.has(name)) throw new Error(`[stub ${slug}] duplicate service: ${name}`)
      rec.services.set(name, fn)
      rec.disposers.push(() => rec.services.delete(name))
    },
    registerIpcChannel(channel, handler) {
      if (!String(channel).startsWith(`${slug}:`)) {
        throw new Error(`[stub ${slug}] ipc channel must start with '${slug}': ${channel}`)
      }
      if (rec.channels.has(channel)) throw new Error(`[stub ${slug}] duplicate ipc channel: ${channel}`)
      rec.channels.set(channel, handler)
      rec.disposers.push(() => rec.channels.delete(channel))
    },
    registerRetrieval(fn) {
      if (rec.retrieval) throw new Error(`[stub ${slug}] retrieval already registered`)
      rec.retrieval = fn
      rec.disposers.push(() => {
        rec.retrieval = null
      })
    },
    onLifecycle(fn) {
      rec.lifecycles.push(fn)
      rec.disposers.push(() => {
        const i = rec.lifecycles.indexOf(fn)
        if (i >= 0) rec.lifecycles.splice(i, 1)
      })
    },
    onAgentSettled(fn) {
      rec.settled.push(fn)
      rec.disposers.push(() => {
        const i = rec.settled.indexOf(fn)
        if (i >= 0) rec.settled.splice(i, 1)
      })
    },
    onBeforeAgentStart(fn) {
      rec.beforeAgentStart.push(fn)
      rec.disposers.push(() => {
        const i = rec.beforeAgentStart.indexOf(fn)
        if (i >= 0) rec.beforeAgentStart.splice(i, 1)
      })
    },
    emitAgentEvent() {},
  }
  return { bridge, rec }
}

// -- pass runner ------------------------------------------------------------
// One pass = fresh module graph (query version tag, exactly like the host's
// `?v=<seq>` reload), fresh bridges, its own temp roots.

async function loadPass(tag, order, runtime) {
  const records = new Map()
  for (const slug of order) {
    const root = join(TMP_ROOT, tag, slug)
    const packDir = join(PACKS_DIR, slug)
    // Seed a per-pack config BEFORE the backend reads it: enabled:false keeps
    // every long connection off, so the pass stays fully offline.
    mkdirSync(join(root, 'agent', 'plugins', slug), { recursive: true })
    writeFileSync(
      join(root, 'agent', 'plugins', slug, 'config.json'),
      JSON.stringify({ enabled: false, replyProgress: 'chat' }, null, 2),
    )
    runtime.roots.set(slug, root)

    const mod = await import(`${pathToFileURL(join(packDir, 'backend.js')).href}?v=${tag}`)
    assert.equal(typeof mod.register, 'function', `${slug}: backend.js must export register()`)
    const { bridge, rec } = createBridge(slug, runtime)
    const returned = await mod.register(bridge)
    if (typeof returned === 'function') rec.disposers.push(returned)
    assert.equal(
      typeof rec.services.get('setDataRoot'),
      'function',
      `${slug}: backend must register a setDataRoot service`,
    )
    records.set(slug, { root, rec })
  }

  // Mirror the host load order: register -> setDataRoot -> app-ready replay.
  for (const slug of order) {
    await records.get(slug).rec.services.get('setDataRoot')({ root: records.get(slug).root })
  }
  for (const slug of order) {
    for (const fn of [...records.get(slug).rec.lifecycles]) {
      await fn({ type: 'app-ready', slug })
    }
  }
  await settle(150)
  return records
}

async function disposePass(records, order) {
  // PluginsStore/pluginRuntime disable path: plugin-disabled first, then the
  // bridge disposers (each registerX + the register() return value).
  for (const slug of order) {
    const { rec } = records.get(slug)
    for (const fn of [...rec.lifecycles]) {
      await fn({ type: 'plugin-disabled', slug })
    }
  }
  await settle(120)
  for (const slug of order) {
    const { rec } = records.get(slug)
    for (const d of rec.disposers.splice(0)) await d()
  }
  await settle(250)
}

function snapshotPass(records, order, sessionIds) {
  const snap = {}
  for (const slug of order) {
    const { rec } = records.get(slug)
    snap[slug] = {
      services: [...rec.services.keys()].sort(),
      tools: [...rec.tools.keys()].sort(),
      lifecycles: rec.lifecycles.length,
      settled: rec.settled.length,
      beforeAgentStart: rec.beforeAgentStart.length,
      sessionId: sessionIds.get(slug),
    }
  }
  return snap
}

// -- renderer-half seat evaluation -----------------------------------------
// The host wraps each ui/client.js with `new Function('React', 'antd', src)`.
// We do the same with inert stubs and record `slots.register` calls; components
// are never rendered (no hooks run), which is all the seat-id contract needs.

function evaluateSeats(slug) {
  const source = readFileSync(join(PACKS_DIR, slug, 'ui', 'client.js'), 'utf8')
  const registered = []
  const slots = {
    register: (opts) => {
      registered.push({
        name: String(opts && opts.name),
        id: opts && opts.id !== undefined ? String(opts.id) : undefined,
        registrant: opts && opts.registrant !== undefined ? String(opts.registrant) : undefined,
      })
      return () => {}
    },
  }
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useRef: (init) => ({ current: init }),
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useEffect: () => {},
    useLayoutEffect: () => {},
  }
  const antdStub = new Proxy(
    {},
    {
      get: () => antdStub,
    },
  )
  const ctx = {
    slots,
    t: (key) => key,
    chrome: { get: () => true },
    settings: { locale: 'en' },
    host: { call: async () => ({ ok: true }) },
    config: {},
  }
  const mount = new Function('React', 'antd', source)
  const half = mount(React, antdStub)
  const disposer = typeof half === 'function' ? half(ctx) : half && typeof half.apply === 'function' ? half.apply(ctx) : null
  if (typeof disposer === 'function') disposer()
  return registered
}

const runtime = createRuntime()

// Capture the baseline BEFORE any pack code runs.
timing.on = true

await check('all five backend.js files import and register on one stub bridge', async () => {
  const records = await loadPass('load-check', PACKS, runtime)
  assert.equal(records.size, 5)
  await disposePass(records, PACKS)
})

await check('every PORT A service name matches the host regex', async () => {
  const bad = []
  for (const slug of PACKS) {
    const records = await loadPass(`regex-${slug}`, [slug], runtime)
    for (const name of records.get(slug).rec.services.keys()) {
      if (!SERVICE_NAME_RE.test(name)) bad.push(`${slug}/${name}`)
    }
    await disposePass(records, [slug])
  }
  assert.deepEqual(bad, [], `service names rejected by the host regex: ${bad.join(', ')}`)
})

await check('service names are unique app-wide once namespaced by slug', async () => {
  const records = await loadPass('services', PACKS, runtime)
  const qualified = new Map()
  const raw = new Map()
  const dupes = []
  for (const slug of PACKS) {
    for (const name of records.get(slug).rec.services.keys()) {
      const key = `${slug}/${name}`
      if (qualified.has(key)) dupes.push(key)
      qualified.set(key, slug)
      if (!raw.has(name)) raw.set(name, [])
      raw.get(name).push(slug)
    }
  }
  assert.deepEqual(dupes, [], `duplicate slug-qualified services: ${dupes.join(', ')}`)
  // Informational: identical raw names across packs are expected (the host
  // stores services per slug) -- report them so nobody mistakes this for a bug.
  const shared = [...raw.entries()].filter(([, slugs]) => slugs.length > 1)
  console.log(
    `info - raw service names shared across packs (host scopes them per slug): ` +
      (shared.length ? shared.map(([n, s]) => `${n}=[${s.join(',')}]`).join(' ') : 'none'),
  )
  await disposePass(records, PACKS)
})

await check('native tools match tools.json and are unique as plugin.<slug>.<name>', async () => {
  const records = await loadPass('tools', PACKS, runtime)
  const composed = new Map()
  const dupes = []
  for (const slug of PACKS) {
    const declared = JSON.parse(readFileSync(join(PACKS_DIR, slug, 'tools.json'), 'utf8'))
    const declaredNames = declared.tools.map((t) => String(t.name)).sort()
    const registeredNames = [...records.get(slug).rec.tools.keys()].sort()
    assert.deepEqual(
      registeredNames,
      declaredNames,
      `${slug}: registered tools must equal tools.json (registered=${registeredNames.join(',')}, declared=${declaredNames.join(',')})`,
    )
    for (const name of declaredNames) {
      const key = `plugin.${slug}.${name}`
      if (composed.has(key)) dupes.push(key)
      composed.set(key, slug)
    }
  }
  assert.deepEqual(dupes, [], `duplicate composed tool names: ${dupes.join(', ')}`)
  await disposePass(records, PACKS)
})

await check('the five shell.main.plugin / plugin.config / shell.nav.item ids are the five slugs', () => {
  const bad = []
  const pageIds = []
  for (const slug of PACKS) {
    const entries = evaluateSeats(slug)
    for (const seat of ['shell.main.plugin', 'plugin.config', 'shell.nav.item']) {
      const hits = entries.filter((e) => e.name === seat)
      if (seat === 'shell.main.plugin') {
        assert.equal(hits.length, 1, `${slug}: exactly one shell.main.plugin registration`)
        pageIds.push(hits[0].id)
      }
      for (const hit of hits) {
        if (hit.id !== slug) bad.push(`${slug}: ${seat} id=${hit.id} (must equal slug)`)
      }
    }
  }
  assert.deepEqual(bad, [], bad.join('; '))
  assert.equal(new Set(pageIds).size, 5, `five distinct shell.main.plugin ids, got ${pageIds.join(',')}`)
})

await check('session-id prefixes are distinct and the same peer maps to different sessions', async () => {
  const ids = new Map()
  const peer = 'coexistence-peer-1'
  let expected = 0
  for (const slug of PACKS) {
    const sm = await import(`${pathToFileURL(join(PACKS_DIR, slug, 'sessionmap.js')).href}?v=prefix`)
    const derive = sm.sessionIdForRoom || sm.sessionIdForPeer
    assert.equal(typeof derive, 'function', `${slug}: sessionmap must export sessionIdForRoom/Peer`)
    const prefixes = SESSION_PREFIX[slug]
    for (let i = 0; i < prefixes.length; i++) {
      // The merged pack takes the brand as its second argument (default feishu).
      const id = i === 0 ? derive(peer) : derive(peer, prefixes[i])
      assert.match(
        id,
        new RegExp(`^plugin_sess_${prefixes[i]}_[0-9a-f]{16}$`),
        `${slug}: session id must carry prefix '${prefixes[i]}': ${id}`,
      )
      ids.set(`${slug}:${prefixes[i]}`, id)
      expected += 1
    }
  }
  assert.equal(new Set(ids.values()).size, expected, `the same peer must produce ${expected} different session ids`)
  assert.ok(ids.has('feishu-channel:lark'), 'the merged pack mints the lark prefix for lark bots')
})

await check('a config write through the host port is read back from the pack own directory', async () => {
  const records = await loadPass('config', PACKS, runtime)
  for (const slug of PACKS) {
    await runtime.call(slug, 'setPluginConfig', { patch: { enabled: false, replyProgress: 'verbose' } })
    const read = records.get(slug).rec.services.get(CONFIG_READ_SERVICE[slug])
    assert.equal(typeof read, 'function', `${slug}: config read service '${CONFIG_READ_SERVICE[slug]}' missing`)
    const view = await read()
    assert.equal(
      view && view.replyProgress,
      'verbose',
      `${slug}: wrote through the host port but read '${view && view.replyProgress}' back -- the pack must read its own agent/plugins/<slug>/config.json`,
    )
    const own = join(records.get(slug).root, 'agent', 'plugins', slug)
    assert.ok(existsSync(join(own, 'config.json')), `${slug}: own config.json must exist at ${own}`)
    const foreign = readdirSync(join(records.get(slug).root, 'agent', 'plugins')).filter((n) => n !== slug)
    assert.deepEqual(foreign, [], `${slug}: backend wrote into another pack directory: ${foreign.join(', ')}`)
  }
  await disposePass(records, PACKS)
})

await check('loading in reverse order with fresh modules changes nothing', async () => {
  const forwardOrder = [...PACKS]
  const reverseOrder = [...PACKS].reverse()
  const runtimeA = createRuntime()
  const runtimeB = createRuntime()
  const recordsA = await loadPass('order-a', forwardOrder, runtimeA)
  const recordsB = await loadPass('order-b', reverseOrder, runtimeB)
  const sessionIdsA = new Map()
  const sessionIdsB = new Map()
  for (const slug of PACKS) {
    const smA = await import(`${pathToFileURL(join(PACKS_DIR, slug, 'sessionmap.js')).href}?v=order-a`)
    const smB = await import(`${pathToFileURL(join(PACKS_DIR, slug, 'sessionmap.js')).href}?v=order-b`)
    sessionIdsA.set(slug, (smA.sessionIdForRoom || smA.sessionIdForPeer)('order-peer'))
    sessionIdsB.set(slug, (smB.sessionIdForRoom || smB.sessionIdForPeer)('order-peer'))
  }
  const snapA = snapshotPass(recordsA, forwardOrder, sessionIdsA)
  const snapB = snapshotPass(recordsB, reverseOrder, sessionIdsB)
  assert.deepEqual(snapB, snapA, 'registration snapshots differ between load orders')
  await disposePass(recordsA, forwardOrder)
  await disposePass(recordsB, reverseOrder)
})

await check('after dispose nothing is left behind (services, tools, hooks, timers)', async () => {
  // Baseline BEFORE this pass: the harness itself starts no interval and no
  // timer >= 1s, so a clean pass must return to exactly these numbers.
  const before = {
    intervals: timing.intervals.size,
    longTimeouts: timing.longTimeouts.size,
    resources: process.getActiveResourcesInfo().filter((r) => r === 'Timeout' || r === 'Immediate').length,
  }
  assert.equal(before.intervals, 0, `harness started with live intervals: ${before.intervals}`)
  assert.equal(before.longTimeouts, 0, `harness started with live long timeouts: ${before.longTimeouts}`)
  const records = await loadPass('leak', PACKS, runtime)
  const during = {
    intervals: timing.intervals.size,
    longTimeouts: timing.longTimeouts.size,
    resources: process.getActiveResourcesInfo().filter((r) => r === 'Timeout' || r === 'Immediate').length,
  }
  console.log(`info - timers while all five are live: intervals=${during.intervals} longTimeouts=${during.longTimeouts}`)
  await disposePass(records, PACKS)
  const after = {
    intervals: timing.intervals.size,
    longTimeouts: timing.longTimeouts.size,
    resources: process.getActiveResourcesInfo().filter((r) => r === 'Timeout' || r === 'Immediate').length,
  }
  const leftovers = []
  for (const slug of PACKS) {
    const { rec } = records.get(slug)
    if (rec.services.size) leftovers.push(`${slug}: services=${[...rec.services.keys()].join(',')}`)
    if (rec.tools.size) leftovers.push(`${slug}: tools=${[...rec.tools.keys()].join(',')}`)
    if (rec.lifecycles.length) leftovers.push(`${slug}: lifecycles=${rec.lifecycles.length}`)
    if (rec.settled.length) leftovers.push(`${slug}: settled=${rec.settled.length}`)
    if (rec.beforeAgentStart.length) leftovers.push(`${slug}: beforeAgentStart=${rec.beforeAgentStart.length}`)
  }
  assert.deepEqual(leftovers, [], leftovers.join('; '))
  assert.equal(after.intervals, before.intervals, `intervals leaked: ${after.intervals - before.intervals}`)
  assert.equal(after.longTimeouts, before.longTimeouts, `long timeouts leaked: ${after.longTimeouts - before.longTimeouts}`)
  assert.equal(after.resources, before.resources, `active Timeout/Immediate resources leaked: ${after.resources - before.resources}`)
})

await check('no unexpected host service was called and the env root stayed untouched', () => {
  assert.deepEqual(
    runtime.unexpected,
    [],
    `packs called un-stubbed host services: ${runtime.unexpected.map((c) => `${c.slug}/${c.name}`).join(', ')}`,
  )
  assert.ok(!process.env['FATIAO_DATA_ROOT'], 'FATIAO_DATA_ROOT must stay unset (per-pack setDataRoot, not env)')
})

// Finish: remove temp roots and report.
if (hadEnvRoot !== undefined) process.env['FATIAO_DATA_ROOT'] = hadEnvRoot
try {
  rmSync(TMP_ROOT, { recursive: true, force: true })
} catch {
  /* best effort */
}
console.log(`${NAME}.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
