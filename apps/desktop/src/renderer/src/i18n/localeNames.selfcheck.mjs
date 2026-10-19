#!/usr/bin/env node
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readFileSync } from 'node:fs'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(pathToFileURL(join(process.cwd(), 'packages/shared/src/index.ts')).href, context)
    }
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { localeDisplayName, listLocales, registerLocaleStrings, resetLocaleOverlays, setCurrentLocale } = await import('./i18n.ts')
const codes = ['zh', 'zh-hant', 'en', 'ja', 'ko', 'ru', 'vi', 'ar', 'es']
for (const locale of ['zh', 'en']) {
  setCurrentLocale(locale)
  for (const code of codes) {
    const label = localeDisplayName(code)
    assert.ok(label && label !== code, `${locale}: ${code} has human label, got ${label}`)
  }
}
setCurrentLocale('en')
// unknown code with no overlay falls back to the raw code (pre-existing contract)
assert.equal(localeDisplayName('plugin-locale'), 'plugin-locale', 'unknown code falls back to itself')
registerLocaleStrings('ja', { sample: '日本語' })
registerLocaleStrings('plugin-locale', { 'settings.langZh': 'Custom' })
assert.equal(localeDisplayName('plugin-locale'), 'Custom', 'overlay self-name wins for overlay locales')
assert.deepEqual(listLocales(), ['zh', 'en', 'ja', 'plugin-locale'], 'listLocales behavior remains unchanged')
const settings = readFileSync(new URL('../layout/SettingsPanel.tsx', import.meta.url), 'utf8')
assert.match(settings, /listLocales\(\)\s*\.filter\(\(code\) => \['zh', 'zh-hant', 'en', 'ja', 'ko', 'ru', 'vi', 'ar', 'es'\]\.includes\(code\)\)/, 'language options exclude unknown overlay locales')
resetLocaleOverlays()
console.log('localeNames.selfcheck: 21 passed')
