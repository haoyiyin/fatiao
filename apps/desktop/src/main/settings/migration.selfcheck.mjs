#!/usr/bin/env node
/**
 * Settings migration selfcheck — run with plain Node from repository root.
 * Exercises versionless settings upgrade through the real settings store.
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, writeFileSync } from 'node:fs'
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

// ── v1 (versionless) still upgrades ──
const v1Root = mkdtempSync(join(tmpdir(), 'fatiao-settings-v1-'))
writeSettings(v1Root, { agentSandbox: true, agentMemory: false, customModels: [] })
settings.setSettingsDataRoot(v1Root)
const v1 = settings.getMainSettings()
check(v1.version === 2, 'v1 settings load → version 2')

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
