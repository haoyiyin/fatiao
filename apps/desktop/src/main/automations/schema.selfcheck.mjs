#!/usr/bin/env node
/**
 * P9 permissionConfig selfcheck — run:
 *   node apps/desktop/src/main/automations/schema.selfcheck.mjs
 *
 * Exercises the REAL upsertAutomation + resolveAutomationPermission via Node
 * typeless ESM, same resolve-hook mechanism as schedulerMigration.selfcheck.mjs.
 * automationsStore + scheduler stay electron-free at module top level.
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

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

const { setAutomationsDataRoot, upsertAutomation } = await import('./automationsStore.ts')
const { resolveAutomationPermission } = await import('./scheduler.ts')

const tmp = mkdtempSync(join(tmpdir(), 'fatiao-schema-'))
setAutomationsDataRoot(tmp)

let failed = 0

function check(cond, label) {
  if (cond) {
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label)
  }
}

// {dfa,never} hard-blocked at write time.
let rejected = false
try {
  upsertAutomation({
    id: 't_dfa_never',
    name: 't',
    goal: 'g',
    permissionConfig: { sandbox: 'danger-full-access', approval: 'never' },
  })
} catch {
  rejected = true
}
check(rejected, '{danger-full-access,never} rejected')

// {wsw,never} accepted.
const wswNever = upsertAutomation({
  id: 't_wsw_never',
  name: 't',
  goal: 'g',
  permissionConfig: { sandbox: 'workspace-write', approval: 'never' },
})
check(
  wswNever.permissionConfig?.sandbox === 'workspace-write' && wswNever.permissionConfig?.approval === 'never',
  '{workspace-write,never} ok',
)

// {wsw,ask} accepted.
const wswAsk = upsertAutomation({
  id: 't_wsw_ask',
  name: 't',
  goal: 'g',
  permissionConfig: { sandbox: 'workspace-write', approval: 'ask' },
})
check(
  wswAsk.permissionConfig?.sandbox === 'workspace-write' && wswAsk.permissionConfig?.approval === 'ask',
  '{workspace-write,ask} ok',
)

// Omit leaves unchanged.
const updated = upsertAutomation({ id: 't_wsw_ask', name: 'renamed' })
check(
  updated.permissionConfig?.approval === 'ask',
  'omit permissionConfig leaves existing value unchanged',
)

// Legacy row (no permissionConfig) → unattended safe default.
const legacy = resolveAutomationPermission({})
check(
  legacy.sandbox === 'workspace-write' && legacy.approval === 'never',
  'legacy row → workspace-write + never',
)

// Legacy string 'full' → danger-full-access + ask.
const full = resolveAutomationPermission({ permissionConfig: 'full' })
check(
  full.sandbox === 'danger-full-access' && full.approval === 'ask',
  "'full' string → danger-full-access + ask",
)

rmSync(tmp, { recursive: true, force: true })
console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
