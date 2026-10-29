#!/usr/bin/env node
/**
 * tokenSelfTest selfcheck — run:
 *   node apps/desktop/src/main/agent/sandbox/tokenSelfTest.selfcheck.mjs
 *
 * Exercises the REAL pure token-hardening mismatch logic (evaluateTokenHardening,
 * the function verifyTokenHardening delegates to on win32) and the REAL run-path
 * policy (resolveRunPath) under Node typeless ESM. Contract: the token must be
 * low integrity and carry the logon-session SID; Administrators deny-only is
 * opt-in (FATIAO_TOKEN_DENY_ADMIN=1), so an enabled Administrators group passes
 * by default while the flag-on shape must actually be deny-only (asserted via
 * the evaluateTokenHardening opts seam, no env mutation).
 * winToken.ts imports `koffi` (native module) at the top for the platform-gated
 * call path — the load hook stubs it, matching winToken.flags.selfcheck.mjs.
 * agentIpc.ts is imported for resolveRunPath and needs the same electron +
 * subagentStore stubs.
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'

// File-relative so the hook resolves from the repo root (run-selfchecks) and
// from apps/desktop alike.
const sharedIndexTs = join(
  import.meta.dirname,
  '../../../../../../packages/shared/src/index.ts',
)

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(pathToFileURL(sharedIndexTs).href, context)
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
    return nextLoad(url, context)
  },
})

const {
  verifyTokenHardening,
  evaluateTokenHardening,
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

// verifyTokenHardening is platform-gated (non-win32 returns { ok: true }), so
// the pure mismatch cases below exercise evaluateTokenHardening directly — the
// exact function verifyTokenHardening delegates to on win32. That keeps the
// fail-closed semantics covered on every platform.
const evaluate = evaluateTokenHardening

// ── token self-test: missing logon/Everyone SID ──────────────────────────
const missingRestrict = evaluate({
  userSid: 'S-1-5-21-user',
  groups: [adminsDenyOnly], // no logon SID, no Everyone
})
check(
  !missingRestrict.ok && missingRestrict.mismatches.includes('logon/Everyone SID missing'),
  'missing logon/Everyone SID detected',
)

// ── token self-test: logon SID missing (Everyone present) ────────────────
const missingLogon = evaluate({
  userSid: 'S-1-5-21-user',
  integritySid: LOW_INTEGRITY_SID,
  groups: [everyone, adminsDenyOnly], // no logon-session SID
})
check(
  !missingLogon.ok && missingLogon.mismatches.includes('logon/Everyone SID missing'),
  'missing logon SID detected',
)

// ── token self-test: admin present (enabled, not deny-only) passes by default ───
// The Administrators deny-only entry is opt-in (FATIAO_TOKEN_DENY_ADMIN=1):
// Low IL + logon SID is the default contract, so an enabled Admins group is fine.
// Explicit denyAdmin:false keeps this deterministic if the A/B env switch is set.
const adminPresent = evaluate(
  {
    userSid: 'S-1-5-21-user',
    integritySid: LOW_INTEGRITY_SID,
    groups: [logon, everyone, adminsEnabled],
  },
  { denyAdmin: false },
)
check(adminPresent.ok && adminPresent.mismatches.length === 0, 'admin present (enabled) passes')

// ── token self-test: hardened token passes (low IL + logon/Everyone) ──
const hardened = evaluate({
  userSid: 'S-1-5-21-user',
  integritySid: LOW_INTEGRITY_SID,
  groups: [logon, everyone, adminsDenyOnly],
})
check(hardened.ok && hardened.mismatches.length === 0, 'hardened token passes')

// ── token self-test: non-low integrity level detected ──
const wrongIntegrity = evaluate({
  userSid: 'S-1-5-21-user',
  integritySid: 'S-1-16-12288', // High integrity
  groups: [logon, everyone, adminsDenyOnly],
})
check(
  !wrongIntegrity.ok &&
    wrongIntegrity.mismatches.includes('integrity level not low (got S-1-16-12288)'),
  'non-low integrity level detected',
)

// ── token self-test: Admins absent is fine by default ──
const noAdmin = evaluate(
  {
    userSid: 'S-1-5-21-user',
    integritySid: LOW_INTEGRITY_SID,
    groups: [logon, everyone],
  },
  { denyAdmin: false },
)
check(noAdmin.ok, 'full-access token without Admins group passes')

// ── conditional invariant: FATIAO_TOKEN_DENY_ADMIN=1 requires deny-only Admins ──
const DENY_ONLY_MISMATCH = 'administrators group missing or not deny-only (FATIAO_TOKEN_DENY_ADMIN=1)'

// (a) denyAdmin:true + Admins present but enabled → mismatch (must fail)
const denyAdminEnabledAdmins = evaluate(
  {
    userSid: 'S-1-5-21-user',
    integritySid: LOW_INTEGRITY_SID,
    groups: [logon, everyone, adminsEnabled],
  },
  { denyAdmin: true },
)
check(
  !denyAdminEnabledAdmins.ok && denyAdminEnabledAdmins.mismatches.includes(DENY_ONLY_MISMATCH),
  'denyAdmin=true + Admins enabled detected',
)

// (b) denyAdmin:true + Admins present deny-only → pass
const denyAdminDenyOnlyAdmins = evaluate(
  {
    userSid: 'S-1-5-21-user',
    integritySid: LOW_INTEGRITY_SID,
    groups: [logon, everyone, adminsDenyOnly],
  },
  { denyAdmin: true },
)
check(
  denyAdminDenyOnlyAdmins.ok && denyAdminDenyOnlyAdmins.mismatches.length === 0,
  'denyAdmin=true + Admins deny-only passes',
)

// (c) denyAdmin:true + Admins absent → mismatch (must fail)
const denyAdminNoAdmins = evaluate(
  {
    userSid: 'S-1-5-21-user',
    integritySid: LOW_INTEGRITY_SID,
    groups: [logon, everyone],
  },
  { denyAdmin: true },
)
check(
  !denyAdminNoAdmins.ok && denyAdminNoAdmins.mismatches.includes(DENY_ONLY_MISMATCH),
  'denyAdmin=true + Admins absent detected',
)

// (d) denyAdmin:false + Admins present enabled → pass (guards against the
// pre-6e6549e false positive this rework must not reintroduce)
const denyAdminOffEnabledAdmins = evaluate(
  {
    userSid: 'S-1-5-21-user',
    integritySid: LOW_INTEGRITY_SID,
    groups: [logon, everyone, adminsEnabled],
  },
  { denyAdmin: false },
)
check(
  denyAdminOffEnabledAdmins.ok && denyAdminOffEnabledAdmins.mismatches.length === 0,
  'denyAdmin=false + Admins enabled passes',
)

// ── win32 only: the read seam delegates to the pure evaluator ────────────
if (process.platform === 'win32') {
  const read = {
    userSid: 'S-1-5-21-user',
    integritySid: LOW_INTEGRITY_SID,
    groups: [logon, everyone, adminsEnabled],
  }
  const viaSeam = verifyTokenHardening(read)
  const pure = evaluate(read)
  check(
    viaSeam.ok === pure.ok &&
      viaSeam.mismatches.join('|') === pure.mismatches.join('|'),
    'verifyTokenHardening delegates to evaluateTokenHardening',
  )
  const viaSeamOpts = verifyTokenHardening(read, { denyAdmin: true })
  const pureOpts = evaluate(read, { denyAdmin: true })
  check(
    viaSeamOpts.ok === pureOpts.ok &&
      viaSeamOpts.mismatches.join('|') === pureOpts.mismatches.join('|'),
    'verifyTokenHardening passes opts through to evaluateTokenHardening',
  )
} else {
  console.log(`SKIP: verifyTokenHardening read-seam delegation is win32-only (${process.platform})`)
}

// ── run-path policy (sandbox off → inproc even if elevated) ─────────────
check(resolveRunPath(false, true) === 'inproc', 'sandbox off + elevated → inproc')
check(resolveRunPath(true, false) === 'sandboxed-worker', 'sandbox enabled → sandboxed-worker')
check(resolveRunPath(false, false) === 'inproc', 'sandbox disabled → inproc')
check(resolveRunPath(true, null) === 'sandboxed-worker', 'elevated unknown + sandbox → sandboxed-worker')
check(resolveRunPath(false, null) === 'inproc', 'elevated unknown + no sandbox → inproc')

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
