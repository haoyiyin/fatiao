#!/usr/bin/env node
/**
 * retiredWorkshopFilter selfcheck — run from the worktree root:
 *   node --import tsx apps/desktop/src/main/workshop/retiredWorkshopFilter.selfcheck.mjs
 *
 * Why this gate exists: Market ▸ Plugins must omit the official plugin packs
 * retired into the host (#117/#118/#119 and earlier RETIRED_BUNDLED_SLUGS),
 * while Workshop skills/bots sharing ids or slugs must never be filtered.
 * It also pins the renderer's defense-in-depth RETIRED_PLUGIN_SLUGS list to
 * RETIRED_BUNDLED_SLUGS so the two can never drift apart again.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const DESKTOP = join(HERE, '..', '..', '..')
const CATALOG_PATH = join(DESKTOP, 'resources', 'workshop', 'catalog.json')
const LIST_TSX = join(DESKTOP, 'src', 'renderer', 'src', 'skills', 'WorkshopList.tsx')
const QUERY_TS = join(HERE, 'workshopQuery.ts')

const {
  RETIRED_BUNDLED_SLUGS,
} = await import('../seedPlugins.ts')
const {
  RETIRED_WORKSHOP_PLUGIN_IDS,
  isRetiredWorkshopPlugin,
  buildWorkshopItemSlugMap,
  filterAndTagWorkshopItems,
} = await import('./retiredWorkshopPlugins.ts')

let passed = 0
let failed = 0
function check(name, cond) {
  if (cond) {
    passed++
    console.log(`PASS: ${name}`)
  } else {
    failed++
    console.log(`FAIL: ${name}`)
  }
}

// 1. Every retired workshop id maps to a slug in RETIRED_BUNDLED_SLUGS.
{
  const bad = []
  for (const [id, slug] of RETIRED_WORKSHOP_PLUGIN_IDS) {
    if (!RETIRED_BUNDLED_SLUGS.has(slug)) bad.push(`${id}=${slug}`)
  }
  check(
    `1. all ${RETIRED_WORKSHOP_PLUGIN_IDS.size} RETIRED_WORKSHOP_PLUGIN_IDS slugs are in RETIRED_BUNDLED_SLUGS`,
    RETIRED_WORKSHOP_PLUGIN_IDS.size === 32 && bad.length === 0,
  )
  if (bad.length) console.log('  offending:', bad.join(', '))
}

// 2. Active bundled catalog plugins never collide with retired ids/slugs.
const catalog = JSON.parse(readFileSync(CATALOG_PATH, 'utf-8'))
{
  const collisions = []
  for (const [slug, id] of Object.entries(catalog.plugins ?? {})) {
    if (RETIRED_WORKSHOP_PLUGIN_IDS.has(id)) collisions.push(`id ${id} (${slug})`)
    if (RETIRED_BUNDLED_SLUGS.has(slug)) collisions.push(`slug ${slug}`)
    if (RETIRED_WORKSHOP_PLUGIN_IDS.has(slug)) collisions.push(`slug ${slug}`)
  }
  check('2. active catalog plugins do not collide with retired ids or slugs', collisions.length === 0)
  if (collisions.length) console.log('  collisions:', collisions.join(', '))
}

// 3. Renderer RETIRED_PLUGIN_SLUGS exact set equality with RETIRED_BUNDLED_SLUGS.
{
  const src = readFileSync(LIST_TSX, 'utf-8')
  const m = /const RETIRED_PLUGIN_SLUGS\s*=\s*new Set\(\[([\s\S]*?)\]\)/.exec(src)
  check('3a. WorkshopList.tsx declares RETIRED_PLUGIN_SLUGS', m !== null)
  const rendererSlugs = new Set(
    m ? [...m[1].matchAll(/['"]([^'"]+)['"]/g)].map((x) => x[1]) : [],
  )
  const missing = [...RETIRED_BUNDLED_SLUGS].filter((s) => !rendererSlugs.has(s))
  const extra = [...rendererSlugs].filter((s) => !RETIRED_BUNDLED_SLUGS.has(s))
  check(
    `3b. RETIRED_PLUGIN_SLUGS matches RETIRED_BUNDLED_SLUGS (${RETIRED_BUNDLED_SLUGS.size} slugs, ${missing.length} missing, ${extra.length} extra)`,
    missing.length === 0 && extra.length === 0,
  )
  if (missing.length) console.log('  missing:', missing.join(', '))
  if (extra.length) console.log('  extra:', extra.join(', '))
}

// 4. Plugin filtering + slug tagging.
{
  const slugMap = buildWorkshopItemSlugMap({
    tag: 'plugin',
    catalog: { plugins: catalog.plugins },
  })
  const retiredItems = [
    { itemId: '3790848133', title: 'memory', subscribed: true },
    { itemId: '3829405469', title: 'provider-openai', subscribed: true },
    { itemId: '3787333944', title: 'three-tone-chime', subscribed: true },
  ]
  const dropped = filterAndTagWorkshopItems(retiredItems, 'plugin', slugMap)
  check(
    '4a. retired official plugin ids are dropped even when subscribed with no slug',
    dropped.length === 0,
  )

  const aliasMap = buildWorkshopItemSlugMap({
    tag: 'plugin',
    subscriptions: { '1111111111': { kind: 'plugin', slug: 'feishu-channel' } },
    published: { 'plugin:decisions': '2222222222' },
  })
  const aliasDropped = filterAndTagWorkshopItems(
    [
      { itemId: '1111111111', title: 'old channel', subscribed: true },
      { itemId: '2222222222', title: 'old decisions' },
      { itemId: '3333333333', title: 'mystery', slug: 'soul' },
    ],
    'plugin',
    aliasMap,
  )
  check(
    '4b. unknown itemIds mapped to retired slugs via subscriptions/published/slug are dropped',
    aliasDropped.length === 0,
  )

  const activeItems = [
    { itemId: '3811317838', title: 'agent-phone' },
    { itemId: '3795561172', title: 'computer-use' },
    { itemId: '3790849087', title: 'voice-input' },
  ]
  const active = filterAndTagWorkshopItems(activeItems, 'plugin', slugMap)
  const byId = new Map(active.map((it) => [it.itemId, it]))
  check(
    '4c. active catalog plugins survive and carry their slug',
    active.length === 3 &&
      byId.get('3811317838')?.slug === 'agent-phone' &&
      byId.get('3795561172')?.slug === 'computer-use' &&
      byId.get('3790849087')?.slug === 'voice-input',
  )

  const unknown = { itemId: '9999999999', title: 'third-party', subscribed: true }
  const unknownOut = filterAndTagWorkshopItems([unknown], 'plugin', slugMap)
  check(
    '4d. unknown third-party plugin stays untouched',
    unknownOut.length === 1 &&
      unknownOut[0].itemId === '9999999999' &&
      !('slug' in unknownOut[0]),
  )
  check('4e. input items are not mutated', !('slug' in activeItems[0]) && !('slug' in unknown))

  // Explicit pre-catalog retired pack (3790848323 / soul) filter.
  check(
    '4f. soul itemId 3790848323 is retired',
    isRetiredWorkshopPlugin('3790848323') === true,
  )
  const soulOut = filterAndTagWorkshopItems(
    [{ itemId: '3790848323', title: 'Soul / 灵魂', subscribed: false }],
    'plugin',
    slugMap,
  )
  check('4g. 3790848323 (Soul / 灵魂) is dropped from plugin listing', soulOut.length === 0)
}

// 5. Skills and bots are never filtered, even with overlapping ids/slugs.
{
  const skillMap = buildWorkshopItemSlugMap({
    tag: 'skill',
    subscriptions: { '4444444444': { kind: 'skill', slug: 'web-search' } },
    published: { 'skill:pdf': '3790846929' },
    catalog: { skills: catalog.skills },
  })
  const skillItems = [
    { itemId: '3790848133', title: 'memory-named skill', slug: 'memory' },
    { itemId: '3790847722', title: 'ask-named skill' },
    { itemId: '3790846929', title: 'pdf' },
    { itemId: '4444444444', title: 'web-search', subscribed: true },
  ]
  const skillsOut = filterAndTagWorkshopItems(skillItems, 'skill', skillMap)
  const skillById = new Map(skillsOut.map((it) => [it.itemId, it]))
  check(
    '5a. skill rows are never dropped and still get slug tags',
    skillsOut.length === 4 &&
      skillById.get('3790846929')?.slug === 'pdf' &&
      skillById.get('4444444444')?.slug === 'web-search',
  )

  const botMap = buildWorkshopItemSlugMap({
    tag: 'bot',
    subscriptions: { '5555555555': { kind: 'bot', slug: 'helper-bot' } },
    published: { 'bot:other-bot': '6666666666' },
  })
  const botItems = [
    { itemId: '3790848133', title: 'bot with retired-plugin id' },
    { itemId: '5555555555', title: 'helper-bot', subscribed: true },
    { itemId: '6666666666', title: 'other-bot' },
  ]
  const botsOut = filterAndTagWorkshopItems(botItems, 'bot', botMap)
  const botById = new Map(botsOut.map((it) => [it.itemId, it]))
  check(
    '5b. bot rows are never dropped and still get slug tags',
    botsOut.length === 3 &&
      botById.get('5555555555')?.slug === 'helper-bot' &&
      botById.get('6666666666')?.slug === 'other-bot',
  )
  check(
    '5c. isRetiredWorkshopPlugin only describes plugin ids/slugs',
    isRetiredWorkshopPlugin('3790848133', 'memory') === true &&
      isRetiredWorkshopPlugin('9999999999', 'third-party') === false,
  )
}

// 6. Source guard on workshopQuery.ts.
{
  const src = readFileSync(QUERY_TS, 'utf-8')
  check(
    '6a. workshopQuery.ts calls isRetiredWorkshopPlugin',
    /isRetiredWorkshopPlugin\s*\(/.test(src),
  )
  check(
    '6b. workshopQuery.ts attaches slug on returned items',
    /\.\.\.\(slug \? \{ slug \} : \{\}\)/.test(src) &&
      /filterAndTagWorkshopItems\(items, tag, slugByItemId\)/.test(src),
  )
  const mergeIdx = src.indexOf('const pubSlug = k.slice(prefix.length)')
  const mergeGuardIdx = src.indexOf('if (isRetiredWorkshopPlugin(v, pubSlug)) continue', mergeIdx)
  check(
    '6c. publish-map merge skips retired slugs before re-injecting a ghost row',
    mergeIdx > 0 && mergeGuardIdx > mergeIdx,
  )
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
