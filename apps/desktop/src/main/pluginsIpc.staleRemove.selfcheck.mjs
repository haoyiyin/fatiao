#!/usr/bin/env node
/**
 * pluginsIpc stale-remove selfcheck — run from the repo root:
 *   node apps/desktop/src/main/pluginsIpc.staleRemove.selfcheck.mjs
 *
 * Regression for 设置 → 插件 rows tagged 「清单无效」 that could not be deleted:
 * `plugins:remove` used to gate on getAnyPlugin(), which is null for a dir with
 * a missing/invalid plugin.json, so a real leftover returned 'Plugin not found'.
 *
 * The REAL IPC handlers are registered here (ipcMain.handle is captured) and
 * invoked end-to-end against a temp dataRoot with the REAL pluginsStore +
 * registry. Only electron + the heavy agent modules are stubbed (as real temp
 * files, so both `--import tsx` and plain node load them).
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const repoRoot = process.cwd()
const REAL_STORE = pathToFileURL(join(HERE, 'pluginsStore.ts')).href
const SHARED_INDEX = pathToFileURL(join(repoRoot, 'packages/shared/src/index.ts')).href

// Stubs are real files (not virtual modules) so the runner's `--import tsx`
// first attempt loads them too; tsx's load hook drops custom virtual sources.
const stubDir = mkdtempSync(join(tmpdir(), 'pluginStaleStubs-'))
function writeStub(name, src) {
  const p = join(stubDir, name)
  writeFileSync(p, src, 'utf-8')
  return pathToFileURL(p).href
}
const STUBS = {
  electron: writeStub(
    'electron.mjs',
    'globalThis.__IPC_HANDLERS__ = new Map();\n' +
      'export const ipcMain = { handle(ch, fn) { globalThis.__IPC_HANDLERS__.set(ch, fn) } };\n' +
      'export class BrowserWindow { static getAllWindows() { return [] } }\n',
  ),
  // pluginsIpc.ts imports type aliases as if they were values; plain node's
  // type stripping keeps them, so re-export the real module + placeholders.
  './pluginsStore': writeStub(
    'store.mjs',
    `export * from ${JSON.stringify(REAL_STORE)}\n` +
      'export const PluginRow = undefined\n' +
      'export const PluginDetail = undefined\n' +
      'export const PluginConfig = undefined\n' +
      'export const EnabledPluginUi = undefined\n',
  ),
  './agentIpc': writeStub('agentIpc.mjs', 'export const isTrustedSender = () => true;'),
  './agent/modelAuth': writeStub('modelAuth.mjs', 'export const syncPluginProviders = async () => {};'),
  './agent/modelAuthIpc': writeStub('modelAuthIpc.mjs', 'export const notifyProvidersChanged = () => {};'),
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (Object.prototype.hasOwnProperty.call(STUBS, specifier)) {
      return { url: STUBS[specifier], shortCircuit: true }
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
})

const { registerPluginsIpc } = await import('./pluginsIpc.ts')
const { listPlugins, pluginsRoot } = await import('./pluginsStore.ts')
const { removablePluginSlug } = await import('./pluginHost/registry.ts')

let failed = 0
function check(cond, label) {
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}

const dataRoot = mkdtempSync(join(tmpdir(), 'pluginStaleRemove-'))
const root = pluginsRoot(dataRoot)

registerPluginsIpc(dataRoot, () => null)
const handlers = globalThis.__IPC_HANDLERS__
const remove = handlers.get('plugins:remove')
const get = handlers.get('plugins:get')
const list = handlers.get('plugins:list')
check(typeof remove === 'function', 'plugins:remove handler registered')
check(typeof get === 'function', 'plugins:get handler registered')

// ── fixtures ──
// healthy: valid manifest + tool brick
const healthyDir = join(root, 'healthy')
mkdirSync(healthyDir, { recursive: true })
writeFileSync(
  join(healthyDir, 'plugin.json'),
  JSON.stringify({ id: 'healthy', name: 'Healthy', version: '1.0.0', api: 2, bricks: ['tools'] }),
)
writeFileSync(
  join(healthyDir, 'tools.json'),
  JSON.stringify({ tools: [{ name: 'ping', description: 'ping', kind: 'text', template: 'pong' }] }),
)
// leftover: directory with NO plugin.json (a partial delete / stale install)
const ghostDir = join(root, 'ghost')
mkdirSync(ghostDir, { recursive: true })
writeFileSync(join(ghostDir, 'leftover.bin'), 'stale bytes')
// broken: plugin.json present but schema-invalid
const brokenDir = join(root, 'broken-pack')
mkdirSync(brokenDir, { recursive: true })
writeFileSync(join(brokenDir, 'plugin.json'), JSON.stringify({ name: 42 }))

// ── listing still surfaces the leftovers with loadError ──
const rows = (await list(null, {})).value
const ghostRow = rows.find((r) => r.slug === 'ghost')
const brokenRow = rows.find((r) => r.slug === 'broken-pack')
const healthyRow = rows.find((r) => r.slug === 'healthy')
check(!!ghostRow && !!ghostRow.loadError, 'list: ghost row has loadError')
check(!!brokenRow && !!brokenRow.loadError, 'list: broken-pack row has loadError')
check(!!healthyRow && !healthyRow.loadError, 'list: healthy row loads')

// ── plugins:get reports loadError instead of 'Plugin not found' ──
const getGhost = await get(null, { pluginId: 'plugin:ghost' })
check(getGhost.ok === true && getGhost.value.loadError === 'plugin.json missing', 'get: ghost → honest loadError')
const getBroken = await get(null, { pluginId: 'broken-pack' })
check(getBroken.ok === true && typeof getBroken.value.loadError === 'string', 'get: broken → honest loadError')
const getAbsent = await get(null, { pluginId: 'nope' })
check(getAbsent.ok === false && getAbsent.message === 'Plugin not found', 'get: absent slug still fails')

// ── plugins:remove deletes leftovers, tombstones, returns {removed:true} ──
const rmGhost = await remove(null, { pluginId: 'plugin:ghost' })
check(rmGhost.ok === true && rmGhost.value.removed === true, 'remove: ghost leftover → {removed:true}')
check(!existsSync(ghostDir), 'remove: ghost dir GONE')
const tombstones = JSON.parse(readFileSync(join(root, 'uninstalled.json'), 'utf-8'))
check(tombstones.includes('ghost'), 'remove: ghost tombstoned')

const rmBroken = await remove(null, { pluginId: 'broken-pack' })
check(rmBroken.ok === true && rmBroken.value.removed === true, 'remove: invalid manifest → {removed:true}')
check(!existsSync(brokenDir), 'remove: broken dir GONE')

const rmHealthy = await remove(null, { pluginId: 'healthy' })
check(rmHealthy.ok === true && rmHealthy.value.removed === true, 'remove: healthy pack unchanged behaviour')
check(!existsSync(healthyDir), 'remove: healthy dir GONE')

// ── genuinely absent → still a failure, and nothing created ──
const rmAbsent = await remove(null, { pluginId: 'nope' })
check(rmAbsent.ok === false && rmAbsent.message === 'Plugin not found', 'remove: absent slug → failure')
check(!existsSync(join(root, 'nope')), 'remove: absent slug creates nothing')

// ── path traversal rejected (safe-slug + resolveUnder jail) ──
const outside = join(dataRoot, 'evil')
mkdirSync(outside, { recursive: true })
for (const bad of ['../evil', 'plugin:../evil', 'plugin:../escape', 'Bad_Slug']) {
  const res = await remove(null, { pluginId: bad })
  check(res.ok === false, `remove: rejected unsafe slug ${bad}`)
}
check(existsSync(outside), 'remove: rejected slug left the outside dir untouched')

// ── direct adapter check: removablePluginSlug is the gate ──
check(removablePluginSlug(dataRoot, 'nope') === null, 'removablePluginSlug: absent → null')
check(listPlugins(dataRoot).length === 0, 'all fixtures removed; root clean')

rmSync(dataRoot, { recursive: true, force: true })
rmSync(stubDir, { recursive: true, force: true })

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
