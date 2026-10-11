// Selfcheck: locale resolution for bilingual plugin/skill metadata.
// Rule under test (product decision 2026-09-29): zh* -> Chinese field, every
// other locale -> English field, missing side falls back to the other.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isZhLocale, pickLocalizedText } from './localizedText.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = join(HERE, '..') // apps/desktop/src/renderer/src
let pass = 0
const ok = (cond, label) => { assert.ok(cond, label); pass++ }
const eq = (a, b, label) => { assert.equal(a, b, label); pass++ }

// ── isZhLocale ──
// 'zho' is the ISO 639-2 code for Chinese, so it counts as Chinese on purpose.
for (const zh of ['zh', 'zh-CN', 'zh-hant', 'ZH', 'zh-Hans', 'zho']) ok(isZhLocale(zh), `zh locale: ${zh}`)
for (const other of ['en', 'en-US', 'ja', 'ko', 'es', 'ru', 'vi', 'ar', '', undefined, null, 'en-zh'])
  ok(!isZhLocale(other), `non-zh locale: ${String(other)}`)

// ── pickLocalizedText ──
eq(pickLocalizedText('zh', '飞书渠道', 'Lark Channel'), '飞书渠道', 'zh picks the Chinese name')
eq(pickLocalizedText('zh-hant', '飞书渠道', 'Lark Channel'), '飞书渠道', 'zh-hant counts as Chinese')
eq(pickLocalizedText('en', '飞书渠道', 'Lark Channel'), 'Lark Channel', 'en picks the English name')
for (const other of ['ja', 'ko', 'es', 'ru', 'vi', 'ar', ''])
  eq(pickLocalizedText(other, '飞书渠道', 'Lark Channel'), 'Lark Channel', `${other || '(empty)'} falls back to English`)
eq(pickLocalizedText('en', '只有中文', undefined), '只有中文', 'missing English falls back to Chinese')
eq(pickLocalizedText('ja', '只有中文', ''), '只有中文', 'empty English falls back to Chinese')
eq(pickLocalizedText('zh', undefined, 'English only'), 'English only', 'missing Chinese falls back to English')
eq(pickLocalizedText('zh', '', 'English only'), 'English only', 'empty Chinese falls back to English')
eq(pickLocalizedText('en', undefined, undefined), undefined, 'nothing to show stays undefined')
eq(pickLocalizedText('zh', null, null), undefined, 'nulls stay undefined')

// ── the call sites must use the rule, not an `en`-only check ──
const sites = [
  ['renderer/src/plugins/PluginsPanel.tsx', join(SRC, 'plugins', 'PluginsPanel.tsx')],
  ['renderer/src/plugins/PluginConfigPage.tsx', join(SRC, 'plugins', 'PluginConfigPage.tsx')],
  ['renderer/src/skills/WorkshopUploadButton.tsx', join(SRC, 'skills', 'WorkshopUploadButton.tsx')],
]
for (const [label, path] of sites) {
  const src = readFileSync(path, 'utf8')
  ok(src.includes("from '../i18n/localizedText'"), `${label}: imports the helper`)
  ok(src.includes('pickLocalizedText('), `${label}: calls the helper`)
  ok(!/locale === 'en'\s*\?\s*[\w.?]*(nameEn|descriptionEn|labelEn)/.test(src), `${label}: no en-only name/description/label branch left`)
}
const panel = readFileSync(join(SRC, 'plugins', 'PluginsPanel.tsx'), 'utf8')
ok(/p\.nameEn \?\? ''/.test(panel) && /p\.descriptionEn \?\? ''/.test(panel), 'the plugin search index covers both languages')

// ── W3-C: the row controls' aria-labels must name the plugin in the READER's language ──
// A screen reader (and the antd Tooltip-less switch) used to read out the raw manifest
// field `row.name`, i.e. 「飞书渠道」 to an English reader, even though the visible title
// two lines below already localizes it. Finding F-class (EN UI shows Chinese).
const LOCALIZED_NAME_CALL = 'pickLocalizedText(locale, row.name, row.nameEn)'
const ariaLines = panel.split('\n').filter((line) => line.includes('aria-label='))
ok(ariaLines.length >= 3, `plugins-panel: aria-label sites found (${ariaLines.length})`)
const toggleAria = ariaLines.find((l) => l.includes("'plugins.toggle'"))
const uninstallAria = ariaLines.find((l) => l.includes("'plugins.uninstall'"))
ok(!!toggleAria, 'plugins-panel-toggle-aria-label-present')
ok(!!uninstallAria, 'plugins-panel-uninstall-aria-label-present')
ok(!!toggleAria && toggleAria.includes(LOCALIZED_NAME_CALL), 'plugins-panel-toggle-aria-label-uses-pickLocalizedText')
ok(!!uninstallAria && uninstallAria.includes(LOCALIZED_NAME_CALL), 'plugins-panel-uninstall-aria-label-uses-pickLocalizedText')
// the exact broken forms, pinned verbatim so a re-introduction fails BY NAME
const rawForms = [
  "aria-label={`${t(locale, 'plugins.toggle')} ${row.name}`}",
  "aria-label={`${t(locale, 'plugins.uninstall')} ${row.name}`}",
]
for (const raw of rawForms) ok(!panel.includes(raw), `plugins-panel: raw Chinese-name aria-label banned: ${raw}`)
// and no aria-label may interpolate the unlocalized manifest field at all
for (const line of ariaLines)
  ok(!/\$\{row\.(name|description)\}/.test(line), `plugins-panel: no aria-label interpolates raw row.name/description -> ${line.trim()}`)
ok(
  panel.includes('description={pickLocalizedText(locale, row.name, row.nameEn) ?? row.slug}'),
  'plugins-panel-uninstall-popconfirm-description-uses-pickLocalizedText',
)
ok(!panel.includes('description={row.name}'), 'plugins-panel: raw Chinese-name Popconfirm description banned')

console.log(`localizedText.selfcheck: ${pass} passed`)
