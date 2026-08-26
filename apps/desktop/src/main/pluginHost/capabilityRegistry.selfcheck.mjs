#!/usr/bin/env node
/**
 * pluginHost/capabilityRegistry selfcheck — run:
 *   node apps/desktop/src/main/pluginHost/capabilityRegistry.selfcheck.mjs
 *
 * Verifies capability gating semantics: an enabled plugin DECLARES the
 * capabilities it needs in plugin.json `capabilities`; feature gates read
 * whether any enabled plugin has a truthy capability. Without a dataRoot every
 * capability is open. Corrupt/missing manifests are skipped; disabled packs
 * are excluded. knowledgeWanted opens via capabilities.retrieval OR the legacy
 * `ports: ['knowledge']` alias.
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join as joinPath } from 'node:path'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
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

const { listPluginCapabilities, capabilityEnabled } = await import('./capabilityRegistry.ts')
const { knowledgeWanted } = await import('./knowledgePort.ts')
const { portEnabled } = await import('./portRegistry.ts')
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

// Author a disk pack with optional `capabilities` / `ports` and a ui brick so
// it is listable/loadable. listPluginCapabilities reads capabilities straight
// from plugin.json.
function writePack(dataRoot, slug, { capabilities, ports, disabled = false }) {
  const dir = join(dataRoot, 'agent', 'plugins', slug)
  mkdirSync(join(dir, 'ui'), { recursive: true })
  const manifest = {
    id: slug,
    name: slug,
    version: '1.0.0',
    api: 2,
    bricks: ['ui'],
  }
  if (capabilities) manifest.capabilities = capabilities
  if (ports) manifest.ports = ports
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2))
  writeFileSync(join(dir, 'ui', 'client.js'), ANCHOR_CLIENT)
  if (disabled) setPluginDisabledKey(dataRoot, slug, true)
}

const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-capregistry-'))
try {
  // retpack (retrieval), noretpack (artifacts only), dualctx (retrieval +
  // sessionContext), noport (no capabilities), dretpack (retrieval but
  // disabled), corrupt (bad manifest, must be skipped).
  writePack(dataRoot, 'retpack', { capabilities: { retrieval: true } })
  writePack(dataRoot, 'noretpack', { capabilities: { artifacts: true } })
  writePack(dataRoot, 'dualctx', { capabilities: { retrieval: true, sessionContext: true } })
  writePack(dataRoot, 'noport', {})
  writePack(dataRoot, 'dretpack', { capabilities: { retrieval: true }, disabled: true })

  const corruptDir = join(dataRoot, 'agent', 'plugins', 'corrupt')
  mkdirSync(corruptDir, { recursive: true })
  writeFileSync(join(corruptDir, 'plugin.json'), '{ this is not valid json')

  // ── listPluginCapabilities: enabled + has capabilities only ──
  const caps = listPluginCapabilities(dataRoot)
  const bySlug = new Map(caps.map((c) => [c.slug, c.capabilities]))
  check('listPluginCapabilities returns capability-bearing enabled packs only', caps.length === 3)
  check('listPluginCapabilities includes retpack retrieval:true', bySlug.get('retpack')?.retrieval === true)
  check('listPluginCapabilities dualctx union retrieval+sessionContext',
    bySlug.get('dualctx')?.retrieval === true && bySlug.get('dualctx')?.sessionContext === true)
  check('listPluginCapabilities noretpack artifacts true, retrieval undefined',
    bySlug.get('noretpack')?.artifacts === true && bySlug.get('noretpack')?.retrieval === undefined)
  check('listPluginCapabilities omits disabled dretpack', !bySlug.has('dretpack'))
  check('listPluginCapabilities omits noport (no capabilities)', !bySlug.has('noport'))

  // ── capabilityEnabled: no dataRoot → every capability open ──
  check('capabilityEnabled(undefined) retrieval true', capabilityEnabled(undefined, 'retrieval') === true)
  check('capabilityEnabled(undefined) artifacts true', capabilityEnabled(undefined, 'artifacts') === true)

  // ── capabilityEnabled with dataRoot ──
  check('capabilityEnabled retrieval true', capabilityEnabled(dataRoot, 'retrieval') === true)
  check('capabilityEnabled sessionContext true', capabilityEnabled(dataRoot, 'sessionContext') === true)
  check('capabilityEnabled artifacts true', capabilityEnabled(dataRoot, 'artifacts') === true)
  check('capabilityEnabled approval false (none declared)', capabilityEnabled(dataRoot, 'approval') === false)
  check('capabilityEnabled memory false (none declared)', capabilityEnabled(dataRoot, 'memory') === false)

  // ── object-typed caps: presence-check ──
  writePack(dataRoot, 'approvalpack', { capabilities: { approval: { stage: 1 } } })
  check('capabilityEnabled approval true after approval present', capabilityEnabled(dataRoot, 'approval') === true)
  writePack(dataRoot, 'mempack', { capabilities: { memory: { write: true } } })
  check('capabilityEnabled memory true after memory present', capabilityEnabled(dataRoot, 'memory') === true)

  // ── corrupt manifest dir present → listPluginCapabilities does not crash ──
  let crashed = false
  let resultWithCorrupt = []
  try {
    resultWithCorrupt = listPluginCapabilities(dataRoot)
  } catch {
    crashed = true
  }
  check('listPluginCapabilities no throw with corrupt manifest dir present', !crashed)
  check('listPluginCapabilities excludes corrupt pack', !resultWithCorrupt.some((r) => r.slug === 'corrupt'))
  check('listPlugins surfaces corrupt pack with loadError (B1)', (() => {
    const rows = listPlugins(dataRoot)
    const row = rows.find((r) => r.slug === 'corrupt')
    return !!row && row.enabled === false && typeof row.loadError === 'string' && row.loadError.length > 0
  })())

  // ── retrieval-from-capabilities opens knowledge gate (no ports) ──
  const drRet = mkdtempSync(join(tmpdir(), 'fatiao-capregistry-ret-'))
  try {
    writePack(drRet, 'retpack', { capabilities: { retrieval: true } })
    check('retrieval-only: capabilityEnabled retrieval true', capabilityEnabled(drRet, 'retrieval') === true)
    check('retrieval-only: knowledgeWanted true (capabilities.retrieval)', knowledgeWanted(drRet) === true)
    check('retrieval-only: portEnabled knowledge false (no port)', portEnabled(drRet, 'knowledge') === false)
  } finally {
    rmSync(drRet, { recursive: true, force: true })
  }

  // ── knowledge-from-ports opens gate (legacy alias, no capabilities) ──
  const drPort = mkdtempSync(join(tmpdir(), 'fatiao-capregistry-port-'))
  try {
    writePack(drPort, 'kbpack', { ports: ['knowledge'] })
    check('port-only: portEnabled knowledge true', portEnabled(drPort, 'knowledge') === true)
    check('port-only: knowledgeWanted true (legacy port alias)', knowledgeWanted(drPort) === true)
    check('port-only: capabilityEnabled retrieval false (no capabilities)', capabilityEnabled(drPort, 'retrieval') === false)
  } finally {
    rmSync(drPort, { recursive: true, force: true })
  }

  // ── model-from-ports opens gate (legacy alias; customModelsAllowed = portEnabled('model')) ──
  const drModel = mkdtempSync(join(tmpdir(), 'fatiao-capregistry-model-'))
  try {
    writePack(drModel, 'modelspack', { ports: ['model'] })
    check('model-port-only: portEnabled model true', portEnabled(drModel, 'model') === true)
    check('model-port-only: capabilityEnabled retrieval false (no capabilities)', capabilityEnabled(drModel, 'retrieval') === false)
  } finally {
    rmSync(drModel, { recursive: true, force: true })
  }

  // ── disabled retrieval closes the gate ──
  const drDis = mkdtempSync(join(tmpdir(), 'fatiao-capregistry-dis-'))
  try {
    writePack(drDis, 'retpack', { capabilities: { retrieval: true } })
    check('retrieval-only enabled: knowledgeWanted true', knowledgeWanted(drDis) === true)
    setPluginDisabledKey(drDis, 'retpack', true)
    check('retrieval-only disabled: knowledgeWanted false', knowledgeWanted(drDis) === false)
  } finally {
    rmSync(drDis, { recursive: true, force: true })
  }

  // ── `prompt` capability gating (capabilities.prompt slot declarer) ──
  const drPrompt = mkdtempSync(join(tmpdir(), 'fatiao-capregistry-prompt-'))
  try {
    writePack(drPrompt, 'promptpack', { capabilities: { prompt: true } })
    check('prompt-cap: capabilityEnabled prompt true (declared)', capabilityEnabled(drPrompt, 'prompt') === true)
    setPluginDisabledKey(drPrompt, 'promptpack', true)
    check('prompt-cap: capabilityEnabled prompt false after disable', capabilityEnabled(drPrompt, 'prompt') === false)
    check('prompt-cap: capabilityEnabled(undefined) prompt true (no dataRoot)', capabilityEnabled(undefined, 'prompt') === true)
  } finally {
    rmSync(drPrompt, { recursive: true, force: true })
  }
  // no declarer → false in a dataRoot that otherwise has packs (none declare prompt)
  check('prompt-cap: capabilityEnabled prompt false (no declarer)', capabilityEnabled(dataRoot, 'prompt') === false)
} finally {
  rmSync(dataRoot, { recursive: true, force: true })
}

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
