#!/usr/bin/env node
/**
 * winToken flags + restricting-list selfcheck — run:
 *   node apps/desktop/src/main/agent/sandbox/winToken.flags.selfcheck.mjs
 *
 * Exercises the REAL pure helpers (tokenFlags, denyAdminEnabled,
 * buildRestrictingList, buildSidsToDisable, isTokenElevated,
 * buildDefaultDaclBytes, rewriteTempEnv)
 * via Node typeless ESM. winToken.ts
 * imports `koffi` (native module) at the top for the platform-gated call path —
 * the load hook stubs it, matching agentIpc.sender.selfcheck.mjs. Only the pure
 * helpers are exercised here; the koffi call path is Windows-only and covered by
 * the typecheck.
 */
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
  load(url, context, nextLoad) {
    if (url.includes('/node_modules/koffi/')) {
      return {
        format: 'module',
        source: `
          const stub = new Proxy(function () {}, {
            get(_target, prop) {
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
    return nextLoad(url, context)
  },
})

const {
  tokenFlags,
  denyAdminEnabled,
  parseTokenFlagMask,
  buildRestrictingList,
  buildSidsToDisable,
  EVERYONE_SID,
  ADMINISTRATORS_SID,
  SE_GROUP_USE_FOR_DENY_ONLY,
  isTokenElevated,
  buildDefaultDaclBytes,
  rewriteTempEnv,
} = await import('./winToken.ts')

let failed = 0

function check(cond, label) {
  if (cond) {
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label)
  }
}

const DISABLE_MAX_PRIVILEGE = 0x1
const SANDBOX_INERT = 0x2
const WRITE_RESTRICTED = 0x8
const GENERIC_ALL = 0x10000000

// ── flags ────────────────────────────────────────────────────────────────
check(tokenFlags() === DISABLE_MAX_PRIVILEGE, 'tokenFlags() = 0x1 (default)')
check(tokenFlags(0x1) === 0x1, 'tokenFlags(0x1) === 0x1')
check(tokenFlags(0xf) === 0xf, 'tokenFlags(0xf) === 0xf (mask override)')
check(tokenFlags(0xd) === 0xd, 'tokenFlags(0xd) === 0xd (mask override)')
check(parseTokenFlagMask(undefined) === undefined, 'parseTokenFlagMask(undefined) = undefined')
check(parseTokenFlagMask('') === undefined, 'parseTokenFlagMask(empty) = undefined')
check(parseTokenFlagMask('0x5') === 0x5, 'parseTokenFlagMask(0x5) = 5')
check(parseTokenFlagMask('5') === 0x5, 'parseTokenFlagMask(5 hex) = 5')
check(parseTokenFlagMask('zz') === undefined, 'parseTokenFlagMask(zz) = undefined')

// ── deny-admin opt-in (SidsToDisable is OFF by default) ─────────────────
check(denyAdminEnabled({}) === false, 'denyAdminEnabled({}) = false (default)')
check(denyAdminEnabled({ FATIAO_TOKEN_DENY_ADMIN: '0' }) === false, 'denyAdminEnabled(0) = false')
check(
  denyAdminEnabled({ FATIAO_TOKEN_DENY_ADMIN: '1' }) === true,
  'denyAdminEnabled(1) = true',
)
check(
  denyAdminEnabled() === (process.env.FATIAO_TOKEN_DENY_ADMIN === '1'),
  'denyAdminEnabled() reads process.env by default',
)

const logonSid = 'S-1-5-5-0-123456'
const workspaceSid = 'S-1-5-21-100'
const tempSid = 'S-1-5-21-200'

// ── read-only list ───────────────────────────────────────────────────────
const ro = buildRestrictingList('read-only', { logonSid, workspaceSid, tempSid })
check(ro.length === 2, 'read-only list length is 2')
check(
  ro[0].sid === logonSid && ro[0].attributes === 0,
  'read-only[0] = logonSid, attributes 0',
)
check(
  ro[1].sid === EVERYONE_SID && ro[1].attributes === 0,
  'read-only[1] = Everyone, attributes 0',
)
check(
  !ro.some((e) => e.sid === ADMINISTRATORS_SID),
  'read-only list excludes Admins',
)

// ── workspace-write list ─────────────────────────────────────────────────
const ww = buildRestrictingList('workspace-write', { logonSid, workspaceSid, tempSid })
check(ww.length === 4, 'workspace-write list length is 4')
check(
  ww[0].sid === logonSid &&
    ww[1].sid === EVERYONE_SID &&
    ww[2].sid === workspaceSid &&
    ww[3].sid === tempSid,
  'workspace-write allowlist = [logon, Everyone, workspace, temp]',
)
check(
  !ww.some((e) => e.sid === ADMINISTRATORS_SID),
  'workspace-write list excludes Admins',
)

// ── workspace-write with no workspace/temp SIDs (current spawn default) ───
const wwPartial = buildRestrictingList('workspace-write', { logonSid })
check(
  wwPartial.length === 2 &&
    wwPartial[0].sid === logonSid &&
    wwPartial[1].sid === EVERYONE_SID,
  'workspace-write without workspace/temp = [logon, Everyone]',
)

// ── danger-full-access list (no deny-only) ───────────────────────────────
const dfa = buildRestrictingList('danger-full-access', { logonSid })
check(
  dfa.length === 2 && dfa[0].sid === logonSid && dfa[1].sid === EVERYONE_SID,
  'danger-full-access list = [logon, Everyone] (no deny-only Admins)',
)

// ── SidsToDisable (Administrators deny-only) ───────────────────────────────
const disable = buildSidsToDisable()
check(disable.length === 1, 'buildSidsToDisable length is 1')
check(
  disable[0].sid === ADMINISTRATORS_SID &&
    disable[0].attributes === SE_GROUP_USE_FOR_DENY_ONLY,
  'buildSidsToDisable[0] = Admins deny-only (0x10)',
)

// ── elevation predicate ──────────────────────────────────────────────────
check(isTokenElevated(0) === false, 'isTokenElevated(0) = false')
check(isTokenElevated(1) === true, 'isTokenElevated(1) = true')
check(isTokenElevated(0xffffffff) === true, 'isTokenElevated(0xFFFFFFFF) = true')

// ── default DACL bytes ───────────────────────────────────────────────────
// S-1-5-32: Revision 1, SubAuthorityCount 1, Authority 5, SubAuthority 32.
const fakeSid = Buffer.from([1, 1, 0, 0, 0, 0, 0, 5, 0x20, 0, 0, 0])
const dacl = buildDefaultDaclBytes(fakeSid)
check(dacl.readUInt8(0) === 2, 'DACL AclRevision = 2')
check(dacl.readUInt16LE(2) === 8 + (8 + fakeSid.length), 'DACL AclSize = 8 + aceSize')
check(dacl.readUInt16LE(4) === 1, 'DACL AceCount = 1')
check(dacl.readUInt8(8) === 0, 'DACL AceType = ACCESS_ALLOWED_ACE_TYPE')
check(dacl.readUInt16LE(10) === 8 + fakeSid.length, 'DACL AceSize = 8 + sidLen')
check(dacl.readUInt32LE(12) === GENERIC_ALL, 'DACL Mask = GENERIC_ALL')
check(dacl.subarray(16).equals(fakeSid), 'DACL SidStart = restricting SID bytes')

// ── env rewrite ──────────────────────────────────────────────────────────
const envIn = { PATH: 'C:\\x', TEMP: 'C:\\old', TMP: 'C:\\old2' }
const envOut = rewriteTempEnv(envIn, 'C:\\private')
check(
  envOut.TEMP === 'C:\\private' &&
    envOut.TMP === 'C:\\private' &&
    envOut.TMPDIR === 'C:\\private',
  'rewriteTempEnv rewrites TEMP/TMP/TMPDIR',
)
check(envOut.PATH === 'C:\\x', 'rewriteTempEnv preserves other vars')

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
