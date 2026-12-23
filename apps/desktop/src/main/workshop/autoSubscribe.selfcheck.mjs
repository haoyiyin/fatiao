#!/usr/bin/env node
/**
 * autoSubscribe selfcheck — run from worktree root:
 *   node apps/desktop/src/main/workshop/autoSubscribe.selfcheck.mjs
 *
 * Imports the REAL autoSubscribe.ts via Node typeless ESM with the same
 * resolve hook as workshop.selfcheck.mjs. No electron, no steamworks.js, no
 * Steam — Steam interaction is stubbed through the DI getClient seam.
 *
 * Covers:
 *  - parseCatalog: shape garbage → null; bad entries dropped; good entries kept
 *  - isFreshInstall: no agent dirs = fresh; either dir present = not fresh
 *  - computeAutoSubPlan / countTombstoned: tombstone skip + map dedup + itemId dedup
 *  - resolveBundledCatalog: packaged resourcesPath candidate; walk-up candidate
 *  - end-to-end autoSubscribeWorkshopCatalog (DI):
 *      fresh + Steam OK       → subscribes plan, writes marker
 *      fresh + Steam null     → deferred summary, retried on the next launch
 *      crash-safety           → final marker exists before first subscribe call
 *      agreement error        → early stop, remaining counted failed
 *      not fresh              → attempted:false, no marker, no Steam calls
 *      already-subscribed bit → alreadySubscribed counted, subscribe NOT called
 *      tombstoned slug        → never subscribed
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join as joinPath } from 'node:path'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(
        pathToFileURL(joinPath(process.cwd(), 'packages/shared/src/index.ts')).href,
        context,
      )
    }
    if (specifier === 'zod') {
      return {
        url: 'data:text/javascript,' + encodeURIComponent("const zf = function(){}; export const z = new Proxy(zf, { get: () => z, apply: () => z })"),
        shortCircuit: true,
      }
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.includes('/node_modules/zod/')) {
      return {
        url: 'data:text/javascript,' + encodeURIComponent("export const z = new Proxy(function(){}, { get: () => z, apply: () => z })"),
        shortCircuit: true,
      }
    }
    if (url.startsWith('data:text/javascript,')) {
      return { format: 'module', source: decodeURIComponent(url.slice('data:text/javascript,'.length)), shortCircuit: true }
    }
    return nextLoad(url, context)
  },
})

const { parseCatalog, isFreshInstall, computeAutoSubPlan, countTombstoned, resolveBundledCatalog, autoSubscribeWorkshopCatalog, AUTO_SUBSCRIBE_MARKER, AUTO_SUBSCRIBE_SKIP_PLUGINS, BUNDLED_WITHOUT_WORKSHOP_ITEM } = await import('./autoSubscribe.ts')

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

const tmp = mkdtempSync(joinPath(tmpdir(), 'fatiao-autosub-'))

/** Shared DI args: catalog under <root>/resources/workshop, no resourcesPath. */
function arguments0(root, catalogF) {
  return {
    existsAt: (p) => p === catalogF || existsSync(p) || p === joinPath(root, 'resources', 'workshop', 'catalog.json'),
    readTextAt: (p) => (p === joinPath(root, 'resources', 'workshop', 'catalog.json') ? readFileSync(catalogF, 'utf-8') : readFileSync(p, 'utf-8')),
    processResourcesPath: undefined,
    selfDir: root,
    cwd: root,
  }
}

try {
  // ── parseCatalog ──
  check('parseCatalog: not JSON → null', parseCatalog('{nope') === null)
  check('parseCatalog: array → null', parseCatalog('[]') === null)
  check('parseCatalog: wrong version → null', parseCatalog('{"version":2,"skills":{}}') === null)

  const good = parseCatalog(JSON.stringify({
    version: 1,
    skills: { 'agent-browser': '3785631586', 'Bad Slug': '111', 'ok-slug': 'not-a-number' },
    plugins: { knowledge: '3794954617' },
  }))
  check('parseCatalog: good entries survive', good !== null && good.skills['agent-browser'] === '3785631586' && good.plugins.knowledge === '3794954617')
  check('parseCatalog: bad slug dropped', good !== null && good.skills['Bad Slug'] === undefined)
  check('parseCatalog: bad itemId dropped', good !== null && good.skills['ok-slug'] === undefined)

  const empty = parseCatalog(JSON.stringify({ version: 1 }))
  check('parseCatalog: missing buckets tolerated', empty !== null && Object.keys(empty.skills).length === 0 && Object.keys(empty.plugins).length === 0)
  check('parseCatalog: skills array → null', parseCatalog(JSON.stringify({ version: 1, skills: [] })) === null)

  // ── isFreshInstall ──
  const fresh = joinPath(tmp, 'fresh-root')
  mkdirSync(fresh, { recursive: true })
  check('isFreshInstall: empty dataRoot → true', isFreshInstall(fresh, existsSync))
  mkdirSync(joinPath(fresh, 'agent', 'plugins'), { recursive: true })
  check('isFreshInstall: agent/plugins exists → false', isFreshInstall(fresh, existsSync) === false)

  const fresh2 = joinPath(tmp, 'fresh-root2')
  mkdirSync(joinPath(fresh2, 'agent', 'skills'), { recursive: true })
  check('isFreshInstall: agent/skills alone → false', isFreshInstall(fresh2, existsSync) === false)

  // ── plan ──
  const catalog = { version: 1, skills: { a: '101', b: '102' }, plugins: { c: '201', d: '201' } }
  const plan = computeAutoSubPlan(catalog, new Set(['b']), new Set(), {})
  check('plan: tombstoned skill skipped', plan.length === 2 && plan.some((p) => p.kind === 'skill' && p.slug === 'a') && plan.every((p) => p.slug !== 'b'))
  check('plan: tombstone counted', countTombstoned(catalog, new Set(['b']), new Set(['zz'])) === 1)
  check('plan: duplicate itemId deduped (d not planned)', plan.filter((p) => p.itemId === '201').length === 1)
  const plan2 = computeAutoSubPlan(catalog, new Set(), new Set(), { '102': { kind: 'skill', slug: 'b' } })
  check('plan: existing map entry skipped', plan2.every((p) => p.itemId !== '102'))
  check('plan: AUTO_SUBSCRIBE_SKIP_PLUGINS has windows', AUTO_SUBSCRIBE_SKIP_PLUGINS.has('windows'))
  check('plan: AUTO_SUBSCRIBE_SKIP_PLUGINS has desktop-pet (workshop-only, not bundled)', AUTO_SUBSCRIBE_SKIP_PLUGINS.has('desktop-pet'))
  check('plan: AUTO_SUBSCRIBE_SKIP_PLUGINS has tavern (pure workshop plugin: no bundle, no auto-subscribe)', AUTO_SUBSCRIBE_SKIP_PLUGINS.has('tavern'))
  // 2026-10-02 (user decision): the heavy payload packs left the bundle AND the auto-subscribe
  // plan — workshop panel manual install only. They must NOT sit in the real catalog plan either.
  // #31: knowledge is workshop-only (not bundled, not auto-subscribed).
  // it joins the other bundled packs: bundled AND auto-subscribed — hence asserted absent below.
  check('plan: AUTO_SUBSCRIBE_SKIP_PLUGINS has crawl4ai (workshop-only: payload pack, bundle shrink)', AUTO_SUBSCRIBE_SKIP_PLUGINS.has('crawl4ai'))
  check('plan: AUTO_SUBSCRIBE_SKIP_PLUGINS includes knowledge (#31 workshop-only)', AUTO_SUBSCRIBE_SKIP_PLUGINS.has('knowledge'))
  check('plan: AUTO_SUBSCRIBE_SKIP_PLUGINS has proactive (workshop-only, not bundled)', AUTO_SUBSCRIBE_SKIP_PLUGINS.has('proactive'))
  check('plan: AUTO_SUBSCRIBE_SKIP_PLUGINS has cf-publish (workshop-only: payload pack, bundle shrink)', AUTO_SUBSCRIBE_SKIP_PLUGINS.has('cf-publish'))
  check('plan: AUTO_SUBSCRIBE_SKIP_PLUGINS has ddgs (workshop-only: search payload pack, bundle shrink)', AUTO_SUBSCRIBE_SKIP_PLUGINS.has('ddgs'))
  check('plan: AUTO_SUBSCRIBE_SKIP_PLUGINS has web (workshop-only: replaced by the web-search skill)', AUTO_SUBSCRIBE_SKIP_PLUGINS.has('web'))
  check('plan: AUTO_SUBSCRIBE_SKIP_PLUGINS omits browser (ships + auto-subscribes)', !AUTO_SUBSCRIBE_SKIP_PLUGINS.has('browser'))
  check('plan: AUTO_SUBSCRIBE_SKIP_PLUGINS omits file (ships + auto-subscribes)', !AUTO_SUBSCRIBE_SKIP_PLUGINS.has('file'))
  check('plan: AUTO_SUBSCRIBE_SKIP_PLUGINS omits agent-phone (ships + auto-subscribes)', !AUTO_SUBSCRIBE_SKIP_PLUGINS.has('agent-phone'))
  const winCatalog = { version: 1, skills: {}, plugins: { windows: '3790848624', knowledge: '3794954617' } }
  const winPlan = computeAutoSubPlan(winCatalog, new Set(), new Set(), {})
  check('plan: windows skipped (随包不带，工坊可装)', winPlan.every((p) => p.slug !== 'windows') && !winPlan.some((p) => p.slug === 'knowledge'))
  const webCatalog = { version: 1, skills: {}, plugins: { browser: '3797420598', file: '3797420928', knowledge: '3794954617' } }
  const webPlan = computeAutoSubPlan(webCatalog, new Set(), new Set(), {})
  check('plan: browser planned (随包 + 工坊订阅)', webPlan.some((p) => p.slug === 'browser' && p.itemId === '3797420598'))
  check('plan: file planned (随包 + 工坊订阅)', webPlan.some((p) => p.slug === 'file' && p.itemId === '3797420928'))
  // Real catalog still ships windows — plan must not auto-subscribe it
  try {
    const realRaw = readFileSync(joinPath(process.cwd(), 'apps/desktop/resources/workshop/catalog.json'), 'utf-8')
    const realCat = parseCatalog(realRaw)
    check('catalog still has plugins.windows 3790848624', realCat !== null && realCat.plugins.windows === '3790848624')
    // #251: the `agents` pack is retired (its channels are host code under
    // `src/main/bots/channels/`), so its catalog entry must be gone too — a
    // surviving itemId would auto-subscribe a pack that no longer exists.
    check('catalog has NO plugins.agents (pack retired in #251)', realCat !== null && !('agents' in realCat.plugins))
    if (realCat) {
      const realPlan = computeAutoSubPlan(realCat, new Set(), new Set(), {})
      check('plan from real catalog must NOT include windows', realPlan.every((p) => p.slug !== 'windows'))
      // Pure workshop plugins are never pulled in automatically — the user
      // subscribes from the workshop panel. Their catalog entry stays only as
      // the publication registry.
      check('plan from real catalog must NOT include tavern', realPlan.every((p) => p.slug !== 'tavern'))
      check('plan from real catalog must NOT include desktop-pet', realPlan.every((p) => p.slug !== 'desktop-pet'))
      check('plan from real catalog must NOT include crawl4ai plugin (workshop-only now)', realPlan.every((p) => !(p.kind === 'plugin' && p.slug === 'crawl4ai')))
      check('plan from real catalog must omit knowledge plugin (#31 workshop-only)', !realPlan.some((p) => p.kind === 'plugin' && p.slug === 'knowledge'))
      check('plan from real catalog must omit proactive plugin (workshop-only)', !realPlan.some((p) => p.kind === 'plugin' && p.slug === 'proactive'))
      check('catalog keeps plugins.proactive 3829383254 (publication registry only)', realCat !== null && realCat.plugins.proactive === '3829383254')
      check('plan from real catalog must NOT include cf-publish plugin (workshop-only now)', realPlan.every((p) => !(p.kind === 'plugin' && p.slug === 'cf-publish')))
      check('plan from real catalog must NOT include ddgs plugin (workshop-only now)', realPlan.every((p) => !(p.kind === 'plugin' && p.slug === 'ddgs')))
      check('catalog keeps plugins.ddgs 3805005620 (publication registry only)', realCat !== null && realCat.plugins.ddgs === '3805005620')
      check('plan from real catalog must NOT include web plugin (workshop-only now)', realPlan.every((p) => !(p.kind === 'plugin' && p.slug === 'web')))
      check('catalog keeps plugins.crawl4ai 3805005675 (publication registry only)', realCat !== null && realCat.plugins.crawl4ai === '3805005675')
      check('catalog keeps plugins.knowledge 3790848051 (publication registry only)', realCat !== null && realCat.plugins.knowledge === '3790848051')
      check('catalog keeps plugins.cf-publish 3810305810 (publication registry only)', realCat !== null && realCat.plugins['cf-publish'] === '3810305810')
      // The bundled crawl4ai SKILL is the one that auto-subscribes (the plugin of the same name does not).
      check('catalog has skills.crawl4ai 3796615340 (bundled skill)', realCat !== null && realCat.skills.crawl4ai === '3796615340')
      check('plan from real catalog includes crawl4ai skill (bundled + auto-subscribed)', realPlan.some((p) => p.kind === 'skill' && p.slug === 'crawl4ai' && p.itemId === '3796615340'))
      // web-search (hec-ovi/websearch-skill) replaced the ddgs plugin as the bundled search capability.
      check('catalog has skills.web-search 3811817455 (bundled skill)', realCat !== null && realCat.skills['web-search'] === '3811817455')
      check('plan from real catalog includes web-search skill (bundled + auto-subscribed)', realPlan.some((p) => p.kind === 'skill' && p.slug === 'web-search' && p.itemId === '3811817455'))
      check('plan from real catalog must NOT include agents (pack retired in #251)', realPlan.every((p) => p.slug !== 'agents'))
      check('catalog has NO plugins.memory (host capability since #118)', realCat !== null && !('memory' in realCat.plugins))
      check('catalog has NO plugins.automation (host capability since #118)', realCat !== null && !('automation' in realCat.plugins))
      check('plan from real catalog must NOT include memory/automation (host capabilities)', realPlan.every((p) => p.slug !== 'memory' && p.slug !== 'automation'))
      // 手机号 (agent-phone): bundled with the app AND auto-subscribed, like agent-bot — the
      // subscription is what carries updates to an installed user, so the workshop item must stay
      // byte-identical to resources/plugins/agent-phone (re-upload whenever the bundled pack changes).
      check('catalog has plugins.agent-phone 3811317838', realCat !== null && realCat.plugins['agent-phone'] === '3811317838')
      check('plan from real catalog includes agent-phone (bundled + auto-subscribed)', realPlan.some((p) => p.slug === 'agent-phone' && p.itemId === '3811317838'))
      // Pack classification is a closed three-way partition. A bundled pack has
      // exactly two legal homes: the auto-subscribe plan (bundled + has a workshop
      // item) or BUNDLED_WITHOUT_WORKSHOP_ITEM (app-only: rides the installer, no
      // workshop channel yet). Falling outside both means a pack Steam never
      // updates; sitting in two means the declaration contradicts itself.
      {
        const dir = joinPath(process.cwd(), 'apps/desktop/resources/plugins')
        const onDisk = new Set(readdirSync(dir, { withFileTypes: true })
          .filter((e) => e.isDirectory() && existsSync(joinPath(dir, e.name, 'plugin.json')))
          .map((e) => e.name))
        // "Ships" must mean the declared bundle, not "whatever is on disk today".
        // EXPECTED_BUNDLED is owned by check-crossplatform-config.selfcheck.mjs, whose
        // (e1) already pins it to on-disk minus AUTO_SUBSCRIBE_SKIP_PLUGINS — so read it
        // instead of duplicating a second list that could drift from the installer.
        const xplat = readFileSync(joinPath(process.cwd(), 'apps/desktop/scripts/check-crossplatform-config.selfcheck.mjs'), 'utf-8')
        const decl = xplat.match(/const EXPECTED_BUNDLED = \[([\s\S]*?)\]/)
        const expectedBundled = new Set(decl ? [...decl[1].matchAll(/'([\w-]+)'/g)].map((m) => m[1]) : [])
        check('pack classification: EXPECTED_BUNDLED parsed (non-empty)', expectedBundled.size > 0 && onDisk.size > 0)

        const planned = new Set(realPlan.filter((pl) => pl.kind === 'plugin').map((pl) => pl.slug))
        const unaccounted = [...expectedBundled].filter((s) =>
          !planned.has(s) && !AUTO_SUBSCRIBE_SKIP_PLUGINS.has(s) && !BUNDLED_WITHOUT_WORKSHOP_ITEM.has(s))
        if (unaccounted.length) console.log('    bundled but neither auto-subscribed nor app-only:', unaccounted.join(', '))
        check('every bundled pack is auto-subscribed, app-only, or workshop-only', unaccounted.length === 0 && expectedBundled.size > 0)

        const overlaps = [...BUNDLED_WITHOUT_WORKSHOP_ITEM].filter((s) => planned.has(s) || AUTO_SUBSCRIBE_SKIP_PLUGINS.has(s))
        if (overlaps.length) console.log('    app-only but also planned or workshop-only:', overlaps.join(', '))
        check('app-only set is disjoint from the plan and from AUTO_SUBSCRIBE_SKIP_PLUGINS', overlaps.length === 0)

        const notShipped = [...BUNDLED_WITHOUT_WORKSHOP_ITEM].filter((s) => !expectedBundled.has(s))
        if (notShipped.length) console.log('    app-only but not bundled (does not ship):', notShipped.join(', '))
        check('every app-only pack is in EXPECTED_BUNDLED (app-only implies it ships)', notShipped.length === 0)

        const missingOnDisk = [...BUNDLED_WITHOUT_WORKSHOP_ITEM].filter((s) => !onDisk.has(s))
        if (missingOnDisk.length) console.log('    app-only slug with no pack on disk:', missingOnDisk.join(', '))
        check('every app-only slug exists in resources/plugins (no stale slug points at nothing)', missingOnDisk.length === 0)
      }
    }
  } catch {}
  check('plan: locale-ar not skipped', (() => {
    const c = { version: 1, skills: {}, plugins: { 'locale-ar': '999', windows: '3790848624' } }
    const p = computeAutoSubPlan(c, new Set(), new Set(), {})
    return p.some((x) => x.slug === 'locale-ar')
  })())

  // ── resolveBundledCatalog ──
  const catJson = JSON.stringify({ version: 1, skills: { x: '9' }, plugins: {} })
  const bundled = resolveBundledCatalog(() => catJson, (p) => p === joinPath('/res', 'workshop', 'catalog.json'), '/res', tmp, tmp)
  check('resolveBundledCatalog: resourcesPath candidate wins', bundled !== null && bundled.skills.x === '9')
  const walked = resolveBundledCatalog(() => catJson, (p) => p === joinPath(tmp, 'resources', 'workshop', 'catalog.json'), undefined, tmp, tmp)
  check('resolveBundledCatalog: walk-up candidate', walked !== null && walked.skills.x === '9')
  check('resolveBundledCatalog: none → null', resolveBundledCatalog(() => catJson, () => false, undefined, tmp, tmp) === null)

  // ── end-to-end with DI ──
  const dataRoot = joinPath(tmp, 'data')
  const catalogFile = joinPath(tmp, 'res-catalog', 'catalog.json')
  mkdirSync(joinPath(catalogFile, '..'), { recursive: true })
  writeFileSync(catalogFile, JSON.stringify({ version: 1, skills: { alpha: '11', beta: '22' }, plugins: { gamma: '33' } }))

  const markerFile = joinPath(dataRoot, 'agent', AUTO_SUBSCRIBE_MARKER)
  let subscribeCalls = []
  let downloadCalls = []
  let markerExistedBeforeFirstSubscribe = null
  const steamOk = {
    workshop: {
      state: async () => 0,
      subscribe: async (id) => {
        if (markerExistedBeforeFirstSubscribe === null) markerExistedBeforeFirstSubscribe = existsSync(markerFile)
        subscribeCalls.push(String(id))
      },
      download: async (id) => { downloadCalls.push(String(id)) },
    },
  }

  // Fresh + Steam OK
  let s = await autoSubscribeWorkshopCatalog(dataRoot, {
    existsAt: (p) => p === catalogFile || existsSync(p) || p === joinPath(tmp, 'resources', 'workshop', 'catalog.json'),
    readTextAt: (p) => (p === joinPath(tmp, 'resources', 'workshop', 'catalog.json') ? readFileSync(catalogFile, 'utf-8') : readFileSync(p, 'utf-8')),
    processResourcesPath: undefined,
    selfDir: tmp,
    cwd: tmp,
    getClient: async () => steamOk,
  })
  check('e2e fresh+steam: attempted', s.attempted === true)
  check('e2e fresh+steam: steamAvailable', s.steamAvailable === true)
  check('e2e fresh+steam: 3 subscribed', s.subscribed === 3 && s.failed === 0)
  check('e2e fresh+steam: subscribe calls', subscribeCalls.length === 3)
  check('e2e fresh+steam: download kicks', downloadCalls.length === 3)
  check('e2e crash-safety: marker existed before first subscribe', markerExistedBeforeFirstSubscribe === true)
  check('e2e: marker persisted', existsSync(markerFile))
  const persisted = JSON.parse(readFileSync(markerFile, 'utf-8'))
  check('e2e: marker content matches summary', persisted.subscribed === 3 && persisted.attempted === true)

  // Second call: marker short-circuits (no retry)
  subscribeCalls = []
  s = await autoSubscribeWorkshopCatalog(dataRoot, { ...arguments0(tmp, catalogFile), getClient: async () => steamOk })
  check('e2e one-shot: second call returns cached summary, no re-subscribe', s.subscribed === 3 && subscribeCalls.length === 0)

  // Fresh + Steam null → all failed, one-shot
  const dataRoot2 = joinPath(tmp, 'data2')
  mkdirSync(joinPath(dataRoot2), { recursive: true })
  s = await autoSubscribeWorkshopCatalog(dataRoot2, { ...arguments0(tmp, catalogFile), getClient: async () => null })
  check('e2e steam-offline: attempted with failures', s.attempted === true && s.steamAvailable === false && s.failed === 3)
  s = await autoSubscribeWorkshopCatalog(dataRoot2, { ...arguments0(tmp, catalogFile), getClient: async () => steamOk })
  check('e2e steam-offline: retried once Steam appears', s.attempted === true && s.steamAvailable === true && s.subscribed === 3)
  s = await autoSubscribeWorkshopCatalog(dataRoot2, { ...arguments0(tmp, catalogFile), getClient: async () => steamOk })
  check('e2e steam-offline: final marker stops later runs', s.steamAvailable === true && s.failed === 0)

  // Not fresh → no attempt, no marker
  const dataRoot3 = joinPath(tmp, 'data3')
  mkdirSync(joinPath(dataRoot3, 'agent', 'plugins'), { recursive: true })
  s = await autoSubscribeWorkshopCatalog(dataRoot3, { ...arguments0(tmp, catalogFile), getClient: async () => steamOk })
  check('e2e not-fresh: attempted false, no marker', s.attempted === false && !existsSync(joinPath(dataRoot3, 'agent', AUTO_SUBSCRIBE_MARKER)))

  // Agreement error → early stop
  const dataRoot4 = joinPath(tmp, 'data4')
  const agreementErr = new Error('UserNeedsToAcceptWorkshopLegalAgreement')
  const steamAgreement = {
    workshop: {
      state: async () => 0,
      subscribe: async () => { throw agreementErr },
      download: async () => {},
    },
  }
  s = await autoSubscribeWorkshopCatalog(dataRoot4, { ...arguments0(tmp, catalogFile), getClient: async () => steamAgreement })
  check('e2e agreement: needsAgreement flag', s.needsAgreement === true)
  check('e2e agreement: all 3 counted failed (early stop)', s.failed === 3 && s.subscribed === 0)

  // Already subscribed bit → alreadySubscribed, subscribe NOT called
  const dataRoot5 = joinPath(tmp, 'data5')
  let subscribeTried = false
  const steamSubscribed = {
    workshop: {
      state: async () => 1, // ITEM_STATE_SUBSCRIBED
      subscribe: async () => { subscribeTried = true },
      download: async () => {},
    },
  }
  s = await autoSubscribeWorkshopCatalog(dataRoot5, { ...arguments0(tmp, catalogFile), getClient: async () => steamSubscribed })
  check('e2e already-subscribed: counted, subscribe not called', s.alreadySubscribed === 3 && subscribeTried === false && s.subscribed === 0)

  // freshInstall DI flag overrides the directory probe (seed-proof boot path)
  const dataRoot7 = joinPath(tmp, 'data7')
  mkdirSync(joinPath(dataRoot7, 'agent', 'skills'), { recursive: true }) // dirs exist now
  subscribeCalls = []
  s = await autoSubscribeWorkshopCatalog(dataRoot7, { ...arguments0(tmp, catalogFile), freshInstall: true, getClient: async () => steamOk })
  check('e2e freshInstall flag: proceeds despite post-seed dirs', s.attempted === true && s.subscribed === 3)

  // Tombstone: pre-existing tombstone file blocks re-subscribe (agent/skills
  // exists, so the DI freshInstall snapshot mirrors the boot-time capture).
  const dataRoot6 = joinPath(tmp, 'data6')
  mkdirSync(joinPath(dataRoot6, 'agent', 'skills'), { recursive: true })
  writeFileSync(joinPath(dataRoot6, 'agent', 'skills', 'uninstalled.json'), JSON.stringify(['alpha']))
  subscribeCalls = []
  s = await autoSubscribeWorkshopCatalog(dataRoot6, { ...arguments0(tmp, catalogFile), freshInstall: true, getClient: async () => steamOk })
  check('e2e tombstone: skipped (2 planned, 1 tombstoned)', s.skippedTombstoned === 1 && s.subscribed === 2)
  check('e2e tombstone: alpha never subscribed', subscribeCalls.includes('11') === false && subscribeCalls.includes('22') === true)

  // Steam-offline errors honor the MAX_ERROR_ITEMS cap (40): 67 items → 40 errors
  const bigCatalogFile = joinPath(tmp, 'big-catalog', 'catalog.json')
  mkdirSync(joinPath(bigCatalogFile, '..'), { recursive: true })
  const bigSkills = {}
  for (let i = 0; i < 67; i++) bigSkills['s' + String(i).padStart(2, '0')] = String(1000 + i)
  writeFileSync(bigCatalogFile, JSON.stringify({ version: 1, skills: bigSkills, plugins: {} }))
  const dataRoot8 = joinPath(tmp, 'data8')
  s = await autoSubscribeWorkshopCatalog(dataRoot8, { ...arguments0(tmp, bigCatalogFile), getClient: async () => null })
  check('e2e error cap: failed counts all 67', s.failed === 67)
  check('e2e error cap: errors map capped at 40', Object.keys(s.errors).length === 40)
} finally {
  rmSync(tmp, { recursive: true, force: true })
}

console.log(failed === 0 ? '\nPASSED' : `\nFAILED (${failed})`)
process.exit(failed === 0 ? 0 : 1)
