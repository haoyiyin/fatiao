#!/usr/bin/env node
/**
 * bashEscalation selfcheck — run:
 *   node apps/desktop/src/main/agent/bashEscalation.selfcheck.mjs
 *
 * Exercises the REAL P5.2 escalation validator + bash tool schema in
 * bashGuard.ts under Node typeless ESM. Step 4: sandbox_permissions is gone;
 * the approval object is the whole command, so only a non-empty justification
 * survives as a model-supplied field.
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
  validateEscalationArgs({ justification: 'need to run this command' }).ok,
  'justification → ok',
)
check(
  validateEscalationArgs({ justification: 'x', sandbox_permissions: 'workspace-write' }).ok,
  'sandbox_permissions ignored (legacy param tolerated)',
)
check(validateEscalationArgs({}).ok === false, 'missing justification → invalid')
check(
  validateEscalationArgs({ justification: '   ' }).ok === false,
  'empty justification → invalid',
)
check(
  validateEscalationArgs({ justification: 123 }).ok === false,
  'non-string justification → invalid',
)
check(
  validateEscalationArgs({ justification: undefined }).ok === false,
  'undefined justification → invalid',
)

const tool = createBashWithHardTimeout(process.cwd())
check(
  typeof tool.description === 'string' && tool.description.includes(BASH_ESCALATION_HINT),
  'hint text present in tool description',
)
check(
  tool.parameters?.properties?.sandbox_permissions === undefined,
  'sandbox_permissions removed from schema',
)
check(
  tool.parameters?.properties?.justification !== undefined,
  'justification exposed in schema',
)

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
