#!/usr/bin/env node
/**
 * migration selfcheck — run:
 *   node apps/desktop/src/main/settings/migration.selfcheck.mjs
 *
 * Exercises the REAL settings store (v1→v2 defaultPermission migration) and the
 * REAL renderer session-permission lazy mapper via Node typeless ESM. Import
 * mechanism copied from permissionSchemas.selfcheck.mjs: @fatiao/shared resolves
 * through the apps/desktop/node_modules symlink to packages/shared (exports "." →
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
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}

// ── settings v1 (versionless, no defaultPermission) → v2 with default ──
const rootV1 = mkdtempSync(join(tmpdir(), 'fatiao-settings-v1-'))
writeFileSync(
  join(rootV1, 'settings.json'),
  JSON.stringify({
    agentSandbox: true,
    agentMemory: false,
    agentSelfImprove: true,
    sandboxNetwork: 'open',
    sandboxHardening: false,
    customModels: [],
  }),
  'utf-8',
)
settings.setSettingsDataRoot(rootV1)
const s1 = settings.getMainSettings()
check(s1.version === 2, 'v1 settings load → version 2')
check(
  s1.defaultPermission?.sandbox === 'workspace-write' && s1.defaultPermission?.approval === 'ask',
  'v1 settings load → defaultPermission {workspace-write, ask}',
)
check(
  s1.agentSandbox === true && s1.agentMemory === false && s1.sandboxNetwork === 'open',
  'v1 fields preserved losslessly',
)
settings.setMainSettings({})
const disk1 = JSON.parse(readFileSync(join(rootV1, 'settings.json'), 'utf-8'))
check(disk1.version === 2, 'v1 settings save writes version 2')
check(disk1.defaultPermission?.sandbox === 'workspace-write', 'v1 settings save writes defaultPermission')

// ── explicit version:1 file (real v1 shape) also upgrades ──
const rootV1b = mkdtempSync(join(tmpdir(), 'fatiao-settings-v1b-'))
writeFileSync(
  join(rootV1b, 'settings.json'),
  JSON.stringify({ version: 1, agentSandbox: false, customModels: [] }),
  'utf-8',
)
settings.setSettingsDataRoot(rootV1b)
const s1b = settings.getMainSettings()
check(s1b.version === 2, 'explicit version:1 file loads → version 2')
check(s1b.defaultPermission?.approval === 'ask', 'explicit version:1 file → defaultPermission filled')

// ── v2 file with defaultPermission re-reads losslessly ──
const rootV2 = mkdtempSync(join(tmpdir(), 'fatiao-settings-v2-'))
writeFileSync(
  join(rootV2, 'settings.json'),
  JSON.stringify({
    version: 2,
    agentSandbox: false,
    agentMemory: true,
    agentSelfImprove: false,
    sandboxNetwork: 'locked',
    sandboxHardening: true,
    defaultPermission: { sandbox: 'read-only', approval: 'never' },
    customModels: [],
  }),
  'utf-8',
)
settings.setSettingsDataRoot(rootV2)
const s2 = settings.getMainSettings()
check(s2.version === 2 && s2.agentSelfImprove === false, 'v2 settings load losslessly')
check(
  s2.defaultPermission?.sandbox === 'read-only' && s2.defaultPermission?.approval === 'never',
  'v2 defaultPermission re-read losslessly',
)

// ── session permission lazy migration ──
const dflt = storage.migratePermissionMode('default')
check(
  dflt?.sandbox === 'workspace-write' && dflt?.approval === 'ask',
  "session 'default' → {workspace-write, ask}",
)
const full = storage.migratePermissionMode('full')
check(
  full?.sandbox === 'danger-full-access' && full?.approval === 'ask',
  "session 'full' → {danger-full-access, ask}",
)
const cfg = storage.migratePermissionMode({ sandbox: 'read-only', approval: 'never' })
check(
  cfg?.sandbox === 'read-only' && cfg?.approval === 'never',
  'already-config session passes through',
)
check(storage.migratePermissionMode(undefined) === undefined, 'missing session permission → undefined')

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
