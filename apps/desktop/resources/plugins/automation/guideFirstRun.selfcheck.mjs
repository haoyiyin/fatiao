// automation/guideFirstRun.selfcheck.mjs — the guide's one-shot first run (#186-2).
//
// Run: node apps/desktop/resources/plugins/automation/guideFirstRun.selfcheck.mjs
//
// WHY: the shipped guide job only fired at 21:00, so a brand-new install showed
// nothing until the next evening. #186-2 decision (user): on a BRAND-NEW profile
// — the main chat has never held a user message — the guide fires once, on a
// short delay after boot, then keeps the daily 21:00 schedule.
//
// This gate drives the REAL backend through its REAL lifecycle hook, with stubbed
// timers so the arming is observed instead of waited for:
//
//   (i)   `mainChatLooksEmpty` + empty `sessions/index.json` ⇒ the one-shot timer
//         is armed with GUIDE_FIRST_RUN_DELAY_MS;
//   (ii)  an index row with a `firstMessageAt` (and no `draft`) ⇒ NOT armed;
//   (iii) an index whose only row is `draft: true` ⇒ armed;
//   (iv)  a missing index file (fresh install) ⇒ armed;
//   (v)   two `app-ready` events in one process ⇒ exactly ONE timer;
//   (vi)  `before-quit` clears the armed timer.
//
// The predicate and the constants are the SHIPPED ones (`mainChatLooksEmpty`,
// `GUIDE_FIRST_RUN_DELAY_MS`, `GUIDE_JOB_ID`) — this file never re-implements the
// rule it is checking.
//
// Mutation contract: inverting the empty-index branch in `armGuideFirstRun`
// (arming only when the chat is NOT empty) turns (i)/(iii)/(iv) RED by name;
// dropping `clearTimeout` from the teardown turns (vi) RED.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  register,
  mainChatLooksEmpty,
  GUIDE_JOB_ID,
  GUIDE_FIRST_RUN_DELAY_MS,
} from './backend.js'

let failures = 0
const check = (name, cond, detail) => {
  if (cond) {
    console.log(`PASS ${name}`)
  } else {
    failures += 1
    console.error(`FAIL ${name}${detail === undefined ? '' : ` — ${String(detail).slice(0, 400)}`}`)
  }
}

// ── Stubbed timers ──────────────────────────────────────────────────────────
// setTimeout is how the one-shot run is armed; setInterval is the 15s tick, which
// must not keep this process alive. clearTimeout is captured so (vi) can prove the
// armed timer was really cleared (the real clearTimeout on a token object would
// throw / be a no-op).
const realSetInterval = globalThis.setInterval
const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout
let armed = []
let cleared = []
globalThis.setInterval = () => ({ __stubInterval: true })
globalThis.setTimeout = (fn, ms) => {
  const token = { __stubTimeout: true, fn, ms }
  armed.push(token)
  return token
}
globalThis.clearTimeout = (token) => {
  cleared.push(token)
}
const firstRuns = () => armed.filter((t) => t.ms === GUIDE_FIRST_RUN_DELAY_MS)
const settle = () => new Promise((r) => realSetTimeout(r, 30))

// ── Bridge: capture the services + the lifecycle hook the host calls ────────
const services = new Map()
let lifecycle = () => {}
const hostCalls = []
const bridge = {
  slug: 'automation',
  require: async () => {
    throw new Error('not needed')
  },
  registerTool: () => {},
  registerIpcChannel: () => {},
  registerService: (name, fn) => services.set(name, fn),
  registerRetrieval: () => {},
  onLifecycle: (fn) => {
    lifecycle = fn
  },
  host: {
    call: async (name, args) => {
      hostCalls.push({ name, args })
      if (name === 'ensureSessionDir') return { sessionId: args?.sessionId }
      if (name === 'agentRun') return { ok: true }
      return undefined
    },
  },
}
register(bridge)
const call = (name, args) => services.get(name)(args)

const roots = []
/** Fresh install fixture: an enabled pack + the requested sessions/index.json rows. */
function makeRoot(indexItems) {
  const root = mkdtempSync(join(tmpdir(), 'fatiao-guide-first-'))
  roots.push(root)
  // Minimal enabled-pack marker: listPluginJobs' filter needs the dir to exist.
  mkdirSync(join(root, 'agent', 'plugins', 'automation'), { recursive: true })
  if (indexItems !== undefined) {
    mkdirSync(join(root, 'sessions'), { recursive: true })
    writeFileSync(
      join(root, 'sessions', 'index.json'),
      JSON.stringify({ version: 1, items: indexItems, deleted: [] }),
      'utf8',
    )
  }
  return root
}
const boot = async (root) => {
  await call('setDataRoot', { root })
  lifecycle({ type: 'app-ready' })
  await settle()
}
const resetTimers = () => {
  // One install per process in the product, so a case boundary has to go through
  // the same teardown the host emits between profiles (otherwise the module's
  // "already armed" guard would leak from the previous case — which is exactly
  // what case (v) proves is correct within one root).
  lifecycle({ type: 'before-quit' })
  armed = []
  cleared = []
}

try {
  // ── (i) empty index ⇒ armed ─────────────────────────────────────────────
  {
    resetTimers()
    const root = makeRoot([])
    await boot(root)
    check('(i) mainChatLooksEmpty is true for an empty index', mainChatLooksEmpty(root) === true)
    check(
      '(i) an empty sessions index arms the one-shot first run',
      firstRuns().length === 1,
      JSON.stringify(armed.map((t) => t.ms)),
    )
    check(
      '(i) the first run waits GUIDE_FIRST_RUN_DELAY_MS (90s), not one tick',
      firstRuns()[0]?.ms === GUIDE_FIRST_RUN_DELAY_MS && GUIDE_FIRST_RUN_DELAY_MS === 90_000,
      String(firstRuns()[0]?.ms),
    )
    // The fresh install really did seed the guide row this one-shot will run.
    const row = call('getPluginJob', { id: GUIDE_JOB_ID })
    check('(i) the one-shot timer targets the seeded guide job', row?.id === GUIDE_JOB_ID, JSON.stringify(row))
  }

  // ── (ii) a real conversation ⇒ NOT armed ────────────────────────────────
  {
    resetTimers()
    const root = makeRoot([
      { sessionId: 's1', relativeDir: '20260101/0900', createdDate: '20260101', folderName: 'x', createdAt: 1, firstMessageAt: 2, title: 'hi' },
    ])
    await boot(root)
    check('(ii) mainChatLooksEmpty is false once a user message exists', mainChatLooksEmpty(root) === false)
    check('(ii) an existing conversation does NOT arm the one-shot run', firstRuns().length === 0, JSON.stringify(armed.map((t) => t.ms)))
  }

  // ── (iii) draft-only rows (tooling materialized, never sent) ⇒ armed ────
  {
    resetTimers()
    const root = makeRoot([
      { sessionId: 's2', relativeDir: '20260101/0910', createdDate: '20260101', folderName: 'y', createdAt: 1, draft: true },
    ])
    await boot(root)
    check('(iii) a draft-only index still counts as empty', mainChatLooksEmpty(root) === true)
    check('(iii) a draft-only profile arms the one-shot run', firstRuns().length === 1, JSON.stringify(armed.map((t) => t.ms)))
  }

  // ── (iv) missing index file ⇒ armed ─────────────────────────────────────
  {
    resetTimers()
    const root = makeRoot(undefined)
    await boot(root)
    check('(iv) a missing sessions/index.json is treated as empty', mainChatLooksEmpty(root) === true)
    check('(iv) a missing index arms the one-shot run', firstRuns().length === 1, JSON.stringify(armed.map((t) => t.ms)))
  }

  // ── (v) two app-ready events ⇒ exactly one timer ────────────────────────
  {
    resetTimers()
    const root = makeRoot([])
    await boot(root)
    lifecycle({ type: 'app-ready' })
    await settle()
    lifecycle({ type: 'app-ready' })
    await settle()
    check('(v) two app-ready events arm exactly one first-run timer', firstRuns().length === 1, JSON.stringify(armed.map((t) => t.ms)))
  }

  // ── (vi) before-quit clears the timer ───────────────────────────────────
  {
    resetTimers()
    const root = makeRoot([])
    await boot(root)
    const token = firstRuns()[0]
    check('(vi) fixture: the timer is armed before quit', !!token)
    lifecycle({ type: 'before-quit' })
    check('(vi) before-quit clears the armed first-run timer', !!token && cleared.includes(token), JSON.stringify(cleared.length))
  }
  // ── (vii) the armed callback really is the shared fire path ─────────────
  {
    resetTimers()
    const root = makeRoot([])
    await boot(root)
    const token = firstRuns()[0]
    hostCalls.length = 0
    await token.fn()
    await settle()
    const ensure = hostCalls.find((c) => c.name === 'ensureSessionDir')
    const run = hostCalls.find((c) => c.name === 'agentRun')
    check('(vii) the one-shot run goes through ensureSessionDir', !!ensure, JSON.stringify(hostCalls.map((c) => c.name)))
    check(
      '(vii) the one-shot run is the normal main-chat agent run (hiddenUserTurn)',
      !!run && run.args?.sessionId === 'main' && run.args?.hiddenUserTurn === true,
      JSON.stringify(run?.args),
    )
    lifecycle({ type: 'before-quit' })
  }
} finally {
  globalThis.setInterval = realSetInterval
  globalThis.setTimeout = realSetTimeout
  globalThis.clearTimeout = realClearTimeout
  for (const root of roots) {
    try {
      rmSync(root, { recursive: true, force: true })
    } catch {
      /* best-effort */
    }
  }
}

if (failures > 0) {
  console.error(`\n${failures} FAILED`)
  process.exit(1)
}
console.log('\nall good')
