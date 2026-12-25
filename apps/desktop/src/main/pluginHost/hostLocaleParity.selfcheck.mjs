#!/usr/bin/env node
/**
 * hostLocaleParity selfcheck — run:
 *   node apps/desktop/src/main/pluginHost/hostLocaleParity.selfcheck.mjs
 *
 * #119: the 7 locale-* packs retired into built-in renderer locale files
 * (`src/renderer/src/i18n/locales/<code>.json`) alongside zh/en in i18n.ts.
 *
 * Proves all 9 built-in locales have 100% bidirectional key + placeholder parity
 * with the zh source of truth, while third-party i18n-brick locale overlays
 * still register through the runtime overlay path.
 */
import { fileURLToPath } from 'node:url'
import { join as joinPath } from 'node:path'
import { readFileSync } from 'node:fs'
import { installTsHooks } from '../../../scripts/selfcheckHarness.mjs'

installTsHooks()

const HERE = fileURLToPath(new URL('.', import.meta.url))
const i18nPath = joinPath(HERE, '..', '..', 'renderer', 'src', 'i18n', 'i18n.ts')
const localesDir = joinPath(HERE, '..', '..', 'renderer', 'src', 'i18n', 'locales')

const {
  MESSAGE_KEYS,
  BUILTIN_LOCALE_IDS,
  registerLocaleStrings,
  resetLocaleOverlays,
  listLocales,
  t,
} = await import('../../renderer/src/i18n/i18n.ts')
const { slugCollides, parsePluginManifest } = await import('../pluginManifest.ts')

let failed = 0
function check(name, cond, detail) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}${detail !== undefined ? ` — ${detail}` : ''}`)
  }
}

const i18nSrc = readFileSync(i18nPath, 'utf8')
function extractObj(startMarker) {
  const s = i18nSrc.indexOf(startMarker)
  if (s < 0) throw new Error('not found: ' + startMarker)
  const open = i18nSrc.indexOf('{', s)
  let i = open
  let depth = 0
  for (; i < i18nSrc.length; i++) {
    const c = i18nSrc[i]
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) {
        i++
        break
      }
    }
  }
  return Function('return ' + i18nSrc.slice(open, i))()
}
const zh = extractObj('const zh: Record<MessageKey, string> = {')
const en = extractObj('const en: Record<MessageKey, string> = {')
const requiredKeys = [...MESSAGE_KEYS].filter((k) => typeof zh[k] === 'string')
const zhKeys = Object.keys(zh).sort()

const ALL_LOCALES = ['zh', 'en', 'zh-hant', 'ja', 'ko', 'ru', 'vi', 'ar', 'es']
const FILE_LOCALES = ['zh-hant', 'ja', 'ko', 'ru', 'vi', 'ar', 'es']

check('BUILTIN_LOCALE_IDS lists all 9 built-in locales', JSON.stringify(BUILTIN_LOCALE_IDS) === JSON.stringify(ALL_LOCALES))
check('listLocales returns all 9 built-in locales without overlays', JSON.stringify(listLocales()) === JSON.stringify(ALL_LOCALES))

check('zh + en have identical key sets', JSON.stringify(Object.keys(en).sort()) === JSON.stringify(zhKeys))
check('zh keys equal MESSAGE_KEYS', requiredKeys.length === zhKeys.length, `${requiredKeys.length}/${zhKeys.length}`)

const REWORDED_KEYS = ['composer.context.over']
check(
  `reworded host key(s) present in zh/en (${REWORDED_KEYS.join(', ')})`,
  REWORDED_KEYS.every((k) => MESSAGE_KEYS.has(k) && typeof zh[k] === 'string' && typeof en[k] === 'string'),
)
check(
  'reworded host key copies name no window/token and never the superseded sentence (zh + en)',
  REWORDED_KEYS.every((k) =>
    [zh[k], en[k]].every(
      (s) =>
        typeof s === 'string' &&
        !/窗口|上下文长度|context window|token|window/i.test(s) &&
        !/已超出所选模型窗口|history will be compacted/i.test(s),
    ),
  ),
)

const placeholders = (s) => {
  const str = String(s ?? '')
  const names = []
  for (let i = 0; i < str.length; i++) {
    if (str[i] !== '{') continue
    let depth = 0
    let end = -1
    for (let j = i; j < str.length; j++) {
      if (str[j] === '{') depth++
      else if (str[j] === '}') {
        depth--
        if (depth === 0) { end = j; break }
      }
    }
    if (end < 0) break
    const inner = str.slice(i + 1, end)
    const m = /^([A-Za-z0-9_]+)/.exec(inner)
    if (m) names.push(m[1])
    i = end
  }
  return JSON.stringify([...new Set(names)].sort())
}

for (const code of ALL_LOCALES) {
  const dict = code === 'zh' ? zh : code === 'en' ? en : JSON.parse(readFileSync(joinPath(localesDir, `${code}.json`), 'utf8'))
  const keys = Object.keys(dict)
  const missing = requiredKeys.filter((k) => typeof dict[k] !== 'string')
  const extra = keys.filter((k) => !(k in zh))
  const empty = keys.filter((k) => typeof dict[k] !== 'string' || dict[k].length === 0)
  const phDrift = keys.filter((k) => k in zh && placeholders(dict[k]) !== placeholders(zh[k]))
  const brandBad = keys.filter(
    (k) => k !== 'output.workspace.missingToolchainBody' && /fatiao/.test(String(dict[k])),
  )
  check(`${code}: every zh key present`, missing.length === 0, missing.slice(0, 5).join(', '))
  check(`${code}: no unexpected extra keys`, extra.length === 0, extra.slice(0, 5).join(', '))
  check(`${code}: every value non-empty`, empty.length === 0, empty.slice(0, 5).join(', '))
  check(`${code}: placeholder tokens match zh verbatim`, phDrift.length === 0, phDrift.slice(0, 5).join(', '))
  check(`${code}: no lowercase "fatiao" in copy`, brandBad.length === 0, brandBad.slice(0, 5).join(', '))
  check(`${code}: t() resolves every MESSAGE_KEY from the built-in dict`, requiredKeys.every((k) => t(code, k) === dict[k]))
}

// Manifest still accepts an i18n-brick third-party locale pack.
{
  const manifest = {
    id: 'locale-fr',
    name: 'French Pack',
    version: '0.0.1',
    api: 2,
    bricks: ['i18n'],
  }
  let parsed = false
  try {
    parsePluginManifest(manifest)
    parsed = true
  } catch {
    parsed = false
  }
  check('third-party i18n-brick pack manifest is schema-valid', parsed)
  check('locale-fr slug is claimable when no active dir', slugCollides('', 'locale-fr') === false)
}

// Runtime overlay path for third-party `locales.json`: can override built-in key and add a new locale.
{
  resetLocaleOverlays()
  registerLocaleStrings('ja', { 'settings.completionChime': 'オーバーライド' })
  check('third-party overlay overrides a built-in ja key', t('ja', 'settings.completionChime') === 'オーバーライド')
  registerLocaleStrings('fr', { 'settings.completionChime': 'Cloche de fin' })
  check('third-party overlay adds a new locale to listLocales', listLocales().includes('fr'))
  check('third-party overlay resolves fr key', t('fr', 'settings.completionChime') === 'Cloche de fin')
  resetLocaleOverlays()
  check('resetLocaleOverlays restores built-in ja and removes fr', t('ja', 'settings.completionChime') !== 'オーバーライド' && !listLocales().includes('fr'))
  check('listLocales after reset is exact 9 built-ins', JSON.stringify(listLocales()) === JSON.stringify(ALL_LOCALES))
}

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
