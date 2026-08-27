#!/usr/bin/env node
/**
 * bashDenial selfcheck — run:
 *   node apps/desktop/src/main/agent/bashDenial.selfcheck.mjs
 *
 * Exercises the REAL P7.1 denial detector + wording helper in bashGuard.ts
 * under Node typeless ESM, plus the baseline (non-escalated) fs-jail
 * containment from fsJail.ts. The bash escalation relaxation machinery has
 * been removed — the jail is a plain whitelist with no widening branches.
 */
import { registerHooks } from 'node:module'
import { pathToFileURL, fileURLToPath } from 'node:url'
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
      // Skip node_modules parents: extensionless relative imports inside deps
      // (e.g. semver's ./internal/re, pulled via fsJail's createRequire) must
      // NOT be rewritten to .ts.
      !context.parentURL?.includes('/node_modules/') &&
      (context.parentURL?.includes('/apps/desktop/') ||
        context.parentURL?.includes('/packages/shared/'))
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

// bashGuard.ts uses `createRequire(__filename)` at module top level (it runs as
// CJS in Electron). Under Node ESM `__filename` is undefined, so define the CJS
// globals to point at the real module file before importing it.
globalThis.__filename = fileURLToPath(new URL('./bashGuard.ts', import.meta.url))
globalThis.__dirname = fileURLToPath(new URL('.', import.meta.url))

const { buildSandboxDenialText, detectSandboxDenial } = await import('./bashGuard.ts')
const { installFsJail, uninstallFsJail } = await import('./sandbox/fsJail.ts')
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
  buildSandboxDenialText() === '[sandbox: file access denied]',
  'denial wording exact (bare line)',
)

// ── baseline jail containment (real fsJail, no escalation) ───────────────────
const jailTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fatiao-jail-'))
const wsRoot = path.join(jailTmp, 'ws')
const outside = path.join(jailTmp, 'out')
fs.mkdirSync(wsRoot)
fs.mkdirSync(outside)
const inFile = path.join(wsRoot, 'f.txt')
const outFile = path.join(outside, 'f.txt')

check(installFsJail([wsRoot]) === true, 'fsJail installs with workspace root')

try {
  fs.writeFileSync(inFile, 'ok')
  check(true, 'baseline: write inside roots allowed')
} catch {
  check(false, 'baseline: write inside roots allowed')
}

let denied = false
try {
  fs.writeFileSync(outFile, 'x')
} catch (e) {
  denied = /E_SANDBOX_DENIED/.test(e?.message || String(e))
}
check(denied, 'baseline: write outside roots denied')

uninstallFsJail()
fs.rmSync(jailTmp, { recursive: true, force: true })

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
