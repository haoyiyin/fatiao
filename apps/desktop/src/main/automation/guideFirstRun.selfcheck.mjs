// automation/guideFirstRun.selfcheck.mjs — the RETIRED one-shot guide first run
// (#186-2 → #275).
//
// Run: node --import tsx apps/desktop/src/main/automation/guideFirstRun.selfcheck.mjs
// Ported from resources/plugins/automation/guideFirstRun.selfcheck.mjs.
//
// WHY: #186-2 armed a one-shot guide run ~90s after boot on a BRAND-NEW profile (the
// main chat had never held a user message). #275 retired it: the pack no longer
// schedules any work on its own, and a fresh bot greets its user from its own
// persona instead (`src/main/bots/firstGreeting.ts`).
//
// This gate is now a REVERSE regression gate. It drives the REAL backend through its
// REAL lifecycle hook with stubbed timers, and pins that the retired timer stays
// retired on every profile shape that used to arm it:
//
//   (i)   empty `sessions/index.json` ⇒ nothing armed, no hidden host run;
//   (ii)  an index row with a `firstMessageAt` ⇒ nothing armed;
//   (iii) a draft-only index (`draft: true`) ⇒ nothing armed;
//   (iv)  a missing index file (fresh install) ⇒ nothing armed;
//   (v)   two `app-ready` events in one process ⇒ still nothing armed;
//   (vi)  `before-quit` has nothing to clear (no timer was ever handed to it);
//   (vii) the `GUIDE_FIRST_RUN_DELAY_MS_` constant is not a live knob — no
//         `setTimeout` in the boot path receives it;
//   (viii) `mainChatLooksEmpty` survives as a PREDICATE ONLY (the bot greeting hook
//         reuses it) and does not schedule anything itself.
//
// Mutation contract (each turns this RED, by name):
//   - re-arming the one-shot run on `app-ready`: (i)/(iii)/(iv)/(vii);
//   - arming it only when the chat is NON-empty: (ii);
//   - arming a second one on a repeated `app-ready`: (v);
//   - dropping the teardown `clearTimeout`: (vi);
//   - making `mainChatLooksEmpty` do a host call or arm a timer: (viii).

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { register, mainChatLooksEmpty, GUIDE_FIRST_RUN_DELAY_MS } from './index.ts'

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
// setTimeout is how the one-shot run USED to be armed; setInterval is the 15s tick,
// which must not keep this process alive. clearTimeout is captured so (vi) can prove
// nothing was handed to a teardown that claims to clear the first run.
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
  lifecycle({ type: 'before-quit' })
  armed = []
  cleared = []
  hostCalls.length = 0
}
/** A boot that tried to greet on its own would show up as one of these. */
const guideHostCalls = () => hostCalls.filter((c) => c.name === 'agentRun' || c.name === 'ensureSessionDir')

const USER_ROW = { id: 'main', firstMessageAt: 1_700_000_000_000 }
const DRAFT_ROW = { id: 'main', draft: true }

try {
  // ── (i) an empty main chat arms NOTHING ──────────────────────────────────
  {
    resetTimers()
    const root = makeRoot([])
    await boot(root)
    check('(i) an empty sessions index arms no timer', armed.length === 0, JSON.stringify(armed.map((t) => t.ms)))
    check('(i) … and specifically not the retired 90s first-run timer', firstRuns().length === 0)
    check('(i) it makes no hidden host run on the user\'s behalf', guideHostCalls().length === 0, JSON.stringify(guideHostCalls().map((c) => c.name)))
    check('(i) the boot writes no pluginJobs.json at all', !existsSync(join(root, 'pluginJobs.json')))
  }

  // ── (ii) a profile that already talked arms NOTHING ─────────────────────
  {
    resetTimers()
    await boot(makeRoot([USER_ROW]))
    check('(ii) a used main chat arms no timer', armed.length === 0, JSON.stringify(armed.map((t) => t.ms)))
    check('(ii) … and not the 90s first-run timer either', firstRuns().length === 0)
    check('(ii) it makes no hidden host run', guideHostCalls().length === 0, JSON.stringify(guideHostCalls().map((c) => c.name)))
  }

  // ── (iii) a draft-only index arms NOTHING (it used to arm the run) ──────
  {
    resetTimers()
    await boot(makeRoot([DRAFT_ROW]))
    check('(iii) a draft-only profile arms no timer', armed.length === 0, JSON.stringify(armed.map((t) => t.ms)))
    check('(iii) … the retired 90s timer included', firstRuns().length === 0)
    check('(iii) a draft-only profile still makes no hidden host run', guideHostCalls().length === 0, JSON.stringify(guideHostCalls().map((c) => c.name)))
  }

  // ── (iv) a missing index (fresh install) arms NOTHING ───────────────────
  {
    resetTimers()
    const root = makeRoot(undefined)
    check('(iv) fixture: no sessions/index.json on disk', !existsSync(join(root, 'sessions', 'index.json')))
    await boot(root)
    check('(iv) a missing index arms no timer', armed.length === 0, JSON.stringify(armed.map((t) => t.ms)))
    check('(iv) … the retired 90s timer included', firstRuns().length === 0)
    check('(iv) a missing index makes no hidden host run', guideHostCalls().length === 0, JSON.stringify(guideHostCalls().map((c) => c.name)))
  }

  // ── (v) a repeated app-ready stays at zero ──────────────────────────────
  {
    resetTimers()
    const root = makeRoot([])
    await call('setDataRoot', { root })
    lifecycle({ type: 'app-ready' })
    lifecycle({ type: 'app-ready' })
    await settle()
    check('(v) two app-ready events arm nothing', armed.length === 0, JSON.stringify(armed.map((t) => t.ms)))
    check('(v) two app-ready events make no hidden host run', guideHostCalls().length === 0, JSON.stringify(guideHostCalls().map((c) => c.name)))
  }

  // ── (vi) before-quit never has a first-run timer to clear ───────────────
  {
    resetTimers()
    await boot(makeRoot([]))
    lifecycle({ type: 'before-quit' })
    check('(vi) before-quit cleared nothing (none was armed)', cleared.length === 0, JSON.stringify(cleared.length))
    check('(vi) the process is left with zero timers armed', armed.length === 0, JSON.stringify(armed.map((t) => t.ms)))
  }

  // ── (vii) the 90s constant is documentation, not a live schedule ────────
  {
    check('(vii) the retired delay constant kept its documented value', GUIDE_FIRST_RUN_DELAY_MS === 90_000, GUIDE_FIRST_RUN_DELAY_MS)
    const src = ['index.ts', 'store.ts', 'scheduler.ts', 'tools.ts']
      .map((f) => readFileSync(join(import.meta.dirname, f), 'utf8'))
      .join('\n')
    const offenders = [...src.matchAll(/setTimeout\([^)]*GUIDE_FIRST_RUN_DELAY_MS/g)].length
    check('(vii) no setTimeout in the host runtime still consumes GUIDE_FIRST_RUN_DELAY_MS', offenders === 0, offenders)
    check('(vii) no armGuideFirstRun helper survives', !/armGuideFirstRun/.test(src))
  }

  // ── (viii) the predicate survives for the bot greeting, and stays pure ──
  {
    resetTimers()
    check('(viii) empty index ⇒ mainChatLooksEmpty true', mainChatLooksEmpty(makeRoot([])) === true)
    check('(viii) missing index ⇒ mainChatLooksEmpty true', mainChatLooksEmpty(makeRoot(undefined)) === true)
    check('(viii) draft-only index ⇒ mainChatLooksEmpty true', mainChatLooksEmpty(makeRoot([DRAFT_ROW])) === true)
    check('(viii) a used main chat ⇒ mainChatLooksEmpty false', mainChatLooksEmpty(makeRoot([USER_ROW])) === false)
    check('(viii) the predicate arming a timer would be a leak', armed.length === 0, JSON.stringify(armed.map((t) => t.ms)))
    check('(viii) the predicate makes no host call', hostCalls.length === 0, JSON.stringify(hostCalls.map((c) => c.name)))
    check(
      '(viii) the predicate is read-only over sessions/index.json',
      /sessions['",\s]*['"]index\.json/.test(String(mainChatLooksEmpty)) && !/writeFileSync/.test(String(mainChatLooksEmpty)),
    )
    check('(viii) the predicate is still exported for the bot greeting hook', typeof mainChatLooksEmpty === 'function')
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
