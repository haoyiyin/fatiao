#!/usr/bin/env node
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context)
    }
    return nextResolve(specifier, context)
  },
})

const root = mkdtempSync(join(tmpdir(), 'steam-helper-paths-'))
globalThis.__dirname = join(root, 'module')
const { resolveSteamHelperPaths } = await import('./resolveHelperPaths.ts')
try {
  const resourcesPath = join(root, 'resources')
  const executable = join(root, 'Fatiao.exe')
  const helperDir = join(root, 'resources', 'steam-helper-x64')
  const helperScript = join(resourcesPath, 'app.asar.unpacked', 'out', 'main', 'steamHelper.js')
  mkdirSync(join(resourcesPath, 'app.asar.unpacked', 'out', 'main'), { recursive: true })
  writeFileSync(helperScript, '')
  const resolve = () => resolveSteamHelperPaths({
    platform: 'win32', arch: 'arm64', resourcesPath, execPath: executable, env: {},
  })

  const missing = resolve()
  assert.equal(missing.mode, 'unsupported', 'missing packaged helper must fail closed')
  assert.match(missing.reason ?? '', /unavailable on this build/i)
  assert.equal(missing.electronExe, null)

  mkdirSync(helperDir, { recursive: true })
  writeFileSync(join(helperDir, 'electron.exe'), '')
  writeFileSync(join(helperDir, 'steam_api64.dll'), '')
  writeFileSync(join(helperDir, 'steam_appid.txt'), '1416190')
  const present = resolve()
  assert.equal(present.mode, 'packaged')
  assert.ok(present.electronExe)
  assert.ok(present.helperScript)
  assert.equal(present.reason, undefined)

  const x64 = resolveSteamHelperPaths({
    platform: 'win32', arch: 'x64', resourcesPath, execPath: executable, env: {},
  })
  assert.equal(x64.mode, 'x64host', 'x64 host behavior must remain unchanged')
  assert.ok(x64.electronExe)
  console.log('PASS: steam helper paths (missing packaged helper fail-closed; present helper packaged; x64host unchanged)')
} finally {
  rmSync(root, { recursive: true, force: true })
}
