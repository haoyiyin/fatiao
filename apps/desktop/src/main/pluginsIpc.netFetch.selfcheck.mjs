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

const { isNetFetchUrlAllowed, isNetFetchUrlAllowedExtended } = await import('./pluginsIpc.ts')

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

// ── static source assertions: redirect hardening ──
check('source uses redirect: manual', src.includes("redirect: 'manual'"))
check('source has redirect hop cap 5', /maxRedirects\s*=\s*5/.test(src))
check('source re-validates each hop with isNetFetchUrlAllowedExtended',
  /isNetFetchUrlAllowedExtended\(resolved\.href, netHttpsGranted\)/.test(src))

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
