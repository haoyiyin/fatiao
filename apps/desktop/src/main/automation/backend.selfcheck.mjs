// automation/backend.selfcheck.mjs — the automation pack's 15s tick, AFTER #177.
//
// Run: node --import tsx apps/desktop/src/main/automation/backend.selfcheck.mjs
// Ported from resources/plugins/automation/backend.selfcheck.mjs to the host runtime.
//
// WHY THIS FILE CHANGED DIRECTION (issue #177, user item 3 「删掉主动消息 proactive
// 这个功能。但是其中的通知功能保留下来。」):
//   Until #177 the pack's 15s tick was ALSO the app's only always-on clock for the
//   #165 proactive judge: every 120 ticks (30 min) plus one beat 60s after start it
//   asked the host `proactiveTick`. That feature is deleted, so this gate now pins
//   the OPPOSITE contract — the pack must never ask for a judgment again — while
//   still proving the tick keeps doing its real job (scheduling jobs):
//
//   A. source contract: `backend.js` carries no `proactiveTick` / `shouldRunProactive`
//      / `PROACTIVE_EVERY_N_TICKS` / `PROACTIVE_FIRST_TICK` string at all. Deleting
//      the beat is the product change; a silent comeback must turn this red.
//   B. the REAL `tick()` driven by stubbed timers: ticks 1, 5, 120, 240 and 360
//      make **zero** host calls named `proactiveTick` (5 was the old 60s first beat,
//      120/240/360 were the old 30-minute beats — exactly the numbers that used to
//      fire).
//   C. the tick still SCHEDULES: a due agent job fires through the remaining host
//      services (`ensureSessionDir` → `agentRun`) on a tick.
//   D. a host that throws does not break the tick (rewritten off `proactiveTick`,
//      which no longer exists, onto `agentRun`).
//
// Mutation contract: re-adding `hostCall('proactiveTick', …)` to `tick()` — or
// restoring the removed beat exports — turns section A and/or B RED.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

const mod = await import('./index.ts')
const { startTick, stopTick, register, getTickCount } = mod

const TICK_MS = 15_000

// ── A. source contract: the proactive beat is GONE ─────────────────────────
{
  const src = ['index.ts', 'store.ts', 'scheduler.ts', 'tools.ts']
    .map((f) => readFileSync(join(import.meta.dirname, f), 'utf8'))
    .join('\n')
  // Strip block/line comments before scanning so the "why it is gone" prose in the
  // file (which legitimately names the removed service) cannot green the gate by
  // itself, and equally cannot fake a red.
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  check('host runtime no longer calls hostCall(proactiveTick)', !code.includes("hostCall('proactiveTick'"), 'source still calls proactiveTick')
  check('the removed beat helper shouldRunProactive is not exported any more', !/export function shouldRunProactive/.test(code))
  check('the removed constant PROACTIVE_EVERY_N_TICKS is not exported any more', !/PROACTIVE_EVERY_N_TICKS\s*=/.test(code))
  check('the removed constant PROACTIVE_FIRST_TICK is not exported any more', !/PROACTIVE_FIRST_TICK\s*=/.test(code))
  check('the module exports no proactive tick surface at all', !Object.keys(mod).some((k) => /proactive/i.test(k)), Object.keys(mod).filter((k) => /proactive/i.test(k)).join(','))
  check('the diagnostic tick counter survives as getTickCount', typeof getTickCount === 'function')
}

// ── B/C/D. the real tick, driven by stubbed timers ──────────────────────────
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

const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-automation-tick-'))
let hostCalls = []
let hostThrows = false
/** Snapshot of the tick number at which each checkpoint assertion ran. */
const checkpointTicks = []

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
      if (name === 'agentRun' && hostThrows) throw new Error('host exploded')
      if (name === 'agentRun') return { ok: true }
      if (name === 'ensureSessionDir') return { sessionId: args?.sessionId }
      return undefined
    },
  },
}

/** Zero host calls named proactiveTick — the whole point of #177. */
const proactiveCalls = () => hostCalls.filter((c) => c.name === 'proactiveTick')

try {
  // The pack must look ENABLED for listPluginJobs to keep our job listed.
  mkdirSync(join(dataRoot, 'agent', 'plugins', 'automation'), { recursive: true })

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

  // startTick() fires tick() synchronously (tick #1).
  await Promise.resolve()
  await new Promise((r) => realSetTimeout(r, 20))
  checkpointTicks.push(getTickCount())
  check('the boot tick (n=1) makes no proactiveTick host call', proactiveCalls().length === 0, JSON.stringify(hostCalls))

  const stepTick = async () => {
    await pendingIntervals[0].fn()
    await new Promise((r) => realSetTimeout(r, 5))
  }

  // Ticks 2..5 → 5 was the OLD 60s first beat. Nothing may be asked now.
  for (let i = 2; i <= 5; i += 1) await stepTick()
  checkpointTicks.push(getTickCount())
  check('tick 5 (the old 60s first beat) makes no proactiveTick host call', proactiveCalls().length === 0, JSON.stringify(hostCalls))

  // Ticks 6..120 → 120 was the OLD 30-minute beat.
  for (let i = 6; i <= 120; i += 1) await stepTick()
  checkpointTicks.push(getTickCount())
  check('tick 120 (the old 30-minute beat) makes no proactiveTick host call', proactiveCalls().length === 0, JSON.stringify(proactiveCalls()))

  // Ticks 121..240 → the second old beat.
  for (let i = 121; i <= 240; i += 1) await stepTick()
  checkpointTicks.push(getTickCount())
  check('tick 240 (the old second beat) makes no proactiveTick host call', proactiveCalls().length === 0, JSON.stringify(proactiveCalls()))

  // Ticks 241..360 → the third old beat.
  for (let i = 241; i <= 360; i += 1) await stepTick()
  checkpointTicks.push(getTickCount())
  check('tick 360 (the old third beat) makes no proactiveTick host call', proactiveCalls().length === 0, JSON.stringify(proactiveCalls()))
  check(
    'the four checkpoints really ran at ticks 1 / 5 / 120 / 240 / 360',
    checkpointTicks.join(',') === '1,5,120,240,360',
    checkpointTicks.join(','),
  )

  // ── C. the tick still SCHEDULES jobs ─────────────────────────────────────
  // A due agent job (lastRunAt far in the past) must fire through the two
  // remaining host services. This is the part of the tick the user kept.
  {
    writeFileSync(
      join(dataRoot, 'pluginJobs.json'),
      JSON.stringify({
        version: 1,
        items: [
          {
            id: 'pj_due',
            kind: 'agent',
            pluginSlug: 'automation',
            goal: 'say hi',
            permissionMode: { approvals: 'skip' },
            schedule: { kind: 'interval', intervalMs: 60_000 },
            enabled: true,
            lastRunAt: 1,
            lastStatus: null,
            runs: [],
          },
        ],
      }),
      'utf8',
    )
    hostCalls = []
    await stepTick()
    check('a due job fires on the next tick (ensureSessionDir)', hostCalls.some((c) => c.name === 'ensureSessionDir'), JSON.stringify(hostCalls.map((c) => c.name)))
    check('a due job really runs the agent (agentRun)', hostCalls.some((c) => c.name === 'agentRun'), JSON.stringify(hostCalls.map((c) => c.name)))
    check('firing a job still makes no proactiveTick call', proactiveCalls().length === 0, JSON.stringify(proactiveCalls()))

    // ── #183: every fire lands in the MAIN chat ──
    const dueEnsure = hostCalls.find((c) => c.name === 'ensureSessionDir')
    const dueRun = hostCalls.find((c) => c.name === 'agentRun')
    check(
      'a fire targets the fixed main chat session',
      !!dueEnsure && dueEnsure.args?.sessionId === 'main',
      JSON.stringify(dueEnsure?.args),
    )
    check(
      'a fire does not retitle the main chat (no firstMessage on ensureSessionDir)',
      !!dueEnsure && !Object.prototype.hasOwnProperty.call(dueEnsure.args ?? {}, 'firstMessage'),
      JSON.stringify(dueEnsure?.args),
    )
    check('the agent run carries hiddenUserTurn:true', !!dueRun && dueRun.args?.hiddenUserTurn === true, JSON.stringify(dueRun?.args))
    check(
      'a new fire creates no plugin_sess_* session id',
      !hostCalls.some((c) => typeof c.args?.sessionId === 'string' && c.args.sessionId.startsWith('plugin_sess_')),
      JSON.stringify(hostCalls.map((c) => c.args?.sessionId)),
    )
    const dueRow = JSON.parse(readFileSync(join(dataRoot, 'pluginJobs.json'), 'utf8')).items[0]
    check(
      'the recorded run row points at the main chat',
      dueRow.runs.length > 0 && dueRow.runs[dueRow.runs.length - 1].sessionId === 'main',
      JSON.stringify(dueRow.runs),
    )
  }

  // ── D. a throwing host does not break the tick ──────────────────────────
  // (Rewritten off `proactiveTick`: the only host services a tick can now reach
  // are the job-fire ones, so the throw lands on `agentRun`.)
  {
    // Re-arm the same job (section C already patched its lastRunAt to ~now).
    writeFileSync(
      join(dataRoot, 'pluginJobs.json'),
      JSON.stringify({
        version: 1,
        items: [
          {
            id: 'pj_due_throw',
            kind: 'agent',
            pluginSlug: 'automation',
            goal: 'say hi again',
            permissionMode: { approvals: 'skip' },
            schedule: { kind: 'interval', intervalMs: 60_000 },
            enabled: true,
            lastRunAt: 1,
            lastStatus: null,
            runs: [],
          },
        ],
      }),
      'utf8',
    )
    hostCalls = []
    hostThrows = true
    let threw = null
    try {
      await stepTick()
    } catch (err) {
      threw = err
    }
    check('a throwing agentRun host call does not break the tick', threw === null, threw)
    check('the fire was still attempted (ensureSessionDir reached)', hostCalls.some((c) => c.name === 'ensureSessionDir'), JSON.stringify(hostCalls.map((c) => c.name)))
    hostThrows = false
    let threw2 = null
    try {
      await stepTick()
    } catch (err) {
      threw2 = err
    }
    check('the tick keeps running after a host throw', threw2 === null && getTickCount() > 362, threw2)
  }

  check('getTickCount reports the driven count', getTickCount() >= 362, getTickCount())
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

// ── E. host automation entry points exist (was: plugin.json version bump) ──
{
  check('index exports configureHostAutomation', typeof mod.configureHostAutomation === 'function')
  check('index exports startHostAutomation / stopHostAutomation', typeof mod.startHostAutomation === 'function' && typeof mod.stopHostAutomation === 'function')
  check('index exports createHostBotCronPort', typeof mod.createHostBotCronPort === 'function')
}

if (failures > 0) {
  console.error(`\n${failures} FAILED`)
  process.exit(1)
}
console.log('\nall good')
