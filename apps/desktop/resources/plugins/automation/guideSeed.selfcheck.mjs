// automation/guideSeed.selfcheck.mjs — the shipped default guide job (#183).
//
// Run: node apps/desktop/resources/plugins/automation/guideSeed.selfcheck.mjs
//
// WHY: #183 turns the guide into this pack's DEFAULT automation job (visible,
// editable, disableable, enabled at first launch) that fires into the main chat
// at 21:00 every day. This gate drives the REAL backend through its REAL
// lifecycle hook (`app-ready`) against throwaway data roots, and pins:
//
//   (i)   fresh data root ⇒ exactly one guide row, enabled, daily 21:00, NO
//         `timeZone` key, kind 'agent', permissionMode skip, and a written
//         `defaults.json` stamp;
//   (ii)  marker present ⇒ no second row, and a USER-DELETED row never comes
//         back;
//   (iii) `pluginJobs.json` wiped (a reinstall: the manifest purges "jobs") ⇒
//         the row is seeded again;
//   (iv)  the goal teaches the five topics, carries the `ui-locale` language
//         clause with the zh fallback, and is not an inventory of what happens
//         to be installed;
//   (v)   seeding twice in one process does not duplicate the row.
//
// Mutation contract: seeding unconditionally, seeding without the marker,
// seeding only on a missing marker (which would break (iii)), or dropping
// `timeZone`-free daily schedule all turn this RED.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { register, seedDefaultGuideJob, GUIDE_JOB_ID, GUIDE_DAILY_AT } from './backend.js'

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

// Stub the real timer: startTick() runs on 'app-ready' and must not keep the
// process alive (the tick itself is covered by backend.selfcheck.mjs).
const realSetInterval = globalThis.setInterval
const realSetTimeout = globalThis.setTimeout
globalThis.setInterval = () => ({ __stub: true })

const roots = []
function makeRoot() {
  const root = mkdtempSync(join(tmpdir(), 'fatiao-guide-seed-'))
  roots.push(root)
  // Minimal enabled-pack marker: listPluginJobs' filter needs the dir to exist.
  mkdirSync(join(root, 'agent', 'plugins', 'automation'), { recursive: true })
  return root
}

const storePath = (root) => join(root, 'pluginJobs.json')
const readItems = (root) => {
  try {
    const json = JSON.parse(readFileSync(storePath(root), 'utf8'))
    return Array.isArray(json?.items) ? json.items : []
  } catch {
    return []
  }
}
const readMarker = (root) => {
  try {
    return JSON.parse(readFileSync(join(root, 'defaults.json'), 'utf8'))
  } catch {
    return null
  }
}
const settle = () => new Promise((r) => realSetTimeout(r, 30))

try {
  // ── (i) fresh data root ⇒ exactly one seeded row ────────────────────────
  const root1 = makeRoot()
  await call('setDataRoot', { root: root1 })
  lifecycle({ type: 'app-ready' })
  await settle()

  const seeded = readItems(root1)
  check('(i) fresh data root seeds exactly one guide row', seeded.length === 1, JSON.stringify(seeded.map((j) => j.id)))
  const guide = seeded[0] ?? {}
  check('(i) the row uses the stable guide id', guide.id === GUIDE_JOB_ID, guide.id)
  check('(i) kind is agent (a full agent turn, not a plugin tool)', guide.kind === 'agent', guide.kind)
  check('(i) the row ships enabled', guide.enabled === true, guide.enabled)
  check('(i) schedule kind is daily', guide.schedule?.kind === 'daily', JSON.stringify(guide.schedule))
  check('(i) dailyAt is 21:00', guide.schedule?.dailyAt === '21:00' && GUIDE_DAILY_AT === '21:00', JSON.stringify(guide.schedule))
  check(
    '(i) the schedule carries NO timeZone key (machine local zone)',
    !!guide.schedule && !Object.prototype.hasOwnProperty.call(guide.schedule, 'timeZone'),
    JSON.stringify(guide.schedule),
  )
  check('(i) permissionMode is skip', guide.permissionMode?.approvals === 'skip', JSON.stringify(guide.permissionMode))
  check('(i) the stored name carries the hour', typeof guide.name === 'string' && guide.name.includes('21:00'), guide.name)
  check('(i) the row passes the pack validator round-trip', guide.pluginSlug === 'automation' && Array.isArray(guide.runs), JSON.stringify(guide.pluginSlug))
  const marker1 = readMarker(root1)
  check('(i) defaults.json carries a numeric guideSeededAt', !!marker1 && typeof marker1.guideSeededAt === 'number', JSON.stringify(marker1))

  // ── (ii) marker present ⇒ no second row; a user-deleted row stays dead ──
  lifecycle({ type: 'app-ready' })
  await settle()
  check('(ii) a second app-ready does not add a second row', readItems(root1).length === 1, JSON.stringify(readItems(root1).map((j) => j.id)))
  await call('removePluginJob', { id: GUIDE_JOB_ID })
  check('(ii) fixture: the user deleted the guide row', readItems(root1).length === 0)
  lifecycle({ type: 'app-ready' })
  await settle()
  check('(ii) a user-deleted guide row does NOT come back', readItems(root1).length === 0, JSON.stringify(readItems(root1).map((j) => j.id)))
  check('(ii) the marker survived the delete-and-reopen', typeof readMarker(root1)?.guideSeededAt === 'number')

  // ── (iii) store wiped (reinstall) ⇒ seeded again ────────────────────────
  rmSync(storePath(root1), { force: true })
  check('(iii) fixture: pluginJobs.json is gone', !existsSync(storePath(root1)))
  lifecycle({ type: 'app-ready' })
  await settle()
  const reseeded = readItems(root1)
  check('(iii) a reinstalled pack re-seeds the guide row', reseeded.length === 1 && reseeded[0].id === GUIDE_JOB_ID, JSON.stringify(reseeded.map((j) => j.id)))
  check('(iii) the re-seeded row keeps the shipped schedule', reseeded[0]?.schedule?.dailyAt === '21:00' && reseeded[0]?.enabled === true, JSON.stringify(reseeded[0]?.schedule))

  // ── (iv) the goal text ──────────────────────────────────────────────────
  const goal = String(reseeded[0]?.goal ?? '')
  // "The four topics" of the plan = plugin / skill / UI language / real work +
  // the artifact/export loop.
  for (const [label, needle] of [
    ['making a plugin', 'plugin.json'],
    ['making a skill', 'SKILL.md'],
    ['switching the UI language', 'UI language'],
    ['real work on the computer', 'real work on the computer'],
    ['the artifact/export loop', 'artifact'],
  ]) {
    check(`(iv) the goal covers ${label}`, goal.includes(needle), goal.slice(0, 200))
  }
  check('(iv) the goal names the export targets', /docx/.test(goal) && /xlsx/.test(goal) && /pptx/.test(goal) && /pdf/i.test(goal))
  check('(iv) the goal carries the ui-locale path', goal.includes(join(root1, 'ui-locale')), goal.slice(-400))
  check('(iv) the goal states the zh fallback', /unreadable, use zh/.test(goal), goal.slice(-400))
  check('(iv) the goal forbids an inventory', /Do NOT list, count or advertise/.test(goal))
  // No installed PLUGIN may be advertised, and no line may name two installed
  // SKILLS (a doc pointer is fine, a catalogue is not).
  {
    const here = import.meta.dirname
    const pluginSlugs = readdirSync(join(here, '..'), { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name !== 'automation' && !d.name.startsWith('locale-'))
      .map((d) => d.name)
    const skillSlugs = readdirSync(join(here, '..', '..', 'skills'), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
    const tokenRe = (slug) => new RegExp(`(?<![\\w-])${slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`)
    const namedPlugins = pluginSlugs.filter((s) => tokenRe(s).test(goal))
    check('(iv) the goal advertises no installed plugin', namedPlugins.length === 0, namedPlugins.join(','))
    const worstLine = goal
      .split('\n')
      .map((line) => skillSlugs.filter((s) => tokenRe(s).test(line)))
      .reduce((max, hits) => (hits.length > max.length ? hits : max), [])
    check('(iv) no line is a skill inventory (≤1 installed skill slug)', worstLine.length <= 1, worstLine.join(','))
  }

  // ── (v) seeding twice in one process does not duplicate ─────────────────
  {
    const root2 = makeRoot()
    await call('setDataRoot', { root: root2 })
    lifecycle({ type: 'app-ready' })
    await settle()
    check('(v) fixture: the second root seeded once', readItems(root2).length === 1)
    const again1 = seedDefaultGuideJob()
    const again2 = seedDefaultGuideJob()
    check('(v) re-running the seed returns false (already seeded)', again1 === false && again2 === false, `${again1}/${again2}`)
    check('(v) seeding twice in one process keeps exactly one row', readItems(root2).length === 1, JSON.stringify(readItems(root2).map((j) => j.id)))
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
