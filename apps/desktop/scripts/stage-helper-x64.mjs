#!/usr/bin/env node
/**
 * Stage the cached x64 Electron dist into dist-helper-x64/ so the arm64
 * electron-builder config (electron-builder.arm64.yml) can ship it as an
 * extraResource under resources/steam-helper-x64/.
 *
 * Source dir comes from ensure-electron-x64.mjs (prints the cache dir on
 * stdout). Idempotent: skip when marker electron.exe + .electron-version match.
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptsDir = dirname(fileURLToPath(import.meta.url))
const desktopRoot = join(scriptsDir, '..')
const stageDir = join(desktopRoot, 'dist-helper-x64')
const stageMarker = join(stageDir, 'electron.exe')
const stageVer = join(stageDir, '.electron-version')

const res = spawnSync(process.execPath, [join(scriptsDir, 'ensure-electron-x64.mjs')], {
  encoding: 'utf8',
  windowsHide: true,
})
if (res.status !== 0) {
  process.stderr.write(res.stderr || '')
  console.error('stage-helper-x64: ensure-electron-x64 failed')
  process.exit(1)
}
const srcDir = (res.stdout || '').split('\n').map((s) => s.trim()).filter(Boolean).pop()
if (!srcDir || !existsSync(join(srcDir, 'electron.exe'))) {
  console.error('stage-helper-x64: bad source dir from ensure-electron-x64:', srcDir)
  process.exit(1)
}
const verFile = join(srcDir, '.electron-version')
if (!existsSync(verFile)) {
  console.error('stage-helper-x64: source .electron-version missing')
  process.exit(1)
}
const version = readFileSync(verFile, 'utf8').trim()

if (
  existsSync(stageMarker) &&
  existsSync(stageVer) &&
  readFileSync(stageVer, 'utf8').trim() === version
) {
  console.log('stage-helper-x64: up to date', stageDir)
  process.exit(0)
}

console.error(`stage-helper-x64: staging electron@${version} → ${stageDir}`)
if (existsSync(stageDir)) rmSync(stageDir, { recursive: true, force: true })
mkdirSync(stageDir, { recursive: true })
cpSync(srcDir, stageDir, { recursive: true })
writeFileSync(stageVer, `${version}\n`)

// Electron's dist does NOT ship Steam's redistributable, and the x64 cache is
// populated by a bare extract: the helper's steamworks.js imports
// steam_api64.dll from next to electron.exe (LoadLibraryEx altered search
// path), and steam_appid.txt covers anything running before init() sets
// SteamAppId. dev.mjs happens to write both; packaging must not depend on a
// prior dev run.
//
// The Steam SDK binary is NOT committed (proprietary). Resolution order:
//   1. $STEAM_API_DLL_PATH (explicit override)
//   2. apps/desktop/resources/steam/steam_api64.dll (local staging dir)
// Not found ⇒ warn and keep going: a public checkout can still package the
// arm64 helper, it just cannot start Steamworks (dev/Steam builds stage it).
const steamDll = [
  process.env.STEAM_API_DLL_PATH,
  join(desktopRoot, 'resources', 'steam', 'steam_api64.dll'),
].filter((p) => typeof p === 'string' && p.length > 0).find((p) => existsSync(p))
if (steamDll) {
  copyFileSync(steamDll, join(stageDir, 'steam_api64.dll'))
} else {
  console.warn(
    'stage-helper-x64: no steam_api64.dll found (set STEAM_API_DLL_PATH or drop it in ' +
      'apps/desktop/resources/steam/) — staging WITHOUT it; the helper will not initialise Steamworks',
  )
}
writeFileSync(join(stageDir, 'steam_appid.txt'), '1416190\n')

const required = ['electron.exe', 'steam_appid.txt']
if (steamDll) required.push('steam_api64.dll')
for (const f of required) {
  if (!existsSync(join(stageDir, f))) {
    console.error('stage-helper-x64: missing required file:', f)
    process.exit(1)
  }
}
console.log('stage-helper-x64: staged', stageDir)
