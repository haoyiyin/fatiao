#!/usr/bin/env node
/**
 * bridgePolicy selfcheck — run:
 *   node apps/desktop/src/main/agent/bridgePolicy.selfcheck.mjs
 *
 * Imports the REAL bridgePolicy.ts via Node typeless ESM
 * with a resolve hook mapping extensionless relative specifiers to `.ts`
 * (same mechanism as stepsGate.selfcheck.mjs). bridgePolicy pulls path+fs
 * via ../session/store and denyList; no
 * electron is loaded. familyToolNames is imported from familyTools.ts to assert
 * the declaration-driven family set directly.
 *
 * 历史（用户决定，2026-10-24）：整套 agent 侧「免批白名单」已删 ——
 * STAGE1/2/3、HOST_AGENT_TOOLS、`evaluateTool()`、按工具名的静态 risk 表都不存在了。
 * 审批只由 toolApproval.ts 按**行为**（shape 规则）判；可见性由「注册表里有没有 +
 * family 声明」决定。所以本门不再断言任何 stage 名单或 allow/deny 判定，只钉还活着的
 * 行为：
 *
 *   1. `isDeniedTool` / `isAgentBridgedTool` —— 硬拒绝名单是**唯一**的排除项；
 *   2. `allBridgedRegistryNames` —— 注册表全部名字 + family 声明，再减掉硬拒绝名单；
 *   3. family 声明路径 —— 名字来自 owner pack 的 tools.json；没有 dataRoot 就是空集
 *      （fail-closed），`riskForTool` / `toolCapability` 都跟着声明走；
 *   4. `PLUGIN_EVENT_ALLOWLIST` / `evaluatePluginEvent` —— 插件事件允许面（未删）；
 *   5. `riskForTool` —— 仅用于展示：instance 工具恒为 network，其余读 family 声明，
 *      不认识的工具是 none。
 */
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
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
  isDeniedTool,
  isAgentBridgedTool,
  allBridgedRegistryNames,
  riskForTool,
  toolCapability,
  isPluginInstanceTool,
  PLUGIN_EVENT_ALLOWLIST,
  evaluatePluginEvent,
  setBridgeDataRoot,
} = await import('./bridgePolicy.ts')
const { familyToolNames } = await import('../tools/familyTools.ts')
const { setPluginDisabledKey } = await import('../pluginsStore.ts')
const { register, unregister, listToolDefs } = await import('../tools/registry.ts')
const { registerSkillTools, SKILL_TOOL_NAMES } = await import('../tools/skillTools.ts')

import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let failed = 0

function check(cond, label) {
  if (cond) {
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label)
  }
}

// Deterministic: never let an ambient FATIAO_DATA_ROOT leak into the "no
// dataRoot" assertions below.
setBridgeDataRoot('')

// ── 1. Hard deny list = the only exclusion ──
check(isDeniedTool('process.kill') === true, 'isDeniedTool(process.kill) → true (hard deny)')
// #183: 主动消息（proactive）的功能搬进了纯插件包（resources/plugins/proactive），
// 宿主侧的 `proactive.prefs` 工具连文件一起删掉了，**没有任何人注册它**，所以 boot
// 之后它不在 registry 里 —— 可见性的真相是「注册表里有没有」，因此它不算 agent
// 可调用的工具。这条断言以前是 `=== true`（那时它是唯一控制面），现在反向钉住：
// 谁把这个名字的注册加回来就红。
check(isDeniedTool('proactive.prefs') === false, 'isDeniedTool(proactive.prefs) → false (still not on the hard deny list)')
{
  const registeredNow = listToolDefs().some((d) => d.name === 'proactive.prefs')
  const bridgedNow = allBridgedRegistryNames('').includes('proactive.prefs')
  check(
    registeredNow === false && bridgedNow === false,
    `proactive.prefs is NOT registered after the #177 unhook, so it is not an agent-bridged tool (registered=${registeredNow}, bridged=${bridgedNow})`,
  )
}
check(isAgentBridgedTool('process.kill') === false, 'isAgentBridgedTool(process.kill) → false (hard deny still bites)')
check(isAgentBridgedTool('skill.list') === true, 'isAgentBridgedTool(skill.list) → true')// IMPORTANT: `isAgentBridgedTool` only filters the hard deny list — an
// unregistered name answers true. Visibility is 「注册表里有没有」— see
// allBridgedRegistryNames — so the #177 check above asserts against the
// REGISTRY (proactive.prefs unregistered ⇒ unbridged), not against this fn.
check(
  isAgentBridgedTool('totally.made.up.tool') === true,
  'isAgentBridgedTool(totally.made.up.tool) → true (registry is the truth; this fn only filters the deny list)',
)

// ── 2. Empty registry + no dataRoot → nothing bridged ──
// Fail-closed: with no registered tools and no family declarations there is
// nothing to bridge. (Also proves no domain tool name is hardcoded in the host.)
check(allBridgedRegistryNames('').length === 0, 'allBridgedRegistryNames(\'\') is empty before any registration')
check(riskForTool('plugin.knowledge.ask') === 'network', 'riskForTool(plugin.knowledge.ask) → network (plugin instance tool)')
// #177: display-only metadata; the deleted proactive tool has no family decl and
// no static table entry, so its risk is 'none' — that is a shape fact, not a
// permission. The permission assertion lives in section 1 (registry absence).
check(riskForTool('proactive.prefs') === 'none', 'riskForTool(proactive.prefs) → none (no family declaration, no static table)')
check(riskForTool('totally.made.up.tool') === 'none', 'riskForTool(unknown name) → none')

// ── 3. Registry-driven visibility ──
// Register the real static host defs (production boot path) plus a synthetic
// `process.kill` def: the deny list must strip it even though it IS registered.
registerSkillTools()
register({
  name: 'process.kill',
  description: 'synthetic def — proves the deny list filters registered names',
  schema: null,
  fn: () => ({ ok: true }),
})

const bridgedEmptyRoot = allBridgedRegistryNames('')
const registryNames = listToolDefs().map((d) => d.name)
check(
  registryNames.includes('process.kill'),
  'the synthetic process.kill def really is in the shared registry',
)
check(
  SKILL_TOOL_NAMES.every((n) => bridgedEmptyRoot.includes(n)),
  `allBridgedRegistryNames('') carries every registered skill tool (${SKILL_TOOL_NAMES.join(', ')})`,
)
check(
  bridgedEmptyRoot.includes('process.kill') === false,
  'allBridgedRegistryNames(\'\') excludes process.kill even though it is registered',
)
check(
  bridgedEmptyRoot.length === registryNames.length - 1,
  `allBridgedRegistryNames('') = registry names minus the deny list (${bridgedEmptyRoot.length} of ${registryNames.length})`,
)

// ── 4. Plugin events (always callable by the host) ──
check(evaluatePluginEvent('tool:call') === 'allow', 'plugin event: tool:call allow (allowlist)')
check(evaluatePluginEvent('agent:done') === 'allow', 'plugin event: agent:done allow')
check(evaluatePluginEvent('session:switched') === 'allow', 'plugin event: session:switched allow')
check(evaluatePluginEvent('artifact:created') === 'allow', 'plugin event: artifact:created allow')
check(evaluatePluginEvent('plugin:enabled') === 'allow', 'plugin event: plugin:enabled allow')
check(evaluatePluginEvent('agent:secret') === 'deny', 'plugin event: unlisted name deny (fail-closed)')
check(
  PLUGIN_EVENT_ALLOWLIST.length === 10,
  'PLUGIN_EVENT_ALLOWLIST has 10 events',
)

// ── 5. Plugin instance tool shape (host tools must not match) ──
check(isPluginInstanceTool('plugin.knowledge.ask') === true, 'isPluginInstanceTool(plugin.knowledge.ask) → true')
check(isPluginInstanceTool('plugin.list') === false, 'isPluginInstanceTool(plugin.list) → false (host management tool)')
check(isPluginInstanceTool('plugin.author') === false, 'isPluginInstanceTool(plugin.author) → false (host management tool)')

// Seed one family owner pack (plugin.json capability + tools.json desktop decls)
// into root/agent/plugins/<slug>/. readFamilyDecls peers at the disk: pack is
// enabled by default (not in disabled.json), so capability + owner presence
// both hold → the family set is populated from tools.json.
function seedFamily(root, slug, cap, tools) {
  const dir = join(root, 'agent', 'plugins', slug)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'plugin.json'),
    JSON.stringify(
      { id: slug, name: slug, version: '1.0.0', api: 2, bricks: ['i18n', 'tools'], capabilities: { [cap]: true } },
      null,
      2,
    ),
  )
  writeFileSync(
    join(dir, 'tools.json'),
    JSON.stringify(
      {
        tools: tools.map((t) => ({
          name: t.name,
          description: `seed ${t.name}`,
          kind: 'desktop',
          target: t.name,
          parameters: { type: 'object', properties: {} },
          risk: t.risk,
        })),
      },
      null,
      2,
    ),
  )
}

// ── 6. Declared family gate (dataRoot-aware disk packs) ──
// Root A: all families enabled → familyToolNames carries the names; risk and
// capability reverse-lookup follow the owner pack's tools.json.
const rootA = mkdtempSync(join(tmpdir(), 'fatiao-family-a-'))
try {
  seedFamily(rootA, 'windows', 'windowsOps', [
    { name: 'mouse.moveTo', risk: 'input' },
    { name: 'key.sendText', risk: 'input' },
    { name: 'window.setTitle', risk: 'mutate' },
  ])
  seedFamily(rootA, 'web', 'web', [
    { name: 'web.fetch', risk: 'network' },
    { name: 'web.search', risk: 'network' },
  ])
  seedFamily(rootA, 'browser', 'browser', [
    { name: 'browser.open', risk: 'network' },
    { name: 'browser.click', risk: 'input' },
  ])
  seedFamily(rootA, 'file', 'file', [
    { name: 'file.search', risk: 'none' },
    { name: 'file.grep', risk: 'none' },
  ])

  // Windows-only family: koffi Win32 tools must not register off Windows, so the
  // expectations flip with the host platform (see familyTools.readFamilyDecls).
  const winHost = process.platform === 'win32'
  const names = familyToolNames(rootA)
  for (const t of ['browser.open', 'web.fetch', 'file.search']) {
    check(names.has(t), `familyToolNames includes ${t} when all enabled`)
  }
  if (winHost) {
    check(names.has('mouse.moveTo'), 'familyToolNames includes mouse.moveTo on Windows')
    check(names.has('key.sendText'), 'familyToolNames includes key.sendText (windowsOps)')
  } else {
    check(!names.has('mouse.moveTo'), 'familyToolNames excludes mouse.moveTo off Windows')
    check(!names.has('key.sendText'), 'familyToolNames excludes key.sendText off Windows')
  }
  check(names.has('browser.click'), 'familyToolNames includes browser.click')
  check(names.has('web.search'), 'familyToolNames includes web.search')
  check(names.has('file.grep'), 'familyToolNames includes file.grep')

  // Risk map from owner tools.json (via setBridgeDataRoot → familyRiskMap).
  setBridgeDataRoot(rootA)
  check(riskForTool('browser.open') === 'network', 'riskForTool(browser.open) → network')
  check(riskForTool('web.fetch') === 'network', 'riskForTool(web.fetch) → network')
  check(riskForTool('file.search') === 'none', 'riskForTool(file.search) → none')
  if (winHost) {
    check(riskForTool('mouse.moveTo') === 'input', 'riskForTool(mouse.moveTo) → input')
  } else {
    check(riskForTool('mouse.moveTo') === 'none', 'riskForTool(mouse.moveTo) → none off Windows (family not declared)')
  }

  // Capability reverse lookup — which capability gates this declared name?
  check(toolCapability('browser.open', rootA) === 'browser', 'toolCapability(browser.open) → browser')
  check(toolCapability('file.search', rootA) === 'file', 'toolCapability(file.search) → file')
  check(toolCapability('web.fetch', rootA) === 'web', 'toolCapability(web.fetch) → web')
  check(toolCapability('totally.made.up.tool', rootA) === null, 'toolCapability(unknown name) → null')
  if (winHost) {
    check(toolCapability('mouse.moveTo', rootA) === 'windowsOps', 'toolCapability(mouse.moveTo) → windowsOps')
  } else {
    check(
      toolCapability('mouse.moveTo', rootA) === null,
      'toolCapability(mouse.moveTo) → null off Windows (family not declared)',
    )
  }

  const bridged = allBridgedRegistryNames(rootA)
  check(bridged.includes('mouse.moveTo') === winHost, 'allBridgedRegistryNames mouse.moveTo follows the host platform')
  check(bridged.includes('browser.open'), 'allBridgedRegistryNames includes browser.open')
  check(bridged.includes('web.fetch'), 'allBridgedRegistryNames includes web.fetch')
  check(bridged.includes('file.search'), 'allBridgedRegistryNames includes file.search')
  check(bridged.includes('skill.list'), 'allBridgedRegistryNames includes skill.list (registered)')
  check(!bridged.includes('process.kill'), 'allBridgedRegistryNames(rootA) still excludes process.kill')

  setBridgeDataRoot('')
} finally {
  rmSync(rootA, { recursive: true, force: true })
}

// Root B: same packs seeded, then windows disabled BEFORE the first
// familyToolNames call (familyTools caches per dataRoot, so disable on a fresh
// root to force a cache miss). mouse.* must vanish; the other families remain.
const rootB = mkdtempSync(join(tmpdir(), 'fatiao-family-b-'))
try {
  seedFamily(rootB, 'windows', 'windowsOps', [
    { name: 'mouse.moveTo', risk: 'input' },
    { name: 'key.sendText', risk: 'input' },
    { name: 'window.setTitle', risk: 'mutate' },
  ])
  seedFamily(rootB, 'web', 'web', [
    { name: 'web.fetch', risk: 'network' },
    { name: 'web.search', risk: 'network' },
  ])
  seedFamily(rootB, 'browser', 'browser', [
    { name: 'browser.open', risk: 'network' },
    { name: 'browser.click', risk: 'input' },
  ])
  seedFamily(rootB, 'file', 'file', [
    { name: 'file.search', risk: 'none' },
    { name: 'file.grep', risk: 'none' },
  ])

  setPluginDisabledKey(rootB, 'windows', true)

  check(!familyToolNames(rootB).has('mouse.moveTo'), 'familyToolNames omits mouse.moveTo when windows pack disabled')
  check(familyToolNames(rootB).has('file.search'), 'familyToolNames still includes file.search when windows pack disabled')
  check(!allBridgedRegistryNames(rootB).includes('mouse.moveTo'), 'allBridgedRegistryNames omits mouse.moveTo when windows pack disabled')
  check(allBridgedRegistryNames(rootB).includes('file.search'), 'allBridgedRegistryNames keeps file.search when windows pack disabled')
  check(toolCapability('mouse.moveTo', rootB) === null, 'toolCapability(mouse.moveTo) → null when windows pack disabled')
} finally {
  rmSync(rootB, { recursive: true, force: true })
}

// registry cleanup (this process only; keeps the harness honest if it is ever
// imported into a longer-lived runner).
for (const n of [...SKILL_TOOL_NAMES, 'process.kill']) unregister(n)

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAIL`)
process.exit(failed === 0 ? 0 : 1)
