// automation/backend.selfcheck.mjs — #165 proactive heartbeat inside the automation pack.
//
// Run: node apps/desktop/resources/plugins/automation/backend.selfcheck.mjs
//
// WHY: the proactive judge (#165) rides the automation pack's 15s tick — it is the
// app's only always-on clock. The pack's job is narrow and must stay narrow:
//   · every 120 ticks (= 30 min) it asks the host ONE question, `proactiveTick`;
//   · it NEVER awaits the answer (a model call must not stall the due engine);
//   · the first beat lands 60s after startTick() (tick 5 of a 15s clock);
//   · a host that is missing / throws must not break job scheduling.
//
// Two layers are covered here:
//   1. `shouldRunProactive(n)` — the pure beat. 120/240 hit, 119 misses.
//   2. the REAL `tick()` — driven by stubbing `setInterval`/`setTimeout` so the
//      real startTick → tick → hostCall('proactiveTick') path runs with a stub
//      bridge that records every host call. This is what proves the call is
//      fire-and-forget (the tick completes while the host call is still pending)
//      and that nothing else in the tick depends on its result.
//
// Mutation contract: changing the modulo to 119, or removing the fire-and-forget
// call, must turn the assertions below RED (see the checks named
// "120/240 are beats", "119 is not a beat", "a beat calls proactiveTick exactly once",
// "the beat does not await the host call").

import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let failures = 0
const check = (name, cond, detail) => {
  if (cond) {
    console.log(`PASS ${name}`)
  } else {
    failures += 1
    console.error(`FAIL ${name}${detail === undefined ? '' : ` — ${String(detail).slice(0, 300)}`}`)
  }
}

const mod = await import('./backend.js')
const {
  shouldRunProactive,
  PROACTIVE_EVERY_N_TICKS,
  PROACTIVE_FIRST_TICK,
  startTick,
  stopTick,
  register,
} = mod

const TICK_MS = 15_000

// ── 1. the pure beat ────────────────────────────────────────────────────────
check('PROACTIVE_EVERY_N_TICKS is 120 (= 30 min of 15s ticks)', PROACTIVE_EVERY_N_TICKS === 120, PROACTIVE_EVERY_N_TICKS)
check('PROACTIVE_FIRST_TICK is 5 (= 60s after startTick)', PROACTIVE_FIRST_TICK === 5, PROACTIVE_FIRST_TICK)
check('120/240 are beats', shouldRunProactive(120) === true && shouldRunProactive(240) === true, `${shouldRunProactive(120)},${shouldRunProactive(240)}`)
check('119 is not a beat', shouldRunProactive(119) === false, shouldRunProactive(119))
check('121 is not a beat', shouldRunProactive(121) === false, shouldRunProactive(121))
check('the 60s first beat (tick 5) fires', shouldRunProactive(5) === true, shouldRunProactive(5))
check('ticks 1..4 do NOT fire (nothing before 60s)', [1, 2, 3, 4].every((n) => shouldRunProactive(n) === false), [1, 2, 3, 4].map((n) => shouldRunProactive(n)).join(','))
check('tick 0 / negative / NaN / non-number never fire', [0, -120, NaN, '120', null, undefined, {}].every((n) => shouldRunProactive(n) === false))
// Beat density: in N ticks there is exactly 1 first-beat (tick 5) plus floor(N/120)
// 30-minute beats. 2400 ticks = 10 hours of ticks ⇒ 1 + 20 = 21 beats.
{
  const beats = Array.from({ length: 2400 }, (_, i) => i + 1).filter((n) => shouldRunProactive(n))
  check('beat density is 1 first beat + one per 120 ticks (21 in 2400 ticks)', beats.length === 1 + Math.floor(2400 / 120), `${beats.length} beats`)
  // After the 60s first beat, the 30-minute beats are exactly 120 ticks apart.
  const steady = beats.filter((n) => n % 120 === 0)
  check('every 30-minute beat is exactly 120 ticks apart', steady.every((n, i) => i === 0 || n - steady[i - 1] === 120), steady.slice(0, 5).join(','))
  check('the first beat lands at tick 5 (60s), before the first 30-minute beat', beats[0] === 5 && beats[1] === 120, beats.slice(0, 3).join(','))

  // ── 跨模块契约：调度节拍 × 宿主 30 分钟节流闸 ──────────────────────────
  // 第一次 beat 在 tick 5（t=60s），下一次在 tick 120（t=1785s）——两者相差
  // 115 个 tick = 28.75 分钟，**小于** tick.ts 的 MIN_JUDGE_GAP_MS（30 分钟），
  // 所以宿主会把 tick 120 判成 'throttled'，真正的第二次裁判落在 tick 240。
  // 这不是 bug（少问一次模型是安全方向、且用户只可能被问得更少），但它是两个
  // 模块之间的隐性耦合 —— 谁改 PROACTIVE_FIRST_TICK / EVERY_N / MIN_JUDGE_GAP_MS
  // 都必须知道这件事。钉死这条算术，改任一边就会红。
  const TICK_MS = 15_000
  const MIN_JUDGE_GAP_MS = 30 * 60 * 1000
  const beatAt = (n) => (n - 1) * TICK_MS // tick() 在 startTick() 里同步跑第一次
  const firstGap = beatAt(beats[1]) - beatAt(beats[0])
  check(
    'the 60s first beat is CLOSER than MIN_JUDGE_GAP_MS to the next beat (so the host throttles tick 120)',
    firstGap < MIN_JUDGE_GAP_MS,
    `${firstGap / 1000}s < ${MIN_JUDGE_GAP_MS / 1000}s`,
  )
  check(
    'the beat after the first real judge (tick 240) is a full 30 minutes later',
    beatAt(beats[2]) - beatAt(beats[1]) >= MIN_JUDGE_GAP_MS,
    `${(beatAt(beats[2]) - beatAt(beats[1])) / 1000}s`,
  )
  check(
    'so the effective steady-state cadence is one judge per 30 min, not per 28.75 min',
    Math.floor(beats[2] / PROACTIVE_EVERY_N_TICKS) - Math.floor(beats[1] / PROACTIVE_EVERY_N_TICKS) === 1,
    beats.slice(0, 3).join(','),
  )
}

// ── 2. the real tick, driven by stubbed timers ──────────────────────────────
// startTick() calls the real tick() once synchronously and then setInterval(tick, 15s).
// Stubbing setInterval/setTimeout lets us step the clock by hand and observe the
// real host-call path without waiting 30 minutes.
const realSetInterval = globalThis.setInterval
const realSetTimeout = globalThis.setTimeout
const pendingIntervals = []
globalThis.setInterval = (fn, ms) => {
  pendingIntervals.push({ fn, ms })
  return { __stub: true }
}
globalThis.setTimeout = (fn, ms) => {
  pendingIntervals.push({ fn, ms })
  return { __stub: true }
}

const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-automation-proactive-'))
let hostCalls = []
/** Set to a promise we can control: the tick must NOT wait for it. */
let deferred = null
let hostThrows = false

const bridge = {
  slug: 'automation',
  require: async () => {
    throw new Error('not needed')
  },
  registerTool: () => {},
  registerIpcChannel: () => {},
  registerService: () => {},
  registerRetrieval: () => {},
  onLifecycle: () => {},
  host: {
    call: async (name, args) => {
      hostCalls.push({ name, args })
      if (name === 'proactiveTick') {
        if (hostThrows) throw new Error('host exploded')
        if (deferred) return deferred
        return { status: 'silent' }
      }
      return undefined
    },
  },
}

try {
  await register(bridge)
  // tick() returns immediately without a data root, so drive the pack's REAL
  // `setDataRoot` service (the same one the host calls at boot) instead of
  // poking its module state. register() is idempotent per bridge; the second call
  // just captures the service map.
  const services = new Map()
  bridge.registerService = (name, fn) => services.set(name, fn)
  await register(bridge)
  await services.get('setDataRoot')({ root: dataRoot })

  stopTick()
  hostCalls = []
  startTick()
  check('startTick registers exactly one 15s interval', pendingIntervals.length === 1 && pendingIntervals[0].ms === TICK_MS, JSON.stringify(pendingIntervals.map((p) => p.ms)))

  // startTick() fires tick() synchronously (tick #1): not a beat, no host call.
  await Promise.resolve()
  await new Promise((r) => realSetTimeout(r, 20))
  check('the boot tick (n=1) does not call proactiveTick', hostCalls.filter((c) => c.name === 'proactiveTick').length === 0, JSON.stringify(hostCalls))

  const stepTick = async () => {
    await pendingIntervals[0].fn()
    await new Promise((r) => realSetTimeout(r, 5))
  }

  // ticks 2..5 → tick 5 must fire the deferred first beat (60s).
  for (let i = 2; i <= 5; i += 1) await stepTick()
  const afterFive = hostCalls.filter((c) => c.name === 'proactiveTick')
  check('the 60s beat (tick 5) calls proactiveTick exactly once', afterFive.length === 1, JSON.stringify(hostCalls))
  check('proactiveTick is called with an empty payload', JSON.stringify(afterFive[0]?.args) === '{}', JSON.stringify(afterFive[0]?.args))

  // ticks 6..119 → no more beats.
  for (let i = 6; i <= 119; i += 1) await stepTick()
  check('ticks 6..119 make no further proactiveTick calls', hostCalls.filter((c) => c.name === 'proactiveTick').length === 1, hostCalls.filter((c) => c.name === 'proactiveTick').length)

  // tick 120 → the 30-minute beat.
  await stepTick()
  check('tick 120 (30 min) fires the next proactiveTick', hostCalls.filter((c) => c.name === 'proactiveTick').length === 2, hostCalls.filter((c) => c.name === 'proactiveTick').length)

  // ★ fire-and-forget: the host call is still pending, yet tick() resolves.
  hostCalls = []
  deferred = new Promise(() => {}) // never settles
  let tickResolved = false
  for (let i = 121; i <= 240; i += 1) {
    const p = pendingIntervals[0].fn().then(() => {
      tickResolved = true
    })
    await p
  }
  check('the beat does not await the host call (tick resolves while proactiveTick is pending)', tickResolved === true, tickResolved)
  check('tick 240 fires the 30-minute beat again', hostCalls.filter((c) => c.name === 'proactiveTick').length === 1, JSON.stringify(hostCalls))
  deferred = null

  // A host that throws on proactiveTick must not break the tick at all.
  hostCalls = []
  hostThrows = true
  let threw = null
  try {
    for (let i = 241; i <= 360; i += 1) await stepTick()
  } catch (err) {
    threw = err
  }
  check('a throwing proactiveTick host call does not break the tick', threw === null, threw)
  check('the beat was still attempted at tick 360', hostCalls.filter((c) => c.name === 'proactiveTick').length === 1, JSON.stringify(hostCalls))
  hostThrows = false

  // The tick counter is exposed for diagnostics/QA.
  check('getProactiveTickCount reports the driven count', mod.getProactiveTickCount() >= 360, mod.getProactiveTickCount())
} finally {
  stopTick()
  globalThis.setInterval = realSetInterval
  globalThis.setTimeout = realSetTimeout
  try {
    rmSync(dataRoot, { recursive: true, force: true })
  } catch {
    /* best-effort */
  }
}

// ── 3. plugin.json version was bumped with this change ──────────────────────
{
  const manifest = JSON.parse(readFileSync(join(import.meta.dirname, 'plugin.json'), 'utf8'))
  check('plugin.json version is bumped past 1.1.1', manifest.version !== '1.1.1' && /^1\.1\.\d+$/.test(manifest.version), manifest.version)
}

if (failures > 0) {
  console.error(`\n${failures} FAILED`)
  process.exit(1)
}
console.log('\nall good')
