#!/usr/bin/env node
/**
 * Build main + agentWorker, then launch Electron with the stopQueueE2e entry.
 * Usage (repo root or apps/desktop):
 *   node apps/desktop/scripts/run-stop-queue-e2e.mjs
 */
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { existsSync, readFileSync, statSync } from 'node:fs'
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
    child.on('exit', (code) => (code === 0 ? res() : rej(new Error(`${cmd} exited ${code}`))))
    child.on('error', rej)
  })
}

async function main() {
  if (process.platform !== 'win32') {
    // Explicit SKIP with a reason — never a silent pass, never a failure.
    // Drives the Win32 sandboxed-worker stop/queue path.
    // Exit code 2 means SKIPPED: CI must not treat it as red, and must not treat
    // it as green either. FATIAO_E2E_ALLOW_POSIX=1 opts in anyway.
    console.error(
      `[run-stop-queue-e2e] SKIP on ${process.platform} — nothing asserted. Drives the Win32 sandboxed-worker stop/queue path. `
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

  // Main first: the production build empties out/main, so the worker bundle must
  // be produced AFTER it (dev.mjs escapes this only because dev keeps the dir).
  console.log('building desktop main…')
  await run(process.execPath, [electronVite, 'build'], { cwd: desktopRoot })

  const toPosix = (p) => p.replace(/\\/g, '/')
  const esbuildCli = join(repoRoot, 'node_modules/esbuild/bin/esbuild')
  const viteCli = join(repoRoot, 'node_modules/vite/bin/vite.js')
  const workerEntry = join(desktopRoot, 'src/main/agent/sandbox/agentWorker.ts')
  const workerOut = join(desktopRoot, 'out/main/agentWorker.js')
  console.log('building agentWorker (fast esbuild)…')
  await run(
    process.execPath,
    [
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
    ],
    { cwd: desktopRoot },
  ).catch(() => {
    console.warn('fast esbuild failed — falling back to vite worker build')
    return run(process.execPath, [viteCli, 'build', '-c', join(desktopRoot, 'electron.vite.worker.config.ts')], { cwd: desktopRoot })
  })
  console.log(`  agentWorker ${(statSync(workerOut).size / (1024 * 1024)).toFixed(1)}MB`)

  const entry = join(desktopRoot, 'out/main/stopQueueE2e.js')
  if (!existsSync(entry)) {
    console.error('missing', entry, '— is stopQueueE2e registered in electron.vite.config.ts inputs?')
    process.exit(1)
  }

  const require = createRequire(import.meta.url)
  const electronPkg = require.resolve('electron/package.json', { paths: [desktopRoot, repoRoot] })
  const electronDir = dirname(electronPkg)
  const electronBin = join(electronDir, 'dist', readFileSync(join(electronDir, 'path.txt'), 'utf8').trim())
  if (!existsSync(electronBin)) {
    console.error('electron binary missing', electronBin)
    process.exit(1)
  }

  console.log('launching', entry)
  const code = await new Promise((res) => {
    const child = spawn(electronBin, [entry], {
      stdio: 'inherit',
      cwd: desktopRoot,
      env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: '1' },
    })
    child.on('exit', (c, signal) => res(signal ? 1 : c ?? 1))
  })
  process.exit(code)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
