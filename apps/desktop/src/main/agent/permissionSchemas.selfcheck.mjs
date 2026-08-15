#!/usr/bin/env node
/**
 * permissionSchemas selfcheck — run:
 *   node apps/desktop/src/main/agent/permissionSchemas.selfcheck.mjs
 *
 * Exercises the REAL @fatiao/shared zod schemas + E_* copy via Node typeless
 * ESM. @fatiao/shared resolves through apps/desktop/node_modules symlink to
 * packages/shared (exports "." → src/index.ts). shared/src uses extensionless
 * relative specifiers (bundler-clean), which plain node ESM cannot resolve —
 * a resolve hook maps those to `.ts`. zod resolves to its compiled ESM index.js
 * (explicit .js extensions), so it needs no hook.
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
  ApprovalPolicySchema,
  PermissionConfigSchema,
  FatiaoErrorCode,
  FatiaoErrorMessageZh,
} = await import('@fatiao/shared')

let failed = 0
function check(cond, label) {
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}

function deepEq(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}

for (const policy of ['ask', 'never']) {
  check(ApprovalPolicySchema.safeParse(policy).success, `ApprovalPolicy parses ${policy}`)
}
check(!ApprovalPolicySchema.safeParse('always').success, 'ApprovalPolicy rejects unknown policy')

// Step 1: PermissionConfig is approval-only; zod strips the legacy sandbox key.
check(
  deepEq(PermissionConfigSchema.parse({ sandbox: 'read-only', approval: 'ask' }), { approval: 'ask' }),
  'PermissionConfig strips legacy sandbox (read-only → ask)',
)
check(
  deepEq(PermissionConfigSchema.parse({ sandbox: 'workspace-write', approval: 'never' }), { approval: 'never' }),
  'PermissionConfig strips legacy sandbox (workspace-write → never)',
)
check(
  deepEq(PermissionConfigSchema.parse({ sandbox: 'danger-full-access', approval: 'never' }), { approval: 'never' }),
  'PermissionConfig strips legacy sandbox (danger-full-access → never)',
)
check(
  deepEq(PermissionConfigSchema.parse({ approval: 'ask' }), { approval: 'ask' }),
  'PermissionConfig parses approval-only object',
)
check(
  !PermissionConfigSchema.safeParse({ sandbox: 'read-only' }).success,
  'PermissionConfig rejects missing approval',
)

const codes = [
  'SANDBOX_DENIED',
  'SANDBOX_DENIED_RO',
  'ESCALATION_INVALID',
  'ESCALATION_REJECTED',
  'APPROVAL_EXPIRED',
  'IPC_SENDER',
]
for (const key of codes) {
  const code = FatiaoErrorCode[key]
  check(typeof code === 'string' && code.startsWith('E_'), `FatiaoErrorCode.${key} present`)
  check(
    typeof FatiaoErrorMessageZh[code] === 'string' && FatiaoErrorMessageZh[code].length > 0,
    `FatiaoErrorMessageZh.${code} non-empty`,
  )
}

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
