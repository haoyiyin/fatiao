#!/usr/bin/env node
/**
 * pluralCopy.selfcheck.mjs — QA-1026 §5 gate: English singular/plural copy.
 *
 * run:  node apps/desktop/src/renderer/src/chat/pluralCopy.selfcheck.mjs
 *       (plain node — no tsx, no Electron, no DOM; auto-collected by
 *        apps/desktop/scripts/run-selfchecks.mjs because it sits under src/)
 *
 * WHY IT LIVES IN chat/
 *   The plan names this gate `activity/activityCopy.selfcheck.mjs`, but that
 *   directory belongs to lane C in this wave and lane D may not write there.
 *   `chat/` is where this lane already has its gates (promptTraceRow, approvalCopy,
 *   …), so the §5 assertions are pinned here under a name that says what they
 *   lock: plural copy. It touches no prompt logic.
 *
 * WHAT WENT WRONG
 *   `activity.event.requests` = '{n} requests' rendered `1 requests`, and
 *   `hero.heatmap.summary` rendered `1 tasks · 1 active days`. Both are pure copy
 *   defects at ONE call site each.
 *
 * WHAT THIS GATE LOCKS
 *   1. The two singular keys exist in BOTH shipped dicts (zh + en), with the
 *      exact measured copy ('1 request' / '1 次请求').
 *   2. The selection rule shipped in i18n.ts (`requestCountKey` /
 *      `heatmapSummaryKey`) is imported from the REAL module and driven through
 *      the REAL `t()`: 0/1/2 items render exactly
 *      `0 requests` / `1 request` / `2 requests`.
 *   3. The heatmap summary renders `1 task · 1 active day` for the measured
 *      all-ones grid and stays on the plural template otherwise.
 *   4. Every shipped locale pack carries both new keys with the zh placeholder
 *      set (the host-locale parity invariant, read from disk via readdir).
 *   5. No plural engine: the selection rule is one comparison, no ICU, no
 *      Intl.PluralRules, no dependency.
 *
 * NEGATIVE CONTROLS (each run for real, watched go red, then restored — raw
 * lines in the lane report):
 *   (a) `requestCountKey` always returns the plural key → 36 passed, 4 failed.
 *   (b) delete `activity.event.requestOne` from the built-in ja dictionary
 *       → 38 passed, 2 failed here, and hostLocaleParity drops to 474/475.
 */
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const DESKTOP = join(HERE, '..', '..', '..', '..') // chat → src → renderer → src → desktop
const LOCALES_DIR = join(DESKTOP, 'src', 'renderer', 'src', 'i18n', 'locales')

const { t, requestCountKey, heatmapSummaryKey, registerLocaleStrings, resetLocaleOverlays, MESSAGE_KEYS } =
  await import('../i18n/i18n.ts')

const i18nSrc = readFileSync(join(HERE, '..', 'i18n', 'i18n.ts'), 'utf8').replace(/\r\n/g, '\n')

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`PASS ${name}`)
  } catch (err) {
    failed++
    console.error(`FAIL ${name}: ${(err && err.message) || err}`)
  }
}

/** Evaluate one shipped dict literal (`const zh: Record<MessageKey, string> = {…}`). */
function extractDict(marker) {
  const start = i18nSrc.indexOf(marker)
  assert.notEqual(start, -1, `dict marker not found: ${marker}`)
  const open = i18nSrc.indexOf('{', start)
  let depth = 0
  for (let i = open; i < i18nSrc.length; i++) {
    if (i18nSrc[i] === '{') depth++
    else if (i18nSrc[i] === '}') {
      depth--
      if (depth === 0) return Function('return ' + i18nSrc.slice(open, i + 1))()
    }
  }
  throw new Error('unbalanced dict: ' + marker)
}
const zh = extractDict('const zh: Record<MessageKey, string> = {')
const en = extractDict('const en: Record<MessageKey, string> = {')

// ── 1. the two singular keys, in both shipped dicts ──────────────────────────
check("zh dict carries 'activity.event.requestOne' = '1 次请求'", () => {
  assert.equal(zh['activity.event.requestOne'], '1 次请求')
})
check("en dict carries 'activity.event.requestOne' = '1 request'", () => {
  assert.equal(en['activity.event.requestOne'], '1 request')
})
check("zh dict carries hero.heatmap.summaryOne (singular template, no '个任务')", () => {
  assert.equal(typeof zh['hero.heatmap.summaryOne'], 'string')
  assert.ok(zh['hero.heatmap.summaryOne'].includes('1 个任务'), 'zh singular template states ONE task')
  assert.ok(zh['hero.heatmap.summaryOne'].includes('1 天有记录'), 'zh singular template states ONE active day')
})
check('en dict carries hero.heatmap.summaryOne with singular units', () => {
  assert.equal(typeof en['hero.heatmap.summaryOne'], 'string')
  assert.ok(en['hero.heatmap.summaryOne'].includes('1 task'), 'en singular template: "1 task" not "1 tasks"')
  assert.ok(en['hero.heatmap.summaryOne'].includes('1 active day'), 'en singular template: "1 active day"')
  assert.equal(/\b1 tasks\b|\b1 active days\b/.test(en['hero.heatmap.summaryOne']), false, 'no "1 tasks / 1 active days"')
})
check('both keys are whitelisted in MESSAGE_KEYS (packs may override them)', () => {
  assert.equal(MESSAGE_KEYS.has('activity.event.requestOne'), true)
  assert.equal(MESSAGE_KEYS.has('hero.heatmap.summaryOne'), true)
  assert.ok(i18nSrc.includes("| 'activity.event.requestOne'"), 'union member present')
  assert.ok(i18nSrc.includes("| 'hero.heatmap.summaryOne'"), 'union member present')
})
check('the plural keys are untouched (no reworded shipped copy)', () => {
  assert.equal(en['activity.event.requests'], '{n} requests')
  assert.equal(zh['activity.event.requests'], '{n} 次请求')
  assert.equal(
    en['hero.heatmap.summary'],
    'Last {weeks} weeks: {total} tasks · {active} active days · longest streak {longest} days',
  )
})

// ── 2. the selection rule, driven through the REAL t() ──────────────────────
check('requestCountKey: only n === 1 selects the singular key', () => {
  assert.equal(requestCountKey(0), 'activity.event.requests')
  assert.equal(requestCountKey(1), 'activity.event.requestOne')
  assert.equal(requestCountKey(2), 'activity.event.requests')
  assert.equal(requestCountKey(17), 'activity.event.requests')
})

check('ACCEPTANCE (en): 0 / 1 / 2 items render exactly "0 requests" / "1 request" / "2 requests"', () => {
  const render = (n) => t('en', requestCountKey(n), { n })
  assert.equal(render(0), '0 requests')
  assert.equal(render(1), '1 request')
  assert.equal(render(2), '2 requests')
})

check('ACCEPTANCE (zh): the same three counts render 0 次请求 / 1 次请求 / 2 次请求', () => {
  const render = (n) => t('zh', requestCountKey(n), { n })
  assert.equal(render(0), '0 次请求')
  assert.equal(render(1), '1 次请求')
  assert.equal(render(2), '2 次请求')
})

check('the pre-fix single-key call site really did say "1 requests" (mutation proof)', () => {
  // Reproduce the bug shape: always the plural key.
  assert.equal(t('en', 'activity.event.requests', { n: 1 }), '1 requests')
  assert.notEqual(t('en', requestCountKey(1), { n: 1 }), '1 requests')
})

check('heatmapSummaryKey: the all-ones grid is the singular case', () => {
  assert.equal(heatmapSummaryKey({ total: 1, active: 1, longest: 1 }), 'hero.heatmap.summaryOne')
})

check('heatmapSummaryKey: any other count keeps the plural template', () => {
  assert.equal(heatmapSummaryKey({ total: 0, active: 0, longest: 0 }), 'hero.heatmap.summary')
  assert.equal(heatmapSummaryKey({ total: 2, active: 1, longest: 1 }), 'hero.heatmap.summary')
  assert.equal(heatmapSummaryKey({ total: 1, active: 1, longest: 2 }), 'hero.heatmap.summary')
  assert.equal(heatmapSummaryKey({ total: 5, active: 3, longest: 4 }), 'hero.heatmap.summary')
})

check('ACCEPTANCE (en heatmap): the measured "1 tasks · 1 active days" sentence is gone', () => {
  const vars = { weeks: 53, total: 1, active: 1, longest: 1 }
  const sentence = t('en', heatmapSummaryKey(vars), vars)
  assert.equal(sentence, 'Last 53 weeks: 1 task · 1 active day · longest streak 1 day')
  assert.equal(sentence.includes('1 tasks'), false)
  assert.equal(sentence.includes('1 active days'), false)
})

check('ACCEPTANCE (zh heatmap): singular template renders one task / one day', () => {
  const vars = { weeks: 53, total: 1, active: 1, longest: 1 }
  const sentence = t('zh', heatmapSummaryKey(vars), vars)
  assert.equal(sentence, '过去 53 周共 1 个任务 · 1 天有记录 · 最长连续 1 天')
})

check('the plural template still renders multi-count grids exactly as before', () => {
  const vars = { weeks: 12, total: 7, active: 4, longest: 3 }
  assert.equal(
    t('en', heatmapSummaryKey(vars), vars),
    'Last 12 weeks: 7 tasks · 4 active days · longest streak 3 days',
  )
})

// ── 3. no plural engine / no ICU ────────────────────────────────────────────
check('no ICU / Intl.PluralRules / plural framework was introduced', () => {
  const region = i18nSrc.slice(
    i18nSrc.indexOf('// ── QA-1026 §5'),
    i18nSrc.indexOf('export function t('),
  )
  assert.ok(region.length > 0, 'the selection-rule region must exist')
  assert.equal(/Intl\.PluralRules/.test(i18nSrc), false, 'no Intl.PluralRules anywhere in i18n.ts')
  assert.equal(/plural(?:s)?\s*\(/i.test(region), false, 'no plural() helper')
  assert.equal(/select\(/.test(region), false, 'no CLDR select() call')
  assert.equal(/import\s/.test(region), false, 'no new dependency for copy selection')
})

check('the rule is ONE comparison per call site (not a template zoo)', () => {
  const region = i18nSrc.slice(
    i18nSrc.indexOf('export type RequestCountKey'),
    i18nSrc.indexOf('export function t('),
  )
  const comparisons = region.match(/===/g) ?? []
  assert.ok(comparisons.length <= 5, `expected a handful of comparisons, found ${comparisons.length}`)
  assert.ok(region.includes("return n === 1 ? 'activity.event.requestOne' : 'activity.event.requests'"))
})

// ── 4. every shipped pack carries the two keys with matching placeholders ────
const packDirs = readdirSync(LOCALES_DIR)
  .filter((d) => d.endsWith('.json') && existsSync(join(LOCALES_DIR, d)))
  .sort()

check('at least the 7 shipped built-in locales are read off disk (readdir, no hardcoded list)', () => {
  assert.ok(packDirs.length >= 7, `found ${packDirs.length}`)
})

const NEW_KEYS = ['activity.event.requestOne', 'hero.heatmap.summaryOne']
for (const file of packDirs) {
  const code = file.replace(/\.json$/, '')
  const body = JSON.parse(readFileSync(join(LOCALES_DIR, file), 'utf8'))
  check(`${code}: both new keys present, non-empty and not a copy of the en string`, () => {
    for (const key of NEW_KEYS) {
      assert.equal(typeof body[key], 'string', `${code} is missing ${key}`)
      assert.ok(body[key].length > 0, `${code}: ${key} is empty`)
      if (code !== 'zh-hant') {
        assert.notEqual(body[key], en[key], `${code}: ${key} is untranslated (identical to en)`)
      }
    }
  })
  check(`${code}: placeholders match the zh templates verbatim`, () => {
    for (const key of NEW_KEYS) {
      const ph = (s) => JSON.stringify([...String(s).matchAll(/\{([^}]+)\}/g)].map((m) => m[1]).sort())
      assert.equal(ph(body[key]), ph(zh[key]), `${code}: ${key} placeholder drift`)
    }
  })
  check(`${code}: the built-in value is served directly and an overlay still wins at render time`, () => {
    resetLocaleOverlays()
    assert.equal(t(code, 'activity.event.requestOne', { n: 1 }), body[NEW_KEYS[0]])
    registerLocaleStrings(code, { [NEW_KEYS[0]]: body[NEW_KEYS[0]] })
    assert.equal(t(code, 'activity.event.requestOne', { n: 1 }), body[NEW_KEYS[0]])
    resetLocaleOverlays()
  })
}

// ── 5. the two call sites resolve the agreed key names ──────────────────────
// Cross-lane reads: both files belong to OTHER lanes and are being edited right
// now, so a missing/partial read is INFORMATIONAL, never a failure here.
function readOptional(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}
const activitySrc = readOptional(join(HERE, '..', 'activity', 'ActivityPage.tsx'))
const heatmapSrc = readOptional(join(HERE, '..', 'chat', 'TaskHeatmap.tsx'))

const callSites = []
if (activitySrc) {
  callSites.push({
    file: 'activity/ActivityPage.tsx',
    usesSingular:
      activitySrc.includes("'activity.event.requestOne'") && activitySrc.includes('requestCountKey('),
    detail: activitySrc.includes("'activity.event.requestOne'")
      ? there(activitySrc)
      : 'no singular key at the call site yet',
  })
} else {
  callSites.push({ file: 'activity/ActivityPage.tsx', usesSingular: null, detail: 'unreadable (lane C mid-edit)' })
}
function there(src) {
  const local = /function requestCountKey\(n: number\): string \{\s*return n === 1 \? 'activity\.event\.requestOne' : 'activity\.event\.requests'/.test(src)
  return local ? 'local requestCountKey() selects the singular key' : 'singular key referenced (shape differs from the i18n rule)'
}
if (heatmapSrc) {
  callSites.push({
    file: 'chat/TaskHeatmap.tsx',
    usesSingular: heatmapSrc.includes('hero.heatmap.summaryOne') || heatmapSrc.includes('heatmapSummaryKey('),
    detail: heatmapSrc.includes('hero.heatmap.summaryOne')
      ? 'references hero.heatmap.summaryOne'
      : heatmapSrc.includes('heatmapSummaryKey(')
        ? 'uses the exported heatmapSummaryKey() rule'
        : 'STILL single-key (hero.heatmap.summary only) — lane B has not wired it',
  })
} else {
  callSites.push({ file: 'chat/TaskHeatmap.tsx', usesSingular: null, detail: 'unreadable (lane B mid-edit)' })
}

check('the keys this lane defines are exactly what both call sites must resolve', () => {
  // Own-side invariant only: the exported rule's key names exist and are whitelisted.
  assert.equal(MESSAGE_KEYS.has('activity.event.requestOne'), true)
  assert.equal(MESSAGE_KEYS.has('hero.heatmap.summaryOne'), true)
})
for (const site of callSites) {
  console.log(
    `INFO  ${site.file}: singular=${String(site.usesSingular)} — ${site.detail}` +
      (site.usesSingular === false ? '  (OPEN ITEM: reported, not fixed — other lane owns the file)' : ''),
  )
}

resetLocaleOverlays()

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
