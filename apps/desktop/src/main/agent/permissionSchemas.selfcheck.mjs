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
  SandboxModeSchema,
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

for (const mode of ['read-only', 'workspace-write', 'danger-full-access']) {
  check(SandboxModeSchema.safeParse(mode).success, `SandboxMode parses ${mode}`)
}
for (const policy of ['ask', 'never']) {
  check(ApprovalPolicySchema.safeParse(policy).success, `ApprovalPolicy parses ${policy}`)
}
check(!SandboxModeSchema.safeParse('full').success, 'SandboxMode rejects unknown mode')
check(!SandboxModeSchema.safeParse('default').success, 'SandboxMode rejects legacy mode')
check(!ApprovalPolicySchema.safeParse('always').success, 'ApprovalPolicy rejects unknown policy')

check(
  PermissionConfigSchema.safeParse({ sandbox: 'read-only', approval: 'ask' }).success,
  'PermissionConfig parses both keys',
)
check(
  !PermissionConfigSchema.safeParse({ sandbox: 'read-only' }).success,
  'PermissionConfig rejects missing approval',
)
check(
  !PermissionConfigSchema.safeParse({ approval: 'ask' }).success,
  'PermissionConfig rejects missing sandbox',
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
