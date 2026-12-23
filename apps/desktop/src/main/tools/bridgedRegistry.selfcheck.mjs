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
 * #177（用户删掉主动消息 proactive）：`proactive` 这个第四组**不再注册**，也不在
 * 本门的断言里。boot 路径不再调 `registerProactiveTools()`，`proactiveTick`
 * host service 也离开了 allowlist —— 两者都在下面用**源码级**断言反向钉住，免得
 * 功能悄悄长回来。剩下的三组（skill / plugin / artifactImport）仍必须齐全。
 *
 * Imports the REAL skillTools / pluginTools / registry / bridgePolicy via Node
 * typeless ESM with the extensionless ./ ../ resolve hook (same as
 * bridgePolicy.selfcheck.mjs). pluginTools value-imports
 * notifyProvidersChanged / notifyPluginsChanged only inside tool fn bodies —
 * never at module top — so those two IPC modules are stubbed to keep electron
 * and the heavy IPC chain off the plain-node import path.
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  // a. Register the THREE static host groups from the production boot path
  //    (index.ts: registerSkillTools / registerPluginTools /
  //    registerArtifactImportTools). #177: registerProactiveTools() is gone —
  //    the proactive feature was deleted, so the harness must not call it and
  //    the group is not asserted here.
  registerSkillTools()
  registerPluginTools()
  registerArtifactImportTools()

  const bridged = allBridgedRegistryNames(tmp)
  const groups = {
    skill: SKILL_TOOL_NAMES,
    plugin: PLUGIN_TOOL_NAMES,
    artifactImport: ARTIFACT_IMPORT_TOOL_NAMES,
  }

  // b. Every name of all three groups is bridged (containment, not equality:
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
    `the three groups are non-empty (${Object.entries(groups)
      .map(([k, v]) => `${k}=${v.length}`)
      .join(' ')})`,
    Object.values(groups).every((names) => names.length > 0),
  )
  // #177: the deleted proactive tool must not be bridged either — nobody
  // registers it at boot, so no `proactive.*` name can appear.
  check(
    'the deleted proactive tool is not in the bridged set',
    !bridged.some((n) => n.startsWith('proactive.')),
    bridged.filter((n) => n.startsWith('proactive.')).join(','),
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
  check('assertBridgedRegistryComplete passes for the three registered groups (empty dataRoot)', postErr === '')

  // f. Negative last: a family declaration whose name has NO registry def must
  //    make the assert throw and name the missing tool. This proves the assert
  //    covers the declaration-driven half of the bridged set, not only the
  //    registry half. #117: file/browser are host-core tools now, so use the
  //    active `web` family capability from familyTools.FAMILY_ORDER.
  const packDir = join(tmpWithFamily, 'agent', 'plugins', 'web')
  mkdirSync(packDir, { recursive: true })
  writeFileSync(
    join(packDir, 'plugin.json'),
    JSON.stringify({ id: 'web', name: 'web', version: '1.0.0', api: 2, bricks: ['i18n', 'tools'], capabilities: { web: true } }),
  )
  writeFileSync(
    join(packDir, 'tools.json'),
    JSON.stringify({
      tools: [
        {
          name: 'web.unregisteredProbe',
          description: 'declared but not registered in this process',
          kind: 'desktop',
          target: 'web.unregisteredProbe',
          parameters: { type: 'object', properties: {} },
          risk: 'network',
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
    'assertBridgedRegistryComplete throws for a declared family name with no def (names web.unregisteredProbe)',
    /web\.unregisteredProbe/.test(familyErr),
  )

  // ── g. #177 source contract: proactive is UNHOOKED, not just unregistered ──
  //
  // The registry half above only proves this process did not register the tool.
  // These scans prove the PRODUCTION wiring stays unhooked: boot must not call
  // registerProactiveTools(), the host must not provide `proactiveTick`, and
  // that name must stay off HOST_SERVICE_ALLOWLIST. Without this block the
  // feature could come back at boot while this selfcheck stayed green.
  {
    const mainSrc = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
    const hostBridgeSrc = readFileSync(new URL('../plugins/hostBridge.ts', import.meta.url), 'utf8')
    const pluginRuntimeSrc = readFileSync(new URL('../pluginRuntime.ts', import.meta.url), 'utf8')
    // Strip comments before scanning so the explanatory prose that names the
    // removed service cannot green/red the gate by itself.
    const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    const mainCode = strip(mainSrc)
    const hostBridgeCode = strip(hostBridgeSrc)
    const runtimeCode = strip(pluginRuntimeSrc)

    check(
      'index.ts (boot) does not call registerProactiveTools()',
      !/registerProactiveTools\s*\(/.test(mainCode),
      'boot still registers the proactive tool',
    )
    check(
      'index.ts (boot) does not even import the proactive tool module',
      !/from '\.\/agent\/proactive\/tool'/.test(mainCode),
      'boot still imports agent/proactive/tool',
    )
    const allowlistLine = /const HOST_SERVICE_ALLOWLIST = \[([^\]]*)\]/.exec(hostBridgeCode)
    check(
      'HOST_SERVICE_ALLOWLIST no longer lists proactiveTick',
      !!allowlistLine && !/'proactiveTick'/.test(allowlistLine[1]),
      allowlistLine ? allowlistLine[1] : 'allowlist line not found',
    )
    check(
      'pluginRuntime.ts does not provideHostService(proactiveTick)',
      !/provideHostService\(\s*'proactiveTick'/.test(runtimeCode),
      'a proactiveTick host service is still provided',
    )
    check(
      'pluginRuntime.ts does not import the proactive tick/deliver/webTools modules',
      !/import\(['"]\.\/agent\/proactive\//.test(runtimeCode),
      'pluginRuntime still imports agent/proactive/**',
    )
  }
} finally {
  rmSync(tmp, { recursive: true, force: true })
  rmSync(tmpWithFamily, { recursive: true, force: true })
}

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
