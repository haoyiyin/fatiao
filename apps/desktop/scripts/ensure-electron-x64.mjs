#!/usr/bin/env node
/**
 * Download Electron win32-x64 next to the app so ARM64 Windows can load
 * steamworks.js (win32-x64 only) + steam_api64.dll.
 *
 * Cache: apps/desktop/.cache/electron-win32-x64/
 * Prints the dist dir on stdout (last line) for callers.
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const scriptsDir = dirname(fileURLToPath(import.meta.url))
const desktopRoot = join(scriptsDir, '..')
const requireFromElectron = createRequire(
  join(desktopRoot, '../../node_modules/electron/package.json'),
)
const { version } = requireFromElectron('./package.json')
const dest = join(desktopRoot, '.cache', 'electron-win32-x64')
const marker = join(dest, 'electron.exe')
const verFile = join(dest, '.electron-version')

function ready() {
  return (
    existsSync(marker) &&
    existsSync(verFile) &&
    readFileSync(verFile, 'utf8').trim() === version
  )
}

async function loadExtract() {
  // modern @electron/get ships the scoped @electron-internal/extract-zip (ESM),
  // while older trees expose the unscoped CJS extract-zip; resolve + import()
  // works for both since import() honors each package's module type.
  for (const name of ['@electron-internal/extract-zip', 'extract-zip']) {
    try {
      const resolved = requireFromElectron.resolve(name)
      const mod = await import(pathToFileURL(resolved).href)
      const fn = mod.default ?? mod.extract
      if (typeof fn === 'function') return fn
    } catch {
      // try next candidate
    }
  }
  throw new Error('ensure-electron-x64: no extract-zip implementation found')
}

if (ready()) {
  console.log(dest)
  process.exit(0)
}

const { downloadArtifact } = requireFromElectron('@electron/get')
const extract = await loadExtract()

mkdirSync(dest, { recursive: true })
console.error(`ensure-electron-x64: fetching electron@${version} win32-x64 …`)
const zip = await downloadArtifact({
  version,
  platform: 'win32',
  arch: 'x64',
  artifactName: 'electron',
})
await extract(zip, { dir: dest })
const { writeFileSync } = await import('node:fs')
writeFileSync(verFile, `${version}\n`)
if (!existsSync(marker)) {
  console.error('ensure-electron-x64: electron.exe missing after extract')
  process.exit(1)
}
console.error('ensure-electron-x64: ready', dest)
console.log(dest)
