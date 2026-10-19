#!/usr/bin/env node
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
    const parent = context.parentURL || ''
    if (/\.ts$/.test(parent) && !parent.includes('node_modules') &&
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mts|mjs|cjs|js|json)$/.test(specifier)) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { heatmapWeekdayTicks } = await import('./heatmapWeekdays.ts')
const locales = ['ja', 'ko', 'ru', 'vi', 'ar', 'es', 'zh-hant']
const expected = { ja: 'なし', ko: '없음', ru: 'Нет', vi: 'Không', ar: 'لا شيء', es: 'Ninguno', 'zh-hant': '無' }
let failures = 0
let passed = 0
function check(name, fn) {
  try { fn(); passed++; console.log('PASS ' + name) }
  catch (e) { failures++; console.error('FAIL ' + name + ': ' + (e.stack || e.message)) }
}

check('zh ticks are 一 三 五', () => assert.deepEqual(heatmapWeekdayTicks('zh'), ['', '一', '', '三', '', '五', '']))
check('en ticks are M W F', () => assert.deepEqual(heatmapWeekdayTicks('en'), ['', 'M', '', 'W', '', 'F', '']))
check('ar ticks are not MWF', () => {
  const ticks = heatmapWeekdayTicks('ar')
  assert.notEqual(ticks[1], 'M')
  assert.equal(ticks.length, 7)
  assert.equal(ticks[0], '')
  assert.equal(ticks[2], '')
})
check('ja ticks are 月 水 金', () => assert.deepEqual(heatmapWeekdayTicks('ja'), ['', '月', '', '水', '', '金', '']))
check('gutter pattern', () => {
  for (const locale of ['zh', 'en', 'ja', 'ko', 'ru', 'vi', 'ar', 'es', 'zh-hant']) {
    const ticks = heatmapWeekdayTicks(locale)
    for (const i of [0, 2, 4, 6]) assert.equal(ticks[i], '')
    for (const i of [1, 3, 5]) assert.equal(typeof ticks[i], 'string') && assert.ok(ticks[i].length > 0)
  }
})
check('projectNone overlays are not English None', () => {
  for (const locale of locales) {
    const path = new URL(`../../../../resources/plugins/locale-${locale}/hostLocales.json`, import.meta.url)
    const data = JSON.parse(readFileSync(path, 'utf8'))
    assert.notEqual(data[locale]['chat.projectNone'], 'None')
    assert.equal(data[locale]['chat.projectNone'], expected[locale])
  }
})

console.log(`\n${passed} passed / ${failures} failed`)
process.exit(failures ? 1 : 0)
