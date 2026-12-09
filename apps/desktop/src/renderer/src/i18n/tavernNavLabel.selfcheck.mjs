#!/usr/bin/env node
// Plain-node selfcheck: the Tavern nav label resolves in all nine UI locales
// from the host dictionary, and a locale-pack overlay still wins.
// Run: node apps/desktop/src/renderer/src/i18n/tavernNavLabel.selfcheck.mjs
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { installTsHooks } from '../../../../scripts/selfcheckHarness.mjs'

installTsHooks()
const mod = await import(pathToFileURL(join(process.cwd(), 'apps/desktop/src/renderer/src/i18n/i18n.ts')).href)
const expected = {
  zh: '酒馆',
  en: 'Tavern',
  ja: 'タバーン',
  ko: '선술집',
  ru: 'Таверна',
  vi: 'Quán rượu',
  ar: 'الحانة',
  es: 'Taberna',
  'zh-hant': '酒館',
}
for (const [locale, label] of Object.entries(expected)) {
  assert.equal(mod.t(locale, 'nav.tavern'), label, `${locale} nav.tavern`)
}
assert.equal(mod.t('fr', 'nav.tavern'), 'Tavern', 'unknown locale falls back to English, never the raw key')
mod.registerLocaleStrings('ja', { 'nav.tavern': 'オーバーレイ' })
assert.equal(mod.t('ja', 'nav.tavern'), 'オーバーレイ', 'locale-pack overlay wins')
mod.resetLocaleOverlays(['ja'])
assert.equal(mod.t('ja', 'nav.tavern'), 'タバーン')

const tavernClientPath = join(process.cwd(), 'apps/desktop/resources/plugins/tavern/ui/client.js')
if (existsSync(tavernClientPath)) {
  const client = readFileSync(tavernClientPath, 'utf8')
  assert.ok(client.includes("t('nav.tavern')"), 'Tavern nav uses the host key')
  assert.equal(client.includes("tk('nav.title')"), true, 'pack fallback survives for older hosts')
}
console.log('PASS: Tavern nav label is localized in all nine locales')
