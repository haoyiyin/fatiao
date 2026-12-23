#!/usr/bin/env node
/**
 * pluginLifecycle selfcheck — run:
 *   node apps/desktop/src/main/pluginLifecycle.selfcheck.mjs
 *
 * Proves user plugin plug-and-play end-to-end: after delete/disable, the
 * provider (row), slot UI (client.js), and locales all vanish; the host is
 * untouched. Imports the REAL pluginsStore.ts / pluginLocales.ts /
 * seedPlugins.ts via a Node typeless ESM resolve hook (same mechanism as
 * pluginsStore.selfcheck.mjs). Those modules pull only node:path/fs, so no
 * electron is loaded. The i18n.ts overlay semantics are imported directly
 * (pure TS, no electron/react).
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join as joinPath, join, resolve } from 'node:path'
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(
        pathToFileURL(joinPath(process.cwd(), 'packages/shared/src/index.ts')).href,
        context,
      )
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const {
  authorPlugin,
  listPlugins,
  getPlugin,
  getPluginDetailAny,
  removePlugin,
  setPluginEnabled,
  listEnabledPluginUi,
  pluginsRoot,
} = await import('./pluginsStore.ts')

const { collectEnabledPluginLocales } = await import('./pluginLocales.ts')
const { seedBundledPlugins } = await import('./seedPlugins.ts')

const {
  registerLocaleStrings,
  resetLocaleOverlays,
  listLocales,
  t,
} = await import('../renderer/src/i18n/i18n.ts')

let failed = 0
function check(cond, label) {
  if (cond) {
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label)
  }
}

const dataRoot = mkdtempSync(join(tmpdir(), 'pluginLifecycle-'))
const weatherDir = join(pluginsRoot(dataRoot), 'weather')

// ── a. author a user (non-factory) UI plugin ──
const weatherClientJs =
  "return { inject: ['slots'], apply(ctx) { return ctx.slots.register({ name: 'conversation.input.dock', id: 'weather' }, function C() { return null }) } }\n"

const row = authorPlugin(dataRoot, {
  slug: 'weather',
  name: 'Weather',
  description: 'Weather lookup widget',
  clientJs: weatherClientJs,
})
check(row.slug === 'weather', 'a. authorPlugin returns weather row')
check(
  existsSync(join(weatherDir, 'plugin.json')) &&
    existsSync(join(weatherDir, 'ui', 'client.js')),
  'a. plugin.json + ui/client.js written',
)
const manifest = JSON.parse(
  await import('node:fs').then((m) => m.readFileSync(join(weatherDir, 'plugin.json'), 'utf-8')),
)
check(manifest.api === 2 && manifest.bricks.includes('ui'), 'a. plugin.json api:2 bricks=[ui]')

// authorPlugin does not emit locales.json — hand-write it (the data side of a
// user i18n pack).
writeFileSync(
  join(weatherDir, 'locales.json'),
  JSON.stringify({ ja: { greeting: 'こんにちは' } }),
  'utf-8',
)
check(existsSync(join(weatherDir, 'locales.json')), 'a. locales.json written')

const rows = listPlugins(dataRoot)
check(rows.length === 1 && rows[0].slug === 'weather', 'a. listPlugins sees weather')
check(rows[0].kind !== 'factory', 'a. listPlugins row kind is NOT factory')
check(getPlugin(dataRoot, 'weather')?.slug === 'weather', 'a. getPlugin(weather) resolves')
check(
  pluginsRoot(dataRoot) === join(resolve(dataRoot), 'agent', 'plugins'),
  'a. pluginsRoot returns agent/plugins path',
)

// ── b. enabled: UI + locales both surface ──
const uiList = listEnabledPluginUi(dataRoot)
const uiRow = uiList.find((r) => r.slug === 'weather')
check(!!uiRow && uiRow.clientJs.includes('conversation.input.dock'), 'b. listEnabledPluginUi has weather clientJs')

const locales = collectEnabledPluginLocales(dataRoot)
const weatherLocale = locales.find((c) => c.slug === 'weather')
check(
  !!weatherLocale && weatherLocale.locales.ja.greeting === 'こんにちは',
  'b. collectEnabledPluginLocales has weather ja.greeting',
)

// ── c. disable → UI + locales vanish ──
setPluginEnabled(dataRoot, 'weather', false)
check(
  !listEnabledPluginUi(dataRoot).some((r) => r.slug === 'weather'),
  'c. disabled: listEnabledPluginUi drops weather',
)
check(
  !collectEnabledPluginLocales(dataRoot).some((c) => c.slug === 'weather'),
  'c. disabled: collectEnabledPluginLocales drops weather',
)

// ── d. re-enable → both back ──
setPluginEnabled(dataRoot, 'weather', true)
check(
  listEnabledPluginUi(dataRoot).some((r) => r.slug === 'weather'),
  'd. re-enabled: listEnabledPluginUi has weather again',
)
check(
  collectEnabledPluginLocales(dataRoot).some((c) => c.slug === 'weather' && c.locales.ja.greeting === 'こんにちは'),
  'd. re-enabled: collectEnabledPluginLocales has weather again',
)

// ── e. remove → dir gone, not in list, tombstoned (all slugs), not resurrected ──
// Await: removal now drains/disposes before deleting (FIX 5/10), so the promise
// must settle before the dir-gone assertion.
await removePlugin(dataRoot, 'weather')
check(!existsSync(weatherDir), 'e. removePlugin deletes weather dir')
check(!listPlugins(dataRoot).some((r) => r.slug === 'weather'), 'e. listPlugins no longer has weather')
check(
  existsSync(join(pluginsRoot(dataRoot), 'uninstalled.json')) &&
    JSON.parse(readFileSync(join(pluginsRoot(dataRoot), 'uninstalled.json'), 'utf-8')).includes('weather'),
  'e. remove tombstones every slug (weather in uninstalled.json)',
)
// seedBundledPlugins only seeds bundled slugs; a user slug cannot be resurrected.
seedBundledPlugins(dataRoot)
check(!existsSync(weatherDir), 'e. seedBundledPlugins does not resurrect user plugin')
// Regression: the seed copy filter must skip ONLY the pack-root config.json.
// A recursive `endsWith('/config.json')` filter silently dropped
// voice-input/models/base/config.json, so the bundled Whisper model could not
// load and the plugin fell back to downloading it.
check(
  existsSync(join(pluginsRoot(dataRoot), 'voice-input', 'models', 'base', 'config.json')),
  'e2. seed copies NESTED config.json pack assets (voice-input model config survives)',
)

// ── f. i18n overlay semantics (pure node, via hooks) ──
check(
  JSON.stringify(listLocales()) === JSON.stringify(['zh', 'en', 'zh-hant', 'ja', 'ko', 'ru', 'vi', 'ar', 'es']),
  'f. baseline listLocales = 9 built-in locales',
)
registerLocaleStrings('ja', { greeting: 'こんにちは' })
check(listLocales().includes('ja'), "f. registerLocaleStrings('ja') → listLocales includes ja")
check(t('ja', 'greeting') === 'こんにちは', "f. t('ja','greeting') = こんにちは")
registerLocaleStrings('fr', { greeting: 'Bonjour' })
check(listLocales().includes('fr'), "f. registerLocaleStrings('fr') → listLocales includes fr")
resetLocaleOverlays()
check(
  JSON.stringify(listLocales()) === JSON.stringify(['zh', 'en', 'zh-hant', 'ja', 'ko', 'ru', 'vi', 'ar', 'es']),
  'f. resetLocaleOverlays() → listLocales back to the 9 built-ins',
)

// ── h. stale / invalid dirs stay removable (「清单无效」 rows) ──
// A leftover dir (partial delete: no plugin.json, or schema-invalid manifest)
// does not load as a row, but it is a real directory the user must uninstall.
const staleDir = join(pluginsRoot(dataRoot), 'local-ai')
mkdirSync(staleDir, { recursive: true })
writeFileSync(join(staleDir, 'stale.bin'), 'x')
check(
  listPlugins(dataRoot).find((r) => r.slug === 'local-ai')?.loadError === 'plugin.json missing',
  'h. leftover dir surfaces as a row with loadError',
)
check(getPlugin(dataRoot, 'local-ai') === null, 'h. getPlugin stays null for a leftover')
check(
  getPluginDetailAny(dataRoot, 'local-ai')?.loadError === 'plugin.json missing',
  'h. getPluginDetailAny returns an honest loadError detail',
)
await removePlugin(dataRoot, 'plugin:local-ai')
check(!existsSync(staleDir), 'h. removePlugin deletes a leftover dir')

// ── g. static lifecycle assertions (source inspection) ──
// Prove the plugin-remove lifecycle runs disposers and awaits disk removal by
// inspecting the real sources: registry.ts must runDispose before removePlugin,
// and the plugins:remove IPC handler must await removeAnyPlugin.
const registrySrc = readFileSync(
  join(process.cwd(), 'apps/desktop/src/main/pluginHost/registry.ts'),
  'utf-8',
)
const removeFnStart = registrySrc.indexOf('export async function removeAnyPlugin')
const removeFnBody = registrySrc.slice(
  removeFnStart,
  registrySrc.indexOf('export function pushDisposer', removeFnStart),
)
check(
  removeFnBody.includes('runDispose(row.slug)') &&
    removeFnBody.indexOf('runDispose(') < removeFnBody.indexOf('removePlugin('),
  'g. removeAnyPlugin calls runDispose before removePlugin',
)

const ipcSrc = readFileSync(
  join(process.cwd(), 'apps/desktop/src/main/pluginsIpc.ts'),
  'utf-8',
)
check(
  /await removeAnyPlugin\(dataRoot, slug\)/.test(ipcSrc),
  'g. plugins:remove handler awaits removeAnyPlugin',
)
// Stale-row fix: the remove handler must resolve against the plugins root
// itself (removablePluginSlug) — gating on getAnyPlugin blocked leftover dirs.
check(
  /removablePluginSlug\(dataRoot, parsed\.data\.pluginId\)/.test(ipcSrc),
  'g. plugins:remove resolves target via removablePluginSlug (leftover-aware)',
)
check(
  registrySrc.includes('export function removablePluginSlug'),
  'g. registry exports removablePluginSlug',
)

rmSync(dataRoot, { recursive: true, force: true })

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
