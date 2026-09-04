#!/usr/bin/env node
// slugMigration.selfcheck — verifies migrateLegacySlugPrefixes (seedPlugins.ts):
// dir rename fatiao-<x> → <x>, manifest id rewrite (dotted + hyphen forms),
// disabled/uninstalled/chrome key remap, target-exists → remove + tombstone,
// idempotent second run. Bare-node (TS hooks) like pluginNativeKind.selfcheck.
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') return nextResolve(pathToFileURL(join(process.cwd(), 'packages/shared/src/index.ts')).href, context)
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) return nextResolve(specifier + '.ts', context)
    return nextResolve(specifier, context)
  },
})

const { migrateLegacySlugPrefixes } = await import('./seedPlugins.ts')

let failed = 0
function check(cond, label) {
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}

function makeDataRoot() {
  return mkdtempSync(join(tmpdir(), 'fatiao-slug-migration-'))
}

function seedLegacyState(root) {
  const plugins = join(root, 'agent', 'plugins')
  // legacy pack with dotted factory id (fatiao-knowledge form)
  mkdirSync(join(plugins, 'fatiao-knowledge'), { recursive: true })
  writeFileSync(
    join(plugins, 'fatiao-knowledge', 'plugin.json'),
    JSON.stringify({ id: 'fatiao.knowledge', name: 'Knowledge', version: '1.0.0', api: 2 }),
    'utf-8',
  )
  writeFileSync(join(plugins, 'fatiao-knowledge', 'config.json'), JSON.stringify({ prompt: 'keep-me' }), 'utf-8')
  // legacy pack with hyphen id (fatiao-windows form)
  mkdirSync(join(plugins, 'fatiao-windows'), { recursive: true })
  writeFileSync(
    join(plugins, 'fatiao-windows', 'plugin.json'),
    JSON.stringify({ id: 'fatiao-windows', name: 'Windows', version: '1.0.0', api: 2 }),
    'utf-8',
  )
  // non-legacy pack must not be touched
  mkdirSync(join(plugins, 'freeai'), { recursive: true })
  writeFileSync(join(plugins, 'freeai', 'plugin.json'), JSON.stringify({ id: 'freeai', name: 'freeai', version: '1.0.0', api: 2 }), 'utf-8')
  // sidecar slug-keyed files
  writeFileSync(join(plugins, 'disabled.json'), JSON.stringify(['fatiao-notify']), 'utf-8')
  writeFileSync(join(plugins, 'uninstalled.json'), JSON.stringify(['fatiao-bogus']), 'utf-8')
  writeFileSync(
    join(plugins, 'chrome.json'),
    JSON.stringify({ 'fatiao-knowledge': { 'shell.nav.item': true }, freeai: { 'settings.tab': false } }),
    'utf-8',
  )
  // job stores at dataRoot level ({version, items:[{pluginSlug,...}]})
  writeFileSync(
    join(root, 'pluginJobs.json'),
    JSON.stringify({ version: 1, items: [{ id: 'pj_1', kind: 'plugin', pluginSlug: 'fatiao-automation', toolName: 'upsert', enabled: true }] }),
    'utf-8',
  )
  writeFileSync(
    join(root, 'automations.json'),
    JSON.stringify({ version: 1, items: [{ id: 'pj_2', kind: 'agent', pluginSlug: 'fatiao-ask', goal: 'x', enabled: false }] }),
    'utf-8',
  )
  // host settings provider pointers (plugin_<slug>)
  writeFileSync(
    join(root, 'settings.json'),
    JSON.stringify({ version: 2, llmProvider: 'plugin_fatiao-models', lastModel: { providerId: 'plugin_fatiao-models', modelId: 'm1' }, customModels: [] }),
    'utf-8',
  )
  // workshop published map (plugin:<slug> keys; skill:* untouched)
  writeFileSync(
    join(root, 'agent', 'workshop-published.json'),
    JSON.stringify({ 'skill:agent-browser': '111', 'plugin:fatiao-ask': '222', 'plugin:freeai': '333' }),
    'utf-8',
  )
}

// ── 1. core migration ──
const root = makeDataRoot()
seedLegacyState(root)
migrateLegacySlugPrefixes(root)
const plugins = join(root, 'agent', 'plugins')

check(existsSync(join(plugins, 'knowledge', 'plugin.json')), 'fatiao-knowledge dir renamed to knowledge')
check(!existsSync(join(plugins, 'fatiao-knowledge')), 'legacy fatiao-knowledge dir gone')
check(existsSync(join(plugins, 'windows', 'plugin.json')), 'fatiao-windows dir renamed to windows')
check(existsSync(join(plugins, 'freeai', 'plugin.json')), 'non-legacy dir untouched')

const kbManifest = JSON.parse(readFileSync(join(plugins, 'knowledge', 'plugin.json'), 'utf-8'))
check(kbManifest.id === 'knowledge', `dotted id fatiao.knowledge rewritten → ${kbManifest.id}`)
const winManifest = JSON.parse(readFileSync(join(plugins, 'windows', 'plugin.json'), 'utf-8'))
check(winManifest.id === 'windows', `hyphen id fatiao-windows rewritten → ${winManifest.id}`)
const kbConfig = JSON.parse(readFileSync(join(plugins, 'knowledge', 'config.json'), 'utf-8'))
check(kbConfig.prompt === 'keep-me', 'user config.json moved with the pack dir')

const disabled = JSON.parse(readFileSync(join(plugins, 'disabled.json'), 'utf-8'))
check(Array.isArray(disabled) && disabled.includes('notify') && !disabled.includes('fatiao-notify'), 'disabled.json keys remapped')
const tomb = JSON.parse(readFileSync(join(plugins, 'uninstalled.json'), 'utf-8'))
check(Array.isArray(tomb) && tomb.includes('bogus') && !tomb.includes('fatiao-bogus'), 'uninstalled.json keys remapped (tombstone semantics kept)')
const chrome = JSON.parse(readFileSync(join(plugins, 'chrome.json'), 'utf-8'))
check(chrome.knowledge?.['shell.nav.item'] === true && !chrome['fatiao-knowledge'], 'chrome.json slug key remapped, pins kept')
check(chrome.freeai?.['settings.tab'] === false, 'chrome.json non-legacy key untouched')
const jobs = JSON.parse(readFileSync(join(root, 'pluginJobs.json'), 'utf-8'))
check(jobs.items?.[0]?.pluginSlug === 'automation', 'pluginJobs.json items[].pluginSlug remapped')
const autos = JSON.parse(readFileSync(join(root, 'automations.json'), 'utf-8'))
check(autos.items?.[0]?.pluginSlug === 'ask', 'automations.json items[].pluginSlug remapped')
const settings = JSON.parse(readFileSync(join(root, 'settings.json'), 'utf-8'))
check(settings.llmProvider === 'plugin_models' && settings.lastModel?.providerId === 'plugin_models', 'settings.json plugin_<slug> provider pointers remapped')
check(settings.customModels?.length === 0, 'settings.json other keys untouched')
const pubMap = JSON.parse(readFileSync(join(root, 'agent', 'workshop-published.json'), 'utf-8'))
check(pubMap['plugin:ask'] === '222' && pubMap['plugin:fatiao-ask'] === undefined, 'workshop published map plugin:<slug> key remapped')
check(pubMap['skill:agent-browser'] === '111' && pubMap['plugin:freeai'] === '333', 'workshop map non-legacy keys untouched')

// ── 2. idempotent second run ──
migrateLegacySlugPrefixes(root)
check(existsSync(join(plugins, 'knowledge', 'plugin.json')), 'second run: knowledge still present')
const kbManifest2 = JSON.parse(readFileSync(join(plugins, 'knowledge', 'plugin.json'), 'utf-8'))
check(kbManifest2.id === 'knowledge', 'second run: id stays knowledge')
const chrome2 = JSON.parse(readFileSync(join(plugins, 'chrome.json'), 'utf-8'))
check(Object.keys(chrome2).sort().join(',') === 'freeai,knowledge', 'second run: chrome.json keys stable, no dupes')

// ── 2b. bundle refresh: rename + refresh happen in the SAME run ──
// Fresh legacy root: seed root IS findable from the repo worktree
// (apps/desktop/resources/plugins), so the migrated dir's stale self-referencing
// file (P = 'fatiao-knowledge' channel namespace) must be overwritten by the new
// seed content in that same run; config.json stays user-owned.
{
  const rootR = makeDataRoot()
  seedLegacyState(rootR)
  const plugR = join(rootR, 'agent', 'plugins')
  // user config pre-exists in the legacy dir (moves with rename)
  writeFileSync(join(plugR, 'fatiao-knowledge', 'config.json'), JSON.stringify({ prompt: 'keep-me' }), 'utf-8')
  migrateLegacySlugPrefixes(rootR)
  const refreshed = readFileSync(join(plugR, 'knowledge', 'backend.js'), 'utf-8')
  const seedBackend = readFileSync(join(process.cwd(), 'apps/desktop/resources/plugins/knowledge/backend.js'), 'utf-8')
  check(refreshed === seedBackend, 'bundle refresh: stale backend.js replaced by seed content in the same run')
  const cfgAfter = JSON.parse(readFileSync(join(plugR, 'knowledge', 'config.json'), 'utf-8'))
  check(cfgAfter.prompt === 'keep-me', 'bundle refresh: user config.json untouched')
  const m2 = JSON.parse(readFileSync(join(plugR, 'knowledge', 'plugin.json'), 'utf-8'))
  check(m2.id === 'knowledge', 'bundle refresh: seed plugin.json id (bare slug) consistent')
  rmSync(rootR, { recursive: true, force: true })
}

// ── 3. target-exists path: config salvaged, legacy removed, NEW slug tombstoned ──
const root2 = makeDataRoot()
const plugins2 = join(root2, 'agent', 'plugins')
seedLegacyState(root2)
mkdirSync(join(plugins2, 'knowledge'), { recursive: true })
writeFileSync(
  join(plugins2, 'knowledge', 'plugin.json'),
  JSON.stringify({ id: 'knowledge', name: 'New', version: '2.0.0', api: 2 }),
  'utf-8',
)
migrateLegacySlugPrefixes(root2)
check(!existsSync(join(plugins2, 'fatiao-knowledge')), 'target-exists: legacy dir removed')
const newManifest = JSON.parse(readFileSync(join(plugins2, 'knowledge', 'plugin.json'), 'utf-8'))
check(newManifest.name === 'New', 'target-exists: new-form pack not overwritten')
const salvaged = JSON.parse(readFileSync(join(plugins2, 'knowledge', 'config.json'), 'utf-8'))
check(salvaged.prompt === 'keep-me', 'target-exists: user config.json salvaged from legacy dir')
const tomb2 = JSON.parse(readFileSync(join(plugins2, 'uninstalled.json'), 'utf-8'))
check(Array.isArray(tomb2) && tomb2.includes('knowledge') && !tomb2.includes('fatiao-knowledge'), 'target-exists: NEW slug tombstoned (seed probes bare slugs)')

// ── 4. fresh install no-op ──
const root3 = makeDataRoot()
migrateLegacySlugPrefixes(root3)
check(!existsSync(join(root3, 'agent', 'plugins')), 'fresh install: no plugins dir created, no-op')

// ── 5. index.ts boot order: migration runs before seed ──
const { readFileSync: rf } = await import('node:fs')
const idxSrc = rf(join(process.cwd(), 'apps/desktop/src/main/index.ts'), 'utf-8')
const mPos = idxSrc.indexOf('migrateLegacySlugPrefixes(dataRoot)')
const sPos = idxSrc.indexOf('seedBundledPlugins(dataRoot)')
check(mPos !== -1 && sPos !== -1 && mPos < sPos, 'boot: migrateLegacySlugPrefixes runs before seedBundledPlugins')

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
