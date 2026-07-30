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

const child = spawn(electronBin, [...fontFix, ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: process.env
})

child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal)
  process.exit(code ?? 1)
})
