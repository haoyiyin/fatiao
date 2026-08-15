#!/usr/bin/env node
/**
 * scheduler migration selfcheck — run:
 *   node apps/desktop/src/main/automations/schedulerMigration.selfcheck.mjs
 *
 * Exercises the REAL resolveAutomationPermission from scheduler.ts via Node
 * typeless ESM. scheduler.ts (and its transitive imports: automationsStore,
 * scheduleDue, session/store, skillsStore, autonomousGate, runAgentGoal) stay
 * electron-free at module top level, so no electron is loaded. The resolve hook
 * maps extensionless relative specifiers to `.ts` (same mechanism as
 * stepsGate.selfcheck.mjs).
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

const { resolveAutomationPermission } = await import('./scheduler.ts')

let failed = 0

function check(cond, label) {
  if (cond) {
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label)
  }
}

// resolveAutomationPermission is constant now: unattended = approval-free.
const anyRow = resolveAutomationPermission({ permissionConfig: { approval: 'ask' } })
check(
  anyRow.approval === 'never' && !('sandbox' in anyRow),
  'resolve → { approval: never } for any row',
)

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
