#!/usr/bin/env node
/** Build main then launch Electron with runAgentE2e entry (real LLM run, both modes). */
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
const __dirname = dirname(fileURLToPath(import.meta.url))
const desktopRoot = resolve(__dirname, '..')
const repoRoot = resolve(desktopRoot, '../..')
const ENTRY = process.env['E2E_ENTRY'] || 'runAgentE2e'
const run = (cmd, args, opts = {}) => new Promise((res, rej) => {
  const child = spawn(cmd, args, { stdio: 'inherit', cwd: opts.cwd ?? desktopRoot, env: { ...process.env, ...(opts.env || {}) }, shell: process.platform === 'win32' })
  child.on('exit', (code) => code === 0 ? res() : rej(new Error(`${cmd} ${args.join(' ')} exited ${code}`)))
  child.on('error', rej)
})
async function main() {
  if (process.platform !== 'win32') { console.error('requires Windows'); process.exit(2) }
  const ev = join(repoRoot, 'node_modules/electron-vite/bin/electron-vite.js')
  const evLocal = join(desktopRoot, 'node_modules/electron-vite/bin/electron-vite.js')
  const electronVite = existsSync(ev) ? ev : evLocal
  if (!existsSync(electronVite)) { console.error('electron-vite not found'); process.exit(1) }
  console.log('building desktop main…')
  await run(process.execPath, [electronVite, 'build'], { cwd: desktopRoot })
  const entry = join(desktopRoot, `out/main/${ENTRY}.js`)
  if (!existsSync(entry)) { console.error('missing', entry); process.exit(1) }
  const require = createRequire(import.meta.url)
  const electronPkg = require.resolve('electron/package.json', { paths: [desktopRoot, repoRoot] })
  const electronDir = dirname(electronPkg)
  const rel = readFileSync(join(electronDir, 'path.txt'), 'utf8').trim()
  const electronBin = join(electronDir, 'dist', rel)
  if (!existsSync(electronBin)) { console.error('electron binary missing', electronBin); process.exit(1) }
  console.log('launching', electronBin, entry)
  const code = await new Promise((res) => {
    const child = spawn(electronBin, [entry], { stdio: 'inherit', cwd: desktopRoot, env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: '1' } })
    child.on('exit', (c, signal) => res(signal ? 1 : (c ?? 1)))
  })
  process.exit(code)
}
main().catch((e) => { console.error(e); process.exit(1) })
