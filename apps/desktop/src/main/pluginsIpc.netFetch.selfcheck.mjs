#!/usr/bin/env node
/**
 * pluginsIpc netFetch allowlist selfcheck — run:
 *   node apps/desktop/src/main/pluginsIpc.netFetch.selfcheck.mjs
 *
 * Exercises the REAL isNetFetchUrlAllowed from pluginsIpc.ts via Node typeless
 * ESM. pluginsIpc.ts value-imports electron + every heavy main-process module
 * (pluginsStore / pluginHost/* / agentIpc / modelAuth / chromeStore) at
 * top-level; those are stubbed here because only isNetFetchUrlAllowed (a pure
 * URL-parse check) is under test. The heavy exports are only referenced inside
 * registerPluginsIpc, which never runs here.
 */
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = join(HERE, 'pluginsIpc.ts')
const src = readFileSync(SRC, 'utf8')

const SHARED_INDEX = new URL('../../../../packages/shared/src/index.ts', import.meta.url).href

// ESM named imports must resolve at link time, so each stub exports the exact
// names its (single) importer — pluginsIpc.ts — references. Types are bound to
// `undefined` (erased at runtime); only PIN_SEATS needs a real value because
// it feeds z.enum(...) at module top-level.
function stubExports(names) {
  return names.map((n) => `export const ${n} = undefined;`).join('\n')
}
const STUBS = {
  electron:
    'export const ipcMain = { handle() {} }; export const BrowserWindow = class BrowserWindow {};',
  './pluginsStore': stubExports([
    'setPluginConfig',
    'listEnabledPluginUi',
    'listEnabledPluginMetas',
    'listEnabledPluginMetasForAnyBot',
    'pluginsRoot',
    'PluginRow',
    'PluginDetail',
    'PluginConfig',
    'EnabledPluginUi',
  ]),
  './pluginManifest': stubExports(['readPluginManifestFile']),
  './pluginLocales': stubExports(['collectEnabledPluginLocales']),
  './pluginHost/registry': stubExports([
    'getAnyPluginDetail',
    'listAllPlugins',
    'removablePluginSlug',
    'removeAnyPlugin',
    'setAnyPluginEnabled',
  ]),
  './pluginHost/pluginErrors': 'export const PLUGIN_ERR = {}; export const PLUGIN_ERR_ZH = {};',
  './agentIpc': stubExports(['isTrustedSender']),
  './pluginHost/pluginAssets': stubExports([
    'readPluginAsset',
    'writePluginCache',
    'readPluginCache',
    'deletePluginCache',
  ]),
  './agent/modelAuth': stubExports(['syncPluginProviders']),
  './agent/modelAuthIpc': stubExports(['notifyProvidersChanged']),
  './pluginHost/chromeStore':
    "export const PIN_SEATS = ['shell.nav.item', 'settings.tab', 'conversation.input.left']; export const readChrome = undefined; export const setPin = undefined; export const defaultPinsFromManifests = undefined;",
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (Object.prototype.hasOwnProperty.call(STUBS, specifier)) {
      return { url: 'virtual://stub/' + encodeURIComponent(specifier), shortCircuit: true }
    }
    if (specifier === '@fatiao/shared') {
      return { url: SHARED_INDEX, shortCircuit: true }
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.startsWith('virtual://stub/')) {
      const key = decodeURIComponent(url.slice('virtual://stub/'.length))
      return { format: 'module', source: STUBS[key], shortCircuit: true }
    }
    return nextLoad(url, context)
  },
})

const {
  isNetFetchUrlAllowed,
  isNetFetchUrlAllowedExtended,
  isPrivateOrLoopbackHost,
  isNetFetchRedirectAllowed,
  validateNetFetchTarget,
  setNetFetchLookupForTest,
} = await import('./pluginsIpc.ts')

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

function run_() {
  // ── allowed: loopback only, http/https ──
  check('allow http://127.0.0.1:18789/', isNetFetchUrlAllowed('http://127.0.0.1:18789/') === true)
  check('allow http://localhost:3000/x', isNetFetchUrlAllowed('http://localhost:3000/x') === true)
  check('allow https://localhost/x', isNetFetchUrlAllowed('https://localhost/x') === true)
  check('allow http://[::1]:9', isNetFetchUrlAllowed('http://[::1]:9') === true)

  // ── rejected: non-http(s) schemes ──
  check('reject file:///C:/x', isNetFetchUrlAllowed('file:///C:/x') === false)
  check('reject ftp://localhost', isNetFetchUrlAllowed('ftp://localhost') === false)

  // ── rejected: external / non-loopback hosts ──
  check('reject https://example.com', isNetFetchUrlAllowed('https://example.com') === false)
  check('reject http://192.168.1.1', isNetFetchUrlAllowed('http://192.168.1.1') === false)

  // ── rejected: malformed ──
  check("reject 'not a url'", isNetFetchUrlAllowed('not a url') === false)
}

function run_extended() {
  // ── loopback still always allowed regardless of grant ──
  check('ext loopback http://127.0.0.1:18789/x (granted=false) → true',
    isNetFetchUrlAllowedExtended('http://127.0.0.1:18789/x', false) === true)
  // ── https: gated by netHttpsGranted ──
  check('ext https://example.com (granted=false) → false',
    isNetFetchUrlAllowedExtended('https://example.com', false) === false)
  check('ext https://example.com (granted=true) → true',
    isNetFetchUrlAllowedExtended('https://example.com', true) === true)
  // ── external http never allowed even with grant ──
  check('ext http://192.168.1.1 (granted=true) → false',
    isNetFetchUrlAllowedExtended('http://192.168.1.1', true) === false)
  // ── non-http(s) never allowed ──
  check('ext file:// (granted=true) → false',
    isNetFetchUrlAllowedExtended('file:///C:/x', true) === false)
}

run_()
run_extended()

// ── A5: private/loopback address families, incl. hex IPv4-mapped IPv6 ──
for (const host of [
  '::ffff:7f00:1',
  '[::ffff:7f00:1]',
  '::ffff:a00:1',
  '::ffff:c0a8:101',
  '::ffff:a9fe:101',
  '::ffff:6440:1',
  '::',
  '::1',
  'fe80::1',
  'fd12:3456::1',
  '100.64.0.1',
  '169.254.1.1',
  '10.1.2.3',
  '172.16.0.1',
  '192.168.1.1',
  '127.0.0.1',
]) {
  check(`private/loopback: ${host}`, isPrivateOrLoopbackHost(host) === true)
}
for (const host of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:4700:4700::1111']) {
  check(`public host not private: ${host}`, isPrivateOrLoopbackHost(host) === false)
}

// ── A5: redirect downgrade + public→private/loopback denied ──
check('redirect public https → loopback denied',
  isNetFetchRedirectAllowed('https://127.0.0.1/x', true, 'https://example.com/a') === false)
check('redirect public https → mapped-loopback denied',
  isNetFetchRedirectAllowed('https://[::ffff:7f00:1]/x', true, 'https://example.com/a') === false)
check('redirect public https → private 10/8 denied',
  isNetFetchRedirectAllowed('https://10.0.0.5/x', true, 'https://example.com/a') === false)
check('redirect public https → private hostname denied',
  isNetFetchRedirectAllowed('http://192.168.1.1/x', true, 'https://example.com/a') === false)
check('redirect loopback https → loopback allowed',
  isNetFetchRedirectAllowed('https://127.0.0.1/x', true, 'https://127.0.0.1/a') === true)
check('redirect public https → public https allowed',
  isNetFetchRedirectAllowed('https://cdn.example.com/x', true, 'https://example.com/a') === true)
check('redirect public https → http downgrade denied',
  isNetFetchRedirectAllowed('http://cdn.example.com/x', true, 'https://example.com/a') === false)

// ── A5: DNS resolution IP validation (public targets fail closed) ──
check('dns private IP rejected', (await (async () => {
  setNetFetchLookupForTest(async () => [{ address: '10.0.0.5' }])
  return validateNetFetchTarget('https://public.example/x')
})()).ok === false)
check('dns mapped loopback IP rejected', (await (async () => {
  setNetFetchLookupForTest(async () => ['::ffff:7f00:1'])
  return validateNetFetchTarget('https://public.example/x')
})()).ok === false)
check('dns public IP accepted', (await (async () => {
  setNetFetchLookupForTest(async () => [{ address: '93.184.216.34' }])
  return validateNetFetchTarget('https://public.example/x')
})()).ok === true)
check('dns empty result rejected', (await (async () => {
  setNetFetchLookupForTest(async () => [])
  return validateNetFetchTarget('https://public.example/x')
})()).ok === false)
check('dns failure rejected', (await (async () => {
  setNetFetchLookupForTest(async () => { throw new Error('ENOTFOUND') })
  return validateNetFetchTarget('https://public.example/x')
})()).ok === false)
check('explicit loopback skips DNS', (await (async () => {
  let calls = 0
  setNetFetchLookupForTest(async () => { calls++; return [{ address: '93.184.216.34' }] })
  const r = await validateNetFetchTarget('http://127.0.0.1:18789/x')
  return r.ok === true && calls === 0
})()))
setNetFetchLookupForTest(null)

// ── static source assertions: redirect + DNS hardening ──
check('source uses redirect: manual', src.includes("redirect: 'manual'"))
check('source has redirect hop cap 5', /maxRedirects\s*=\s*5/.test(src))
check('source re-validates each hop with isNetFetchUrlAllowedExtended',
  /isNetFetchUrlAllowedExtended\(resolved\.href, netHttpsGranted\)/.test(src))
check('source validates initial target DNS', /validateNetFetchTarget\(parsed\.data\.url\)/.test(src))
check('source validates redirect hop DNS', /validateNetFetchTarget\(resolved\.href\)/.test(src))
check('source checks net.https across any bot', src.includes('netHttpsGrantedFor(dataRoot)'))

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
