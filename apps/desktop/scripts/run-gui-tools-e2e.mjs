#!/usr/bin/env node
/** Build main then run the guiToolsE2e entry (browser.dom on a real Chromium fixture). */
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const desktopRoot = resolve(__dirname, '..')
const repoRoot = resolve(desktopRoot, '../..')
const run = (cmd, args, opts = {}) =>
  new Promise((res, rej) => {
    const child = spawn(cmd, args, { stdio: 'inherit', cwd: opts.cwd ?? desktopRoot, env: { ...process.env, ...(opts.env || {}) }, shell: process.platform === 'win32' })
    child.on('exit', (code) => (code === 0 ? res() : rej(new Error(`${cmd} ${args.join(' ')} exited ${code}`))))
    child.on('error', rej)
  })

const electronVite = [join(repoRoot, 'node_modules/electron-vite/bin/electron-vite.js'), join(desktopRoot, 'node_modules/electron-vite/bin/electron-vite.js')].find(existsSync)
if (!electronVite) { console.error('electron-vite not found'); process.exit(1) }
console.log('building desktop main…')
await run(process.execPath, [electronVite, 'build'], { cwd: desktopRoot })
const entry = join(desktopRoot, 'out/main/guiToolsE2e.js')
if (!existsSync(entry)) {
  console.error('missing', entry, '(did you forget FATIAO_BUILD_E2E=1?)')
  process.exit(1)
}
const require = createRequire(import.meta.url)
const electronDir = dirname(require.resolve('electron/package.json', { paths: [desktopRoot, repoRoot] }))
const rel = readFileSync(join(electronDir, 'path.txt'), 'utf8').trim()
await run(join(electronDir, 'dist', rel), [entry])
