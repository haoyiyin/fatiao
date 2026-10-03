#!/usr/bin/env node
/**
 * bridgedRegistry selfcheck — run:
 *   node apps/desktop/src/main/tools/bridgedRegistry.selfcheck.mjs
 *
 * Locks the bridge↔registry contract: every name bridgePolicy bridges
 * (allBridgedRegistryNames → the static STAGE1_FREE_TOOLS six) must resolve via
 * the shared tool registry getTool(). Catches the f91c405 regression where the
 * static host tools left the production boot path entirely.
 *
 * Imports the REAL skillTools / pluginTools / registry / bridgePolicy via Node
 * typeless ESM with the extensionless ./ ../ resolve hook (same as
 * bridgePolicy.selfcheck.mjs). pluginTools value-imports
 * notifyProvidersChanged / notifyPluginsChanged only inside tool fn bodies —
 * never at module top — so those two IPC modules are stubbed to keep electron
 * and the heavy IPC chain off the plain-node import path.
 */
import { registerHooks } from 'node:module'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// Stub the two IPC modules pluginTools.ts imports for value (used only inside
// tool fn bodies, which the selfcheck never invokes). No electron is loaded.
const STUBS = {
  '../agent/modelAuthIpc': 'export const notifyProvidersChanged = () => {};',
  '../pluginsIpc': 'export const notifyPluginsChanged = () => {};',
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (Object.prototype.hasOwnProperty.call(STUBS, specifier)) {
      return { url: 'virtual://stub/' + encodeURIComponent(specifier), shortCircuit: true }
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

const { registerSkillTools, SKILL_TOOL_NAMES } = await import('./skillTools.ts')
const { registerPluginTools, PLUGIN_TOOL_NAMES } = await import('./pluginTools.ts')
const { registerArtifactImportTools, ARTIFACT_IMPORT_TOOL_NAMES } = await import('./artifactImportTools.ts')
// Importing deckTools.ts registers the deck.* ToolDefs (side effect), so the
// registry-completeness assertions below can see them.
const { DECK_TOOL_NAMES } = await import('./deckTools.ts')
const { getTool, unregister } = await import('./registry.ts')
const { STAGE1_FREE_TOOLS, assertBridgedRegistryComplete } = await import('../agent/bridgePolicy.ts')

// Empty temp dataRoot → no enabled owner packs → family set empty → the bridged
// set collapses to the static six. Passed explicitly so the module-level
// FATIAO_DATA_ROOT never leaks in.
const tmp = mkdtempSync(join(tmpdir(), 'fatiao-bridged-registry-'))

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

// a. STAGE1_FREE_TOOLS ≡ union(SKILL_TOOL_NAMES, PLUGIN_TOOL_NAMES, ARTIFACT_IMPORT_TOOL_NAMES), both ways.
const staticSet = new Set(STAGE1_FREE_TOOLS)
const regSet = new Set([...SKILL_TOOL_NAMES, ...PLUGIN_TOOL_NAMES, ...ARTIFACT_IMPORT_TOOL_NAMES, ...DECK_TOOL_NAMES])
const onlyStatic = STAGE1_FREE_TOOLS.filter((n) => !regSet.has(n))
const onlyReg = [...regSet].filter((n) => !staticSet.has(n))
check(
  `STAGE1_FREE_TOOLS has ${7 + DECK_TOOL_NAMES.length} static host tools (7 skill/plugin/artifact + ${DECK_TOOL_NAMES.length} deck.*)`,
  STAGE1_FREE_TOOLS.length === 7 + DECK_TOOL_NAMES.length,
)
check(
  'every STAGE1_FREE_TOOLS name is a registered skill/plugin tool (missing: ' + onlyStatic.join(', ') + ')',
  onlyStatic.length === 0,
)
check(
  'every skill/plugin tool is in STAGE1_FREE_TOOLS (extra: ' + onlyReg.join(', ') + ')',
  onlyReg.length === 0,
)

// b. Assert throws BEFORE registration — msg must surface skill.list.
let preErr = ''
try {
  assertBridgedRegistryComplete(tmp)
} catch (e) {
  preErr = e instanceof Error ? e.message : String(e)
}
check('assert throws pre-registration with skill.list in message', /skill\.list/.test(preErr))

// c. After registering skill+plugin, complete assert FAILS until artifact.import registered; then passes.
registerSkillTools()
registerPluginTools()
let midErr = ''
try {
  assertBridgedRegistryComplete(tmp)
} catch (e) {
  midErr = e instanceof Error ? e.message : String(e)
}
check('assert FAILS after registerSkillTools + registerPluginTools (artifact.import missing)', /artifact\.import/.test(midErr))
registerArtifactImportTools()
let postErr = ''
try {
  assertBridgedRegistryComplete(tmp)
} catch (e) {
  postErr = e instanceof Error ? e.message : String(e)
}
check('assert passes after registerSkillTools + registerPluginTools + registerArtifactImportTools', postErr === '')

// d. Every STAGE1_FREE_TOOLS name resolves via getTool.
const missingDefs = STAGE1_FREE_TOOLS.filter((n) => !getTool(n))
check(
  'every STAGE1_FREE_TOOLS name resolves via getTool (missing: ' + missingDefs.join(', ') + ')',
  missingDefs.length === 0,
)

// e. Negative last: drop one static def, the assert must fail again.
unregister('skill.list')
let postUnregErr = ''
try {
  assertBridgedRegistryComplete(tmp)
} catch (e) {
  postUnregErr = e instanceof Error ? e.message : String(e)
}
check('assert throws after unregister(skill.list) with skill.list in message', /skill\.list/.test(postUnregErr))

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
