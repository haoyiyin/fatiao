/**
 * Bundle the gateway packages (openclaw + tencent qqbot) into the installer.
 *
 * Installs `openclaw@latest` and `@tencent-connect/openclaw-qqbot@latest`
 * into apps/desktop/gateway-bundle/ via npm --prefix, then writes
 * gateway-manifest.json recording the resolved versions.
 *
 * electron-builder ships the bundle as extraResources → resources/gateway-bundle.
 *
 * If the npm registry is unreachable or the download stalls, the script fails
 * cleanly and exits non-zero — the bundle dir is simply absent, which S5 /
 * selfcheck tolerates (gateway stays optional).
 *
 * Uses rm -rf before install for a clean, idempotent bundle.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

// Use the shell so `npm` resolves to npm.cmd on Windows without EINVAL.
const npmRun = (args, opts = {}) => spawnSync('npm', args, { shell: true, ...opts })

const root = join(fileURLToPath(import.meta.url), '..', '..')
const bundle = join(root, 'apps', 'desktop', 'gateway-bundle')

rmSync(bundle, { recursive: true, force: true })
mkdirSync(bundle, { recursive: true })

const v = npmRun(['--version'], { encoding: 'utf8' }).stdout.trim()
const parts = v.split('.').map(Number)
const npmMajorMinor = { major: parts[0] || 0, minor: parts[1] || 0 }
const allowScripts = npmMajorMinor.major > 11 || (npmMajorMinor.major === 11 && npmMajorMinor.minor >= 16)

const pkgs = ['openclaw@latest', '@tencent-connect/openclaw-qqbot@latest']
const args = ['install', '--omit=dev', '--prefix', bundle, ...pkgs]
if (allowScripts) args.push('--allow-scripts=openclaw')
console.log(`[sync-gateway] npm ${npmMajorMinor.major}.${npmMajorMinor.minor}${allowScripts ? ' (with --allow-scripts=openclaw)' : ''} -> ${bundle}`)

const res = npmRun(args, { stdio: 'inherit' })
if (res.error || res.status !== 0) {
  console.error('[sync-gateway] install failed (network / registry unreachable?) — bundle skipped')
  process.exit(1)
}

const readVer = (name) => {
  const pj = join(bundle, 'node_modules', name, 'package.json')
  if (!existsSync(pj)) throw new Error(`missing installed package: ${name}`)
  return JSON.parse(readFileSync(pj, 'utf8')).version
}

const manifest = {
  generatedAt: new Date().toISOString(),
  nodeFloor: '>=22.22.3',
  packages: {
    openclaw: readVer('openclaw'),
    qqbot: readVer('@tencent-connect/openclaw-qqbot'),
  },
}
writeFileSync(join(bundle, 'gateway-manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
console.log(`[sync-gateway] bundled openclaw@${manifest.packages.openclaw} + qqbot@${manifest.packages.qqbot}`)
