#!/usr/bin/env node
// Static assertions for slice W1a — nav occupant contract in the shipped
// knowledge client half. The client reimplements the host bundled pack
// with a hand-rolled inline SVG book icon (antd icons are NOT exported into
// the injected closure), and the collapsed state renders the icon only.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const clientPath = join(
  here,
  '..',
  '..',
  '..',
  '..',
  'resources',
  'plugins',
  'knowledge',
  'ui',
  'client.js',
)
const localesPath = join(
  here,
  '..',
  '..',
  '..',
  '..',
  'resources',
  'plugins',
  'knowledge',
  'locales.json',
)

const client = readFileSync(clientPath, 'utf8')
const locales = JSON.parse(readFileSync(localesPath, 'utf8'))
// R4: both packs that pin a sidebar entry render it through
// t('plugin.<slug>.nav.label') (knowledge/ui/client.js, automation/ui/client.js),
// so both need the same 7-locale coverage.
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
const automationLocales = JSON.parse(readFileSync(automationLocalesPath, 'utf8'))

// The non-zh/en locales the host ships a locale pack for. t() (src/renderer/src/
// i18n/i18n.ts) asks overlay(locale) BEFORE the en base dict, so a pack that
// only ships zh+en shows the English label under every one of these.
const R4_LOCALES = ['ja', 'zh-hant', 'ar', 'es', 'ko', 'ru', 'vi']

let passed = 0
let failed = 0
function check(name, cond) {
  if (cond) {
    passed++
    console.log(`PASS  ${name}`)
  } else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

// 1) The real client half ships a hand-rolled inline SVG with a viewBox.
check('client.js has inline svg with viewBox', client.includes('viewBox'))

// 2) Collapsed state is icon-only — the collapsed branch renders an antd.Button
// carrying the inline icon and NO text label span (label only when expanded).
const collapsedStart = client.indexOf('if (collapsed)')
const collapsedEnd = client.indexOf("className: 'ft-nav-item'")
const collapsedBranch = client.slice(collapsedStart, collapsedEnd)
check(
  'client.js collapse renders icon-only (icon, no label span)',
  collapsedBranch.includes('icon: bookIcon') &&
    !collapsedBranch.includes("React.createElement('span', null, fullLabel)"),
)

// 3) nav.label localized in both zh and en.
check(
  'locales.json zh has nav.label',
  typeof locales?.zh?.['nav.label'] === 'string' && locales.zh['nav.label'].length > 0,
)
check(
  'locales.json en has nav.label',
  typeof locales?.en?.['nav.label'] === 'string' && locales.en['nav.label'].length > 0,
)

// 4) R4 : nav.label covered for all 7 non-zh/en locales, in both packs.
//    A missing/blank value, or one copied verbatim from en (fake translation),
//    fails and names the offending pack + locale.
for (const [packName, packLocales] of [
  ['knowledge', locales],
  ['automation', automationLocales],
]) {
  const enLabel = packLocales?.en?.['nav.label']
  const offences = R4_LOCALES.filter((loc) => {
    const label = packLocales?.[loc]?.['nav.label']
    const nonEmpty = typeof label === 'string' && label.trim().length > 0
    return !nonEmpty || label === enLabel
  })
  check(
    `${packName}/locales.json 7 locale nav.label coverage (${R4_LOCALES.join(',')})` +
      (offences.length ? ` — missing or equal to en: ${offences.join(',')}` : ''),
    offences.length === 0,
  )
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
