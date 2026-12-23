#!/usr/bin/env node
/**
 * apiKeyProvidersSection selfcheck — pure helpers + source guards for the native
 * Settings → Model API-key providers section, and the built-in 9-locale i18n
 * contract it depends on.
 *
 * Run: node --import tsx apps/desktop/src/renderer/src/layout/apiKeyProvidersSection.selfcheck.mjs
 *
 * Why: the section replaces the provider packs' settings cards and must keep
 * write-only keys, inline (no Modal) editing, flat theme-token styling, and all
 * 24 `settings.apiKeys.*` keys localized in every built-in locale even when no
 * locale-* plug-in is installed.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'

const HERE = dirname(fileURLToPath(import.meta.url))

const REACT_SRC = `
function node(type, props, children) { return { type, props: props || {}, children } }
export const Fragment = Symbol.for('react.fragment')
export function createElement(type, props, ...children) { return node(type, props, children) }
export function useState(init) { return [typeof init === 'function' ? init() : init, () => {}] }
export function useEffect() {}
export function useCallback(fn) { return fn }
export function useMemo(fn) { return fn() }
globalThis.React = { createElement, Fragment }
`

const ANTD_SRC = `
const tag = (name) => ({ __tag: name })
const Input = tag('input')
Input.Password = tag('input-password')
export { Input }
export const App = { useApp: () => ({ message: { success() {}, error() {} } }) }
export const Button = tag('button')
export const Popconfirm = tag('popconfirm')
export const Select = tag('select')
`

const SETTINGS_SRC = `export const useSettings = () => ({ settings: { locale: 'en' } })`

const STUB_DIR = mkdtempSync(join(tmpdir(), 'fatiao-apiKeyProvidersSection-'))
process.on('exit', () => rmSync(STUB_DIR, { recursive: true, force: true }))
const stubFile = (name, code) => {
  const path = join(STUB_DIR, name)
  writeFileSync(path, code)
  return pathToFileURL(path).href
}
const URL_REACT = stubFile('react.mjs', REACT_SRC)
const URL_ANTD = stubFile('antd.mjs', ANTD_SRC)
const URL_SETTINGS = stubFile('settings.mjs', SETTINGS_SRC)

const STUBS = {
  react: URL_REACT,
  'react/jsx-runtime': URL_REACT,
  'react/jsx-dev-runtime': URL_REACT,
  antd: URL_ANTD,
  '../state/SettingsContext': URL_SETTINGS,
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const stub = STUBS[specifier]
    if (stub) return { url: stub, shortCircuit: true }
    const parent = context.parentURL || ''
    const fromSource = /\.(ts|tsx)$/.test(parent) && !/node_modules/.test(parent)
    if (
      fromSource &&
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|tsx|mjs|cjs|js|json)$/.test(specifier)
    ) {
      for (const ext of ['.ts', '.tsx']) {
        try {
          return nextResolve(specifier + ext, context)
        } catch {
          /* try the next extension */
        }
      }
    }
    return nextResolve(specifier, context)
  },
})

const { displayProviderName, getProviderStatus, validateApiKeyForm } = await import(
  './ApiKeyProvidersSection.tsx'
)
const i18n = await import('../i18n/i18n.ts')

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`ok - ${name}`)
  } catch (e) {
    failed++
    console.error(`FAIL - ${name}: ${e && e.message ? e.message : e}`)
  }
}

const standard = { slug: 'openai', name: 'OpenAI', nameEn: 'OpenAI', hasKey: false }
const azure = {
  slug: 'azure',
  name: 'Azure',
  nameEn: 'Azure',
  hasKey: false,
  requiresEndpoint: true,
  endpointConfigured: false,
  endpointConfigured: false,
}
const qwen = {
  slug: 'qwen',
  name: '通义千问',
  nameEn: 'Qwen',
  hasKey: false,
  hostChoices: ['dashscope-intl.aliyuncs.com', 'dashscope.aliyuncs.com'],
  defaultHost: 'dashscope-intl.aliyuncs.com',
}

check('displayProviderName picks zh vs en names', () => {
  assert.equal(displayProviderName(qwen, 'zh'), '通义千问')
  assert.equal(displayProviderName(qwen, 'zh-hant'), '通义千问')
  assert.equal(displayProviderName(qwen, 'en'), 'Qwen')
  assert.equal(displayProviderName(qwen, 'ja'), 'Qwen')
  assert.equal(displayProviderName({ slug: 'x', name: 'OnlyName' }, 'en'), 'OnlyName')
})

check('validateApiKeyForm: standard provider requires a key on first setup', () => {
  const bad = validateApiKeyForm(standard, { apiKey: '   ' })
  assert.equal(bad.ok, false)
  assert.equal(bad.errorKey, 'settings.apiKeys.emptyKeyError')
  const ok = validateApiKeyForm(standard, { apiKey: ' sk-123 ' })
  assert.deepEqual(ok, { ok: true, values: { apiKey: 'sk-123' } })
})

check('validateApiKeyForm: existing key allows blank key (keep saved secret)', () => {
  const existing = { ...standard, hasKey: true }
  const res = validateApiKeyForm(existing, { apiKey: '' })
  assert.deepEqual(res, { ok: true, values: {} })
  const replace = validateApiKeyForm(existing, { apiKey: 'sk-new' })
  assert.deepEqual(replace, { ok: true, values: { apiKey: 'sk-new' } })
})

check('validateApiKeyForm: azure requires key + valid endpoint', () => {
  const noKey = validateApiKeyForm(azure, { apiKey: '', endpoint: 'https://r.openai.azure.com' })
  assert.equal(noKey.ok, false)
  assert.equal(noKey.errorKey, 'settings.apiKeys.emptyKeyError')
  const noEndpoint = validateApiKeyForm(azure, { apiKey: 'k', endpoint: '' })
  assert.equal(noEndpoint.ok, false)
  assert.equal(noEndpoint.errorKey, 'settings.apiKeys.needsEndpoint')
  const badEndpoint = validateApiKeyForm(azure, { apiKey: 'k', endpoint: 'not-a-url' })
  assert.equal(badEndpoint.ok, false)
  assert.equal(badEndpoint.errorKey, 'settings.apiKeys.needsEndpoint')
  const ok = validateApiKeyForm(azure, {
    apiKey: 'k',
    endpoint: 'https://resource.openai.azure.com',
  })
  assert.deepEqual(ok, {
    ok: true,
    values: { apiKey: 'k', endpoint: 'https://resource.openai.azure.com' },
  })
  const existing = { ...azure, hasKey: true, endpointConfigured: true }
  const updateEndpointOnly = validateApiKeyForm(existing, {
    apiKey: '',
    endpoint: 'https://other.openai.azure.com',
  })
  assert.deepEqual(updateEndpointOnly, {
    ok: true,
    values: { endpoint: 'https://other.openai.azure.com' },
  })
})

check('validateApiKeyForm: qwen defaults/validates host choices', () => {
  const ok = validateApiKeyForm(qwen, { apiKey: 'k', host: '' })
  assert.deepEqual(ok, {
    ok: true,
    values: { apiKey: 'k', host: 'dashscope-intl.aliyuncs.com' },
  })
  const cn = validateApiKeyForm(qwen, { apiKey: 'k', host: 'dashscope.aliyuncs.com' })
  assert.deepEqual(cn, {
    ok: true,
    values: { apiKey: 'k', host: 'dashscope.aliyuncs.com' },
  })
  const invalid = validateApiKeyForm(qwen, { apiKey: 'k', host: 'evil.example.com' })
  assert.equal(invalid.ok, false)
  assert.equal(invalid.errorKey, 'settings.apiKeys.hostLabel')
})

check('getProviderStatus: configured / needsEndpoint / notConfigured', () => {
  assert.equal(getProviderStatus({ ...standard, hasKey: true }), 'configured')
  assert.equal(getProviderStatus(standard), 'notConfigured')
  assert.equal(getProviderStatus(azure), 'needsEndpoint')
  assert.equal(getProviderStatus({ ...azure, endpointConfigured: true }), 'notConfigured')
  assert.equal(getProviderStatus({ ...azure, endpointConfigured: true, hasKey: true }), 'configured')
})

const rawSource = readFileSync(join(HERE, 'ApiKeyProvidersSection.tsx'), 'utf8')
const source = rawSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

check('source uses all 24 settings.apiKeys.* i18n keys', () => {
  const keys = [
    'title',
    'subtitle',
    'configured',
    'notConfigured',
    'needsEndpoint',
    'modelCount',
    'configure',
    'collapse',
    'apiKeyLabel',
    'apiKeyPlaceholder',
    'apiKeyReplacePlaceholder',
    'endpointLabel',
    'endpointPlaceholder',
    'hostLabel',
    'save',
    'clear',
    'clearConfirm',
    'saved',
    'cleared',
    'saveFailed',
    'clearFailed',
    'loadFailed',
    'emptyKeyError',
    'securityNote',
  ]
  for (const k of keys) {
    assert.match(source, new RegExp(`settings\\.apiKeys\\.${k}\\b`), `missing settings.apiKeys.${k}`)
  }
})

check('source has zero hardcoded prose (no Chinese chars, no literal JSX text)', () => {
  assert.equal(/[\u4e00-\u9fff]/.test(source), false, 'unexpected CJK prose in component')
  assert.equal(/>\s*[A-Za-z][A-Za-z ,.!?]{2,}\s*</.test(source), false, 'literal JSX prose found')
})

check('raw source never mentions boxShadow or Modal.confirm (even in comments)', () => {
  assert.equal(/box-?shadow/i.test(rawSource), false)
  assert.equal(/Modal\.confirm/.test(rawSource), false)
})

check('source is flat + theme-token only: zero boxShadow, zero hardcoded colors', () => {
  assert.equal(/box-?shadow/i.test(source), false)
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(source), false, 'hardcoded hex color found')
  assert.equal(/\brgba?\(/.test(source), false, 'hardcoded rgb color found')
  assert.match(source, /var\(--ft-/)
})

check('source uses inline form (no Modal / Modal.confirm) and App.useApp message', () => {
  assert.equal(/Modal\.confirm|Modal\.(error|success|info|warning|useModal)/.test(source), false)
  assert.equal(/from\s+['"]antd['"]/.test(source) && /\bModal\b/.test(source), false, 'Modal imported')
  assert.match(source, /App\.useApp\(\)/)
  assert.equal(/import\s*\{[^}]*\bmessage\b[^}]*\}\s*from\s*['"]antd['"]/.test(source), false)
})

check('source uses masked Input.Password and never prefills a secret', () => {
  assert.match(source, /<Input\.Password/)
  assert.match(source, /apiKey:\s*''/)
  assert.match(source, /modelAuthSaveApiKeyProvider/)
  assert.match(source, /modelAuthClearApiKeyProvider/)
  assert.match(source, /Popconfirm/)
  assert.match(source, /custom_models_changed/)
})

const locales = ['zh', 'en', 'zh-hant', 'ja', 'ko', 'ru', 'vi', 'ar', 'es']

check('all 9 built-in locales are listed without any runtime overlay', () => {
  i18n.resetLocaleOverlays()
  const listed = i18n.listLocales()
  for (const l of locales) assert.ok(listed.includes(l), `listLocales missing ${l}`)
  assert.deepEqual(listed, locales)
})

check('all 9 built-in locales resolve apiKeys/completionChime keys without overlays', () => {
  i18n.resetLocaleOverlays()
  for (const l of locales) {
    const title = i18n.t(l, 'settings.apiKeys.title')
    const chime = i18n.t(l, 'settings.completionChime')
    assert.ok(title && title !== 'settings.apiKeys.title', `${l}: apiKeys.title unresolved`)
    assert.ok(chime && chime !== 'settings.completionChime', `${l}: completionChime unresolved`)
    const counted = i18n.t(l, 'settings.apiKeys.modelCount', { count: 7 })
    assert.ok(counted.includes('7'), `${l}: modelCount placeholder not interpolated: ${counted}`)
    const failed = i18n.t(l, 'settings.apiKeys.saveFailed', { message: 'boom' })
    assert.ok(failed.includes('boom'), `${l}: saveFailed placeholder not interpolated: ${failed}`)
  }
})

check('runtime overlay can still override built-in locale keys (third-party packs)', () => {
  i18n.resetLocaleOverlays()
  i18n.registerLocaleStrings('ja', { 'settings.apiKeys.title': 'オーバーライド' })
  assert.equal(i18n.t('ja', 'settings.apiKeys.title'), 'オーバーライド')
  assert.ok(i18n.listLocales().includes('fr') === false)
  i18n.registerLocaleStrings('fr', { 'settings.apiKeys.title': 'Clés API' })
  assert.ok(i18n.listLocales().includes('fr'))
  assert.equal(i18n.t('fr', 'settings.apiKeys.title'), 'Clés API')
  i18n.resetLocaleOverlays()
  assert.equal(i18n.t('ja', 'settings.apiKeys.title') !== 'オーバーライド', true, 'built-in ja restored')
})

check('every MESSAGE_KEY exists in all 9 locales with matching placeholders', () => {
  const keys = [...i18n.MESSAGE_KEYS]
  const placeholderSet = (s) => [...String(s).matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]).sort().join(',')
  for (const l of locales) {
    let dict
    if (l === 'zh' || l === 'en') {
      dict = null
    } else {
      dict = JSON.parse(readFileSync(join(HERE, '../i18n/locales', `${l}.json`), 'utf8'))
    }
    for (const k of keys) {
      const value = dict ? dict[k] : i18n.t(l, k)
      assert.equal(typeof value, 'string', `${l}: ${k} missing`)
      assert.ok(value.length > 0, `${l}: ${k} empty`)
      if (dict) {
        assert.equal(
          placeholderSet(value),
          placeholderSet(i18n.t('zh', k)),
          `${l}: ${k} placeholder mismatch`,
        )
      }
    }
  }
})

console.log(`\napiKeyProvidersSection.selfcheck.mjs: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
