#!/usr/bin/env node
/**
 * composerModelOptions selfcheck — run:
 *   node apps/desktop/src/renderer/src/chat/composerModelOptions.selfcheck.mjs
 *
 * Pure asserts on the sentinel helpers + source guards on the two composers and
 * AppShell, plus one negative control proving the composer guard is non-vacuous.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import {
  ADD_MODEL_OPTION_VALUE,
  formatFatiaoAiDiscountBadge,
  isAddModelValue,
  withAddModelRow,
} from './composerModelOptions.ts'

const here = dirname(fileURLToPath(import.meta.url))
const composerSrc = readFileSync(join(here, 'ChatComposer.tsx'), 'utf8')
const newTaskSrc = readFileSync(join(here, 'NewTaskPage.tsx'), 'utf8')
const appShellSrc = readFileSync(join(here, '..', 'layout', 'AppShell.tsx'), 'utf8')
const hookSrc = readFileSync(join(here, '..', 'hooks', 'useChatModelOptions.ts'), 'utf8')

let failed = 0
let passed = 0
function check(name, cond) {
  if (cond) {
    passed++
    console.log(`PASS  ${name}`)
  } else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

// ---- pure ---------------------------------------------------------------
const three = [
  { label: 'A', value: 'p::a' },
  { label: 'B', value: 'p::b' },
  { label: 'C', value: 'p::c' },
]
const withRow = withAddModelRow(three, 'Add model')
check('add row appended last', withRow.length === 4 && withRow[3].value === ADD_MODEL_OPTION_VALUE)
check('add row carries label', withRow[3].label === 'Add model')
check('input array not mutated', three.length === 3)
check('input array elements untouched', three.every((o, i) => o.value === ['p::a', 'p::b', 'p::c'][i]))
check('returns a NEW array', withRow !== three)
check('0-option → exactly one row', withAddModelRow([], 'x').length === 1)
check('0-option → row is the sentinel', withAddModelRow([], 'x')[0].value === ADD_MODEL_OPTION_VALUE)

check('isAddModelValue(sentinel) true', isAddModelValue(ADD_MODEL_OPTION_VALUE) === true)
check('isAddModelValue(undefined) false', isAddModelValue(undefined) === false)
check('isAddModelValue(x::y) false', isAddModelValue('x::y') === false)
check('isAddModelValue("") false', isAddModelValue('') === false)

const zhDiscount = formatFatiaoAiDiscountBadge({ savingsPct: 60 }, 'zh')
check(
  "formatFatiaoAiDiscountBadge('zh') keeps the discount tone",
  zhDiscount?.text === '省60%' && zhDiscount?.tone === 'discount',
)
const enFree = formatFatiaoAiDiscountBadge({ isFree: true }, 'en')
check(
  "formatFatiaoAiDiscountBadge('en') keeps the free tone",
  enFree?.text === 'Free' && enFree?.tone === 'free',
)
check(
  'formatDowngradedBadge is gone (downgraded providers are hidden instead)',
  !Object.prototype.hasOwnProperty.call(
    await import('./composerModelOptions.ts'),
    'formatDowngradedBadge',
  ),
)

// ---- source guards ------------------------------------------------------
function composerGuardFailures(src) {
  const out = []
  if (!src.includes('withAddModelRow(')) out.push('composer does not call withAddModelRow')
  const guard = src.indexOf('isAddModelValue(val)')
  const parse = src.indexOf("val.indexOf('::')")
  if (guard === -1) out.push('composer missing isAddModelValue(val) guard')
  if (parse === -1) out.push('composer missing :: parse site (guard anchor lost)')
  if (guard !== -1 && parse !== -1 && !(guard < parse)) out.push('composer guard is not before :: parsing')
  if (!src.includes('openSettingsModelPage()')) out.push('composer does not call openSettingsModelPage')
  return out
}
function newTaskGuardFailures(src) {
  const out = []
  if (!src.includes('withAddModelRow(')) out.push('NewTaskPage does not call withAddModelRow')
  const guard = src.indexOf('isAddModelValue(val)')
  const setVal = src.indexOf('setModelVal(val)')
  if (guard === -1) out.push('NewTaskPage missing isAddModelValue(val) guard')
  if (setVal === -1) out.push('NewTaskPage missing setModelVal anchor')
  if (guard !== -1 && setVal !== -1 && !(guard < setVal)) out.push('NewTaskPage guard is not before setModelVal')
  if (!src.includes('openSettingsModelPage()')) out.push('NewTaskPage does not call openSettingsModelPage')
  return out
}

check('ChatComposer guard wiring OK', composerGuardFailures(composerSrc).length === 0)
check('NewTaskPage guard wiring OK', newTaskGuardFailures(newTaskSrc).length === 0)
check('sentinel literal absent from useChatModelOptions.ts', !hookSrc.includes(ADD_MODEL_OPTION_VALUE))
check('AppShell imports OPEN_SETTINGS_MODEL_EVENT', appShellSrc.includes('OPEN_SETTINGS_MODEL_EVENT'))
check(
  'AppShell listens for OPEN_SETTINGS_MODEL_EVENT',
  appShellSrc.includes('window.addEventListener(OPEN_SETTINGS_MODEL_EVENT'),
)
// The composer jump routes through `enterSettings(tab)` (it also remembers the view the
// user came from, so Settings has a way back). Accept either the direct setter or the
// seam — the point is that the jump pins the MODEL tab, not 'general'.
check(
  'AppShell selects the model settings tab',
  appShellSrc.includes("enterSettings('model')") || appShellSrc.includes("setSettingsTab('model')"),
)

// ---- negative control: removing the guard must make the guard RED --------
const broken = composerSrc.replace(
  /if \(isAddModelValue\(val\)\) \{[\s\S]*?return\n {6}\}/,
  '',
)
check('negative control removed the guard', broken !== composerSrc && !broken.includes('isAddModelValue(val)'))
check('broken variant makes the guard RED', composerGuardFailures(broken).length > 0)
check('negative control same guard passes on original', composerGuardFailures(composerSrc).length === 0)

if (failed) {
  console.log(`FAILED ${failed} assertion(s)`)
  process.exit(1)
}
console.log(`PASSED ${passed} assertions`)
