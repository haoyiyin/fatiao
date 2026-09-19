#!/usr/bin/env node
/**
 * bridgePolicy selfcheck — run:
 *   node apps/desktop/src/main/agent/bridgePolicy.selfcheck.mjs
 *
 * Imports the REAL bridgePolicy.ts + approvalQueue.ts via Node typeless ESM
 * with a resolve hook mapping extensionless relative specifiers to `.ts`
 * (same mechanism as stepsGate.selfcheck.mjs). bridgePolicy pulls path+fs
 * via ../session/store and denyList; approvalQueue pulls crypto only, so no
 * electron is loaded. familyToolNames is imported from familyTools.ts to assert
 * the declaration-driven family set directly.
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
  riskForTool,
  setBridgeDataRoot,
} = await import('./bridgePolicy.ts')
const { familyToolNames } = await import('../tools/familyTools.ts')
const {
  beginApprovalRunContext,
  endApprovalRunContext,
  getRunApproval,
} = await import('./approvalQueue.ts')
const { setPluginDisabledKey } = await import('../pluginsStore.ts')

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

const stage1 = STAGE1_FREE_TOOLS[0]

// ── Stage matrix ──
check(evaluateTool(stage1, 'ask') === 'allow', 'ask × stage1 → allow')
check(STAGE1_FREE_TOOLS.length === 7, 'STAGE1_FREE_TOOLS has 7 free tools (families moved to capability gates)')
check(STAGE2_GATED_TOOLS.length === 0, 'STAGE2_GATED_TOOLS is empty (families moved to capability gates)')
check(STAGE3_GATED_TOOLS.length === 0, 'STAGE3_GATED_TOOLS is empty (families moved to capability gates)')

// ── No dataRoot → family set closed → fail-closed deny ──
// A missing dataRoot never opens a capability; family names only exist when the
// owning pack + capability are enabled on disk, so absent → deny.
check(evaluateTool('mouse.moveTo', 'ask') === 'deny', 'ask × mouse.moveTo (no dataRoot) → deny')
check(evaluateTool('mouse.moveTo', 'never') === 'deny', 'never × mouse.moveTo (no dataRoot) → deny')
check(evaluateTool('process.kill', 'ask') === 'deny', 'process.kill deny with no dataRoot')
check(isDeniedTool('process.kill') === true, 'denyList process.kill handled by isDeniedTool')

// ── Declared family gate (dataRoot-aware disk packs) ──
// Root A: all six families enabled → familyToolNames carries the names; risk and
// evaluateTool gate them Stage-1 free.
const rootA = mkdtempSync(join(tmpdir(), 'fatiao-family-a-'))
try {
  seedFamily(rootA, 'windows', 'windowsOps', [
    { name: 'mouse.moveTo', risk: 'input' },
    { name: 'key.sendText', risk: 'input' },
    { name: 'window.setTitle', risk: 'mutate' },
  ])
  seedFamily(rootA, 'clipboard', 'clipboard', [
    { name: 'clipboard.get', risk: 'none' },
    { name: 'clipboard.set', risk: 'none' },
  ])
  seedFamily(rootA, 'notify', 'systemNotify', [
    { name: 'system.notify', risk: 'none' },
    // Sound moved here from the windows pack (macOS port, Phase 6.3).
    { name: 'system.beep', risk: 'none' },
    { name: 'system.playSound', risk: 'none' },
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

  const names = familyToolNames(rootA)
  for (const t of ['mouse.moveTo', 'browser.open', 'web.fetch', 'file.search', 'clipboard.get', 'system.notify']) {
    check(names.has(t), `familyToolNames includes ${t} when all six enabled`)
  }
  check(names.has('key.sendText'), 'familyToolNames includes key.sendText (windowsOps)')
  check(names.has('browser.click'), 'familyToolNames includes browser.click')
  check(names.has('web.search'), 'familyToolNames includes web.search')
  check(names.has('file.grep'), 'familyToolNames includes file.grep')

  // Risk map from owner tools.json (via setBridgeDataRoot → familyRiskMap).
  setBridgeDataRoot(rootA)
  check(riskForTool('mouse.moveTo') === 'input', 'riskForTool(mouse.moveTo) → input')
  check(riskForTool('browser.open') === 'network', 'riskForTool(browser.open) → network')
  check(riskForTool('web.fetch') === 'network', 'riskForTool(web.fetch) → network')
  check(riskForTool('clipboard.get') === 'none', 'riskForTool(clipboard.get) → none')
  check(riskForTool('file.search') === 'none', 'riskForTool(file.search) → none')

  // Enabled family → Stage-1 free (allow), regardless of approval policy.
  // (system.beep / system.playSound now ride the systemNotify family, not windowsOps.)
  check(evaluateTool('mouse.moveTo', 'ask', rootA) === 'allow', 'ask × mouse.moveTo (windows enabled) → allow')
  check(evaluateTool('key.sendText', 'never', rootA) === 'allow', 'never × key.sendText (windows enabled) → allow')
  check(evaluateTool('window.setTitle', 'ask', rootA) === 'allow', 'ask × window.setTitle (windows enabled) → allow')
  check(
  evaluateTool('system.beep', 'ask', rootA) === 'allow',
  'ask × system.beep (notify enabled, moved off windowsOps) → allow',
)
  check(evaluateTool('browser.open', 'ask', rootA) === 'allow', 'ask × browser.open (browser enabled) → allow')
  check(evaluateTool('web.fetch', 'ask', rootA) === 'allow', 'ask × web.fetch (web enabled) → allow')
  check(evaluateTool('clipboard.get', 'ask', rootA) === 'allow', 'ask × clipboard.get (clipboard enabled) → allow')
  check(evaluateTool('system.notify', 'ask', rootA) === 'allow', 'ask × system.notify (notify enabled) → allow')
  check(evaluateTool('file.search', 'ask', rootA) === 'allow', 'ask × file.search (file enabled) → allow')

  const bridged = allBridgedRegistryNames(rootA)
  check(bridged.includes('mouse.moveTo'), 'allBridgedRegistryNames includes mouse.moveTo')
  check(bridged.includes('browser.open'), 'allBridgedRegistryNames includes browser.open')
  check(bridged.includes('web.fetch'), 'allBridgedRegistryNames includes web.fetch')
  check(bridged.includes('clipboard.get'), 'allBridgedRegistryNames includes clipboard.get')
  check(bridged.includes('file.search'), 'allBridgedRegistryNames includes file.search')
  check(bridged.includes('plugin.list'), 'allBridgedRegistryNames includes plugin.list (static)')

  setBridgeDataRoot(undefined)
} finally {
  rmSync(rootA, { recursive: true, force: true })
}

// Root B: same six packs seeded, then windows disabled BEFORE the first
// familyToolNames call (familyTools caches per dataRoot, so disable on a fresh
// root to force a cache miss). mouse.* must vanish; the other families remain.
const rootB = mkdtempSync(join(tmpdir(), 'fatiao-family-b-'))
try {
  seedFamily(rootB, 'windows', 'windowsOps', [
    { name: 'mouse.moveTo', risk: 'input' },
    { name: 'key.sendText', risk: 'input' },
    { name: 'window.setTitle', risk: 'mutate' },
  ])
  seedFamily(rootB, 'clipboard', 'clipboard', [
    { name: 'clipboard.get', risk: 'none' },
    { name: 'clipboard.set', risk: 'none' },
  ])
  seedFamily(rootB, 'notify', 'systemNotify', [
    { name: 'system.notify', risk: 'none' },
    { name: 'system.beep', risk: 'none' },
    { name: 'system.playSound', risk: 'none' },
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
  check(familyToolNames(rootB).has('clipboard.get'), 'familyToolNames still includes clipboard.get when windows pack disabled')
  check(evaluateTool('mouse.moveTo', 'ask', rootB) === 'deny', 'disabled windows pack → mouse.moveTo deny')
  check(evaluateTool('clipboard.get', 'ask', rootB) === 'allow', 'clipboard.get still allow when windows pack disabled')
  check(!allBridgedRegistryNames(rootB).includes('mouse.moveTo'), 'allBridgedRegistryNames omits mouse.moveTo when windows pack disabled')
} finally {
  rmSync(rootB, { recursive: true, force: true })
}

// ── Static + deny list ──
// denyList is consulted by callers via isDeniedTool, not inside evaluateTool.
check(evaluateTool('plugin.list', 'ask') === 'allow', 'ask × plugin.list (static) → allow')
check(evaluateTool('plugin.weather.get-forecast', 'ask') === 'allow', 'ask × plugin instance tool → allow (免批)')
check(evaluateTool('plugin.ghost.evil', 'ask') === 'allow', 'bridge allows by NAME SHAPE only; invoke-side enforcement is fail-closed (plugin not found/disabled)')
check(evaluateTool('process.kill', 'ask') === 'deny', 'process.kill deny')

// ── Plugin events (always callable by the host) ──
check(evaluatePluginEvent('tool:call') === 'allow', 'plugin event: tool:call allow (allowlist)')
check(evaluatePluginEvent('agent:done') === 'allow', 'plugin event: agent:done allow')
check(evaluatePluginEvent('session:switched') === 'allow', 'plugin event: session:switched allow')
check(evaluatePluginEvent('artifact:created') === 'allow', 'plugin event: artifact:created allow')
check(evaluatePluginEvent('plugin:enabled') === 'allow', 'plugin event: plugin:enabled allow')
check(
  PLUGIN_EVENT_ALLOWLIST.length === 10,
  'PLUGIN_EVENT_ALLOWLIST has 10 events',
)

// ── Approval context begins/ends and getRunApproval round-trips ──
const noop = () => {}
try {
  beginApprovalRunContext('w1', 'runAsk', noop, { approval: 'ask' })
  check(getRunApproval('runAsk') === 'ask', 'getRunApproval returns ask after begin')
} finally {
  endApprovalRunContext('runAsk')
}
check(getRunApproval('runAsk') === undefined, 'getRunApproval undefined after end')

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAIL`)
process.exit(failed === 0 ? 0 : 1)
