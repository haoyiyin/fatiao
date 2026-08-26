#!/usr/bin/env node
/**
 * migration selfcheck — run:
 *   node apps/desktop/src/main/settings/migration.selfcheck.mjs
 *
 * Exercises the REAL settings store v2→v3 permission migration (three-tier
 * sandbox+approval collapses to two-tier approval) and the REAL renderer
 * session-permission lazy mapper via Node typeless ESM. Import mechanism
 * copied from permissionSchemas.selfcheck.mjs: @fatiao/shared resolves through
 * the apps/desktop/node_modules symlink to packages/shared (exports "." →
 * src/index.ts); shared/src uses extensionless relative specifiers, which plain
 * node ESM cannot resolve — the resolve hook maps those to `.ts`.
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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

const settings = await import('./store.ts')
const storage = await import('../../renderer/src/state/storage.ts')

let failed = 0
function check(cond, label) {
  if (cond) {
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label)
  }
}

function writeSettings(root, obj) {
  writeFileSync(join(root, 'settings.json'), JSON.stringify(obj), 'utf-8')
}
function readSettings(root) {
  return JSON.parse(readFileSync(join(root, 'settings.json'), 'utf-8'))
}

// ── v2 → v3: read-only collapses to {ask}, silent (no notice) ──
const roRoot = mkdtempSync(join(tmpdir(), 'fatiao-settings-ro-'))
writeSettings(roRoot, {
  version: 2,
  agentSandbox: false,
  customModels: [],
  defaultPermission: { sandbox: 'read-only', approval: 'ask' },
})
settings.setSettingsDataRoot(roRoot)
const ro = settings.getMainSettings()
check(ro.version === 2, 'read-only old config loads → version 2')
check(
  ro.defaultPermission?.approval === 'ask' && !('sandbox' in (ro.defaultPermission ?? {})),
  'read-only old config → {approval: ask} (sandbox dropped)',
)
check(ro.migrationNotice === undefined, 'read-only old config sets no migrationNotice (migrates silently)')

// ── v2 → v3: workspace-write also collapses, silent (no notice) ──
const wwRoot = mkdtempSync(join(tmpdir(), 'fatiao-settings-ww-'))
writeSettings(wwRoot, {
  version: 2,
  agentSandbox: false,
  customModels: [],
  defaultPermission: { sandbox: 'workspace-write', approval: 'ask' },
})
settings.setSettingsDataRoot(wwRoot)
const ww = settings.getMainSettings()
check(
  ww.defaultPermission?.approval === 'ask' && !('sandbox' in (ww.defaultPermission ?? {})),
  'workspace-write old config → {approval: ask} (sandbox dropped)',
)
check(ww.migrationNotice === undefined, 'workspace-write old config sets no migrationNotice (migrates silently)')

// ── v2 → v3: danger-full-access drops sandbox with no notice ──
const dfaRoot = mkdtempSync(join(tmpdir(), 'fatiao-settings-dfa-'))
writeSettings(dfaRoot, {
  version: 2,
  agentSandbox: false,
  customModels: [],
  defaultPermission: { sandbox: 'danger-full-access', approval: 'never' },
})
settings.setSettingsDataRoot(dfaRoot)
const dfa = settings.getMainSettings()
check(
  dfa.defaultPermission?.approval === 'never' && !('sandbox' in (dfa.defaultPermission ?? {})),
  'danger-full-access old config → {approval: never} (sandbox dropped)',
)
check(dfa.migrationNotice === undefined, 'danger-full-access old config sets no notice')

// ── already two-tier approval:never is preserved, no notice ──
const neverRoot = mkdtempSync(join(tmpdir(), 'fatiao-settings-never-'))
writeSettings(neverRoot, {
  version: 2,
  agentSandbox: false,
  customModels: [],
  defaultPermission: { approval: 'never' },
})
settings.setSettingsDataRoot(neverRoot)
const never = settings.getMainSettings()
check(
  never.defaultPermission?.approval === 'never' && !('sandbox' in (never.defaultPermission ?? {})),
  'two-tier {approval: never} preserved',
)
check(never.migrationNotice === undefined, 'two-tier config sets no notice')

// ── v1 (versionless) still upgrades and fills defaultPermission ──
const v1Root = mkdtempSync(join(tmpdir(), 'fatiao-settings-v1-'))
writeSettings(v1Root, { agentSandbox: true, agentMemory: false, customModels: [] })
settings.setSettingsDataRoot(v1Root)
const v1 = settings.getMainSettings()
check(v1.version === 2, 'v1 settings load → version 2')
check(
  v1.defaultPermission?.approval === 'ask' && !('sandbox' in (v1.defaultPermission ?? {})),
  'v1 → defaultPermission {approval: ask}',
)

// ── in-memory re-read stays silent; saveToDisk writes cleaned shape; re-migration idempotent ──
settings.setSettingsDataRoot(roRoot)
const roAgain = settings.getMainSettings()
check(roAgain.migrationNotice === undefined, 're-read before save stays silent (no in-memory notice)')
settings.setMainSettings({})
const roDisk = readSettings(roRoot)
check(!('migrationNotice' in roDisk), 'saveToDisk strips migrationNotice')
check(
  roDisk.defaultPermission?.approval === 'ask' && !('sandbox' in roDisk.defaultPermission),
  'saveToDisk writes cleaned defaultPermission',
)
settings.setSettingsDataRoot(roRoot) // invalidate cache → re-read cleaned disk
const roRe = settings.getMainSettings()
check(roRe.migrationNotice === undefined, 're-migration idempotent (no notice on cleaned shape)')

// ── session permission lazy migration ──
const dflt = storage.migratePermissionMode('default')
check(dflt?.approval === 'ask' && !('sandbox' in (dflt ?? {})), "session 'default' → {approval: ask}")
const full = storage.migratePermissionMode('full')
check(full?.approval === 'never' && !('sandbox' in (full ?? {})), "session 'full' → {approval: never}")
const legacyCfg = storage.migratePermissionMode({ sandbox: 'workspace-write', approval: 'never' })
check(
  legacyCfg?.approval === 'never' && !('sandbox' in (legacyCfg ?? {})),
  'session config with sandbox → approval preserved, sandbox dropped',
)
const cfg = storage.migratePermissionMode({ approval: 'ask' })
check(
  cfg?.approval === 'ask' && !('sandbox' in (cfg ?? {})),
  'already-two-tier session config passes through',
)
check(storage.migratePermissionMode(undefined) === undefined, 'missing session permission → undefined')

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
