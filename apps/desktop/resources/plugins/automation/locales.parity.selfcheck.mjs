import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const locales = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'locales.json'), 'utf8'))
const SHIPPED = ['zh', 'en', 'ja', 'ko', 'ru', 'vi', 'ar', 'es', 'zh-hant']
const NON_EN = ['ja', 'ko', 'ru', 'vi', 'ar', 'es', 'zh-hant']
let failures = 0
const check = (name, assertion) => {
  try { assertion(); console.log('PASS ', name) }
  catch (error) { failures += 1; console.log('FAIL ', name, error.message) }
}

check('automation locales.json locale set', () => assert.deepEqual(Object.keys(locales).sort(), [...SHIPPED].sort()))
check('automation non-zh/en key set matches en', () => {
  const expected = Object.keys(locales.en).sort()
  for (const locale of NON_EN) assert.deepEqual(Object.keys(locales[locale]).sort(), expected, locale)
})
check('automation ja empty is Japanese', () => assert.equal(locales.ja.empty, '自動化タスクはまだありません'))
check('automation ar empty is Arabic', () => assert.equal(locales.ar.empty, 'لا توجد مهام أتمتة'))
check('automation leftover English chrome is gone', () => {
  for (const locale of NON_EN) {
    for (const key of ['empty', 'btn.add', 'row.name', 'row.goal', 'row.schedule', 'row.lastRun', 'row.enabled']) {
      assert.notEqual(locales[locale][key], locales.en[key], `${locale}.${key}`)
    }
  }
})
check('automation nav.label preserved', () => {
  assert.equal(locales.ja['nav.label'], '自動化')
  assert.equal(locales.ar['nav.label'], 'الأتمتة')
})
check('automation everyMinutes keeps {n}', () => {
  for (const locale of SHIPPED) assert.match(locales[locale]['row.everyMinutes'], /\{n\}/, locale)
})

if (failures) process.exitCode = 1
else console.log('RESULT: 7 passed, 0 failed')
