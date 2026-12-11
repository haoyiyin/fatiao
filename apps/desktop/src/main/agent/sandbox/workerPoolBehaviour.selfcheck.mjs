#!/usr/bin/env node
/**
 * workerPoolBehaviour.selfcheck.mjs — REAL child processes through the real pool.
 *
 * The reported failure (WeChat 处理失败,请稍后重试(cancelled)): the pool is keyed
 * by sessionId, an identity change REPLACED the entry in that slot, and the
 * replaced worker's late onExit handler looked the sessionId up and killed the
 * worker that REPLACED it — settling the fresh run as cancelled.
 *
 * This lock spawns a minimal stand-in worker (JSONL protocol) via the seam
 * FATIAO_SANDBOX_WORKER_SCRIPT and exercises the exported pool API end-to-end:
 *   1. cold run completes; the next run reuses the same worker.
 *   2. identity change: OLD worker disposed, NEW worker serves the run.
 *   3. the OLD worker dying LATE (after the replacement is in the slot) must not
 *      kill the new one — sandbox.dispose.skipped is recorded, not dispose.
 *   4. a warmup with a third identity must not dispose an in-use worker.
 *   5. idle timers retire the slot owner; the slot-ownership guard (defence in
 *      depth — every replacement clears the timer) is locked at source level.
 *   6. disposeAll defers an in-use entry; it is retired right after that run.
 *  10. cold-spawn lost wakeup: the worker's one-shot boot 'ready' can land
 *      while the host still awaits async pre-run setup (buildWorkerOAuthBridge,
 *      the OAuth /models fetches). runOnEntry must start the run off the
 *      recorded flag instead of deadlocking — the exact "正在连接模型…" hang.
 *
 * Run: node --import tsx apps/desktop/src/main/agent/sandbox/workerPoolBehaviour.selfcheck.mjs
 * (the runner's plain-node retry also works; production never sets the seams)
 */
import { registerHooks } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, resolve, join } from 'node:path'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '../../../../../..')
// Fixture dirs + test-only seams. The seams are read at module load inside
// workerHost.ts, so they must be set before the import below.
const FIXTURE = mkdtempSync(join(tmpdir(), 'fatiao-pool-behaviour-'))
const DATA_ROOT = join(FIXTURE, 'dataRoot')
const STANDIN = join(FIXTURE, 'standin-worker.cjs')
const KOFFI_STUB = join(FIXTURE, 'koffi-stub.mjs')
mkdirSync(DATA_ROOT, { recursive: true })
for (const skill of ['skill-a', 'skill-b']) mkdirSync(join(DATA_ROOT, skill), { recursive: true })
const TRIGGER = join(FIXTURE, 'trigger')

writeFileSync(
  STANDIN,
  `// Minimal agentWorker stand-in: JSONL protocol, real process.
const fs = require('fs')
const path = require('path')
const readline = require('readline')
// A killed worker lingers before its exit event lands — this is the delayed
// death race the pool fix must survive (late onExit of a REPLACED entry).
process.on('SIGTERM', () => { setTimeout(() => process.exit(0), 600) })
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const done = () => send({ type: 'event', event: { kind: 'done' } })
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  let m
  try { m = JSON.parse(line) } catch { return }
  if (!m || typeof m.type !== 'string') return
  if (m.type === 'start') {
    const goal = String(m.goal || '')
    send({ type: 'queueUpdate', steering: ['started:' + goal], followUp: [] })
    if (goal.startsWith('done:')) {
      const ms = Number(goal.slice(5)) || 0
      setTimeout(done, ms)
    } else if (goal.startsWith('wait-file:')) {
      const p = goal.slice('wait-file:'.length)
      const t = setInterval(() => { if (fs.existsSync(p)) { clearInterval(t); done() } }, 30)
    }
    // anything else ('park'): stay alive until killed.
  } else if (m.type === 'abort') {
    send({ type: 'event', event: { kind: 'cancelled' } })
  } else if (m.type === 'clearQueue') {
    send({ type: 'clearQueue_ack', requestId: m.requestId, ok: true, steering: [], followUp: [] })
  } else if (m.requestId) {
    send({ type: 'followUp_ack', requestId: m.requestId, ok: true })
  }
})
if (fs.existsSync(path.join(__dirname, 'die-before-ready'))) { process.exit(3) }
// Warmup-budget controls (test-only): a delayed boot, or a worker that never
// boots. Absent files → immediate ready, identical to before.
const neverReady = path.join(__dirname, 'never-ready')
const delayFile = path.join(__dirname, 'ready-delay-ms')
const readyDelay = fs.existsSync(delayFile) ? Number(fs.readFileSync(delayFile, 'utf8')) : 0
if (!fs.existsSync(neverReady)) {
  if (Number.isFinite(readyDelay) && readyDelay > 0) setTimeout(() => send({ type: 'ready' }), readyDelay)
  else send({ type: 'ready' })
}
`,
)
writeFileSync(
  KOFFI_STUB,
  'const stub = new Proxy(function () {}, { get: () => function () { return {} }, apply: () => ({}) })\nexport default stub\n',
)
process.env['FATIAO_SANDBOX_WORKER_SCRIPT'] = STANDIN
process.env['FATIAO_SANDBOX_POOL_IDLE_MS'] = '400'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier === 'koffi' || context.parentURL?.includes('/node_modules/koffi/')) &&
      specifier !== KOFFI_STUB
    ) {
      return { url: pathToFileURL(KOFFI_STUB).href, shortCircuit: true }
    }
    if (specifier === '@fatiao/shared') {
      return nextResolve(pathToFileURL(join(REPO, 'packages/shared/src/index.ts')).href, context)
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier) &&
      !context.parentURL?.includes('/node_modules/')
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    if (specifier === 'electron') {
      return { url: pathToFileURL(join(HERE, '_electronStub.mjs')).href, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})

let failed = 0
function check(name, fn) {
  try {
    fn()
    console.log(`ok - ${name}`)
  } catch (e) {
    failed++
    console.log(`FAIL - ${name}: ${e instanceof Error ? e.message : String(e)}`)
  }
}
const delay = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(cond, ms, what) {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`)
    await delay(20)
  }
}

if (process.platform === 'win32') {
  // The win32 spawn path goes through the restricted-token helper which the
  // plain-node selfcheck cannot stub faithfully. Pool logic is platform-neutral;
  // the seam is proven on POSIX. Honest skip, not a silent pass.
  console.log('SKIP - workerPoolBehaviour (win32 restricted-token spawn not exercised offline)')
  rmSync(FIXTURE, { recursive: true, force: true })
  process.exit(0)
}

const host = await import('./workerHost.ts')
const sessionStore = await import('../../session/store.ts')
const settingsStore = await import('../../settings/store.ts')
sessionStore.setSessionsDataRoot(DATA_ROOT)
settingsStore.setSettingsDataRoot(DATA_ROOT)
// The run's start payload resolves every bridged tool's schema from the host
// registry; a bare process has none registered. Register the same set the app
// does (core + skill + plugin + artifact.import) before driving the pool: a
// missing schema aborts the start payload.
const { registerCoreTools } = await import('../../tools/adapters.ts')
const { registerArtifactImportTools } = await import('../../tools/artifactImportTools.ts')
registerCoreTools(() => null)
registerArtifactImportTools()

const SKILL_A = join(DATA_ROOT, 'skill-a')
const SKILL_B = join(DATA_ROOT, 'skill-b')

const diag = () => {
  try {
    return readFileSync(join(DATA_ROOT, 'logs', 'agent-diag.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
  } catch {
    return []
  }
}
const spawnPids = () =>
  diag().filter((r) => r.phase === 'sandbox.spawn' && r.ok === true && typeof r.pid === 'number').map((r) => r.pid)

// Renderer sink — queueUpdate arrives the moment a run starts on a worker, so
// tests can wait for "the run is live on worker X" instead of sleeping.
const sink = []
host.setSandboxEventSink((e) => sink.push(e))
const started = (goal) => sink.some((e) => Array.isArray(e.steering) && e.steering.includes(`started:${goal}`))
const startedOn = (sessionId, goal) =>
  sink.some((e) => e.sessionId === sessionId && Array.isArray(e.steering) && e.steering.includes(`started:${goal}`))
// sandbox.spawn records carry sessionId since the adversarial pass, so a test
// can map sessionId -> its live worker pid deterministically.
const pidFor = (sessionId) =>
  diag()
    .filter((r) => r.phase === 'sandbox.spawn' && r.sessionId === sessionId && typeof r.pid === 'number')
    .at(-1)?.pid

let seq = 0
function startRun(sessionId, goal, skillPaths) {
  const ac = new AbortController()
  const events = []
  const p = host.runSandboxedWorker(goal, {
    sessionId,
    runId: `poolrun_${++seq}`,
    signal: ac.signal,
    onEvent: (e) => events.push(e),
    dataRoot: DATA_ROOT,
    skillPaths,
  })
  return { p, ac, events }
}

try {
  // ── 1. cold run settles; the next run reuses the same worker ──────────────
  {
    const d0 = diag().length
    const r1 = await startRun('pool_s1', 'done:40', [SKILL_A]).p
    const r2 = await startRun('pool_s1', 'done:40', [SKILL_A]).p
    const slice = diag().slice(d0)
    check('run 1: a cold run completes normally', () => assert.equal(r1.ok, true))
    check('run 1: a same-identity run reuses the pooled worker (no respawn)', () => {
      assert.equal(r2.ok, true)
      assert.equal(slice.filter((r) => r.phase === 'sandbox.spawn').length, 1)
      assert.ok(slice.some((r) => r.phase === 'sandbox.reuse'))
    })
    check('seam: FATIAO_SANDBOX_WORKER_SCRIPT is honoured; unset still resolves agentWorker.js', () => {
      const src = readFileSync(join(HERE, 'workerHost.ts'), 'utf8')
      assert.ok(
        /if \(override && existsSync\(override\)\) return override\s*\n\s*return resolveWorkerScriptPath\('agentWorker\.js'\)/.test(src),
        'worker-path seam must fall back to resolveWorkerScriptPath(agentWorker.js)',
      )
      assert.ok(
        diag().some((r) => r.phase === 'sandbox.workerPath' && r.ok === true && r.path === STANDIN),
        'the pool must have resolved the stand-in worker script (seam honoured)',
      )
    })
  }

  // ── 2+3. identity change replaces the worker; its DELAYED death is skipped ─
  {
    const d0 = diag().length
    const runA = startRun('pool_s23', 'park', [SKILL_A])
    await waitFor(() => started('park'), 5000, 'parked run live on worker')
    const oldPid = spawnPids().at(-1)
    // Different identity (skill set) is exactly what onboarding's
    // 复用全局技能 flip does → replacement path.
    const runB = startRun('pool_s23', 'done:1400', [SKILL_B])
    const rb = await runB.p
    const ra = await runA.p
    // Grace period for the old worker's delayed exit record; the check below is
    // the assertion (a timeout here must still let every named check run).
    await waitFor(() => diag().slice(d0).some((r) => r.phase === 'sandbox.dispose.skipped'), 3000, 'late-exit skip record').catch(() => {})
    const slice = diag().slice(d0)
    const newPid = spawnPids().at(-1)
    check('identity change: the OLD worker is disposed on the identity-change path', () => {
      const rec = slice.find((r) => r.phase === 'sandbox.dispose' && r.sessionId === 'pool_s23')
      assert.ok(rec, 'sandbox.dispose missing')
      assert.equal(rec.pid, oldPid)
      assert.equal(rec.reason, 'identity-change')
    })
    check('identity change: the run on the NEW worker is NOT settled as cancelled', () => {
      assert.equal(rb.ok, true, `new run settled ${JSON.stringify(rb)}`)
      assert.notEqual(newPid, oldPid, 'a fresh worker must serve the new identity')
    })
    check('identity change: the replaced run settles cancelled (expected)', () => {
      assert.equal(ra.ok, false)
      assert.equal(ra.message, 'cancelled')
    })
    check('identity change: the OLD worker dying late is SKIPPED, never the new one (sandbox.dispose.skipped)', () => {
      const skipped = slice.find((r) => r.phase === 'sandbox.dispose.skipped' && r.sessionId === 'pool_s23')
      assert.ok(skipped, 'sandbox.dispose.skipped missing — the late onExit killed the replacement')
      assert.equal(skipped.reason, 'child-exit')
      assert.equal(skipped.ownedPid, oldPid)
      assert.equal(skipped.currentPid, newPid)
      const killedReplacement = slice.some((r) => r.phase === 'sandbox.dispose' && r.pid === newPid)
      assert.equal(killedReplacement, false, 'the replacement worker was disposed by the old entry')
    })
  }

  // ── 4. a warmup with a third identity cannot dispose the in-use worker ────
  {
    const d0 = diag().length
    const runA = startRun('pool_s4', 'park', [SKILL_A])
    await waitFor(() => started('park'), 5000, 'parked run live on worker')
    const pid = spawnPids().at(-1)
    const warm = await host.warmupPool({
      sessionId: 'pool_s4',
      dataRoot: DATA_ROOT,
      kbs: [{ id: 'kb-third', name: 'Third' }], // identity Y != run identity X
    })
    const slice = diag().slice(d0)
    check('warmup: a third-identity warmup never disposes the in-use worker', () => {
      assert.equal(warm.child.pid, pid, 'warmup must return/befriend the in-use entry, not replace it')
      assert.equal(slice.some((r) => r.phase === 'sandbox.dispose' && r.sessionId === 'pool_s4'), false)
    })
    runA.ac.abort()
    const ra = await runA.p
    check('warmup: the held run settles by its own abort, not by the warmup', () => {
      assert.equal(ra.ok, false)
      assert.equal(ra.message, 'cancelled')
    })
  }

  // ── 5. idle timers retire the slot owner; the slot-ownership guard is locked
  //       at source level because every replacement path (disposeEntry) clears
  //       the timer, so a stale timer can only exist if a future path overwrites
  //       the slot WITHOUT disposal (the win32 warmup race does not exist on
  //       POSIX — spawnFreshWorker has no await before pool.set there). ─────
  {
    const r1 = await startRun('pool_s5', 'done:30', [SKILL_A]).p
    const idlePid = spawnPids().at(-1)
    check('idle timer: an idle worker is retired by its own timer (run 1 settles)', () => assert.equal(r1.ok, true))
    await delay(700) // POOL_IDLE_MS = 400 in this selfcheck
    const r2 = await startRun('pool_s5', 'done:30', [SKILL_A]).p
    check('idle timer: the slot owner is disposed by the timer (next run respawns)', () => {
      assert.equal(r2.ok, true)
      assert.notEqual(spawnPids().at(-1), idlePid, 'idle worker was not retired — timer never fired')
    })
    check('idle timer: every idle-timer dispose is guarded by slot ownership (mutation: drop the guard)', () => {
      const src = readFileSync(join(HERE, 'workerHost.ts'), 'utf8')
      const disposals = (src.match(/disposeEntry\(sessionId, true, 'idle-timeout'\)/g) || []).length
      const guarded = (src.match(/if \(workerPool\.get\(sessionId\) === entry\) disposeEntry\(sessionId, true, 'idle-timeout'\)/g) || []).length
      assert.ok(disposals >= 2, `expected both idle-timer disposals, found ${disposals}`)
      assert.equal(guarded, disposals, `${disposals} idle-timer dispose(s) but only ${guarded} guarded by slot ownership`)
      assert.equal(
        (src.match(/setTimeout\(\(\) => \{\s*\n\s*disposeEntry\(sessionId/g) || []).length,
        0,
        'unguarded idle-timer dispose present',
      )
    })
  }

  // ── 6. disposeAll defers an in-use entry; it retires after the run settles ─
  {
    const d0 = diag().length
    let settled = null
    const runA = startRun('pool_s6', `wait-file:${TRIGGER}`, [SKILL_A])
    runA.p.then((r) => { settled = r })
    await waitFor(() => started(`wait-file:${TRIGGER}`), 5000, 'wait-file run live on worker')
    const pid = spawnPids().at(-1)
    host.disposeAll('selfcheck-settings-change')
    await delay(150)
    check('settings flush: an in-use worker is DEFERRED, not killed mid-run', () => {
      assert.equal(settled, null, 'run settled during disposeAll — the in-use worker was killed')
      const rec = diag().slice(d0).find((r) => r.phase === 'sandbox.flush.deferred' && r.sessionId === 'pool_s6')
      assert.ok(rec, 'sandbox.flush.deferred missing')
      assert.equal(rec.pid, pid)
      assert.equal(rec.reason, 'selfcheck-settings-change')
    })
    writeFileSync(TRIGGER, 'go')
    const ra = await runA.p
    check('settings flush: the deferred run finishes normally', () => assert.equal(ra.ok, true))
    const r2 = await startRun('pool_s6', 'done:30', [SKILL_A]).p
    check('settings flush: the worker is retired after settle (next run respawns)', () => {
      assert.equal(r2.ok, true)
      assert.notEqual(spawnPids().at(-1), pid, 'pool reused a worker booted under the old setting')
    })
  }
  // ── 7. concurrency: two live runs + a spawning warmup + a firing idle timer ─
  // Nothing may dispose a worker whose entry differs from the caller's. Two
  // runs are live while another warmup spawns (LRU bookkeeping) and an idle
  // timer fires for a THIRD session; every disposal must target its own entry.
  {
    const d0 = diag().length
    const runA = startRun('pool_c1', 'park', [SKILL_A])
    const runB = startRun('pool_c2', 'park', [SKILL_A])
    let settledA = null
    let settledB = null
    runA.p.then((r) => { settledA = r })
    runB.p.then((r) => { settledB = r })
    await waitFor(() => startedOn('pool_c1', 'park') && startedOn('pool_c2', 'park'), 8000, 'both runs live')
    const pidA = pidFor('pool_c1')
    const pidB = pidFor('pool_c2')
    // Third-identity warmup spawns against a pool holding two in-use entries.
    await host.warmupPool({ sessionId: 'pool_c3', dataRoot: DATA_ROOT, kbs: [{ id: 'kb-c3', name: 'C3' }] })
    // A short-lived run leaves an idle entry at the LRU front; its 400ms idle
    // timer fires inside the window while c1/c2 are still live.
    const quick = await startRun('pool_c4', 'done:30', [SKILL_A]).p
    const pidC4 = pidFor('pool_c4')
    // A warmup on an in-use session with a different identity must befriend the
    // live worker, never replace it.
    const warmLive = await host.warmupPool({ sessionId: 'pool_c1', dataRoot: DATA_ROOT, kbs: [{ id: 'kb-other', name: 'Other' }] })
    await delay(700)
    const fuA = await host.sandboxFollowUp('pool_c1', 'ping')
    const fuB = await host.sandboxFollowUp('pool_c2', 'ping')
    const slice = diag().slice(d0)
    check('concurrency: two live runs survive a spawning warmup + a firing idle timer (no cross-entry dispose)', () => {
      assert.equal(settledA, null, 'run c1 was settled by a concurrent pool operation')
      assert.equal(settledB, null, 'run c2 was settled by a concurrent pool operation')
      assert.equal(
        slice.some((r) => r.phase === 'sandbox.dispose' && (r.sessionId === 'pool_c1' || r.sessionId === 'pool_c2')),
        false,
        'a run worker was disposed by a concurrent pool operation',
      )
      assert.equal(fuA.ok, true, 'c1 worker is no longer serving')
      assert.equal(fuB.ok, true, 'c2 worker is no longer serving')
    })
    check('concurrency: the idle timer retired its OWN entry only', () => {
      assert.equal(quick.ok, true)
    })
    check('concurrency: a warmup on a live session returns the live entry and disposes nothing', () => {
      assert.equal(warmLive.child.pid, pidA, 'the warmup replaced the live entry')
      assert.equal(slice.some((r) => r.phase === 'sandbox.dispose' && r.sessionId === 'pool_c1'), false)
    })
    check('concurrency: every recorded skip named its own entry (ownedPid !== currentPid)', () => {
      for (const r of diag().filter((x) => x.phase === 'sandbox.dispose.skipped')) {
        assert.notEqual(r.ownedPid, r.currentPid, 'a skip was recorded for the entry that currently owns the slot')
      }
    })
    check('concurrency: live pids never changed under the runs (no silent respawn)', () => {
      assert.equal(pidFor('pool_c1'), pidA)
      assert.equal(pidFor('pool_c2'), pidB)
    })
    // An idle disposal is not diag-logged (only in-flight ones are) — prove the
    // 400ms timer fired by showing the next c4 run had to respawn.
    const r4b = await startRun('pool_c4', 'done:30', [SKILL_A]).p
    check('concurrency: the idle timer retired its OWN entry (next c4 run respawns, timed-out worker is gone)', () => {
      assert.equal(r4b.ok, true)
      assert.notEqual(pidFor('pool_c4'), pidC4, 'the idle c4 worker survived its own timer')
    })
    runA.ac.abort()
    runB.ac.abort()
    const [ra, rb] = await Promise.all([runA.p, runB.p])
    check('concurrency: both runs settle by their own abort, not by a pool teardown', () => {
      assert.equal(ra.ok, false)
      assert.equal(ra.message, 'cancelled')
      assert.equal(rb.ok, false)
      assert.equal(rb.message, 'cancelled')
    })
  }

  // ── 8. fix (f): a worker that dies before 'ready' settles the run and must
  //      not crash the host through an unhandled rejection from `entry.ready`
  //      (the run path attaches no consumer to it; warmupPool may not have
  //      attached yet). Without the no-op consumer Node throws and this whole
  //      process dies — this check never even runs. ───────────────────────────
  {
    writeFileSync(join(FIXTURE, 'die-before-ready'), '1')
    let r = null
    try {
      r = await startRun('pool_f', 'done:30', [SKILL_A]).p
    } finally {
      rmSync(join(FIXTURE, 'die-before-ready'), { force: true })
    }
    check('pre-ready death: the run settles as error and the host survives (ready promise has a no-op consumer)', () => {
      assert.ok(r, 'the run promise never settled')
      assert.equal(r.ok, false)
      assert.ok(typeof r.message === 'string' && r.message.length > 0, 'no error message for the caller')
    })
  }

  // ── 9. warmup ready budget: adaptive (pure fn) + late is not a failure ─────
  //      Real-machine evidence: a 1-vCPU box booted the worker at 18.3s, past
  //      the old hardcoded 15s, so every warmup logged "ready timed out" even
  //      though the worker was healthy and reused. The soft budget is now
  //      adaptive, exceeding it logs a distinct `late` line, and only the hard
  //      ceiling fails (E_AGENT_WORKER_NOT_READY). ─────────────────────────────
  {
    check('budget (pure): default floor is 15s soft / 120s hard', () => {
      assert.deepEqual(host.computeWarmupBudget(0, undefined), { softMs: 15000, hardMs: 120000 })
      assert.deepEqual(host.computeWarmupBudget(null, undefined), { softMs: 15000, hardMs: 120000 })
    })
    check('budget (pure): a 18.3s boot derives 54900 soft (the real-machine case)', () => {
      assert.deepEqual(host.computeWarmupBudget(18300, undefined), { softMs: 54900, hardMs: 120000 })
    })
    check('budget (pure): a 100s boot derives 300000 soft and hard >= soft', () => {
      const b = host.computeWarmupBudget(100000, undefined)
      assert.equal(b.softMs, 300000)
      assert.equal(b.hardMs, 300000)
      assert.ok(b.hardMs >= b.softMs)
    })
    check('budget (pure): env override N pins soft == hard == N', () => {
      assert.deepEqual(host.computeWarmupBudget(0, '100'), { softMs: 100, hardMs: 100 })
      assert.deepEqual(host.computeWarmupBudget(999999, 5000), { softMs: 5000, hardMs: 5000 })
      // non-integer / non-positive / empty values are ignored, not crash-prone
      assert.deepEqual(host.computeWarmupBudget(0, '0'), { softMs: 15000, hardMs: 120000 })
      assert.deepEqual(host.computeWarmupBudget(0, ''), { softMs: 15000, hardMs: 120000 })
      assert.deepEqual(host.computeWarmupBudget(0, 'abc'), { softMs: 15000, hardMs: 120000 })
    })

    // (b) late-but-alive must succeed and log real elapsed ms, no "timed out".
    {
      const d0 = diag().length
      writeFileSync(join(FIXTURE, 'ready-delay-ms'), '300')
      // soft=100 (env) + hard=60000 (env override) so the 300ms delay past the
      // soft budget lands in the late window, not on the hard ceiling. Both are
      // read at warmup time.
      process.env['FATIAO_WARMUP_READY_MS'] = '100'
      process.env['FATIAO_WARMUP_HARD_MS'] = '60000'
      let warm = null
      let threw = null
      try {
        warm = await host.warmupPool({ sessionId: 'pool_w1', dataRoot: DATA_ROOT, kbs: [{ id: 'kb-w1', name: 'W1' }] })
      } catch (e) {
        threw = e
      } finally {
        delete process.env['FATIAO_WARMUP_READY_MS']
        delete process.env['FATIAO_WARMUP_HARD_MS']
      }
      const slice = diag().slice(d0)
      check('late ready: a boot past the soft budget still succeeds (not a failure)', () => {
        assert.equal(threw, null, `warmup threw: ${threw && threw.message}`)
        assert.ok(warm && typeof warm.child.pid === 'number')
      })
      check('late ready: sandbox.ready.late records the real elapsed ms', () => {
        const late = slice.find((r) => r.phase === 'sandbox.ready.late')
        assert.ok(late, 'sandbox.ready.late missing')
        // > 0 (not a sentinel): setTimeout can fire ~1ms under nominal.
        assert.ok(typeof late.ms === 'number' && late.ms > 0, `late ms not real: ${late.ms}`)
        assert.equal(late.softMs, 100)
      })
      check('late ready: the old misleading "ready timed out" wording is gone', () => {
        assert.equal(
          /agentWorker ready timed out/.test(JSON.stringify(slice)),
          false,
          'warmup diag still claims the worker timed out on a late-but-alive boot',
        )
      })
      delete process.env['FATIAO_WARMUP_HARD_MS']
      rmSync(join(FIXTURE, 'ready-delay-ms'), { force: true })
    }

    // (c) never-ready must fail with the code and emit the hard-ceiling line.
    {
      const d0 = diag().length
      writeFileSync(join(FIXTURE, 'never-ready'), '1')
      delete process.env['FATIAO_WARMUP_HARD_MS']
      process.env['FATIAO_WARMUP_READY_MS'] = '100'
      let threw = null
      try {
        await host.warmupPool({ sessionId: 'pool_w2', dataRoot: DATA_ROOT, kbs: [{ id: 'kb-w2', name: 'W2' }] })
      } catch (e) {
        threw = e
      } finally {
        delete process.env['FATIAO_WARMUP_READY_MS']
        rmSync(join(FIXTURE, 'never-ready'), { force: true })
      }
      const slice = diag().slice(d0)
      check('never ready: the hard ceiling fails with E_AGENT_WORKER_NOT_READY', () => {
        assert.ok(threw, 'warmup did not throw on a never-ready worker')
        assert.equal(threw.fatiaoCode, host.E_AGENT_WORKER_NOT_READY)
      })
      check('never ready: sandbox.ready.timeout records the hard-ceiling hit', () => {
        const hard = slice.find((r) => r.phase === 'sandbox.ready.timeout')
        assert.ok(hard, 'sandbox.ready.timeout missing')
        assert.ok(typeof hard.ms === 'number' && hard.ms > 0, `hard ms not real: ${hard.ms}`)
        assert.equal(hard.hardMs, 100)
      })
      check('never ready: no misleading late line was emitted', () => {
        assert.equal(slice.some((r) => r.phase === 'sandbox.ready.late'), false)
      })
    }
  }

  // ── 10. cold-spawn lost-wakeup guard (Case 7 of the OAuth deadlock brief) ──
  // Production trace: every signed-in OAuth provider hung forever at
  //   chat.phase.preparing. runSandboxedWorker() spawned the worker, then
  //   awaited buildWorkerOAuthBridge() (network /models), and the worker's
  //   ONE-SHOT boot 'ready' frame arrived in that window with entry.run still
  //   null — the handler only resolved `entry.ready` and returned. Because the
  //   start was then issued with reuse:false, nothing ever wrote the start
  //   frame: both sides waited on an event that had already fired.
  // This exercises the exact race with a real child process: the test seam
  // holds the pre-run window open for 250ms (the stand-in worker sends 'ready'
  // immediately on boot, ~30-60ms), so the run MUST start off
  // `entry.readyReceived` and complete. Negative control: dropping
  // `|| entry.readyReceived` makes this promise never settle and the check
  // fails on its 3s timeout.
  {
    const d0 = diag().length
    const TIMEOUT_MS = 3000
    const DELAY_MS = 250
    process.env['FATIAO_TEST_OAUTH_BRIDGE_DELAY_MS'] = String(DELAY_MS)
    const t0 = Date.now()
    const run = startRun('pool_wakeup', 'done:30', [SKILL_A])
    let raced
    try {
      raced = await Promise.race([
        run.p.then((r) => ({ kind: 'settled', r })),
        delay(TIMEOUT_MS).then(() => ({ kind: 'timeout' })),
      ])
    } finally {
      delete process.env['FATIAO_TEST_OAUTH_BRIDGE_DELAY_MS']
    }
    if (raced.kind === 'timeout') run.ac.abort() // never leave a deadlocked child running
    const elapsed = Date.now() - t0
    const slice = diag().slice(d0)
    check('lost wakeup: a cold spawn whose boot ready lands BEFORE runOnEntry still starts and completes', () => {
      assert.equal(raced.kind, 'settled', `run deadlocked: no settle within ${TIMEOUT_MS}ms`)
      assert.equal(raced.r.ok, true, `run settled ${JSON.stringify(raced.r)}`)
      assert.ok(elapsed < TIMEOUT_MS, `run took ${elapsed}ms`)
    })
    check('lost wakeup: the pre-run window really was longer than the worker boot (seam bit)', () => {
      const stamp = slice.find((r) => r.phase === 'sandbox.oauthBridge.delay')
      assert.ok(stamp, 'FATIAO_TEST_OAUTH_BRIDGE_DELAY_MS was not honoured')
      assert.equal(stamp.ms, DELAY_MS)
      assert.ok(elapsed >= DELAY_MS, `run settled in ${elapsed}ms — the delay never happened`)
    })
    check('lost wakeup: the run was a cold spawn (no reuse short-circuit)', () => {
      assert.equal(slice.some((r) => r.phase === 'sandbox.reuse'), false)
      assert.ok(slice.some((r) => r.phase === 'sandbox.spawn' && r.ok === true))
    })
    check('lost wakeup: guard is wired at source (ready flag set before resolve + start on either)', () => {
      const src = readFileSync(join(HERE, 'workerHost.ts'), 'utf8')
      assert.ok(/readyReceived: boolean/.test(src), 'PoolEntry.readyReceived missing')
      assert.ok(/readyReceived: false,/.test(src), 'makeEntry must initialise readyReceived to false')
      const readyHandler = src.slice(src.indexOf("if (msg.type === 'ready') {"))
      const flagAt = readyHandler.indexOf('entry.readyReceived = true')
      const resolveAt = readyHandler.indexOf('entry.resolveReady()')
      assert.ok(flagAt !== -1, "the 'ready' handler never sets entry.readyReceived")
      assert.ok(resolveAt !== -1 && flagAt < resolveAt, 'readyReceived must be set BEFORE resolveReady()')
      assert.ok(
        /if \(reuse \|\| entry\.readyReceived\) ctx\.sendStart\(\)/.test(src),
        'runOnEntry must start on reuse OR an already-received ready',
      )
    })
  }
} finally {
  try {
    host.disposeAll('selfcheck-end')
  } catch { /* best-effort */ }
  rmSync(FIXTURE, { recursive: true, force: true })
}

console.log(`\nworkerPoolBehaviour.selfcheck: ${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
process.exit(failed ? 1 : 0)
