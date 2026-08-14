#!/usr/bin/env node
/**
 * tokenSelfTest selfcheck — run:
 *   node apps/desktop/src/main/agent/sandbox/tokenSelfTest.selfcheck.mjs
 *
 * Exercises the REAL pure token-hardening mismatch logic (verifyTokenHardening
 * via its injectable `read` seam) and the REAL run-path policy (resolveRunPath)
 * under Node typeless ESM. winToken.ts imports `koffi` (native module) at the
 * top for the platform-gated call path — the load hook stubs it, matching
 * winToken.flags.selfcheck.mjs. agentIpc.ts is imported for resolveRunPath and
 * needs the same electron + subagentStore stubs as agentIpc.sender.selfcheck.mjs.
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(pathToFileURL(join(process.cwd(), 'packages/shared/src/index.ts')).href, context)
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
  load(url, context, nextLoad) {
    if (url.includes('/node_modules/koffi/')) {
      return {
        format: 'module',
        source: `
          const stub = new Proxy(function () {}, {
            get(_target, prop) {
              if (prop === 'sizeof') return () => 16
              if (prop === 'decode') return { string16: () => '' }
              return function () { return {} }
            },
            apply() { return {} }
          })
          export default stub
        `,
        shortCircuit: true,
      }
    }
    if (url.includes('/node_modules/electron/')) {
      return {
        format: 'module',
        source: 'export const ipcMain = {}; export const BrowserWindow = class {};',
        shortCircuit: true,
      }
    }
    if (url.includes('/agent/subagent/subagentStore.ts')) {
      return {
        format: 'module',
        source: 'export function cancelAllSubagents() {}',
        shortCircuit: true,
      }
    }
    return nextLoad(url, context)
  },
})

const {
  verifyTokenHardening,
  EVERYONE_SID,
  ADMINISTRATORS_SID,
  LOW_INTEGRITY_SID,
  SE_GROUP_USE_FOR_DENY_ONLY,
} = await import('./winToken.ts')

const { resolveRunPath } = await import('../../agentIpc.ts')

// winToken.ts keeps SE_GROUP_LOGON_ID private; the selfcheck needs it to
// build a synthetic logon-SID group entry (same value as winToken.ts line 50).
const SE_GROUP_LOGON_ID = 0xC0000000

let failed = 0

function check(cond, label) {
  if (cond) {
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label)
  }
}

const logon = { sid: 'S-1-5-5-0-123456', attributes: SE_GROUP_LOGON_ID }
const everyone = { sid: EVERYONE_SID, attributes: 0 }
const adminsDenyOnly = { sid: ADMINISTRATORS_SID, attributes: SE_GROUP_USE_FOR_DENY_ONLY }
const adminsEnabled = { sid: ADMINISTRATORS_SID, attributes: 0 }

// ── token self-test: IL mismatch ─────────────────────────────────────────
const ilMismatch = verifyTokenHardening(
  { mode: 'workspace-write', elevatedAllowed: false },
  {
    userSid: 'S-1-5-21-user',
    integritySid: 'S-1-16-8192', // Medium, not Low
    groups: [logon, everyone, adminsDenyOnly],
  },
)
check(
  !ilMismatch.ok && ilMismatch.mismatches.some((m) => m.includes('integrity level not low')),
  'IL mismatch detected',
)

// ── token self-test: missing restricting SID ─────────────────────────────
const missingRestrict = verifyTokenHardening(
  { mode: 'workspace-write', elevatedAllowed: false },
  {
    userSid: 'S-1-5-21-user',
    integritySid: LOW_INTEGRITY_SID,
    groups: [adminsDenyOnly], // no logon SID, no Everyone
  },
)
check(
  !missingRestrict.ok && missingRestrict.mismatches.includes('restricting SID missing'),
  'missing restricting SID detected',
)

// ── token self-test: admin present (enabled, not deny-only) ──────────────
const adminPresent = verifyTokenHardening(
  { mode: 'workspace-write', elevatedAllowed: false },
  {
    userSid: 'S-1-5-21-user',
    integritySid: LOW_INTEGRITY_SID,
    groups: [logon, everyone, adminsEnabled],
  },
)
check(
  !adminPresent.ok && adminPresent.mismatches.includes('administrators group enabled'),
  'admin present (enabled) detected',
)

// ── token self-test: hardened token passes ───────────────────────────────
const hardened = verifyTokenHardening(
  { mode: 'workspace-write', elevatedAllowed: false },
  {
    userSid: 'S-1-5-21-user',
    integritySid: LOW_INTEGRITY_SID,
    groups: [logon, everyone, adminsDenyOnly],
  },
)
check(hardened.ok && hardened.mismatches.length === 0, 'hardened token passes')

// ── token self-test: elevatedAllowed skips the low-IL requirement ────────
const elevatedOk = verifyTokenHardening(
  { mode: 'danger-full-access', elevatedAllowed: true },
  {
    userSid: 'S-1-5-21-user',
    integritySid: 'S-1-16-12288', // High — allowed when elevatedAllowed
    groups: [logon, everyone],
  },
)
check(elevatedOk.ok, 'elevatedAllowed skips low-IL requirement')

// ── run-path policy ──────────────────────────────────────────────────────
check(resolveRunPath('read-only', false, false) === 'worker', 'read-only → worker')
check(resolveRunPath('read-only', true, false) === 'worker', 'read-only + agentSandbox true → worker (forced)')
check(resolveRunPath('workspace-write', false, false) === 'worker', 'workspace-write → worker')
check(
  resolveRunPath('danger-full-access', false, false) === 'in-process',
  'dfa + not elevated + agentSandbox false → in-process',
)
check(
  resolveRunPath('danger-full-access', true, false) === 'worker',
  'dfa + not elevated + agentSandbox true → worker',
)
check(resolveRunPath('danger-full-access', false, true) === 'refuse', 'dfa + elevated → refuse')
check(
  resolveRunPath('danger-full-access', true, true) === 'refuse',
  'dfa + elevated + agentSandbox true → refuse',
)
check(
  resolveRunPath('danger-full-access', false, null) === 'in-process',
  'dfa + unknown elevation → in-process',
)

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
