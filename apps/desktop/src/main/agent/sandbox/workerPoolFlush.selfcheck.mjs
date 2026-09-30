// workerPoolFlush.selfcheck.mjs — a pool-affecting settings change must never
// kill the run the user is watching.
//
// The reported bug: the user sent a WeChat message, a settings write landed in
// the same second (`settings:set` with agentSandbox), `disposeAll('sandbox-setting')`
// SIGTERMed every pooled worker — including the one mid-boot for that run — the
// run died and the channel reported 处理失败,请稍后重试.
//
// The pool spawns real sandboxed child processes, so this lock is source-level:
// it pins the three invariants the fix introduced. Each is proven RED by the
// mutation printed in the assertion message.
//   node apps/desktop/src/main/agent/sandbox/workerPoolFlush.selfcheck.mjs

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const src = readFileSync(join(here, 'workerHost.ts'), 'utf8')

let failed = 0
const check = (name, fn) => {
  try {
    fn()
    console.log(`ok - ${name}`)
  } catch (e) {
    failed++
    console.log(`FAIL - ${name}: ${e instanceof Error ? e.message : String(e)}`)
  }
}

check('disposeAll defers a worker that has a run in flight (mutation: dispose it anyway)', () => {
  const fn = src.slice(src.indexOf('export function disposeAll('), src.indexOf('export function disposeAll(') + 900)
  assert.ok(/entry\.inUse/.test(fn), 'disposeAll must look at inUse')
  assert.ok(/entry\.flushPending = true/.test(fn), 'a busy entry must be marked, not killed')
  assert.ok(/continue/.test(fn), 'and skipped for now')
})

check('the settle path retires a flushPending worker (mutation: arm the idle timer instead)', () => {
  const i = src.indexOf('entry.run = null')
  const settle = src.slice(i, i + 500)
  assert.ok(/if \(entry\.flushPending\) \{/.test(settle), 'the settle path must branch on flushPending')
  assert.ok(/disposeEntry\(sessionId, true, 'settings-flush-after-run', entry\)/.test(settle), 'and dispose the worker')
})

check('a worker killed before ready cannot raise an unhandled rejection (mutation: drop the no-op catch)', () => {
  const i = src.indexOf('const ready = new Promise<void>')
  const block = src.slice(i, i + 700)
  assert.ok(/void ready\.catch\(\(\) => \{\}\)/.test(block), 'ready must carry a no-op consumer')
  assert.ok(/rejectReady = reject/.test(block), 'and the real rejection must stay wired')
})

check('the deferred flush still retires the worker on the NEXT settings change', () => {
  const fn = src.slice(src.indexOf('export function disposeAll('), src.indexOf('export function disposeAll(') + 1200)
  assert.ok(/disposeEntry\(sessionId, true, 'dispose-all', entry\)/.test(fn), 'idle entries are still disposed immediately (entry-scoped)')
})

check('a run reserves its freshly spawned worker BEFORE it is ready (mutation: drop inUse: true)', () => {
  // The reported failure: the run's worker was spawned, and while it booted a
  // warmup with the run's OLD identity (skill set changed the moment onboarding
  // finished) saw inUse === false, disposed it and left the run without a
  // worker. The reservation closes that window.
  const spawnHead = src.indexOf('async function spawnFreshWorker(')
  assert.ok(spawnHead >= 0, 'spawnFreshWorker must exist')
  assert.ok(/if \(args\.inUse === true\) entry\.inUse = true/.test(src), 'spawnFreshWorker must honour the reservation')
  const runHead = src.indexOf('// 3. Fresh spawn via the shared path')
  assert.ok(runHead >= 0, 'the run spawn path must exist')
  assert.ok(/inUse: true,/.test(src.slice(runHead, runHead + 800)), 'the run path must reserve the entry it spawned')
  // and the reservation must happen right where the entry enters the pool
  const setAt = src.indexOf('workerPool.set(sessionId, entry)')
  assert.ok(/inUse === true/.test(src.slice(setAt, setAt + 200)), 'reservation happens at pool registration')
})

check('a stale spawn never clobbers the worker a run owns (mutation: pool.set over an in-use entry)', () => {
  // Adversarial pass: a warmup whose promise disposeAll dropped, or one the run
  // stopped joining after the 30s timeout, can reach pool.set AFTER the run's
  // worker is already registered. Publishing over it orphans the run's entry
  // out of the pool (never idle-disposed, never reached by disposeAll) and the
  // run's child then leaks. The guard must drop the stale spawn instead.
  const setAt = src.indexOf('const prior = workerPool.get(sessionId)')
  assert.ok(setAt >= 0, 'spawnFreshWorker must look at the slot it is about to publish into')
  const guard = src.slice(setAt, setAt + 900)
  assert.ok(/prior\.inUse \|\| prior\.run/.test(guard), 'a slot owned by a run is recognised as busy')
  assert.ok(/sandbox\.spawn\.dropped/.test(guard), 'dropping the stale spawn is recorded')
  assert.ok(/throw new Error\(`agentWorker slot busy/.test(guard), 'the stale spawn is killed and rejected')
  assert.ok(/disposeEntry\(sessionId, true, 'spawn-replaced-idle', prior\)/.test(guard), 'an idle prior is retired entry-scoped, not silently dropped')
  const setIdx = src.indexOf('workerPool.set(sessionId, entry)')
  assert.ok(setIdx > setAt, 'the busy guard must run BEFORE the slot is overwritten')
})

check('warmupPool never disposes an entry that a run is using', () => {
  const i = src.indexOf('export async function warmupPool(')
  const body = src.slice(i, i + 900)
  assert.ok(/if \(existing\.inUse\) return existing/.test(body), 'an in-use entry is left alone')
})

check('an idle timer only retires the entry it was armed for (mutation: drop the guard)', () => {
  // The pool slot is keyed by sessionId: a timer armed for a worker that has
  // since been REPLACED would kill the new worker — and if a run is booting on
  // it, that run dies as 'cancelled' (the reported channel failure).
  const guarded = src.match(/if \(workerPool\.get\(sessionId\) === entry\) disposeEntry\(sessionId, true, 'idle-timeout'\)/g) || []
  assert.ok(guarded.length >= 1, 'idle timers must check the pool still holds THEIR entry')
  assert.equal((src.match(/setTimeout\(\(\) => disposeEntry\(sessionId/g) || []).length, 0, 'no unguarded idle timer')
})

check('a forced dispose records its call site (mutation: drop the stack)', () => {
  assert.ok(/site: site\.trim\(\)\.slice\(-120\)/.test(src), 'sandbox.dispose carries the call site')
})

check('a dead worker retires only ITSELF, never the worker that replaced it (mutation: drop ownEntry)', () => {
  // The root cause of 处理失败(cancelled): the pool is keyed by sessionId, an
  // identity change REPLACES the entry, and the replaced worker's late onExit
  // handler looked the session up by id — destroying the run's brand-new worker.
  assert.ok(/function disposeEntry\(sessionId: string, salvage = true, reason = 'unknown', ownEntry\?: PoolEntry\)/.test(src),
    'disposeEntry must accept the calling entry')
  assert.ok(/if \(ownEntry && e !== ownEntry\) \{/.test(src), 'and refuse to touch a newer worker')
  assert.ok(/phase: 'sandbox\.dispose\.skipped'/.test(src), 'the skip is recorded')
  for (const reason of ['child-error', 'child-exit', 'fatal-frame']) {
    assert.ok(new RegExp(`disposeEntry\\(sessionId, true, '${reason}', entry\\)`).test(src),
      `the ${reason} teardown must act on its own entry`)
  }
  const bare = src.match(/disposeEntry\(sessionId\)/g) || []
  assert.equal(bare.length, 0, 'no teardown may act on a sessionId with no entry ownership')
})

console.log(`\nworkerPoolFlush.selfcheck: ${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
process.exit(failed ? 1 : 0)
