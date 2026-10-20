#!/usr/bin/env node
/**
 * macOS 26 + Electron 33: Fontations compositor SEGV blanks the window.
 * electron-vite spawns: electron [entry] [...ELECTRON_CLI_ARGS]
 * Chromium needs --disable-features before entry; inject here via ELECTRON_EXEC_PATH.
 */
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { readFileSync, existsSync } from 'node:fs'

const require = createRequire(import.meta.url)
const electronDir = dirname(require.resolve('electron/package.json'))
const pathTxt = join(electronDir, 'path.txt')
const rel = readFileSync(pathTxt, 'utf8').trim()
const electronBin = join(electronDir, 'dist', rel)

if (!existsSync(electronBin)) {
  console.error('electron binary missing:', electronBin)
  process.exit(1)
}

// macOS 26 + Electron 33: renderer SIGSEGV in fontations_ffi (BridgeNormalizedCoords).
// Feature names vary by Chromium rev — list all known aliases. GPU off avoids compositor race.
const fontFix =
  process.platform === 'darwin'
    ? [
        '--disable-features=Fontations,FontationsFontBackend,FontationsForSelectedFormats',
        '--disable-gpu',
        '--disable-gpu-compositing'
      ]
    : []

// darwin: skip AppKit persistent-state restore. After a main-process crash macOS arms a
// modal ("The last time you opened Electron, it unexpectedly quit while reopening windows")
// inside -[NSApplication _reopenWindowsAsNecessary...] → promptToIgnorePersistentStateWithCrashHistory:
// → NSAlert runModal. That modal blocks the run loop BEFORE app.whenReady(), so
// createWindow() never runs and CDP /json/list stays [] with dev.log stopped at
// "DevTools listening on ...". Must trail the app path: Electron otherwise eats "YES"
// as the entry and boots the default app.
const persistenceFix =
  process.platform === 'darwin' ? ['-ApplePersistenceIgnoreState', 'YES'] : []

// win32: never rely on shebang; if this file is used as ELECTRON_EXEC_PATH by mistake,
// spawn electron.exe directly (fontFix is empty off-darwin anyway).
const child = spawn(electronBin, [...fontFix, ...process.argv.slice(2), ...persistenceFix], {
  stdio: 'inherit',
  env: process.env,
  windowsHide: false,
})

child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal)
  process.exit(code ?? 1)
})
