#!/usr/bin/env node
/**
 * Build main (incl. toolsE2e) then launch Electron with toolsE2e entry.
 * Usage (repo root or apps/desktop):
 *   node apps/desktop/scripts/run-tools-e2e.mjs
 */
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const desktopRoot = resolve(__dirname, '..')
const repoRoot = resolve(desktopRoot, '../..')

function run(cmd, args, opts = {}) {
  return new Promise((res, rej) => {
    const child = spawn(cmd, args, {
      stdio: 'inherit',
      cwd: opts.cwd ?? desktopRoot,
      env: { ...process.env, ...(opts.env || {}) },
      shell: process.platform === 'win32',
    })
    child.on('exit', (code) => {
      if (code === 0) res()
      else rej(new Error(`${cmd} ${args.join(' ')} exited ${code}`))
    })
    child.on('error', rej)
  })
}

async function main() {
  if (process.platform !== 'win32') {
    // Explicit SKIP with a reason, never a silent pass and never a failure.
    // These entries drive the Win32 koffi tool family, which is fail-closed and
    // unregistered off win32 — there is no tool surface to test, so nothing is
    // asserted. Exit code 2 means SKIPPED: CI must not treat it as red, and must
    // not treat it as green either. FATIAO_E2E_ALLOW_POSIX=1 opts in anyway (the
    // Win32 cases will then fail loudly, which is the honest outcome).
    console.error(
      `[run-tools-e2e] SKIP: Win32 koffi E2E on ${process.platform} — nothing asserted. `
        + 'Exit 2 = skipped (not a failure, not a pass). Set FATIAO_E2E_ALLOW_POSIX=1 to run anyway.',
    )
    process.exit(2)
  }

  const ev = join(repoRoot, 'node_modules/electron-vite/bin/electron-vite.js')
  const evLocal = join(desktopRoot, 'node_modules/electron-vite/bin/electron-vite.js')
  const electronVite = existsSync(ev) ? ev : evLocal
  if (!existsSync(electronVite)) {
    console.error('electron-vite not found')
    process.exit(1)
  }

  console.log('building desktop main…')
  await run(process.execPath, [electronVite, 'build'], { cwd: desktopRoot })

  const entry = join(desktopRoot, 'out/main/toolsE2e.js')
  if (!existsSync(entry)) {
    console.error('missing', entry, '(did you forget FATIAO_BUILD_E2E=1?)')
    process.exit(1)
  }

  const require = createRequire(import.meta.url)
  // resolve electron from desktop or monorepo root
  let electronPkg
  try {
    electronPkg = require.resolve('electron/package.json', { paths: [desktopRoot, repoRoot] })
  } catch {
    console.error('electron package not found')
    process.exit(1)
  }
  const electronDir = dirname(electronPkg)
  const pathTxt = join(electronDir, 'path.txt')
  const rel = readFileSync(pathTxt, 'utf8').trim()
  const electronBin = join(electronDir, 'dist', rel)
  if (!existsSync(electronBin)) {
    console.error('electron binary missing', electronBin)
    process.exit(1)
  }

  console.log('launching', electronBin, entry)
  const code = await new Promise((res) => {
    const child = spawn(electronBin, [entry], {
      stdio: 'inherit',
      cwd: desktopRoot,
      env: {
        ...process.env,
        // isolate from user Fatiao instance lock / data
        ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
      },
    })
    child.on('exit', (c, signal) => {
      if (signal) res(1)
      else res(c ?? 1)
    })
  })
  process.exit(code)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
