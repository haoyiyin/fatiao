#!/usr/bin/env node
/**
 * pluginHost/portRegistry selfcheck — run:
 *   node apps/desktop/src/main/pluginHost/portRegistry.selfcheck.mjs
 *
 * Verifies runtime port gating semantics: an enabled plugin DECLARES the
 * runtime ports it opens in plugin.json `ports`; privileged backends
 * (knowledge, model) gate on whether any enabled plugin declared their port.
 * Without a dataRoot every port is open.
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join as joinPath } from 'node:path'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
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

const { listPluginPorts, portEnabled } = await import('./portRegistry.ts')
const { factoryNavEnabled } = await import('./navPort.ts')
const { knowledgeWanted } = await import('./knowledgePort.ts')
const { customModelsAllowed } = await import('./modelPort.ts')
const { listPlugins, setPluginDisabledKey } = await import('../pluginsStore.ts')

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

const ANCHOR_CLIENT = `return (ctx) => {
  ctx.slots.register(
    { name: 'conversation.input.dock', id: 'anchor' },
    () => null,
  )
}
`

// Author a disk pack with an explicit `ports` declaration and a ui brick so it
// is listable/loadable. listPluginPorts reads ports straight from plugin.json.
function writePack(dataRoot, slug, { ports, capabilities, disabled = false }) {
  const dir = join(dataRoot, 'agent', 'plugins', slug)
  mkdirSync(join(dir, 'ui'), { recursive: true })
  const manifest = {
    id: slug,
    name: slug,
    version: '1.0.0',
    api: 2,
    bricks: ['ui'],
  }
  if (ports) manifest.ports = ports
  if (capabilities) manifest.capabilities = capabilities
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2))
  writeFileSync(join(dir, 'ui', 'client.js'), ANCHOR_CLIENT)
  if (disabled) setPluginDisabledKey(dataRoot, slug, true)
}

const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-portregistry-'))
try {
  // Full set: kbpack (knowledge), mpack (model), dual (both), noport (none),
  // dpack (knowledge but disabled), corrupt (bad manifest, must be skipped).
  writePack(dataRoot, 'kbpack', { ports: ['knowledge'] })
  writePack(dataRoot, 'mpack', { ports: ['model'] })
  writePack(dataRoot, 'dual', { ports: ['knowledge', 'model'] })
  writePack(dataRoot, 'noport', { ports: null })
  writePack(dataRoot, 'dpack', { ports: ['knowledge'], disabled: true })

  const corruptDir = join(dataRoot, 'agent', 'plugins', 'corrupt')
  mkdirSync(corruptDir, { recursive: true })
  writeFileSync(join(corruptDir, 'plugin.json'), '{ this is not valid json')

  // ── listPluginPorts: enabled rows only, ports present, disabled omitted ──
  const rows = listPluginPorts(dataRoot)
  const bySlug = new Map(rows.map((r) => [r.slug, r.ports]))
  check('listPluginPorts returns enabled port-bearing packs only', rows.length === 3)
  check('listPluginPorts kbpack has knowledge', JSON.stringify(bySlug.get('kbpack')) === JSON.stringify(['knowledge']))
  check('listPluginPorts mpack has model', JSON.stringify(bySlug.get('mpack')) === JSON.stringify(['model']))
  check('listPluginPorts dual has both', JSON.stringify(bySlug.get('dual')) === JSON.stringify(['knowledge', 'model']))
  check('listPluginPorts omits noport (no ports)', !bySlug.has('noport'))
  check('listPluginPorts omits disabled dpack', !bySlug.has('dpack'))
  check('listPluginPorts union is knowledge+model',
    new Set(rows.flatMap((r) => r.ports)).size === 2 &&
    rows.flatMap((r) => r.ports).includes('knowledge') &&
    rows.flatMap((r) => r.ports).includes('model'))

  // ── portEnabled: no dataRoot → every port open ──
  check('portEnabled(undefined) knowledge true', portEnabled(undefined, 'knowledge') === true)
  check('portEnabled(undefined) model true', portEnabled(undefined, 'model') === true)

  // ── portEnabled with kbpack+dual enabled ──
  check('portEnabled knowledge true (kbpack+dual enabled)', portEnabled(dataRoot, 'knowledge') === true)
  check('portEnabled model true (mpack+dual enabled)', portEnabled(dataRoot, 'model') === true)

  // ── knowledgeWanted / customModelsAllowed track portEnabled ──
  check('knowledgeWanted === portEnabled knowledge', knowledgeWanted(dataRoot) === portEnabled(dataRoot, 'knowledge'))
  check('customModelsAllowed === portEnabled model', customModelsAllowed(dataRoot) === portEnabled(dataRoot, 'model'))

  // ── corrupt manifest dir present → listPluginPorts does not crash ──
  let crashed = false
  let resultWithCorrupt = []
  try {
    resultWithCorrupt = listPluginPorts(dataRoot)
  } catch {
    crashed = true
  }
  check('listPluginPorts no throw with corrupt manifest dir present', !crashed)
  check('listPluginPorts excludes corrupt pack', !resultWithCorrupt.some((r) => r.slug === 'corrupt'))
  check('listPlugins excludes corrupt pack', !listPlugins(dataRoot).some((r) => r.slug === 'corrupt'))

  // ── kbpack lifecycle: enabled → knowledge open; disabled → closed ──
  const drKb = mkdtempSync(join(tmpdir(), 'fatiao-portregistry-kbpack-'))
  try {
    writePack(drKb, 'kbpack', { ports: ['knowledge'] })
    check('kbpack-only: portEnabled knowledge true', portEnabled(drKb, 'knowledge') === true)
    check('kbpack-only: knowledgeWanted true', knowledgeWanted(drKb) === true)
    setPluginDisabledKey(drKb, 'kbpack', true)
    check('kbpack-only: portEnabled knowledge false after disable', portEnabled(drKb, 'knowledge') === false)
    check('kbpack-only: knowledgeWanted false after disable (matches portEnabled)', knowledgeWanted(drKb) === false)
    setPluginDisabledKey(drKb, 'kbpack', false)
    check('kbpack-only: knowledgeWanted true after re-enable', knowledgeWanted(drKb) === true)
  } finally {
    rmSync(drKb, { recursive: true, force: true })
  }

  // ── "only mpack" scenario → knowledge closed, model open ──
  const dr2 = mkdtempSync(join(tmpdir(), 'fatiao-portregistry-mpack-'))
  try {
    writePack(dr2, 'mpack', { ports: ['model'] })
    check('only-mpack: portEnabled knowledge false', portEnabled(dr2, 'knowledge') === false)
    check('only-mpack: portEnabled model true', portEnabled(dr2, 'model') === true)
    check('only-mpack: knowledgeWanted false', knowledgeWanted(dr2) === false)
    check('only-mpack: customModelsAllowed true', customModelsAllowed(dr2) === true)
  } finally {
    rmSync(dr2, { recursive: true, force: true })
  }

  // ── alias: capabilities.retrieval opens knowledgeWanted (legacy port alias) ──
  const drAlias = mkdtempSync(join(tmpdir(), 'fatiao-portregistry-alias-'))
  try {
    writePack(drAlias, 'retcap', { capabilities: { retrieval: true } }) // no ports
    check('alias: capabilities.retrieval (no ports) → knowledgeWanted true',
      knowledgeWanted(drAlias) === true)
    check('alias: capabilities.retrieval (no ports) → portEnabled knowledge false',
      portEnabled(drAlias, 'knowledge') === false)
    setPluginDisabledKey(drAlias, 'retcap', true)
    check('alias: disabled capabilities.retrieval → knowledgeWanted false',
      knowledgeWanted(drAlias) === false)
  } finally {
    rmSync(drAlias, { recursive: true, force: true })
  }

  // ── navPort: factoryNavEnabled gated by the knowledge runtime port ──
  const drNav = mkdtempSync(join(tmpdir(), 'fatiao-portregistry-nav-'))
  try {
    writePack(drNav, 'kbpack', { ports: ['knowledge'] })
    check('navPort: factoryNavEnabled knowledge true (kb pack enabled)', factoryNavEnabled(drNav, 'knowledge') === true)
    setPluginDisabledKey(drNav, 'kbpack', true)
    check('navPort: factoryNavEnabled knowledge false after disable', factoryNavEnabled(drNav, 'knowledge') === false)
  } finally {
    rmSync(drNav, { recursive: true, force: true })
  }
  // model-port only → knowledge nav closed (portEnabled model, not knowledge)
  const drNavModel = mkdtempSync(join(tmpdir(), 'fatiao-portregistry-navmodel-'))
  try {
    writePack(drNavModel, 'mpack', { ports: ['model'] })
    check('navPort: factoryNavEnabled knowledge false (model-port only)', factoryNavEnabled(drNavModel, 'knowledge') === false)
  } finally {
    rmSync(drNavModel, { recursive: true, force: true })
  }
} finally {
  rmSync(dataRoot, { recursive: true, force: true })
}

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
