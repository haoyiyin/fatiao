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

// Legacy row: no permissionConfig → unattended safe default (wsw + never).
const legacy = resolveAutomationPermission({})
check(
  legacy.sandbox === 'workspace-write' && legacy.approval === 'never',
  'legacy row (no permissionConfig) → workspace-write + never',
)

// Stored legacy string 'full' → danger-full-access + ask (normalize mapping).
const full = resolveAutomationPermission({ permissionConfig: 'full' })
check(
  full.sandbox === 'danger-full-access' && full.approval === 'ask',
  "'full' string → danger-full-access + ask",
)

// Stored legacy string 'default' → workspace-write + ask.
const def = resolveAutomationPermission({ permissionConfig: 'default' })
check(
  def.sandbox === 'workspace-write' && def.approval === 'ask',
  "'default' string → workspace-write + ask",
)

// Explicit object → passes through unchanged.
const obj = resolveAutomationPermission({
  permissionConfig: { sandbox: 'read-only', approval: 'never' },
})
check(
  obj.sandbox === 'read-only' && obj.approval === 'never',
  'explicit {read-only,never} passes through',
)

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
