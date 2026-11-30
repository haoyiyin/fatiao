// automation/guideSeed.selfcheck.mjs — the RETIRED default guide job (#183 → #275).
//
// Run: node apps/desktop/resources/plugins/automation/guideSeed.selfcheck.mjs
//
// WHY: #183 shipped a built-in "Getting started" automation row
// (`automation-guide-default`, daily 21:00, enabled) seeded once per install into
// `<dataRoot>/pluginJobs.json`. #275 removed that job: the app must not create a
// scheduled task on its own, on a fresh profile or on an upgraded one.
//
// So this gate is now a REVERSE regression gate. It drives the REAL backend
// through its REAL lifecycle hook (`app-ready`) against throwaway data roots,
// with the REAL timers stubbed, and pins:
//
//   (i)   a fresh data root seeds NOTHING — no store, no guide row, no timer;
//   (ii)  a legacy `pluginJobs.json` that still holds the shipped guide row has
//         it PRUNED on `app-ready`, and every user-created row in that same file
//         survives byte-for-byte (goal / schedule / enabled / nameKey / runs);
//   (iii) a user row that merely reuses the shipped NAME is not the shipped row
//         and survives — the match is the id, nothing else;
//   (iv)  a store that does not contain the guide is not rewritten at all;
//   (v)   the retired seed helper stays dead: `seedDefaultGuideJob()` returns
//         false and writes nothing, no matter how often it is called;
//   (vi)  the localized label still resolves in the UI client, and its copy is
//         intact in `locales.json` — a stale row left by an old build renders as
//         text, never as the raw key `plugin.automation.job.guide.name`.
//
// Mutation contract (each turns this RED, by the names printed here):
//   - seeding again on `app-ready`: (i) fresh / (v) retired seed;
//   - `seedDefaultGuideJob` upserting again: (v);
//   - dropping the prune, or filtering it on anything but the id: (ii);
//   - filtering the prune on the NAME: (iii);
//   - rewriting the store when nothing matched: (iv);
//   - re-arming the 90s first-run timer: (i);
//   - dropping `job.guide.name` from `locales.json` or from the client's
//     `nameKey` resolution: (vi).

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  register,
  seedDefaultGuideJob,
  pruneLegacyGuideJob,
  GUIDE_JOB_ID,
  GUIDE_JOB_NAME,
  GUIDE_JOB_NAME_KEY,
  GUIDE_FIRST_RUN_DELAY_MS,
  GUIDE_DAILY_AT,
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

// ── Bridge: capture the services + the lifecycle hook the host calls ──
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

// Stub the REAL timers: startTick() (and formerly the #186-2 one-shot first run)
// arm on 'app-ready' and must not keep this process alive. `armedTimeouts` is the
// evidence for (i): a retired feature must arm NOTHING.
const realSetInterval = globalThis.setInterval
const realSetTimeout = globalThis.setTimeout
const armedTimeouts = []
globalThis.setInterval = () => ({ __stub: true })
globalThis.setTimeout = (fn, ms) => {
  armedTimeouts.push({ fn, ms })
  return { __stub: true }
}

const roots = []
function makeRoot() {
  const root = mkdtempSync(join(tmpdir(), 'fatiao-guide-seed-'))
  roots.push(root)
  // Minimal enabled-pack marker: listPluginJobs' filter needs the dir to exist.
  mkdirSync(join(root, 'agent', 'plugins', 'automation'), { recursive: true })
  return root
}

const storePath = (root) => join(root, 'pluginJobs.json')
const writeItems = (root, items) =>
  writeFileSync(storePath(root), JSON.stringify({ version: 1, items }, null, 2), 'utf-8')
const readItems = (root) => {
  try {
    const json = JSON.parse(readFileSync(storePath(root), 'utf8'))
    return Array.isArray(json?.items) ? json.items : []
  } catch {
    return []
  }
}
const settle = () => new Promise((r) => realSetTimeout(r, 30))

/** A row the USER created through the automation UI — nothing to do with the guide. */
const userJob = (id, extra = {}) => ({
  id,
  kind: 'agent',
  pluginSlug: 'automation',
  botId: 'default',
  targetSession: 'main',
  name: 'Morning brief',
  goal: 'Summarize my inbox.',
  schedule: { kind: 'daily', dailyAt: '09:30' },
  enabled: true,
  lastRunAt: null,
  permissionMode: { approvals: 'skip' },
  ...extra,
})

/** The row #183 seeded on a brand-new install (shape copied from the shipped seed). */
const shippedGuideJob = () => ({
  id: GUIDE_JOB_ID,
  kind: 'agent',
  pluginSlug: 'automation',
  botId: 'default',
  targetSession: 'main',
  name: GUIDE_JOB_NAME,
  nameKey: GUIDE_JOB_NAME_KEY,
  goal: 'You are the built-in guide of this desktop agent.',
  schedule: { kind: 'daily', dailyAt: GUIDE_DAILY_AT },
  enabled: true,
  lastRunAt: null,
  permissionMode: { approvals: 'skip' },
})

try {
  // ── (i) a fresh data root seeds NOTHING ─────────────────────────────────
  {
    armedTimeouts.length = 0
    const root = makeRoot()
    await call('setDataRoot', { root })
    lifecycle({ type: 'app-ready' })
    await settle()

    check('(i) a fresh data root writes no pluginJobs.json at all', !existsSync(storePath(root)), storePath(root))
    check('(i) the fresh data root lists zero jobs', readItems(root).length === 0, JSON.stringify(readItems(root).map((j) => j.id)))
    check('(i) no defaults.json seed stamp is written any more', !existsSync(join(root, 'defaults.json')))
    check(
      '(i) a fresh profile arms no first-run timer any more (#186-2 retired with the job)',
      armedTimeouts.length === 0,
      JSON.stringify(armedTimeouts.map((t) => t.ms)),
    )
    check(
      '(i) the retired 90s delay is unreachable from the boot path',
      armedTimeouts.every((t) => t.ms !== GUIDE_FIRST_RUN_DELAY_MS) && GUIDE_FIRST_RUN_DELAY_MS === 90_000,
      JSON.stringify(armedTimeouts.map((t) => t.ms)),
    )
    check(
      '(i) the listed jobs never contain the shipped guide id',
      !call('listPluginJobs', {}).some((j) => j.id === GUIDE_JOB_ID),
      JSON.stringify(call('listPluginJobs', {}).map((j) => j.id)),
    )
    check('(i) seedDefaultGuideJob reports "nothing seeded"', seedDefaultGuideJob() === false, 'returned true')
    check('(i) ... and that call wrote no store', !existsSync(storePath(root)))
  }

  // ── (ii) legacy store: the guide row is pruned, the user's rows survive ──
  {
    armedTimeouts.length = 0
    const root = makeRoot()
    writeItems(root, [
      shippedGuideJob(),
      userJob('pj_user_daily'),
      userJob('pj_user_weekly', {
        name: 'Weekly review',
        schedule: { kind: 'weekly', days: [1, 3, 5], at: '18:15' },
        nameKey: 'plugin.automation.job.user.name',
        runs: [{ at: 1_700_000_000_000, status: 'ok' }],
      }),
      userJob('pj_user_off', { name: 'Paused one', enabled: false }),
      userJob('pj_other_bot', { botId: 'helper', targetSession: 'new' }),
    ])
    const before = readItems(root)
    const keep = new Map(before.filter((j) => j.id !== GUIDE_JOB_ID).map((j) => [j.id, JSON.stringify(j)]))

    await call('setDataRoot', { root })
    lifecycle({ type: 'app-ready' })
    await settle()

    const after = readItems(root)
    check(
      '(ii) fixture: the store held the shipped guide row',
      before.some((j) => j.id === GUIDE_JOB_ID),
      JSON.stringify(before.map((j) => j.id)),
    )
    check(
      '(ii) app-ready pruned the shipped guide row',
      !readItems(root).some((j) => j.id === GUIDE_JOB_ID),
      JSON.stringify(after.map((j) => j.id)),
    )
    check('(ii) every user row survived', after.length === before.length - 1, `${before.length}→${after.length}`)
    check(
      '(ii) the surviving rows are unchanged (goal/schedule/enabled/runs/nameKey)',
      after.every((j) => keep.get(j.id) === JSON.stringify(j)),
      after.map((j) => j.id).join(','),
    )
    check('(ii) a disabled user row stays disabled', after.find((j) => j.id === 'pj_user_off')?.enabled === false)
    check("(ii) another bot's row is untouched", after.find((j) => j.id === 'pj_other_bot')?.botId === 'helper')
    check('(ii) the store keeps the {version:1, items} shape', JSON.parse(readFileSync(storePath(root), 'utf8')).version === 1)
    check(
      '(ii) pruning seeds no replacement row',
      after.every((j) => j.id !== GUIDE_JOB_ID && !/guide/i.test(String(j.nameKey ?? ''))),
      after.map((j) => j.id).join(','),
    )
    check('(ii) pruning arms no timer', armedTimeouts.length === 0, JSON.stringify(armedTimeouts.map((t) => t.ms)))
    check('(ii) pruning is idempotent (second call removes nothing)', pruneLegacyGuideJob().length === 0)
  }

  // ── (iii) same NAME, different id ⇒ a user row, never pruned ────────────
  {
    armedTimeouts.length = 0
    const root = makeRoot()
    writeItems(root, [
      userJob('pj_user_mine', { name: GUIDE_JOB_NAME, nameKey: GUIDE_JOB_NAME_KEY, goal: 'My own daily nudge.' }),
    ])
    await call('setDataRoot', { root })
    lifecycle({ type: 'app-ready' })
    await settle()
    const after = readItems(root)
    check(
      '(iii) a user row that reuses the shipped name/nameKey survives',
      after.length === 1 && after[0].id === 'pj_user_mine',
      JSON.stringify(after.map((j) => j.id)),
    )
    check('(iii) that row keeps its own goal', after[0]?.goal === 'My own daily nudge.', after[0]?.goal)
    check('(iii) the prune match is the id alone, not the name', !/name\s*===/.test(String(pruneLegacyGuideJob)))
  }

  // ── (iv) a store with no guide row is not rewritten ─────────────────────
  {
    armedTimeouts.length = 0
    const root = makeRoot()
    writeItems(root, [userJob('pj_user_keep')])
    const rawBefore = readFileSync(storePath(root), 'utf8')
    await call('setDataRoot', { root })
    lifecycle({ type: 'app-ready' })
    await settle()
    check('(iv) the file is byte-identical after a no-op boot', readFileSync(storePath(root), 'utf8') === rawBefore)
    check(
      '(iv) the only row is still the user row',
      readItems(root).length === 1 && readItems(root)[0].id === 'pj_user_keep',
      JSON.stringify(readItems(root).map((j) => j.id)),
    )
    check('(iv) prune reports an empty removed list when nothing matched', pruneLegacyGuideJob().length === 0)
  }

  // ── (v) the retired seed helper is dead ───────────────────────────────────
  {
    armedTimeouts.length = 0
    const root = makeRoot()
    await call('setDataRoot', { root })
    const r1 = seedDefaultGuideJob()
    const r2 = seedDefaultGuideJob()
    await settle()
    check('(v) seedDefaultGuideJob returns false', r1 === false && r2 === false, `${r1}/${r2}`)
    check('(v) seedDefaultGuideJob writes no store', !existsSync(storePath(root)))
    check('(v) seedDefaultGuideJob writes no defaults.json stamp', !existsSync(join(root, 'defaults.json')))
    check('(v) seedDefaultGuideJob arms no timer', armedTimeouts.length === 0, JSON.stringify(armedTimeouts.map((t) => t.ms)))
    check('(v) seedDefaultGuideJob leaves the job list empty', call('listPluginJobs', {}).length === 0)
  }

  // ── (vi) an old row renders as its label, never as the raw key ────────────
  {
    const SHIPPED = ['zh', 'en', 'ja', 'ko', 'ru', 'vi', 'ar', 'es', 'zh-hant']
    const locales = JSON.parse(readFileSync(join(import.meta.dirname, 'locales.json'), 'utf8'))
    const missing = SHIPPED.filter((l) => typeof locales[l]?.['job.guide.name'] !== 'string')
    check('(vi) every shipped locale still carries job.guide.name', missing.length === 0, missing.join(','))
    check('(vi) the en copy equals the stored neutral name', locales.en?.['job.guide.name'] === GUIDE_JOB_NAME, locales.en?.['job.guide.name'])
    check('(vi) the zh copy is 新手指引', locales.zh?.['job.guide.name'] === '新手指引', locales.zh?.['job.guide.name'])
    check(
      '(vi) no localized name carries the hour (the schedule column owns it)',
      SHIPPED.every((l) => !/\d{1,2}:\d{2}/.test(String(locales[l]?.['job.guide.name'] ?? ''))),
      SHIPPED.filter((l) => /\d{1,2}:\d{2}/.test(String(locales[l]?.['job.guide.name'] ?? ''))).join(','),
    )
    const src = readFileSync(join(import.meta.dirname, 'ui', 'client.js'), 'utf8')
    check('(vi) the name column still resolves job.nameKey through t()', /job\.nameKey\s*\?\s*t\(job\.nameKey\)/.test(src))
    check('(vi) the name column still falls back to the stored name', /!==\s*job\.nameKey/.test(src))
  }
} finally {
  globalThis.setInterval = realSetInterval
  globalThis.setTimeout = realSetTimeout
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
