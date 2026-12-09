#!/usr/bin/env node
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(HERE, '..', '..', '..', '..', '..')
const PACKS_DIR = join(HERE, '..', '..', '..', 'resources', 'plugins')

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(pathToFileURL(join(REPO_ROOT, 'packages/shared/src/index.ts')).href, context)
    }
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { readStandardProviderMeta, registerStandardProviderBackend, buildStandardProviderClientJs } =
  await import('./standardProviderTemplate.ts')
const { declaredBricksPresent } = await import('../pluginManifest.ts')

const packs = readdirSync(PACKS_DIR, { withFileTypes: true })
  .filter((e) => e.isDirectory() && e.name.startsWith('provider-'))
  .map((e) => e.name)
  .sort()

assert.strictEqual(packs.length, 15, `expected 15 provider-* packs, got ${packs.length}`)

const stubReact = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
  useEffect: () => {},
  useCallback: (fn) => fn,
  useMemo: (fn) => fn(),
  useRef: (v) => ({ current: v }),
}
const stubAntd = new Proxy(
  {
    Typography: { Text: 'span', Title: 'h5', Paragraph: 'p', Link: 'a' },
    App: { useApp: () => ({ message: {}, modal: {}, notification: {} }) },
    message: { success: () => {}, error: () => {}, info: () => {}, warning: () => {} },
    notification: { open: () => {}, error: () => {}, success: () => {} },
    Radio: { Group: 'div', Button: 'button' },
    Select: Object.assign(() => null, { Option: () => null }),
    Modal: { confirm: () => {} },
    Empty: 'div',
    List: Object.assign(() => null, { Item: () => null }),
    Alert: 'div',
    Space: 'div',
    Tag: 'span',
    Tooltip: 'div',
    Card: 'div',
    Form: Object.assign(() => null, { Item: () => null, useForm: () => [{}] }),
    Button: 'button',
    Input: Object.assign('input', { Password: 'input' }),
    InputNumber: 'input',
    Switch: 'input',
    Table: 'table',
    Tabs: 'div',
    Collapse: 'div',
  },
  { get: (target, prop) => (prop in target ? target[prop] : 'div') },
)

let passed = 0
const ok = (cond, msg) => {
  assert.ok(cond, msg)
  passed++
}

for (const slug of packs) {
  const dir = join(PACKS_DIR, slug)
  const manifest = JSON.parse(readFileSync(join(dir, 'plugin.json'), 'utf8'))
  ok(declaredBricksPresent(dir, manifest) === true, `${slug}: declaredBricksPresent`)

  const meta = readStandardProviderMeta(dir, slug)
  ok(meta !== null && meta.slug === slug, `${slug}: readStandardProviderMeta`)
  const expectEndpoint = slug === 'provider-azure'
  const expectOauth = slug === 'provider-github-copilot' || slug === 'provider-openai-codex'
  ok(meta.hasEndpointOption === expectEndpoint, `${slug}: hasEndpointOption`)
  ok(meta.oauth === expectOauth, `${slug}: oauth`)
  ok(meta.adopted === expectOauth, `${slug}: adopted`)

  const services = new Map()
  const hostCalls = []
  const bridge = {
    registerService(name, fn) {
      services.set(name, fn)
    },
    host: {
      async call(name, args) {
        hostCalls.push({ name, args })
        if (name === 'providerKeyStatus') return { ok: true, value: { hasKey: false } }
        if (name === 'providerOAuthCancel') return { ok: true, value: { cancelled: true } }
        return { ok: true, value: {} }
      },
    },
  }

  registerStandardProviderBackend(bridge, dir, slug)
  ok(services.has('status'), `${slug}: status registered`)
  ok(services.has('saveKey') === !meta.adopted, `${slug}: saveKey registration`)
  ok(services.has('clearKey') === !meta.adopted, `${slug}: clearKey registration`)
  ok(services.has('login') === meta.oauth, `${slug}: login registration`)
  ok(services.has('logout') === meta.oauth, `${slug}: logout registration`)
  ok(services.has('cancelLogin') === meta.oauth, `${slug}: cancelLogin registration`)

  const st = await services.get('status')()
  ok(st.ok === true && st.value.providerId === meta.providerId && st.value.oauth === meta.oauth, `${slug}: status()`)

  if (!meta.adopted) {
    const emptySave = await services.get('saveKey')({ apiKey: '   ' })
    ok(emptySave.ok === false, `${slug}: saveKey rejects empty`)
    const goodSave = await services.get('saveKey')({ apiKey: 'sk-test-123' })
    ok(goodSave.ok === true && goodSave.value.saved === true, `${slug}: saveKey succeeds`)
    const clr = await services.get('clearKey')()
    ok(clr.ok === true && clr.value.cleared === true, `${slug}: clearKey succeeds`)
  }
  if (meta.oauth) {
    const lIn = await services.get('login')()
    ok(lIn.ok === true && lIn.value.providerId === meta.providerId, `${slug}: login succeeds`)
    const lOut = await services.get('logout')()
    ok(lOut.ok === true && lOut.value.providerId === meta.providerId, `${slug}: logout succeeds`)
    const cxl = await services.get('cancelLogin')()
    ok(cxl.ok === true && cxl.value.cancelled === true, `${slug}: cancelLogin succeeds`)
  }

  const clientJs = buildStandardProviderClientJs(dir, slug)
  ok(typeof clientJs === 'string' && clientJs.length > 0, `${slug}: buildStandardProviderClientJs`)
  ok(clientJs.includes(`const SLUG = ${JSON.stringify(slug)}`), `${slug}: SLUG constant`)
  ok(
    clientJs.includes(`const HAS_ENDPOINT_OPTION = ${expectEndpoint ? 'true' : 'false'}`),
    `${slug}: HAS_ENDPOINT_OPTION constant`,
  )

  const registered = []
  const ctx = {
    slots: { register: (m, comp) => (registered.push({ meta: m, comp }), () => {}) },
    t: (k) => k,
    chrome: { get: () => true },
    config: {},
    assets: { readCache: async () => ({ ok: false }), writeCache: () => {}, read: async () => ({}) },
    fatiao: { on: () => () => {}, off: () => {} },
    settings: { locale: 'zh' },
    net: { fetch: async () => ({ ok: false }) },
    host: { call: async () => ({ ok: true, value: undefined }) },
  }
  const mount = new Function('React', 'antd', clientJs)(stubReact, stubAntd)
  const apply = typeof mount === 'function' ? mount : mount?.apply?.bind(mount)
  ok(typeof apply === 'function', `${slug}: clientJs returns apply fn`)
  const disposer = apply(ctx)
  ok(registered.some((r) => r.meta?.name === 'plugin.config' && r.meta?.id === slug), `${slug}: plugin.config slot`)
  for (const r of registered) {
    if (typeof r.comp === 'function') r.comp({})
  }
  if (typeof disposer === 'function') disposer()
}

console.log(`standardProviderTemplate.selfcheck: ${passed} passed, 0 failed (${packs.length} packs)`)
