#!/usr/bin/env node
/**
 * pluginHost/registry selfcheck — run:
 *   node apps/desktop/src/main/pluginHost/registry.selfcheck.mjs
 *
 * Factory branches are gone: fatiao-* are plain disk packs tagged kind:'factory'
 * by the registry. Ports read disk presence directly.
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join as joinPath } from 'node:path'
import { mkdtempSync, rmSync, readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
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
  listAllPlugins,
  getAnyPlugin,
  getAnyPluginDetail,
  setAnyPluginEnabled,
  removeAnyPlugin,
  pushDisposer,
  runDispose,
  startPluginHost,
  stopPluginHost,
  isPluginHostStarted,
} = await import('./registry.ts')

const { listPlugins } = await import('../pluginsStore.ts')
const { knowledgeWanted } = await import('./knowledgePort.ts')

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

// Real seed content for fatiao-knowledge (dotted manifest id, ui brick).
// capabilities.knowledge is the declarative gating signal for the knowledge backend.
const KNOWLEDGE_MANIFEST = {
  id: 'fatiao.knowledge',
  name: '知识库',
  version: '1.0.0',
  api: 2,
  bricks: ['ui'],
  capabilities: { knowledge: true },
}
const ANCHOR_CLIENT = `return (ctx) => {
  // Anchor only — keeps the pack loadable (validator requires ≥1 register).
  ctx.slots.register(
    { name: 'conversation.input.dock', id: 'anchor' },
    () => null,
  )
}
`

const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-registry-'))
try {
  const kDir = join(dataRoot, 'agent', 'plugins', 'fatiao-knowledge')
  mkdirSync(join(kDir, 'ui'), { recursive: true })
  writeFileSync(join(kDir, 'plugin.json'), JSON.stringify(KNOWLEDGE_MANIFEST, null, 2))
  writeFileSync(join(kDir, 'ui', 'client.js'), ANCHOR_CLIENT)

  const wDir = join(dataRoot, 'agent', 'plugins', 'weather')
  mkdirSync(join(wDir, 'ui'), { recursive: true })
  writeFileSync(
    join(wDir, 'plugin.json'),
    JSON.stringify({ id: 'weather', name: 'Weather', version: '1.0.0', api: 2, bricks: ['ui'] }, null, 2),
  )
  writeFileSync(join(wDir, 'ui', 'client.js'), ANCHOR_CLIENT)

  const listed = listAllPlugins(dataRoot)
  const factoryRow = listed.find((r) => r.slug === 'fatiao-knowledge')
  const userRow = listed.find((r) => r.slug === 'weather')
  check('fatiao-knowledge tagged kind factory', factoryRow && factoryRow.kind === 'factory')
  check('weather tagged kind user', userRow && userRow.kind === 'user')
  check('listPlugins disk has both', listPlugins(dataRoot).length === 2)
  check('getAnyPlugin factory name', getAnyPlugin(dataRoot, 'fatiao-knowledge')?.name === '知识库')
  check(
    'getAnyPluginDetail kind factory',
    getAnyPluginDetail(dataRoot, 'fatiao-knowledge')?.kind === 'factory',
  )

  check('knowledgeWanted true before removal', knowledgeWanted(dataRoot) === true)

  const off = setAnyPluginEnabled(dataRoot, 'fatiao-knowledge', false)
  check('setEnabled returns disabled row', off.enabled === false && off.kind === 'factory')
  const disabledPath = join(dataRoot, 'agent', 'plugins', 'disabled.json')
  check('disabled.json exists', existsSync(disabledPath))
  const keys = JSON.parse(readFileSync(disabledPath, 'utf-8'))
  check('disabled.json has fatiao-knowledge', Array.isArray(keys) && keys.includes('fatiao-knowledge'))
  check('knowledgeWanted false after disable', knowledgeWanted(dataRoot) === false)

  const on = setAnyPluginEnabled(dataRoot, 'fatiao-knowledge', true)
  check('re-enable', on.enabled === true)
  check(
    'disabled.json drops key',
    !JSON.parse(readFileSync(disabledPath, 'utf-8')).includes('fatiao-knowledge'),
  )

  let removeThrew = ''
  try {
    removeAnyPlugin(dataRoot, 'fatiao-knowledge')
  } catch (e) {
    removeThrew = e instanceof Error ? e.message : String(e)
  }
  check('removeAnyPlugin no throw', removeThrew === '')
  const tombPath = join(dataRoot, 'agent', 'plugins', 'uninstalled.json')
  check(
    'tombstone written',
    existsSync(tombPath) &&
      JSON.parse(readFileSync(tombPath, 'utf-8')).includes('fatiao-knowledge'),
  )
  check('knowledgeWanted false after removal', knowledgeWanted(dataRoot) === false)
  check('listPlugins disk only weather', listPlugins(dataRoot).length === 1)

  const order = []
  pushDisposer('x', () => order.push('a'))
  pushDisposer('x', () => order.push('b'))
  runDispose('x')
  check('dispose LIFO b then a', order.join('') === 'ba')
  runDispose('x')
  check('dispose empty is no-op', order.join('') === 'ba')

  startPluginHost(dataRoot)
  check('startPluginHost sets started', isPluginHostStarted() === true)
  const stopOrder = []
  pushDisposer('fatiao-knowledge', () => stopOrder.push('k'))
  stopPluginHost()
  check('stopPluginHost runs leftover disposers', stopOrder.join('') === 'k')
  check('stopPluginHost clears started', isPluginHostStarted() === false)
} finally {
  rmSync(dataRoot, { recursive: true, force: true })
}

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
