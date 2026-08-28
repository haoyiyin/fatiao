#!/usr/bin/env node
/**
 * Install better-sqlite3 prebuild for Electron ABI + arch.
 * better-sqlite3 13.x ships N-API binaries inside the npm tarball under
 * prebuilds/{platform}-{arch}.node — load that first (no toolchain needed).
 * Only fall back to electron-rebuild / prebuild-install if the bundled
 * binary is missing for the target arch or fails to load under Electron.
 *
 * Usage (apps/desktop):
 *   pnpm rebuild:native
 *   node ./scripts/rebuild-native.mjs
 *   node ./scripts/rebuild-native.mjs --arch x64   # ship target (electron-builder win x64)
 *
 * Env:
 *   FATIAO_NATIVE_ARCH=x64|arm64  — same as --arch (package scripts)
 *
 * When --arch differs from running Electron.arch (e.g. arm64 host packaging x64),
 * installs the target prebuild but skips Electron require() verify (binary can't load).
 */

import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'

const scriptsDir = dirname(fileURLToPath(import.meta.url))
const desktopRoot = join(scriptsDir, '..')
const requireFromDesktop = createRequire(join(desktopRoot, 'package.json'))

function fail(msg, code = 1) {
  console.error('rebuild-native:', msg)
  process.exit(code)
}

function parseArgs(argv) {
  let arch
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--arch' && argv[i + 1]) {
      arch = argv[++i]
    } else if (a.startsWith('--arch=')) {
      arch = a.slice('--arch='.length)
    }
  }
  if (!arch && process.env.FATIAO_NATIVE_ARCH) {
    arch = process.env.FATIAO_NATIVE_ARCH
  }
  return { arch }
}

function parseElectronMeta(stdout) {
  const lines = String(stdout || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  for (const line of lines) {
    if (line.startsWith('{')) {
      try {
        return JSON.parse(line)
      } catch {
        /* continue */
      }
    }
  }
  // last-line fallback
  const last = lines[lines.length - 1]
  if (last) {
    try {
      return JSON.parse(last)
    } catch {
      /* fall */
    }
  }
  return null
}

function resolvePrebuildInstallBin() {
  // Prefer better-sqlite3's declared dependency tree, then hoisted monorepo copy
  const candidates = []
  try {
    const bsqlitePkg = requireFromDesktop.resolve('better-sqlite3/package.json')
    candidates.push(join(dirname(bsqlitePkg), 'node_modules', 'prebuild-install', 'bin.js'))
  } catch {
    /* no bs3 */
  }
  try {
    const piPkg = requireFromDesktop.resolve('prebuild-install/package.json')
    candidates.push(join(dirname(piPkg), 'bin.js'))
  } catch {
    /* no root prebuild-install */
  }
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  return null
}

const { arch: archOverride } = parseArgs(process.argv.slice(2))

let electronBinary
try {
  electronBinary = requireFromDesktop('electron')
} catch (err) {
  fail(`electron not found: ${err instanceof Error ? err.message : err}`)
}
if (!electronBinary || !existsSync(electronBinary)) {
  fail(`electron binary missing: ${electronBinary}`)
}

const probe = spawnSync(
  electronBinary,
  [
    '-e',
    "console.log(JSON.stringify({electron:process.versions.electron,modules:process.versions.modules,arch:process.arch,platform:process.platform}))",
  ],
  {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    windowsHide: true,
  },
)
if (probe.status !== 0) {
  fail(`Electron probe failed: ${(probe.stderr || probe.stdout || '').trim()}`)
}
const meta = parseElectronMeta(probe.stdout)
if (!meta || !meta.electron || !meta.arch) {
  fail(`bad Electron probe output: ${probe.stdout}`)
}
console.log('Electron runtime:', meta)

const targetArch = archOverride || meta.arch
if (archOverride && archOverride !== meta.arch) {
  console.warn(
    `rebuild-native: arch override ${archOverride} ≠ Electron ${meta.arch} — install prebuild only, skip in-process load check`,
  )
}
console.log('Native target arch:', targetArch)

let bsqliteDir
try {
  bsqliteDir = dirname(requireFromDesktop.resolve('better-sqlite3/package.json'))
} catch (err) {
  fail(`better-sqlite3 not found: ${err instanceof Error ? err.message : err}`)
}
console.log('better-sqlite3:', bsqliteDir)

// better-sqlite3 13.x: N-API binary is bundled in the tarball.
const platform = meta.platform || process.platform
const bundledPrebuild = join(bsqliteDir, 'prebuilds', `${platform}-${targetArch}.node`)
if (existsSync(bundledPrebuild)) {
  console.log('N-API bundled prebuild present:', bundledPrebuild)
  if (targetArch !== meta.arch) {
    console.log(
      `rebuild-native: bundled prebuild for arch=${targetArch} (not verified under Electron arch=${meta.arch})`,
    )
    process.exit(0)
  }
  const check = spawnSync(
    electronBinary,
    [
      '-e',
      "const D=require('better-sqlite3');const d=new D(':memory:');d.close();console.log('OK',process.versions.modules,process.arch,process.versions.electron)",
    ],
    {
      cwd: desktopRoot,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      encoding: 'utf8',
      windowsHide: true,
    },
  )
  if (check.stdout) process.stdout.write(check.stdout)
  if (check.stderr) process.stderr.write(check.stderr)
  if (check.status === 0 && /OK\s+\d+/.test(check.stdout || '')) {
    console.log('rebuild-native: bundled prebuild OK')
    process.exit(0)
  }
  console.warn(
    'rebuild-native: bundled prebuild present but Electron load failed; trying electron-rebuild…',
  )
}

const prebuildBin = resolvePrebuildInstallBin()
if (!prebuildBin) {
  console.warn('rebuild-native: local prebuild-install bin.js not found; will try electron-rebuild only')
} else {
  console.log('prebuild-install bin:', prebuildBin)
  const prebuildArgs = [
    prebuildBin,
    '--runtime',
    'electron',
    '--target',
    meta.electron,
    '--arch',
    targetArch,
    '--force',
    '--verbose',
  ]
  console.log('node', prebuildArgs.join(' '))
  const pre = spawnSync(process.execPath, prebuildArgs, {
    cwd: bsqliteDir,
    encoding: 'utf8',
    windowsHide: true,
    env: process.env,
  })
  if (pre.stdout) process.stdout.write(pre.stdout)
  if (pre.stderr) process.stderr.write(pre.stderr)

  if (pre.status === 0) {
    if (targetArch !== meta.arch) {
      console.log(
        `rebuild-native: prebuild OK for arch=${targetArch} (not verified under Electron arch=${meta.arch})`,
      )
      process.exit(0)
    }
    const check = spawnSync(
      electronBinary,
      [
        '-e',
        "const D=require('better-sqlite3');const d=new D(':memory:');d.close();console.log('OK',process.versions.modules,process.arch,process.versions.electron)",
      ],
      {
        cwd: desktopRoot,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        encoding: 'utf8',
        windowsHide: true,
      },
    )
    if (check.stdout) process.stdout.write(check.stdout)
    if (check.stderr) process.stderr.write(check.stderr)
    if (check.status === 0 && /OK\s+\d+/.test(check.stdout || '')) {
      console.log('rebuild-native: prebuild OK')
      process.exit(0)
    }
    console.warn(
      'rebuild-native: prebuild installed but Electron load failed; trying electron-rebuild…',
    )
  } else {
    console.warn(
      'rebuild-native: prebuild-install failed; trying electron-rebuild (needs VS Build Tools)…',
    )
  }
}

// Fallback: @electron/rebuild
const rebuildBin =
  process.platform === 'win32'
    ? join(desktopRoot, 'node_modules', '.bin', 'electron-rebuild.cmd')
    : join(desktopRoot, 'node_modules', '.bin', 'electron-rebuild')
const rebuildFromRoot =
  process.platform === 'win32'
    ? join(desktopRoot, '..', '..', 'node_modules', '.bin', 'electron-rebuild.cmd')
    : join(desktopRoot, '..', '..', 'node_modules', '.bin', 'electron-rebuild')
const bin = existsSync(rebuildBin) ? rebuildBin : rebuildFromRoot
if (!existsSync(bin)) {
  fail(
    'electron-rebuild not found. Install: pnpm add -D @electron/rebuild. Or install VS C++ Build Tools and re-run.',
  )
}

const rb = spawnSync(
  bin,
  ['-f', '-w', 'better-sqlite3', '-a', targetArch, '-v', meta.electron],
  {
    cwd: desktopRoot,
    encoding: 'utf8',
    windowsHide: true,
    shell: process.platform === 'win32',
    env: process.env,
  },
)
if (rb.stdout) process.stdout.write(rb.stdout)
if (rb.stderr) process.stderr.write(rb.stderr)
if (rb.status !== 0) {
  fail(
    'electron-rebuild failed. On Windows install "Desktop development with C++" (VS Build Tools), or ensure prebuild exists for this electron+arch.',
  )
}

if (targetArch !== meta.arch) {
  console.log(
    `rebuild-native: electron-rebuild finished for arch=${targetArch} (not verified under Electron arch=${meta.arch})`,
  )
  process.exit(0)
}

const check2 = spawnSync(
  electronBinary,
  [
    '-e',
    "const D=require('better-sqlite3');const d=new D(':memory:');d.close();console.log('OK',process.versions.modules,process.arch,process.versions.electron)",
  ],
  {
    cwd: desktopRoot,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    windowsHide: true,
  },
)
if (check2.stdout) process.stdout.write(check2.stdout)
if (check2.stderr) process.stderr.write(check2.stderr)
if (check2.status !== 0) {
  fail('native rebuild finished but Electron still cannot load better-sqlite3')
}
console.log('rebuild-native: electron-rebuild OK')
process.exit(0)
