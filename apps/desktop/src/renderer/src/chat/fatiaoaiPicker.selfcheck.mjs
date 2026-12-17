#!/usr/bin/env node
/**
 * chat/fatiaoaiPicker.selfcheck.mjs
 *
 * WHY THIS GATE EXISTS
 * ────────────────────
 * The composer model picker must always show FatiaoAI's models: signed in they are
 * runnable rows carrying a discount/free badge, signed out they are login-redirect
 * rows that live OUTSIDE the runnable options array (so send/display/context-gauge
 * can never treat them as configured) and clicking one opens Settings → Model →
 * FatiaoAI Login without mutating the selected model.
 *
 * Run (plain node):
 *   node apps/desktop/src/renderer/src/chat/fatiaoaiPicker.selfcheck.mjs
 *
 * Pure assertions cover the helper truth table and search filtering; source guards
 * pin the wiring in the hook, both composers, ModelPicker and App.css. Every source
 * guard is paired with a mutated copy that must turn it red.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  ADD_MODEL_OPTION_VALUE,
  OAUTH_LOGIN_MODEL_PREFIX,
  formatFatiaoAiDiscountBadge,
  isOAuthLoginModelValue,
  makeOAuthLoginModelValue,
  parseOAuthLoginModelProvider,
  withAddModelRow,
} from './composerModelOptions.ts'

// modelPickerSearch.ts imports './composerModelOptions' without an extension,
// which plain Node ESM does not resolve. Register a tiny resolution hook so this
// selfcheck still exercises the REAL filter under plain `node`.
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context)
    } catch (err) {
      if (specifier.startsWith('.') && !/\.[a-zA-Z0-9]+$/.test(specifier) && context.parentURL) {
        try {
          return nextResolve(`${specifier}.ts`, context)
        } catch {
          throw err
        }
      }
      throw err
    }
  },
})

const here = dirname(fileURLToPath(import.meta.url))
const { filterModelPickerOptions } = await import(pathToFileURL(join(here, 'modelPickerSearch.ts')).href)

const read = (name) => readFileSync(join(here, name), 'utf8')
const hookSrc = readFileSync(join(here, '..', 'hooks', 'useChatModelOptions.ts'), 'utf8')
const composerSrc = read('ChatComposer.tsx')
const newTaskSrc = read('NewTaskPage.tsx')
const pickerSrc = read('ModelPicker.tsx')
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

function mutate(source, needle, replacement) {
  assert.ok(source.includes(needle), `mutate: needle not found: ${JSON.stringify(needle.slice(0, 60))}`)
  return source.split(needle).join(replacement)
}

/* ── 1. pure helpers ───────────────────────────────────────────────────────── */

check('login prefix sentinel is frozen', OAUTH_LOGIN_MODEL_PREFIX === '__fatiao_oauth_login__::')
check(
  'makeOAuthLoginModelValue builds prefix + provider::model',
  makeOAuthLoginModelValue('fatiaoai-oauth', 'glm-5') ===
    `${OAUTH_LOGIN_MODEL_PREFIX}fatiaoai-oauth::glm-5`,
)
check(
  'parseOAuthLoginModelProvider returns the provider segment',
  parseOAuthLoginModelProvider(makeOAuthLoginModelValue('fatiaoai-oauth', 'glm-5')) === 'fatiaoai-oauth',
)
check(
  'parseOAuthLoginModelProvider splits at the NEXT ::',
  parseOAuthLoginModelProvider(`${OAUTH_LOGIN_MODEL_PREFIX}prov::model::extra`) === 'prov',
)
check(
  'parseOAuthLoginModelProvider rejects non-prefixed values',
  ['fatiaoai-oauth::glm-5', 'x::y', '', undefined].every((v) => parseOAuthLoginModelProvider(v) === null),
)
check(
  'parseOAuthLoginModelProvider rejects empty provider / missing separator',
  [`${OAUTH_LOGIN_MODEL_PREFIX}::glm-5`, `${OAUTH_LOGIN_MODEL_PREFIX}fatiaoai-oauth`].every(
    (v) => parseOAuthLoginModelProvider(v) === null,
  ),
)
check(
  'isOAuthLoginModelValue matches exactly the login sentinel shape',
  isOAuthLoginModelValue(makeOAuthLoginModelValue('fatiaoai-oauth', 'm')) === true &&
    isOAuthLoginModelValue('fatiaoai-oauth::m') === false &&
    isOAuthLoginModelValue(ADD_MODEL_OPTION_VALUE) === false &&
    isOAuthLoginModelValue(undefined) === false,
)

check(
  'formatFatiaoAiDiscountBadge: 60% is a red discount badge',
  JSON.stringify(formatFatiaoAiDiscountBadge({ savingsPct: 60 })) ===
    JSON.stringify({ text: '-60%', tone: 'discount' }),
)
check(
  'formatFatiaoAiDiscountBadge: 85% is a red discount badge',
  JSON.stringify(formatFatiaoAiDiscountBadge({ savingsPct: 85 })) ===
    JSON.stringify({ text: '-85%', tone: 'discount' }),
)
check(
  'formatFatiaoAiDiscountBadge: isFree is a green -100% badge',
  JSON.stringify(formatFatiaoAiDiscountBadge({ isFree: true })) ===
    JSON.stringify({ text: '-100%', tone: 'free' }),
)
check(
  'formatFatiaoAiDiscountBadge: 100% savings is a green -100% badge',
  JSON.stringify(formatFatiaoAiDiscountBadge({ savingsPct: 100 })) ===
    JSON.stringify({ text: '-100%', tone: 'free' }),
)
check(
  'formatFatiaoAiDiscountBadge: isFree wins over a partial savingsPct',
  JSON.stringify(formatFatiaoAiDiscountBadge({ isFree: true, savingsPct: 40 })) ===
    JSON.stringify({ text: '-100%', tone: 'free' }),
)
check(
  'formatFatiaoAiDiscountBadge: 99.6% rounds to -100% free',
  JSON.stringify(formatFatiaoAiDiscountBadge({ savingsPct: 99.6 })) ===
    JSON.stringify({ text: '-100%', tone: 'free' }),
)
check(
  'formatFatiaoAiDiscountBadge: 0 / missing / non-finite yield undefined',
  [
    undefined,
    null,
    {},
    { savingsPct: 0 },
    { savingsPct: 0.4 },
    { savingsPct: Number.NaN },
    { savingsPct: Number.POSITIVE_INFINITY },
    { savingsPct: -20 },
  ].every((meta) => formatFatiaoAiDiscountBadge(meta) === undefined),
)

/* ── 2. search filtering keeps login rows searchable and add-model last ───── */

const loginRows = [
  {
    label: 'FatiaoAI / GLM-5',
    value: makeOAuthLoginModelValue('fatiaoai-oauth', 'glm-5'),
    badge: { text: '-60%', tone: 'discount' },
  },
  {
    label: 'FatiaoAI / DeepSeek V4',
    value: makeOAuthLoginModelValue('fatiaoai-oauth', 'deepseek-v4'),
    badge: { text: '-100%', tone: 'free' },
  },
]
const dropdownRows = withAddModelRow(loginRows, 'Add custom model')

const byName = filterModelPickerOptions(dropdownRows, 'glm')
check(
  'unauthenticated row is searchable by model name and keeps its badge',
  byName.matchCount === 1 &&
    byName.options[0].value === loginRows[0].value &&
    byName.options[0].badge?.text === '-60%' &&
    byName.options[byName.options.length - 1].value === ADD_MODEL_OPTION_VALUE,
)
const byId = filterModelPickerOptions(dropdownRows, 'deepseek-v4')
check(
  'unauthenticated row is searchable by model id and keeps its badge',
  byId.matchCount === 1 &&
    byId.options[0].value === loginRows[1].value &&
    byId.options[0].badge?.tone === 'free' &&
    byId.options[byId.options.length - 1].value === ADD_MODEL_OPTION_VALUE,
)
check(
  'provider query matches every unauthenticated FatiaoAI row with add-model last',
  (() => {
    const r = filterModelPickerOptions(dropdownRows, 'fatiaoai')
    return r.matchCount === 2 &&
      r.options.length === 3 &&
      r.options[2].value === ADD_MODEL_OPTION_VALUE
  })(),
)
check(
  'no-match query still keeps the add-model row last',
  (() => {
    const r = filterModelPickerOptions(dropdownRows, 'no-such-model')
    return r.matchCount === 0 &&
      r.options.length === 1 &&
      r.options[0].value === ADD_MODEL_OPTION_VALUE
  })(),
)

/* ── 3. source guards ──────────────────────────────────────────────────────── */

function hookGuardFailures(src) {
  const failures = []
  if (!src.includes('modelAuthFatiaoAiPublicCatalog')) {
    failures.push('hook does not consult modelAuthFatiaoAiPublicCatalog')
  }
  if (!src.includes('modelAuthFatiaoAiPublicCatalog?.')) {
    failures.push('hook does not call modelAuthFatiaoAiPublicCatalog defensively with optional chaining')
  }
  if (!src.includes('formatFatiaoAiDiscountBadge(fatiaoCatalogById.get(m.id))')) {
    failures.push('runnable FatiaoAI rows do not read the badge from the catalogue map')
  }
  if (!src.includes("configuredProviders.has('fatiaoai-oauth')") ||
      !src.includes("opts.some((o) => o.providerId === 'fatiaoai-oauth')")) {
    failures.push('fatiaoSignedIn no longer checks both configured status and runnable rows')
  }
  if (!src.includes('if (!fatiaoSignedIn && catalogModels.length > 0) {')) {
    failures.push('loginPromptOptions are not gated on signed-out + non-empty catalogue')
  }
  if (!src.includes("makeOAuthLoginModelValue('fatiaoai-oauth', m.id)")) {
    failures.push('login prompt rows do not use the OAuth login sentinel')
  }
  if (!src.includes('return { options, loginPromptOptions, loading, reload }')) {
    failures.push('hook no longer exposes loginPromptOptions')
  }
  if (src.includes(OAUTH_LOGIN_MODEL_PREFIX)) {
    failures.push('hook embeds the login sentinel literal (runnable options must never use it)')
  }
  const gateAt = src.indexOf('if (!fatiaoSignedIn && catalogModels.length > 0) {')
  const makeAt = src.indexOf("makeOAuthLoginModelValue('fatiaoai-oauth', m.id)")
  const cacheAt = src.indexOf('cachedLoginPromptOptions = loginPromptOptions')
  if (!(gateAt !== -1 && makeAt > gateAt && cacheAt > makeAt)) {
    failures.push('login sentinel rows are not confined to the signed-out loginPromptOptions block')
  }
  if (!src.includes("t === 'login_done' || t === 'oauth_providers_changed') void load(true)")) {
    failures.push('model-auth events no longer force a reload after login/logout')
  }
  return failures
}

function composerGuardFailures(src, mount) {
  const failures = []
  if (!/const \{ options, loginPromptOptions(?:, loading: modelsLoading)? \} = useChatModelOptions\(\)/.test(src)) {
    failures.push('composer does not read loginPromptOptions from useChatModelOptions')
  }
  if (!src.includes('...options.map((o) => ({ label: o.label, value: o.value, badge: o.badge })),')) {
    failures.push('composer drops the badge from runnable model rows')
  }
  if (!src.includes('...loginPromptOptions.map((o) => ({ label: o.label, value: o.value, badge: o.badge })),')) {
    failures.push('composer does not pass loginPromptOptions into ModelPicker')
  }
  if (!/import \{[^}]*openSettingsModelForOAuthLogin[^}]*\} from '\.\.\/layout\/settingsNav'/.test(src)) {
    failures.push('composer does not import openSettingsModelForOAuthLogin from ../layout/settingsNav')
  }
  if (!src.includes('openSettingsModelForOAuthLogin(loginProviderId)')) {
    failures.push('composer never opens the FatiaoAI login flow for a login row')
  }
  if (!src.includes('withAddModelRow(')) {
    failures.push('composer no longer appends the add-model row')
  }
  const addGuard = src.indexOf('isAddModelValue(val)')
  const loginGuard = src.indexOf('const loginProviderId = parseOAuthLoginModelProvider(val)')
  const anchorText = mount === 'ChatComposer' ? "val.indexOf('::')" : 'setModelVal(val)'
  const anchor = src.indexOf(anchorText)
  if (addGuard === -1) failures.push('composer lost the add-model guard')
  if (loginGuard === -1) failures.push('composer lost the parseOAuthLoginModelProvider(val) guard')
  if (anchor === -1) failures.push(`composer lost its ${anchorText} anchor`)
  if (addGuard !== -1 && loginGuard !== -1 && !(addGuard < loginGuard)) {
    failures.push('login guard is not immediately after the add-model guard')
  }
  if (loginGuard !== -1 && anchor !== -1 && !(loginGuard < anchor)) {
    failures.push(`login guard is not before ${anchorText}`)
  }
  if (!src.includes('if (isOAuthLoginModelValue(modelValue)) return null')) {
    failures.push('composer no longer suppresses the thinking-level control for login rows')
  }
  const suppressAt = src.indexOf('if (isOAuthLoginModelValue(modelValue)) return null')
  const controlAt = src.indexOf('<ThinkingLevelRowControl')
  if (!(suppressAt !== -1 && controlAt !== -1 && suppressAt < controlAt)) {
    failures.push('login rows can still mount ThinkingLevelRowControl')
  }
  return failures
}

function pickerGuardFailures(src) {
  const failures = []
  if (!/badge\?: \{ text: string; tone: 'discount' \| 'free' \}/.test(src)) {
    failures.push('ModelPickerOption lost its badge shape')
  }
  const labelToken = '<span className="ft-composer-option-label">{option.label}</span>'
  const labelAt = src.indexOf(labelToken)
  if (labelAt === -1) {
    failures.push('ModelPicker lost the exact option label span')
  } else {
    const afterLabel = src.slice(labelAt + labelToken.length, labelAt + labelToken.length + 500)
    if (!afterLabel.includes('{option.badge ? (')) {
      failures.push('row badge is not rendered right after the option label')
    }
    if (!afterLabel.includes('ft-model-picker-badge ft-model-picker-badge-${option.badge.tone}')) {
      failures.push('row badge lost its tone class')
    }
    if (!afterLabel.includes('data-ft-model-badge={option.badge.tone}')) {
      failures.push('row badge lost its data-ft-model-badge hook')
    }
    if (!afterLabel.includes('{option.badge.text}')) {
      failures.push('row badge lost its text')
    }
  }
  const valueAt = src.indexOf('ft-model-picker-value')
  if (valueAt === -1) {
    failures.push('ModelPicker trigger lost its value span')
  } else {
    const afterValue = src.slice(valueAt, valueAt + 500)
    if (!afterValue.includes('selected?.badge ? (')) {
      failures.push('selected model badge is not rendered in the trigger')
    }
    if (!afterValue.includes('ft-model-picker-badge ft-model-picker-badge-${selected.badge.tone}')) {
      failures.push('trigger badge lost its tone class')
    }
  }
  return failures
}

function cssRuleBody(cssText, selector) {
  const clean = cssText.replace(/\/\*[\s\S]*?\*\//g, '')
  const at = clean.indexOf(selector)
  if (at < 0) return null
  const open = clean.indexOf('{', at)
  if (open < 0) return null
  const close = clean.indexOf('}', open)
  if (close < 0) return null
  return clean.slice(open + 1, close)
}

function cssGuardFailures(cssText) {
  const failures = []
  const text = cssRuleBody(cssText, '.ft-model-picker-row .ft-composer-option-text {')
  if (text === null || !/gap:\s*6px/.test(text)) {
    failures.push('.ft-model-picker-row .ft-composer-option-text lost gap: 6px')
  }
  const label = cssRuleBody(cssText, '.ft-model-picker-row .ft-composer-option-label {')
  if (label === null) {
    failures.push('no .ft-model-picker-row .ft-composer-option-label rule')
  } else {
    for (const needle of [
      /min-width:\s*0/,
      /overflow:\s*hidden/,
      /text-overflow:\s*ellipsis/,
      /white-space:\s*nowrap/,
    ]) {
      if (!needle.test(label)) failures.push(`model row label lost ${needle.source}`)
    }
    if (/\bflex:\s*1\b/.test(label)) {
      failures.push('model row label steals the badge space (flex: 1)')
    }
  }
  const badge = cssRuleBody(cssText, '.ft-model-picker-badge {')
  if (badge === null || !/flex:\s*0\s+0\s+auto/.test(badge)) {
    failures.push('.ft-model-picker-badge must be flex: 0 0 auto')
  }
  const discount = cssRuleBody(cssText, '.ft-model-picker-badge-discount {')
  if (discount === null || !/color:\s*var\(--ft-danger\)/.test(discount)) {
    failures.push('.ft-model-picker-badge-discount must use var(--ft-danger)')
  }
  const free = cssRuleBody(cssText, '.ft-model-picker-badge-free {')
  if (free === null || !/color:\s*var\(--ft-ok\)/.test(free)) {
    failures.push('.ft-model-picker-badge-free must use var(--ft-ok)')
  }
  return failures
}

check('useChatModelOptions hook guards green', hookGuardFailures(hookSrc).length === 0)
for (const why of hookGuardFailures(hookSrc)) console.log(`     ${why}`)
check('ChatComposer wiring guards green', composerGuardFailures(composerSrc, 'ChatComposer').length === 0)
for (const why of composerGuardFailures(composerSrc, 'ChatComposer')) console.log(`     ${why}`)
check('NewTaskPage wiring guards green', composerGuardFailures(newTaskSrc, 'NewTaskPage').length === 0)
for (const why of composerGuardFailures(newTaskSrc, 'NewTaskPage')) console.log(`     ${why}`)
check('ModelPicker badge guards green', pickerGuardFailures(pickerSrc).length === 0)
for (const why of pickerGuardFailures(pickerSrc)) console.log(`     ${why}`)
check('App.css badge guards green', cssGuardFailures(cssSrc).length === 0)
for (const why of cssGuardFailures(cssSrc)) console.log(`     ${why}`)

/* ── 4. negative controls ──────────────────────────────────────────────────── */

check(
  'red: hook dropping the catalogue call',
  hookGuardFailures(mutate(hookSrc, 'window.api.modelAuthFatiaoAiPublicCatalog?.()', 'Promise.resolve(null)'))
    .length > 0,
)
check(
  'red: hook populating login rows even when signed in',
  hookGuardFailures(mutate(hookSrc, 'if (!fatiaoSignedIn && catalogModels.length > 0) {', 'if (catalogModels.length > 0) {'))
    .length > 0,
)
check(
  'red: ChatComposer login guard moved after :: parsing',
  (() => {
    const guard = `      const loginProviderId = parseOAuthLoginModelProvider(val)
      if (loginProviderId) {
        openSettingsModelForOAuthLogin(loginProviderId)
        return
      }
`
    const without = mutate(composerSrc, guard, '')
    const moved = without.replace("        const idx = val.indexOf('::')", `        const idx = val.indexOf('::')\n${guard}`)
    return composerGuardFailures(moved, 'ChatComposer').length > 0
  })(),
)
check(
  'red: NewTaskPage login guard moved after setModelVal',
  (() => {
    const guard = `                const loginProviderId = parseOAuthLoginModelProvider(val)
                if (loginProviderId) {
                  openSettingsModelForOAuthLogin(loginProviderId)
                  return
                }
`
    const without = mutate(newTaskSrc, guard, '')
    const moved = without.replace('                setModelVal(val)', `                setModelVal(val)\n${guard}`)
    return composerGuardFailures(moved, 'NewTaskPage').length > 0
  })(),
)
check(
  'red: ModelPicker row badge removed',
  pickerGuardFailures(
    mutate(
      pickerSrc,
      `{option.badge ? (
                          <span
                            className={\`ft-model-picker-badge ft-model-picker-badge-\${option.badge.tone}\`}
                            data-ft-model-badge={option.badge.tone}
                          >
                            {option.badge.text}
                          </span>
                        ) : null}`,
      '',
    ),
  ).length > 0,
)
check(
  'red: App.css discount colour swapped to ok',
  cssGuardFailures(
    mutate(
      cssSrc,
      '.ft-model-picker-badge-discount {\n  color: var(--ft-danger);\n}',
      '.ft-model-picker-badge-discount {\n  color: var(--ft-ok);\n}',
    ),
  ).length > 0,
)

console.log(`\nfatiaoaiPicker selfcheck: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
