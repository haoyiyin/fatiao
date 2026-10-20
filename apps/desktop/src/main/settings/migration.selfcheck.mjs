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

// ── a malformed azureEndpoint costs only the endpoint, not the profile ──
// One bad value used to make MainSettingsSchema.parse throw, so loadFromDisk fell back to
// DEFAULT_SETTINGS: customModels vanished and agentSandbox flipped back on. A single
// hand-edited digit must not reset every unrelated setting.
const GOOD_MODEL = { id: 'm1', name: 'M1', baseUrl: 'https://api.example.com/v1', modelId: 'm1' }
const MALFORMED_ENDPOINTS = [
  ['endpoint is a number', { endpoint: 123 }],
  ['endpoint is null', { endpoint: null }],
  ['azureEndpoint is a string', 'not-an-object'],
  ['azureEndpoint is an array', [1]],
  ['deploymentMap is a number', { endpoint: 'https://r.openai.azure.com', deploymentMap: 5 }],
]
for (const [label, azureEndpoint] of MALFORMED_ENDPOINTS) {
  const root = mkdtempSync(join(tmpdir(), 'fatiao-settings-azure-'))
  writeSettings(root, { version: 2, agentSandbox: false, agentSelfImprove: false, customModels: [GOOD_MODEL], azureEndpoint })
  settings.setSettingsDataRoot(root)
  const s = settings.getMainSettings()
  check(s.customModels.length === 1, `${label}: customModels survives`)
  check(s.agentSandbox === false, `${label}: agentSandbox keeps the user's value`)
  check(s.azureEndpoint === undefined, `${label}: the bad endpoint is dropped, not the file`)
}

// a well-formed endpoint still round-trips (the guard must not swallow valid input)
{
  const root = mkdtempSync(join(tmpdir(), 'fatiao-settings-azure-ok-'))
  writeSettings(root, {
    version: 2,
    agentSandbox: false,
    customModels: [GOOD_MODEL],
    azureEndpoint: { endpoint: 'https://r.openai.azure.com', apiVersion: 'v1' },
  })
  settings.setSettingsDataRoot(root)
  const s = settings.getMainSettings()
  check(s.azureEndpoint?.endpoint === 'https://r.openai.azure.com', 'a valid azureEndpoint still loads')
  check(s.azureEndpoint?.apiVersion === 'v1', '…with its apiVersion')
  check(s.customModels.length === 1, '…and the rest of the file is untouched')
}

console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
