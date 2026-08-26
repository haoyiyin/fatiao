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
  isKoffiTool,
  KOFFI_TOOL_SET,
  CLIPBOARD_TOOL_SET,
  SYSTEM_NOTIFY_TOOL_SET,
  WEB_TOOL_SET,
  BROWSER_TOOL_SET,
  FILE_TOOL_SET,
} = await import('./bridgePolicy.ts')
const {
  beginApprovalRunContext,
  endApprovalRunContext,
  getRunApproval,
} = await import('./approvalQueue.ts')
const { authorPlugin, setPluginDisabledKey } = await import('../pluginsStore.ts')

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

const stage1 = STAGE1_FREE_TOOLS[0]

// ── Stage matrix ──
check(evaluateTool(stage1, 'ask') === 'allow', 'ask × stage1 → allow')
check(STAGE1_FREE_TOOLS.length === 6, 'STAGE1_FREE_TOOLS has 6 free tools (file family capability-gated)')
check(STAGE2_GATED_TOOLS.length === 0, 'STAGE2_GATED_TOOLS is empty (families moved to capability gates)')

// ── koffi family is now capability-gated, not statically staged ──
// STAGE3_GATED_TOOLS is empty (all koffi names moved to KOFFI_TOOL_SET).
check(STAGE3_GATED_TOOLS.length === 0, 'STAGE3_GATED_TOOLS is empty (koffi moved to KOFFI_TOOL_SET)')
check(KOFFI_TOOL_SET.length === 40, 'KOFFI_TOOL_SET has all 40 koffi tools')
check(isKoffiTool('mouse.moveTo') === true, 'mouse.moveTo is a koffi tool')
check(isKoffiTool('window.bind') === true, 'window.bind is a koffi tool')
// No dataRoot → capability open → koffi Stage-1 free (allow) regardless of policy.
check(evaluateTool('mouse.moveTo', 'ask') === 'allow', 'ask × koffi (no dataRoot) → allow')
check(evaluateTool('mouse.moveTo', 'never') === 'allow', 'never × koffi (no dataRoot) → allow')

// ── windowsOps capability gate (dataRoot-aware disk pack) ──
// A tmp dataRoot with a written enabled pack declaring capabilities.windowsOps
// mirrors the factory fatiao-windows seed: ON → koffi Stage-1 free (allow);
// OFF / no pack / disabled → fail-closed deny. Layout = dataRoot/agent/plugins/<slug>/.
const WO_CLIENT = `return (ctx) => {
  ctx.slots.register({ name: 'conversation.input.dock', id: 'wo' }, () => null)
}
`
// Mirrors the factory fatiao-windows seed manifest (resources/plugins/fatiao-windows/plugin.json).
const WO_MANIFEST = {
  id: 'fatiao-windows',
  name: 'Windows操作',
  nameEn: 'Windows Ops',
  version: '1.0.0',
  api: 2,
  bricks: ['i18n'],
  capabilities: { windowsOps: true },
}
const woRoot = mkdtempSync(join(tmpdir(), 'fatiao-wo-'))
try {
  // No pack → windowsOps closed → koffi fail-closed deny.
  check(evaluateTool('mouse.moveTo', 'ask', woRoot) === 'deny', 'ask × koffi (no windowsOps pack) → deny')
  check(
    !allBridgedRegistryNames(woRoot).some((n) => isKoffiTool(n)),
    'allBridgedRegistryNames omits koffi without windowsOps pack',
  )

  // Write the factory-equivalent disk pack (dataRoot/agent/plugins/fatiao-windows/plugin.json).
  const woDir = join(woRoot, 'agent', 'plugins', 'fatiao-windows')
  mkdirSync(woDir, { recursive: true })
  writeFileSync(join(woDir, 'plugin.json'), JSON.stringify(WO_MANIFEST, null, 2))
  check(evaluateTool('mouse.moveTo', 'ask', woRoot) === 'allow', 'ask × koffi (windowsOps on) → allow')
  check(evaluateTool('key.sendText', 'ask', woRoot) === 'allow', 'ask × key.sendText (windowsOps on) → allow')
  check(evaluateTool('window.setTitle', 'ask', woRoot) === 'allow', 'ask × window.setTitle (windowsOps on) → allow')
  const bridged = allBridgedRegistryNames(woRoot)
  check(
    KOFFI_TOOL_SET.every((n) => bridged.includes(n)),
    'allBridgedRegistryNames includes all 40 koffi names when windowsOps on',
  )

  // system.beep/playSound moved from STAGE1 to the windowsOps-gated set.
  check(!STAGE1_FREE_TOOLS.includes('system.beep'), 'system.beep not in STAGE1_FREE_TOOLS')
  check(!STAGE1_FREE_TOOLS.includes('system.playSound'), 'system.playSound not in STAGE1_FREE_TOOLS')
  check(isKoffiTool('system.beep') === true, 'system.beep is a gated tool')
  check(isKoffiTool('system.playSound') === true, 'system.playSound is a gated tool')
  check(evaluateTool('system.beep', 'ask', woRoot) === 'allow', 'ask × system.beep (windowsOps on) → allow')
  check(evaluateTool('system.playSound', 'ask', woRoot) === 'allow', 'ask × system.playSound (windowsOps on) → allow')

  // Equivalent USER pack (slug not fatiao-*) lights the same gate.
  const woUser = mkdtempSync(join(tmpdir(), 'fatiao-wo-user-'))
  try {
    authorPlugin(woUser, {
      slug: 'mywindows',
      name: 'My Windows',
      description: 'Desktop automation',
      version: '1.0.0',
      clientJs: WO_CLIENT,
      capabilities: { windowsOps: true },
    })
    check(evaluateTool('mouse.moveTo', 'ask', woUser) === 'allow', 'user pack windowsOps:true → koffi allow')
    check(
      allBridgedRegistryNames(woUser).includes('window.bind'),
      'user pack windowsOps:true includes koffi in bridged names',
    )
  } finally {
    rmSync(woUser, { recursive: true, force: true })
  }

  // disabled.json containing the slug closes the gate.
  setPluginDisabledKey(woRoot, 'fatiao-windows', true)
  check(evaluateTool('mouse.moveTo', 'ask', woRoot) === 'deny', 'disabled windowsOps pack → koffi deny')
  check(
    !allBridgedRegistryNames(woRoot).some((n) => isKoffiTool(n)),
    'allBridgedRegistryNames omits koffi after disabling pack',
  )
  setPluginDisabledKey(woRoot, 'fatiao-windows', false)

  // process.kill stays hard-deny regardless of windowsOps.
  check(evaluateTool('process.kill', 'ask', woRoot) === 'deny', 'process.kill deny with windowsOps on')
} finally {
  rmSync(woRoot, { recursive: true, force: true })
}

// ── Five-family capability gate (clipboard / systemNotify / web / browser / file) ──
// Same dataRoot-aware disk pack model as windowsOps: no pack / disabled →
// fail-closed deny + absent from bridged names; enabled pack declaring the key
// → Stage-1 free (allow) + present; equivalent user pack re-lights the gate.
const FAMILIES = [
  { cap: 'clipboard', slug: 'fatiao-clipboard', userSlug: 'myclipboard', tool: 'clipboard.get', set: CLIPBOARD_TOOL_SET },
  { cap: 'systemNotify', slug: 'fatiao-notify', userSlug: 'mynotify', tool: 'system.notify', set: SYSTEM_NOTIFY_TOOL_SET },
  { cap: 'web', slug: 'fatiao-web', userSlug: 'myweb', tool: 'web.fetch', set: WEB_TOOL_SET },
  { cap: 'browser', slug: 'fatiao-browser', userSlug: 'mybrowser', tool: 'browser.click', set: BROWSER_TOOL_SET },
  { cap: 'file', slug: 'fatiao-file', userSlug: 'myfile', tool: 'file.search', set: FILE_TOOL_SET },
]

for (const fam of FAMILIES) {
  const root = mkdtempSync(join(tmpdir(), `fatiao-${fam.cap}-`))
  try {
    // No pack → family closed → representative tool fail-closed deny, absent from bridged.
    check(evaluateTool(fam.tool, 'ask', root) === 'deny', `${fam.cap} off: ${fam.tool} ask → deny`)
    check(
      !allBridgedRegistryNames(root).includes(fam.tool),
      `${fam.cap} off: allBridgedRegistryNames omits ${fam.tool}`,
    )

    // Write the factory-equivalent disk pack (dataRoot/agent/plugins/<slug>/plugin.json).
    const dir = join(root, 'agent', 'plugins', fam.slug)
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'plugin.json'),
      JSON.stringify(
        {
          id: fam.slug,
          name: fam.slug,
          version: '1.0.0',
          api: 2,
          bricks: ['i18n'],
          capabilities: { [fam.cap]: true },
        },
        null,
        2,
      ),
    )
    check(evaluateTool(fam.tool, 'ask', root) === 'allow', `${fam.cap} on: ${fam.tool} ask → allow`)
    const bridged = allBridgedRegistryNames(root)
    check(
      fam.set.every((n) => bridged.includes(n)),
      `${fam.cap} on: allBridgedRegistryNames includes all ${fam.set.length} names`,
    )

    // Equivalent USER pack (slug not fatiao-*) lights the same gate.
    const user = mkdtempSync(join(tmpdir(), `fatiao-${fam.cap}-user-`))
    try {
      authorPlugin(user, {
        slug: fam.userSlug,
        name: `My ${fam.cap}`,
        description: 'test',
        version: '1.0.0',
        clientJs: `return (ctx) => { ctx.slots.register({ name: 'conversation.input.dock', id: 'x' }, () => null) }\n`,
        capabilities: { [fam.cap]: true },
      })
      check(evaluateTool(fam.tool, 'ask', user) === 'allow', `user pack ${fam.cap}:true → ${fam.tool} allow`)
      check(
        allBridgedRegistryNames(user).includes(fam.tool),
        `user pack ${fam.cap}:true includes ${fam.tool} in bridged names`,
      )
    } finally {
      rmSync(user, { recursive: true, force: true })
    }

    // disabled.json containing the slug closes the gate.
    setPluginDisabledKey(root, fam.slug, true)
    check(evaluateTool(fam.tool, 'ask', root) === 'deny', `disabled ${fam.cap} pack → ${fam.tool} deny`)
    check(
      !allBridgedRegistryNames(root).includes(fam.tool),
      `allBridgedRegistryNames omits ${fam.tool} after disabling pack`,
    )
    setPluginDisabledKey(root, fam.slug, false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ── denyList stays outside evaluateTool; callers gate it first ──
check(isDeniedTool('process.kill') === true, 'denyList process.kill handled by isDeniedTool')
check(evaluateTool('process.kill', 'ask') === 'deny', 'process.kill fails closed at evaluateTool too')

// ── Stage-1 free list must not name unregistered static tools (KB moved to plugin) ──
// knowledge.ask was relocated to the factory plugin instance tool
// plugin.fatiao-knowledge.ask; the static registration is a no-op, so listing
// it here makes buildStart throw. Fail closed: never in STAGE1_FREE_TOOLS.
check(
  !STAGE1_FREE_TOOLS.includes('knowledge.ask'),
  'knowledge.ask not in STAGE1_FREE_TOOLS (relocated to plugin instance tool)',
)

// ── office.* unlisted fail-closed ──
check(evaluateTool('office.get', 'ask') === 'deny', 'unlisted office.get ask → deny')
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
