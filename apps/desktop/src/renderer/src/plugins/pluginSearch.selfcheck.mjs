#!/usr/bin/env node
/**
 * plugins/pluginSearch.selfcheck.mjs — QA-1101 B1: the plugin list must be
 * searchable by the name the row actually paints.
 *
 * Run from the repo root:
 *   node --import tsx apps/desktop/src/renderer/src/plugins/pluginSearch.selfcheck.mjs
 *
 * WHY THIS FILE EXISTS (measured on real hardware, build 3.3.2)
 *
 * `PluginsPanel` built the search haystack from the RAW manifest row
 * (`p.name`, `p.nameEn`, descriptions) while the row itself renders
 * `hydratePluginCopy(row, locale)` → `pickLocalizedText`. `<pack>/locales.json`
 * substitutes `nav.title`, so with UI=es the Agents row reads **Automatización**:
 * typing `Automatización` returned 0 rows, `Agents` returned 2, and junk returned 0.
 * A user cannot find the row they are looking at.
 *
 * What is pinned here, against the REAL production chain
 * (`<pack>/locales.json` → pluginLocaleText.hydratePluginCopy →
 * localizedText.pickLocalizedText → pluginSearch.pluginShownSearchFields →
 * skills/listQuery.filterByQuery):
 *
 *   (a) UI=es: `Automatización` keeps the Agents row visible (the bug);
 *   (b) UI=es: `Agents` still finds it (bilingual search is a feature);
 *   (c) junk yields 0 rows;
 *   (d) no regression for en/zh/ja/zh-hant, and every displayed row is findable
 *       by its own displayed name in every declared locale;
 *   (e) the panel really routes its haystack through this helper (static
 *       wiring — the seam under test must be the one the product uses).
 *
 * Node only, no React/antd/jsdom: the helper and the two pure modules are
 * imported directly. The fixtures are the REAL shipped manifests + locale
 * tables of every bundled pack, read from disk.
 */
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createJiti } from 'jiti'

const here = dirname(fileURLToPath(import.meta.url))
// jiti (not static `import ... from './x.ts'`) is what the neighbouring gates use:
// production modules import each other WITHOUT the extension, so a static `.ts`
// specifier here would load a SECOND copy of pluginLocaleText.ts and the locale
// tables installed below would land in the wrong module instance.
const jiti = createJiti(here)
const { filterByQuery } = await jiti.import('../skills/listQuery.ts')
const { pluginShownSearchFields } = await jiti.import('./pluginSearch.ts')
const { pickLocalizedText } = await jiti.import('../i18n/localizedText.ts')
const { setPluginLocaleTables, clearPluginLocaleTables, hydratePluginCopy } = await jiti.import(
  './pluginLocaleText.ts',
)
const PACKS = join(here, '..', '..', '..', '..', 'resources', 'plugins')

let pass = 0
function check(cond, label) {
  assert.ok(cond, label)
  pass += 1
  console.log('PASS:', label)
}
function eq(actual, expected, label) {
  assert.equal(actual, expected, label)
  pass += 1
  console.log('PASS:', label)
}

// ── fixtures: every bundled pack's manifest + pack locale table, from disk ──
function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf-8'))
}

const rows = []
const tables = {}
for (const slug of readdirSync(PACKS).sort()) {
  const manifestPath = join(PACKS, slug, 'plugin.json')
  if (!existsSync(manifestPath)) continue
  const m = readJson(manifestPath)
  rows.push({
    pluginId: `plugin:${slug}`,
    slug,
    name: m.name,
    nameEn: m.nameEn,
    description: m.description,
    descriptionEn: m.descriptionEn,
    enabled: true,
    toolsCount: 0,
    toolNames: [],
  })
  const localePath = join(PACKS, slug, 'locales.json')
  if (existsSync(localePath)) tables[slug] = readJson(localePath)
}

// The fixture is whatever ships in `resources/plugins` TODAY — a hardcoded
// count (this used to assert > 40, then 36, then 30) turns red every time a
// bundled pack is retired, as #117/#118 did for the host-integrated packs. Pin
// the shape instead: at least 4 genuine packs (so a broken/renamed resources
// dir cannot pass with a near-empty fixture) and exact agreement between the
// rows built here and the `<slug>/plugin.json` directories actually present on
// disk.
const shippedManifestDirs = readdirSync(PACKS).filter((slug) =>
  existsSync(join(PACKS, slug, 'plugin.json')),
)
check(rows.length >= 4, `fixture: at least 4 shipped plugin manifests (read ${rows.length})`)
eq(
  rows.length,
  shippedManifestDirs.length,
  `fixture: every shipped plugin.json on disk produced exactly one row (${rows.length} rows / ${shippedManifestDirs.length} manifests)`,
)

const knowRow = rows.find((r) => r.slug === 'knowledge')
check(!!knowRow, 'fixture: the knowledge pack is among them')
check(tables.knowledge?.es?.['nav.label'] === 'Base de conocimiento', 'fixture: knowledge es table carries nav.label = Base de conocimiento')
check(knowRow.nameEn === 'Knowledge Base', 'fixture: the knowledge manifest English name is Knowledge Base')

// ── the production haystack ──
// Mirrors PluginsPanel: the raw bilingual pair (the pre-existing, kept-on-purpose
// half) plus the hydrated name/description the row paints.
function panelFields(row, locale) {
  return [
    row.name,
    row.nameEn ?? '',
    row.description ?? '',
    row.descriptionEn ?? '',
    ...pluginShownSearchFields(row, locale),
  ]
}
const search = (locale, q) => filterByQuery(rows, q, (row) => panelFields(row, locale))
const slugs = (locale, q) => search(locale, q).map((r) => r.slug)
const shownName = (row, locale) => {
  const shown = hydratePluginCopy(row, locale)
  return pickLocalizedText(locale, shown.name, shown.nameEn)
}

setPluginLocaleTables(tables)
try {
  // ── (a) UI=es: the name the row displays finds the row ──
  eq(shownName(knowRow, 'es'), 'Base de conocimiento', '(a) control: the es row really renders "Base de conocimiento"')
  const esKnow = slugs('es', 'Base de conocimiento')
  eq(esKnow.length, 1, '(a) es + "Base de conocimiento" -> exactly the knowledge row (was 0 before the fix)')
  eq(esKnow[0], 'knowledge', '(a) and that row is the knowledge plugin')
  // The exact broken behaviour, pinned by name: the OLD raw-row haystack misses it.
  const rawFields = (row) => [row.name, row.nameEn ?? '', row.description ?? '', row.descriptionEn ?? '']
  eq(
    filterByQuery(rows, 'Base de conocimiento', rawFields).length,
    0,
    '(a) regression guard: the old raw-only haystack returns 0 for "Base de conocimiento" (the B1 bug)',
  )
  // Lowercase / partial typing is part of the same contract.
  eq(slugs('es', 'base de conoc').length, 1, '(a) es + a lowercase prefix finds the row too')
  eq(slugs('es', 'BASE DE CONOCIMIENTO').length, 1, '(a) es + "BASE DE CONOCIMIENTO" (case-insensitive) finds the row too')
  // The shown description is searchable as well (es falls back to the manifest
  // English description, since knowledge ships no localized description key).
  eq(slugs('es', 'vector retrieval').join(','), 'knowledge', '(a) es + a word from the shown description finds it')

  // ── (b) bilingual search is a feature, not the bug ──
  const esKnowEn = slugs('es', 'Knowledge')
  check(esKnowEn.includes('knowledge'), '(b) es + the raw English name still finds it (bilingual kept)')
  check(slugs('es', knowRow.name).includes('knowledge'), '(b) es + the raw zh name still finds it (bilingual kept)')

  // ── (c) junk yields 0 ──
  eq(slugs('es', 'zzz-no-such-plugin').length, 0, '(c) es + junk -> 0 rows')
  eq(slugs('en', 'zzz-no-such-plugin').length, 0, '(c) en + junk -> 0 rows')
  eq(slugs('es', '').length, rows.length, '(c) empty query still matches every row')

  // ── (d) no regression for en, and no other locale loses its raw matches ──
  for (const locale of ['en', 'es', 'zh', 'zh-hant', 'ja', 'ko', 'ru', 'vi', 'ar']) {
    // Every row must be findable by the exact name it displays.
    const shownButUnfindable = rows
      .filter((row) => shownName(row, locale))
      .filter((row) => !slugs(locale, shownName(row, locale)).includes(row.slug))
      .map((row) => row.slug)
    eq(
      shownButUnfindable.join(','),
      '',
      `(d) ${locale}: every row is findable by the name it displays (unfindable: ${shownButUnfindable.length})`,
    )
    // ...and nothing that the old raw haystack matched may stop matching.
    const lost = []
    for (const row of rows) {
      for (const probe of [row.name, row.nameEn, row.description, row.descriptionEn]) {
        if (!probe) continue
        if (!filterByQuery([row], probe, rawFields).length) continue
        if (!filterByQuery([row], probe, (r) => panelFields(r, locale)).length) lost.push(`${row.slug}:${probe}`)
      }
    }
    eq(lost.length, 0, `(d) ${locale}: every previously-findable string still finds its row (lost: ${lost.length})`)
  }
  // en specifically: the pre-fix result for "Knowledge" is byte-identical.
  check(slugs('en', 'Knowledge').includes('knowledge'), '(d) en + the English name is unchanged')
  eq(slugs('en', 'Base de conocimiento').length, 0, '(d) en + "Base de conocimiento" stays 0 (no es string leaks into the en UI)')
  // zh keeps its manifest pair: nothing localized is invented for zh.
  check(slugs('zh', knowRow.name).includes('knowledge'), '(d) zh + the manifest name still finds the row')

  // ── (e) the helper is locale-honest: undeclared locale adds nothing ──
  eq(
    pluginShownSearchFields(knowRow, 'de').join('|'),
    pickLocalizedText('de', knowRow.name, knowRow.nameEn) +
      '|' +
      pickLocalizedText('de', knowRow.description, knowRow.descriptionEn),
    '(e) an undeclared locale yields exactly the old pickLocalizedText pair',
  )
  eq(pluginShownSearchFields(null, 'es').length, 0, '(e) a null row contributes no fields')
  eq(pluginShownSearchFields(undefined, 'es').length, 0, '(e) an undefined row contributes no fields')
  eq(
    pluginShownSearchFields({ name: undefined, nameEn: undefined }, 'es').length,
    2,
    '(e) a nameless row contributes undefined slots (ignored by matchesQuery, never invented)',
  )
} finally {
  clearPluginLocaleTables()
}

// ── (f) static wiring: the panel must use this seam ──
const panelSrc = readFileSync(join(here, 'PluginsPanel.tsx'), 'utf-8')
check(
  /import \{ pluginShownSearchFields \} from '\.\/pluginSearch'/.test(panelSrc),
  '(f) PluginsPanel imports pluginShownSearchFields from ./pluginSearch',
)
check(
  /useListQuery\(\s*plugins,\s*query,[\s\S]{0,600}?pluginShownSearchFields\(p, locale\)[\s\S]{0,200}?\)/.test(panelSrc),
  '(f) PluginsPanel feeds the hydrated fields into useListQuery for the active locale',
)
check(
  /\(p\) => \[\s*p\.name,\s*p\.nameEn \?\? '',\s*p\.description \?\? '',\s*p\.descriptionEn \?\? '',/.test(panelSrc),
  '(f) ...while keeping the raw bilingual pair in the haystack (bilingual search preserved)',
)
// The exact bug shape must not come back: a haystack with no localized name.
check(
  !/\(p\) => \[p\.name, p\.nameEn \?\? '', p\.description \?\? '', p\.descriptionEn \?\? ''\]/.test(panelSrc),
  '(f) the raw-only one-line haystack (the B1 bug) is gone',
)
const searchSrc = readFileSync(join(here, 'pluginSearch.ts'), 'utf-8')
check(
  searchSrc.includes('hydratePluginCopy(row, locale)') && searchSrc.includes('pickLocalizedText(locale,'),
  '(f) pluginSearch hydrates with the pack table and then applies the zh-vs-en rule',
)

console.log(`\npluginSearch.selfcheck: ${pass} assertions passed (plugin search indexes the name the row paints)`)
