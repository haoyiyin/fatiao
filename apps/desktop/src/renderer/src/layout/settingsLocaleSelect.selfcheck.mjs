#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
const sourcePath = join(ROOT, 'src/renderer/src/layout/SettingsPanel.tsx')
const source = readFileSync(sourcePath, 'utf8')
let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`ok - ${name}`)
  } catch (e) {
    failed++
    console.error(`FAIL - ${name}: ${e?.message ?? e}`)
  }
}
function languageSelect(src) {
  const binding = src.indexOf('onChange={(v) => setLocale(v)}')
  if (binding < 0) throw new Error('setLocale Select binding not found')
  const start = src.lastIndexOf('<Select', binding)
  if (start < 0) throw new Error('language Select not found')
  const end = src.indexOf('/>', binding)
  if (end < 0) throw new Error('language Select closing tag not found')
  return src.slice(start, end + 2)
}
function assertListHeight(src) {
  const select = languageSelect(src)
  const match = /\blistHeight\s*=\s*\{\s*(\d+)\s*\}/.exec(select)
  if (!match || Number(match[1]) < 288) throw new Error('language Select listHeight must be at least 288')
}

check('language select sets listHeight to fit nine locales', () => assertListHeight(source))
check('language select still binds listLocales', () => {
  if (!/\blistLocales\(\)/.test(languageSelect(source))) throw new Error('language Select no longer binds listLocales()')
})
check('NEG missing listHeight is rejected', () => {
  const mutated = source.replace(/\s+listHeight\s*=\s*\{\s*\d+\s*\}/, '')
  let rejected = false
  try { assertListHeight(mutated) } catch { rejected = true }
  if (!rejected) throw new Error('removing listHeight did not fail the named assertion')
})

console.log(`summary: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
