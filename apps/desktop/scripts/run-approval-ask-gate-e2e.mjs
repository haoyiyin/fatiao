#!/usr/bin/env node
/**
 * Launcher for the approval ask-gate e2e (`src/main/approvalAskGateE2e.ts`).
 *
 * Builds the desktop main bundle, then runs the entry as a REAL Electron main
 * process (cwd = apps/desktop, so the bundled plugin packs resolve). Platform
 * agnostic — the flow it drives (tool_call hook → `ask-pending` block → the
 * agent asks the user → the exact call is re-issued → allowed) has no
 * platform-specific part.
 *
 * Usage (FATIAO_DATA_ROOT must point at a throwaway profile):
 *   FATIAO_DATA_ROOT=/tmp/fatiao-askgate E2E_PROVIDER=fatiao-ai E2E_MODEL=<id> \
 *     node apps/desktop/scripts/run-approval-ask-gate-e2e.mjs
 */
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const desktopRoot = resolve(__dirname, '..')
const repoRoot = resolve(desktopRoot, '../..')
const ENTRY = process.env['E2E_ENTRY'] || 'approvalAskGateE2e'

const run = (cmd, args, opts = {}) =>
  new Promise((res, rej) => {
    const child = spawn(cmd, args, { stdio: 'inherit', cwd: opts.cwd ?? desktopRoot, env: { ...process.env, ...(opts.env || {}) } })
    child.on('exit', (code) => (code === 0 ? res() : rej(new Error(`${cmd} exited ${code}`))))
    child.on('error', rej)
  })

async function main() {
  const ev = join(repoRoot, 'node_modules/electron-vite/bin/electron-vite.js')
  const evLocal = join(desktopRoot, 'node_modules/electron-vite/bin/electron-vite.js')
  const electronVite = existsSync(ev) ? ev : evLocal
  if (!existsSync(electronVite)) {
    console.error('electron-vite not found')
    process.exit(1)
  }
  console.log('building desktop main…')
  await run(process.execPath, [electronVite, 'build'], { cwd: desktopRoot })

  const entry = join(desktopRoot, `out/main/${ENTRY}.js`)
  if (!existsSync(entry)) {
    console.error('missing', entry, '(did you forget FATIAO_BUILD_E2E=1?)')
    process.exit(1)
  }
  const require = createRequire(import.meta.url)
  const electronDir = dirname(require.resolve('electron/package.json', { paths: [desktopRoot, repoRoot] }))
  const electronBin = join(electronDir, 'dist', readFileSync(join(electronDir, 'path.txt'), 'utf8').trim())
  if (!existsSync(electronBin)) {
    console.error('electron binary missing', electronBin)
    process.exit(1)
  }
  console.log('launching', electronBin, entry)
  const extraArgs = (process.env['E2E_ELECTRON_ARGS'] || '').split(' ').filter(Boolean)
  const code = await new Promise((res) => {
    const child = spawn(electronBin, [...extraArgs, entry], {
      stdio: 'inherit',
      cwd: desktopRoot,
      env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: '1' },
    })
    child.on('exit', (c, signal) => res(signal ? 1 : (c ?? 1)))
  })
  process.exit(code)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
