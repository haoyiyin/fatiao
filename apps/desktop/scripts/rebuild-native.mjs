#!/usr/bin/env node
/**
 * Install better-sqlite3 prebuild for Electron ABI + arch, and (optionally)
 * assert that every native / platform package needed to package a given
 * target platform is installed with its binary present.
 *
 * better-sqlite3 13.x ships N-API binaries inside the npm tarball under
 * prebuilds/{platform}-{arch}.node — load that first (no toolchain needed).
 * Only fall back to electron-rebuild / prebuild-install if the bundled
 * binary is missing for the target arch or fails to load under Electron.
 *
 * Usage (apps/desktop):
 *   pnpm rebuild:native
 *   node ./scripts/rebuild-native.mjs
 *   node ./scripts/rebuild-native.mjs --arch x64    # ship target (electron-builder win x64)
 *   node ./scripts/rebuild-native.mjs --arch x64   --assert-platform win32-x64
 *   node ./scripts/rebuild-native.mjs --arch arm64 --assert-platform win32-arm64
 *   node ./scripts/rebuild-native.mjs --assert-platform darwin-arm64
 *
 * --assert-platform <triple>  (repeatable) one of: win32-x64 | win32-arm64 |
 *                             darwin-x64 | darwin-arm64 | linux-x64.
 *                             Asserts that every native/platform package this
 *                             target needs is installed *and* its binary file
 *                             exists; exits 1 and lists what is missing.
 *                             Runs AFTER the better-sqlite3 prebuild step and
 *                             BEFORE electron-builder, so a package whose
 *                             optional platform deps pnpm skipped fails loudly
 *                             instead of shipping silently broken.
 * --modules-root <dir>        node_modules root to inspect while asserting
 *                             (default: auto — apps/desktop/node_modules, then
 *                             the monorepo root node_modules).
 *
 * Env:
 *   FATIAO_NATIVE_ARCH=x64|arm64   — same as --arch (package scripts)
 *   FATIAO_MODULES_ROOT=<dir>      — same as --modules-root
 *
 * When --arch differs from running Electron.arch (e.g. arm64 host packaging x64),
 * installs the target prebuild but skips Electron require() verify (binary can't load).
 *
 * The assert logic is exported (assertPlatform / buildNativeManifest) so it can be
 * unit-tested against a synthetic node_modules tree without running the rebuild.
 */

import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync, readdirSync, statSync } from 'node:fs'

const scriptsDir = dirname(fileURLToPath(import.meta.url))
const desktopRoot = join(scriptsDir, '..')
const repoRoot = join(desktopRoot, '..', '..')
const requireFromDesktop = createRequire(join(desktopRoot, 'package.json'))

// ---------------------------------------------------------------------------
// --assert-platform: native/platform package manifest
// ---------------------------------------------------------------------------
//
// Every entry below was read off the *actual* dependency graph in this repo, not
// guessed. Sources, in the order they were consulted:
//
//   node_modules/.modules.yaml   `skipped:` list (what pnpm filtered out by
//                                os/cpu) — this is the ground truth for "missing".
//   <pkg>/package.json           each package's own optionalDependencies, i.e.
//                                which platform packages it *can* consume.
//   <pkg>/*.{js,cjs,ts}          the loader code, for the exact binary filename.
//   installed sibling packages   the same-version *-linux-x64-gnu / *-win32-x64
//                                packages that ARE installed on this Linux box,
//                                used to confirm the naming convention
//                                (napi-rs: `<crate>.<triple>.node`).
//
// Runtime packages shipped in the app (asserted per target platform):
//   better-sqlite3  prebuilds/{platform}-{arch}.node inside the package tarball.
//                   Verified: node_modules/better-sqlite3/prebuilds/ holds all 8
//                   (darwin/linux/linuxmusl/win32 × x64/arm64 .node).
//   koffi           optionalDependencies @koromix/koffi-{os}-{arch}; loader
//                   node_modules/koffi/src/koffi/index.cjs:153-176 resolves
//                   `@koromix/koffi-${platform}-${arch}/${platform}_${abi}/koffi.node`.
//                   NOTE: apps/desktop/package.json pins @koromix/koffi-win32-x64
//                   and -win32-arm64 in *optionalDependencies* — as hard deps they
//                   break `npm install` on the other arch with EBADPLATFORM. Either
//                   way the one matching the host is what gets installed, which is
//                   why those two are the only win packages present today. Pinned by
//                   apps/desktop/src/main/agent/sandbox/koffiDeps.selfcheck.mjs.
//   ffi-rs          optionalDependencies @yuuang/ffi-rs-* (node_modules/ffi-rs/package.json).
//   fff-bin         optionalDependencies @ff-labs/fff-bin-* (node_modules/@ff-labs/fff-node/package.json);
//                   filename from node_modules/@ff-labs/fff-node/dist/src/platform.js:70-109
//                   (win: no `lib` prefix, `.dll`; darwin: `lib…​.dylib`; linux: `lib…​.so`).
//   @napi-rs/canvas optionalDependencies @napi-rs/canvas-* (pulled in by pdfjs-dist).
//   clipboard       optionalDependencies @mariozechner/clipboard-* (optional dep of
//                   @earendil-works/pi-coding-agent).
//   pi-tui          ships its prebuilds inside the tarball (package.json "files":
//                   native/{win32,darwin}/prebuilds/**/*.node) — verified on disk for
//                   win32-x64, win32-arm64, darwin-x64, darwin-arm64; no linux prebuild.
//   steamworks.js   single package carrying dist/{win64,linux64,osx}/ (node_modules/
//                   steamworks.js/index.js:5-18). 0.4.0 has win32-x64 only — the
//                   win32-arm64 build loads it through the staged x64 helper
//                   (see electron-builder.arm64.yml), so no arm64 win entry here.
//
// Build-time-only (asserted against the HOST, not the target):
//   rollup → @napi-rs/lzma  node_modules/rollup/package.json optionalDependencies
//                   declares only `@napi-rs/lzma-linux-x64-gnu@1.5.1`. rollup runs
//                   on the host to bundle the app, so this is a host requirement;
//                   there is no per-target variant to assert.

const TRIPLE_RE = /^(win32|darwin|linux)-(x64|arm64)$/

/** Target triples this guard understands. */
export const KNOWN_TRIPLES = Object.freeze([
  'win32-x64',
  'win32-arm64',
  'darwin-x64',
  'darwin-arm64',
  'linux-x64',
])

function parseTriple(triple) {
  const m = TRIPLE_RE.exec(String(triple || ''))
  if (!m) return null
  return { os: m[1], arch: m[2] }
}

// Per-triple platform package + binary filename tables.
// `null` means "this target does not need that package" (documented reason in the entry).
const FFI_RS = {
  'win32-x64': ['@yuuang/ffi-rs-win32-x64-msvc', 'ffi-rs.win32-x64-msvc.node'],
  'win32-arm64': ['@yuuang/ffi-rs-win32-arm64-msvc', 'ffi-rs.win32-arm64-msvc.node'],
  'darwin-x64': ['@yuuang/ffi-rs-darwin-x64', 'ffi-rs.darwin-x64.node'],
  'darwin-arm64': ['@yuuang/ffi-rs-darwin-arm64', 'ffi-rs.darwin-arm64.node'],
  'linux-x64': ['@yuuang/ffi-rs-linux-x64-gnu', 'ffi-rs.linux-x64-gnu.node'],
}

const FFF_BIN = {
  'win32-x64': ['@ff-labs/fff-bin-win32-x64', 'fff_c.dll'],
  'win32-arm64': ['@ff-labs/fff-bin-win32-arm64', 'fff_c.dll'],
  'darwin-x64': ['@ff-labs/fff-bin-darwin-x64', 'libfff_c.dylib'],
  'darwin-arm64': ['@ff-labs/fff-bin-darwin-arm64', 'libfff_c.dylib'],
  'linux-x64': ['@ff-labs/fff-bin-linux-x64-gnu', 'libfff_c.so'],
}

const CANVAS = {
  'win32-x64': ['@napi-rs/canvas-win32-x64-msvc', 'skia.win32-x64-msvc.node'],
  'win32-arm64': ['@napi-rs/canvas-win32-arm64-msvc', 'skia.win32-arm64-msvc.node'],
  'darwin-x64': ['@napi-rs/canvas-darwin-x64', 'skia.darwin-x64.node'],
  'darwin-arm64': ['@napi-rs/canvas-darwin-arm64', 'skia.darwin-arm64.node'],
  'linux-x64': ['@napi-rs/canvas-linux-x64-gnu', 'skia.linux-x64-gnu.node'],
}

const CLIPBOARD = {
  'win32-x64': ['@mariozechner/clipboard-win32-x64-msvc', 'clipboard.win32-x64-msvc.node'],
  'win32-arm64': ['@mariozechner/clipboard-win32-arm64-msvc', 'clipboard.win32-arm64-msvc.node'],
  'darwin-x64': ['@mariozechner/clipboard-darwin-x64', 'clipboard.darwin-x64.node'],
  'darwin-arm64': ['@mariozechner/clipboard-darwin-arm64', 'clipboard.darwin-arm64.node'],
  'linux-x64': ['@mariozechner/clipboard-linux-x64-gnu', 'clipboard.linux-x64-gnu.node'],
}

const STEAMWORKS_BINDING = {
  'win32-x64': 'dist/win64/steamworksjs.win32-x64-msvc.node',
  // win32-arm64: steamworks.js 0.4.0 has no arm64 binding; the arm64 app spawns the
  // staged x64 Electron helper instead (electron-builder.arm64.yml → steam-helper-x64).
  'darwin-x64': 'dist/osx/steamworksjs.darwin-x64.node',
  'darwin-arm64': 'dist/osx/steamworksjs.darwin-arm64.node',
  'linux-x64': 'dist/linux64/steamworksjs.linux-x64-gnu.node',
}

/**
 * Required native/platform artifacts for one target triple.
 * @param {string} triple e.g. 'win32-x64'
 * @returns {Array<{dep:string,pkg:string,file:string,source:string,expect?:boolean}>}
 */
export function buildNativeManifest(triple) {
  const t = parseTriple(triple)
  if (!t) {
    throw new Error(
      `unknown platform triple "${triple}" (expected one of ${KNOWN_TRIPLES.join(', ')})`,
    )
  }
  const { os, arch } = t
  const entries = []

  // better-sqlite3 — prebuild ships inside the package tarball.
  entries.push({
    dep: 'better-sqlite3',
    pkg: 'better-sqlite3',
    file: `prebuilds/${os}-${arch}.node`,
    source: 'better-sqlite3@13.0.3 tarball prebuilds/ (verified on disk: 8 files, all os/arch)',
  })

  // koffi — @koromix/koffi-{os}-{arch}/{os}_{arch}/koffi.node
  entries.push({
    dep: 'koffi',
    pkg: `@koromix/koffi-${os}-${arch}`,
    file: `${os}_${arch}/koffi.node`,
    source:
      'koffi@3.1.2 optionalDependencies + node_modules/koffi/src/koffi/index.cjs:153-176 loader',
  })

  const push = (dep, table, source) => {
    const hit = table[triple]
    if (!hit) return
    entries.push({ dep, pkg: hit[0], file: hit[1], source })
  }

  push(
    'ffi-rs',
    FFI_RS,
    'ffi-rs@1.3.6 optionalDependencies (node_modules/ffi-rs/package.json); naming confirmed vs installed linux-x64-gnu sibling',
  )
  push(
    'fff-bin',
    FFF_BIN,
    '@ff-labs/fff-node@0.10.3 optionalDependencies + dist/src/platform.js:70-109',
  )
  push(
    '@napi-rs/canvas',
    CANVAS,
    '@napi-rs/canvas@0.1.100 optionalDependencies (required by pdfjs-dist); naming confirmed vs linux-x64-gnu sibling',
  )
  push(
    'clipboard',
    CLIPBOARD,
    '@mariozechner/clipboard@0.3.9 optionalDependencies (optional dep of @earendil-works/pi-coding-agent); naming confirmed vs linux-x64-gnu sibling',
  )

  // pi-tui — prebuilds carried inside the tarball ("files" includes native/**/prebuilds).
  if (os === 'win32') {
    entries.push({
      dep: '@earendil-works/pi-tui',
      pkg: '@earendil-works/pi-tui',
      file: `native/win32/prebuilds/win32-${arch}/win32-console-mode.node`,
      source:
        '@earendil-works/pi-tui@0.84.2 package.json "files" + verified on disk (win32-x64 & win32-arm64)',
    })
  } else if (os === 'darwin') {
    entries.push({
      dep: '@earendil-works/pi-tui',
      pkg: '@earendil-works/pi-tui',
      file: `native/darwin/prebuilds/darwin-${arch}/darwin-modifiers.node`,
      source:
        '@earendil-works/pi-tui@0.84.2 package.json "files" + verified on disk (darwin-x64 & darwin-arm64)',
    })
  }
  // linux: pi-tui ships no linux prebuild (its C shim is win32/darwin only).

  // steamworks.js — single package carrying every platform's dist/.
  const swFile = STEAMWORKS_BINDING[triple]
  if (swFile) {
    entries.push({
      dep: 'steamworks.js',
      pkg: 'steamworks.js',
      file: swFile,
      source: 'steamworks.js@0.4.0 dist/ (node_modules/steamworks.js/index.js:5-18)',
    })
  }

  return entries
}

/**
 * Build-time-only artifacts that must exist for the HOST running the packaging
 * pipeline (e.g. rollup's native lzma binding for `electron-vite build`).
 * rollup 4.62.4 declares only the linux-x64-gnu variant.
 * @param {string} hostTriple e.g. 'linux-x64'
 */
export function buildHostBuildManifest(hostTriple) {
  if (hostTriple === 'linux-x64') {
    return [
      {
        dep: 'rollup → @napi-rs/lzma (build-time, host)',
        pkg: '@napi-rs/lzma-linux-x64-gnu',
        file: 'lzma.linux-x64-gnu.node',
        source: 'node_modules/rollup/package.json optionalDependencies (@napi-rs/lzma-linux-x64-gnu@1.5.1)',
      },
    ]
  }
  return []
}

/** Candidate node_modules roots, in resolution order. */
export function resolveModulesRoot(explicit) {
  const envRoot = explicit || process.env.FATIAO_MODULES_ROOT
  if (envRoot) return [resolve(envRoot)]
  return [join(desktopRoot, 'node_modules'), join(repoRoot, 'node_modules')]
}

const BINARY_EXT_RE = /\.(node|dll|so|dylib)$/i

function findBinaryHeuristic(dir) {
  try {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      let st
      try {
        st = statSync(p)
      } catch {
        continue
      }
      if (st.isFile() && BINARY_EXT_RE.test(name)) return p
      if (st.isDirectory()) {
        const nested = findBinaryHeuristic(p)
        if (nested) return nested
      }
    }
  } catch {
    /* unreadable dir → treat as absent */
  }
  return null
}

/**
 * Assert that every native/platform package for `triple` is installed with its
 * binary present. Pure check — never exits the process (the CLI wrapper does).
 *
 * @param {string} triple 'win32-x64' | ...
 * @param {{modulesRoot?:string, hostTriple?:string, includeHostBuild?:boolean}} [options]
 * @returns {{ok:boolean,triple:string,missing:Array,present:Array,roots:string[]}}
 */
export function assertPlatform(triple, options = {}) {
  const { modulesRoot, hostTriple, includeHostBuild = false } = options
  const roots = resolveModulesRoot(modulesRoot)
  const entries = buildNativeManifest(triple)
  if (includeHostBuild && hostTriple) entries.push(...buildHostBuildManifest(hostTriple))

  const missing = []
  const present = []

  for (const e of entries) {
    let exact = null
    let heuristic = null
    let pkgSeen = false
    for (const root of roots) {
      const pkgDir = join(root, e.pkg)
      const exactPath = join(pkgDir, e.file)
      if (existsSync(exactPath)) {
        exact = exactPath
        break
      }
      if (existsSync(pkgDir)) {
        pkgSeen = true
        if (!heuristic) heuristic = findBinaryHeuristic(pkgDir)
      }
    }
    if (exact) {
      present.push({ ...e, path: exact, exact: true })
    } else if (pkgSeen && heuristic) {
      // Package installed but the expected filename moved (dependency renamed its
      // artifact). Still a usable binary → pass, but say so, so naming drift is visible.
      present.push({ ...e, path: heuristic, exact: false })
    } else {
      missing.push({
        ...e,
        expected: join(roots[0], e.pkg, e.file),
        reason: pkgSeen ? 'package present but no binary found inside it' : 'package not installed',
      })
    }
  }

  return { ok: missing.length === 0, triple, missing, present, roots }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function fail(msg, code = 1) {
  console.error('rebuild-native:', msg)
  finish(code)
}

function parseArgs(argv) {
  let arch
  const assertPlatforms = []
  let modulesRoot
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--arch' && argv[i + 1]) {
      arch = argv[++i]
    } else if (a.startsWith('--arch=')) {
      arch = a.slice('--arch='.length)
    } else if (a === '--assert-platform' && argv[i + 1]) {
      assertPlatforms.push(argv[++i])
    } else if (a.startsWith('--assert-platform=')) {
      assertPlatforms.push(a.slice('--assert-platform='.length))
    } else if (a === '--modules-root' && argv[i + 1]) {
      modulesRoot = argv[++i]
    } else if (a.startsWith('--modules-root=')) {
      modulesRoot = a.slice('--modules-root='.length)
    }
  }
  if (!arch && process.env.FATIAO_NATIVE_ARCH) {
    arch = process.env.FATIAO_NATIVE_ARCH
  }
  return { arch, assertPlatforms, modulesRoot }
}

const parsedArgs = parseArgs(process.argv.slice(2))
const requestedAsserts = parsedArgs.assertPlatforms
const hostTriple = `${process.platform}-${process.arch}`

function runPlatformAsserts() {
  let ok = true
  for (const triple of requestedAsserts) {
    if (!parseTriple(triple)) {
      console.error(
        `rebuild-native: --assert-platform "${triple}" is not a known triple; expected one of ${KNOWN_TRIPLES.join(', ')}`,
      )
      ok = false
      continue
    }
    const res = assertPlatform(triple, {
      modulesRoot: parsedArgs.modulesRoot,
      hostTriple,
      includeHostBuild: true,
    })
    console.log(
      `--assert-platform ${triple}: ${res.present.length} native artifact(s) present, ${res.missing.length} missing (node_modules roots: ${res.roots.join(', ')})`,
    )
    for (const p of res.present) {
      console.log(`   ok   ${p.dep} → ${p.path}${p.exact ? '' : '  (found via dir scan, expected filename differs)'}`)
    }
    if (res.missing.length) {
      ok = false
      console.error('')
      console.error(`--assert-platform ${triple}: FAIL — ${res.missing.length} required native package(s) missing:`)
      for (const m of res.missing) {
        console.error(`   ✗ ${m.dep}`)
        console.error(`       package:  ${m.pkg}`)
        console.error(`       expected: ${m.expected}`)
        console.error(`       why:      ${m.reason}`)
        console.error(`       source:   ${m.source}`)
      }
      console.error('')
      console.error('   Fix: pnpm skipped these because it only installs optional deps for the')
      console.error('   architectures it is told about. Move supportedArchitectures into the')
      console.error('   ROOT package.json under the "pnpm" field (pnpm 9.x ignores the one in')
      console.error('   pnpm-workspace.yaml), e.g.:')
      console.error('     "pnpm": { "supportedArchitectures": { "os": ["win32","darwin","linux"], "cpu": ["x64","arm64"] } }')
      console.error('   then re-run `pnpm install` and re-package.')
      console.error('')
    }
  }
  return ok
}

function finish(code) {
  let finalCode = code
  if (requestedAsserts.length) {
    const ok = runPlatformAsserts()
    if (!ok) {
      console.error('rebuild-native: platform assertion failed — refusing to continue to electron-builder.')
      finalCode = 1
    }
  }
  process.exit(finalCode)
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

function runRebuild() {
  const { arch: archOverride } = parsedArgs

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
      return finish(0)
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
      return finish(0)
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
        return finish(0)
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
        return finish(0)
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
    return finish(0)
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
  return finish(0)
}

// Only run the rebuild when executed directly — importing this file (e.g. from a
// unit test of assertPlatform) must have no side effects.
const invokedDirectly =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (invokedDirectly) {
  runRebuild()
}
