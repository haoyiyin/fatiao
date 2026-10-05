#!/usr/bin/env node
/**
 * Build main+renderer (incl. rendererClicksE2e + harness.html) then launch Electron
 * with the rendererClicksE2e entry.
 * Usage (repo root or apps/desktop):
 *   node apps/desktop/scripts/run-renderer-clicks-e2e.mjs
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
  // FATIAO_E2E_ALLOW_POSIX=1 runs the same scenarios off Windows. The scenarios
  // (md/csv/html editors, pdf viewer, composer dropdown, message-list scroll) are
  // DOM-level and cross-platform; only the default is Windows-only.
  const forcePosix = process.env.FATIAO_E2E_ALLOW_POSIX === '1'
  if (process.platform !== 'win32' && !forcePosix) {
    // Explicit SKIP with a reason — never a silent pass, never a failure.
    // Exit code 2 means SKIPPED: CI must not treat it as red, and must not treat
    // it as green either.
    console.error(
      `[run-renderer-clicks-e2e] SKIP on ${process.platform} — nothing asserted. Windows is the default target. `
        + 'Exit 2 = skipped (not a failure, not a pass). Set FATIAO_E2E_ALLOW_POSIX=1 to run anyway.',
    )
    process.exit(2)
  }
  if (process.platform !== 'win32') {
    console.log(`[run-renderer-clicks-e2e] FATIAO_E2E_ALLOW_POSIX=1 — running the scenarios on ${process.platform}.`)
  }

  const ev = join(repoRoot, 'node_modules/electron-vite/bin/electron-vite.js')
  const evLocal = join(desktopRoot, 'node_modules/electron-vite/bin/electron-vite.js')
  const electronVite = existsSync(ev) ? ev : evLocal
  if (!existsSync(electronVite)) {
    console.error('electron-vite not found')
    process.exit(1)
  }

  console.log('building desktop main + renderer…')
  await run(process.execPath, [electronVite, 'build'], { cwd: desktopRoot })

  const entry = join(desktopRoot, 'out/main/rendererClicksE2e.js')
  if (!existsSync(entry)) {
    console.error('missing', entry)
    process.exit(1)
  }
  const harness = join(desktopRoot, 'out/renderer/harness.html')
  if (!existsSync(harness)) {
    console.error('missing', harness)
    process.exit(1)
  }

  const require = createRequire(import.meta.url)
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
