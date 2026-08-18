#!/usr/bin/env node
/**
 * Cross-platform `pnpm dev` launcher for fatiao-desktop.
 *
 * - Windows cmd cannot parse `FOO=bar cmd` env prefix (Unix-only).
 * - electron-vite spawns ELECTRON_EXEC_PATH with child_process.spawn (no shell).
 *   On win32, spawning a .mjs path yields EFTYPE — only set the font-fix
 *   wrapper on darwin (shebang works). Elsewhere use default electron binary.
 */
import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptsDir = dirname(fileURLToPath(import.meta.url))
const desktopRoot = join(scriptsDir, '..')
const electronViteCli = join(
  desktopRoot,
  '../../node_modules/electron-vite/bin/electron-vite.js',
)

const env = { ...process.env }
if (process.platform === 'darwin') {
  env.ELECTRON_EXEC_PATH = join(scriptsDir, 'electron-with-font-fix.mjs')
} else {
  // Avoid stale shell env pointing at the .mjs wrapper (spawn EFTYPE on win32).
  delete env.ELECTRON_EXEC_PATH
}

// steamworks.js ships win32-x64 only. On ARM64 Windows, point Electron at a
// cached x64 build so workshop init can load steam_api64.dll.
const isArm64Host = () =>
  process.arch === 'arm64' ||
  os.arch() === 'arm64' ||
  (process.env.PROCESSOR_ARCHITECTURE || '').toUpperCase() === 'ARM64' ||
  (process.env.PROCESSOR_ARCHITEW6432 || '').toUpperCase() === 'ARM64'

if (process.platform === 'win32' && !env.ELECTRON_OVERRIDE_DIST_PATH && isArm64Host()) {
  const ensure = spawnSync(process.execPath, [join(scriptsDir, 'ensure-electron-x64.mjs')], {
    cwd: desktopRoot,
    encoding: 'utf8',
    windowsHide: false,
  })
  if (ensure.stderr) process.stderr.write(ensure.stderr)
  if (ensure.status !== 0) {
    console.error('dev: ensure-electron-x64 failed; Steam workshop will stay unavailable')
  } else {
    const dest = String(ensure.stdout || '')
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .at(-1)
    if (dest && existsSync(join(dest, 'electron.exe'))) {
      env.ELECTRON_OVERRIDE_DIST_PATH = dest
      // electron-vite reads ELECTRON_EXEC_PATH, not ELECTRON_OVERRIDE_DIST_PATH
      env.ELECTRON_EXEC_PATH = join(dest, 'electron.exe')
      console.log('dev: using x64 Electron for Steam', dest)
    }
  }
}

const fetchOfficecli = join(desktopRoot, '../../scripts/fetch-officecli.mjs')
const fetched = spawnSync(process.execPath, [fetchOfficecli], {
  cwd: join(desktopRoot, '../..'),
  env: process.env,
  stdio: 'inherit',
  windowsHide: false,
})
if (fetched.error) {
  console.error('dev: fetch-officecli failed to start:', fetched.error.message)
  process.exit(1)
}
if (fetched.status !== 0) {
  process.exit(fetched.status ?? 1)
}

// Steam dev prep: steam_appid.txt next to the app + steam_api64.dll on the Steam
// search path (next to the app and next to electron.exe on win32). Skip silently
// when pieces are missing so plain dev keeps working.
const steamDll = join(desktopRoot, 'resources/steam/steam_api64.dll')
if (existsSync(steamDll)) {
  writeFileSync(join(desktopRoot, 'steam_appid.txt'), '1416190\n')
  copyFileSync(steamDll, join(desktopRoot, 'steam_api64.dll'))
  const localElectron = join(desktopRoot, 'node_modules/electron')
  const electronPkg = existsSync(localElectron)
    ? localElectron
    : join(desktopRoot, '../../node_modules/electron')
  const electronDist = join(electronPkg, 'dist')
  if (existsSync(electronDist)) {
    copyFileSync(steamDll, join(electronDist, 'steam_api64.dll'))
    writeFileSync(join(electronDist, 'steam_appid.txt'), '1416190\n')
  }
  const overrideDist = env.ELECTRON_OVERRIDE_DIST_PATH
  if (overrideDist && existsSync(overrideDist)) {
    copyFileSync(steamDll, join(overrideDist, 'steam_api64.dll'))
    writeFileSync(join(overrideDist, 'steam_appid.txt'), '1416190\n')
  }
}

const child = spawn(process.execPath, [electronViteCli, 'dev', ...process.argv.slice(2)], {
  cwd: desktopRoot,
  env,
  stdio: 'inherit',
  windowsHide: false,
})

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal)
    return
  }
  process.exit(code ?? 1)
})
