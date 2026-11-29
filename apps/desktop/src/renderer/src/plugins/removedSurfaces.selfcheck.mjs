#!/usr/bin/env node
/**
 * why: two UI surfaces were removed on purpose by this lane, and both are the kind
 *      that can creep back in (a settings tab re-added by copy/paste, a nav row
 *      re-added by merging an old branch):
 *        1. the MCP servers tab in the plugin pane (`PluginsPanel` Segmented option +
 *           its renderer `McpServersSection`) and the `plugins.mcp.*` copy that fed it;
 *        2. the Ideas (灵感) navigation surface — its sidebar row in BOTH the expanded
 *           list and the collapsed rail, the `'ideas'` AppShell route/type, and the
 *           page-only effects that lived on AppShell.
 *      Deliberately OUT of scope here: the main MCP runtime (main/mcp/*, approval
 *      logic), the preload MCP methods, and the main Ideas IPC. Those are kept as
 *      reusable plumbing — and the Ideas IPC is not exclusively ideas (`activityIpc`
 *      imports `createRegenerationQueue` from `ideas/cache`), so removing it would be
 *      a data-path regression, not a UI correction. This guard therefore pins BOTH
 *      directions: the removed UI stays gone, the kept plumbing stays put, and the
 *      surviving tabs/nav rows stay, so "delete the whole pane" cannot pass as
 *      "removed the MCP tab".
 *
 * run: node --import tsx apps/desktop/src/renderer/src/plugins/removedSurfaces.selfcheck.mjs
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const here = dirname(fileURLToPath(import.meta.url))
const renderer = join(here, '..')
const desktop = join(here, '../../..')
const appRoot = join(here, '../../../..')
const read = (rel) => readFileSync(join(here, rel), 'utf8')

let passed = 0
let failed = 0
const check = (name, fn) => {
  try {
    fn()
    passed += 1
    console.log(`PASS  ${name}`)
  } catch (err) {
    failed += 1
    console.log(`FAIL  ${name}\n      ${err.message}`)
  }
}

// ── 1. MCP tab: the renderer-only module and its copy are gone ───────────────
check('MCP section module is deleted (renderer owns no mcpServers.ts)', () => {
  assert.ok(!existsSync(join(here, 'mcpServers.ts')), 'plugins/mcpServers.ts is back')
  assert.ok(!existsSync(join(here, 'McpServersSection.tsx')), 'plugins/McpServersSection.tsx is back')
})

check('PluginsPanel does not import or render McpServersSection', () => {
  const src = read('PluginsPanel.tsx')
  assert.ok(!/McpServersSection/.test(src), 'McpServersSection still referenced')
})

check("PluginsPanel's tab type has no 'mcp' member and no MCP branch", () => {
  const src = read('PluginsPanel.tsx')
  assert.ok(!/'mcp'/.test(src), "'mcp' tab literal still present")
  assert.ok(!/activeTab === 'mcp'/.test(src), 'mcp branch still present')
  // positive side: the tab bar survived, so the guard cannot pass vacuously
  assert.ok(/Segmented/.test(src), 'pane lost its tab bar entirely')
  assert.ok(/activeTab === 'workshop'/.test(src), 'pane lost its workshop tab')
  assert.ok(/type PluginsTab = 'installed' \| 'workshop'/.test(src), 'PluginsTab union is not exactly installed|workshop')
})

check('plugins.mcp.* copy is gone from i18n.ts (no key, no zh/en value)', () => {
  const src = readFileSync(join(renderer, 'i18n/i18n.ts'), 'utf8')
  assert.equal((src.match(/plugins\.mcp/g) || []).length, 0, 'i18n.ts still carries plugins.mcp')
})

for (const code of ['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant']) {
  check(`locale-${code}/hostLocales.json carries no plugins.mcp.* key`, () => {
    const src = readFileSync(join(appRoot, 'resources/plugins/locale-' + code + '/hostLocales.json'), 'utf8')
    assert.equal((src.match(/plugins\.mcp/g) || []).length, 0, `${code} still carries plugins.mcp`)
  })
}

// ── 2. Ideas: the nav row and the route are gone; data + main IPC stay ────────
check('Ideas renderer page module is deleted', () => {
  assert.ok(!existsSync(join(renderer, 'ideas/IdeasPage.tsx')), 'ideas/IdeasPage.tsx is back')
  assert.ok(!existsSync(join(renderer, 'ideas')), 'renderer/src/ideas/ is back')
})

check('AppShell no longer mounts IdeasPage / routes to ideas', () => {
  const src = readFileSync(join(renderer, 'layout/AppShell.tsx'), 'utf8')
  assert.ok(!/IdeasPage/.test(src), 'IdeasPage still imported or mounted')
  assert.ok(!/MainView = [^\n]*'ideas'/.test(src), "'ideas' still in the MainView union")
  assert.ok(!/mainView === 'ideas'/.test(src), 'ideas mount branch still present')
  // positive side: the other routes survived
  assert.ok(/mainView === 'activity'/.test(src), 'activity route vanished too')
  // #265 — the global Plugins page became the Marketplace route; same destination,
  // now installing BOTH kinds (skills and plugins) from one shared catalog.
  assert.ok(/mainView === 'marketplace'/.test(src), 'marketplace route vanished too')
})

check('AppShell no longer owns idea page-only effects', () => {
  const src = readFileSync(join(renderer, 'layout/AppShell.tsx'), 'utf8')
  for (const dead of [
    'handleTryIdea',
    'pendingTry',
    'trySeqRef',
    'firedTrySeqRef',
    'handleOpenIdeaSession',
    'handleOpenIdeaArtifact',
  ]) {
    assert.ok(!src.includes(dead), `AppShell still carries ${dead}`)
  }
})

// #252: the collapsed rendering is gone (the rail replaced it), so "either rendering"
// now means the sidebar's nav cluster and the rail's workbench segment.
check('LeftSidebar no longer paints an Ideas row in either rendering', () => {
  const src = readFileSync(join(renderer, 'layout/LeftSidebar.tsx'), 'utf8')
  assert.equal((src.match(/'nav\.ideas'/g) || []).length, 0, 'nav.ideas still painted')
  assert.equal((src.match(/onMainViewChange\('ideas'\)/g) || []).length, 0, "still routes to 'ideas'")
  assert.ok(!/BulbOutlined/.test(src), 'BulbOutlined import left behind')
  assert.ok(!/'activity' \| 'ideas'/.test(src), "'ideas' still in the mainView prop union")
  // positive side: the neighbours survived, so the removal is surgical not wholesale.
  // #252 moved them from the sidebar to the rail, so look where they live now.
  const rail = readFileSync(join(renderer, 'layout/BotRail.tsx'), 'utf8')
  assert.ok(/globalRow\('activity'/.test(rail), 'activity row vanished too')
  assert.ok(/globalRow\('library'/.test(rail), 'library row vanished too')
  assert.ok(!/ideas/i.test(rail), 'the rail must not grow an Ideas entry back')
})

// ── 3. Deliberately kept plumbing must stay kept ─────────────────────────────
check('main Ideas IPC module still exists (data path preserved, not a UI-only deletion)', () => {
  assert.ok(existsSync(join(desktop, 'main/ideas/ipc.ts')), 'main/ideas/ipc.ts was deleted')
  assert.ok(existsSync(join(desktop, 'main/ideas/cache.ts')), 'main/ideas/cache.ts was deleted (activity imports it)')
  assert.ok(existsSync(join(desktop, 'main/ideas/sources.ts')), 'main/ideas/sources.ts was deleted')
})

check('preload still exposes the idea methods so stored data stays readable', () => {
  const src = readFileSync(join(desktop, 'preload/index.ts'), 'utf8')
  for (const m of ['ideasCards', 'ideasDismiss', 'onIdeasUpdated']) {
    assert.ok(src.includes(m), `preload dropped ${m}`)
  }
})

check('main MCP runtime is kept (this lane removed renderer UI only)', () => {
  for (const f of ['host.ts', 'ipc.ts', 'runtime.ts', 'store.ts']) {
    assert.ok(existsSync(join(desktop, 'main/mcp', f)), 'main/mcp/' + f + ' was deleted')
  }
})

console.log(`\nplugins/removedSurfaces.selfcheck: ${passed} ok, ${failed} failed`)
if (failed > 0) process.exit(1)
