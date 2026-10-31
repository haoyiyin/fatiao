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
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  // #192: the artifact index lives under library/ now (post-migration path).
  mkdirSync(join(root, 'library'), { recursive: true })
  mkdirSync(join(root, 'logs'), { recursive: true })
  writeFileSync(join(root, 'sessions', 'index.json'), JSON.stringify({ version: 1, items: [{ sessionId: 's-old', title: 'Old chat', createdAt: clock.now - 60_000 }], deleted: [] }))
  writeFileSync(join(root, 'library', 'index.json'), JSON.stringify({ version: 1, items: [] }))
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
  // #192: library/index.json is the post-migration artifact index path.
  const file = join(root, 'library', 'index.json')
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
    const dataDir = dirname(stateFilePath(root))
    rmSync(decisionsFilePath(root), { force: true })
    chmodSync(dataDir, 0o500) // cannot create the file any more
    try {
      clock.now += 1_000
      const report = await liveIntervals().slice(-1)[0].fn()
      assert.equal(report.status, 'silent-no-delta')
      assert.equal(existsSync(decisionsFilePath(root)), false)
      assert.equal(bridge.calls.length, 0)
    } finally {
      chmodSync(dataDir, 0o700)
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
  check('tools.json declares exactly the status native tool the backend registers', () => {
    const tools = JSON.parse(readFileSync(join(HERE, 'tools.json'), 'utf-8')).tools
    assert.deepEqual(tools.map((t) => t.name), ['status'])
    assert.equal(tools[0].kind, 'native')
    assert.equal(tools[0].parameters.type, 'object')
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
