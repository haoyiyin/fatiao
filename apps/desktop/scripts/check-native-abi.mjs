#!/usr/bin/env node
/**
 * Verify better-sqlite3 is ABI-compatible with Electron used by fatiao-desktop.
 * Spawns electron with ELECTRON_RUN_AS_NODE=1 so the native module loads against
 * Electron's Node ABI (not host Node).
 *
 * Usage (from apps/desktop):
 *   node ./scripts/check-native-abi.mjs
 *   pnpm check:native-abi
 *
 * Note: after `rebuild:native --arch x64` on arm64 Electron, this will FAIL
 * until you reinstall the Electron-matching arch (default rebuild:native).
 */

import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'

const scriptsDir = dirname(fileURLToPath(import.meta.url))
const desktopRoot = join(scriptsDir, '..')
const requireFromDesktop = createRequire(join(desktopRoot, 'package.json'))

let electronBinary
try {
  electronBinary = requireFromDesktop('electron')
} catch (err) {
  console.error('check-native-abi: electron not found:', err instanceof Error ? err.message : err)
  process.exit(1)
}

if (!electronBinary || !existsSync(electronBinary)) {
  console.error('check-native-abi: electron binary missing:', electronBinary)
  process.exit(1)
}
console.log('electron binary:', electronBinary)

let bsqlite3Dir
try {
  bsqlite3Dir = dirname(requireFromDesktop.resolve('better-sqlite3/package.json'))
} catch (err) {
  console.error(
    'check-native-abi: better-sqlite3 not found:',
    err instanceof Error ? err.message : err,
  )
  process.exit(1)
}
console.log('better-sqlite3 resolved:', bsqlite3Dir)

const INLINE_SCRIPT = `
try {
  const Database = require('better-sqlite3');
  const db = new Database(':memory:');
  db.close();
  console.log(JSON.stringify({
    ok: true,
    modules: process.versions.modules,
    arch: process.arch,
    electron: process.versions.electron,
    node: process.versions.node,
  }));
} catch (err) {
  console.log(JSON.stringify({
    ok: false,
    message: err && err.message ? err.message : String(err),
    modules: process.versions.modules,
    arch: process.arch,
    electron: process.versions.electron,
  }));
  process.exit(1);
}
`

const child = spawn(electronBinary, ['-e', INLINE_SCRIPT], {
  cwd: desktopRoot,
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
})

let stdout = ''
let stderr = ''
child.stdout.on('data', (d) => {
  stdout += d.toString()
})
child.stderr.on('data', (d) => {
  stderr += d.toString()
})

child.on('error', (err) => {
  console.error('check-native-abi: spawn failed:', err.message)
  process.exit(1)
})

child.on('exit', (code, signal) => {
  if (stdout.trim()) console.log(stdout.trim())
  if (stderr.trim()) console.log('stderr:', stderr.trim())

  if (signal) {
    console.error('check-native-abi: killed by signal', signal)
    process.exit(1)
  }
  if (code !== 0) {
    console.error(
      'check-native-abi: FAIL — better-sqlite3 is NOT ABI-compatible with this Electron binary',
    )
    console.error('  Fix: cd apps/desktop && pnpm rebuild:native')
    console.error('  (use matching arch; package x64 on arm64 host needs --arch x64 then re-run default rebuild for local dev)')
    process.exit(1)
  }
  console.log('check-native-abi: OK — better-sqlite3 works under Electron')
  process.exit(0)
})
