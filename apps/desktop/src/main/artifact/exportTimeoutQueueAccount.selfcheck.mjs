/**
 * Run: node --import tsx apps/desktop/src/main/artifact/exportTimeoutQueueAccount.selfcheck.mjs
 *
 * P0-B3 deadline accounting. The export bound used to arm at CALL time while the real render sat in
 * pdf/generate.ts's serialized queue. Consequences pinned here:
 *   (1) a busy queue made the SECOND export report a render timeout it never rendered — so the
 *       per-item deadline must start when the item's work actually STARTS;
 *   (2) `ExportTimeoutError` must separate queue-wait from render time (queueMs / runMs + wording);
 *   (3) a queue of items that each finish under the per-render deadline is still unbounded in total —
 *       a per-request wall-clock cap must stop it.
 *
 * Determinism: the queue takes an injectable clock, so a VIRTUAL clock drives both the queue's timers
 * and the fake renderers. No real sleeping, no flake.
 */
import { dirname } from 'path'
import { fileURLToPath } from 'url'
import { createRequire } from 'module'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const { createJiti } = require('jiti')
const jiti = createJiti(here)
const ex = await jiti.import('./export.ts')

let n = 0
function assert(cond, label) {
  if (!cond) {
    console.error('FAIL:', label)
    process.exit(1)
  }
  n++
  console.log('PASS:', label)
}

// If the accounting regresses, fail fast instead of hanging the suite.
const watchdog = setTimeout(() => {
  console.error('FAIL: selfcheck hung — the queue accounting never settled')
  process.exit(1)
}, 25_000)

// ── virtual clock (injectable timer API) ────────────────────────────────────

function makeClock() {
  let t = 0
  let seq = 0
  const timers = new Map() // id -> { at, fn }
  const flush = async () => {
    for (let i = 0; i < 12; i++) await Promise.resolve()
  }
  return {
    now: () => t,
    setTimeout(fn, ms) {
      const id = ++seq
      timers.set(id, { at: t + Math.max(0, Math.floor(ms)), fn })
      return id
    },
    clearTimeout(id) {
      timers.delete(id)
    },
    /** Jump forward `ms`, firing every timer due in between in time order. */
    async advance(ms) {
      // Let already-eligible continuations (a `tail.then(...)` that has not started yet) run first,
      // so the timers they arm are registered at the CURRENT t before we look for due timers.
      await flush()
      const target = t + ms
      for (;;) {
        let nextId = null
        let nextAt = Infinity
        for (const [id, x] of timers) {
          if (x.at <= target && x.at < nextAt) {
            nextAt = x.at
            nextId = id
          }
        }
        if (nextId == null) break
        const x = timers.get(nextId)
        timers.delete(nextId)
        t = x.at
        x.fn()
        await flush()
      }
      t = target
      await flush()
    },
    pending: () => timers.size,
  }
}

/** Fake renderer: resolves after `ms` of VIRTUAL time. `Infinity` never settles (stalled render). */
function renderer(clock, ms, log, label) {
  return () =>
    new Promise((resolve) => {
      log.push(`${label}:start@${clock.now()}`)
      if (ms === Infinity) return
      clock.setTimeout(() => {
        log.push(`${label}:end@${clock.now()}`)
        resolve(`${label}-bytes`)
      }, ms)
    })
}

// ── (1) the deadline starts at RUN time, not at enqueue time ────────────────

{
  const clock = makeClock()
  const q = ex.createDeadlineQueue(clock)
  const log = []
  // Both enqueued at t=0. A renders 0→50, B can only start at 50. B renders 80ms with a 100ms
  // deadline: under the OLD accounting B had "100 - 50 = 50ms left" and would be declared timed out.
  const a = q.run(renderer(clock, 50, log, 'A'), { deadlineMs: 100 })
  const b = q.run(renderer(clock, 80, log, 'B'), { deadlineMs: 100 })
  await clock.advance(300)
  const ra = await a
  const rb = await b
  assert(ra.value === 'A-bytes' && ra.queueMs === 0 && ra.runMs === 50, `A ran immediately for 50ms (got queue=${ra.queueMs} run=${ra.runMs})`)
  assert(rb.value === 'B-bytes', 'B finished instead of being falsely timed out by the busy queue')
  assert(rb.queueMs === 50 && rb.runMs === 80, `B's own clock: 50ms queued, 80ms rendered — the deadline did NOT inherit A's leftover (got queue=${rb.queueMs} run=${rb.runMs})`)
}

// ── (2) queue-wait timeout vs render timeout are distinguishable ────────────

{
  const clock = makeClock()
  const q = ex.createDeadlineQueue(clock)
  const log = []
  // A stalls for 300ms but its render bound is 100ms → a RENDER timeout, queueMs 0.
  const a = q.run(renderer(clock, 300, log, 'A'), { deadlineMs: 100 })
  // B is enqueued at t=0 with a 150ms total wall-clock cap; A's stalled chain never advances.
  const b = q.run(renderer(clock, 10, log, 'B'), { deadlineMs: 100, totalMs: 150 })
  await clock.advance(500)
  const ea = await a.catch((e) => e)
  const eb = await b.catch((e) => e)

  assert(ea instanceof ex.ExportTimeoutError, `A rejects with ExportTimeoutError (got ${ea})`)
  assert(ea.queueMs === 0 && ea.runMs === 100, `A: render timeout (queue=${ea.queueMs} run=${ea.runMs})`)
  assert(/运行 100 毫秒/.test(ea.message) && !/排队/.test(ea.message), `A's message blames the render, not the queue (got ${ea.message})`)

  assert(eb instanceof ex.ExportTimeoutError, `B rejects with ExportTimeoutError (got ${eb})`)
  assert(eb.queueMs === 150 && eb.runMs === 0, `B: WALL-CLOCK timed out while still queued (queue=${eb.queueMs} run=${eb.runMs})`)
  assert(/排队 150 毫秒/.test(eb.message) && /仍未轮到渲染/.test(eb.message), `B's message blames the queue wait, not the render (got ${eb.message})`)
  assert(/超时/.test(eb.message) && /已停止等待/.test(eb.message), 'B keeps the user-facing timeout wording')
  assert(!log.some((l) => l.startsWith('B:start')), 'B never started rendering (the cap fired while it was queued)')
  assert(!log.some((l) => l.startsWith('B:end')), 'B never rendered at all')
}

// ── (3) the total cap bounds a queue of items that each finish under their deadline ──

{
  const clock = makeClock()
  const q = ex.createDeadlineQueue(clock)
  const log = []
  const PER_ITEM = 60
  const DEADLINE = 100
  const TOTAL = 130
  const runs = [1, 2, 3].map((i) =>
    q.run(renderer(clock, PER_ITEM, log, `I${i}`), { deadlineMs: DEADLINE, totalMs: TOTAL }).then(
      (v) => ({ ok: true, v }),
      (e) => ({ ok: false, e }),
    ),
  )
  await clock.advance(500)
  const settled = await Promise.all(runs)

  assert(settled[0].ok && settled[0].v.value === 'I1-bytes', 'I1 (60ms render < 100ms deadline) succeeded')
  assert(settled[1].ok && settled[1].v.value === 'I2-bytes', 'I2 (60ms render < 100ms deadline) succeeded')
  assert(!settled[2].ok && settled[2].e instanceof ex.ExportTimeoutError, 'I3 — same 60ms render — is stopped by the total wall-clock cap')
  const e3 = settled[2].e
  assert(e3.queueMs === 120 && e3.runMs === 10, `I3's accounting spans the whole wait+run (queue=${e3.queueMs} run=${e3.runMs})`)
  assert(/排队 120 毫秒 \+ 渲染 10 毫秒/.test(e3.message), `I3's message states queue + render separately (got ${e3.message})`)
}

// ── (4) error object carries the accounting at second granularity too ───────

{
  const e = new ex.ExportTimeoutError(5000, { queueMs: 1000, runMs: 200 })
  assert(e.queueMs === 1000 && e.runMs === 200, `queueMs/runMs are exposed on the error (got ${e.queueMs}/${e.runMs})`)
  assert(/排队 1 秒 \+ 渲染 200 毫秒/.test(e.message) && /超过 5 秒/.test(e.message), `the wording formats seconds and ms correctly (got ${e.message})`)
  assert(e.name === 'ExportTimeoutError', 'name is preserved (ipc.ts maps it via instanceof)')
  const noTiming = new ex.ExportTimeoutError(120)
  assert(/120 毫秒/.test(noTiming.message) && /已停止等待/.test(noTiming.message) && !/排队/.test(noTiming.message), `a bare bound keeps the old readable message (got ${noTiming.message})`)
}

// ── (5) env resolver for the total cap ──────────────────────────────────────

{
  assert(ex.EXPORT_TOTAL_TIMEOUT_FACTOR === 4, `default total = 4× the per-render bound (factor ${ex.EXPORT_TOTAL_TIMEOUT_FACTOR})`)
  assert(ex.resolveExportTotalTimeoutMs({}) === 4 * ex.EXPORT_TIMEOUT_MS, `unset env → 4×300s (got ${ex.resolveExportTotalTimeoutMs({})})`)
  assert(ex.resolveExportTotalTimeoutMs({ FATIAO_EXPORT_TIMEOUT_MS: '1000' }) === 4000, 'derived from the overridden per-render bound')
  assert(ex.resolveExportTotalTimeoutMs({ FATIAO_EXPORT_TOTAL_TIMEOUT_MS: '5000' }) === 5000, 'explicit total override read')
  assert(ex.resolveExportTotalTimeoutMs({ FATIAO_EXPORT_TOTAL_TIMEOUT_MS: ' 700 ' }) === 700, 'explicit total override trims')
  assert(ex.resolveExportTotalTimeoutMs({ FATIAO_EXPORT_TIMEOUT_MS: '0' }) === 0, 'per-render "no bound" escape hatch ⇒ no derived total')
  assert(ex.resolveExportTotalTimeoutMs({ FATIAO_EXPORT_TOTAL_TIMEOUT_MS: '0' }) === 0, 'explicit 0 on the total key = the documented no-bound escape hatch')
  assert(ex.resolveExportTotalTimeoutMs({ FATIAO_EXPORT_TOTAL_TIMEOUT_MS: 'abc' }) === 4 * ex.EXPORT_TIMEOUT_MS, 'garbage → derived default')
  assert(ex.resolveExportTotalTimeoutMs({ FATIAO_EXPORT_TOTAL_TIMEOUT_MS: '-5' }) === 4 * ex.EXPORT_TIMEOUT_MS, 'negative → derived default')
  assert(ex.resolveExportTotalTimeoutMs({ FATIAO_EXPORT_TOTAL_TIMEOUT_MS: '0.5' }) === 4 * ex.EXPORT_TIMEOUT_MS, 'fractional → derived default')
  for (const raw of ['', '0', '1', '2500', '2147483648', '1e12', 'abc']) {
    const ms = ex.resolveExportTotalTimeoutMs({ FATIAO_EXPORT_TOTAL_TIMEOUT_MS: raw })
    assert(Number.isInteger(ms) && ms >= 0 && ms <= ex.MAX_TIMER_MS, `resolved total for ${raw || '(unset)'} is a usable delay (got ${ms})`)
  }
}

// ── (6) real timers end-to-end (the virtual clock must not be the only proof) ──

{
  const q = ex.createDeadlineQueue()
  const r = await q.run(() => new Promise((res) => setTimeout(() => res('ok'), 10)), { deadlineMs: 500 })
  assert(r.value === 'ok' && r.queueMs === 0 && r.runMs >= 0 && r.runMs < 500, `real-clock run resolves with real accounting (${JSON.stringify(r)})`)

  const err = await q.run(() => new Promise(() => {}), { deadlineMs: 60 }).catch((e) => e)
  assert(err instanceof ex.ExportTimeoutError && err.queueMs === 0, `real-clock stall times out with queueMs 0 (got ${err && err.message})`)
  assert(/运行 \d+ 毫秒 超过上限 60 毫秒/.test(err.message), `real-clock message reports the measured render time against the bound (got ${err.message})`)
}

clearTimeout(watchdog)
console.log(`\n${n} assertions passed`)
