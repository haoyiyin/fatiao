#!/usr/bin/env node
/**
 * tokenSelfTest selfcheck — run:
 *   node apps/desktop/src/main/agent/sandbox/tokenSelfTest.selfcheck.mjs
 *
 * Exercises the REAL pure token-hardening mismatch logic (verifyTokenHardening
 * via its injectable `read` seam) and the REAL run-path policy (resolveRunPath)
 * under Node typeless ESM. The token must be low integrity and Administrators
 * deny-only, so verifyTokenHardening checks logon+Everyone presence, a low
 * TokenIntegrityLevel SID, and Administrators deny-only. winToken.ts imports
 * `koffi` (native
 * module) at the top for the platform-gated call path — the load hook stubs it,
 * matching winToken.flags.selfcheck.mjs. agentIpc.ts is imported for
 * resolveRunPath and needs the same electron + subagentStore stubs.
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'

// Token hardening (winToken.ts) is Windows-only: on non-win32
// verifyTokenHardening returns { ok: true, mismatches: [] }, so the
// failure-mode assertions below would spuriously FAIL on macos/ubuntu CI.
// Self-gate: skip + exit 0 on other platforms; win32 behavior is unchanged.
if (process.platform !== 'win32') {
  console.log(`SKIP: token hardening is Windows-only; skipping on ${process.platform}`)
  process.exit(0)
}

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
        source:
          'export const ipcMain = {};\n' +
          'export const dialog = {};\n' +
          'export const BrowserWindow = class {};',
        shortCircuit: true,
      }
    }
    if (url.includes('/agent/subagent/subagentStore.ts')) {
      return {
        format: 'module',
        source:
          'export function cancelAllSubagents() {}\n' +
          // sessionIpc.ts imports clearSubagentSession from subagentStore.ts;
          // provide a matching minimal stub (real signature: (sessionId: string) => void).
          'export function clearSubagentSession(sessionId) {}',
        shortCircuit: true,
      }
    }
    return nextLoad(url, context)
  },
})

const {
  verifyTokenHardening,
  LOW_INTEGRITY_SID,
  EVERYONE_SID,
  ADMINISTRATORS_SID,
  SE_GROUP_USE_FOR_DENY_ONLY,
} = await import('./winToken.ts')

const { resolveRunPath } = await import('../../agentIpc.ts')

// winToken.ts keeps SE_GROUP_LOGON_ID private; the selfcheck needs it to
// build a synthetic logon-SID group entry (same value as winToken.ts).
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

// ── token self-test: missing restricting SID ─────────────────────────────
const missingRestrict = verifyTokenHardening({
  userSid: 'S-1-5-21-user',
  groups: [adminsDenyOnly], // no logon SID, no Everyone
})
check(
  !missingRestrict.ok && missingRestrict.mismatches.includes('restricting SID missing'),
  'missing restricting SID detected',
)

// ── token self-test: admin present (enabled, not deny-only) ──────────────
const adminPresent = verifyTokenHardening({
  userSid: 'S-1-5-21-user',
  groups: [logon, everyone, adminsEnabled],
})
check(
  !adminPresent.ok && adminPresent.mismatches.includes('administrators group enabled'),
  'admin present (enabled) detected',
)

// ── token self-test: hardened token passes (low IL + Admins deny-only) ──
const hardened = verifyTokenHardening({
  userSid: 'S-1-5-21-user',
  integritySid: LOW_INTEGRITY_SID,
  groups: [logon, everyone, adminsDenyOnly],
})
check(hardened.ok && hardened.mismatches.length === 0, 'hardened token passes')

// ── token self-test: non-low integrity level detected ──
const wrongIntegrity = verifyTokenHardening({
  userSid: 'S-1-5-21-user',
  integritySid: 'S-1-16-12288', // High integrity
  groups: [logon, everyone, adminsDenyOnly],
})
check(
  !wrongIntegrity.ok &&
    wrongIntegrity.mismatches.includes('integrity level not low (got S-1-16-12288)'),
  'non-low integrity level detected',
)

// ── token self-test: Admins absent is fine (deny-only enforced only when present) ──
const noAdmin = verifyTokenHardening({
  userSid: 'S-1-5-21-user',
  integritySid: LOW_INTEGRITY_SID,
  groups: [logon, everyone],
})
check(noAdmin.ok, 'full-access token without Admins group passes')

// ── run-path policy ──────────────────────────────────────────────────────
check(resolveRunPath(false, true) === 'sandboxed-worker', 'elevated → sandboxed-worker')
check(resolveRunPath(true, false) === 'sandboxed-worker', 'sandbox enabled → sandboxed-worker')
check(resolveRunPath(false, false) === 'inproc', 'sandbox disabled → inproc')
check(resolveRunPath(true, null) === 'sandboxed-worker', 'elevated unknown + sandbox → sandboxed-worker')
check(resolveRunPath(false, null) === 'inproc', 'elevated unknown + no sandbox → inproc')

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
