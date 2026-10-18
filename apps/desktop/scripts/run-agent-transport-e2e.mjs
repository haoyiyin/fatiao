#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repo = resolve(desktop, '../..')
const run = (cmd, args) => new Promise((resolve, reject) => {
  const child = spawn(cmd, args, { cwd: desktop, stdio: 'inherit', env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: '1' } })
  child.on('error', reject)
  child.on('exit', code => code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}`)))
})
const esbuild = join(repo, 'node_modules/.bin/esbuild')
await run(esbuild, ['src/main/agentTransportE2e.ts', '--bundle', '--platform=node', '--format=cjs', '--external:electron', '--external:@earendil-works/*', '--outfile=out/main/agentTransportE2e.cjs'])
const electronPkg = createRequire(import.meta.url).resolve('electron/package.json', { paths: [desktop, repo] })
const electronDir = dirname(electronPkg)
const electronBin = join(electronDir, 'dist', readFileSync(join(electronDir, 'path.txt'), 'utf8').trim())
const entry = join(desktop, 'out/main/agentTransportE2e.cjs')
if (!existsSync(entry)) throw new Error(`missing ${entry}`)
await run(electronBin, [entry])
