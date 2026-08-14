#!/usr/bin/env node
/**
 * bashEscalation selfcheck — run:
 *   node apps/desktop/src/main/agent/bashEscalation.selfcheck.mjs
 *
 * Exercises the REAL P5.2 escalation schema + validator in bashGuard.ts under
 * Node typeless ESM (same loader shape as tokenSelfTest.selfcheck.mjs).
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(
        pathToFileURL(join(process.cwd(), 'packages/shared/src/index.ts')).href,
        context,
      )
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier) &&
      (context.parentURL?.includes('/apps/desktop/') ||
        context.parentURL?.includes('/packages/shared/'))
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const {
  validateEscalationArgs,
  createBashWithHardTimeout,
  BASH_ESCALATION_HINT,
} = await import('./bashGuard.ts')

let failed = 0
function check(cond, label) {
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}

check(
  validateEscalationArgs({}).ok,
  'no escalation args → ok',
)
check(
  validateEscalationArgs({
    sandbox_permissions: 'workspace-write',
    justification: 'need to write outside workspace',
  }).ok,
  'workspace-write + justification → ok',
)
check(
  validateEscalationArgs({
    sandbox_permissions: 'danger-full-access',
    justification: 'need full access',
  }).ok,
  'danger-full-access + justification → ok',
)
check(
  validateEscalationArgs({ sandbox_permissions: 'workspace-write' }).ok === false,
  'only sandbox_permissions → invalid',
)
check(
  validateEscalationArgs({ justification: 'x' }).ok === false,
  'only justification → invalid',
)
check(
  validateEscalationArgs({
    sandbox_permissions: 'workspace-write',
    justification: '   ',
  }).ok === false,
  'empty justification → invalid',
)
check(
  validateEscalationArgs({
    sandbox_permissions: 'bogus-mode',
    justification: 'x',
  }).ok === false,
  'bad enum value → invalid',
)

const tool = createBashWithHardTimeout(process.cwd())
check(
  typeof tool.description === 'string' && tool.description.includes(BASH_ESCALATION_HINT),
  'hint text present in tool description',
)
check(
  tool.parameters?.properties?.sandbox_permissions?.enum?.length === 2,
  'sandbox_permissions enum exposed in schema',
)

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
