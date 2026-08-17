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
