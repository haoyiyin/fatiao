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
const hookMod = await import(pathToFileURL(join(here, '..', 'hooks', 'useChatModelOptions.ts')).href)
const {
  applyFatiaoAiCatalogSnapshot,
  orderFreeModelsFirst,
  FATIAOAI_LIVE_POLL_MS,
  FATIAOAI_LIVE_FOCUS_THROTTLE_MS,
} = hookMod

const { registerLocaleStrings } = await import(pathToFileURL(join(here, '..', 'i18n', 'i18n.ts')).href)
try {
  const jaPath = join(here, '..', '..', '..', '..', 'resources', 'plugins', 'locale-ja', 'hostLocales.json')
  const jaData = JSON.parse(readFileSync(jaPath, 'utf8'))
  registerLocaleStrings('ja', jaData.ja ?? {})
} catch { /* ja overlay optional; en/zh checks still run */ }

const read = (name) => readFileSync(join(here, name), 'utf8')
const hookSrc = readFileSync(join(here, '..', 'hooks', 'useChatModelOptions.ts'), 'utf8')
const composerSrc = read('ChatComposer.tsx')
const newTaskSrc = read('NewTaskPage.tsx')
const pickerSrc = read('ModelPicker.tsx')
const cssSrc = readFileSync(join(here, '..', 'App.css'), 'utf8')
const bridgeSrc = readFileSync(join(here, '..', 'hooks', 'useAgentBridge.ts'), 'utf8')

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
  JSON.stringify(formatFatiaoAiDiscountBadge({ savingsPct: 60 }, 'zh')) ===
    JSON.stringify({ text: '省60%', tone: 'discount' }),
)
check(
  'formatFatiaoAiDiscountBadge: 85% is a red discount badge',
  JSON.stringify(formatFatiaoAiDiscountBadge({ savingsPct: 85 }, 'zh')) ===
    JSON.stringify({ text: '省85%', tone: 'discount' }),
)
check(
  'formatFatiaoAiDiscountBadge: isFree is a green -100% badge',
  JSON.stringify(formatFatiaoAiDiscountBadge({ isFree: true }, 'zh')) ===
    JSON.stringify({ text: '免费', tone: 'free' }),
)
check(
  'formatFatiaoAiDiscountBadge: 100% savings is a green -100% badge',
  JSON.stringify(formatFatiaoAiDiscountBadge({ savingsPct: 100 }, 'zh')) ===
    JSON.stringify({ text: '免费', tone: 'free' }),
)
check(
  'formatFatiaoAiDiscountBadge: isFree wins over a partial savingsPct',
  JSON.stringify(formatFatiaoAiDiscountBadge({ isFree: true, savingsPct: 40 }, 'zh')) ===
    JSON.stringify({ text: '免费', tone: 'free' }),
)
check(
  'formatFatiaoAiDiscountBadge: 99.6% rounds to -100% free',
  JSON.stringify(formatFatiaoAiDiscountBadge({ savingsPct: 99.6 }, 'zh')) ===
    JSON.stringify({ text: '免费', tone: 'free' }),
)
check(
  'formatFatiaoAiDiscountBadge en: 60% OFF / 85% OFF / Free',
  JSON.stringify(formatFatiaoAiDiscountBadge({ savingsPct: 60 }, 'en')) === JSON.stringify({ text: '60% OFF', tone: 'discount' }) &&
    JSON.stringify(formatFatiaoAiDiscountBadge({ savingsPct: 85 }, 'en')) === JSON.stringify({ text: '85% OFF', tone: 'discount' }) &&
    JSON.stringify(formatFatiaoAiDiscountBadge({ isFree: true }, 'en')) === JSON.stringify({ text: 'Free', tone: 'free' }),
)
check(
  'formatFatiaoAiDiscountBadge ja overlay: 85%OFF / 無料',
  JSON.stringify(formatFatiaoAiDiscountBadge({ savingsPct: 85 }, 'ja')) === JSON.stringify({ text: '85%OFF', tone: 'discount' }) &&
    JSON.stringify(formatFatiaoAiDiscountBadge({ isFree: true }, 'ja')) === JSON.stringify({ text: '無料', tone: 'free' }),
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

/* ── 1b. live catalogue snapshot patching ─────────────────────────────────── */

check(
  'live refresh constants are exported and relaxed to 30m poll / 5m focus throttle',
  FATIAOAI_LIVE_POLL_MS === 1_800_000 && FATIAOAI_LIVE_FOCUS_THROTTLE_MS === 300_000,
)

const fatiaoProviderNames = new Map([['fatiaoai-oauth', 'FatiaoAI']])

// Signed-out: a newly added model + updated discount + free model rebuild preview rows.
{
  const state = {
    options: [],
    loginPromptOptions: [
      {
        label: 'FatiaoAI / GLM-5',
        value: makeOAuthLoginModelValue('fatiaoai-oauth', 'glm-5'),
        providerId: 'fatiaoai-oauth',
        modelId: 'glm-5',
        badge: { text: '-60%', tone: 'discount' },
      },
    ],
    providerNames: fatiaoProviderNames,
    signedIn: false,
    hasLiveCatalog: true,
  }
  const result = applyFatiaoAiCatalogSnapshot(state, {
    providerName: 'FatiaoAI',
    signedIn: false,
    fromFallback: false,
    runtimeChanged: false,
    models: [
      { id: 'glm-5', name: 'GLM-5', savingsPct: 70 },
      { id: 'new-model', name: 'New Model', savingsPct: 30 },
      { id: 'free-model', name: 'Free Model', isFree: true },
    ],
  })
  const byId = new Map(result.loginPromptOptions.map((r) => [r.modelId, r]))
  check(
    'signed-out snapshot rebuilds loginPromptOptions with added/free/updated rows',
    result.changed === true &&
      result.needsFullReload === false &&
      result.hasLiveCatalog === true &&
      result.loginPromptOptions.length === 3 &&
      result.loginPromptOptions[0].modelId === 'free-model' &&
      byId.get('glm-5')?.badge?.text === '省70%' &&
      byId.get('glm-5')?.badge?.tone === 'discount' &&
      byId.get('new-model')?.value === makeOAuthLoginModelValue('fatiaoai-oauth', 'new-model') &&
      byId.get('free-model')?.badge?.text === '免费' &&
      byId.get('free-model')?.badge?.tone === 'free',
  )
}

// Signed-in: discounts, free flag, name and contextWindow patch runnable rows in place.
{
  const state = {
    options: [
      {
        label: 'FatiaoAI / GLM-5',
        value: 'fatiaoai-oauth::glm-5',
        providerId: 'fatiaoai-oauth',
        modelId: 'glm-5',
        contextWindow: 1000,
        badge: { text: '-60%', tone: 'discount' },
      },
      {
        label: 'FatiaoAI / Free Old',
        value: 'fatiaoai-oauth::free-model',
        providerId: 'fatiaoai-oauth',
        modelId: 'free-model',
        contextWindow: 2000,
        badge: { text: '-20%', tone: 'discount' },
      },
      {
        label: 'Other / Model',
        value: 'other::m',
        providerId: 'other',
        modelId: 'm',
      },
    ],
    loginPromptOptions: [],
    providerNames: fatiaoProviderNames,
    signedIn: true,
    hasLiveCatalog: true,
  }
  const result = applyFatiaoAiCatalogSnapshot(state, {
    providerName: 'FatiaoAI',
    signedIn: true,
    fromFallback: false,
    runtimeChanged: false,
    models: [
      { id: 'glm-5', name: 'GLM-5 Turbo', contextWindow: 200000, savingsPct: 85 },
      { id: 'free-model', name: 'Free Model', contextWindow: 128000, isFree: true },
    ],
  })
  const glm = result.options.find((o) => o.modelId === 'glm-5')
  const free = result.options.find((o) => o.modelId === 'free-model')
  const other = result.options.find((o) => o.providerId === 'other')
  check(
    'signed-in snapshot patches discount/name/context/free in place',
    result.changed === true &&
      result.needsFullReload === false &&
      result.loginPromptOptions.length === 0 &&
      glm?.label === 'FatiaoAI / GLM-5 Turbo' &&
      glm?.contextWindow === 200000 &&
      glm?.badge?.text === '省85%' &&
      glm?.badge?.tone === 'discount' &&
      free?.label === 'FatiaoAI / Free Model' &&
      free?.contextWindow === 128000 &&
      free?.badge?.text === '免费' &&
      free?.badge?.tone === 'free' &&
      result.options[0].modelId === 'free-model' &&
      result.options[1].modelId === 'glm-5' &&
      other === state.options[2],
  )
}

// orderFreeModelsFirst: stable hoist, object identity, no-op when already first.
{
  const custom = { value: 'custom::m', discountMeta: undefined }
  const paidA = { value: 'paid-a::m', badge: { text: '省60%', tone: 'discount' }, discountMeta: { savingsPct: 60 } }
  const freeA = { value: 'free-a::m', badge: { text: '免费', tone: 'free' } }
  const other = { value: 'other::m' }
  const freeB = { value: 'free-b::m', discountMeta: { isFree: true } }
  const paidB = { value: 'paid-b::m', discountMeta: { savingsPct: 30, isFree: false } }
  const input = [custom, paidA, freeA, other, freeB, paidB]
  const ordered = orderFreeModelsFirst(input)
  check(
    'orderFreeModelsFirst hoists free (badge/discountMeta) ahead stably preserving refs',
    ordered.length === 6 &&
      ordered[0] === freeA && ordered[1] === freeB &&
      ordered[2] === custom && ordered[3] === paidA && ordered[4] === other && ordered[5] === paidB,
  )
  const already = [freeA, freeB, paidA]
  const noop = orderFreeModelsFirst(already)
  check(
    'orderFreeModelsFirst is a no-op (order + refs) when free models are already first',
    noop.length === 3 && noop[0] === freeA && noop[1] === freeB && noop[2] === paidA,
  )
}

// Signed-in: a previously paid row flipping to isFree moves to index 0 with changed.
{
  const state = {
    options: [
      { label: 'FatiaoAI / Paid A', value: 'fatiaoai-oauth::paid-a', providerId: 'fatiaoai-oauth', modelId: 'paid-a', badge: { text: '省60%', tone: 'discount' }, discountMeta: { savingsPct: 60 } },
      { label: 'FatiaoAI / Newly Free', value: 'fatiaoai-oauth::newly-free', providerId: 'fatiaoai-oauth', modelId: 'newly-free', badge: { text: '省60%', tone: 'discount' }, discountMeta: { savingsPct: 60 } },
      { label: 'Other / Model', value: 'other::m', providerId: 'other', modelId: 'm' },
    ],
    loginPromptOptions: [],
    providerNames: fatiaoProviderNames,
    signedIn: true,
    hasLiveCatalog: true,
  }
  const result = applyFatiaoAiCatalogSnapshot(state, {
    providerName: 'FatiaoAI', signedIn: true, fromFallback: false, runtimeChanged: false,
    models: [
      { id: 'paid-a', name: 'Paid A', savingsPct: 60 },
      { id: 'newly-free', name: 'Newly Free', isFree: true },
    ],
  })
  check(
    'signed-in snapshot: paid row flipping to isFree moves to index 0 with changed===true',
    result.changed === true &&
      result.options[0].modelId === 'newly-free' &&
      result.options[0].discountMeta?.isFree === true &&
      result.options[1].modelId === 'paid-a' &&
      result.options[2] === state.options[2],
  )
}

// runtimeChanged forces a full reload so newly added/removed runnable models appear.
{
  const state = {
    options: [
      {
        label: 'FatiaoAI / GLM-5',
        value: 'fatiaoai-oauth::glm-5',
        providerId: 'fatiaoai-oauth',
        modelId: 'glm-5',
        badge: { text: '-60%', tone: 'discount' },
      },
    ],
    loginPromptOptions: [],
    providerNames: fatiaoProviderNames,
    signedIn: true,
    hasLiveCatalog: true,
  }
  const result = applyFatiaoAiCatalogSnapshot(state, {
    providerName: 'FatiaoAI',
    signedIn: true,
    fromFallback: false,
    runtimeChanged: true,
    models: [{ id: 'glm-5', name: 'GLM-5', savingsPct: 80 }],
  })
  check(
    'runtimeChanged requests a full reload instead of an in-place patch',
    result.needsFullReload === true &&
      result.changed === false &&
      result.options === state.options &&
      result.loginPromptOptions === state.loginPromptOptions &&
      result.hasLiveCatalog === true,
  )
}

// Sign-in status flip forces a full reload.
{
  const state = {
    options: [],
    loginPromptOptions: [
      {
        label: 'FatiaoAI / GLM-5',
        value: makeOAuthLoginModelValue('fatiaoai-oauth', 'glm-5'),
        providerId: 'fatiaoai-oauth',
        modelId: 'glm-5',
        badge: { text: '-60%', tone: 'discount' },
      },
    ],
    providerNames: fatiaoProviderNames,
    signedIn: false,
    hasLiveCatalog: true,
  }
  const result = applyFatiaoAiCatalogSnapshot(state, {
    providerName: 'FatiaoAI',
    signedIn: true,
    fromFallback: false,
    runtimeChanged: false,
    models: [{ id: 'glm-5', name: 'GLM-5', savingsPct: 60 }],
  })
  check(
    'sign-in status flip requests a full reload',
    result.needsFullReload === true &&
      result.changed === false &&
      result.options === state.options &&
      result.loginPromptOptions === state.loginPromptOptions,
  )
}

// Offline fallback must never overwrite previously loaded live data.
{
  const state = {
    options: [
      {
        label: 'FatiaoAI / GLM-5',
        value: 'fatiaoai-oauth::glm-5',
        providerId: 'fatiaoai-oauth',
        modelId: 'glm-5',
        badge: { text: '省70%', tone: 'discount' },
        discountMeta: { savingsPct: 70 },
      },
    ],
    loginPromptOptions: [],
    providerNames: fatiaoProviderNames,
    signedIn: true,
    hasLiveCatalog: true,
  }
  const result = applyFatiaoAiCatalogSnapshot(state, {
    providerName: 'FatiaoAI',
    signedIn: true,
    fromFallback: true,
    runtimeChanged: false,
    models: [{ id: 'glm-5', name: 'GLM-5', savingsPct: 20 }],
  })
  check(
    'offline fallback preserves previously loaded live discounts/models',
    result.changed === false &&
      result.needsFullReload === false &&
      result.hasLiveCatalog === true &&
      result.options === state.options &&
      result.options[0].badge?.text === '省70%',
  )
}

/* ── 2. search filtering keeps login rows searchable and add-model last ───── */

const loginRows = [
  {
    label: 'FatiaoAI / GLM-5',
    value: makeOAuthLoginModelValue('fatiaoai-oauth', 'glm-5'),
    badge: { text: '省60%', tone: 'discount' },
  },
  {
    label: 'FatiaoAI / DeepSeek V4',
    value: makeOAuthLoginModelValue('fatiaoai-oauth', 'deepseek-v4'),
    badge: { text: '免费', tone: 'free' },
  },
]
const dropdownRows = withAddModelRow(loginRows, 'Add custom model')

const byName = filterModelPickerOptions(dropdownRows, 'glm')
check(
  'unauthenticated row is searchable by model name and keeps its badge',
  byName.matchCount === 1 &&
    byName.options[0].value === loginRows[0].value &&
    byName.options[0].badge?.text === '省60%' &&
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
  if (!src.includes('formatFatiaoAiDiscountBadge(fatiaoCatalogById.get(m.id), resolvedLocale)')) {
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
  if (!src.includes('options: localizedOptions') || !src.includes('loginPromptOptions: localizedLoginPromptOptions')) {
    failures.push('hook no longer exposes loginPromptOptions + refreshFatiaoAi')
  }
  if (src.includes(OAUTH_LOGIN_MODEL_PREFIX)) {
    failures.push('hook embeds the login sentinel literal (runnable options must never use it)')
  }
  const gateAt = src.indexOf('if (!fatiaoSignedIn && catalogModels.length > 0) {')
  const makeAt =
    gateAt === -1 ? -1 : src.indexOf("makeOAuthLoginModelValue('fatiaoai-oauth', m.id)", gateAt)
  const cacheAt =
    makeAt === -1 ? -1 : src.indexOf('cachedLoginPromptOptions = loginPromptOptions', makeAt)
  if (!(gateAt !== -1 && makeAt > gateAt && cacheAt > makeAt)) {
    failures.push('login sentinel rows are not confined to the signed-out loginPromptOptions block')
  }
  if (!src.includes("t === 'login_done' || t === 'oauth_providers_changed') void load(true)")) {
    failures.push('model-auth events no longer force a reload after login/logout')
  }
  if (!src.includes('downgradedProviders?: string[]')) {
    failures.push('statusRes type no longer declares downgradedProviders')
  }
  if (!src.includes('statusRes.value.downgradedProviders')) {
    failures.push('hook no longer reads downgradedProviders from modelAuthStatus')
  }
  if (!src.includes('const downgradedProviders = new Set<string>(')) {
    failures.push('hook no longer builds the downgraded provider set')
  }
  if (!src.includes('const isDowngraded = downgradedProviders.has(m.providerId)')) {
    failures.push('runnable model rows no longer detect downgraded providers')
  }
  if (!src.includes('formatDowngradedBadge(resolvedLocale)')) {
    failures.push('downgraded model rows are not tagged with formatDowngradedBadge')
  }
  if (!src.includes('...(isDowngraded ? { downgraded: true } : {})')) {
    failures.push('downgraded model rows lost their downgraded flag')
  }
  if (src.includes('if (isDowngraded) continue')) {
    failures.push('downgraded provider rows must stay in opts')
  }
  if (!src.includes('if (o.downgraded === true) {') ||
      !src.includes('formatDowngradedBadge(locale ?? getCurrentLocale())')) {
    failures.push('withLocalizedBadge no longer re-localizes downgraded badges')
  }
  return failures
}

function composerGuardFailures(src, mount) {
  const failures = []
  if (!/const \{ options, loginPromptOptions(?:, loading: modelsLoading)?(?:, refreshFatiaoAi)? \} = useChatModelOptions\(\)/.test(src)) {
    failures.push('composer does not read loginPromptOptions + refreshFatiaoAi from useChatModelOptions')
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
  if (!/badge\?: \{ text: string; tone: 'discount' \| 'free' \| 'downgraded' \}/.test(src)) {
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
  const downgraded = cssRuleBody(cssText, '.ft-model-picker-badge-downgraded {')
  if (downgraded === null || !/color:\s*var\(--ft-warn\)/.test(downgraded)) {
    failures.push('.ft-model-picker-badge-downgraded must use var(--ft-warn)')
  }
  return failures
}

function bridgeErrorGuardFailures(src) {
  const failures = []
  const at = src.indexOf('const ERR_KEYS = new Set([')
  const end = at === -1 ? -1 : src.indexOf('])', at)
  const block = at !== -1 && end > at ? src.slice(at, end) : ''
  if (!block.includes("'E_CHATGPT_DOWNGRADED'")) {
    failures.push('ERR_KEYS must include E_CHATGPT_DOWNGRADED')
  }
  return failures
}

function hookLiveGuardFailures(src) {
  const failures = []
  if (!src.includes('FATIAOAI_LIVE_POLL_MS')) {
    failures.push('hook does not define/use the live poll interval')
  }
  if (!/window\.addEventListener\('focus'/.test(src)) {
    failures.push('hook never refreshes on window focus')
  }
  if (!/document\.addEventListener\('visibilitychange'/.test(src)) {
    failures.push('hook never refreshes on visibilitychange')
  }
  if (!src.includes('{ refresh: true }')) {
    failures.push('live refresh does not request a fresh server catalogue')
  }
  if (!/const snapshotListeners = new Set</.test(src)) {
    failures.push('hook has no shared snapshotListeners subscriber set')
  }
  if (!/snapshotListeners\.add\(/.test(src) || !/notifySnapshotListeners\(\)/.test(src)) {
    failures.push('hook does not publish/subscribe snapshot updates across composers')
  }
  return failures
}

function pickerOpenGuardFailures(src) {
  const failures = []
  if (!src.includes('onOpen?: () => void')) {
    failures.push('ModelPicker lost its optional onOpen prop')
  }
  if (!src.includes('onOpen?.()')) {
    failures.push('ModelPicker does not call onOpen?.() when opening')
  }
  return failures
}

function composerOpenGuardFailures(src) {
  const failures = []
  if (!src.includes('refreshFatiaoAi')) {
    failures.push('composer does not destructure refreshFatiaoAi from useChatModelOptions')
  }
  if (!/<ModelPicker[\s\S]*?onOpen=\{refreshFatiaoAi\}/.test(src)) {
    failures.push('composer does not pass onOpen={refreshFatiaoAi} to ModelPicker')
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
check('useChatModelOptions live refresh guards green', hookLiveGuardFailures(hookSrc).length === 0)
for (const why of hookLiveGuardFailures(hookSrc)) console.log(`     ${why}`)
check('ModelPicker onOpen guard green', pickerOpenGuardFailures(pickerSrc).length === 0)
for (const why of pickerOpenGuardFailures(pickerSrc)) console.log(`     ${why}`)
check('ChatComposer onOpen wiring guard green', composerOpenGuardFailures(composerSrc).length === 0)
for (const why of composerOpenGuardFailures(composerSrc)) console.log(`     ${why}`)
check('NewTaskPage onOpen wiring guard green', composerOpenGuardFailures(newTaskSrc).length === 0)
for (const why of composerOpenGuardFailures(newTaskSrc)) console.log(`     ${why}`)
check('App.css badge guards green', cssGuardFailures(cssSrc).length === 0)
for (const why of cssGuardFailures(cssSrc)) console.log(`     ${why}`)
check('useAgentBridge error whitelist guards green', bridgeErrorGuardFailures(bridgeSrc).length === 0)
for (const why of bridgeErrorGuardFailures(bridgeSrc)) console.log(`     ${why}`)

/* ── 4. negative controls ──────────────────────────────────────────────────── */

check(
  'red: hook dropping the catalogue call',
  hookGuardFailures(mutate(hookSrc, 'modelAuthFatiaoAiPublicCatalog', 'noCatalog'))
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

check(
  'red: ModelPicker stops invoking onOpen',
  pickerOpenGuardFailures(mutate(pickerSrc, 'onOpen?.()', '')).length > 0,
)
check(
  'red: composer stops wiring onOpen',
  composerOpenGuardFailures(
    mutate(composerSrc, 'onOpen={refreshFatiaoAi}', ''),
  ).length > 0,
)
check(
  'red: hook stops listening for focus/visibility',
  hookLiveGuardFailures(
    mutate(mutate(hookSrc, "window.addEventListener('focus'", "window.addEventListener('blur'"), "document.addEventListener('visibilitychange'", "document.addEventListener('scroll'"),
  ).length > 0,
)

check(
  'red: hook stops marking downgraded provider rows',
  hookGuardFailures(
    mutate(hookSrc, '...(isDowngraded ? { downgraded: true } : {})', ''),
  ).length > 0,
)
check(
  'red: App.css downgraded colour swapped to danger',
  cssGuardFailures(
    mutate(
      cssSrc,
      '.ft-model-picker-badge-downgraded {\n  color: var(--ft-warn);\n}',
      '.ft-model-picker-badge-downgraded {\n  color: var(--ft-danger);\n}',
    ),
  ).length > 0,
)
check(
  'red: ERR_KEYS drops E_CHATGPT_DOWNGRADED',
  bridgeErrorGuardFailures(
    mutate(bridgeSrc, "  'E_CHATGPT_DOWNGRADED',\n", ''),
  ).length > 0,
)

console.log(`\nfatiaoaiPicker selfcheck: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
