#!/usr/bin/env node
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const locales = JSON.parse(readFileSync(join(HERE, 'locales.json'), 'utf8'))
const SHIPPED = ['zh', 'en', 'ja', 'ko', 'ru', 'vi', 'ar', 'es', 'zh-hant']
const NON_EN = ['ja', 'ko', 'ru', 'vi', 'ar', 'es', 'zh-hant']
let failed = 0
function check(name, fn) {
  try {
    fn()
    console.log(`PASS: ${name}`)
  } catch (error) {
    failed++
    console.error(`FAIL: ${name} | ${error.message}`)
  }
}

check('knowledge locales.json locale set', () => assert.deepEqual(Object.keys(locales).sort(), [...SHIPPED].sort()))
check('knowledge non-zh/en key set matches en', () => {
  const enKeys = Object.keys(locales.en).sort()
  for (const locale of NON_EN) assert.deepEqual(Object.keys(locales[locale]).sort(), enKeys, locale)
})
check('knowledge ja kb.title is Japanese', () => assert.equal(locales.ja['kb.title'], 'ナレッジベース'))
check('knowledge ar kb.title is Arabic', () => assert.equal(locales.ar['kb.title'], 'قواعد المعرفة'))
check('knowledge zh-hant kb.title', () => assert.equal(locales['zh-hant']['kb.title'], '知識庫'))
check('knowledge leftover English chrome is gone', () => {
  for (const locale of NON_EN) {
    for (const key of ['kb.title', 'kb.empty', 'kb.create', 'kb.files', 'kb.noFiles']) {
      const value = locales[locale][key]
      assert.ok(typeof value === 'string' && value.trim().length > 0, `${locale}.${key} is empty`)
      assert.notEqual(value, locales.en[key], `${locale}.${key} is still English`)
      assert.ok(!value.startsWith('plugin.knowledge.'), `${locale}.${key} is a key`)
    }
  }
})
check('knowledge nav.label preserved', () => {
  assert.equal(locales.ja['nav.label'], 'ナレッジ')
  assert.equal(locales.ar['nav.label'], 'قاعدة المعرفة')
})

if (failed) process.exitCode = 1
else console.log('knowledge locales parity: all checks passed')
