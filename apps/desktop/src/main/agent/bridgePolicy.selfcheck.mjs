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
  STAGE1_FREE_TOOLS,
  STAGE2_GATED_TOOLS,
  STAGE3_GATED_TOOLS,
} = await import('./bridgePolicy.ts')
const {
  beginApprovalRunContext,
  endApprovalRunContext,
  getRunSandboxMode,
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

// ── Full mode × stage matrix ──
check(evaluateTool(stage1, 'read-only') === 'allow', 'read-only × stage1 → allow')
check(evaluateTool(stage2, 'read-only') === 'deny', 'read-only × stage2 → deny')
check(evaluateTool(stage3, 'read-only') === 'deny', 'read-only × stage3 → deny')

check(evaluateTool(stage1, 'workspace-write') === 'allow', 'workspace-write × stage1 → allow')
check(evaluateTool(stage2, 'workspace-write') === 'ask', 'workspace-write × stage2 → ask')
check(evaluateTool(stage3, 'workspace-write') === 'ask', 'workspace-write × stage3 → ask')

check(evaluateTool(stage1, 'danger-full-access') === 'allow', 'danger-full-access × stage1 → allow')
check(evaluateTool(stage2, 'danger-full-access') === 'ask', 'danger-full-access × stage2 → ask')
check(evaluateTool(stage3, 'danger-full-access') === 'ask', 'danger-full-access × stage3 → ask')

// ── denyList stays outside evaluateTool; callers gate it first ──
check(isDeniedTool('process.kill') === true, 'denyList process.kill handled by isDeniedTool')
check(evaluateTool('skill.installGithub', 'read-only') === 'deny', 'read-only denies skill.installGithub (Stage-1 reclassify)')
check(evaluateTool('clipboard.set', 'read-only') === 'deny', 'read-only denies clipboard.set')
check(evaluateTool('vision.capture', 'read-only') === 'deny', 'read-only denies vision.capture')
check(evaluateTool('skill.installGithub', 'workspace-write') === 'allow', 'wsw allows skill.installGithub')
check(evaluateTool('clipboard.set', 'workspace-write') === 'allow', 'wsw allows clipboard.set')

// ── office.* tools bridged ──
check(STAGE1_FREE_TOOLS.includes('office.get'), 'office.get is Stage-1 free')
check(STAGE1_FREE_TOOLS.includes('office.view'), 'office.view is Stage-1 free')
check(STAGE2_GATED_TOOLS.includes('office.create'), 'office.create is Stage-2 gated')
check(STAGE2_GATED_TOOLS.includes('office.set'), 'office.set is Stage-2 gated')
check(STAGE2_GATED_TOOLS.includes('office.add'), 'office.add is Stage-2 gated')
check(STAGE2_GATED_TOOLS.includes('office.remove'), 'office.remove is Stage-2 gated')
check(STAGE2_GATED_TOOLS.includes('office.batch'), 'office.batch is Stage-2 gated')
check(evaluateTool('office.get', 'workspace-write') === 'allow', 'office.get wsw → allow')
check(evaluateTool('office.view', 'read-only') === 'allow', 'office.view read-only → allow')
check(evaluateTool('office.create', 'workspace-write') === 'ask', 'office.create wsw → ask')
check(evaluateTool('office.set', 'read-only') === 'deny', 'office.set read-only → deny')

// ── unlisted names fail closed ──
check(evaluateTool('office.unknown', 'workspace-write') === 'deny', 'unlisted office.unknown wsw → deny')
check(evaluateTool('totally.unknown.tool', 'danger-full-access') === 'deny', 'unlisted tool danger-full-access → deny')
check(evaluateTool('process.kill', 'danger-full-access') === 'deny', 'process.kill fails closed at evaluateTool too')

// ── getRunSandboxMode mirrors the approval run context ──
const noop = () => {}
beginApprovalRunContext('sRO', 'runRO', noop, { sandbox: 'read-only', approval: 'ask' })
check(getRunSandboxMode('runRO') === 'read-only', 'getRunSandboxMode returns read-only after begin')
endApprovalRunContext('runRO')
check(getRunSandboxMode('runRO') === undefined, 'getRunSandboxMode undefined after end')

beginApprovalRunContext('sWW', 'runWW', noop, { sandbox: 'workspace-write', approval: 'ask' })
check(getRunSandboxMode('runWW') === 'workspace-write', 'getRunSandboxMode returns workspace-write after begin')
endApprovalRunContext('runWW')

// ── FATIAO_LEGACY_PERMISSIONS branch → undefined ──
const prevLegacy = process.env.FATIAO_LEGACY_PERMISSIONS
process.env.FATIAO_LEGACY_PERMISSIONS = '1'
beginApprovalRunContext('sLegacy', 'runLegacy', noop, { sandbox: 'danger-full-access', approval: 'ask' })
check(getRunSandboxMode('runLegacy') === undefined, 'legacy branch returns undefined')
endApprovalRunContext('runLegacy')
if (prevLegacy === undefined) delete process.env.FATIAO_LEGACY_PERMISSIONS
else process.env.FATIAO_LEGACY_PERMISSIONS = prevLegacy

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
