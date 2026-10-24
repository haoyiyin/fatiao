#!/usr/bin/env node
/**
 * bridgedRegistry selfcheck — run:
 *   node apps/desktop/src/main/tools/bridgedRegistry.selfcheck.mjs
 *
 * Locks the bridge↔registry contract: `allBridgedRegistryNames` is derived from
 * the shared registry (plus family declarations read off the dataRoot), so every
 * bridged name must resolve via getTool(). Catches the f91c405 regression where
 * host tools left the production boot path entirely.
 *
 * 历史（用户决定，2026-10-24）：agent 侧「免批白名单」（STAGE1/2/3）已删，所以
 * 本门不再做「STAGE1_FREE_TOOLS ≡ union(SKILL/PLUGIN/ARTIFACT_IMPORT_TOOL_NAMES)」
 * 的双向相等 —— 那套名单已不存在，且注册来源也不只这四组（knowledge、plugin
 * 实例工具、family 声明）。现在钉的是：四组静态宿主工具**都**出现在 bridged 集合里、
 * 硬拒绝名单里的名字**不**出现、`assertBridgedRegistryComplete` 对空 dataRoot 不抛，
 * 且它真的会为「声明了却没有 def」的 family 名字报错（负向对照）。
 *
 * Imports the REAL skillTools / pluginTools / registry / bridgePolicy via Node
 * typeless ESM with the extensionless ./ ../ resolve hook (same as
 * bridgePolicy.selfcheck.mjs). pluginTools value-imports
 * notifyProvidersChanged / notifyPluginsChanged only inside tool fn bodies —
 * never at module top — so those two IPC modules are stubbed to keep electron
 * and the heavy IPC chain off the plain-node import path.
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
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
const { registerProactiveTools, PROACTIVE_TOOL_NAMES } = await import('../agent/proactive/tool.ts')
const { listToolDefs } = await import('./registry.ts')
const { allBridgedRegistryNames, assertBridgedRegistryComplete } = await import('../agent/bridgePolicy.ts')

// Empty temp dataRoot → no enabled owner packs → family set empty. Passed
// explicitly so the module-level FATIAO_DATA_ROOT never leaks in.
const tmp = mkdtempSync(join(tmpdir(), 'fatiao-bridged-registry-'))
const tmpWithFamily = mkdtempSync(join(tmpdir(), 'fatiao-bridged-registry-family-'))

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

try {
  // a. Register the four static host groups from the production boot path
  //    (index.ts: registerSkillTools / registerPluginTools /
  //    registerArtifactImportTools / registerProactiveTools).
  registerSkillTools()
  registerPluginTools()
  registerArtifactImportTools()
  registerProactiveTools()

  const bridged = allBridgedRegistryNames(tmp)
  const groups = {
    skill: SKILL_TOOL_NAMES,
    plugin: PLUGIN_TOOL_NAMES,
    artifactImport: ARTIFACT_IMPORT_TOOL_NAMES,
    proactive: PROACTIVE_TOOL_NAMES,
  }

  // b. Every name of all four groups is bridged (containment, not equality:
  //    other registration sources — knowledge tools, plugin instance tools —
  //    legitimately show up in the same set).
  for (const [label, names] of Object.entries(groups)) {
    const missing = names.filter((n) => !bridged.includes(n))
    check(
      `allBridgedRegistryNames carries all ${label} tool names (${names.length}; missing: ${missing.join(', ') || 'none'})`,
      names.length > 0 && missing.length === 0,
    )
  }
  check(
    `the four groups are non-empty (${Object.entries(groups)
      .map(([k, v]) => `${k}=${v.length}`)
      .join(' ')})`,
    Object.values(groups).every((names) => names.length > 0),
  )

  // c. Hard deny names never bridge, even though they can live in the registry.
  check('allBridgedRegistryNames excludes process.kill', !bridged.includes('process.kill'))

  // d. Every bridged name resolves via getTool — the contract the boot assert guards.
  const defs = new Set(listToolDefs().map((d) => d.name))
  const missingDefs = bridged.filter((n) => !defs.has(n))
  check(
    'every bridged registry name resolves via getTool (missing: ' + (missingDefs.join(', ') || 'none') + ')',
    missingDefs.length === 0,
  )

  // e. With an empty dataRoot the boot assert must not throw: the registered
  //    groups are complete and no family is declared.
  let postErr = ''
  try {
    assertBridgedRegistryComplete(tmp)
  } catch (e) {
    postErr = e instanceof Error ? e.message : String(e)
  }
  check('assertBridgedRegistryComplete passes for the four registered groups (empty dataRoot)', postErr === '')

  // f. Negative last: a family declaration whose name has NO registry def must
  //    make the assert throw and name the missing tool. This proves the assert
  //    covers the declaration-driven half of the bridged set, not only the
  //    registry half.
  const packDir = join(tmpWithFamily, 'agent', 'plugins', 'file')
  mkdirSync(packDir, { recursive: true })
  writeFileSync(
    join(packDir, 'plugin.json'),
    JSON.stringify({ id: 'file', name: 'file', version: '1.0.0', api: 2, bricks: ['i18n', 'tools'], capabilities: { file: true } }),
  )
  writeFileSync(
    join(packDir, 'tools.json'),
    JSON.stringify({
      tools: [
        {
          name: 'file.search',
          description: 'declared but not registered in this process',
          kind: 'desktop',
          target: 'file.search',
          parameters: { type: 'object', properties: {} },
          risk: 'none',
        },
      ],
    }),
  )
  let familyErr = ''
  try {
    assertBridgedRegistryComplete(tmpWithFamily)
  } catch (e) {
    familyErr = e instanceof Error ? e.message : String(e)
  }
  check(
    'assertBridgedRegistryComplete throws for a declared family name with no def (names file.search)',
    /file\.search/.test(familyErr),
  )
} finally {
  rmSync(tmp, { recursive: true, force: true })
  rmSync(tmpWithFamily, { recursive: true, force: true })
}

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
