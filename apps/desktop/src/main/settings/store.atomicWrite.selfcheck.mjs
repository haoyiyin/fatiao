#!/usr/bin/env node
// ponytail: retries transient Windows rename locks; does not serialize independent processes.
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installTsHooks } from '../../../scripts/selfcheckHarness.mjs'

installTsHooks()

const {
  atomicWriteFileSync,
  setSettingsDataRoot,
  getSharingSettings,
  setSharingSettings,
  getMainSettings,
  SharingSettingsSchema,
} = await import('./store.ts')
const dir = mkdtempSync(join(tmpdir(), 'fatiao-atomic-write-'))
try {
  const target = join(dir, 'settings.json')
  let calls = 0
  const delays = []
  atomicWriteFileSync(target, '{"ok":true}', {
    rename(from, to) {
      calls += 1
      if (calls <= 2) {
        const error = new Error('locked')
        error.code = 'EPERM'
        throw error
      }
      return renameSync(from, to)
    },
    sleep(ms) { delays.push(ms) },
  })
  assert.equal(calls, 3)
  assert.deepEqual(delays, [5, 10])
  assert.deepEqual(readdirSync(dir), ['settings.json'])
} finally {
  rmSync(dir, { recursive: true, force: true })
}
// ── sharing excludedModels persistence / sanitization / setSharingSettings semantics ──
{
  const shareDir = mkdtempSync(join(tmpdir(), 'fatiao-sharing-excluded-'))
  try {
    setSettingsDataRoot(shareDir)
    // Round-trip + trimming/dedup/empty-provider removal.
    setSharingSettings({
      excludedModels: {
        'deepseek-oauth': [' model-a ', 'model-a', 'model-b'],
        'chatgpt-api': [],
      },
    })
    let sharing = getSharingSettings()
    assert.deepStrictEqual(sharing.excludedModels, { 'deepseek-oauth': ['model-a', 'model-b'] })
    const rawAfterSet = JSON.parse(readFileSync(join(shareDir, 'settings.json'), 'utf8'))
    assert.deepStrictEqual(rawAfterSet.sharing.excludedModels, { 'deepseek-oauth': ['model-a', 'model-b'] })
    assert.ok(!Object.prototype.hasOwnProperty.call(rawAfterSet.sharing.excludedModels, 'chatgpt-api'), 'empty provider list leaves no husk')

    // Omitting excludedModels (or passing undefined) preserves the current map.
    setSharingSettings({ enabled: true })
    assert.deepStrictEqual(getSharingSettings().excludedModels, { 'deepseek-oauth': ['model-a', 'model-b'] })
    setSharingSettings({ excludedModels: undefined, enabled: false })
    assert.deepStrictEqual(getSharingSettings().excludedModels, { 'deepseek-oauth': ['model-a', 'model-b'] })

    // Providing excludedModels replaces it cleanly (deleted provider keys disappear).
    setSharingSettings({ excludedModels: { 'google-antigravity-acp': ['gemini-4-neon'] } })
    sharing = getSharingSettings()
    assert.deepStrictEqual(sharing.excludedModels, { 'google-antigravity-acp': ['gemini-4-neon'] })
    const replacedRaw = JSON.parse(readFileSync(join(shareDir, 'settings.json'), 'utf8'))
    assert.ok(!Object.prototype.hasOwnProperty.call(replacedRaw.sharing.excludedModels, 'deepseek-oauth'), 'replacement removes cleared provider key')

    // configVersion defaults to 0, persists monotonic integers, and never carries secrets.
    assert.equal(getSharingSettings().configVersion, 0)
    setSharingSettings({
      configVersion: 3,
      secret: 'SECRET_S',
      enrollmentSecret: 'SECRET_E',
      token: 'SECRET_T',
      accessToken: 'SECRET_AT',
      refreshToken: 'SECRET_RT',
      cookie: 'SECRET_CK',
    })
    assert.equal(getSharingSettings().configVersion, 3)
    const versionedRaw = readFileSync(join(shareDir, 'settings.json'), 'utf8')
    for (const leaked of ['SECRET_S', 'SECRET_E', 'SECRET_T', 'SECRET_AT', 'SECRET_RT', 'SECRET_CK']) {
      assert.ok(!versionedRaw.includes(leaked), `secret ${leaked} never persisted`)
    }
    assert.equal(JSON.parse(versionedRaw).sharing.configVersion, 3)

    // Invalid entries are filtered: wrong types, control chars, >200 chars, duplicates, 200 cap.
    const many = Array.from({ length: 250 }, (_, i) => `m-${String(i).padStart(3, '0')}`)
    const sanitized = SharingSettingsSchema.parse({
      enabled: false,
      pausedProviders: {},
      maxConcurrencyPerProvider: 3,
      providerLimits: {},
      excludedModels: {
        'deepseek-oauth': [' model-a ', '', 123, 'bad\u0001id', 'x'.repeat(201), 'model-a', 'model-b'],
        'chatgpt-api': [],
        '': ['model-a'],
        ['k'.repeat(129)]: ['model-a'],
        broken: 'not-an-array',
        'grok-oauth': many,
      },
    })
    assert.deepStrictEqual(sanitized.excludedModels['deepseek-oauth'], ['model-a', 'model-b'])
    assert.equal(sanitized.excludedModels['chatgpt-api'], undefined)
    assert.equal(sanitized.excludedModels[''], undefined)
    assert.equal(sanitized.excludedModels['k'.repeat(129)], undefined)
    assert.equal(sanitized.excludedModels.broken, undefined)
    assert.equal(sanitized.excludedModels['grok-oauth'].length, 200)
    assert.equal(sanitized.excludedModels['grok-oauth'][0], 'm-000')
    assert.equal(sanitized.excludedModels['grok-199'], undefined)
    assert.equal(sanitized.excludedModels['grok-oauth'][199], 'm-199')

    // Malformed shapes on disk fall back to {} without breaking MainSettingsSchema.parse().
    writeFileSync(join(shareDir, 'settings.json'), JSON.stringify({
      version: 2,
      agentSandbox: false,
      customModels: [{ id: 'cm1', name: 'CM1', baseUrl: 'https://example.test', modelId: 'm1' }],
      sharing: {
        enabled: true,
        pausedProviders: {},
        maxConcurrencyPerProvider: 3,
        providerLimits: {},
        excludedModels: 'not-an-object',
      },
    }))
    setSettingsDataRoot(shareDir)
    const main = getMainSettings()
    assert.equal(main.agentSandbox, false, 'malformed excludedModels does not reset unrelated settings')
    assert.equal(main.customModels.length, 1)
    assert.deepStrictEqual(getSharingSettings().excludedModels, {})
    assert.equal(getSharingSettings().configVersion, 0, 'missing configVersion defaults to 0')

    writeFileSync(join(shareDir, 'settings.json'), JSON.stringify({
      version: 2,
      sharing: {
        enabled: true,
        pausedProviders: {},
        maxConcurrencyPerProvider: 3,
        providerLimits: {},
        excludedModels: ['not', 'a', 'record'],
      },
    }))
    setSettingsDataRoot(shareDir)
    assert.deepStrictEqual(getSharingSettings().excludedModels, {})
  } finally {
    rmSync(shareDir, { recursive: true, force: true })
  }
}
console.log('PASS settings atomic write retries transient EPERM and leaves no tmp file')
