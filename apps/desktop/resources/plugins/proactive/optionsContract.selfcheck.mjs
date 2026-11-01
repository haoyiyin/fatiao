#!/usr/bin/env node
// proactive/optionsContract.selfcheck.mjs — the pack's settings page must be
// real: every options.json entry is READ by backend.js, its default matches the
// backend's own default, and the three option groups actually change behaviour.
//
// run (repo root): node apps/desktop/resources/plugins/proactive/optionsContract.selfcheck.mjs
//
// Why this gate exists: the plugin-authoring contract forbids decorative options
// (「禁止摆设 option」). A knob nobody reads is a defect, so this file proves
// consumption mechanically — literal presence in the backend source AND a
// behaviour change driven through `normalizePackConfig` / `tick`. It also holds
// the copy contract (QA-1029 F3): one language per field, en beside zh.
//
// Plain node (no tsx/electron). Temp data roots live under mkdtempSync and are
// deleted in `finally`.

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const BACKEND = join(HERE, 'backend.js')
const OPTIONS = join(HERE, 'options.json')

let passed = 0
let failed = 0
const fails = []

function check(name, fn) {
  try {
    fn()
    passed++
  } catch (e) {
    failed++
    fails.push(`${name}: ${e instanceof Error ? e.message : String(e)}`)
  }
}

async function checkAsync(name, fn) {
  try {
    await fn()
    passed++
  } catch (e) {
    failed++
    fails.push(`${name}: ${e instanceof Error ? e.message : String(e)}`)
  }
}

// ── timer stubs (the interval must follow config without leaking a handle) ──

const realSetInterval = globalThis.setInterval
const realClearInterval = globalThis.clearInterval
const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout
const timers = []

function installTimers() {
  globalThis.setInterval = (fn, ms) => {
    const t = { ms, kind: 'interval', cleared: false, fn }
    timers.push(t)
    return t
  }
  globalThis.clearInterval = (t) => {
    if (t) t.cleared = true
  }
  globalThis.setTimeout = (fn, ms) => {
    const t = { ms, kind: 'timeout', cleared: false, fired: false, fn }
    timers.push(t)
    return t
  }
  globalThis.clearTimeout = (t) => {
    if (t) t.cleared = true
  }
}

function restoreTimers() {
  globalThis.setInterval = realSetInterval
  globalThis.clearInterval = realClearInterval
  globalThis.setTimeout = realSetTimeout
  globalThis.clearTimeout = realClearTimeout
}

const liveIntervals = () => timers.filter((t) => t.kind === 'interval' && !t.cleared)

let importSeq = 0
function freshBackend() {
  importSeq += 1
  return import(pathToFileURL(BACKEND).href + `?contract=${importSeq}`)
}

const roots = []
function makeRoot() {
  const root = mkdtempSync(join(tmpdir(), 'fatiao-proactive-cfg-'))
  roots.push(root)
  mkdirSync(join(root, 'sessions'), { recursive: true })
  mkdirSync(join(root, 'artifacts'), { recursive: true })
  mkdirSync(join(root, 'logs'), { recursive: true })
  // One session + one artifact already exist BEFORE the first tick: that is the
  // back catalogue a re-enabled source must not replay.
  writeFileSync(join(root, 'sessions', 'index.json'), JSON.stringify({ version: 1, items: [{ sessionId: 's-old', title: 'Old chat', createdAt: 1_000 }] }))
  writeFileSync(join(root, 'artifacts', 'index.json'), JSON.stringify({ version: 1, items: [{ id: 'a-old', title: 'Old deck', updatedAt: 1_000 }] }))
  writeFileSync(join(root, 'pluginJobs.json'), JSON.stringify({ version: 1, items: [] }))
  writeFileSync(join(root, 'logs', 'approvals.jsonl'), '')
  return root
}

function makeBridge({ dataRoot, config } = {}) {
  const calls = []
  const services = new Map()
  const tools = new Map()
  const lifecycle = []
  const bridge = {
    slug: 'proactive',
    require: async () => {
      throw new Error('no host require in the selfcheck')
    },
    registerService: (name, fn) => services.set(name, fn),
    registerTool: (name, fn) => tools.set(name, fn),
    registerIpcChannel: () => {},
    registerRetrieval: () => {},
    onLifecycle: (fn) => lifecycle.push(fn),
    host: {
      call: async (name) => {
        if (name === 'getPluginConfig') return config === undefined ? {} : config
        calls.push({ name })
        return { ok: true, runId: `run-${calls.length}` }
      },
    },
    emitAgentEvent: () => {},
    askRaise: async () => ({}),
    createChildSession: async () => ({}),
    onBeforeAgentStart: () => {},
    onAgentSettled: () => {},
    services,
    tools,
    lifecycle,
    calls,
  }
  if (dataRoot !== undefined) bridge.dataRoot = dataRoot
  return bridge
}

// QA-1028 #3b (user round 2): the two per-source switches were removed from the
// settings page — the pack always watches sessions + artifacts.
// #219: `mode` joined the real knobs (auto / observe). The list stays DERIVED from
// the backend's own default config, so a new knob cannot ship undocumented and an
// option nobody reads cannot pass: `MODE_CHOICES` and `defaultPackConfig()` are the
// single source of truth, and this gate only maps option key → config field.
const CONFIG_FIELD = { interval: 'intervalMs', mode: 'mode', quietHours: 'quietHours' }
const OPTION_KEYS = Object.keys(CONFIG_FIELD)

/** register() only adopts a data root once, so every case pins its own. */
async function mount(backend, root, config) {
  const bridge = makeBridge({ dataRoot: root, config })
  backend.register(bridge)
  await bridge.services.get('setDataRoot')({ root })
  return bridge
}

async function main() {
  installTimers()
  const backend = await freshBackend()
  const src = readFileSync(BACKEND, 'utf-8')
  const options = JSON.parse(readFileSync(OPTIONS, 'utf-8')).options
  const byKey = new Map(options.map((o) => [o.key, o]))
  const defaults = backend.normalizePackConfig({})

  // ── 1. every shipped option is read by the backend ──
  check('options.json ships exactly the real knobs (cadence + mode + quiet hours)', () => {
    assert.deepEqual(options.map((o) => o.key).sort(), [...OPTION_KEYS].sort())
    assert.equal(options.filter((o) => o.type === 'boolean').length, 0, 'no per-source switches any more (QA-1028 #3b)')
    // Every real knob must have a field in the backend's own default config: the
    // mapping is the contract, so a knob with no config field is RED here rather
    // than silently decorative.
    for (const [key, field] of Object.entries(CONFIG_FIELD)) {
      assert.ok(field in defaults, `${key} maps to config field "${field}" but defaultPackConfig() has no such field`)
    }
  })
  for (const opt of options) {
    check(`option "${opt.key}" is read by backend.js (literal present in source)`, () => {
      assert.ok(src.includes(opt.key), `backend.js never mentions "${opt.key}" — decorative option`)
    })
  }

  // ── 2. defaults are the backend's own defaults (single source of truth) ──
  check('interval default = backend default intervalMs', () => {
    assert.equal(Number(byKey.get('interval').default) * 60_000, defaults.intervalMs)
    assert.equal(defaults.intervalMs, backend.TICK_INTERVAL_MS)
    assert.deepEqual(byKey.get('interval').choices, ['30', '60', '120', '240'])
  })
  check('no source switch is shipped, and both sources are always on', () => {
    assert.equal(backend.SOURCE_OPTION_KEYS, undefined, 'the per-source option keys are gone')
    assert.deepEqual(defaults.sources, { sessions: true, artifacts: true })
    assert.equal(Object.isFrozen(backend.SOURCE_ALWAYS_ON), true)
    for (const gone of ['watchSessions', 'watchArtifacts']) {
      assert.equal(byKey.has(gone), false, `${gone} still shipped in options.json`)
    }
  })
  check('the dropped sources (jobs / approvals) have no option left anywhere', () => {
    assert.deepEqual(Object.keys(defaults.sources).sort(), ['artifacts', 'sessions'])
    assert.deepEqual(backend.SOURCE_NAMES, ['sessions', 'artifacts'])
    for (const gone of ['watchJobs', 'watchApprovals']) {
      assert.equal(byKey.has(gone), false, `${gone} still shipped in options.json`)
    }
  })
  check('quietHours default = backend default quiet window (empty)', () => {
    assert.equal(byKey.get('quietHours').type, 'string')
    assert.equal(byKey.get('quietHours').default, defaults.quietHours)
    assert.equal(defaults.quietHours, '')
  })
  // QA-1028 §3/§5: the settings page is a real page now, so every option explains
  // itself. QA-1029 F3: the copy is split into `description` (zh) + `descriptionEn`
  // (en) — never glued into one string with a ` / ` separator, which printed both
  // languages at once in every locale.
  check('every option ships a description, and an English half beside it', () => {
    for (const opt of options) {
      assert.equal(typeof opt.description, 'string', `${opt.key} has no description`)
      assert.ok(/[\u4e00-\u9fff]/.test(opt.description), `${opt.key} description is not Chinese: ${JSON.stringify(opt.description)}`)
      assert.equal(typeof opt.descriptionEn, 'string', `${opt.key} has no descriptionEn`)
      assert.ok(opt.descriptionEn.trim().length > 0, `${opt.key} descriptionEn is empty`)
      assert.ok(/[A-Za-z]{4}/.test(opt.descriptionEn), `${opt.key} descriptionEn is not English: ${JSON.stringify(opt.descriptionEn)}`)
    }
  })
  check('no option copy glues two languages together with " / "', () => {
    const seen = []
    for (const opt of options) {
      for (const field of ['label', 'labelEn', 'description', 'descriptionEn']) {
        if (typeof opt[field] === 'string') seen.push([`${opt.key}.${field}`, opt[field]])
      }
      for (const field of ['choiceLabels', 'choiceLabelsEn']) {
        for (const [i, text] of (opt[field] ?? []).entries()) seen.push([`${opt.key}.${field}[${i}]`, text])
      }
    }
    assert.ok(seen.length > 0, 'no option copy found at all')
    for (const [where, text] of seen) {
      assert.ok(!text.includes(' / '), `${where} glues two languages into one string: ${JSON.stringify(text)}`)
    }
  })
  check('the quiet-hours option is rendered by the dedicated control (ui: quiet-hours)', () => {
    assert.equal(byKey.get('quietHours').ui, 'quiet-hours')
    for (const opt of options) {
      if (opt.key !== 'quietHours') assert.equal(opt.ui, undefined, `${opt.key} claims a ui control`)
    }
  })

  // ── 3. normalizePackConfig: garbage ⇒ defaults, partial ⇒ merged, out-of-set ⇒ default ──
  check('normalizePackConfig(undefined/null/{}/array/garbage) ⇒ all defaults', () => {
    for (const raw of [undefined, null, {}, [], 'nope', 42, true, { interval: {}, watchSessions: 'yes', quietHours: 5 }]) {
      assert.deepEqual(backend.normalizePackConfig(raw), defaults, `raw=${JSON.stringify(raw)}`)
    }
  })
  check('normalizePackConfig: each option is consumed by its own field', () => {
    assert.equal(backend.normalizePackConfig({ interval: '120' }).intervalMs, 7_200_000)
    assert.equal(backend.normalizePackConfig({ interval: '30' }).intervalMs, 1_800_000)
    assert.equal(backend.normalizePackConfig({ interval: '240' }).intervalMs, 14_400_000)
    // QA-1028 #3b: a legacy switch value cannot silence a source any more.
    assert.equal(backend.normalizePackConfig({ watchSessions: false }).sources.sessions, true)
    assert.equal(backend.normalizePackConfig({ watchArtifacts: false }).sources.artifacts, true)
    // A legacy config.json on an upgraded install may still carry these booleans:
    // they are ignored, and must not resurrect a source that is gone.
    const legacy = backend.normalizePackConfig({ watchJobs: false, watchApprovals: false })
    assert.deepEqual(legacy.sources, { sessions: true, artifacts: true })
    assert.equal('jobs' in legacy.sources, false, 'a dropped source must not come back through a legacy key')
    assert.equal(backend.normalizePackConfig({ quietHours: ' 23:00-08:00 ' }).quietHours, '23:00-08:00')
  })
  check('normalizePackConfig: a partial config keeps the other defaults', () => {
    const cfg = backend.normalizePackConfig({ interval: '30', watchArtifacts: false })
    assert.equal(cfg.intervalMs, 1_800_000)
    // QA-1028 #3b: the source switches are gone, so a legacy `false` is ignored.
    assert.equal(cfg.sources.artifacts, true)
    assert.equal(cfg.sources.sessions, true)
    assert.equal(cfg.quietHours, '')
  })
  check('normalizePackConfig: an out-of-set interval is clamped to the default, not accepted', () => {
    for (const bad of ['15', '0', '-60', '61', '007', '1e9', 'abc', '']) {
      assert.equal(backend.normalizePackConfig({ interval: bad }).intervalMs, defaults.intervalMs, `interval=${bad}`)
    }
  })

  // ── 4. quiet hours truth table (wrapping + same-day + boundaries) ──
  const at = (h, m) => new Date(2026, 9, 28, h, m, 0, 0).getTime()
  check('inQuietHours: a wrapping window (23:00-08:00) covers the night, not the day', () => {
    const w = '23:00-08:00'
    assert.equal(backend.inQuietHours(w, at(23, 0)), true, 'start minute is inside')
    assert.equal(backend.inQuietHours(w, at(23, 59)), true)
    assert.equal(backend.inQuietHours(w, at(0, 0)), true)
    assert.equal(backend.inQuietHours(w, at(7, 59)), true)
    assert.equal(backend.inQuietHours(w, at(8, 0)), false, 'end minute is outside (exclusive)')
    assert.equal(backend.inQuietHours(w, at(12, 0)), false)
    assert.equal(backend.inQuietHours(w, at(22, 59)), false)
  })
  check('inQuietHours: a same-day window (09:00-17:00) covers only that span', () => {
    const w = '09:00-17:00'
    assert.equal(backend.inQuietHours(w, at(8, 59)), false)
    assert.equal(backend.inQuietHours(w, at(9, 0)), true, 'start minute is inside')
    assert.equal(backend.inQuietHours(w, at(12, 0)), true)
    assert.equal(backend.inQuietHours(w, at(16, 59)), true)
    assert.equal(backend.inQuietHours(w, at(17, 0)), false, 'end minute is outside (exclusive)')
    assert.equal(backend.inQuietHours(w, at(23, 30)), false)
  })
  check('inQuietHours: empty / garbage / zero-length windows never suppress', () => {
    for (const bad of ['', '   ', '23:00', '23:00-', '25:00-08:00', '23:60-08:00', '08:00-08:00', 'night', null, undefined]) {
      for (const h of [0, 3, 12, 23]) {
        assert.equal(backend.inQuietHours(bad, at(h, 0)), false, `window=${JSON.stringify(bad)} hour=${h}`)
      }
    }
  })

  // ── 5. a disabled source is silent AND does not replay on re-enable ──
  // QA-1028 #3b: the settings page no longer offers per-source switches, so the
  // "a source is off" cases that used to live here are gone with the feature.
  // What must hold instead: a stale `watchArtifacts:false` in an old config.json
  // cannot silence an artifact delta, and the baseline always watermarks both.
  await checkAsync('a legacy watchArtifacts:false cannot silence the artifact source', async () => {
    const root = makeRoot()
    const bridge = await mount(backend, root, { watchArtifacts: false })

    const first = await backend.tick(at(10, 0))
    assert.equal(first.status, 'baseline')
    const afterBaseline = JSON.parse(readFileSync(join(root, 'agent', 'plugins', 'proactive', 'data', 'state.json'), 'utf-8'))
    assert.equal(afterBaseline.seen.artifactsMaxAt, 1_000, 'both sources are watermarked by the baseline now')
    assert.equal(afterBaseline.seen.sessionsMaxAt, 1_000)

    // A new artifact IS news, even though an old config says the source is off.
    const art = JSON.parse(readFileSync(join(root, 'artifacts', 'index.json'), 'utf-8'))
    art.items.push({ id: 'a-new', title: 'Fresh deck', updatedAt: at(10, 30) })
    writeFileSync(join(root, 'artifacts', 'index.json'), JSON.stringify(art))
    const second = await backend.tick(at(11, 0))
    assert.equal(second.status, 'dispatched', `the removed switch still silences the pack: ${second.status}`)
    assert.equal(bridge.calls.length, 1)
  })

  // ── 6. quiet hours suppress dispatch and do NOT consume the delta ──
  await checkAsync('a tick inside quiet hours records rule:quiet-hours and leaves the delta for later', async () => {
    const root = makeRoot()
    const bridge = await mount(backend, root, { quietHours: '23:00-08:00' })
    // Baseline outside the window so there is a watermark to compare against.
    await backend.tick(at(9, 0))
    const idx = JSON.parse(readFileSync(join(root, 'sessions', 'index.json'), 'utf-8'))
    idx.items.push({ sessionId: 's-night', title: 'Night work', createdAt: at(23, 30) })
    writeFileSync(join(root, 'sessions', 'index.json'), JSON.stringify(idx))

    const quiet = await backend.tick(at(23, 30))
    assert.equal(quiet.status, 'quiet')
    assert.equal(bridge.calls.length, 0, 'quiet must not dispatch')
    const state = JSON.parse(readFileSync(join(root, 'agent', 'plugins', 'proactive', 'data', 'state.json'), 'utf-8'))
    assert.equal(state.lastVerdict, 'quiet')
    assert.equal(state.seen.sessionsMaxAt, 1_000, 'quiet must not advance the watermark')
    const rows = readFileSync(join(root, 'agent', 'plugins', 'proactive', 'data', 'decisions.jsonl'), 'utf-8')
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => JSON.parse(l))
    assert.equal(rows[rows.length - 1].decidedBy, 'rule:quiet-hours')
    // Window over: the same delta is now dispatched (nothing was swallowed).
    const after = await backend.tick(at(8, 30))
    assert.equal(after.status, 'dispatched')
    assert.equal(bridge.calls.length, 1)
  })

  // ── 7. interval follows config, one handle only ──
  await checkAsync('re-arming twice leaves exactly one live interval at the configured ms', async () => {
    const root = makeRoot()
    const enabled = await mount(backend, root, { interval: '120' })
    // Nothing may touch the timers before the pack is started.
    assert.equal(liveIntervals().length, 0)
    backend.startTick()
    assert.equal(liveIntervals().length, 1)
    assert.equal(liveIntervals()[0].ms, backend.TICK_INTERVAL_MS, 'start arms the default cadence')

    await backend.tick(at(10, 0))
    assert.equal(liveIntervals().length, 1, `after first re-arm: ${liveIntervals().length} intervals`)
    assert.equal(liveIntervals()[0].ms, 7_200_000, 'interval:120 must re-arm to 2h')

    enabled.host.call = async (name) => {
      if (name === 'getPluginConfig') return { interval: '30' }
      enabled.calls.push({ name })
      return { ok: true }
    }
    await backend.tick(at(10, 30))
    assert.equal(liveIntervals().length, 1, `after second re-arm: ${liveIntervals().length} intervals`)
    assert.equal(liveIntervals()[0].ms, 1_800_000)

    // A config that flips back must not leak the previous handle either.
    enabled.host.call = async (name) => {
      if (name === 'getPluginConfig') return { interval: '60' }
      enabled.calls.push({ name })
      return { ok: true }
    }
    await backend.tick(at(11, 0))
    assert.equal(liveIntervals().length, 1, `after third re-arm: ${liveIntervals().length} intervals`)
    assert.equal(liveIntervals()[0].ms, 3_600_000)
    backend.stopTick()
    assert.equal(liveIntervals().length, 0)
  })

  // ── 8. the status tool explains WHY it is quiet ──
  await checkAsync('status reports the effective config after a tick', async () => {
    const root = makeRoot()
    const bridge = await mount(backend, root, { interval: '240', watchArtifacts: false, quietHours: '22:00-07:00' })
    await backend.tick(at(12, 0))
    const report = bridge.tools.get('status')()
    assert.deepEqual(report.config, {
      intervalMs: 14_400_000,
      // QA-1028 #3b: the legacy `watchArtifacts:false` is ignored on purpose.
      sources: { sessions: true, artifacts: true },
      quietHours: '22:00-07:00',
    })
    assert.equal(report.intervalMs, backend.TICK_INTERVAL_MS, 'no timer ⇒ nothing to re-arm, status stays honest')
  })
}

main()
  .catch((err) => {
    failed += 1
    fails.push(`harness: ${err instanceof Error ? err.stack ?? err.message : String(err)}`)
  })
  .finally(() => {
    restoreTimers()
    for (const root of roots) rmSync(root, { recursive: true, force: true })
    if (fails.length > 0) {
      console.error('\nFAILURES:')
      for (const line of fails) console.error(`  ✗ ${line}`)
    }
    console.log(`\n${passed} passed, ${failed} failed`)
    process.exitCode = failed === 0 ? 0 : 1
  })
