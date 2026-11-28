/**
 * Run: node --import tsx apps/desktop/src/renderer/src/plugins/pluginLocaleText.selfcheck.mjs
 *
 * Why: the plugin list and the plugin detail page only ever rendered the
 * manifest's bilingual pair through pickLocalizedText(), which resolves to
 * Chinese or English and nothing else. Every pack ships <pack>/locales.json with
 * its chrome copy translated into the locales it declares (automation declares
 * ja/ko/ru/vi/ar/es/zh-hant and puts "nav.label": "自動化" in the ja table),
 * and the plugin UI loader already fetches those tables over
 * plugins:listLocales — but no panel consulted them, so a ja/ko/ru/vi/ar/es/
 * zh-hant reader saw the English name of every plugin even though the pack ships
 * the exact localized string.
 *
 * This pins the new seam's fallback chain: pack table, but ONLY for a locale the
 * pack declares and only for a non-blank value → otherwise today's untouched
 * pickLocalizedText zh-vs-en result. Node only; the fixture is the REAL shipped
 * automation locale table copied into a temp dir, so the assertions run against
 * production data rather than a hand-written stub.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { createJiti } from 'jiti'

const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(here)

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

const {
  setPluginLocaleTables,
  clearPluginLocaleTables,
  pluginLocaleText,
  pluginLocaleTitle,
  pluginLocaleDescription,
  hydratePluginCopy,
  getPluginLocaleVersion,
  subscribePluginLocaleTables,
} = await jiti.import('./pluginLocaleText.ts')
const { pickLocalizedText } = await jiti.import('../i18n/localizedText.ts')

const automationLocalesPath = join(
  here,
  '..',
  '..',
  '..',
  '..',
  'resources',
  'plugins',
  'automation',
  'locales.json',
)

/** The manifest-shaped row/detail the panels hold today. */
function automationRow() {
  return {
    slug: 'automation',
    name: '自动化',
    nameEn: 'Automation',
    description: '定时让Fatiao自动执行目标',
    descriptionEn: 'Run goals on a schedule',
  }
}

const temp = mkdtempSync(join(tmpdir(), 'fatiao-plugin-locale-'))
try {
  const automation = JSON.parse(readFileSync(automationLocalesPath, 'utf-8'))
  const written = join(temp, 'automation-locales.json')
  writeFileSync(written, JSON.stringify(automation))
  const table = JSON.parse(readFileSync(written, 'utf-8'))
  check(
    table.ja?.['nav.label'] === '自動化',
    'fixture: the shipped automation ja table really carries nav.label = 自動化',
  )
  check(
    table.ko?.['nav.label'] !== undefined && table['zh-hant']?.['nav.label'] !== undefined,
    'fixture: the pack declares ja/ko/zh-hant (and more) tables',
  )

  // ── (a) a locale the pack declares wins over the manifest pair ──
  setPluginLocaleTables({ automation: table })
  eq(pluginLocaleText('automation', 'nav.label', 'ja'), '自動化', '(a) ja table value is returned')
  const jaRow = hydratePluginCopy(automationRow(), 'ja')
  eq(jaRow.name, '自動化', '(a) hydrated row name is the ja table value')
  eq(
    pickLocalizedText('ja', jaRow.name, jaRow.nameEn),
    '自動化',
    '(a) the ja reader now reads エージェント, not the English name',
  )
  eq(
    pickLocalizedText('ja', automationRow().name, automationRow().nameEn),
    'Automation',
    '(a) control: the un-hydrated row still shows the English name (old behaviour)',
  )
  eq(
    pickLocalizedText('ko', hydratePluginCopy(automationRow(), 'ko').name, hydratePluginCopy(automationRow(), 'ko').nameEn),
    table.ko['nav.label'],
    '(a) ko also wins',
  )
  eq(
    pickLocalizedText(
      'zh-hant',
      hydratePluginCopy(automationRow(), 'zh-hant').name,
      hydratePluginCopy(automationRow(), 'zh-hant').nameEn,
    ),
    table['zh-hant']['nav.label'],
    '(a) zh-hant is its own declared table, not the zh manifest field',
  )
  const jaDesc = hydratePluginCopy(automationRow(), 'ja')
  eq(
    pickLocalizedText('ja', jaDesc.description, jaDesc.descriptionEn),
    table.ja['config.subtitle'],
    '(a) the ja description comes from the pack table page.subtitle',
  )
  // Every declared locale of the pack must be covered, not just ja.
  for (const locale of ['ja', 'ko', 'ru', 'vi', 'ar', 'es', 'zh-hant']) {
    check(
      pluginLocaleTitle('automation', locale) === table[locale]['nav.label'],
      `(a) ${locale} resolves from its own declared pack table`,
    )
  }
  // The panels must be re-rendered when the table lands after mount.
  check(getPluginLocaleVersion() > 0, '(a) installing tables bumps the version panels subscribe to')
  let notified = 0
  const unsub = subscribePluginLocaleTables(() => {
    notified += 1
  })
  setPluginLocaleTables({ automation: table })
  eq(notified, 1, '(a) a table refresh notifies subscribers once')
  unsub()

  // ── (b) an undeclared locale falls through to today's result ──
  eq(pluginLocaleText('automation', 'nav.label', 'de'), undefined, '(b) undeclared locale has no pack value')
  const deRow = hydratePluginCopy(automationRow(), 'de')
  check(deRow === automationRow() || deRow.name === '自动化', '(b) undeclared locale leaves the row untouched')
  eq(
    pickLocalizedText('de', deRow.name, deRow.nameEn),
    pickLocalizedText('de', automationRow().name, automationRow().nameEn),
    '(b) undeclared locale keeps exactly the old pickLocalizedText result',
  )
  eq(pickLocalizedText('de', deRow.name, deRow.nameEn), 'Automation', '(b) and that result is the English name')
  const ptRow = hydratePluginCopy(automationRow(), 'pt-br')
  eq(
    pickLocalizedText('pt-br', ptRow.description, ptRow.descriptionEn),
    pickLocalizedText('pt-br', automationRow().description, automationRow().descriptionEn),
    '(b) an undeclared region tag falls through too',
  )
  const orphan = hydratePluginCopy({ slug: 'no-such-pack', name: '中文', nameEn: 'English' }, 'ja')
  eq(orphan.nameEn, 'English', '(b) a slug with no table keeps the manifest pair')
  eq(pluginLocaleText('automation', 'nav.label', ''), undefined, '(b) an empty locale has no pack value')

  // ── (c) an undeclared KEY falls through ──
  eq(pluginLocaleText('automation', 'no.such.key', 'ja'), undefined, '(c) undeclared key has no pack value')
  eq(
    pluginLocaleDescription('automation', 'ja'),
    table.ja['config.subtitle'],
    '(c) control: the declared description key does resolve',
  )
  // A table that declares the locale but not the description key must not invent
  // a value: only nav.title is present here.
  setPluginLocaleTables({ automation: { ja: { 'nav.label': '自動化' } } })
  eq(
    hydratePluginCopy(automationRow(), 'ja').description,
    automationRow().description,
    '(c) locale declared but description key missing leaves the description alone',
  )
  eq(
    pickLocalizedText('ja', hydratePluginCopy(automationRow(), 'ja').description, hydratePluginCopy(automationRow(), 'ja').descriptionEn),
    'Run goals on a schedule',
    '(c) i.e. the English description (old result)',
  )
  eq(pluginLocaleTitle('automation', 'ja'), '自動化', '(c) the declared key still wins in the same table')

  // ── (d) a declared locale with an empty value falls through ──
  setPluginLocaleTables({ automation: { ja: { 'nav.label': '', 'config.subtitle': '   ' } } })
  eq(pluginLocaleText('automation', 'nav.label', 'ja'), undefined, '(d) an empty table value yields no pack string')
  const emptyRow = hydratePluginCopy(automationRow(), 'ja')
  eq(emptyRow.name, '自动化', '(d) empty table value leaves the manifest name untouched')
  eq(
    pickLocalizedText('ja', emptyRow.name, emptyRow.nameEn),
    pickLocalizedText('ja', automationRow().name, automationRow().nameEn),
    '(d) empty table value keeps the old pickLocalizedText result',
  )
  eq(pickLocalizedText('ja', emptyRow.name, emptyRow.nameEn), 'Automation', '(d) i.e. the English name')
  eq(
    pickLocalizedText('ja', hydratePluginCopy(automationRow(), 'ja').description, hydratePluginCopy(automationRow(), 'ja').descriptionEn),
    'Run goals on a schedule',
    '(d) a whitespace-only description value falls through as well',
  )

  // ── (e) the zh-vs-en product rule is untouched ──
  clearPluginLocaleTables()
  eq(getPluginLocaleVersion() > 0, true, '(e) clearing tables also bumps the version')
  eq(pickLocalizedText('zh', '飞书渠道', 'Lark Channel'), '飞书渠道', '(e) zh reads the Chinese field')
  eq(pickLocalizedText('zh-hant', '飞书渠道', 'Lark Channel'), '飞书渠道', '(e) zh-hant still reads the Chinese field')
  eq(pickLocalizedText('ja', '飞书渠道', 'Lark Channel'), 'Lark Channel', '(e) every other locale reads English')
  const untouched = hydratePluginCopy({ slug: 'automation', name: '飞书渠道', nameEn: 'Lark Channel' }, 'zh')
  eq(
    pickLocalizedText('zh', untouched.name, untouched.nameEn),
    '飞书渠道',
    '(e) with no tables the hydrate helper returns the row unchanged for zh',
  )
  eq(
    pickLocalizedText('ja', untouched.name, untouched.nameEn),
    pickLocalizedText('ja', '飞书渠道', 'Lark Channel'),
    '(e) and the helper is byte-identical to pickLocalizedText with no tables',
  )
  eq(
    pickLocalizedText('ja', hydratePluginCopy({ slug: 'automation', name: '只有中文' }, 'ja').name, undefined),
    '只有中文',
    '(e) a one-language manifest still falls back to the only side it has',
  )
  // localizedText.ts itself must not have been re-implemented here.
  const source = readFileSync(join(here, 'pluginLocaleText.ts'), 'utf-8')
  check(
    !/isZhLocale|\/\^zh\/i/.test(source),
    '(e) the zh-vs-en rule is not duplicated in this module',
  )

  console.log(`OK: ${pass} assertions passed (pack locale table precedes the manifest pair)`)
} finally {
  clearPluginLocaleTables()
  rmSync(temp, { recursive: true, force: true })
}
