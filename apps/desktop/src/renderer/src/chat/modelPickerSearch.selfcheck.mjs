#!/usr/bin/env node
/**
 * chat/modelPickerSearch.selfcheck.mjs
 *
 * Run:
 *   node --import tsx apps/desktop/src/renderer/src/chat/modelPickerSearch.selfcheck.mjs
 *
 * WHY THIS GATE EXISTS
 * ────────────────────
 * Signing into several OAuth providers turns the composer's model dropdown into
 * dozens of rows, so `ModelPicker` now pins a search field above its option list.
 * Two things can silently rot there, and neither is visible from a screenshot:
 *
 *   1. THE FILTER RULE. The query is matched as whitespace-separated tokens against
 *      `label` + the `providerId::modelId` value, and the add-model sentinel row must
 *      ALWAYS survive and stay last — "no model matched" must not also hide the only
 *      row that leads to Settings → Model. That truth table is pure, so it is driven
 *      directly (no React, no DOM, no Electron).
 *   2. THE SOURCE CONTRACTS. The field must be controlled, mirrored into the filter,
 *      keep focus while the highlight moves (↑/↓ must NOT steal the caret), and its
 *      trailing button slot must be stateful: magnifier while empty, clear button
 *      (bringing the caret back) while not. Every one of those is a source shape;
 *      each guard is fed a deliberately broken copy via expectRed() so a gate that
 *      stopped looking at anything cannot stay green.
 *
 * Sections: 1 pure filter · 2 picker source contracts · 3 keyboard/placement wiring ·
 *           4 composer wiring + i18n keys (zh/en + all 7 packs) · 5 negative controls.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ADD_MODEL_OPTION_VALUE,
  makeOAuthLoginModelValue,
  withAddModelRow,
} from './composerModelOptions.ts'
import { extractModelPickerProviders, filterModelPickerOptions } from './modelPickerSearch.ts'
import { t } from '../i18n/i18n.ts'

const here = dirname(fileURLToPath(import.meta.url))
// apps/desktop/src/renderer/src/chat -> apps/desktop
const appDir = join(here, '..', '..', '..', '..')
const resourcesDir = join(appDir, 'resources', 'plugins')
const read = (name) => readFileSync(join(here, name), 'utf8')
const readI18n = () => readFileSync(join(here, '..', 'i18n', 'i18n.ts'), 'utf8')

const modelPickerSrc = read('ModelPicker.tsx')
const chatSrc = read('ChatComposer.tsx')
const newTaskSrc = read('NewTaskPage.tsx')
const cssSrc = readFileSync(join(here, '..', 'App.css'), 'utf8')

let passed = 0
let failed = 0

function check(name, condition) {
  if (condition) {
    passed++
    console.log(`ok   ${name}`)
  } else {
    failed++
    console.log(`FAIL ${name}`)
  }
}

/**
 * Blank comments out, keeping every other byte and newline in place (offsets still
 * line up) and leaving string literals alone. Guards must read CODE: prose may claim
 * anything.
 */
function stripComments(src) {
  let out = ''
  let i = 0
  let quote = null
  while (i < src.length) {
    const c = src[i]
    const next = src[i + 1]
    if (quote) {
      out += c
      if (c === '\\') {
        out += next === undefined ? '' : next
        i += 2
        continue
      }
      if (c === quote) quote = null
      i++
      continue
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c
      out += c
      i++
      continue
    }
    if (c === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i++
      continue
    }
    if (c === '/' && next === '*') {
      i += 2
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n'
        i++
      }
      i += 2
      continue
    }
    out += c
    i++
  }
  return out
}

/** Replace ONE needle; a stale needle throws instead of silently proving nothing. */
function mutate(source, needle, replacement) {
  assert.ok(typeof source === 'string', 'mutate: source is not a string')
  assert.ok(typeof needle === 'string' && needle.length > 0, 'mutate: needle is empty')
  assert.ok(source.includes(needle), `mutate: needle not found: ${JSON.stringify(needle.slice(0, 60))}`)
  return source.split(needle).join(replacement)
}

/** Feed a guard a broken copy; mutate() already proved the needle exists. */
function expectRed(label, source, needle, replacement, guard) {
  const broken = mutate(source, needle, replacement)
  assert.notStrictEqual(broken, source, `mutate changed nothing: ${label}`)
  const failures = guard(broken)
  check(`red: ${label}`, failures.length > 0)
  for (const why of failures) console.log(`     ${why}`)
}

/** Each guard must be green on the file as shipped, or `red:` proves nothing. */
function expectGreen(label, source, guard) {
  const failures = guard(source)
  check(`green: ${label}`, failures.length === 0)
  for (const why of failures) console.log(`     ${why}`)
}

const countOf = (text, needle) => text.split(needle).length - 1

/* ── 1. the pure filter ────────────────────────────────────────────────────── */

const MODEL_ROWS = [
  { label: 'DeepSeek V4 Pro', value: 'deepseek-oauth::deepseek-v4-pro' },
  { label: 'DeepSeek Flash', value: 'deepseek-oauth::deepseek-flash' },
  { label: 'MiniMax M3', value: 'minimax-oauth::minimax-m3' },
  { label: 'Grok 4', value: 'grok-oauth::grok-4' },
]
const ADD_ROW = { label: 'Add custom model', value: ADD_MODEL_OPTION_VALUE }
/** The live shape: models + the appended sentinel (never in the real options array). */
const ROWS = withAddModelRow(MODEL_ROWS, ADD_ROW.label)
const valuesOf = (result) => result.options.map((option) => option.value)

check('the fixture is the live shape: models first, add-model sentinel last',
  ROWS.length === 5 && ROWS[ROWS.length - 1].value === ADD_MODEL_OPTION_VALUE)

const unfiltered = filterModelPickerOptions(ROWS, '')
check('an empty query returns every row, unfiltered',
  unfiltered.options.length === 5 && unfiltered.hasQuery === false)
check('an empty query reports the MODEL rows only (the sentinel is not a match)',
  unfiltered.matchCount === 4)
check('an all-whitespace query counts as empty',
  (() => {
    const result = filterModelPickerOptions(ROWS, '   \t \n ')
    return result.hasQuery === false && result.options.length === 5 && result.matchCount === 4
  })())
check('the empty query hands back a COPY (a caller cannot mutate the prop array)',
  (() => {
    const result = filterModelPickerOptions(ROWS, '')
    return result.options !== ROWS && ROWS[0].value === 'deepseek-oauth::deepseek-v4-pro'
  })())
check('the empty query keeps family order',
  JSON.stringify(valuesOf(unfiltered)) ===
    JSON.stringify([...MODEL_ROWS.map((row) => row.value), ADD_MODEL_OPTION_VALUE]))

const deepseek = filterModelPickerOptions(ROWS, 'deepseek')
check('a label substring matches, case-insensitively',
  filterModelPickerOptions(ROWS, 'DEEPSEEK').matchCount === 2 &&
    deepseek.matchCount === 2 &&
    filterModelPickerOptions(ROWS, 'MiNiMaX').matchCount === 1)
check('a match keeps the sentinel row LAST, even when models matched',
  deepseek.options.length === 3 && deepseek.options[2].value === ADD_MODEL_OPTION_VALUE)
check('the query is reported as applied', deepseek.hasQuery === true)
check('matched rows keep their input order',
  JSON.stringify(valuesOf(deepseek)) ===
    JSON.stringify(['deepseek-oauth::deepseek-v4-pro', 'deepseek-oauth::deepseek-flash', ADD_MODEL_OPTION_VALUE]))

const deepseekFlash = filterModelPickerOptions(ROWS, 'deepseek flash')
check('multi-token: "deepseek flash" matches only the Flash row',
  deepseekFlash.matchCount === 1 && deepseekFlash.options[0].value === 'deepseek-oauth::deepseek-flash')
const minimaxM3 = filterModelPickerOptions(ROWS, '  minimax   m3  ')
check('multi-token with extra whitespace: "minimax m3" matches MiniMax M3',
  minimaxM3.matchCount === 1 && minimaxM3.options[0].value === 'minimax-oauth::minimax-m3')
check('every token has to match, not just one',
  filterModelPickerOptions(ROWS, 'deepseek grok').matchCount === 0)

check('a provider id inside the value matches ("minimax-oauth")',
  (() => {
    const result = filterModelPickerOptions(ROWS, 'minimax-oauth')
    return result.matchCount === 1 && result.options[0].value === 'minimax-oauth::minimax-m3'
  })())
check('a model id inside the value matches ("deepseek-v4-pro")',
  (() => {
    const result = filterModelPickerOptions(ROWS, 'deepseek-v4-pro')
    return result.matchCount === 1 && result.options[0].value === 'deepseek-oauth::deepseek-v4-pro'
  })())
check('the `::` separator is searchable as a space, in either direction',
  filterModelPickerOptions(ROWS, 'oauth deepseek-v4').matchCount === 1 &&
    filterModelPickerOptions(ROWS, 'grok-oauth grok').matchCount === 1)
check('a token may match the label and another the value',
  filterModelPickerOptions(ROWS, 'grok 4').matchCount === 1 &&
    filterModelPickerOptions(ROWS, '4 grok-oauth').matchCount === 1)

const noMatch = filterModelPickerOptions(ROWS, 'zzzz-no-such-model')
check('a non-matching query reports matchCount === 0',
  noMatch.matchCount === 0 && noMatch.hasQuery === true)
check('a non-matching query STILL keeps the add-model row (the way to Settings)',
  noMatch.options.length === 1 && noMatch.options[0].value === ADD_MODEL_OPTION_VALUE)
check('the add-model row is never matched by its own label either',
  (() => {
    const result = filterModelPickerOptions(ROWS, 'custom')
    return result.matchCount === 0 && result.options.length === 1 &&
      result.options[0].value === ADD_MODEL_OPTION_VALUE
  })())
check('several add-model sentinels all survive, in order, after the matches',
  (() => {
    const rows = [{ label: 'A', value: 'p::a' }, ADD_ROW, { label: 'Add another', value: ADD_MODEL_OPTION_VALUE }]
    const result = filterModelPickerOptions(rows, 'a')
    return result.matchCount === 1 && result.options.length === 3 &&
      result.options[2].value === ADD_MODEL_OPTION_VALUE
  })())
check('an empty option list is not a crash',
  (() => {
    const result = filterModelPickerOptions([], 'anything')
    return result.options.length === 0 && result.matchCount === 0 && result.hasQuery === true
  })())
check('garbage queries never throw and never filter',
  [undefined, null, 0, {}, [], true].every((garbage) => {
    const result = filterModelPickerOptions(ROWS, garbage)
    return result.hasQuery === false && result.options.length === 5 && result.matchCount === 4
  }))
check('the filter never mutates its input',
  (() => {
    const before = JSON.stringify(ROWS)
    filterModelPickerOptions(ROWS, 'deepseek')
    filterModelPickerOptions(ROWS, '')
    return JSON.stringify(ROWS) === before
  })())
check('a row with no label still matches on its value',
  filterModelPickerOptions([{ label: '', value: 'openai::gpt-5' }], 'gpt-5').matchCount === 1)


/* ── 1b. provider extraction + provider filter (#86) ───────────────────────── */

const PROVIDER_ROWS = [
  { label: 'DeepSeek / V4 Pro', value: 'deepseek-oauth::v4-pro' },
  { label: 'MiniMax · M3', value: 'minimax-oauth::m3' },
  { label: 'DeepSeek / Flash', value: 'deepseek-oauth::flash' },
  { label: 'FatiaoAI / GLM-5', value: makeOAuthLoginModelValue('fatiaoai-oauth', 'glm-5') },
  { label: 'Add custom model', value: ADD_MODEL_OPTION_VALUE },
]
const PROVIDERS = extractModelPickerProviders(PROVIDER_ROWS)

check('extractModelPickerProviders derives unique ids in first-seen order, skipping the add row',
  JSON.stringify(PROVIDERS) === JSON.stringify([
    { id: 'deepseek-oauth', label: 'DeepSeek' },
    { id: 'minimax-oauth', label: 'MiniMax' },
    { id: 'fatiaoai-oauth', label: 'FatiaoAI' },
  ]))
check('extractModelPickerProviders parses the OAuth login sentinel provider',
  PROVIDERS.some((p) => p.id === 'fatiaoai-oauth'))
check('extractModelPickerProviders honours explicit providerId and providerLabel',
  JSON.stringify(extractModelPickerProviders([
    { label: 'Ignored prefix / Model A', value: 'x::a', providerId: 'custom_p', providerLabel: 'My Provider' },
    { label: 'Model B', value: 'y::b', providerId: 'custom_p' },
    { label: 'Model C', value: 'z::c', providerId: 'custom_q' },
  ])) === JSON.stringify([
    { id: 'custom_p', label: 'My Provider' },
    { id: 'custom_p', label: 'My Provider' },
    { id: 'custom_q', label: 'custom_q' },
  ].filter((p, i, arr) => i === 0 || p.id !== arr[i - 1].id)))
check('extractModelPickerProviders falls back to providerId when the label has no prefix',
  JSON.stringify(extractModelPickerProviders([{ label: 'Just a model', value: 'prov::m' }])) ===
    JSON.stringify([{ id: 'prov', label: 'prov' }]))
check('extractModelPickerProviders tolerates garbage input',
  Array.isArray(extractModelPickerProviders(null)) && extractModelPickerProviders(null).length === 0 &&
    Array.isArray(extractModelPickerProviders([null, {}, { label: '', value: '' }])))

const deepseekOnly = filterModelPickerOptions(PROVIDER_ROWS, '', 'deepseek-oauth')
check('provider filter alone keeps only that provider models, add row still last',
  deepseekOnly.matchCount === 2 &&
    deepseekOnly.hasQuery === true &&
    deepseekOnly.hasFilter === true &&
    JSON.stringify(valuesOf(deepseekOnly)) === JSON.stringify(['deepseek-oauth::v4-pro', 'deepseek-oauth::flash', ADD_MODEL_OPTION_VALUE]))
const providerAndQuery = filterModelPickerOptions(PROVIDER_ROWS, 'flash', 'deepseek-oauth')
check('provider filter AND text query narrows combined',
  providerAndQuery.matchCount === 1 &&
    providerAndQuery.options[0].value === 'deepseek-oauth::flash' &&
    providerAndQuery.options[1].value === ADD_MODEL_OPTION_VALUE)
check('provider filter combined with a non-matching query returns zero models but keeps add row',
  (() => {
    const r = filterModelPickerOptions(PROVIDER_ROWS, 'glm', 'deepseek-oauth')
    return r.matchCount === 0 && r.options.length === 1 && r.options[0].value === ADD_MODEL_OPTION_VALUE
  })())
check('an empty provider argument is equivalent to all providers',
  JSON.stringify(filterModelPickerOptions(PROVIDER_ROWS, '', '')) === JSON.stringify(filterModelPickerOptions(PROVIDER_ROWS, '')) &&
    filterModelPickerOptions(PROVIDER_ROWS, '', '').hasFilter === false)
check('an unknown provider leaves only the add row',
  (() => {
    const r = filterModelPickerOptions(PROVIDER_ROWS, '', 'no-such-provider')
    return r.matchCount === 0 && r.options.length === 1 && r.options[0].value === ADD_MODEL_OPTION_VALUE
  })())
check('provider matching uses explicit providerId when present',
  (() => {
    const rows = [
      { label: 'A', value: 'value-provider::m', providerId: 'explicit-provider' },
      { label: 'B', value: 'other::m' },
    ]
    const r = filterModelPickerOptions(rows, '', 'explicit-provider')
    return r.matchCount === 1 && r.options[0].providerId === 'explicit-provider'
  })())

/* ── 2e. the stylesheet keeps the field pinned and the chrome flat ─────────── */

/** Comments out, then the body of the FIRST rule whose selector list starts with `selector`. */
function cssRuleBody(cssText, selector) {
  const clean = cssText.replace(/\/\*[\s\S]*?\*\//g, '')
  const at = clean.indexOf(selector)
  if (at < 0) return null
  const open = clean.indexOf('{', at)
  if (open < 0) return null
  const close = clean.indexOf('}', open)
  return close < 0 ? null : clean.slice(open + 1, close)
}

/** The search chrome region: the pinned bar through the last row-state rule. */
function searchChromeCss(cssText) {
  const clean = cssText.replace(/\/\*[\s\S]*?\*\//g, '')
  const at = clean.indexOf('.ft-model-picker-search {')
  const end = clean.indexOf('.ft-model-picker-row {')
  if (at < 0 || end < 0 || end < at) return ''
  return clean.slice(at, end)
}

function pinnedSearchCssFailures(cssText) {
  const failures = []
  const list = cssRuleBody(cssText, '.ft-model-picker-list {')
  if (list === null) {
    failures.push('no .ft-model-picker-list rule')
  } else {
    if (/overflow-y:\s*auto/.test(list)) {
      failures.push('.ft-model-picker-list still scrolls as a whole (the pinned field scrolls away)')
    }
    if (!/overflow:\s*hidden/.test(list)) {
      failures.push('.ft-model-picker-list no longer clips (the options column cannot own the scroll)')
    }
  }
  const options = cssRuleBody(cssText, '.ft-model-picker-options {')
  if (options === null) {
    failures.push('no .ft-model-picker-options rule (the scrollable rows column)')
  } else {
    for (const [needle, why] of [
      [/display:\s*flex/, 'display: flex'],
      [/flex-direction:\s*column/, 'flex-direction: column'],
      [/flex:\s*1\s+1\s+auto/, 'flex: 1 1 auto'],
      [/min-height:\s*0/, 'min-height: 0'],
      [/overflow-y:\s*auto/, 'overflow-y: auto'],
      [/gap:\s*1px/, 'gap: 1px'],
    ]) {
      if (!needle.test(options)) failures.push(`.ft-model-picker-options lost ${why}`)
    }
  }
  const bar = cssRuleBody(cssText, '.ft-model-picker-search {')
  if (bar === null) failures.push('no .ft-model-picker-search rule')
  else {
    if (!/flex:\s*0\s+0\s+auto/.test(bar)) {
      failures.push('the pinned field may be squeezed away (no flex: 0 0 auto)')
    }
    if (!/border-bottom:\s*1px solid var\(--ft-border-color\)/.test(bar)) {
      failures.push('the field lost its separation from the option rows')
    }
  }
  for (const [selector, why] of [
    ['.ft-model-picker-search-input {', 'the search input'],
    ['.ft-model-picker-search-btn {', 'the trailing button'],
    ['.ft-model-picker-empty {', 'the empty-state line'],
    ['.ft-model-picker-row-active {', 'the keyboard highlight'],
  ]) {
    if (cssRuleBody(cssText, selector) === null) failures.push(`no ${why} rule (${selector.replace(' {', '')})`)
  }

  const chrome = searchChromeCss(cssText)
  if (chrome === '') {
    failures.push('the search chrome rules are gone from App.css')
    return failures
  }
  const shadows = (chrome.match(/box-shadow:[^;]*;/g) ?? []).filter((s) => !/box-shadow:\s*none/.test(s))
  if (shadows.length > 0) failures.push(`a shadow on the flat search chrome: ${shadows.join(' ')}`)
  const hex = [...chrome.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map((m) => m[0])
  if (hex.length > 0) failures.push(`raw hex colour in the search chrome: ${hex.join(' ')}`)
  const colours = [...chrome.matchAll(/(?<![-\w])(?:color|background):\s*([^;]+);/g)]
    .map((m) => m[1].trim())
    .filter((v) => v !== '' && !/^var\(--ft-[a-z-]+\)$/.test(v) && !['transparent', 'none', 'inherit'].includes(v))
  if (colours.length > 0) failures.push(`raw colour in the search chrome: ${colours.join(' | ')}`)
  const radii = [...chrome.matchAll(/border-radius:\s*([^;]+);/g)].map((m) => m[1].trim())
  const badRadius = radii.filter((r) => !/^var\(--ft-radius-(?:sm|md|lg|pill)\)$/.test(r) && !['0', 'inherit', '6px', '8px'].includes(r))
  if (badRadius.length > 0) failures.push(`radius outside the token ladder: ${badRadius.join(' ')}`)
  return failures
}

/* ── 2. the picker source: where the field is and what it is wired to ─────── */

const picker = stripComments(modelPickerSrc)

/** The pinned search bar element: between its own class and the options column. */
function searchBarText(text) {
  const at = text.indexOf('className="ft-model-picker-search"')
  if (at < 0) return ''
  const end = text.indexOf('className="ft-model-picker-options"', at)
  return text.slice(text.lastIndexOf('<', at), end < 0 ? undefined : end)
}

/** The trailing button slot of the field (opening tag through closing tag). */
function searchButtonText(text) {
  const bar = searchBarText(text)
  const at = bar.indexOf('<button')
  if (at < 0) return ''
  const end = bar.indexOf('</button>', at)
  return end < 0 ? bar.slice(at) : bar.slice(at, end)
}

/** 2a. the field itself: controlled, mirrored, and NOT a blur hazard. */
function searchInputGuardFailures(text) {
  const failures = []
  const bar = searchBarText(text)
  if (bar === '') {
    failures.push('the pinned search bar (.ft-model-picker-search) is gone')
    return failures
  }
  if (!bar.includes('data-ft-model-picker-search="1"')) {
    failures.push('the search input lost its data-ft-model-picker-search hook')
  }
  if (!bar.includes('ref={searchInputRef}')) {
    failures.push('the search input is no longer the element the picker focuses')
  }
  if (!bar.includes('type="text"')) failures.push('the search input is not a text input')
  if (!bar.includes('value={query}')) failures.push('the search input is uncontrolled (no value={query})')
  if (!bar.includes('placeholder={searchPlaceholder}')) {
    failures.push('the search input no longer paints the caller-supplied placeholder')
  }
  if (!bar.includes('aria-label={searchPlaceholder}')) {
    failures.push('the search input lost its accessible name')
  }
  if (!bar.includes('onKeyDown={onSearchKeyDown}')) {
    failures.push('the search input no longer routes its keys into the picker')
  }
  if (!bar.includes('setQuery(event.target.value)')) {
    failures.push('typing in the search input no longer updates the query')
  }
  if (!bar.includes("focusModeRef.current = 'search'")) {
    failures.push('typing no longer claims the keyboard back from a row')
  }
  return failures
}

/** 2b. the trailing slot: magnifier → clear, and clearing keeps the caret. */
function searchButtonGuardFailures(text) {
  const failures = []
  const button = searchButtonText(text)
  if (button === '') {
    failures.push('the field lost its trailing button slot')
    return failures
  }
  if (!button.includes('{query.length === 0 ? <SearchOutlined /> : <CloseOutlined />}')) {
    failures.push('the trailing slot is not stateful (magnifier while empty, close while filtering)')
  }
  if (!button.includes('data-ft-model-picker-clear={query.length > 0 ? \'1\' : undefined}')) {
    failures.push('the clear button hook is no longer gated on a non-empty query')
  }
  if (!button.includes('aria-label={query.length > 0 ? clearSearchLabel : undefined}')) {
    failures.push('the clear button lost its accessible name (or announces itself while empty)')
  }
  if (!button.includes('onMouseDown={(event) => event.preventDefault()}')) {
    failures.push('pressing the trailing slot blurs the field (no mousedown preventDefault)')
  }
  if (!button.includes('setQuery(\'\')')) failures.push('the clear button no longer clears the query')
  if (!button.includes('searchInputRef.current?.focus()')) {
    failures.push('clearing no longer returns the caret to the search field')
  }
  return failures
}

/** 2c. the empty state: only while a query was applied, and never alone. */
function emptyStateGuardFailures(text) {
  const failures = []
  if (!text.includes('data-ft-model-picker-empty="1"')) {
    failures.push('the "no matching models" line lost its data-ft-model-picker-empty hook')
  }
  if (!text.includes('{hasQuery && matchCount === 0 ? (')) {
    failures.push('the empty state is not gated on a query that matched nothing')
  }
  if (!text.includes('{noMatchText}')) {
    failures.push('the empty state no longer paints the caller-supplied copy')
  }
  if (!text.includes('className="ft-model-picker-options"')) {
    failures.push('the scrollable options column (.ft-model-picker-options) is gone')
  }
  const barAt = text.indexOf('className="ft-model-picker-search"')
  const listAt = text.indexOf('role="listbox"')
  const optionsAt = text.indexOf('className="ft-model-picker-options"')
  if (listAt < 0 || barAt < 0 || optionsAt < 0 || !(listAt < barAt && barAt < optionsAt)) {
    failures.push('the search bar must sit INSIDE the portaled listbox, above the option rows')
  }
  return failures
}

/** 2d. the rows painted are the FILTERED ones (never the raw prop array). */
function filteredRowsGuardFailures(text) {
  const failures = []
  if (!text.includes('filterModelPickerOptions(options, query, selectedProvider)')) {
    failures.push('the picker no longer filters through the pure helper with the provider filter')
  }
  if (!text.includes('visibleOptions.map((option, index)')) {
    failures.push('the rows are not painted from the filtered list')
  }
  if (!text.includes('const option = visibleOptions[index]')) {
    failures.push('selectAt addresses the unfiltered array (a filtered click could pick the wrong model)')
  }
  if (!text.includes('if (visibleOptions.length === 0) return')) {
    failures.push('moveActive wraps against the unfiltered length')
  }
  if (!text.includes('rowRefs.current.length = visibleOptions.length')) {
    failures.push('stale row refs are left pointing at rows of a previous query')
  }
  return failures
}


/** 2e. the #86 provider filter: inside the pinned header, accessible, clears text only. */
function providerFilterGuardFailures(text) {
  const failures = []
  if (!text.includes('data-ft-model-picker-provider-filter="1"')) {
    failures.push('the provider filter lost its data-ft-model-picker-provider-filter hook')
  }
  if (!text.includes('className="ft-model-picker-provider-select"')) {
    failures.push('the provider filter select is gone')
  }
  if (!text.includes("aria-label={t(locale, 'composer.model.providerFilterLabel')}")) {
    failures.push('the provider filter lost its translated aria-label')
  }
  if (!text.includes("t(locale, 'composer.model.allProviders')")) {
    failures.push('the provider filter lost the All providers option label')
  }
  if (!text.includes('extractModelPickerProviders(options)')) {
    failures.push('the picker no longer extracts providers from the live options')
  }
  if (!text.includes("const [selectedProvider, setSelectedProvider] = useState('')")) {
    failures.push('the selected provider state is gone')
  }
  if (!text.includes('providers.some((p) => p.id === selectedProvider)')) {
    failures.push('a vanished provider is no longer reset automatically')
  }
  const button = searchButtonText(text)
  if (button.includes('setSelectedProvider')) {
    failures.push('the search clear button clears the provider filter too (must keep it)')
  }
  const bar = searchBarText(text)
  if (!bar.includes('data-ft-model-picker-provider-filter="1"')) {
    failures.push('the provider filter is not inside the pinned search header')
  }
  return failures
}

/* ── 3. keyboard + placement wiring ────────────────────────────────────────── */

/** Body of a `const name = useCallback(...)` block, brace balanced. */
function callbackBody(src, name) {
  const head = src.indexOf(`const ${name} = useCallback(`)
  if (head < 0) return ''
  const arrow = src.indexOf('=> {', head)
  if (arrow < 0) return ''
  const open = src.indexOf('{', arrow)
  let depth = 0
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') {
      depth--
      if (depth === 0) return src.slice(open, i + 1)
    }
  }
  return ''
}

/** 3a. ↑/↓/Enter/Escape/Tab on the field drive the same highlight as the rows. */
function searchKeysGuardFailures(text) {
  const failures = []
  const body = callbackBody(text, 'onSearchKeyDown')
  if (body === '') {
    failures.push('the search field has no key handler (onSearchKeyDown)')
    return failures
  }
  for (const key of ['ArrowDown', 'ArrowUp', 'Enter', 'Escape', 'Tab']) {
    if (!body.includes(`case '${key}'`)) failures.push(`the search field no longer handles ${key}`)
  }
  if (countOf(body, 'event.preventDefault()') < 4) {
    failures.push('the search keys stop preventing the browser default (page scroll / newline / focus escape)')
  }
  if (!body.includes('moveActive(')) failures.push('↑/↓ in the field no longer move the highlight')
  if (!body.includes('selectAt(')) failures.push('Enter in the field no longer selects the highlighted model')
  if (!body.includes('closeList(true)')) failures.push('Escape in the field no longer closes the list and returns focus')
  if (!body.includes("focusModeRef.current = 'row'")) {
    failures.push('Tab from the field never hands the keyboard to the row')
  }
  if (!body.includes('rowRefs.current[active]?.focus()')) {
    failures.push('Tab from the field no longer reaches the active row (and its level button)')
  }
  if (!/if \(event\.nativeEvent\?\.isComposing \|\| event\.keyCode === 229\) return/.test(body)) {
    failures.push('the field no longer ignores IME composition keys (Enter-to-commit picks a model)')
  }
  return failures
}

/** 3b. focus discipline: the field keeps the caret while the highlight moves. */
function focusDisciplineGuardFailures(text) {
  const failures = []
  if (!text.includes('const focusModeRef = useRef<\'search\' | \'row\'>(\'search\')')) {
    failures.push('the search/row focus mode is gone')
  }
  if (!text.includes('if (focusModeRef.current !== \'row\') return')) {
    failures.push('the roving-tabindex effect steals focus from the search field on every query')
  }
  if (!text.includes("rowRefs.current[active]?.scrollIntoView?.({ block: 'nearest' })")) {
    failures.push('the highlighted row is no longer scrolled into view while typing')
  }
  if (!text.includes('searchInputRef.current?.focus()')) {
    failures.push('opening the list no longer focuses the search field')
  }
  if (!text.includes('if (focusModeRef.current !== \'row\') return\n    rowRefs.current[active]?.focus()')) {
    failures.push('the row is focused unconditionally (typing would be interrupted)')
  }
  return failures
}

/** 3c. the popup must not jump sides when filtering shrinks it. */
function stablePlacementGuardFailures(text) {
  const failures = []
  if (!text.includes('const flip = Math.max(wanted, 220) > below && above > below')) {
    failures.push('the flip test measures the shrunk list again (the popup jumps sides while filtering)')
  }
  if (!text.includes('maxHeight: Math.min(360, Math.max(160, room))')) {
    failures.push('the popup height no longer has a usable floor/ceiling while filtered')
  }
  if (!text.includes('overflow: hidden') && !text.includes('placePopupHorizontally({')) {
    failures.push('the placement effect is gone')
  }
  return failures
}

const PICKER_GUARDS = [
  ['the search input is controlled and wired', picker, searchInputGuardFailures],
  ['the trailing slot is stateful (search → clear)', picker, searchButtonGuardFailures],
  ['the empty state only paints beside the add-model row', picker, emptyStateGuardFailures],
  ['the rows painted are the filtered ones', picker, filteredRowsGuardFailures],
  ['the provider filter is wired in the pinned header', picker, providerFilterGuardFailures],
  ['the field owns ↑/↓/Enter/Escape/Tab', picker, searchKeysGuardFailures],
  ['focus stays in the field while the highlight moves', picker, focusDisciplineGuardFailures],
  ['the popup keeps its side while filtering', picker, stablePlacementGuardFailures],
  ['the field is pinned and the chrome is flat (App.css)', cssSrc, pinnedSearchCssFailures],
]
for (const [label, source, guard] of PICKER_GUARDS) expectGreen(label, source, guard)

/* ── 4. both composer mounts + i18n in zh/en and all seven packs ───────────── */

const SEARCH_KEY = 'composer.model.searchPlaceholder'
const NO_MATCH_KEY = 'composer.model.noMatch'
const CLEAR_KEY = 'common.close'

function composerGuardFailures(text) {
  const failures = []
  if (!text.includes(`searchPlaceholder={t(locale, '${SEARCH_KEY}')}`)) {
    failures.push('the mount does not pass a translated searchPlaceholder')
  }
  if (!text.includes(`noMatchText={t(locale, '${NO_MATCH_KEY}')}`)) {
    failures.push('the mount does not pass a translated noMatchText')
  }
  if (!text.includes(`clearSearchLabel={t(locale, '${CLEAR_KEY}')}`)) {
    failures.push('the mount does not pass a translated clearSearchLabel')
  }
  if (countOf(text, '<ModelPicker') !== 1) failures.push('expected exactly one ModelPicker mount')
  return failures
}

for (const [label, src] of [['ChatComposer', chatSrc], ['NewTaskPage', newTaskSrc]]) {
  expectGreen(`${label} wires the search field copy`, stripComments(src), composerGuardFailures)
}

const i18nSrc = readI18n()
check('the new keys are declared in the MessageKey union',
  i18nSrc.includes(`| '${SEARCH_KEY}'`) && i18nSrc.includes(`| '${NO_MATCH_KEY}'`))
check('zh carries the Chinese search copy',
  t('zh', SEARCH_KEY) === '搜索模型…' && t('zh', NO_MATCH_KEY) === '没有匹配的模型')
check('en carries the English search copy',
  t('en', SEARCH_KEY) === 'Search models…' && t('en', NO_MATCH_KEY) === 'No matching models')
check('both dicts declare each key exactly once (union + zh + en = 3 mentions)',
  countOf(i18nSrc, `'${SEARCH_KEY}'`) === 3 && countOf(i18nSrc, `'${NO_MATCH_KEY}'`) === 3)
check('the clear button reuses an existing translated key',
  t('zh', CLEAR_KEY) !== CLEAR_KEY && t('en', CLEAR_KEY) !== CLEAR_KEY)

const PROVIDER_FILTER_KEY = 'composer.model.providerFilterLabel'
const ALL_PROVIDERS_KEY = 'composer.model.allProviders'
check('provider filter keys are declared in the MessageKey union',
  i18nSrc.includes(`| '${PROVIDER_FILTER_KEY}'`) && i18nSrc.includes(`| '${ALL_PROVIDERS_KEY}'`))
check('zh/en carry the provider filter copy',
  t('zh', PROVIDER_FILTER_KEY) === '按提供商筛选' &&
    t('en', PROVIDER_FILTER_KEY) === 'Filter by provider' &&
    t('zh', ALL_PROVIDERS_KEY) === '全部提供商' &&
    t('en', ALL_PROVIDERS_KEY) === 'All providers')
check('both dicts declare the provider filter keys exactly once (union + zh + en = 3 mentions)',
  countOf(i18nSrc, `'${PROVIDER_FILTER_KEY}'`) === 3 && countOf(i18nSrc, `'${ALL_PROVIDERS_KEY}'`) === 3)
check('composer.model.badge.downgraded is removed from i18n and packs',
  !i18nSrc.includes('composer.model.badge.downgraded'))

/** The exact translation each shipped pack must carry (no English placeholders). */
const PACK_COPY = {
  ar: ['البحث عن نموذج…', 'لا توجد نماذج مطابقة'],
  es: ['Buscar modelos…', 'No hay modelos coincidentes'],
  ja: ['モデルを検索…', '一致するモデルがありません'],
  ko: ['모델 검색…', '일치하는 모델이 없습니다'],
  ru: ['Поиск моделей…', 'Подходящие модели не найдены'],
  vi: ['Tìm kiếm mô hình…', 'Không có mô hình phù hợp'],
  'zh-hant': ['搜尋模型…', '沒有相符的模型'],
}

for (const [code, [searchCopy, noMatchCopy]] of Object.entries(PACK_COPY)) {
  const raw = readFileSync(join(resourcesDir, `locale-${code}`, 'hostLocales.json'), 'utf8')
  const data = JSON.parse(raw)
  const dict = data[code]
  check(`locale-${code}: the pack keeps its own top-level locale only`,
    JSON.stringify(Object.keys(data)) === JSON.stringify([code]))
  check(`locale-${code}: carries the translated search placeholder`,
    dict?.[SEARCH_KEY] === searchCopy)
  check(`locale-${code}: carries the translated no-match copy`,
    dict?.[NO_MATCH_KEY] === noMatchCopy)
  check(`locale-${code}: the copy is not the English fallback`,
    dict?.[SEARCH_KEY] !== 'Search models…' || code === 'en')
  check(`locale-${code}: carries both provider-filter keys`,
    typeof dict?.[PROVIDER_FILTER_KEY] === 'string' && dict[PROVIDER_FILTER_KEY].length > 0 &&
      typeof dict?.[ALL_PROVIDERS_KEY] === 'string' && dict[ALL_PROVIDERS_KEY].length > 0)
  check(`locale-${code}: drops the removed downgraded badge key`,
    !('composer.model.badge.downgraded' in dict))
  check(`locale-${code}: carries all seven global thinking level keys`,
    ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].every(
      (lvl) => typeof dict?.[`composer.thinking.level.${lvl}`] === 'string' && dict[`composer.thinking.level.${lvl}`].length > 0,
    ))
}

/* ── 5. negative controls ──────────────────────────────────────────────────── */

expectRed(
  'the search input loses its hook',
  picker,
  'data-ft-model-picker-search="1"',
  'data-ft-model-picker-search="0"',
  searchInputGuardFailures,
)
expectRed(
  'the search input stops mirroring the query (views never filter)',
  picker,
  'setQuery(event.target.value)',
  'void event.target.value',
  searchInputGuardFailures,
)
expectRed(
  'the search input goes uncontrolled',
  picker,
  'value={query}',
  'defaultValue={query}',
  searchInputGuardFailures,
)
expectRed(
  'the trailing slot keeps the magnifier forever (no way to clear)',
  picker,
  '{query.length === 0 ? <SearchOutlined /> : <CloseOutlined />}',
  '<SearchOutlined />',
  searchButtonGuardFailures,
)
expectRed(
  'the clear hook is painted even with an empty query',
  picker,
  "data-ft-model-picker-clear={query.length > 0 ? '1' : undefined}",
  'data-ft-model-picker-clear="1"',
  searchButtonGuardFailures,
)
expectRed(
  'pressing the trailing slot blurs the field (the popup closes)',
  picker,
  'onMouseDown={(event) => event.preventDefault()}',
  'onMouseDown={() => {}}',
  searchButtonGuardFailures,
)
expectRed(
  'clearing stops clearing',
  picker,
  "if (query.length > 0) setQuery('')",
  'if (query.length > 0) void 0',
  searchButtonGuardFailures,
)
expectRed(
  'clearing drops the caret (one more click to keep typing)',
  picker,
  "                      if (query.length > 0) setQuery('')\n                      searchInputRef.current?.focus()",
  "                      if (query.length > 0) setQuery('')",
  searchButtonGuardFailures,
)
expectRed(
  'the empty-state line loses its hook',
  picker,
  'data-ft-model-picker-empty="1"',
  'data-ft-model-picker-empty-off="1"',
  emptyStateGuardFailures,
)
expectRed(
  'the empty state paints without a query',
  picker,
  '{hasQuery && matchCount === 0 ? (',
  '{matchCount === 0 ? (',
  emptyStateGuardFailures,
)
expectRed(
  'the empty state drops the translated copy',
  picker,
  '{noMatchText}',
  "{'No results'}",
  emptyStateGuardFailures,
)
expectRed(
  'the rows are painted from the unfiltered array again',
  picker,
  'visibleOptions.map((option, index)',
  'options.map((option, index)',
  filteredRowsGuardFailures,
)
expectRed(
  'selectAt addresses the unfiltered array',
  picker,
  'const option = visibleOptions[index]',
  'const option = options[index]',
  filteredRowsGuardFailures,
)
expectRed(
  'stale row refs are kept',
  picker,
  'rowRefs.current.length = visibleOptions.length',
  '',
  filteredRowsGuardFailures,
)
expectRed(
  'the field stops handling ArrowDown',
  picker,
  "        case 'ArrowDown':\n          event.preventDefault()\n          focusModeRef.current = 'search'",
  "        case 'ArrowDownNever':\n          event.preventDefault()\n          focusModeRef.current = 'search'",
  searchKeysGuardFailures,
)
expectRed(
  'Tab from the field no longer reaches the active row',
  picker,
  'rowRefs.current[active]?.focus()',
  'void 0',
  searchKeysGuardFailures,
)
expectRed(
  'the highlight effect steals focus from the field while typing',
  picker,
  "if (focusModeRef.current !== 'row') return\n    rowRefs.current[active]?.focus()",
  "rowRefs.current[active]?.focus()",
  focusDisciplineGuardFailures,
)
expectRed(
  'the highlighted row is no longer scrolled into view',
  picker,
  "rowRefs.current[active]?.scrollIntoView?.({ block: 'nearest' })",
  '',
  focusDisciplineGuardFailures,
)
expectRed(
  'the popup re-measures the shrunk list and jumps sides',
  picker,
  'const flip = Math.max(wanted, 220) > below && above > below',
  'const flip = wanted > below && above > below',
  stablePlacementGuardFailures,
)
expectRed(
  'ChatComposer passes a hard-coded placeholder',
  chatSrc,
  `searchPlaceholder={t(locale, '${SEARCH_KEY}')}`,
  'searchPlaceholder="Search"',
  composerGuardFailures,
)
expectRed(
  'NewTaskPage drops the no-match copy',
  newTaskSrc,
  `noMatchText={t(locale, '${NO_MATCH_KEY}')}`,
  '',
  composerGuardFailures,
)
expectRed(
  'NewTaskPage drops the clear-button label',
  newTaskSrc,
  `clearSearchLabel={t(locale, '${CLEAR_KEY}')}`,
  '',
  composerGuardFailures,
)
expectRed(
  'the whole list scrolls again (the pinned field scrolls away)',
  cssSrc,
  'overflow: hidden;\n  padding: 4px;\n  border: var(--ft-border);',
  'overflow-y: auto;\n  padding: 4px;\n  border: var(--ft-border);',
  pinnedSearchCssFailures,
)
expectRed(
  'the options column can no longer shrink (the field is pushed out of the box)',
  cssSrc,
  '  gap: 1px;\n  min-height: 0;\n  overflow-y: auto;\n}',
  '  gap: 1px;\n  overflow-y: auto;\n}',
  pinnedSearchCssFailures,
)
expectRed(
  'the pinned field may be squeezed away',
  cssSrc,
  '  gap: 4px;\n  flex: 0 0 auto;\n  padding: 2px 2px 4px;',
  '  gap: 4px;\n  padding: 2px 2px 4px;',
  pinnedSearchCssFailures,
)
expectRed(
  'the empty-state line is unstyled (raw colour)',
  cssSrc,
  '.ft-model-picker-row-active {\n  background: var(--ft-bg-hover);\n}',
  '.ft-model-picker-row-active {\n  background: #262626;\n}',
  pinnedSearchCssFailures,
)
expectRed(
  'the search chrome grows a shadow',
  cssSrc,
  '.ft-model-picker-empty {\n  padding: 10px 8px;',
  '.ft-model-picker-empty {\n  box-shadow: 0 1px 2px var(--ft-shadow-sm);\n  padding: 10px 8px;',
  pinnedSearchCssFailures,
)


expectRed(
  'the provider filter select is removed',
  picker,
  'data-ft-model-picker-provider-filter="1"',
  'data-ft-model-picker-provider-filter="0"',
  providerFilterGuardFailures,
)
expectRed(
  'the provider filter stops extracting live providers',
  picker,
  'extractModelPickerProviders(options)',
  '[]',
  providerFilterGuardFailures,
)
expectRed(
  'the provider filter loses its translated aria-label',
  picker,
  "aria-label={t(locale, 'composer.model.providerFilterLabel')}",
  'aria-label="Provider"',
  providerFilterGuardFailures,
)
expectRed(
  'the search clear button clears the provider filter too',
  picker,
  "                      if (query.length > 0) setQuery('')\n                      searchInputRef.current?.focus()",
  "                      if (query.length > 0) setQuery('')\n                      setSelectedProvider('')\n                      searchInputRef.current?.focus()",
  providerFilterGuardFailures,
)

console.log(`\nmodelPickerSearch selfcheck: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
