#!/usr/bin/env node
// proactive/backend.selfcheck.mjs — the pack owns the hourly clock; this gate
// pins the whole side-effect surface in pack form (plain node, no electron).
//
// run (repo root): node apps/desktop/resources/plugins/proactive/backend.selfcheck.mjs
//
// Why the gate lives here: #183 moved proactive from a host scheduler
// (`src/main/agent/proactive/**`, deleted) back into a PURE PLUGIN. The pack is
// now the only scheduler, so the three product invariants have no other guard:
//   ① 静默是免费的 — an unchanged dataRoot means ZERO `host.call`s (no tokens);
//   ② 有 delta ⇒ **恰好一次** `agentRun` 到主 chat（`sessionId:'main'`、
//      `hiddenUserTurn:true`），goal 里必须带 `SILENT` 哨兵约定；
//   ③ 永不抛 — host 抛错 / state 坏 / 写盘失败都只 warn，delta 下一小时重试。
//
// QA-1028 #3: the watched set is sessions + artifacts ONLY. `pluginJobs.json` and
// `logs/approvals.jsonl` stay in the fixtures on purpose — the pack must IGNORE
// them (a job run or an approval row alone is silently "no delta"), which is what
// the "sources are sessions+artifacts only" assertions below prove.
//
// This file also re-homes the still-live assertions of the six deleted
// `main/agent/proactive/*.selfcheck.mjs` (digest char caps, fail-closed silence,
// zero-model-call path). The 60-minute gap and the daily cap are GONE by user
// decision and are deliberately NOT ported. Mapping table: 183-reports/proactive.md.
//
// Plain node only (no tsx): stubs `setInterval`/`setTimeout`/`Date.now` so the
// clock can be stepped exactly, and imports backend.js fresh per case with a
// unique query string so each case gets its own module state.

import assert from 'node:assert/strict'
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const BACKEND = join(HERE, 'backend.js')
const REPO = join(HERE, '..', '..', '..', '..', '..')
const PROJECTION = join(REPO, 'packages', 'shared', 'src', 'sessionProjection.ts')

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

function note(line) {
  console.log(`note: ${line}`)
}

// ── clock + timer stubs (installed before any tick is driven) ──

const clock = { now: 1_700_000_000_000 }
const realNow = Date.now
const realSetInterval = globalThis.setInterval
const realClearInterval = globalThis.clearInterval
const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout
const timers = []

function installClock() {
  Date.now = () => clock.now
  globalThis.setInterval = (fn, ms) => {
    const t = { ms, kind: 'interval', cleared: false, fired: false }
    t.fn = () => {
      t.fired = true
      return fn()
    }
    timers.push(t)
    return t
  }
  globalThis.clearInterval = (t) => {
    if (t) t.cleared = true
  }
  globalThis.setTimeout = (fn, ms) => {
    const t = { ms, kind: 'timeout', cleared: false, fired: false }
    t.fn = () => {
      t.fired = true
      return fn()
    }
    timers.push(t)
    return t
  }
  globalThis.clearTimeout = (t) => {
    if (t) t.cleared = true
  }
}

function restoreClock() {
  Date.now = realNow
  globalThis.setInterval = realSetInterval
  globalThis.clearInterval = realClearInterval
  globalThis.setTimeout = realSetTimeout
  globalThis.clearTimeout = realClearTimeout
}

const liveIntervals = () => timers.filter((t) => t.kind === 'interval' && !t.cleared)
/** A fired timeout is no longer pending; only un-fired ones count as scheduled. */
const liveTimeouts = () => timers.filter((t) => t.kind === 'timeout' && !t.cleared && !t.fired)

let importSeq = 0
function freshBackend() {
  importSeq += 1
  return import(pathToFileURL(BACKEND).href + `?case=${importSeq}`)
}

// ── fixtures ──

function makeRoot() {
  const root = mkdtempSync(join(tmpdir(), 'fatiao-proactive-pack-'))
  mkdirSync(join(root, 'sessions'), { recursive: true })
  mkdirSync(join(root, 'artifacts'), { recursive: true })
  mkdirSync(join(root, 'logs'), { recursive: true })
  writeFileSync(join(root, 'sessions', 'index.json'), JSON.stringify({ version: 1, items: [{ sessionId: 's-old', title: 'Old chat', createdAt: clock.now - 60_000 }], deleted: [] }))
  writeFileSync(join(root, 'artifacts', 'index.json'), JSON.stringify({ version: 1, items: [] }))
  // NOT sources any more (QA-1028 #3) — kept on disk so the "ignored" assertions
  // below can prove a job run / an approval row never earns a dispatch.
  writeFileSync(join(root, 'pluginJobs.json'), JSON.stringify({ version: 1, items: [] }))
  writeFileSync(join(root, 'logs', 'approvals.jsonl'), '')
  writeFileSync(join(root, 'ui-locale'), 'zh')
  // Configured model (what `decisions.jsonl` must attribute the dispatch to).
  writeFileSync(join(root, 'settings.json'), JSON.stringify({ llmProvider: 'custom-x', llmModel: 'm-9', customModels: [{ id: 'custom-x', modelId: 'm-9' }] }))
  return root
}

function appendArtifact(root, row) {
  const file = join(root, 'artifacts', 'index.json')
  const idx = JSON.parse(readFileSync(file, 'utf-8'))
  idx.items.push(row)
  writeFileSync(file, JSON.stringify(idx))
}

function appendSession(root, row) {
  const file = join(root, 'sessions', 'index.json')
  const idx = JSON.parse(readFileSync(file, 'utf-8'))
  idx.items.push(row)
  writeFileSync(file, JSON.stringify(idx))
}

function appendJobRun(root, row) {
  const file = join(root, 'pluginJobs.json')
  const idx = JSON.parse(readFileSync(file, 'utf-8'))
  idx.items.push(row)
  writeFileSync(file, JSON.stringify(idx))
}

function appendApprovalRow(root, row) {
  appendFileSync(join(root, 'logs', 'approvals.jsonl'), `${JSON.stringify(row)}\n`)
}

function stateFilePath(root) {
  return join(root, 'agent', 'plugins', 'proactive', 'data', 'state.json')
}

function decisionsFilePath(root) {
  return join(root, 'agent', 'plugins', 'proactive', 'data', 'decisions.jsonl')
}

function proposalsFilePath(root) {
  return join(root, 'agent', 'plugins', 'proactive', 'data', 'proposals.jsonl')
}

function readProposalRows(root) {
  if (!existsSync(proposalsFilePath(root))) return []
  return readFileSync(proposalsFilePath(root), 'utf-8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line))
}

function readDecisions(root) {
  if (!existsSync(decisionsFilePath(root))) return []
  return readFileSync(decisionsFilePath(root), 'utf-8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line))
}

function readStateFile(root) {
  return JSON.parse(readFileSync(stateFilePath(root), 'utf-8'))
}

function botStateFilePath(root, botId) {
  return join(root, 'agent', 'plugins', 'proactive', 'data', 'bots', botId, 'state.json')
}

function botDecisionsFilePath(root, botId) {
  return join(root, 'agent', 'plugins', 'proactive', 'data', 'bots', botId, 'decisions.jsonl')
}

function botProposalsFilePath(root, botId) {
  return join(root, 'agent', 'plugins', 'proactive', 'data', 'bots', botId, 'proposals.jsonl')
}

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf-8'))
  } catch {
    return fallback
  }
}

function writeBotsFile(root, bots) {
  mkdirSync(join(root, 'bots'), { recursive: true })
  writeFileSync(join(root, 'bots', 'bots.json'), JSON.stringify({ version: 1, bots }))
}

function writeDisabled(root, slugs) {
  mkdirSync(join(root, 'agent', 'plugins'), { recursive: true })
  writeFileSync(join(root, 'agent', 'plugins', 'disabled.json'), JSON.stringify(slugs))
}

function writeDisabledBots(root, map) {
  mkdirSync(join(root, 'agent', 'plugins'), { recursive: true })
  writeFileSync(join(root, 'agent', 'plugins', 'disabled-bots.json'), JSON.stringify(map))
}

function writeLibrary(root, items) {
  mkdirSync(join(root, 'library'), { recursive: true })
  writeFileSync(join(root, 'library', 'index.json'), JSON.stringify({ version: 1, items }))
}

function makeMultiBotRoot() {
  const root = makeRoot() // legacy sessions/artifacts/settings/ui-locale
  writeBotsFile(root, [
    { id: 'default', name: 'Fatiao', defaultModel: null },
    { id: 'bot-b', name: 'Bot B', defaultModel: { providerId: 'custom-b', modelId: 'm-b' } },
  ])
  return root
}

function makeBridge({ seat, dataRoot, hostImpl, config } = {}) {
  const calls = []
  const hostCalls = []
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
      call: async (name, args) => {
        // `getPluginConfig` is the local, zero-token config read the tick makes
        // on every beat; it is kept out of `calls` so the "silence is free"
        // counters below keep meaning "zero dispatches / zero agentRun".
        if (name === 'getPluginConfig') {
          hostCalls.push({ name, args })
          if (hostImpl) return hostImpl(name, args)
          return config === undefined ? {} : config
        }
        calls.push({ name, args })
        if (hostImpl) return hostImpl(name, args)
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
    hostCalls,
  }
  if (seat !== undefined) bridge.seat = seat
  if (dataRoot !== undefined) bridge.dataRoot = dataRoot
  return bridge
}

const roots = []
function track(root) {
  roots.push(root)
  return root
}

async function main() {
  installClock()

  const backend = await freshBackend()
  const pure = await freshBackend() // same exports; used for pure builders with clean state

  // ── A. wiring ──
  const rootA = track(makeRoot())
  const bridgeA = makeBridge({ dataRoot: rootA })
  const disposer = backend.register(bridgeA)

  check('register exposes the setDataRoot service (host re-applies it after every reload)', () => {
    assert.equal(typeof bridgeA.services.get('setDataRoot'), 'function')
  })
  check('register exposes the status tool declared in tools.json', () => {
    assert.equal(typeof bridgeA.tools.get('status'), 'function')
  })
  check('register subscribes exactly one lifecycle handler', () => {
    assert.equal(bridgeA.lifecycle.length, 1)
  })
  check('the pack owns the hourly clock constant (3,600,000 ms)', () => {
    assert.equal(backend.TICK_INTERVAL_MS, 60 * 60 * 1000)
    assert.equal(backend.TICK_INTERVAL_MS, 3_600_000)
  })
  check('setDataRoot({root}) is idempotent and reports ok', () => {
    assert.deepEqual(bridgeA.services.get('setDataRoot')({ root: rootA }), { ok: true })
  })

  // ── B. no timer ⇒ no work (the pack being disabled is the only "off" switch) ──
  await checkAsync('before app-ready the pack makes zero host calls (no self-started tick)', async () => {
    assert.equal(bridgeA.calls.length, 0)
    assert.equal(liveIntervals().length, 0)
  })

  // ── C. app-ready starts exactly one hourly timer + one 60s first tick ──
  await checkAsync('app-ready starts exactly one interval of 3,600,000 ms', async () => {
    await bridgeA.lifecycle[0]({ type: 'app-ready' })
    const intervals = liveIntervals()
    assert.equal(intervals.length, 1, `live intervals: ${intervals.length}`)
    assert.equal(intervals[0].ms, 3_600_000)
  })
  check('app-ready also schedules the initial run (60,000 ms)', () => {
    const timeouts = liveTimeouts()
    assert.equal(timeouts.length, 1, `live timeouts: ${timeouts.length}`)
    assert.equal(timeouts[0].ms, 60_000)
  })
  await checkAsync('a second app-ready does NOT create a second timer (double-start guard)', async () => {
    await bridgeA.lifecycle[0]({ type: 'app-ready' })
    await bridgeA.lifecycle[0]({ type: 'plugin-enabled' })
    assert.equal(liveIntervals().length, 1)
    assert.equal(liveTimeouts().length, 1)
  })

  // ── D. silence is free: 3 ticks against an unchanged dataRoot ⇒ zero host calls ──
  const firstTimer = liveTimeouts()[0]
  await checkAsync('first (baseline) tick spends zero host calls', async () => {
    clock.now += 1_000
    await firstTimer.fn()
    assert.equal(bridgeA.calls.length, 0)
    const state = readStateFile(rootA)
    assert.equal(state.lastVerdict, 'baseline')
    assert.equal(state.initialized, true)
    assert.equal(state.checks, 1)
    assert.equal(state.lastCheckAt, clock.now)
    assert.equal(state.seen.sessionsMaxAt, clock.now - 61_000)
  })
  await checkAsync('two more unchanged ticks: still zero host calls and lastCheckAt advances', async () => {
    const interval = liveIntervals()[0]
    for (let i = 0; i < 2; i += 1) {
      clock.now += 5_000
      await interval.fn()
      const state = readStateFile(rootA)
      assert.equal(state.lastCheckAt, clock.now, `lastCheckAt ${state.lastCheckAt} !== ${clock.now}`)
      assert.equal(state.lastVerdict, 'silent-no-delta')
    }
    assert.equal(bridgeA.calls.length, 0, `host calls: ${bridgeA.calls.length}`)
    assert.equal(readStateFile(rootA).checks, 3)
  })
  check('the zero-call tick still writes a usable state.json (watermarks survive)', () => {
    const state = readStateFile(rootA)
    assert.ok(Array.isArray(state.seen.sessionIds) && state.seen.sessionIds.includes('s-old'))
    assert.equal(typeof state.seen.artifactsMaxAt, 'number')
  })

  // ── E. a new artifact/session row ⇒ exactly ONE agentRun to the main chat ──
  appendArtifact(rootA, { id: 'a-1', title: 'Quarterly deck', updatedAt: clock.now + 1 })
  appendSession(rootA, { sessionId: 's-new', title: 'Budget review', createdAt: clock.now + 2 })
  await checkAsync('a delta dispatches exactly one agentRun with the silent-turn contract', async () => {
    clock.now += 5_000
    await liveIntervals()[0].fn()
    assert.equal(bridgeA.calls.length, 1, `host calls: ${bridgeA.calls.length}`)
    const call = bridgeA.calls[0]
    assert.equal(call.name, 'agentRun')
    assert.equal(call.args.sessionId, 'main')
    assert.equal(call.args.hiddenUserTurn, true)
    assert.equal(call.args.callerSlug, 'proactive')
    assert.deepEqual(call.args.permissionMode, { approvals: 'skip' })
    assert.equal(typeof call.args.goal, 'string')
    assert.ok(call.args.goal.includes('SILENT'), 'goal must carry the SILENT sentinel instruction')
    assert.ok(/exactly SILENT/.test(call.args.goal), 'goal must say "exactly SILENT"')
    assert.ok(call.args.goal.includes('hourly proactive check'), 'goal must name the hourly check')
    assert.ok(call.args.goal.includes('a-1') && call.args.goal.includes('Quarterly deck'), 'goal must name the concrete artifact')
    assert.ok(call.args.goal.includes('s-new'), 'goal must name the concrete session')
    assert.ok(call.args.goal.length <= backend.MAX_GOAL_CHARS)
  })
  check('readFacts watches sessions + artifacts, both always on (QA-1028 #3/#3b)', () => {
    const facts = backend.readFacts(rootA)
    assert.deepEqual(Object.keys(facts).sort(), ['artifacts', 'sessions'])
    assert.deepEqual(backend.SOURCE_NAMES, ['sessions', 'artifacts'])
    // #3b: the per-source switches were removed from the settings page, so the
    // sources are a frozen constant — no config value can turn one off.
    assert.deepEqual(backend.SOURCE_ALWAYS_ON, { sessions: true, artifacts: true })
    assert.equal(Object.isFrozen(backend.SOURCE_ALWAYS_ON), true, 'the source set must not be mutable by a caller')
    assert.equal(backend.SOURCE_OPTION_KEYS, undefined, 'the per-source option keys are gone')
  })
  check('a scheduled job run / an approval row is NOT a delta (not a source any more)', () => {
    const root = track(makeRoot())
    // Build a baseline first so a real source change WOULD be detected.
    const mod = backend
    // Watermarks already cover the fixture's own session/artifact, so the ONLY
    // new rows are the job run and the approval below.
    const state = mod.normalizeState({
      initialized: true,
      seen: { sessionIds: ['s-old'], sessionsMaxAt: clock.now, artifactIds: [], artifactsMaxAt: clock.now },
    })
    appendJobRun(root, { id: 'automation-guide-default', name: 'guide', lastRunAt: clock.now + 3 })
    appendApprovalRow(root, { ts: clock.now + 4, toolName: 'bash.run', allow: false })
    const found = mod.detectDelta(mod.readFacts(root, mod.defaultPackConfig()), state, mod.defaultPackConfig().sources)
    assert.equal(found.changed, false, `job/approval rows must not be a delta: ${found.summary}`)
    assert.deepEqual(Object.keys(found.delta).sort(), ['artifacts', 'sessions'])
    assert.equal(found.summary, 'sessions/artifacts=0/0')
    const digest = mod.buildDeltaDigest(found.delta, { now: clock.now })
    assert.ok(!/SCHEDULED JOB|APPROVAL/.test(digest), 'a job/approval section must not exist in the digest')
  })
  await checkAsync('the dispatched delta is consumed: the next tick makes no further call', async () => {
    const dispatched = readStateFile(rootA)
    assert.equal(dispatched.lastVerdict, 'dispatched')
    assert.equal(dispatched.lastDispatchAt > 0, true)
    clock.now += 5_000
    await liveIntervals()[0].fn()
    assert.equal(bridgeA.calls.length, 1)
    const state = readStateFile(rootA)
    assert.equal(state.lastVerdict, 'silent-no-delta')
    assert.equal(state.lastDispatchAt, dispatched.lastDispatchAt)
  })

  // ── F. status tool (troubleshooting) ──
  check('the status tool reports last check / last delta / last dispatch', () => {
    const report = bridgeA.tools.get('status')()
    assert.equal(report.ok, true)
    assert.equal(report.ticking, true)
    assert.equal(report.intervalMs, 3_600_000)
    assert.equal(report.lastVerdict, readStateFile(rootA).lastVerdict)
    assert.ok(report.lastDispatchAt > 0)
    assert.match(String(report.lastDelta), /sessions\/artifacts=\d+\/\d+$/)
    assert.equal(typeof report.lastCheckAt, 'number')
    assert.ok(report.decisions >= 3, `status.decisions: ${report.decisions}`)
    assert.equal(report.decisions, readStateFile(rootA).decisions)
  })

  // ── G. plugin-disabled stops the clock; plugin-enabled may start a fresh one ──
  await checkAsync('plugin-disabled clears both timers', async () => {
    await bridgeA.lifecycle[0]({ type: 'plugin-disabled' })
    assert.equal(liveIntervals().length, 0)
    assert.equal(liveTimeouts().length, 0)
    assert.equal(bridgeA.tools.get('status')().ticking, false)
  })
  check('the register disposer also stops the clock (before-quit path)', () => {
    bridgeA.lifecycle[0]({ type: 'plugin-enabled' })
    assert.equal(liveIntervals().length, 1)
    disposer()
    assert.equal(liveIntervals().length, 0)
  })

  // ── H. worker seat never starts a timer ──
  await checkAsync('the sandbox worker seat starts nothing on app-ready', async () => {
    const worker = await freshBackend()
    const root = track(makeRoot())
    const bridge = makeBridge({ seat: 'worker', dataRoot: root })
    worker.register(bridge)
    const before = timers.length
    await bridge.lifecycle[0]({ type: 'app-ready' })
    assert.equal(timers.length, before, `the worker seat created ${timers.length - before} timer(s)`)
    assert.equal(bridge.calls.length, 0)
    assert.equal(bridge.tools.get('status')().seat, 'worker')
  })

  // ── I. a throwing host ⇒ tick resolves, no unhandled rejection, state not advanced ──
  await checkAsync('a throwing host resolves the tick and leaves state unadvanced (retried next hour)', async () => {
    const boom = await freshBackend()
    const root = track(makeRoot())
    let throwNow = true
    const bridge = makeBridge({ dataRoot: root, hostImpl: () => {
      if (throwNow) throw new Error('host exploded')
      return { ok: true }
    } })
    boom.register(bridge)
    await bridge.lifecycle[0]({ type: 'app-ready' })
    clock.now += 1_000
    await liveTimeouts().slice(-1)[0].fn() // baseline
    const baseline = readStateFile(root)
    appendArtifact(root, { id: 'a-boom', title: 'Boom', updatedAt: clock.now + 1 })
    clock.now += 1_000
    const report = await liveIntervals().slice(-1)[0].fn()
    assert.equal(report.status, 'dispatch-failed')
    assert.equal(bridge.calls.length, 1)
    const afterFail = readStateFile(root)
    assert.equal(afterFail.lastCheckAt, baseline.lastCheckAt, 'a failed dispatch must not advance lastCheckAt')
    assert.equal(afterFail.seen.artifactsMaxAt, baseline.seen.artifactsMaxAt, 'a failed dispatch must not advance watermarks')
    // and the same delta is retried once the host recovers
    throwNow = false
    clock.now += 1_000
    const retry = await liveIntervals().slice(-1)[0].fn()
    assert.equal(retry.status, 'dispatched')
    assert.equal(bridge.calls.length, 2)
  })
  await checkAsync('a host that returns ok:false is treated as a failed dispatch (not a send)', async () => {
    const nok = await freshBackend()
    const root = track(makeRoot())
    const bridge = makeBridge({ dataRoot: root, hostImpl: () => ({ ok: false, message: 'model missing' }) })
    nok.register(bridge)
    await bridge.lifecycle[0]({ type: 'app-ready' })
    clock.now += 1_000
    await liveTimeouts().slice(-1)[0].fn()
    appendArtifact(root, { id: 'a-nok', title: 'Nok', updatedAt: clock.now + 1 })
    clock.now += 1_000
    const report = await liveIntervals().slice(-1)[0].fn()
    assert.equal(report.status, 'dispatch-failed')
    assert.equal(readStateFile(root).lastVerdict, 'baseline')
  })

  // ── J. fail-closed state handling ──
  await checkAsync('a corrupt state.json is treated as "no baseline" (no throw, baseline rewrite)', async () => {
    const corrupt = await freshBackend()
    const root = track(makeRoot())
    mkdirSync(dirname(stateFilePath(root)), { recursive: true })
    writeFileSync(stateFilePath(root), '{not json at all')
    const bridge = makeBridge({ dataRoot: root })
    corrupt.register(bridge)
    await bridge.lifecycle[0]({ type: 'app-ready' })
    clock.now += 1_000
    const report = await liveTimeouts().slice(-1)[0].fn()
    assert.equal(report.status, 'baseline')
    assert.equal(bridge.calls.length, 0)
    assert.equal(readStateFile(root).initialized, true)
  })
  await checkAsync('an unwritable state dir does not throw and does not block the dispatch', async () => {
    const blocked = await freshBackend()
    const root = track(makeRoot())
    const bridge = makeBridge({ dataRoot: root })
    blocked.register(bridge)
    // Baseline first (needs a writable dir), then occupy the data dir path.
    await bridge.lifecycle[0]({ type: 'app-ready' })
    clock.now += 1_000
    await liveTimeouts().slice(-1)[0].fn()
    const dataDir = dirname(stateFilePath(root))
    chmodSync(dataDir, 0o500)
    try {
      appendArtifact(root, { id: 'a-blocked', title: 'Blocked', updatedAt: clock.now + 1 })
      clock.now += 1_000
      const report = await liveIntervals().slice(-1)[0].fn()
      assert.equal(report.status, 'dispatched')
      assert.equal(bridge.calls.length, 1)
    } finally {
      chmodSync(dataDir, 0o700)
    }
  })

  // ── F2. decisions.jsonl attribution (every verdict says WHO decided) ──
  check('zero-delta ticks append rule: decisions rows and never call agentRun', () => {
    const rows = readDecisions(rootA)
    assert.ok(rows.length >= 3, `decision rows: ${rows.length}`)
    const baseline = rows.filter((r) => r.verdict === 'baseline')
    assert.equal(baseline.length, 1)
    assert.equal(baseline[0].decidedBy, 'rule:baseline')
    assert.equal(baseline[0].model, undefined, 'a rule verdict must not claim a model')
    assert.match(baseline[0].delta, /^sessions\/artifacts=\d+\/\d+$/)
    const silent = rows.filter((r) => r.verdict === 'silent-no-delta')
    assert.ok(silent.length >= 2, `silent rows: ${silent.length}`)
    for (const row of silent) {
      assert.equal(row.decidedBy, 'rule:no-delta')
      assert.equal(typeof row.at, 'number')
      assert.match(row.delta, /^sessions\/artifacts=\d+\/\d+$/)
    }
    // Rule verdicts spend no tokens: one host call total, exactly the one dispatch.
    assert.equal(bridgeA.calls.length, rows.filter((r) => r.verdict === 'dispatched').length)
  })
  check('a successful dispatch appends one model:<provider>/<modelId> row', () => {
    const rows = readDecisions(rootA)
    const dispatched = rows.filter((r) => r.verdict === 'dispatched')
    assert.equal(dispatched.length, 1, `dispatched rows: ${dispatched.length}`)
    assert.ok(dispatched[0].decidedBy.startsWith('model:'), dispatched[0].decidedBy)
    assert.equal(dispatched[0].decidedBy, 'model:custom-x/m-9')
    assert.equal(dispatched[0].model, 'custom-x/m-9')
    assert.match(dispatched[0].delta, /^sessions\/artifacts=1\/1$/)
  })
  await checkAsync('a dispatch with no readable model config logs model:unknown', async () => {
    const unknown = await freshBackend()
    const root = track(makeRoot())
    rmSync(join(root, 'settings.json'), { force: true })
    const bridge = makeBridge({ dataRoot: root, hostImpl: () => ({ ok: true }) })
    unknown.register(bridge)
    await bridge.lifecycle[0]({ type: 'app-ready' })
    clock.now += 1_000
    await liveTimeouts().slice(-1)[0].fn() // baseline
    appendArtifact(root, { id: 'a-unknown', title: 'Unknown', updatedAt: clock.now + 1 })
    clock.now += 1_000
    const report = await liveIntervals().slice(-1)[0].fn()
    assert.equal(report.status, 'dispatched')
    const rows = readDecisions(root)
    assert.equal(rows[rows.length - 1].decidedBy, 'model:unknown')
    assert.equal(rows[rows.length - 1].model, undefined)
  })
  check('decisions.jsonl keeps only the newest 200 rows (205 writes ⇒ 200 lines)', () => {
    const root = track(makeRoot())
    for (let i = 0; i < 205; i += 1) {
      assert.equal(
        backend.appendDecisionRow(root, { at: i, verdict: 'silent-no-delta', delta: 'd', decidedBy: 'rule:no-delta' }),
        true,
      )
    }
    const rows = readDecisions(root)
    assert.equal(rows.length, 200, `rows: ${rows.length}`)
    assert.equal(rows[0].at, 5)
    assert.equal(rows[199].at, 204)
  })
  await checkAsync('a failed decision write does not throw and does not change the verdict', async () => {
    const blocked = await freshBackend()
    const root = track(makeRoot())
    const bridge = makeBridge({ dataRoot: root })
    blocked.register(bridge)
    await bridge.lifecycle[0]({ type: 'app-ready' })
    clock.now += 1_000
    await liveTimeouts().slice(-1)[0].fn() // baseline (writes one row)
    assert.equal(readDecisions(root).length, 1)
    rmSync(decisionsFilePath(root), { force: true })
    // A directory at the log path fails every append for root and non-root alike
    // (`chmod 0500` does not stop root, so it cannot gate this assertion in CI
    // containers that run as uid 0).
    mkdirSync(decisionsFilePath(root), { recursive: true })
    try {
      clock.now += 1_000
      const report = await liveIntervals().slice(-1)[0].fn()
      assert.equal(report.status, 'silent-no-delta')
      assert.equal(statSync(decisionsFilePath(root)).isFile(), false, 'the decision log really could not be written')
      assert.equal(bridge.calls.length, 0)
    } finally {
      rmSync(decisionsFilePath(root), { recursive: true, force: true })
    }
  })

  // ── K. digest caps (ported live behaviour from the deleted digest.ts / judgePrompt.selfcheck) ──
  check('MAX_DIGEST_CHARS is 4000 (bounded prompt)', () => {
    assert.equal(pure.MAX_DIGEST_CHARS, 4000)
  })
  check('buildDeltaDigest({}) does not throw and names exactly the two fact sections', () => {
    const empty = pure.buildDeltaDigest({})
    for (const header of ['SESSIONS', 'ARTIFACTS']) {
      assert.ok(empty.includes(header), `missing section ${header}`)
    }
    assert.ok(!/SCHEDULED JOB RUNS|APPROVALS/.test(empty), 'jobs/approvals are not sources any more')
    assert.equal((empty.match(/- \(none\)/g) ?? []).length, 2)
    assert.ok(empty.length <= pure.MAX_DIGEST_CHARS)
  })
  check('a 40-item delta is clipped to the budget, newest kept, truncation announced', () => {
    const many = (prefix, n) =>
      Array.from({ length: n }, (_, i) => ({ id: `${prefix}-${i}`, title: `T ${prefix} ${i} ${'x'.repeat(200)}`, at: clock.now - i * 1000 }))
    // A 40-item delta: 20 sessions + 20 artifacts (the only two sections left).
    const delta = { sessions: many('s', 20), artifacts: many('a', 20) }
    const tight = pure.buildDeltaDigest(delta, { now: clock.now, maxChars: 900 })
    assert.ok(tight.length <= 900, `${tight.length} chars`)
    assert.ok(/truncated \d+ older item/.test(tight), 'truncation must be announced')
    assert.ok(tight.includes('s-0'), 'the newest row must survive')
    assert.ok(!tight.includes('s-19'), 'the oldest row must be dropped first')
    const full = pure.buildDeltaDigest(delta, { now: clock.now })
    assert.ok(full.length <= pure.MAX_DIGEST_CHARS, `${full.length} chars`)
  })
  check('a 100k-char title is clipped, not fatal, and does not evict other sections', () => {
    const delta = {
      sessions: [{ id: 's-monster', title: 'y'.repeat(100_000), at: clock.now }],
      artifacts: [{ id: 'a-keep', title: 'Quarterly deck', at: clock.now - 1000 }],
    }
    const text = pure.buildDeltaDigest(delta, { now: clock.now })
    assert.ok(text.length <= pure.MAX_DIGEST_CHARS)
    assert.ok(text.includes('Quarterly deck'))
    assert.ok(!text.includes('y'.repeat(pure.MAX_TITLE_CHARS + 10)), 'title must be clipped to MAX_TITLE_CHARS')
  })
  check('buildDeltaDigest is byte-identical for the same input (deterministic)', () => {
    // `jobs` / `approvals` keys are DELIBERATELY present: a delta object carrying
    // them (an older caller) must be ignored, not rendered.
    const delta = {
      sessions: [{ id: 's', title: 'S', at: clock.now }],
      artifacts: [{ id: 'a', title: 'A', at: clock.now - 1 }],
      jobs: [{ id: 'j', title: 'J', at: clock.now }],
      approvals: [{ id: 'p', title: '', at: clock.now }],
    }
    const once = pure.buildDeltaDigest(delta, { now: clock.now })
    assert.equal(once, pure.buildDeltaDigest(delta, { now: clock.now }))
    assert.ok(!/job j|allowed|denied/.test(once), 'a legacy jobs/approvals key must not reach the digest')
  })

  // ── L. the goal contract ──
  check('buildGoal carries the SILENT contract and the UI language, bounded', () => {
    const goal = pure.buildGoal('LOCAL DELTA\n- nothing', 'zh', clock.now)
    assert.ok(goal.includes('SILENT'))
    assert.ok(goal.includes('exactly SILENT'))
    assert.ok(goal.includes('Chinese'), 'zh locale must ask for Chinese')
    assert.ok(goal.includes('LOCAL DELTA'))
    const en = pure.buildGoal('D', 'en', clock.now)
    assert.ok(en.includes('English') && !en.includes('Chinese (简体中文)'))
    assert.ok(goal.length <= pure.MAX_GOAL_CHARS)
  })
  check('buildGoal hard-clips an oversized digest (prompt can never grow with data)', () => {
    const goal = pure.buildGoal('z'.repeat(pure.MAX_DIGEST_CHARS * 4), 'en', clock.now)
    assert.equal(goal.length, pure.MAX_GOAL_CHARS)
  })

  // ── M. sentinel literal must match packages/shared (drift guard) ──
  await checkAsync('SILENT literal matches sessionProjection.ts SILENT_REPLY_MARKER', async () => {
    if (!existsSync(PROJECTION)) {
      note(`SKIP sentinel cross-check: ${PROJECTION} missing`)
      return
    }
    const text = readFileSync(PROJECTION, 'utf-8')
    const m = text.match(/SILENT_REPLY_MARKER\s*=\s*'([^']*)'/)
    if (!m) {
      // Lane R owns that file; a transient absence must not red this pack's gate.
      note('SKIP sentinel cross-check: sessionProjection.ts has no SILENT_REPLY_MARKER yet (external lane)')
      return
    }
    assert.equal(pure.SILENT, m[1], `pack sentinel ${JSON.stringify(pure.SILENT)} !== shared ${JSON.stringify(m[1])}`)
    assert.equal(pure.SILENT, 'SILENT')
  })

  // ── N. source contracts ──
  check('the pack owns the clock and does not resurrect the deleted host tick', () => {
    const src = readFileSync(BACKEND, 'utf-8')
    assert.ok(/setInterval\(/.test(src), 'the pack must own its setInterval')
    assert.ok(src.includes('TICK_INTERVAL_MS'))
    assert.ok(!src.includes('proactiveTick'), 'the pack must not call the deleted host service')
    // The pack being enabled IS the switch: no legacy master switch may reappear.
    assert.ok(!src.includes('proactiveEnabled'), 'the pack must not read settings.proactiveEnabled')
    assert.ok(!src.includes('proactiveDailyMax'), 'no daily cap may reappear')
  })
  check('the boot file no longer wires the deleted host tick', () => {
    const src = readFileSync(join(REPO, 'apps', 'desktop', 'src', 'main', 'index.ts'), 'utf-8')
    assert.ok(!src.includes('proactiveTick'), 'index.ts still mentions proactiveTick')
    assert.ok(!/registerProactiveTools\s*\(/.test(src), 'index.ts still calls registerProactiveTools()')
  })
  check('src/main/agent/proactive/** is gone (no orphan module, no orphan selfchecks)', () => {
    assert.equal(existsSync(join(REPO, 'apps', 'desktop', 'src', 'main', 'agent', 'proactive')), false)
  })
  check('plugin manifest matches the pack directory and declares api:2 + the tools brick', () => {
    const manifest = JSON.parse(readFileSync(join(HERE, 'plugin.json'), 'utf-8'))
    assert.equal(manifest.id, 'proactive')
    assert.equal(manifest.api, 2)
    assert.ok(Array.isArray(manifest.bricks) && manifest.bricks.includes('tools'))
    assert.match(manifest.version, /^\d+\.\d+\.\d+$/)
    assert.ok(manifest.name && manifest.nameEn && manifest.description && manifest.descriptionEn)
  })
  check('every tool.json declaration is a tool the backend registers (#223 mute/unmute)', () => {
    const tools = JSON.parse(readFileSync(join(HERE, 'tools.json'), 'utf-8')).tools
    for (const tool of tools) {
      assert.equal(tool.kind, 'native', `${tool.name} must be a native tool`)
      assert.equal(tool.parameters.type, 'object', `${tool.name} must take a flat object schema`)
      assert.equal(typeof bridgeA.tools.get(tool.name), 'function', `tools.json declares ${tool.name} but backend.js never registers it`)
    }
    // The backend side of the same contract, independent of when lane B lands its
    // tools.json half: exactly these three native tools exist, no more.
    assert.deepEqual([...bridgeA.tools.keys()].sort(), ['mute', 'status', 'unmute'])
  })

  // ── O. the pack's settings page (options.json) drives the beat, no restart ──
  // The host does NOT reload a pack backend when its settings are saved, so the
  // tick must read its own config. optionsContract.selfcheck.mjs owns the fine
  // print (key↔field mapping, defaults, truth tables); here we pin it end-to-end.
  await checkAsync('readPackConfig: no bridge / host error / garbage ⇒ the shipped defaults', async () => {
    const cfg = await freshBackend()
    assert.deepEqual(await cfg.readPackConfig(), cfg.defaultPackConfig(), 'no bridge must not throw')
    const root = track(makeRoot())
    const boomCfg = makeBridge({ dataRoot: root, hostImpl: () => {
      throw new Error('config host exploded')
    } })
    cfg.register(boomCfg)
    assert.deepEqual(await cfg.readPackConfig(), cfg.defaultPackConfig(), 'a host error must fall back to defaults')
    const junkCfg = makeBridge({ dataRoot: root, config: { interval: 'oops', watchSessions: 'yes', quietHours: 7 } })
    cfg.register(junkCfg)
    assert.deepEqual(await cfg.readPackConfig(), cfg.defaultPackConfig(), 'garbage must fall back to defaults')
    const goodCfg = makeBridge({ dataRoot: root, config: { interval: '240', watchArtifacts: false, quietHours: '23:00-08:00' } })
    cfg.register(goodCfg)
    assert.deepEqual(await cfg.readPackConfig(), {
      intervalMs: 14_400_000,
      // QA-1028 #3b: a stale `watchArtifacts:false` from an older config must be
      // IGNORED — the sources are not configurable, so both stay on.
      sources: { sessions: true, artifacts: true },
      quietHours: '23:00-08:00',
      // #219: an absent `mode` is the loud default, never a silent pack.
      mode: 'auto',
    })
  })
  await checkAsync('the saved cadence re-arms the live interval in place (one handle, no restart)', async () => {
    const mod = await freshBackend()
    const root = track(makeRoot())
    const bridge = makeBridge({ dataRoot: root, config: { interval: '30' } })
    mod.register(bridge)
    bridge.services.get('setDataRoot')({ root })
    const before = liveIntervals().length
    mod.startTick()
    assert.equal(liveIntervals().length, before + 1, 'start must arm exactly one interval')
    clock.now += 1_000
    await mod.tick(clock.now)
    assert.equal(liveIntervals().length, before + 1, `re-arm leaked a second interval (${liveIntervals().length - before})`)
    assert.equal(bridge.tools.get('status')().intervalMs, 1_800_000, 'the 30-minute cadence must reach the live timer')
    assert.equal(bridge.tools.get('status')().config.intervalMs, 1_800_000)
    // Flipping it twice in a row must not leave a second handle behind.
    bridge.host.call = async (name) => (name === 'getPluginConfig' ? { interval: '120' } : { ok: true })
    await mod.tick(clock.now + 1_000)
    bridge.host.call = async (name) => (name === 'getPluginConfig' ? { interval: '60' } : { ok: true })
    await mod.tick(clock.now + 2_000)
    assert.equal(liveIntervals().length, before + 1, 'two flips must still leave exactly one timer')
    assert.equal(bridge.tools.get('status')().intervalMs, 3_600_000)
    mod.stopTick()
    assert.equal(liveIntervals().length, before)
  })
  await checkAsync('a source can no longer be switched off — both always contribute (QA-1028 #3b)', async () => {
    const mod = await freshBackend()
    const root = track(makeRoot())
    // The old config shape is deliberately hostile: watchArtifacts:false.
    const bridge = makeBridge({ dataRoot: root, config: { watchArtifacts: false } })
    mod.register(bridge)
    bridge.services.get('setDataRoot')({ root })
    clock.now += 1_000
    await mod.tick(clock.now) // baseline
    appendArtifact(root, { id: 'a-still-watched', title: 'Still watched', updatedAt: clock.now + 1 })
    clock.now += 1_000
    const res = await mod.tick(clock.now)
    assert.notEqual(res.status, 'silent-no-delta', 'a removed switch must not silence the pack')
    assert.equal(bridge.calls.length, 1, 'the artifact delta must dispatch exactly one run')
    assert.ok(readStateFile(root).seen.artifactsMaxAt > 0, 'the watched source advances its watermark')
  })
  await checkAsync('quiet hours record rule:quiet-hours and leave the delta for after the window', async () => {
    const mod = await freshBackend()
    const root = track(makeRoot())
    const bridge = makeBridge({ dataRoot: root, config: { quietHours: '23:00-08:00' } })
    mod.register(bridge)
    bridge.services.get('setDataRoot')({ root })
    const evening = new Date(2026, 9, 28, 22, 0).getTime()
    const night = new Date(2026, 9, 28, 23, 30).getTime()
    const morning = new Date(2026, 9, 29, 8, 30).getTime()
    await mod.tick(evening) // baseline, before the window
    appendArtifact(root, { id: 'a-night', title: 'Night work', updatedAt: evening + 1 })
    const quiet = await mod.tick(night)
    assert.equal(quiet.status, 'quiet')
    assert.equal(bridge.calls.length, 0, 'quiet must not dispatch')
    const state = readStateFile(root)
    assert.equal(state.lastVerdict, 'quiet')
    assert.equal(state.seen.artifactsMaxAt, 0, 'quiet must not advance the watermark')
    assert.equal(readDecisions(root).slice(-1)[0].decidedBy, 'rule:quiet-hours')
    const after = await mod.tick(morning)
    assert.equal(after.status, 'dispatched', 'the delta suppressed by quiet hours must be retried')
    assert.equal(bridge.calls.length, 1)
    const report = bridge.tools.get('status')()
    assert.equal(report.config.quietHours, '23:00-08:00')
    assert.equal(report.lastVerdict, 'dispatched')
  })

  // ══════════════════════════════════════════════════════════════════════════
  // P. #219 / #221 / #222 / #223 — observe gear, dispatch dedupe, named
  //    evidence, mute. One fresh module + one fresh data root per case.
  // ══════════════════════════════════════════════════════════════════════════

  /** A bridge whose host answers per service name; the un-asked names throw. */
  function scriptedBridge(root, handlers, config) {
    const bridge = makeBridge({
      dataRoot: root,
      config,
      hostImpl: (name, args) => {
        if (name === 'getPluginConfig') return config === undefined ? {} : config
        const fn = handlers[name]
        if (!fn) throw new Error(`unexpected host.call ${name}`)
        return fn(args)
      },
    })
    return bridge
  }

  /** Mount a fresh backend on a fresh root → {mod, root, bridge}. */
  async function mount(handlers, config) {
    const mod = await freshBackend()
    const root = track(makeRoot())
    const bridge = scriptedBridge(root, handlers, config)
    mod.register(bridge)
    bridge.services.get('setDataRoot')({ root })
    return { mod, root, bridge }
  }

  // ── P1. VERDICTS is exported and exactly the cross-lane vocabulary (§3b) ──
  check('VERDICTS exports exactly the 12 shared verdict names, in order', () => {
    // #228 added `stale` (a proposal whose target vanished before dispatch). The
    // count is pinned as well as the contents: a verdict added without the docs
    // gate being updated is exactly the drift this list exists to catch.
    assert.equal(backend.VERDICTS.length, 12, `VERDICTS has ${backend.VERDICTS.length} values`)
    assert.deepEqual(backend.VERDICTS, [
      'baseline',
      'silent-no-delta',
      'quiet',
      'silent-judged',
      'would-dispatch',
      'unattributed',
      'dispatched',
      'duplicate',
      'dispatch-failed',
      'busy',
      'stale',
      'error',
    ])
    // Every status tick() can return (plus the internal `dispatching` trace row)
    // must be drawn from that vocabulary, so the docs cannot document a phantom.
    for (const verdict of ['baseline', 'silent-no-delta', 'quiet', 'dispatched', 'dispatch-failed', 'busy', 'stale', 'error', 'duplicate', 'silent-judged', 'would-dispatch', 'unattributed']) {
      assert.ok(backend.VERDICTS.includes(verdict), `${verdict} missing from VERDICTS`)
    }
  })

  // ── P2. the `mode` option is read, and garbage can never silence the pack ──
  check('defaultPackConfig ships mode:auto and normalizePackConfig accepts only the two gears', () => {
    assert.equal(backend.defaultPackConfig().mode, 'auto', 'the default must keep today\'s behaviour')
    assert.deepEqual(backend.MODE_CHOICES, ['auto', 'observe'])
    assert.equal(backend.normalizePackConfig({ mode: 'observe' }).mode, 'observe')
    assert.equal(backend.normalizePackConfig({ mode: ' auto ' }).mode, 'auto')
    for (const bad of ['silent', 'OBSERVE', 'true', '', 1, null, {}, [], true, 'observe2']) {
      assert.equal(backend.normalizePackConfig({ mode: bad }).mode, 'auto', `mode=${JSON.stringify(bad)} must fall back to auto`)
    }
    // A garbage mode must not disturb the other fields either.
    assert.equal(backend.normalizePackConfig({ mode: 'nope', interval: '120' }).intervalMs, 7_200_000)
  })
  await checkAsync('readPackConfig carries the saved mode through', async () => {
    const { mod } = await mount({}, { mode: 'observe' })
    assert.equal((await mod.readPackConfig()).mode, 'observe')
  })

  // ── P3. deltaId: content-addressed, stable, changes with the content ──
  check('deltaId is stable for the same rows and changes on a new row / newer at', () => {
    const d1 = { sessions: [{ id: 's-1', at: 10 }], artifacts: [{ id: 'a-1', at: 20 }] }
    // Same rows in the OTHER order ⇒ same id (the lines are sorted).
    const d2 = { artifacts: [{ id: 'a-1', at: 20 }], sessions: [{ id: 's-1', at: 10 }] }
    assert.equal(backend.deltaId(d1), backend.deltaId(d2))
    assert.match(backend.deltaId(d1), /^[0-9a-f]{16}$/)
    // A new row is a different delta.
    assert.notEqual(backend.deltaId(d1), backend.deltaId({ ...d1, artifacts: [...d1.artifacts, { id: 'a-2', at: 21 }] }))
    // A newer `at` on the same row is a different delta (an edit is news).
    assert.notEqual(backend.deltaId(d1), backend.deltaId({ sessions: [{ id: 's-1', at: 11 }], artifacts: d1.artifacts }))
    // Same id in a different source is a different delta.
    assert.notEqual(backend.deltaId({ sessions: [{ id: 'x', at: 5 }] }), backend.deltaId({ artifacts: [{ id: 'x', at: 5 }] }))
    // Empty / garbage deltas have no identity at all.
    assert.equal(backend.deltaId({}), '')
    assert.equal(backend.deltaId({ sessions: [], artifacts: [] }), '')
    assert.equal(backend.deltaId(null), '')
  })

  // ── P4. parseJudgeReply is pure and never guesses ──
  check('parseJudgeReply parses the exact JSON contract', () => {
    const ok = backend.parseJudgeReply('{"interrupt":true,"message":"deck updated","evidence":["a-1"],"why":"new deck"}')
    assert.equal(ok.ok, true)
    assert.equal(ok.interrupt, true)
    assert.equal(ok.message, 'deck updated')
    assert.deepEqual(ok.evidence, ['a-1'])
    assert.equal(ok.why, 'new deck')
    const no = backend.parseJudgeReply('{"interrupt":false,"message":"","evidence":[],"why":"routine"}')
    assert.equal(no.ok, true)
    assert.equal(no.interrupt, false)
    assert.equal(no.message, '')
    // A fenced reply (the prompt forbids it) is still understood rather than
    // burning a whole beat on punctuation.
    assert.equal(backend.parseJudgeReply('```json\n{"interrupt":false,"why":"x"}\n```').ok, true)
  })
  check('parseJudgeReply rejects prose, half an object, and a missing interrupt flag', () => {
    for (const bad of ['', '   ', 'I think this is worth it.', '{"interrupt":', '[]', 'null', '42', '{"why":"no flag"}', '{"interrupt":"yes"}']) {
      const out = backend.parseJudgeReply(bad)
      assert.equal(out.ok, false, `must not parse: ${JSON.stringify(bad)}`)
      assert.equal(out.why, 'unparseable judge reply')
      assert.deepEqual(out.evidence, [])
    }
    assert.equal(backend.parseJudgeReply(null).ok, false)
    assert.equal(backend.parseJudgeReply(undefined).ok, false)
  })
  check('parseJudgeReply caps the message at MAX_MESSAGE_CHARS and drops non-string evidence', () => {
    const long = backend.parseJudgeReply(JSON.stringify({ interrupt: true, message: 'x'.repeat(5000), evidence: ['a-1', 7, '', null, 'b-2'], why: 'y' }))
    assert.ok(long.message.length <= backend.MAX_MESSAGE_CHARS, `message ${long.message.length} chars`)
    assert.deepEqual(long.evidence, ['a-1', 'b-2'])
  })

  // ── P5. observe: judge runs on completeOnce, nothing is ever sent ──
  await checkAsync('observe: would-dispatch, zero agentRun, wouldSay+evidence recorded, seen advanced', async () => {
    const { mod, root, bridge } = await mount(
      {
        completeOnce: () => ({ ok: true, text: '{"interrupt":true,"message":"季度报告有新版本，值得看一眼。","evidence":["a-obs"],"why":"artifact updated"}' }),
        agentRun: () => {
          throw new Error('observe mode must never call agentRun')
        },
      },
      { mode: 'observe' },
    )
    clock.now += 1_000
    assert.equal((await mod.tick(clock.now)).status, 'baseline')
    const obsAt = clock.now + 1
    appendArtifact(root, { id: 'a-obs', title: 'Quarterly deck', updatedAt: obsAt })
    clock.now += 1_000
    const res = await mod.tick(clock.now)
    assert.equal(res.status, 'would-dispatch')
    // Not one chat-surface call: only the completion port was used.
    assert.deepEqual(bridge.calls.map((c) => c.name), ['completeOnce'], `host calls: ${JSON.stringify(bridge.calls.map((c) => c.name))}`)
    // The judge prompt demands strict JSON and carries the delta.
    const prompt = bridge.calls[0].args
    assert.equal(typeof prompt.system, 'string')
    assert.equal(typeof prompt.user, 'string')
    assert.ok(prompt.system.includes('"interrupt": true|false'), 'system prompt must spell the JSON shape')
    assert.ok(/JSON object/.test(prompt.system), 'system prompt must demand JSON only')
    assert.ok(/no code fence/i.test(prompt.system), 'system prompt must forbid a fence')
    assert.ok(prompt.user.includes('a-obs') && prompt.user.includes('Quarterly deck'), 'the judge must see the concrete row')
    // The decision row carries what it WOULD have said, plus the rows judged.
    const rows = readDecisions(root)
    const would = rows.filter((r) => r.verdict === 'would-dispatch')
    assert.equal(would.length, 1, `would-dispatch rows: ${would.length}`)
    assert.equal(would[0].wouldSay, '季度报告有新版本，值得看一眼。')
    assert.equal(would[0].why, 'artifact updated')
    assert.ok(would[0].decidedBy.startsWith('model:'), would[0].decidedBy)
    assert.deepEqual(would[0].evidence, [{ source: 'artifacts', id: 'a-obs', at: obsAt }])
    assert.equal(would[0].evidenceFrom, 'model:cited', 'a would-dispatch row names the ids the JUDGE cited')
    assert.equal(typeof would[0].deltaId, 'string')
    assert.ok(would[0].deltaId.length > 0)
    // The delta is consumed: the watermark advanced past the new row.
    const state = readStateFile(root)
    assert.equal(state.lastVerdict, 'would-dispatch')
    assert.equal(state.lastDispatchAt, 0, 'observe must not claim a dispatch time')
    assert.equal(state.seen.artifactsMaxAt, obsAt, 'observe advances `seen` — the beat is final')
    assert.deepEqual(state.pendingDispatch, { id: '', at: 0 }, 'a finished observe beat leaves nothing in flight')
    // The next beat is silent: nothing was re-sent, nothing re-judged.
    clock.now += 1_000
    assert.equal((await mod.tick(clock.now)).status, 'silent-no-delta')
    assert.equal(bridge.calls.length, 1, 'only the first observe beat may call the judge')
  })
  await checkAsync('observe: interrupt:false ⇒ silent-judged, why recorded, still zero chat calls', async () => {
    const { mod, root, bridge } = await mount(
      { completeOnce: () => ({ ok: true, text: '{"interrupt":false,"message":"","evidence":[],"why":"routine churn"}' }) },
      { mode: 'observe' },
    )
    clock.now += 1_000
    await mod.tick(clock.now)
    const mehAt = clock.now + 1
    appendArtifact(root, { id: 'a-meh', title: 'Meh', updatedAt: mehAt })
    clock.now += 1_000
    assert.equal((await mod.tick(clock.now)).status, 'silent-judged')
    assert.deepEqual(bridge.calls.map((c) => c.name), ['completeOnce'])
    const last = readDecisions(root).slice(-1)[0]
    assert.equal(last.verdict, 'silent-judged')
    assert.equal(last.why, 'routine churn')
    assert.equal(last.wouldSay, undefined, 'nothing was going to be said')
    assert.equal(readStateFile(root).seen.artifactsMaxAt, mehAt)
  })

  await checkAsync('observe: a huge wouldSay is capped at MAX_MESSAGE_CHARS in the row', async () => {
    const { mod, root } = await mount(
      { completeOnce: () => ({ ok: true, text: JSON.stringify({ interrupt: true, message: 'long '.repeat(2000), evidence: ['a-long'], why: 'big' }) }) },
      { mode: 'observe' },
    )
    clock.now += 1_000
    await mod.tick(clock.now)
    appendArtifact(root, { id: 'a-long', title: 'Long', updatedAt: clock.now + 1 })
    clock.now += 1_000
    assert.equal((await mod.tick(clock.now)).status, 'would-dispatch')
    const last = readDecisions(root).slice(-1)[0]
    assert.ok(last.wouldSay.length > 0, 'the would-be message must be recorded at all')
    assert.ok(last.wouldSay.length <= backend.MAX_MESSAGE_CHARS, `wouldSay ${last.wouldSay.length} ch > ${backend.MAX_MESSAGE_CHARS}`)
  })

  // ── P6. observe: a verdict citing rows outside the delta is NOT evidence ──
  await checkAsync('observe: interrupt:true citing only unknown ids ⇒ unattributed, nothing sent', async () => {
    const { mod, root, bridge } = await mount(
      { completeOnce: () => ({ ok: true, text: '{"interrupt":true,"message":"look!","evidence":["s-ghost","a-ghost"],"why":"ghost"}' }) },
      { mode: 'observe' },
    )
    clock.now += 1_000
    await mod.tick(clock.now)
    const realAt = clock.now + 1
    appendArtifact(root, { id: 'a-real', title: 'Real', updatedAt: realAt })
    clock.now += 1_000
    assert.equal((await mod.tick(clock.now)).status, 'unattributed')
    assert.deepEqual(bridge.calls.map((c) => c.name), ['completeOnce'], 'an unattributable verdict must never dispatch')
    const last = readDecisions(root).slice(-1)[0]
    assert.equal(last.verdict, 'unattributed')
    assert.equal(last.why, 'judge cited unknown ids')
    assert.equal(last.wouldSay, undefined)
    assert.deepEqual(last.evidence, [{ source: 'artifacts', id: 'a-real', at: realAt }], 'the judged rows are still named')
    assert.equal(last.evidenceFrom, 'rule:digest', 'an unattributed verdict falls back to the pack\'s digest rows')
    assert.equal(readStateFile(root).seen.artifactsMaxAt, realAt)
  })
  await checkAsync('observe: an unparseable reply ⇒ unattributed (and no dispatch)', async () => {
    const { mod, root, bridge } = await mount(
      { completeOnce: () => ({ ok: true, text: 'Sure! Here is my thinking: it looks interesting.' }) },
      { mode: 'observe' },
    )
    clock.now += 1_000
    await mod.tick(clock.now)
    const proseAt = clock.now + 1
    appendArtifact(root, { id: 'a-prose', title: 'Prose', updatedAt: proseAt })
    clock.now += 1_000
    assert.equal((await mod.tick(clock.now)).status, 'unattributed')
    const last = readDecisions(root).slice(-1)[0]
    assert.equal(last.verdict, 'unattributed')
    assert.equal(last.why, 'unparseable judge reply')
    assert.equal(bridge.calls.length, 1)
    assert.equal(readStateFile(root).seen.artifactsMaxAt, proseAt, 'the delta is judged-once, not re-asked forever')
  })
  await checkAsync('observe: a throwing / not-ok completeOnce ⇒ dispatch-failed and `seen` NOT advanced', async () => {
    for (const reply of [() => { throw new Error('judge exploded') }, () => ({ ok: false, message: 'no model' })]) {
      const { mod, root, bridge } = await mount({ completeOnce: reply }, { mode: 'observe' })
      clock.now += 1_000
      await mod.tick(clock.now)
      const baselineSeen = readStateFile(root).seen.artifactsMaxAt
      appendArtifact(root, { id: 'a-fail', title: 'Fail', updatedAt: clock.now + 1 })
      clock.now += 1_000
      const res = await mod.tick(clock.now)
      assert.equal(res.status, 'dispatch-failed')
      assert.equal(bridge.calls.length, 1, 'exactly one failed judge call')
      const after = readStateFile(root)
      assert.equal(after.seen.artifactsMaxAt, baselineSeen, 'a failed judge must not consume the delta')
      assert.equal(after.lastVerdict, 'baseline')
      assert.deepEqual(after.pendingDispatch, { id: '', at: 0 }, 'a failed attempt must clear the in-flight marker')
      assert.equal(readDecisions(root).slice(-1)[0].verdict, 'dispatch-failed')
    }
  })

  // ── P7. #221 at most one dispatch per delta ──
  await checkAsync('a replayed delta (same deltaId, inside the window) is a duplicate: zero model calls', async () => {
    const { mod, root, bridge } = await mount({ agentRun: () => ({ ok: true }) })
    clock.now += 1_000
    await mod.tick(clock.now)
    appendArtifact(root, { id: 'a-dup', title: 'Dup', updatedAt: clock.now + 1 })
    clock.now += 1_000
    assert.equal((await mod.tick(clock.now)).status, 'dispatched')
    assert.equal(bridge.calls.length, 1)
    const afterDispatch = readStateFile(root)
    assert.equal(typeof afterDispatch.lastDispatchId, 'string')
    assert.ok(afterDispatch.lastDispatchId.length > 0)
    // Replay the exact same delta: watermarks rolled back, dispatch memory kept.
    // (This is what a `seen` write that landed while the caller retried looks like.)
    writeFileSync(stateFilePath(root), JSON.stringify({ ...afterDispatch, seen: { ...afterDispatch.seen, artifactsMaxAt: 0 } }))
    clock.now += 1_000
    const res = await mod.tick(clock.now)
    assert.equal(res.status, 'duplicate')
    assert.equal(bridge.calls.length, 1, 'a duplicate must spend no model call at all')
    const last = readDecisions(root).slice(-1)[0]
    assert.equal(last.verdict, 'duplicate')
    assert.equal(last.decidedBy, 'rule:duplicate')
    assert.equal(last.deltaId, afterDispatch.lastDispatchId)
    const state = readStateFile(root)
    assert.equal(state.lastVerdict, 'duplicate')
    assert.ok(state.seen.artifactsMaxAt > 0, 'the duplicate consumes the delta (no retry storm)')
    assert.deepEqual(state.pendingDispatch, { id: '', at: 0 })
  })
  await checkAsync('a failed state write after a dispatch does not dispatch twice (pendingDispatch replay)', async () => {
    const { mod, root, bridge } = await mount({ agentRun: () => ({ ok: true }) })
    clock.now += 1_000
    await mod.tick(clock.now)
    appendArtifact(root, { id: 'a-crash', title: 'Crash', updatedAt: clock.now + 1 })
    clock.now += 1_000
    const dispatched = await mod.tick(clock.now)
    assert.equal(dispatched.status, 'dispatched')
    assert.equal(bridge.calls.length, 1)
    // Simulate the state write that never landed: the delta is still "new",
    // nothing says "already sent" except the pre-call pendingDispatch marker.
    const onDisk = readStateFile(root)
    const id = backend.deltaId({ sessions: [], artifacts: [{ id: 'a-crash', at: clock.now - 1_000 + 0 }] })
    writeFileSync(
      stateFilePath(root),
      JSON.stringify({
        ...onDisk,
        lastDispatchId: '',
        lastDispatchAt: 0,
        pendingDispatch: { id: onDisk.lastDispatchId, at: clock.now },
        seen: { ...onDisk.seen, artifactsMaxAt: 0 },
      }),
    )
    clock.now += 1_000
    const replay = await mod.tick(clock.now)
    assert.equal(replay.status, 'duplicate', 'the in-flight marker must stop the second dispatch')
    assert.equal(bridge.calls.length, 1, `agentRun must not run twice (calls: ${bridge.calls.length})`)
    assert.equal(readDecisions(root).slice(-1)[0].verdict, 'duplicate')
    assert.equal(typeof id, 'string') // (id shape is pinned by P3; this is a guard against a silent helper rename)
  })
  await checkAsync('a genuinely changed delta dispatches immediately after a duplicate', async () => {
    const { mod, root, bridge } = await mount({ agentRun: () => ({ ok: true }) })
    clock.now += 1_000
    await mod.tick(clock.now)
    appendArtifact(root, { id: 'a-one', title: 'One', updatedAt: clock.now + 1 })
    clock.now += 1_000
    assert.equal((await mod.tick(clock.now)).status, 'dispatched')
    const first = readStateFile(root).lastDispatchId
    // Replay ⇒ duplicate.
    writeFileSync(stateFilePath(root), JSON.stringify({ ...readStateFile(root), seen: { ...readStateFile(root).seen, artifactsMaxAt: 0 } }))
    clock.now += 1_000
    assert.equal((await mod.tick(clock.now)).status, 'duplicate')
    // A NEW row changes the deltaId ⇒ dispatch at once, even inside the window.
    appendArtifact(root, { id: 'a-two', title: 'Two', updatedAt: clock.now + 1 })
    clock.now += 1_000
    assert.equal((await mod.tick(clock.now)).status, 'dispatched')
    assert.equal(bridge.calls.length, 2, `calls: ${bridge.calls.length}`)
    assert.notEqual(readStateFile(root).lastDispatchId, first)
  })
  await checkAsync('the dispatching trace row is written BEFORE the model call (second, independent trace)', async () => {
    const { mod, root, bridge } = await mount({
      agentRun: () => {
        // By the time the model is asked, both the marker and the trace row exist.
        assert.ok(existsSync(decisionsFilePath(root)), 'the dispatching row must exist before the call')
        const rows = readDecisions(root)
        assert.equal(rows[rows.length - 1].verdict, 'dispatching')
        assert.equal(typeof rows[rows.length - 1].deltaId, 'string')
        assert.ok(rows[rows.length - 1].deltaId.length > 0)
        assert.ok(readStateFile(root).pendingDispatch.id.length > 0, 'pendingDispatch must be set before the call')
        return { ok: true }
      },
    })
    clock.now += 1_000
    await mod.tick(clock.now)
    appendArtifact(root, { id: 'a-trace', title: 'Trace', updatedAt: clock.now + 1 })
    clock.now += 1_000
    assert.equal((await mod.tick(clock.now)).status, 'dispatched')
    assert.equal(bridge.calls.length, 1)
    const verdicts = readDecisions(root).map((r) => r.verdict)
    assert.equal(verdicts[verdicts.length - 1], 'dispatched')
    assert.equal(verdicts[verdicts.length - 2], 'dispatching')
    // `state.decisions` counts every row written, trace row included.
    assert.equal(readStateFile(root).decisions, readDecisions(root).length)
  })
  await checkAsync('DISPATCH_DEDUPE_MS is 6h and an old dispatch of the same delta is retried', async () => {
    assert.equal(backend.DISPATCH_DEDUPE_MS, 6 * 60 * 60 * 1000)
    const { mod, root } = await mount({ agentRun: () => ({ ok: true }) })
    clock.now += 1_000
    await mod.tick(clock.now)
    appendArtifact(root, { id: 'a-old-dup', title: 'Old', updatedAt: clock.now + 1 })
    clock.now += 1_000
    assert.equal((await mod.tick(clock.now)).status, 'dispatched')
    const stale = { ...readStateFile(root), seen: { ...readStateFile(root).seen, artifactsMaxAt: 0 } }
    // Outside the window the dedupe memory has expired: the pack may speak again.
    stale.lastDispatchAt = clock.now - backend.DISPATCH_DEDUPE_MS - 1
    stale.pendingDispatch = { id: '', at: 0 }
    writeFileSync(stateFilePath(root), JSON.stringify(stale))
    clock.now += 1_000
    assert.equal((await mod.tick(clock.now)).status, 'dispatched')
  })

  // ── P8. #222 every model verdict names the rows it judged ──
  await checkAsync('auto mode names the digest rows as evidence (rule:digest) and keeps `delta`', async () => {
    const { mod, root } = await mount({ agentRun: () => ({ ok: true }) })
    clock.now += 1_000
    await mod.tick(clock.now)
    appendArtifact(root, { id: 'a-ev', title: 'Ev', updatedAt: clock.now + 1 })
    appendSession(root, { sessionId: 's-ev', title: 'Ev chat', createdAt: clock.now + 2 })
    clock.now += 1_000
    assert.equal((await mod.tick(clock.now)).status, 'dispatched')
    const last = readDecisions(root).slice(-1)[0]
    assert.equal(last.verdict, 'dispatched')
    assert.deepEqual(last.evidence, [
      { source: 'sessions', id: 's-ev', at: clock.now - 1_000 + 2 },
      { source: 'artifacts', id: 'a-ev', at: clock.now - 1_000 + 1 },
    ])
    // Continuity: the count string survives, and no empty field sneaks in.
    assert.equal(last.delta, 'sessions/artifacts=1/1')
    // A3: in auto mode the evidence is the digest rows the judge was fed — the
    // pack's own bookkeeping (`rule:digest`), never a model claim.
    assert.equal(last.evidenceFrom, 'rule:digest')
    // decisionEntry builds conditionally: a row never carries an empty value, and
    // a rule verdict never claims a model / a would-say.
    for (const row of readDecisions(root)) {
      for (const [key, value] of Object.entries(row)) {
        assert.notEqual(value, undefined, `${row.verdict} row has an undefined "${key}"`)
        if (typeof value === 'string') assert.notEqual(value, '', `${row.verdict} row has an empty "${key}"`)
      }
      if (row.verdict === 'baseline') assert.deepEqual(Object.keys(row).sort(), ['at', 'decidedBy', 'delta', 'verdict'])
      assert.equal('wouldSay' in row, row.verdict === 'would-dispatch', `${row.verdict} must only carry wouldSay when it would have spoken`)
    }
  })
  check('deltaEvidence caps at MAX_ITEMS_PER_SECTION and skips empty ids', () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ id: `a-${i}`, at: i }))
    const ev = backend.deltaEvidence({ sessions: [], artifacts: many })
    assert.equal(ev.length, backend.MAX_ITEMS_PER_SECTION)
    assert.deepEqual(ev[0], { source: 'artifacts', id: 'a-0', at: 0 })
    assert.deepEqual(backend.deltaEvidence({ sessions: [{ id: '', at: 1 }], artifacts: [] }), [])
    assert.deepEqual(backend.deltaEvidence(null), [])
  })
  check('decisionEntry keeps the empty-optional-field rule (bare row) and the 200-row cap', () => {
    const root = track(makeRoot())
    // appendDecisionRow writes the entry it is given verbatim — so a bare row is
    // the shape assertion here; the conditional building lives in decisionEntry,
    // which the tick cases above exercise end-to-end.
    assert.equal(backend.appendDecisionRow(root, { at: 1, verdict: 'duplicate', delta: 'd', decidedBy: 'rule:duplicate' }), true)
    const [written] = readDecisions(root)
    assert.deepEqual(Object.keys(written).sort(), ['at', 'decidedBy', 'delta', 'verdict'])
    assert.equal(backend.MAX_DECISION_ROWS, 200)
    for (let i = 0; i < 205; i += 1) {
      backend.appendDecisionRow(root, { at: i, verdict: 'duplicate', delta: 'd', decidedBy: 'rule:duplicate' })
    }
    assert.equal(readDecisions(root).length, 200, 'the cap must survive the new row fields')
  })

  // ── P9. #223 mute / unmute ──
  await checkAsync('mute drops a subject out of the delta; unmute brings it back', async () => {
    const { mod, root, bridge } = await mount({ agentRun: () => ({ ok: true }) })
    clock.now += 1_000
    await mod.tick(clock.now)
    assert.equal(typeof bridge.tools.get('mute'), 'function', 'the mute tool must be registered')
    assert.equal(typeof bridge.tools.get('unmute'), 'function', 'the unmute tool must be registered')
    const muted = bridge.tools.get('mute')({ key: 'artifact:a-quiet', note: 'noise' })
    assert.equal(muted.ok, true)
    assert.equal(muted.muted.length, 1)
    assert.equal(muted.muted[0].key, 'artifact:a-quiet')
    assert.equal(muted.muted[0].note, 'noise')
    assert.equal(muted.muted[0].until, clock.now + backend.MUTE_DEFAULT_MS)
    assert.equal(backend.MUTE_DEFAULT_MS, 7 * 24 * 60 * 60 * 1000)
    // The muted subject never reaches a judge.
    appendArtifact(root, { id: 'a-quiet', title: 'Quiet', updatedAt: clock.now + 1 })
    clock.now += 1_000
    assert.equal((await mod.tick(clock.now)).status, 'silent-no-delta', 'a muted row is not a delta')
    assert.equal(bridge.calls.length, 0, 'a fully muted delta spends nothing')
    // ...but everything else still does.
    appendArtifact(root, { id: 'a-loud', title: 'Loud', updatedAt: clock.now + 2 })
    clock.now += 1_000
    assert.equal((await mod.tick(clock.now)).status, 'dispatched')
    assert.equal(bridge.calls.length, 1)
    assert.equal(bridge.calls[0].args.goal.includes('a-loud'), true)
    assert.equal(bridge.calls[0].args.goal.includes('a-quiet'), false, 'the muted row must not be digested')
    // Unmute ⇒ the subject is news again.
    const out = bridge.tools.get('unmute')({ key: 'artifact:a-quiet' })
    assert.equal(out.ok, true)
    assert.equal(out.removed, true)
    assert.deepEqual(out.muted, [])
    // (Its `at` is older than the watermark now, so drive the mute through
    // detectDelta directly — that is the unit under test.)
    const fresh = backend.emptyState()
    fresh.muted = [{ key: 'artifact:a-quiet', at: clock.now, note: '', until: clock.now + 1000 }]
    const facts = { sessions: [], artifacts: [{ id: 'a-quiet', title: 'Q', at: 5 }] }
    assert.equal(backend.detectDelta(facts, fresh, backend.defaultPackConfig().sources, clock.now).changed, false)
    assert.equal(backend.detectDelta(facts, backend.emptyState(), backend.defaultPackConfig().sources, clock.now).changed, true)
  })
  await checkAsync('mute: a bad key writes nothing and reports ok:false', async () => {
    const { mod, root, bridge } = await mount({})
    clock.now += 1_000
    await mod.tick(clock.now)
    const beforeState = readStateFile(root)
    for (const key of ['', 'a-bare', 'path:/tmp/x', 'session:', 'session:   ', 42, null, undefined]) {
      const res = bridge.tools.get('mute')({ key })
      assert.equal(res.ok, false, `key=${JSON.stringify(key)} must be rejected`)
      assert.equal(typeof res.message, 'string')
      assert.equal(res.muted, undefined)
    }
    assert.deepEqual(readStateFile(root), beforeState, 'a rejected mute must not touch state.json')
    for (const key of ['', 'a-bare', 'path:/tmp/x']) {
      const res = bridge.tools.get('unmute')({ key })
      assert.equal(res.ok, false, `unmute key=${JSON.stringify(key)} must be rejected`)
    }
  })
  await checkAsync('mute: permanent:true ⇒ until:0, and status reports the muted list', async () => {
    const { mod, root, bridge } = await mount({})
    clock.now += 1_000
    await mod.tick(clock.now)
    const res = bridge.tools.get('mute')({ key: 'session:s-forever', permanent: true })
    assert.equal(res.ok, true)
    assert.equal(res.muted[0].until, 0, 'permanent means no expiry')
    // A permanent mute never expires, however far the clock moves.
    const far = backend.emptyState()
    far.muted = res.muted
    const facts = { sessions: [{ id: 's-forever', title: 'F', at: 1 }], artifacts: [] }
    assert.equal(backend.detectDelta(facts, far, backend.defaultPackConfig().sources, clock.now + 10 * backend.MUTE_DEFAULT_MS).changed, false)
    const report = bridge.tools.get('status')()
    assert.equal(Array.isArray(report.muted), true)
    assert.equal(report.muted[0].key, 'session:s-forever')
    assert.equal(report.mode, 'auto', 'status names the gear the next beat runs in')
    // Re-muting the same key replaces, never duplicates.
    bridge.tools.get('mute')({ key: 'session:s-forever', note: 'again', permanent: true })
    assert.equal(readStateFile(root).muted.length, 1)
    assert.equal(readStateFile(root).muted[0].note, 'again')
  })
  check('an expired mute is ignored and pruned on the next state write (MAX_MUTED newest kept)', () => {
    const now = clock.now
    const state = backend.normalizeState({
      muted: [
        { key: 'session:expired', at: 1, note: '', until: now - 1 },
        { key: 'artifact:live', at: 2, note: '', until: now + 1000 },
        { key: '', at: 3, note: '', until: 0 },
        { key: 7, at: 4, note: '', until: 0 },
        'garbage',
        { key: 'session:permanent', at: 5, note: '', until: 0 },
      ],
    })
    assert.deepEqual(state.muted.map((m) => m.key), ['session:expired', 'artifact:live', 'session:permanent'])
    const facts = { sessions: [{ id: 'expired', title: 'E', at: 9 }], artifacts: [] }
    const at = (st) => backend.detectDelta(facts, st, backend.defaultPackConfig().sources, now)
    // The expired entry no longer silences its row; the live one still does.
    assert.equal(at(state).changed, true, 'an expired mute must not silence anything')
    const liveOnly = backend.normalizeState({ muted: [{ key: 'artifact:live', at: 2, until: now + 1000 }] })
    const artFacts = { sessions: [], artifacts: [{ id: 'live', title: 'L', at: 9 }] }
    assert.equal(backend.detectDelta(artFacts, liveOnly, backend.defaultPackConfig().sources, now).changed, false)
    // Graceful: a 4-arg call and a 3-arg call agree (3-arg defaults to Date.now()).
    const relNow = backend.normalizeState({ muted: [{ key: 'artifact:live', at: 2, until: Date.now() + 1000 }] })
    assert.equal(backend.detectDelta(artFacts, relNow, backend.defaultPackConfig().sources).changed, false)
    // Cap: the newest MAX_MUTED survive, the oldest are dropped.
    const many = Array.from({ length: backend.MAX_MUTED + 10 }, (_, i) => ({ key: `session:s-${i}`, at: i, note: '', until: 0 }))
    const capped = backend.normalizeState({ muted: many })
    assert.equal(capped.muted.length, backend.MAX_MUTED)
    assert.equal(capped.muted[capped.muted.length - 1].key, `session:s-${backend.MAX_MUTED + 9}`, 'the newest mute must survive the cap')
  })
  await checkAsync('tick passes its own `now` to the mute check, not Date.now()', async () => {
    const { mod, root, bridge } = await mount({ agentRun: () => ({ ok: true }) })
    clock.now += 1_000
    await mod.tick(clock.now)
    // A mute set now expires MUTE_DEFAULT_MS from now.
    bridge.tools.get('mute')({ key: 'artifact:a-lapse' })
    appendArtifact(root, { id: 'a-lapse', title: 'Lapse', updatedAt: clock.now + 1 })
    // The beat's OWN clock is past the expiry while the wall clock (Date.now(),
    // frozen by installClock) is still inside it. Only a tick that hands its
    // `now` to detectDelta sees the mute as lapsed.
    const beatNow = clock.now + backend.MUTE_DEFAULT_MS + 1
    assert.equal((await mod.tick(beatNow)).status, 'dispatched', 'the mute had already expired at THIS beat')
    assert.equal(bridge.calls.length, 1)
  })

  await checkAsync('an expired mute is pruned from state.json on the next successful write', async () => {
    const { mod, root } = await mount({})
    clock.now += 1_000
    await mod.tick(clock.now)
    const state = readStateFile(root)
    writeFileSync(
      stateFilePath(root),
      JSON.stringify({ ...state, muted: [{ key: 'artifact:gone', at: 1, note: '', until: clock.now - 1 }] }),
    )
    clock.now += 1_000
    await mod.tick(clock.now)
    assert.deepEqual(readStateFile(root).muted, [], 'a successful state write prunes expired mutes')
  })

  // ══════════════════════════════════════════════════════════════════════════
  // Q. #226 → #228 — proposals: what it WOULD do (`observe` records it) and what
  //    it DOES (`auto` carries it into the run, and refuses a stale intent)
  // ══════════════════════════════════════════════════════════════════════════

  // ── Q1. the ACTION vocabulary is OPEN; `kind` is the closed GROUPING list ──
  // REPLACES the old "PROPOSAL_ACTIONS is the exact closed vocabulary (four
  // actions, fixed order)" assertion. #228 (user decision, FINAL) opened `action`
  // to free text, so there is no closed action list left to pin — but the
  // guarantees that assertion was really making still have to hold, so each one
  // is re-stated against the new shape:
  //   · there is exactly ONE declaration of the surviving closed list (now
  //     PROPOSAL_KINDS), and it is exported, not re-typed at a call site;
  //   · the old export is GONE (nothing may quietly keep comparing against it);
  //   · the row's shape bounds (grant / scope cap / retention) are unchanged,
  //     plus the new MAX_ACTION_CHARS bound.
  check('PROPOSAL_KINDS is the exact closed grouping list (three kinds, fixed order) and PROPOSAL_ACTIONS is gone', () => {
    assert.deepEqual(backend.PROPOSAL_KINDS, ['todo', 'artifact', 'agent'])
    assert.equal(backend.PROPOSAL_ACTIONS, undefined, 'the closed ACTION vocabulary must be deleted, not deprecated')
    // Nothing else in the module may hold a second copy of the list.
    const src = readFileSync(BACKEND, 'utf-8')
    assert.equal((src.match(/export const PROPOSAL_KINDS = \[/g) ?? []).length, 1, 'PROPOSAL_KINDS must be declared exactly once')
    assert.equal((src.match(/export const PROPOSAL_ACTIONS = \[/g) ?? []).length, 0, 'PROPOSAL_ACTIONS must not survive anywhere in the backend')
    // A closed group label is a PERMISSION nowhere: no policy table came with it
    // (spec out-of-scope). The pack still has exactly one grant value.
    assert.equal(backend.PROPOSAL_GRANT, 'mode:observe')
    assert.equal(backend.MAX_SCOPE_CHARS, 120)
    assert.equal(backend.MAX_ACTION_CHARS, 120, 'the free-text action shares the one-line cap')
    assert.equal(backend.MAX_PROPOSAL_ROWS, backend.MAX_DECISION_ROWS, 'the same retention cap as decisions.jsonl (no second mechanism)')
  })

  // ── Q2. a would-dispatch beat writes exactly one proposal + one cross-linked row ──
  await checkAsync('observe would-dispatch: exactly one proposal row + one decision row cross-referenced by the same id', async () => {
    const citedAt = clock.now + 1
    const { mod, root, bridge } = await mount(
      { completeOnce: () => ({ ok: true, text: JSON.stringify({ interrupt: true, message: '季度报告有新版本，值得看一眼。', evidence: ['a-prop'], why: 'artifact updated' }) }) },
      { mode: 'observe' },
    )
    clock.now += 1_000
    await mod.tick(clock.now) // baseline
    appendArtifact(root, { id: 'a-prop', title: 'Quarterly deck', updatedAt: citedAt })
    clock.now += 1_000
    assert.equal((await mod.tick(clock.now)).status, 'would-dispatch')
    // Nothing was sent: only the judge port was used.
    assert.deepEqual(bridge.calls.map((c) => c.name), ['completeOnce'], 'a proposal must never execute anything')

    const proposals = readProposalRows(root)
    assert.equal(proposals.length, 1, `proposal rows: ${proposals.length}`)
    const row = proposals[0]
    // Every required key, exactly once — and no invented second id.
    // #228: `kind` joined the row (grouping only) and `action` became free text.
    assert.deepEqual(Object.keys(row).sort(), ['action', 'at', 'deltaId', 'evidence', 'grant', 'id', 'kind', 'scope', 'target', 'why'])
    assert.equal(row.id, row.deltaId, 'the proposal id IS the content-addressed deltaId')
    assert.match(row.id, /^[0-9a-f]{16}$/)
    assert.equal(row.at, clock.now)
    // No action in the judge's reply and an artifact row cited ⇒ the pack states
    // the derived default and labels the family `artifact`. The default is a
    // SENTENCE now, not a verb from a list (that is the #228 change).
    assert.equal(row.action, backend.proposalDefaultActionFor('artifact'), 'an artifact row gets the artifact default action')
    assert.ok(row.action.length > 0 && row.action.length <= backend.MAX_ACTION_CHARS)
    assert.equal(row.kind, 'artifact', 'an artifact row groups as `artifact`')
    assert.equal(row.target, 'artifact:a-prop')
    assert.equal(row.grant, 'mode:observe', 'a proposal is authorized only by the dry run')
    assert.equal(typeof row.why, 'string')
    assert.ok(row.why.length > 0 && row.why.length <= backend.MAX_WHY_CHARS)
    assert.ok(row.scope.length > 0 && row.scope.length <= backend.MAX_SCOPE_CHARS, `scope ${row.scope.length} ch`)
    assert.deepEqual(row.evidence, [{ source: 'artifacts', id: 'a-prop', at: citedAt }])
    assert.ok(row.evidence.length <= backend.MAX_ITEMS_PER_SECTION)
    // Never a path: the delta facts carry no path, so a path would be a lie.
    for (const value of [row.target]) {
      assert.ok(!value.includes('/') && !value.includes('\\'), `a proposal target must never be a path: ${value}`)
    }

    // The decision row cross-references the VERY row on disk.
    const would = readDecisions(root).filter((r) => r.verdict === 'would-dispatch')
    assert.equal(would.length, 1, `would-dispatch rows: ${would.length}`)
    assert.equal(would[0].proposal, row.id, `decision.proposal=${would[0].proposal} proposal.id=${row.id}`)
    assert.equal(would[0].deltaId, row.id)
    assert.equal(would[0].wouldSay, '季度报告有新版本，值得看一眼。', 'the would-be message is still recorded')
    // `proposal` appears ONLY on a would-dispatch row — no other verdict grows it.
    for (const other of readDecisions(root)) {
      if (other.verdict !== 'would-dispatch') assert.equal('proposal' in other, false, `${other.verdict} must not carry "proposal"`)
    }
  })
  await checkAsync('observe would-dispatch via a session row proposes the todo default on session:<id>', async () => {
    const { mod, root } = await mount(
      { completeOnce: () => ({ ok: true, text: '{"interrupt":true,"message":"新对话","evidence":["s-prop"],"why":"new chat"}' }) },
      { mode: 'observe' },
    )
    clock.now += 1_000
    await mod.tick(clock.now)
    appendSession(root, { sessionId: 's-prop', title: 'Budget', createdAt: clock.now + 1 })
    clock.now += 1_000
    assert.equal((await mod.tick(clock.now)).status, 'would-dispatch')
    const [row] = readProposalRows(root)
    // Replaces `row.action === 'todo.create'`: the derivation is now a two-step
    // (row kind ⇒ grouping label ⇒ default sentence) and BOTH steps are pinned,
    // so the old guarantee (a conversation row ⇒ a todo-shaped proposal) is
    // still proved, plus the new one (the label is derived, not invented).
    assert.equal(row.kind, 'todo', 'a session row groups as `todo`')
    assert.equal(row.action, backend.proposalDefaultActionFor('todo'))
    assert.equal(row.target, 'session:s-prop')
  })

  // ── Q3. no proposal unless the beat decided to act (THE falsifiable guard) ──
  await checkAsync('observe silent-judged: NO proposal row is written', async () => {
    const { mod, root } = await mount(
      { completeOnce: () => ({ ok: true, text: '{"interrupt":false,"message":"","evidence":[],"why":"routine churn"}' }) },
      { mode: 'observe' },
    )
    clock.now += 1_000
    await mod.tick(clock.now)
    appendArtifact(root, { id: 'a-meh2', title: 'Meh', updatedAt: clock.now + 1 })
    clock.now += 1_000
    assert.equal((await mod.tick(clock.now)).status, 'silent-judged')
    assert.deepEqual(readProposalRows(root), [], 'a not-worth-interrupting beat must not propose')
  })
  await checkAsync('observe unattributed (unknown ids / unparseable reply): NO proposal row', async () => {
    for (const text of [
      '{"interrupt":true,"message":"x","evidence":["a-ghost"],"why":"ghost"}',
      'Sure! Here is my thinking.',
    ]) {
      const { mod, root } = await mount({ completeOnce: () => ({ ok: true, text }) }, { mode: 'observe' })
      clock.now += 1_000
      await mod.tick(clock.now)
      appendArtifact(root, { id: 'a-unattr', title: 'U', updatedAt: clock.now + 1 })
      clock.now += 1_000
      assert.equal((await mod.tick(clock.now)).status, 'unattributed')
      assert.deepEqual(readProposalRows(root), [], `an unattributed beat must not propose: ${text}`)
    }
  })
  await checkAsync('observe dispatch-failed: NO proposal row', async () => {
    const { mod, root } = await mount({ completeOnce: () => { throw new Error('judge exploded') } }, { mode: 'observe' })
    clock.now += 1_000
    await mod.tick(clock.now)
    appendArtifact(root, { id: 'a-fail2', title: 'F', updatedAt: clock.now + 1 })
    clock.now += 1_000
    assert.equal((await mod.tick(clock.now)).status, 'dispatch-failed')
    assert.deepEqual(readProposalRows(root), [], 'a failed judge must not propose')
  })
  await checkAsync('a duplicate beat writes NO second proposal (one proposal per delta)', async () => {
    const { mod, root } = await mount(
      { completeOnce: () => ({ ok: true, text: '{"interrupt":true,"message":"x","evidence":["a-dup2"],"why":"y"}' }) },
      { mode: 'observe' },
    )
    clock.now += 1_000
    await mod.tick(clock.now)
    appendArtifact(root, { id: 'a-dup2', title: 'Dup', updatedAt: clock.now + 1 })
    clock.now += 1_000
    assert.equal((await mod.tick(clock.now)).status, 'would-dispatch')
    assert.equal(readProposalRows(root).length, 1)
    // Replay the same delta: the dispatch memory says "already handled".
    const onDisk = readStateFile(root)
    writeFileSync(stateFilePath(root), JSON.stringify({ ...onDisk, seen: { ...onDisk.seen, artifactsMaxAt: 0 }, lastDispatchId: readProposalRows(root)[0].id, lastDispatchAt: clock.now }))
    clock.now += 1_000
    assert.equal((await mod.tick(clock.now)).status, 'duplicate')
    assert.equal(readProposalRows(root).length, 1, 'a duplicate must not write a second proposal')
  })
  await checkAsync('auto mode writes NO proposal and still speaks exactly once', async () => {
    const { mod, root, bridge } = await mount(
      { agentRun: () => ({ ok: true }), completeOnce: () => { throw new Error('auto must never use the judge port') } },
    )
    clock.now += 1_000
    await mod.tick(clock.now)
    appendArtifact(root, { id: 'a-auto', title: 'Auto', updatedAt: clock.now + 1 })
    clock.now += 1_000
    assert.equal((await mod.tick(clock.now)).status, 'dispatched')
    assert.deepEqual(bridge.calls.map((c) => c.name), ['agentRun'], 'auto speaks, it does not propose')
    assert.deepEqual(readProposalRows(root), [], 'auto mode must write no proposal (that is #228)')
  })

  await checkAsync('a blocked decision-log path does not lose the proposal or break the beat', async () => {
    const { mod, root } = await mount(
      { completeOnce: () => ({ ok: true, text: '{"interrupt":true,"message":"x","evidence":["a-order"],"why":"y"}' }) },
      { mode: 'observe' },
    )
    clock.now += 1_000
    await mod.tick(clock.now)
    // Occupy the DECISION log path with a directory (appendFileSync ⇒ EISDIR): the
    // beat must still resolve, and the proposal must still be on disk. NOTE: this
    // proves independence + best-effort, NOT the a→b order — both writes are
    // individually fail-open, so swapping them also survives this shape. The order
    // itself is NOT independently falsifiable here; what IS pinned is that a
    // decision row only carries `proposal` when that row really landed (the
    // cross-reference case above), so the two logs can never dangle.
    rmSync(decisionsFilePath(root), { force: true })
    mkdirSync(decisionsFilePath(root), { recursive: true })
    appendArtifact(root, { id: 'a-order', title: 'O', updatedAt: clock.now + 1 })
    clock.now += 1_000
    assert.equal((await mod.tick(clock.now)).status, 'would-dispatch', 'a failed decision write must not break the beat')
    assert.equal(readProposalRows(root).length, 1, 'the proposal survives a broken decision log')
    assert.equal(existsSync(decisionsFilePath(root)), true)
    assert.equal(statSync(decisionsFilePath(root)).isFile(), false, 'the decision log really could not be written (path is a directory)')
  })

  // ── Q4. #228: `action` is FREE TEXT (sanitised), `kind` is a closed GROUP ──
  // REPLACES "buildProposal accepts exactly the four PROPOSAL_ACTIONS and refuses
  // anything else". The old assertion proved three things, each re-stated below
  // in the open-vocabulary world:
  //   1. a valid value is accepted and round-trips  ⇒ ANY non-empty one-line
  //      action is accepted and round-trips (free text, no verb allowlist);
  //   2. an invalid value writes nothing            ⇒ the only thing that still
  //      writes nothing is an action the pack cannot STATE (empty after
  //      sanitising), plus the unchanged target / grant / id refusals;
  //   3. `agent.produce` targeted `main`            ⇒ that verb no longer exists,
  //      so the target rule it exercised (never a path; derived, never implied
  //      by the verb) is pinned directly on the evidence rows + the fallback.
  check('buildProposal accepts free-text actions, sanitises them, and keeps the target/grant refusals', () => {
    const base = { at: clock.now, deltaId: 'abcdef0123456789', why: 'w', target: 'artifact:a-1', evidence: [{ source: 'artifacts', id: 'a-1', at: 1 }] }
    // (1) Free text survives verbatim when it is already one clean line — verbs,
    // product names, CJK, punctuation. NOTHING is checked against a list.
    for (const action of [
      'rename the Q3 budget sheet to something clearer',
      'todo.create',
      'file.delete',
      '在季度报告里补一段结论',
      'Tidy: 3 files, then ping me.',
    ]) {
      const row = backend.buildProposal({ ...base, action })
      assert.ok(row, `${JSON.stringify(action)} must be accepted — the vocabulary is open`)
      assert.equal(row.action, action, 'a clean free-text action must survive verbatim')
      assert.equal(row.grant, 'mode:observe')
      assert.equal(row.kind, 'artifact', 'the kind is derived from the cited rows, not from the action')
    }
    // (2) The pack refuses only what it cannot state. Whitespace/control chars
    // are COLLAPSED (a multi-line action becomes one line), and a 500-char action
    // is truncated to the cap — no coverage lost, the record still says something.
    const messy = backend.buildProposal({ ...base, action: '  rename\n\tthe\u0000 Q3   sheet  ' })
    assert.equal(messy.action, 'rename the Q3 sheet', 'whitespace collapses to one line, control chars stripped')
    const long = backend.buildProposal({ ...base, action: 'x'.repeat(500) })
    assert.equal(long.action.length, backend.MAX_ACTION_CHARS, `a 500-char action must be truncated to ${backend.MAX_ACTION_CHARS}`)
    assert.equal(backend.MAX_ACTION_CHARS, 120)
    // An ABSENT action is not an error (nobody wrote one ⇒ the derived default),
    // but an action that sanitises to '' cannot be recorded ⇒ null.
    assert.ok(backend.buildProposal({ ...base, action: '' }), 'an absent action falls back to the derived default instead of refusing')
    assert.equal(backend.buildProposal({ ...base, action: '' }).action, backend.proposalDefaultActionFor('artifact'))
    // `undefined` / `null` count as ABSENT (nobody wrote one), so they fall back
    // like ''; a value that exists but cannot be a non-empty line is refused.
    assert.ok(backend.buildProposal({ ...base, action: null }), 'null counts as absent, not as an unstatable value')
    for (const action of ['   ', '\n\t\u0000 ', 7, {}]) {
      assert.equal(backend.buildProposal({ ...base, action }), null, `action=${JSON.stringify(action)} cannot be stated ⇒ write nothing`)
    }
    // (3) Targets: a path is never a target; an unknown shape falls back to the
    // evidence-derived one, and `main` when there is no usable row — the pack can
    // ALWAYS record a proposal, it just cannot invent a target it cannot back.
    for (const target of ['/tmp/x', 'C:\\tmp\\x', 'file:a-1', 'artifact:', 'artifact:a/b', '', 'main/x']) {
      const row = backend.buildProposal({ ...base, target })
      assert.ok(row, `target=${JSON.stringify(target)} must NOT discard the proposal (it falls back)`)
      assert.equal(row.target, 'artifact:a-1', `target=${JSON.stringify(target)} must fall back to the evidence row, never to a path`)
    }
    assert.equal(backend.buildProposal({ ...base, target: 'artifact:a-1' }).target, 'artifact:a-1')
    assert.equal(backend.buildProposal({ ...base, target: 'main' }).target, 'main')
    // No usable evidence row ⇒ `main`, so a proposal is always recordable.
    assert.equal(backend.buildProposal({ at: clock.now, deltaId: 'abcdef0123456789', action: 'do a thing', evidence: [] }).target, 'main')
    // A grant other than the observe gear is still refused: a proposal is not a permission.
    assert.equal(backend.buildProposal({ ...base, grant: 'rule:standing' }), null)
    assert.equal(backend.buildProposal({ ...base, deltaId: '' }), null)
    // evidence is capped like a verdict row's
    const many = Array.from({ length: 30 }, (_, i) => ({ source: 'artifacts', id: `a-${i}`, at: i }))
    assert.equal(backend.buildProposal({ ...base, evidence: many }).evidence.length, backend.MAX_ITEMS_PER_SECTION)
  })
  check('a judge-named kind OUTSIDE PROPOSAL_KINDS falls back to the derived one (never discards the proposal)', () => {
    // THE behavioural difference from the old `action` handling, pinned: the old
    // world refused an out-of-set value and wrote nothing; `kind` may not.
    const base = { at: clock.now, deltaId: 'abcdef0123456789', action: 'do it', evidence: [{ source: 'artifacts', id: 'a-1', at: 1 }] }
    for (const kind of ['agent', 'todo', 'artifact']) {
      assert.equal(backend.buildProposal({ ...base, kind }).kind, kind, `a judge-named in-set kind ${kind} must win`)
    }
    for (const kind of ['file.delete', 'ARTIFACT', '', 7, null, {}]) {
      const row = backend.buildProposal({ ...base, kind })
      assert.ok(row, `kind=${JSON.stringify(kind)} must NOT discard the proposal`)
      assert.equal(row.kind, 'artifact', `kind=${JSON.stringify(kind)} must fall back to the derived label`)
    }
    // The derivation itself, independent of the judge: artifact row ⇒ artifact,
    // conversation row ⇒ todo, nothing usable ⇒ '' (the caller then uses `todo`).
    assert.equal(backend.proposalKindFor([{ source: 'artifacts', id: 'a-1', at: 1 }]), 'artifact')
    assert.equal(backend.proposalKindFor([{ source: 'sessions', id: 's-1', at: 1 }]), 'todo')
    assert.equal(backend.proposalKindFor([]), '')
    assert.equal(backend.proposalKindFor(null), '')
    assert.equal(backend.proposalKindFor([{ source: 'artifacts', id: '', at: 1 }]), '')
    // A PADDED in-set label is trimmed and wins (same rule the old closed action
    // list used: a model that pads a valid value still lands).
    assert.equal(backend.buildProposal({ ...base, kind: ' todo ' }).kind, 'todo')
    // Every label is in the closed set and the set is grouping-only: no action is
    // refused because of it, and no grant is minted from it (a proposal is still
    // authorized only by the dry run).
    for (const kind of backend.PROPOSAL_KINDS) {
      const row = backend.buildProposal({ ...base, kind })
      assert.equal(row.grant, 'mode:observe', `${kind} must not mint an authority`)
      assert.equal(row.target, 'artifact:a-1', `${kind} must not move the target`)
    }
  })
  await checkAsync('a judge naming a free-text action is honoured verbatim (and never refused for its verb)', async () => {
    const { mod, root, bridge } = await mount(
      { completeOnce: () => ({ ok: true, text: '{"interrupt":true,"action":"file.delete","message":"x","evidence":["a-bogus"],"why":"y"}' }) },
      { mode: 'observe' },
    )
    clock.now += 1_000
    await mod.tick(clock.now)
    appendArtifact(root, { id: 'a-bogus', title: 'B', updatedAt: clock.now + 1 })
    clock.now += 1_000
    assert.equal((await mod.tick(clock.now)).status, 'would-dispatch')
    // REPLACES "a judge naming a bogus action writes NO proposal": `file.delete`
    // is a perfectly statable action now, so it is RECORDED. What still has to
    // hold is that the pack executes nothing — the observe gear only used the
    // judge port, and the row says what was asked for, verbatim.
    const [row] = readProposalRows(root)
    assert.equal(row.action, 'file.delete', 'a free-text action must be honoured verbatim — no verb allowlist')
    const would = readDecisions(root).filter((r) => r.verdict === 'would-dispatch')
    assert.equal(would.length, 1)
    assert.equal(would[0].proposal, row.id, 'the decision row still cross-references the row that landed')
    assert.deepEqual(bridge.calls.map((c) => c.name), ['completeOnce'], 'observe must never execute it')
  })
  await checkAsync('a judge naming a kind the pack does not know keeps the proposal, with the derived kind', async () => {
    const { mod, root } = await mount(
      { completeOnce: () => ({ ok: true, text: '{"interrupt":true,"action":"do the thing","kind":"file.delete","message":"x","evidence":["s-agent"],"why":"y"}' }) },
      { mode: 'observe' },
    )
    clock.now += 1_000
    await mod.tick(clock.now)
    appendSession(root, { sessionId: 's-agent', title: 'A', createdAt: clock.now + 1 })
    clock.now += 1_000
    assert.equal((await mod.tick(clock.now)).status, 'would-dispatch')
    const [row] = readProposalRows(root)
    // REPLACES "a judge naming an accepted action is honoured verbatim
    // (agent.produce ⇒ target main)". `agent.produce` no longer exists, and an
    // action no longer implies a target — so the guarantee that assertion was
    // really making (the judge's words reach the row, and the target still obeys
    // the session/artifact/main rule) is proved on the new shape instead.
    assert.equal(row.action, 'do the thing')
    assert.equal(row.kind, 'todo', 'an out-of-set kind falls back to the derived label, it does not discard the row')
    assert.equal(row.target, 'session:s-agent', 'the target comes from the cited row, not from the action')
  })
  await checkAsync('an action that sanitises to nothing writes nothing and warns ONCE per offending value', async () => {
    // REPLACES "a bogus action warns ONCE per distinct value": there are no bogus
    // VERBS any more (the vocabulary is open), so the warn-once mechanism is
    // re-pinned on the ONE refusal that is left — an action the pack cannot state
    // as a non-empty line. The same guarantee (once per distinct value, not once
    // per beat) is what is asserted.
    const fresh = await freshBackend() // its own `_warnedOnce` set
    const seen = []
    const realWarn = console.warn
    console.warn = (line) => seen.push(String(line))
    try {
      const base = { at: clock.now, deltaId: 'abcdef0123456789', target: 'artifact:a-1', evidence: [{ source: 'artifacts', id: 'a-1', at: 1 }] }
      for (let i = 0; i < 3; i += 1) assert.equal(fresh.buildProposal({ ...base, action: 7 }), null)
      assert.equal(seen.length, 1, `the same unstatable action must warn once, got ${seen.length}: ${JSON.stringify(seen)}`)
      assert.match(seen[0], /not one non-empty line/, 'the warning must say WHY the row was dropped')
      assert.equal(fresh.buildProposal({ ...base, action: 9 }), null)
      assert.equal(seen.length, 2, 'a DIFFERENT offending value is its own warning')
      // A perfectly ordinary free-text action warns ZERO times: the open
      // vocabulary is not a linter.
      assert.ok(fresh.buildProposal({ ...base, action: 'file.delete' }))
      assert.ok(fresh.buildProposal({ ...base, action: 'rewrite the intro paragraph' }))
      assert.equal(seen.length, 2, `a statable action must not warn (got ${seen.length})`)
    } finally {
      console.warn = realWarn
    }
  })

  // ── Q5. retention: the very same trim-to-newest mechanism as decisions.jsonl ──
  check('proposals.jsonl keeps only the newest MAX_PROPOSAL_ROWS rows (205 writes ⇒ 200 lines)', () => {
    const root = track(makeRoot())
    for (let i = 0; i < 205; i += 1) {
      assert.equal(
        backend.appendProposalRow(root, {
          // #228: the row shape gained `kind`; `action` is free text now. The
          // retention guarantee (the very mechanism, newest-kept) is unchanged.
          id: `p-${i}`, at: i, deltaId: `p-${i}`, action: 'follow up on the conversation', kind: 'todo', target: 'main',
          why: 'w', scope: 's', evidence: [], grant: 'mode:observe',
        }),
        true,
      )
    }
    const rows = readProposalRows(root)
    assert.equal(rows.length, backend.MAX_PROPOSAL_ROWS, `rows: ${rows.length}`)
    assert.equal(rows[0].id, 'p-5')
    assert.equal(rows[rows.length - 1].id, 'p-204')
  })
  await checkAsync('a proposal write that cannot land never blocks the beat (and the row is not cross-referenced)', async () => {
    const { mod, root } = await mount(
      { completeOnce: () => ({ ok: true, text: '{"interrupt":true,"message":"x","evidence":["a-nofile"],"why":"y"}' }) },
      { mode: 'observe' },
    )
    clock.now += 1_000
    await mod.tick(clock.now)
    // Occupy the proposals.jsonl path with a DIRECTORY: appendFileSync throws EISDIR.
    mkdirSync(proposalsFilePath(root), { recursive: true })
    appendArtifact(root, { id: 'a-nofile', title: 'N', updatedAt: clock.now + 1 })
    clock.now += 1_000
    assert.equal((await mod.tick(clock.now)).status, 'would-dispatch', 'a failed proposal write must never block a beat')
    const would = readDecisions(root).filter((r) => r.verdict === 'would-dispatch')
    assert.equal(would.length, 1)
    assert.equal('proposal' in would[0], false, 'no proposal landed ⇒ no cross-reference (the logs cannot dangle)')
  })
  check('readProposals skips a corrupt line and a missing file never throws', () => {
    const root = track(makeRoot())
    assert.deepEqual(backend.readProposals(root), [])
    mkdirSync(dirname(proposalsFilePath(root)), { recursive: true })
    writeFileSync(proposalsFilePath(root), '{"id":"ok"}\n{not json\n[1,2]\n')
    assert.deepEqual(backend.readProposals(root), [{ id: 'ok' }])
  })

  // ── Q6. status reports the proposal log, keeping every existing key ──
  await checkAsync('status reports proposals {count, newest} and keeps every pre-#226 key', async () => {
    const { mod, root, bridge } = await mount(
      { completeOnce: () => ({ ok: true, text: '{"interrupt":true,"message":"x","evidence":["a-status"],"why":"y"}' }) },
      { mode: 'observe' },
    )
    clock.now += 1_000
    await mod.tick(clock.now)
    // Before any proposal the block exists and says so honestly.
    const empty = bridge.tools.get('status')()
    assert.deepEqual(empty.proposals, { count: 0, newest: null })
    appendArtifact(root, { id: 'a-status', title: 'S', updatedAt: clock.now + 1 })
    clock.now += 1_000
    await mod.tick(clock.now)
    const report = bridge.tools.get('status')()
    const [row] = readProposalRows(root)
    assert.equal(report.proposals.count, 1)
    assert.deepEqual(report.proposals.newest, row, 'status.newest must be the row on disk')
    // Every pre-existing key survives (optionsContract / copy pin parts of this).
    for (const key of ['ok', 'slug', 'dataRoot', 'seat', 'ticking', 'intervalMs', 'firstDelayMs', 'config', 'mode', 'lastCheckAt', 'lastDispatchAt', 'lastRunId', 'lastVerdict', 'lastDelta', 'checks', 'decisions', 'muted', 'proposals', 'seen']) {
      assert.ok(key in report, `status lost the pre-#228 key ${key}`)
    }
    assert.deepEqual(Object.keys(report.config).sort(), ['intervalMs', 'quietHours', 'sources'])
    assert.equal(report.mode, 'observe')
    // #228: an observe beat never dispatches, so there is no run to name.
    assert.equal(report.lastRunId, '', 'observe must not claim a run id')
  })

  // ══════════════════════════════════════════════════════════════════════════
  // R. #228 — auto mode ACTS: the goal carries the intent, a stale intent is
  //    refused before dispatch, and the run id lands on the record.
  // ══════════════════════════════════════════════════════════════════════════

  // ── R1. the goal contract: WHAT YOU MAY DO THIS RUN ──
  await checkAsync('auto: the dispatched goal carries the exact action block (action / target / why)', async () => {
    const { mod, root, bridge } = await mount({ agentRun: () => ({ ok: true, runId: 'run-1' }) })
    clock.now += 1_000
    await mod.tick(clock.now)
    appendArtifact(root, { id: 'a-act', title: 'Quarterly deck', updatedAt: clock.now + 1 })
    clock.now += 1_000
    assert.equal((await mod.tick(clock.now)).status, 'dispatched')
    const goal = bridge.calls[0].args.goal
    // The block, its header and its three keys — byte-stable, so a reader can see
    // exactly what the run was allowed to do without guessing from prose.
    assert.ok(goal.includes('WHAT YOU MAY DO THIS RUN'), `the goal lost the action block:\n${goal}`)
    const block = goal.slice(goal.indexOf('WHAT YOU MAY DO THIS RUN')).split('\n').slice(0, 4)
    assert.deepEqual(block.map((line) => line.trimStart().split(':')[0].trim()), ['WHAT YOU MAY DO THIS RUN', 'action', 'target', 'why'])
    // Every line is ONE line (a multi-line action would break the block's shape).
    for (const line of block.slice(0, 4)) assert.equal(line.includes('\n'), false)
    assert.ok(/\n  action: \S/.test(goal), 'the block must state a non-empty action')
    assert.ok(/\n  target: artifact:a-act\n/.test(goal), 'the target must be the cited artifact, never a path')
    // The plan it states is the same derivation the proposal row uses (same rows
    // in ⇒ same sentence out), and every one of the three lines is non-empty.
    const plan = backend.proposalPlanFor({ evidence: [{ source: 'artifacts', id: 'a-act', at: clock.now - 1_000 + 1 }] })
    assert.ok(goal.includes(`  action: ${plan.action}`), 'the goal must state the action the pack derived')
    assert.ok(goal.includes('  why:    the delta changed: sessions/artifacts=0/1'), `the goal must state the plan's one-line why:\n${goal}`)
    // `buildGoal` is the builder being pinned — the block is not assembled in tick().
    const built = backend.buildGoal('LOCAL DELTA', 'en', clock.now, plan)
    assert.ok(built.includes(backend.goalActionBlock(plan)), 'buildGoal must render goalActionBlock(plan) verbatim')
    assert.ok(built.length <= backend.MAX_GOAL_CHARS)
    // #228: in `auto` nobody wrote the action (there is no judge in this gear), so
    // the block must say the verb is a suggestion and the TARGET is the boundary.
    // Without this the run reads a default sentence as a fixed task list, which is
    // the opposite of what opening the vocabulary was for.
    assert.ok(
      built.includes('the action line is a suggestion: decide yourself what this delta actually needs, and stay on the target above'),
      `the block must mark the action as a suggestion and the target as the boundary:\n${built}`,
    )
  })
  check('buildGoal states the three #228 invariants verbatim and still carries the SILENT sentinel', () => {
    const goal = pure.buildGoal('LOCAL DELTA\n- nothing', 'en', clock.now, pure.proposalPlanFor({ evidence: [] }))
    // The three byte-stable product sentences (spec A2). A gate pins them so a
    // prompt rewrite cannot quietly drop "an action without a message is half a
    // beat" or the no-substitution rule.
    assert.ok(goal.includes('If and only if the delta is worth interrupting: write the 1-3 sentence message AND carry out the action above, using whatever tools fit.'), 'rule 1 drifted')
    assert.ok(goal.includes('You are not limited to a fixed list - do what the action says.'), 'the open-tools clause drifted')
    assert.ok(goal.includes('If you carry out the action you MUST also write the message. SILENT means you did nothing at all: no message and no action.'), 'rule 2 drifted')
    assert.ok(goal.includes('If the action cannot be carried out safely or the target no longer matches what the block describes, do nothing and reply SILENT - do not substitute a different action.'), 'rule 3 drifted')
    // The run's silence detection still keys on the plain token.
    assert.ok(goal.includes(pure.SILENT), 'the goal must still contain the SILENT sentinel')
    assert.ok(/exactly SILENT/.test(goal), 'the reply contract must still say "exactly SILENT"')
    // …and SILENT is tied to taking no ACTION, within one sentence of the word.
    assert.ok(/SILENT[^.]{0,300}(no action|did nothing|nothing was done|nothing at all)/i.test(goal), 'SILENT must mean "no action either", not just "no reply"')
  })
  await checkAsync('observe: the judge prompt NEVER gains the action block (#228 changes auto only)', async () => {
    const { mod, root, bridge } = await mount(
      { completeOnce: () => ({ ok: true, text: '{"interrupt":true,"action":"do a thing","message":"x","evidence":["a-obs2"],"why":"y"}' }) },
      { mode: 'observe' },
    )
    clock.now += 1_000
    await mod.tick(clock.now)
    appendArtifact(root, { id: 'a-obs2', title: 'O', updatedAt: clock.now + 1 })
    clock.now += 1_000
    assert.equal((await mod.tick(clock.now)).status, 'would-dispatch')
    // The prompt STRING, not a call shape: observe is a single-shot completion
    // with no chat surface, so an action block there would be an instruction
    // nobody can carry out (and would leak the intent into a dry run).
    const prompt = bridge.calls[0].args
    const text = `${typeof prompt === 'string' ? prompt : JSON.stringify(prompt)}`
    assert.equal(/WHAT YOU MAY DO|WHAT TO DO/i.test(text), false, 'the observe prompt gained the auto action block')
    assert.equal(/goalActionBlock/.test(text), false)
    // Nothing was dispatched at all, and no proposal row claims an execution.
    assert.deepEqual(bridge.calls.map((c) => c.name), ['completeOnce'])
    assert.equal(readProposalRows(root).length, 1, 'observe still RECORDS the action it would have taken')
    assert.equal(readStateFile(root).lastRunId, '')
  })

  // ── R2. the stale refusal (#228) ──
  check('targetStillExists: main always, ids by fresh rows, garbage refused', () => {
    const facts = {
      sessions: [{ id: 's-1', title: '', at: 1 }],
      artifacts: [{ id: 'a-1', title: '', at: 1 }],
    }
    assert.equal(backend.targetStillExists('main', facts), true, 'the main conversation is not a file — it always exists')
    assert.equal(backend.targetStillExists('artifact:a-1', facts), true)
    assert.equal(backend.targetStillExists('session:s-1', facts), true)
    assert.equal(backend.targetStillExists('artifact:a-gone', facts), false)
    assert.equal(backend.targetStillExists('session:s-gone', facts), false, 'a session id is not looked up in the artifact rows')
    assert.equal(backend.targetStillExists('artifact:s-1', facts), false, 'the source prefix decides which rows are searched')
    assert.equal(backend.targetStillExists('path:/tmp/x', facts), false)
    assert.equal(backend.targetStillExists('', facts), false)
    assert.equal(backend.targetStillExists(null, null), false, 'missing facts must fail CLOSED')
    assert.equal(backend.targetStillExists('main', null), true, 'main needs no facts at all')
  })
  await checkAsync('auto: a retried intent whose artifact vanished ⇒ `stale`, zero extra agentRun, watermarks still consumed', async () => {
    let calls = 0
    const { mod, root, bridge } = await mount({
      agentRun: () => {
        calls += 1
        if (calls === 1) throw new Error('network is down')
        return { ok: true, runId: 'run-2' }
      },
    })
    clock.now += 1_000
    await mod.tick(clock.now) // baseline
    appendArtifact(root, { id: 'a-stale', title: 'Delete me', updatedAt: clock.now + 1 })
    clock.now += 1_000
    assert.equal((await mod.tick(clock.now)).status, 'dispatch-failed', 'the first attempt must fail so a retry is queued')
    // The queued intent is on disk (so the retry re-verifies what was judged).
    const queued = readStateFile(root).pendingDispatch
    assert.equal(queued.attempted, false, 'a failed attempt must be recorded as NOT sent (otherwise the retry is a false duplicate)')
    assert.equal(queued.target, 'artifact:a-stale')
    // …and now the artifact is deleted, exactly as a user emptying a folder would.
    writeFileSync(join(root, 'artifacts', 'index.json'), JSON.stringify({ version: 1, items: [] }))
    clock.now += 1_000
    const res = await mod.tick(clock.now)
    assert.equal(res.status, 'stale', `retry status ${res.status}`)
    assert.equal(calls, 1, 'a stale intent must NOT spend a second agentRun')
    // The decision row: new verdict, same delta identity, a reason, and NO run id.
    const last = readDecisions(root).slice(-1)[0]
    assert.equal(last.verdict, 'stale')
    assert.equal(last.decidedBy, 'rule:stale')
    assert.equal(last.deltaId, queued.id, 'the stale row keeps the deltaId of the intent it refused')
    assert.ok(/a-stale/.test(last.why), `the row must name the target: ${last.why}`)
    assert.equal('runId' in last, false, 'nothing ran, so nothing may be recorded as running')
    const state = readStateFile(root)
    assert.equal(state.lastVerdict, 'stale')
    // Never advanced: nothing was dispatched.
    assert.equal(state.lastDispatchId, '', 'a stale refusal must not advance lastDispatchId')
    assert.equal(state.lastRunId, '', 'a stale refusal must not advance lastRunId')
    // Cleared: the next beat starts from a clean slate (the failed attempt must
    // not leave an intent that every later beat re-checks forever).
    assert.deepEqual(state.pendingDispatch, { id: '', at: 0 }, 'the queued intent must be cleared')
    clock.now += 1_000
    assert.equal((await mod.tick(clock.now)).status, 'silent-no-delta')
    assert.equal(calls, 1)
  })
  await checkAsync('auto: the dispatch-time facts read is a NEW read (the test hook) and production reads readFacts', async () => {
    const { mod, root } = await mount({ agentRun: () => ({ ok: true, runId: 'run-hook' }) })
    clock.now += 1_000
    await mod.tick(clock.now)
    appendArtifact(root, { id: 'a-hook', title: 'Hook', updatedAt: clock.now + 1 })
    // The hook exists and is narrow: it only replaces the DISPATCH-time read, so
    // a gate can make the target vanish between the start-of-beat read and the
    // dispatch without racing anything. (The retry path above proves the same
    // behaviour end-to-end without the hook; this proves the hook itself.)
    assert.equal(typeof mod.__setFactsReaderForTest, 'function')
    // With the hook returning no artifacts the target is gone at dispatch time.
    mod.__setFactsReaderForTest(() => ({ sessions: [], artifacts: [] }))
    try {
      clock.now += 1_000
      assert.equal((await mod.tick(clock.now)).status, 'stale', 'the hook must be the dispatch-time reader')
      assert.equal(readStateFile(root).lastDispatchId, '', 'still not advanced')
    } finally {
      mod.__setFactsReaderForTest(null)
    }
    // Clearing it restores production behaviour byte-for-byte: the same delta
    // (watermarks were consumed by the stale beat) needs a new row to dispatch.
    appendArtifact(root, { id: 'a-hook-2', title: 'Hook 2', updatedAt: clock.now + 1 })
    clock.now += 1_000
    assert.equal((await mod.tick(clock.now)).status, 'dispatched', 'clearing the hook must restore the real readFacts')
    // No hook ⇒ the dispatch-time read is readFacts, byte for byte.
    assert.deepEqual(mod.dispatchFactsFor(root), mod.readFacts(root), 'unset hook ⇒ dispatchFactsFor IS readFacts')
  })

  // ── R3. the run id round-trip (#228) ──
  await checkAsync('the dispatched row records the run id agentRun returned, and state/status report it', async () => {
    const { mod, root, bridge } = await mount({ agentRun: () => ({ ok: true, runId: 'run-xyz' }) })
    clock.now += 1_000
    await mod.tick(clock.now)
    appendArtifact(root, { id: 'a-run', title: 'Run', updatedAt: clock.now + 1 })
    clock.now += 1_000
    assert.equal((await mod.tick(clock.now)).status, 'dispatched')
    const dispatched = readDecisions(root).filter((r) => r.verdict === 'dispatched')
    assert.equal(dispatched.length, 1)
    assert.equal(dispatched[0].runId, 'run-xyz', 'the dispatched row must carry the run id — it is the join key')
    const state = readStateFile(root)
    assert.equal(state.lastRunId, 'run-xyz', 'state.json must remember it alongside lastDispatchId')
    assert.equal(state.lastDispatchId, dispatched[0].deltaId, 'the delta identity is unchanged')
    assert.equal(bridge.tools.get('status')().lastRunId, 'run-xyz', 'status must report it')
  })
  await checkAsync('a host that echoes no runId degrades to an ABSENT key (never an empty string)', async () => {
    const { mod, root } = await mount({ agentRun: () => ({ ok: true }) })
    clock.now += 1_000
    await mod.tick(clock.now)
    appendArtifact(root, { id: 'a-norun', title: 'No run', updatedAt: clock.now + 1 })
    clock.now += 1_000
    assert.equal((await mod.tick(clock.now)).status, 'dispatched')
    const row = readDecisions(root).filter((r) => r.verdict === 'dispatched').slice(-1)[0]
    // decisionEntry's own convention: only non-empty optional values are written.
    assert.equal('runId' in row, false, 'a missing run id must not appear as ""')
    assert.equal(readStateFile(root).lastRunId, '', 'state still normalises to the empty string')
    // And the row's other keys are untouched by the new one.
    for (const [key, value] of Object.entries(row)) {
      if (typeof value === 'string') assert.notEqual(value, '', `the dispatched row has an empty "${key}"`)
    }
  })

  // ══════════════════════════════════════════════════════════════════════════
  // S. #265 multi-bot — pure helpers, discovery/enablement, isolated facts,
  //    state/logs/mutes, per-bot dispatch and per-bot tools.
  // ══════════════════════════════════════════════════════════════════════════

  check('multi-bot helpers: session ids and row ownership map both ways', () => {
    assert.equal(backend.DEFAULT_BOT_ID, 'default')
    assert.equal(backend.mainSessionIdForBot('default'), 'main')
    assert.equal(backend.mainSessionIdForBot('bot-b'), 'main_bot-b')
    assert.equal(backend.botIdFromSessionId('main'), 'default')
    assert.equal(backend.botIdFromSessionId('main_bot-b'), 'bot-b')
    assert.equal(backend.botIdFromSessionId('not-main'), '')
    assert.equal(backend.botIdFromSessionId('main_bad.slash'), '')
    assert.equal(backend.botIdForSessionRow({ botId: 'bot-x', sessionId: 'main' }), 'bot-x')
    assert.equal(backend.botIdForSessionRow({ sessionId: 'main_bot-b' }), 'bot-b')
    assert.equal(backend.botIdForSessionRow({}), 'default')
    assert.equal(backend.botIdForSessionRow(null), 'default')
  })

  check('listBots always declares default and ignores unsafe ids / a corrupt registry', () => {
    const root = track(makeRoot())
    writeBotsFile(root, [
      { id: 'bot-b', name: 'B', defaultModel: { providerId: 'p-b', modelId: 'm-b' } },
      { id: 'bad.id', name: 'bad' },
      { id: '../escape', name: 'bad2' },
      { id: 'bot-b', name: 'dupe' },
    ])
    const bots = backend.listBots(root)
    assert.deepEqual(bots.map((b) => b.id).sort(), ['bot-b', 'default'])
    assert.deepEqual(bots.find((b) => b.id === 'default'), { id: 'default', name: 'Fatiao', defaultModel: null })
    assert.deepEqual(bots.find((b) => b.id === 'bot-b').defaultModel, { providerId: 'p-b', modelId: 'm-b' })
    assert.deepEqual(backend.listBots(track(makeRoot())).map((b) => b.id), ['default'], 'missing registry ⇒ legacy default only')
    writeFileSync(join(root, 'bots', 'bots.json'), '{not json')
    assert.deepEqual(backend.listBots(root).map((b) => b.id), ['default'], 'corrupt registry fails open')
  })

  check('isEnabledForBot reads disabled.json for default and disabled-bots.json for a custom bot', () => {
    const root = track(makeRoot())
    assert.equal(backend.isEnabledForBot(root, 'default'), true, 'no files ⇒ enabled')
    assert.equal(backend.isEnabledForBot(root, 'bot-b'), true)
    writeDisabled(root, ['proactive'])
    assert.equal(backend.isEnabledForBot(root, 'default'), false)
    assert.equal(backend.isEnabledForBot(root, 'bot-b'), true, 'disabled.json only scopes default')
    writeDisabled(root, [])
    writeDisabledBots(root, { proactive: ['bot-b'] })
    assert.equal(backend.isEnabledForBot(root, 'default'), true)
    assert.equal(backend.isEnabledForBot(root, 'bot-b'), false)
  })

  await checkAsync('two bots: facts, dispatch sessions, state/logs and mutes are strictly isolated', async () => {
    const mod = await freshBackend()
    const root = track(makeRoot())
    writeBotsFile(root, [
      { id: 'default', name: 'Fatiao', defaultModel: null },
      { id: 'bot-b', name: 'Bot B', defaultModel: { providerId: 'custom-b', modelId: 'm-b' } },
    ])
    // Sessions: one per bot plus a draft that must never be watched.
    writeFileSync(join(root, 'sessions', 'index.json'), JSON.stringify({
      version: 1,
      items: [
        { sessionId: 's-default', title: 'Default chat', createdAt: clock.now - 60_000 },
        { sessionId: 'main_bot-b', title: 'Bot B chat', botId: 'bot-b', createdAt: clock.now - 60_000 },
        { sessionId: 's-draft', title: 'Draft chat', botId: 'bot-b', draft: true, createdAt: clock.now - 50_000 },
      ],
    }))
    // Artifacts: modern library (one per bot + a draft-owned one) and a legacy
    // artifacts/index.json entry (the default bot must still see it).
    writeLibrary(root, [
      { id: 'a-default', title: 'Default deck', sessionId: 's-default', updatedAt: clock.now - 60_000 },
      { id: 'a-bot-b', title: 'Bot B deck', botId: 'bot-b', updatedAt: clock.now - 60_000 },
      { id: 'a-draft', title: 'Draft deck', botId: 'bot-b', sessionId: 's-draft', updatedAt: clock.now - 59_000 },
    ])
    writeFileSync(join(root, 'artifacts', 'index.json'), JSON.stringify({
      version: 1,
      items: [{ id: 'a-legacy', title: 'Legacy deck', updatedAt: clock.now - 60_000 }],
    }))

    const factsDefault = mod.readFacts(root, mod.defaultPackConfig(), 'default')
    const factsBot = mod.readFacts(root, mod.defaultPackConfig(), 'bot-b')
    assert.deepEqual(factsDefault.sessions.map((s) => s.id), ['s-default'])
    assert.deepEqual(factsDefault.artifacts.map((a) => a.id).sort(), ['a-default', 'a-legacy'])
    assert.deepEqual(factsBot.sessions.map((s) => s.id), ['main_bot-b'], 'draft:true is not a fact')
    assert.deepEqual(factsBot.artifacts.map((a) => a.id), ['a-bot-b'], 'the draft artifact is excluded with its session')

    const bridge = makeBridge({ dataRoot: root })
    mod.register(bridge)
    bridge.services.get('setDataRoot')({ root })

    // Baseline both bots. Two bots ⇒ the wrapper reports both.
    clock.now += 1_000
    const baseline = await mod.tick(clock.now)
    assert.equal(baseline.status, 'baseline')
    assert.deepEqual(Object.keys(baseline.bots).sort(), ['bot-b', 'default'])
    assert.equal(readStateFile(root).lastVerdict, 'baseline', 'default keeps the legacy state path')
    assert.equal(readJsonFile(botStateFilePath(root, 'bot-b'), null).lastVerdict, 'baseline', 'bot-b is isolated')

    // New rows for BOTH bots: each dispatches into its OWN main conversation.
    appendSession(root, { sessionId: 's-default-new', title: 'Default news', createdAt: clock.now + 1 })
    appendArtifact(root, { id: 'a-default-new', title: 'Default news deck', sessionId: 's-default-new', updatedAt: clock.now + 2 })
    const lib = readJsonFile(join(root, 'library', 'index.json'), { items: [] })
    lib.items.push({ id: 'a-bot-b-new', title: 'Bot B news deck', botId: 'bot-b', updatedAt: clock.now + 3 })
    writeFileSync(join(root, 'library', 'index.json'), JSON.stringify(lib))
    const sessionIdx = readJsonFile(join(root, 'sessions', 'index.json'), { items: [] })
    sessionIdx.items.push({ sessionId: 'main_bot-b-x', title: 'Bot B news', botId: 'bot-b', createdAt: clock.now + 4 })
    writeFileSync(join(root, 'sessions', 'index.json'), JSON.stringify(sessionIdx))
    clock.now += 1_000
    const res = await mod.tick(clock.now)
    assert.equal(res.status, 'dispatched')
    assert.deepEqual(res.bots, { default: { status: 'dispatched' }, 'bot-b': { status: 'dispatched' } })

    const runs = bridge.calls.filter((c) => c.name === 'agentRun')
    assert.equal(runs.length, 2, `one run per bot (${runs.length})`)
    const runDefault = runs.find((c) => c.args.botId === 'default')
    const runBot = runs.find((c) => c.args.botId === 'bot-b')
    assert.ok(runDefault && runBot)
    assert.equal(runDefault.args.sessionId, 'main')
    assert.equal(runBot.args.sessionId, 'main_bot-b')
    assert.equal(runDefault.args.hiddenUserTurn, true)
    assert.equal(runBot.args.hiddenUserTurn, true)
    assert.ok(runDefault.args.goal.includes('Default news'), 'default sees its own session')
    assert.ok(!runDefault.args.goal.includes('Bot B news'), 'default never sees bot-b rows')
    assert.ok(runBot.args.goal.includes('Bot B news'), 'bot-b sees its own session')
    assert.ok(!runBot.args.goal.includes('Default news'), 'bot-b never sees default rows')

    // Model resolution: bot-b has its own defaultModel; default uses settings.json.
    const defaultDispatched = readDecisions(root).filter((r) => r.verdict === 'dispatched').slice(-1)[0]
    const botDispatched = readFileSync(botDecisionsFilePath(root, 'bot-b'), 'utf-8')
      .split('\n').filter(Boolean).map(JSON.parse).filter((r) => r.verdict === 'dispatched').slice(-1)[0]
    assert.equal(defaultDispatched.decidedBy, 'model:custom-x/m-9')
    assert.equal(botDispatched.decidedBy, 'model:custom-b/m-b')

    // Mutes are per-bot state, not shared.
    bridge.tools.get('mute')({ key: 'artifact:a-default-new' }, { sessionId: 'main' })
    assert.equal(readStateFile(root).muted.length, 1)
    assert.equal(readJsonFile(botStateFilePath(root, 'bot-b'), null).muted.length, 0, 'default mute does not leak')
    bridge.tools.get('mute')({ key: 'artifact:a-bot-b-new' }, { sessionId: 'main_bot-b' })
    assert.equal(readJsonFile(botStateFilePath(root, 'bot-b'), null).muted.length, 1)
    assert.equal(readStateFile(root).muted.length, 1, 'bot-b mute does not leak')

    // Tools resolve the bot from ctx.sessionId and read that bot's state.
    const statusBot = bridge.tools.get('status')({}, { sessionId: 'main_bot-b' })
    assert.equal(statusBot.botId, 'bot-b')
    assert.equal(statusBot.muted[0].key, 'artifact:a-bot-b-new')
    const statusDefault = bridge.tools.get('status')({}, { sessionId: 'main' })
    assert.equal(statusDefault.botId, 'default')
    assert.equal(statusDefault.muted[0].key, 'artifact:a-default-new')
    const unmuted = bridge.tools.get('unmute')({ key: 'artifact:a-bot-b-new' }, { sessionId: 'main_bot-b' })
    assert.equal(unmuted.removed, true)
    assert.equal(readStateFile(root).muted.length, 1, 'unmute on bot-b leaves default untouched')
  })

  await checkAsync('per-bot enablement: each side can silence the pack without silencing the other', async () => {
    // default OFF, bot-b ON ⇒ only bot-b ticks.
    const modA = await freshBackend()
    const rootA = track(makeMultiBotRoot())
    writeDisabled(rootA, ['proactive'])
    writeDisabledBots(rootA, {})
    const bridgeA = makeBridge({ dataRoot: rootA })
    modA.register(bridgeA)
    bridgeA.services.get('setDataRoot')({ root: rootA })
    clock.now += 1_000
    const a = await modA.tick(clock.now)
    assert.equal(a.bots.default, undefined, 'a disabled default bot is not ticked')
    assert.equal(a.bots['bot-b'].status, 'baseline')
    assert.equal(existsSync(stateFilePath(rootA)), false, 'default state was never written')
    assert.equal(readJsonFile(botStateFilePath(rootA, 'bot-b'), null).initialized, true)

    // bot-b OFF, default ON ⇒ only default ticks.
    const modB = await freshBackend()
    const rootB = track(makeMultiBotRoot())
    writeDisabled(rootB, [])
    writeDisabledBots(rootB, { proactive: ['bot-b'] })
    const bridgeB = makeBridge({ dataRoot: rootB })
    modB.register(bridgeB)
    bridgeB.services.get('setDataRoot')({ root: rootB })
    clock.now += 1_000
    const b = await modB.tick(clock.now)
    assert.deepEqual(Object.keys(b.bots), ['default'])
    assert.equal(readStateFile(rootB).initialized, true)
    assert.equal(existsSync(botStateFilePath(rootB, 'bot-b')), false, 'bot-b state was never written')

    // NO bot enabled ⇒ one silent verdict, no state files at all.
    const modC = await freshBackend()
    const rootC = track(makeMultiBotRoot())
    writeDisabled(rootC, ['proactive'])
    writeDisabledBots(rootC, { proactive: ['bot-b'] })
    const bridgeC = makeBridge({ dataRoot: rootC })
    modC.register(bridgeC)
    bridgeC.services.get('setDataRoot')({ root: rootC })
    const c = await modC.tick(clock.now)
    assert.deepEqual(c, { status: 'silent-no-delta', bots: {} })
    assert.equal(bridgeC.calls.length, 0)
  })

  await checkAsync('opts.botId ticks exactly ONE bot (no enumeration)', async () => {
    const mod = await freshBackend()
    const root = track(makeMultiBotRoot())
    const bridge = makeBridge({ dataRoot: root })
    mod.register(bridge)
    bridge.services.get('setDataRoot')({ root })
    clock.now += 1_000
    const res = await mod.tick(clock.now, { botId: 'bot-b' })
    assert.equal(res.status, 'baseline')
    assert.equal(res.bots, undefined, 'a targeted tick is a single-bot result')
    assert.equal(readJsonFile(botStateFilePath(root, 'bot-b'), null).initialized, true)
    assert.equal(existsSync(stateFilePath(root)), false, 'default was not ticked')
  })

  check('buildGoal now demands SIX capitals and forbids the sibling sentinels', () => {
    const goal = pure.buildGoal('LOCAL DELTA', 'en', clock.now)
    assert.ok(goal.includes('six capital letters'), 'the sentinel length must be stated correctly')
    assert.ok(!goal.includes('five capital letters'))
    for (const forbidden of ['SILENCE', 'silence', 'silent', 'quotes', 'markdown wrappers']) {
      assert.ok(goal.includes(forbidden), `the goal must explicitly warn against ${forbidden}`)
    }
    // The pinned #228 sentences survived the rewrite.
    assert.ok(goal.includes('exactly SILENT'))
    assert.ok(goal.includes(pure.SILENT))
  })
}

main()
  .catch((err) => {
    failed += 1
    fails.push(`harness: ${err instanceof Error ? err.stack ?? err.message : String(err)}`)
  })
  .finally(() => {
    restoreClock()
    for (const root of roots) rmSync(root, { recursive: true, force: true })
    if (fails.length > 0) {
      console.error('\nFAILURES:')
      for (const line of fails) console.error(`  ✗ ${line}`)
    }
    console.log(`\n${passed} passed, ${failed} failed`)
    process.exitCode = failed === 0 ? 0 : 1
  })
