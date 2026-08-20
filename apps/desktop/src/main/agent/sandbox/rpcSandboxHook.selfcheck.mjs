#!/usr/bin/env node
/**
 * rpcSandboxHook preload — run:
 *   node apps/desktop/src/main/agent/sandbox/rpcSandboxHook.selfcheck.mjs
 *
 * Load with env unset (no-op), then apply with FATIAO_FS_ROOTS and assert jail.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier) &&
      context.parentURL?.includes('/apps/desktop/')
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const {
  applyRpcSandboxHookFromEnv,
  resetRpcSandboxHook,
} = await import('./rpcSandboxHook.ts')
const { isFsJailInstalled, isPathUnderSafe } = await import('./fsJail.ts')
const { isNetworkLockInstalled } = await import('./networkLock.ts')

let failed = 0
function check(cond, label) {
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}

resetRpcSandboxHook()
const noop = applyRpcSandboxHookFromEnv({})
check(noop.network === false && noop.fs === false, 'empty env → no-op')
check(!isFsJailInstalled(), 'fsJail not installed after no-op')
check(!isNetworkLockInstalled(), 'networkLock not installed after no-op')

const bogus = applyRpcSandboxHookFromEnv({
  FATIAO_PROXY_PORT: 'x',
  FATIAO_NETWORK_ALLOWLIST: '{',
  FATIAO_FS_ROOTS: 'not-json',
  FATIAO_SANDBOX_HARDENING: '1',
})
check(bogus.network === false && bogus.fs === false, 'invalid JSON → no-op')

const root = mkdtempSync(join(tmpdir(), 'fatiao-rpc-hook-'))
try {
  const applied = applyRpcSandboxHookFromEnv({
    FATIAO_FS_ROOTS: JSON.stringify([root]),
    FATIAO_SANDBOX_HARDENING: '1',
  })
  check(applied.fs === true, 'FATIAO_FS_ROOTS + hardening=1 → installFsJail')
  check(isFsJailInstalled(), 'isFsJailInstalled after apply')
  check(isPathUnderSafe(join(root, 'a.txt'), root), 'write under root is allowed by jail')

  const disabled = applyRpcSandboxHookFromEnv({
    FATIAO_FS_ROOTS: JSON.stringify([root]),
    FATIAO_SANDBOX_HARDENING: '0',
  })
  check(disabled.fs === false, 'hardening=0 does not re-install (already on or skipped)')
} finally {
  resetRpcSandboxHook()
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

check(!isFsJailInstalled(), 'fsJail uninstalled in finally')

if (failed) {
  console.error(`rpcSandboxHook.selfcheck FAILED (${failed})`)
  process.exit(1)
}
console.log('rpcSandboxHook.selfcheck PASSED')
