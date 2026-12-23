#!/usr/bin/env node
/**
 * Lane 1 security hardening selfcheck — run:
 *   node --import tsx apps/desktop/src/main/hostSecurityHardening.selfcheck.mjs
 *
 * Covers:
 *  - A4: isTrustedSender guards across privileged IPC modules, incl. messageIpc
 *        fail-closed dataRoot gate and settingsIpc theme:set.
 *  - A6: index.ts bounded-awaits before-quit lifecycle emit + channel shutdown
 *        before stopPluginHost/destroyTray/app.quit.
 *  - A7: a pack disabled on the default bot but enabled on a custom bot still
 *        passes pluginAssets (assertEnabledPlugin) and grants net.https via
 *        pluginsIpc.netHttpsGrantedFor (any-bot union).
 */
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'
import { registerHooks } from 'node:module'
import { installTsHooks } from '../../scripts/selfcheckHarness.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const read = (rel) => readFileSync(join(HERE, rel), 'utf8')

function stubExports(names) {
  return names.map((n) => `export const ${n} = undefined;`).join('\n')
}

const STUBS = {
  electron:
    'export const ipcMain = { handle() {}, on() {} }; export const BrowserWindow = class BrowserWindow {}; export const nativeTheme = { themeSource: "system" }; export const app = { getPath: () => "/tmp" };',
  './pluginLocales': stubExports(['collectEnabledPluginLocales']),
  './pluginHost/registry': stubExports([
    'getAnyPluginDetail',
    'listAllPlugins',
    'removablePluginSlug',
    'removeAnyPlugin',
    'setAnyPluginEnabled',
  ]),
  './agentIpc': stubExports(['isTrustedSender']),
  './ipcSender': stubExports(['isTrustedSenderForEvent', 'setMainWindowGetter']),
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
installTsHooks()

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

// ── A4: trusted-sender guards ──
const a4Files = [
  ['agent/modelAuthInteraction.ts', 'modelAuth:answer'],
  ['pluginHost/knowledgeShell.ts', 'knowledge dispatch'],
  ['pluginHost/composerIpc.ts', 'pluginComposer channels'],
  ['pluginHost/pluginAskIpc.ts', 'pluginAsk channels'],
  ['pluginHost/messageIpc.ts', 'pluginMessage:push'],
]
for (const [rel, label] of a4Files) {
  const src = read(rel)
  check(`A4 ${label} imports/uses isTrustedSenderForEvent`,
    /isTrustedSenderForEvent/.test(src) && /import\s*\{[^}]*isTrustedSenderForEvent[^}]*\}\s*from\s*'\.\.\/ipcSender'/.test(src))
}
const modelAuthIpcSrc = read('agent/modelAuthIpc.ts')
const apiKeyHandler = (channel) => {
  const start = modelAuthIpcSrc.indexOf(`ipcMain.handle('${channel}'`)
  if (start < 0) return ''
  const next = modelAuthIpcSrc.indexOf('\n  ipcMain.handle(', start + 10)
  return modelAuthIpcSrc.slice(start, next === -1 ? undefined : next)
}
const listKeyBlock = apiKeyHandler('modelAuth:listApiKeyProviders')
const saveKeyBlock = apiKeyHandler('modelAuth:saveApiKeyProvider')
const clearKeyBlock = apiKeyHandler('modelAuth:clearApiKeyProvider')
check('A4 modelAuth:listApiKeyProviders is sender-gated',
  listKeyBlock.length > 0 && listKeyBlock.includes('isTrustedSenderForEvent'))
check('A4 modelAuth:saveApiKeyProvider is sender-gated + Zod-validated',
  saveKeyBlock.length > 0 &&
    saveKeyBlock.includes('isTrustedSenderForEvent') &&
    saveKeyBlock.includes('SaveApiKeyProviderSchema.safeParse') &&
    /const SaveApiKeyProviderSchema = z\.object\(\{[\s\S]{0,300}MAX_API_KEY_PROVIDER_KEY_CHARS/.test(modelAuthIpcSrc))
check('A4 modelAuth:clearApiKeyProvider is sender-gated + Zod-validated',
  clearKeyBlock.length > 0 &&
    clearKeyBlock.includes('isTrustedSenderForEvent') &&
    clearKeyBlock.includes('ClearApiKeyProviderSchema.safeParse'))

const msgSrc = read('pluginHost/messageIpc.ts')
check('A4 messageStreamGateAllows fails closed on missing dataRoot',
  /if\s*\(\s*!dataRoot\s*\)\s*return\s+false/.test(msgSrc))
const settingsSrc = read('settingsIpc.ts')
check('A4 settingsIpc theme:set checks isTrustedSenderForEvent',
  /registerThemeIpc[\s\S]*?ipcMain\.on\('theme:set'[\s\S]*?if\s*\(\s*!isTrustedSenderForEvent\(event/.test(settingsSrc))

// ── A6: bounded-await before-quit lifecycle + channel shutdown ──
const indexSrc = read('index.ts')
const quitStart = indexSrc.indexOf("app.on('before-quit'")
const quitBlock = quitStart >= 0 ? indexSrc.slice(quitStart) : ''
const raceMatch = quitBlock.match(
  /await Promise\.race\(\[\s*Promise\.allSettled\(\[([\s\S]*?)\]\),\s*delay\(2500\),\s*\]\)/,
)
check('A6 before-quit bounded-awaits lifecycle emit + channel shutdown',
  !!raceMatch &&
    /emitHostLifecycle\(\{\s*type:\s*'before-quit'\s*\}\)/.test(raceMatch[1]) &&
    /shutdownChannelManager\(\)/.test(raceMatch[1]))
check('A6 before-quit no longer fire-and-forgets lifecycle/channel shutdown',
  !/void\s+emitHostLifecycle\(\{\s*type:\s*'before-quit'\s*\}\)/.test(quitBlock) &&
    !/void\s+shutdownChannelManager\(\)/.test(quitBlock))
const waitAt = quitBlock.indexOf('await Promise.race([')
const pluginStopAt = quitBlock.indexOf('stopPluginHost()', waitAt)
const trayAt = quitBlock.indexOf('destroyTray()', waitAt)
const appQuitAt = quitBlock.indexOf('app.quit()', waitAt)
check('A6 stopPluginHost/destroyTray/app.quit run after bounded await',
  waitAt > 0 && pluginStopAt > waitAt && trayAt > pluginStopAt && appQuitAt > trayAt)

// ── A7: custom-bot-only enabled pack works in pluginAssets + net.https grant ──
const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-lane1-hardening-'))
try {
  mkdirSync(join(dataRoot, 'bots'), { recursive: true })
  writeFileSync(
    join(dataRoot, 'bots', 'bots.json'),
    JSON.stringify({ bots: [{ id: 'custom1', name: 'Custom One' }] }, null, 2),
  )
  const slug = 'custom-netpack'
  const dir = join(dataRoot, 'agent', 'plugins', slug)
  mkdirSync(join(dir, 'ui'), { recursive: true })
  writeFileSync(
    join(dir, 'plugin.json'),
    JSON.stringify(
      {
        id: slug,
        name: slug,
        nameEn: slug,
        description: 'custom bot net pack',
        descriptionEn: 'custom bot net pack',
        version: '1.0.0',
        api: 2,
        bricks: ['ui'],
        permissions: ['net.https'],
      },
      null,
      2,
    ),
  )
  writeFileSync(
    join(dir, 'ui', 'client.js'),
    `return (ctx) => { ctx.slots.register({ name: 'conversation.input.dock', id: 'anchor' }, () => null) }\n`,
  )

  const { setPluginDisabledKey, listPlugins, listEnabledPluginMetasForAnyBot } =
    await import('./pluginsStore.ts')
  const { readPluginAsset } = await import('./pluginHost/pluginAssets.ts')

  // Disable on default bot only; custom1 still has it enabled.
  setPluginDisabledKey(dataRoot, slug, true, 'default')
  check('A7 fixture disabled on default bot',
    listPlugins(dataRoot, 'default').some((p) => p.slug === slug && !p.enabled))
  check('A7 fixture enabled on custom bot',
    listPlugins(dataRoot, 'custom1').some((p) => p.slug === slug && p.enabled))
  check('A7 any-bot enabled union includes custom-only pack',
    listEnabledPluginMetasForAnyBot(dataRoot).some((p) => p.slug === slug))

  let assetOk = false
  try {
    const bytes = readPluginAsset(dataRoot, slug, 'ui/client.js')
    assetOk = Buffer.from(bytes).toString('utf8').includes('conversation.input.dock')
  } catch {
    assetOk = false
  }
  check('A7 pluginAssets readPluginAsset allows custom-bot-only pack', assetOk)

  const { netHttpsGrantedFor } = await import('./pluginsIpc.ts')
  check('A7 pluginsIpc netHttpsGrantedFor grants net.https across all bots',
    netHttpsGrantedFor(dataRoot) === true)

  // Negative control: remove custom bot so pack is disabled everywhere.
  writeFileSync(join(dataRoot, 'bots', 'bots.json'), JSON.stringify({ bots: [] }, null, 2))
  check('A7 negative control: no enabled bot => netHttpsGrantedFor false',
    netHttpsGrantedFor(dataRoot) === false)
} finally {
  rmSync(dataRoot, { recursive: true, force: true })
}

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
