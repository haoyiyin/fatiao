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
  if (process.platform !== 'win32') {
    console.error('renderer-clicks e2e requires Windows')
    process.exit(2)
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
