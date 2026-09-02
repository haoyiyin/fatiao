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
import { copyFileSync, existsSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptsDir = dirname(fileURLToPath(import.meta.url))
const desktopRoot = join(scriptsDir, '..')
const electronViteCli = join(
  desktopRoot,
  '../../node_modules/electron-vite/bin/electron-vite.js',
)
// Plain vite CLI — the worker config is a bare vite config (electron-vite -c silently no-ops it).
const viteCli = join(desktopRoot, '../../node_modules/vite/bin/vite.js')
const esbuildCli = join(desktopRoot, '../../node_modules/esbuild/bin/esbuild')
const workerEntry = resolve(desktopRoot, 'src/main/agent/sandbox/agentWorker.ts')
const workerOut = resolve(desktopRoot, 'out/main/agentWorker.js')

const env = { ...process.env }
if (process.platform === 'darwin') {
  env.ELECTRON_EXEC_PATH = join(scriptsDir, 'electron-with-font-fix.mjs')
} else {
  // Avoid stale shell env pointing at the .mjs wrapper (spawn EFTYPE on win32).
  delete env.ELECTRON_EXEC_PATH
}

// steamworks.js ships win32-x64 only. On ARM64 Windows keep the app on native
// arm64 Electron; reserve the cached x64 Electron dist path for a future x64
// Steam helper child process via STEAM_HELPER_ELECTRON.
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
      // App runs on native arm64 Electron; expose x64 dist to the future helper.
      env.STEAM_HELPER_ELECTRON = dest
      console.log('dev: reserved x64 Electron for Steam helper', dest)
    }
  }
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
  const steamHelperDist = env.STEAM_HELPER_ELECTRON
  if (steamHelperDist && existsSync(steamHelperDist)) {
    copyFileSync(steamDll, join(steamHelperDist, 'steam_api64.dll'))
    writeFileSync(join(steamHelperDist, 'steam_appid.txt'), '1416190\n')
  }
}

const child = spawn(process.execPath, [electronViteCli, 'dev', ...process.argv.slice(2)], {
  cwd: desktopRoot,
  env,
  stdio: 'inherit',
  windowsHide: false,
})

// Build agentWorker after electron-vite dev wipes outDir (emptyOutDir).
// Poll out/main/index.js mtime stable for two 400ms ticks — rebuild agentWorker.js.
const workerCfg = join(desktopRoot, 'electron.vite.worker.config.ts')
if (existsSync(workerCfg)) {
  const mainBundle = join(desktopRoot, 'out/main/index.js')
  let lastMtime = -1, polls = 0
  function buildWorkerVite() {
    const w = spawnSync(process.execPath, [viteCli, 'build', '-c', workerCfg], { cwd: desktopRoot, env, encoding: 'utf8', windowsHide: true })
    if (w.stdout) process.stdout.write(w.stdout)
    if (w.stderr) process.stderr.write(w.stderr)
    if (w.status !== 0) console.error('dev: worker build failed — agentWorker will be missing')
    else {
      let sizeMB = '?.?'
      try { sizeMB = (statSync(workerOut).size / (1024 * 1024)).toFixed(1) } catch {}
      console.log(`dev: agentWorker built (${sizeMB}MB)`)
    }
  }
  const iv = setInterval(() => {
    if (++polls > 225) { // 90s
      clearInterval(iv)
      console.warn('dev: worker build timed out waiting for main bundle — stale worker may be in use (same as before this fix)')
      return
    }
    try {
      const m = statSync(mainBundle).mtimeMs
      if (m === lastMtime) {
        clearInterval(iv)
        // Fast esbuild path — fallback to vite on failure so dev never regresses.
        const toPosix = (p) => p.replace(/\\/g, '/')
        const t0 = Date.now()
        const eb = spawnSync(process.execPath, [
          toPosix(esbuildCli),
          toPosix(workerEntry),
          '--bundle',
          '--platform=node',
          '--format=cjs',
          `--outfile=${toPosix(workerOut)}`,
          '--external:electron',
          '--external:koffi',
          '--external:better-sqlite3',
          '--external:ffi-rs',
          '--external:@ff-labs/*',
          '--external:steamworks.js',
          '--external:@silvia-odwyer/photon-node',
          '--external:node:*',
          '--define:import.meta.url=import_meta_url',
          '--banner:js=const import_meta_url = require("url").pathToFileURL(__filename).href;',
        ], { cwd: desktopRoot, env, encoding: 'utf8', windowsHide: true })
        if (eb.stdout) process.stdout.write(eb.stdout)
        if (eb.stderr) process.stderr.write(eb.stderr)
        if (eb.status === 0) {
          let sizeMB = '?.?'
          try { sizeMB = (statSync(workerOut).size / (1024 * 1024)).toFixed(1) } catch {}
          const ms = Date.now() - t0
          console.log(`dev: agentWorker built (fast esbuild, ${sizeMB}MB, ${ms}ms)`)
        } else {
          console.error('dev: fast esbuild worker build failed — falling back to vite')
          buildWorkerVite()
        }
      } else lastMtime = m
    } catch {}
  }, 400)
}

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal)
    return
  }
  process.exit(code ?? 1)
})
