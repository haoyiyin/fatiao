#!/usr/bin/env node
/**
 * bridgePolicy selfcheck — run:
 *   node apps/desktop/src/main/agent/bridgePolicy.selfcheck.mjs
 *
 * Imports the REAL bridgePolicy.ts + approvalQueue.ts via Node typeless ESM
 * with a resolve hook mapping extensionless relative specifiers to `.ts`
 * (same mechanism as stepsGate.selfcheck.mjs). bridgePolicy pulls path+fs
 * via ../session/store and denyList; approvalQueue pulls crypto only, so no
 * electron is loaded.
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
  evaluateTool,
  isDeniedTool,
  allBridgedRegistryNames,
  STAGE1_FREE_TOOLS,
  STAGE2_GATED_TOOLS,
  STAGE3_GATED_TOOLS,
  PLUGIN_EVENT_ALLOWLIST,
  evaluatePluginEvent,
} = await import('./bridgePolicy.ts')
const {
  beginApprovalRunContext,
  endApprovalRunContext,
  getRunApproval,
} = await import('./approvalQueue.ts')

let failed = 0

function check(cond, label) {
  if (cond) {
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label)
  }
}

const stage1 = STAGE1_FREE_TOOLS[0]
const stage2 = STAGE2_GATED_TOOLS[0]
const stage3 = STAGE3_GATED_TOOLS[0]

// ── Two-tier approval matrix ──
check(evaluateTool(stage1, 'ask') === 'allow', 'ask × stage1 → allow')
check(evaluateTool(stage2, 'ask') === 'ask', 'ask × stage2 → ask')
check(evaluateTool(stage3, 'ask') === 'ask', 'ask × stage3 → ask')

check(evaluateTool(stage1, 'never') === 'allow', 'never × stage1 → allow')
check(evaluateTool(stage2, 'never') === 'allow', 'never × stage2 → allow')
check(evaluateTool(stage3, 'never') === 'allow', 'never × stage3 → allow')

// ── denyList stays outside evaluateTool; callers gate it first ──
check(isDeniedTool('process.kill') === true, 'denyList process.kill handled by isDeniedTool')
check(evaluateTool('process.kill', 'ask') === 'deny', 'process.kill fails closed at evaluateTool too')

// ── skill.installGithub moved to Stage-2 (supply-chain risk) ──
check(!STAGE1_FREE_TOOLS.includes('skill.installGithub'), 'skill.installGithub not Stage-1 free')
check(STAGE2_GATED_TOOLS.includes('skill.installGithub'), 'skill.installGithub is Stage-2 gated')
check(evaluateTool('skill.installGithub', 'ask') === 'ask', 'ask × skill.installGithub → ask')
check(evaluateTool('skill.installGithub', 'never') === 'allow', 'never × skill.installGithub → allow')

// ── office.* tools bridged ──
check(STAGE1_FREE_TOOLS.includes('office.get'), 'office.get is Stage-1 free')
check(STAGE1_FREE_TOOLS.includes('office.view'), 'office.view is Stage-1 free')
check(STAGE2_GATED_TOOLS.includes('office.create'), 'office.create is Stage-2 gated')
check(STAGE2_GATED_TOOLS.includes('office.set'), 'office.set is Stage-2 gated')
check(STAGE2_GATED_TOOLS.includes('office.add'), 'office.add is Stage-2 gated')
check(STAGE2_GATED_TOOLS.includes('office.remove'), 'office.remove is Stage-2 gated')
check(STAGE2_GATED_TOOLS.includes('office.batch'), 'office.batch is Stage-2 gated')
check(evaluateTool('office.get', 'ask') === 'allow', 'office.get ask → allow')
check(evaluateTool('office.view', 'ask') === 'allow', 'office.view ask → allow')
check(evaluateTool('office.create', 'ask') === 'ask', 'office.create ask → ask')
check(evaluateTool('office.set', 'ask') === 'ask', 'office.set ask → ask')

// ── unlisted names fail closed ──
check(evaluateTool('office.unknown', 'ask') === 'deny', 'unlisted office.unknown ask → deny')
check(evaluateTool('totally.unknown.tool', 'never') === 'deny', 'unlisted tool never → deny')

// ── plugin.* management tools are Stage-1 free ──
check(STAGE1_FREE_TOOLS.includes('plugin.list'), 'plugin.list is Stage-1 free')
check(STAGE1_FREE_TOOLS.includes('plugin.author'), 'plugin.author is Stage-1 free')
check(STAGE1_FREE_TOOLS.includes('plugin.setEnabled'), 'plugin.setEnabled is Stage-1 free')
check(STAGE1_FREE_TOOLS.includes('plugin.remove'), 'plugin.remove is Stage-1 free')
check(evaluateTool('plugin.list', 'ask') === 'allow', 'plugin.list ask → allow')
check(evaluateTool('plugin.author', 'ask') === 'allow', 'plugin.author ask → allow')
check(evaluateTool('plugin.setEnabled', 'ask') === 'allow', 'plugin.setEnabled ask → allow')
check(evaluateTool('plugin.remove', 'ask') === 'allow', 'plugin.remove ask → allow')

// ── plugin instance tools are runtime Stage-2 ──
check(
  !STAGE1_FREE_TOOLS.includes('plugin.weather.get-forecast'),
  'plugin instance tool not in STAGE1_FREE_TOOLS',
)
check(
  evaluateTool('plugin.weather.get-forecast', 'ask') === 'ask',
  'ask × plugin instance tool → ask',
)
check(
  evaluateTool('plugin.weather.get-forecast', 'never') === 'allow',
  'never × plugin instance tool → allow',
)

// ── allBridgedRegistryNames stays static (no instance names) ──
check(
  allBridgedRegistryNames().includes('plugin.list'),
  'allBridgedRegistryNames includes plugin.list',
)
check(
  !allBridgedRegistryNames().includes('plugin.weather.get-forecast'),
  'allBridgedRegistryNames excludes plugin instance tools',
)

// ── getRunApproval mirrors the approval run context ──
const noop = () => {}
beginApprovalRunContext('sAsk', 'runAsk', noop, { approval: 'ask' })
check(getRunApproval('runAsk') === 'ask', 'getRunApproval returns ask after begin')
endApprovalRunContext('runAsk')
check(getRunApproval('runAsk') === undefined, 'getRunApproval undefined after end')

beginApprovalRunContext('sNever', 'runNever', noop, { approval: 'never' })
check(getRunApproval('runNever') === 'never', 'getRunApproval returns never after begin')
endApprovalRunContext('runNever')

// ── FATIAO_LEGACY_PERMISSIONS branch → undefined ──
const prevLegacy = process.env.FATIAO_LEGACY_PERMISSIONS
process.env.FATIAO_LEGACY_PERMISSIONS = '1'
beginApprovalRunContext('sLegacy', 'runLegacy', noop, { approval: 'ask' })
check(getRunApproval('runLegacy') === undefined, 'legacy branch returns undefined')
endApprovalRunContext('runLegacy')
if (prevLegacy === undefined) delete process.env.FATIAO_LEGACY_PERMISSIONS
else process.env.FATIAO_LEGACY_PERMISSIONS = prevLegacy

check(PLUGIN_EVENT_ALLOWLIST.includes('plugin:enabled'), 'allowlist has plugin:enabled')
check(PLUGIN_EVENT_ALLOWLIST.includes('plugin:disabled'), 'allowlist has plugin:disabled')
check(evaluatePluginEvent('plugin:enabled') === 'allow', 'plugin:enabled allow')
check(evaluatePluginEvent('plugin:disabled') === 'allow', 'plugin:disabled allow')
check(PLUGIN_EVENT_ALLOWLIST.includes('pane:replaced'), 'allowlist has pane:replaced')
check(evaluatePluginEvent('pane:replaced') === 'allow', 'pane:replaced allow')

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
