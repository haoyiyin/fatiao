#!/usr/bin/env node
/**
 * bashDenial selfcheck — run:
 *   node apps/desktop/src/main/agent/bashDenial.selfcheck.mjs
 *
 * Exercises the REAL P7.1 denial detector + wording helpers in bashGuard.ts
 * under Node typeless ESM. Step 4 drops the per-mode wording helpers — the
 * denial text and rejection texts are now mode-free.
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
  buildSandboxDenialText,
  detectSandboxDenial,
  BASH_ESCALATION_HINT,
  computeEscalationArgsHash,
  buildRejectedEscalationText,
  buildNoApprovalChannelText,
} = await import('./bashGuard.ts')
const {
  installFsJail,
  uninstallFsJail,
  setActiveEscalation,
  isActiveEscalation,
} = await import('./sandbox/fsJail.ts')
const { createRequire } = await import('module')
const nodeRequire = createRequire(import.meta.url)
const fs = nodeRequire('fs')
const os = nodeRequire('os')
const path = nodeRequire('path')

let failed = 0
function check(cond, label) {
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}

check(
  detectSandboxDenial('E_SANDBOX_DENIED: write outside sandbox roots: C:/elsewhere'),
  'detects E_SANDBOX_DENIED string',
)
check(
  detectSandboxDenial('error: write outside sandbox roots: C:/elsewhere'),
  'detects write outside sandbox roots string',
)
check(
  detectSandboxDenial('total 4\n-rw-r--r-- 1 user 0 file.txt\n') === false,
  'false on normal output',
)
check(
  detectSandboxDenial('') === false,
  'false on empty output',
)

check(
  buildSandboxDenialText() === `[sandbox: file access denied]\n${BASH_ESCALATION_HINT}`,
  'denial wording exact (mode-free)',
)

// ── P7.2c: escalation relaxation (real fsJail) ────────────────────────────────
const escTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fatiao-esc-'))
const wsRoot = path.join(escTmp, 'ws')
const outside = path.join(escTmp, 'out')
fs.mkdirSync(wsRoot)
fs.mkdirSync(outside)
const inFile = path.join(wsRoot, 'f.txt')
const outFile = path.join(outside, 'f.txt')

check(installFsJail([wsRoot]) === true, 'fsJail installs with workspace root')

try {
  fs.writeFileSync(inFile, 'ok')
  check(true, 'baseline: workspace write allowed')
} catch {
  check(false, 'baseline: workspace write allowed')
}

let denied = false
try {
  fs.writeFileSync(outFile, 'x')
} catch (e) {
  denied = /E_SANDBOX_DENIED/.test(e?.message || String(e))
}
check(denied, 'baseline: outside write denied')

// workspace-write escalation: workspace allowed, outside still denied
setActiveEscalation({ mode: 'workspace-write', expiresAt: Date.now() + 60_000 })
try {
  fs.writeFileSync(inFile, 'ok2')
  check(true, 'wsw-active: workspace write allowed')
} catch {
  check(false, 'wsw-active: workspace write allowed')
}
denied = false
try {
  fs.writeFileSync(outFile, 'y')
} catch (e) {
  denied = /E_SANDBOX_DENIED/.test(e?.message || String(e))
}
check(denied, 'wsw-active: outside write denied')

// danger-full-access escalation: everything allowed
setActiveEscalation({ mode: 'danger-full-access', expiresAt: Date.now() + 60_000 })
try {
  fs.writeFileSync(outFile, 'z')
  check(true, 'dfa-active: outside write allowed')
} catch {
  check(false, 'dfa-active: outside write allowed')
}

// cleared after exec
setActiveEscalation(null)
denied = false
try {
  fs.writeFileSync(outFile, 'w')
} catch (e) {
  denied = /E_SANDBOX_DENIED/.test(e?.message || String(e))
}
check(denied, 'cleared: outside write denied again')

// expiry
setActiveEscalation({ mode: 'workspace-write', expiresAt: Date.now() - 1 })
check(isActiveEscalation() === false, 'expired escalation inactive')
setActiveEscalation({ mode: 'workspace-write', expiresAt: Date.now() + 60_000 })
check(isActiveEscalation() === true, 'unexpired escalation active')
setActiveEscalation(null)
check(isActiveEscalation() === false, 'null escalation inactive')

uninstallFsJail()
fs.rmSync(escTmp, { recursive: true, force: true })

// ── P7.2c: argsHash + rejection wording ───────────────────────────────────────
check(
  computeEscalationArgsHash('echo hi') ===
    '56a79f3b115448072387c2480044bfa2cf8f90e4f5fddd8c943b4e051b81f80b',
  'argsHash: sha256(command) hex stable',
)
check(
  computeEscalationArgsHash('echo hi') !== computeEscalationArgsHash('echo hello'),
  'argsHash: distinct commands distinct',
)
check(
  buildRejectedEscalationText() ===
    'the user rejected running this bash command',
  'rejected wording exact (mode-free)',
)
check(
  buildNoApprovalChannelText() ===
    'bash requires approval, but no approval channel is available',
  'no approval channel wording exact (mode-free)',
)

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
