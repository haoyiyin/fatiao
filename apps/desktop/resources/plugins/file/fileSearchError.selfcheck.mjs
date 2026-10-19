#!/usr/bin/env node
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerHooks } from 'node:module'
import { mapNativeLoadError } from './backend.js'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context)
    }
    return nextResolve(specifier, context)
  },
})

const mapped = mapNativeLoadError('The specified module could not be found. (os error 126)')
assert.match(mapped, /vcruntime140\.dll/)
assert.match(mapped, /resources\/plugins\/knowledge\/vendor\/msvc/)
const unrelated = 'permission denied'
assert.equal(mapNativeLoadError(unrelated), unrelated)

const root = mkdtempSync(join(tmpdir(), 'file-search-error-'))
try {
  const resourcesPath = join(root, 'resources')
  const helperDir = join(root, 'missing-helper')
  mkdirSync(resourcesPath, { recursive: true })
  globalThis.__dirname = join(root, 'module')
  const { resolveSteamHelperPaths } = await import('../../../src/main/workshop/steamHelper/resolveHelperPaths.ts')
  const paths = resolveSteamHelperPaths({
    platform: 'win32', arch: 'arm64', resourcesPath, execPath: join(root, 'Fatiao.exe'),
    env: { STEAM_HELPER_ELECTRON: helperDir },
  })
  assert.equal(paths.mode, 'unsupported')
  assert.match(paths.reason ?? '', /development environment/)
} finally {
  rmSync(root, { recursive: true, force: true })
}
console.log('PASS: native file-search load errors are actionable; unrelated errors pass through; missing dev helper is distinguished')
