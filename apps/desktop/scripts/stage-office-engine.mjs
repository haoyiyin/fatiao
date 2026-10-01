#!/usr/bin/env node
// stage-office-engine.mjs — materialise the @deepseek-ai/libreoffice-kit platform
// engine payload into apps/desktop/resources/office/<platform>/ so the installer can
// ship it (electron-builder extraResources → <resources>/office) and so
// verify-bundled-payloads.mjs can gate a build that forgot this step.
//
// WHY THIS EXISTS
// The kit body (@deepseek-ai/libreoffice-kit, an ordinary ESM dependency) is not the
// engine. The engine is a per-platform optional package
// (@deepseek-ai/libreoffice-kit-<target>, 145-190 MB unpacked: a prebuilt
// LibreOffice + its fonts/config). At runtime the kit finds that package *by npm
// module name*, never by a path: see lib/index.js `resolveEngine()`
//
//     require.resolve(`@deepseek-ai/libreoffice-kit-<target>/package.json`)
//
// There is no env-var or path override in the public API (createConverter /
// createConverterFactory / discoverRuntime). So the staged layout must be a
// resolvable node_modules tree:
//
//   resources/office/<platform>/node_modules/@deepseek-ai/libreoffice-kit-<engine>/
//
// and the runtime (P1-C2) must put <resources>/office/<platform> on NODE_PATH —
// require.resolve falls back to the NODE_PATH global folders, so the engine
// package resolves from there. (app.asar.unpacked cannot be used for this: 185 MB
// of engine data would bloat the archive and the .exe could not be spawned
// without unpacking, which is what extraResources is for.)
//
// P1-C4 — WHY THE KIT BODY IS STAGED HERE TOO (and why it is no longer in app.asar)
// The kit's entry points are ESM. Node's ESM resolver *ignores* NODE_PATH (that seam
// is a CJS `Module.globalPaths` concept) and it cannot read app.asar at all. So a
// packaged app whose kit body sits in `app.asar.unpacked` while its dependencies sit
// in `app.asar` resolves neither: measured out-of-repo, `dsoffice convert` dies with
// `ERR_MODULE_NOT_FOUND: Cannot find package 'fflate'`, and the very same artifact
// passes inside the repo only because Node's walk escapes `dist-electron/` into the
// monorepo's node_modules (a false green — see P0-B5/P1-C4). Staging the kit body
// next to the engine payload, together with its whole runtime dependency closure,
// makes every import self-resolving from one tree:
//
//   from <staged>/node_modules/@deepseek-ai/libreoffice-kit/lib/cli.js
//     → ESM  `import 'fflate'`            resolves <staged>/node_modules/fflate
//     → CJS  `require.resolve('@deepseek-ai/libreoffice-kit-<target>/package.json')`
//            walks up to <staged>/node_modules and finds the engine
//
// No NODE_PATH, no asar, no upward escape into a repo. The packager therefore keeps
// exactly ONE copy of the kit: this staged tree (electron-builder excludes the kit
// from the app bundle — see the `!node_modules/@deepseek-ai/libreoffice-kit/**`
// negation in electron-builder*.yml). Two copies would behave differently in
// different environments, which is the class of bug this change removes.
//
// readEngine() additionally hard-checks pkg.name / pkg.version against
// ENGINE_VERSIONS and prebuilds.json {schemaVersion:1, status:"built", platform,
// engine.kind}; a single wrong field makes the kit throw "incompatible or
// incomplete manifest". So the payload is copied byte-for-byte, package.json and
// prebuilds.json included.
//
// MPL-2.0 obligations: licenses/ (LICENSE / NOTICE / third-party) and the
// corresponding-source kit (sources/) and the manifest must ship alongside the
// binary. THIRD_PARTY_NOTICES promises they stay in the package — so staging
// copies the whole package and then proves, with prebuilds.json.files, that every
// single file hashed as published.
//
//   node apps/desktop/scripts/stage-office-engine.mjs --list
//   node apps/desktop/scripts/stage-office-engine.mjs --platform win32-x64
//   node apps/desktop/scripts/stage-office-engine.mjs --platform linux-x64 --out /tmp/x
//
// Exit 0 = staged + fully hash-verified. Anything else = nothing was published
// (the build directory is only renamed into place at the very end).

import { createHash } from 'node:crypto'
import { createReadStream, existsSync, readFileSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { enforcePosixExecBit, findEngineHelperRel, needsPosixExecBit } from './lib/payloadExecBits.mjs'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_VERSION = '1.0.0'
const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..', '..', '..')
const APP = resolve(HERE, '..')
const DEFAULT_OUT = join(APP, 'resources', 'office')
const KIT_PACKAGE = '@deepseek-ai/libreoffice-kit'
const ENGINE_PREFIX = '@deepseek-ai/libreoffice-kit'
const SCHEMA_VERSION = 1

// The kit's own ENGINE_VERSIONS table (lib/index.js). Kept here only as a
// fallback: the authoritative pin is read from the installed kit's
// optionalDependencies, so a kit bump cannot silently desync this list.
const PLATFORMS = ['win32-x64', 'win32-arm64', 'darwin-arm64', 'darwin-x64', 'linux-x64', 'wasm']
// Linux has no native 0.1.4 engine package (native Linux 0.1.1 lives in a
// separate glibc package), so a Linux build ships the `wasm` payload. It is
// staged under the *platform* name the packager and the packaged app expect
// ("linux-x64"), not under the npm package's own suffix — the directory name is
// the platform id everywhere else (packaging config, receipt, verifier).
const ENGINE_FOR_PLATFORM = { 'linux-x64': 'wasm' }
const engineFor = (platform) => ENGINE_FOR_PLATFORM[platform] ?? platform
const FALLBACK_VERSION = '0.1.4'

// Windows MAX_PATH is 260; the installer root plus `<resources>/office/` eats
// ~110 of it on a default per-user NSIS install. Refuse anything whose staged
// path (relative to resources/office/) would leave no headroom.
const MAX_REL_PATH = 240

const argv = process.argv.slice(2)
function arg(name) {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}
const flag = (name) => argv.includes(name)

function die(msg) {
  console.error(`stage-office-engine: ${msg}`)
  process.exit(1)
}

function resolvePlatform(raw) {
  if (!raw) die('missing --platform (use --list to see the accepted targets)')
  const platform = raw === 'linux' || raw === 'linux-arm64' ? 'linux-x64' : raw
  if (!PLATFORMS.includes(platform)) die(`unknown --platform "${raw}" (accepted: ${PLATFORMS.join(', ')})`)
  return { platform, engine: engineFor(platform) }
}

const require_ = createRequire(join(APP, 'package.json'))

/** Read the kit's declared engine version for an engine target (falls back if unreadable). */
function expectedVersion(engine) {
  try {
    const kit = require_(`${KIT_PACKAGE}/package.json`)
    const v = kit.optionalDependencies?.[`${ENGINE_PREFIX}-${engine}`]
    if (typeof v === 'string' && v) return v
    if (engine === 'wasm' && typeof kit.version === 'string') return FALLBACK_VERSION
  } catch {
    /* not installed — the --from / registry paths carry their own version */
  }
  return FALLBACK_VERSION
}

/** Locate an installed engine package, or undefined. */
function findInstalled(engine) {
  try {
    return dirname(require_.resolve(`${ENGINE_PREFIX}-${engine}/package.json`))
  } catch {
    return undefined
  }
}

// ── the kit body + its runtime dependency closure (P1-C4) ─────────────────────────────────────

/**
 * Packages deliberately left out of the staged closure, each with the evaluated reason.
 * `optionalDependencies` are not followed in general (npm uses them for platform-only payloads
 * that this tree does not need), but the exclusions below are load-bearing enough to be stated
 * rather than implied.
 */
const RUNTIME_CLOSURE_SKIP = {
  // koffi is loaded lazily inside `windowsPipes()`, the win32-only branch of `spawnNative()`
  // (`lib/cli.js`: `if (process.platform !== "win32") return spawn(...)`). On Linux/macOS it is
  // never `require`d; and koffi's actual binding is a platform package (`@koromix/koffi-*`), so
  // staging it elsewhere would ship a native module that can never load.
  koffi: 'required() only on win32 (windowsPipes → spawnNative); never loaded on this target',
}

/** Platform-only optional natives that ARE needed, per target platform. */
const PLATFORM_OPTIONAL_DEPS = {
  'win32-x64': { koffi: '@koromix/koffi-win32-x64' },
  'win32-arm64': { koffi: '@koromix/koffi-win32-arm64' },
}

/** The kit body's own package directory, resolved the way the app resolves it today. */
function findKitDir() {
  try {
    return dirname(require_.resolve(`${KIT_PACKAGE}/package.json`))
  } catch {
    return undefined
  }
}

/**
 * Directory of an installed package, found the way Node will find it at runtime (from the
 * *importing* package's own directory, so pnpm's nested vs hoisted layout is honoured). Resolves
 * the package's package.json when it is exported, else its entry file, then walks up to the
 * package root — `exports` maps routinely hide `./package.json` (fflate, @swc/helpers, …).
 */
function resolvePackageDir(fromDir, dep) {
  const req = createRequire(join(fromDir, '__fatiao_resolve__.js'))
  let entry
  try {
    entry = req.resolve(`${dep}/package.json`)
  } catch {
    entry = req.resolve(dep)
  }
  let dir = dirname(entry)
  for (let i = 0; i < 16; i++) {
    const pj = join(dir, 'package.json')
    if (existsSync(pj)) {
      try {
        if (JSON.parse(readFileSync(pj, 'utf8')).name === dep) return dir
      } catch {
        /* unreadable manifest: keep walking up */
      }
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  throw new Error(`cannot locate the package directory for "${dep}" from ${fromDir}`)
}

/**
 * Every package the staged kit body loads at runtime: the kit itself plus its transitive
 * `dependencies`, resolved from the importing package's directory. A name that resolves to two
 * different directories is a hard error — the staged tree is flattened, so it cannot express
 * npm's nesting, and silently picking one is exactly how an engine works on one machine and not
 * another. Fail-closed, because an incomplete closure is invisible until a user converts a file.
 */
async function collectRuntimeClosure(kitDir, platform) {
  const packages = new Map() // name -> { dir, version }
  const skipped = new Set()
  const queue = [{ name: KIT_PACKAGE, dir: kitDir }]
  while (queue.length) {
    const cur = queue.shift()
    if (RUNTIME_CLOSURE_SKIP[cur.name] && !platform.startsWith('win32-')) {
      skipped.add(cur.name)
      continue
    }
    const already = packages.get(cur.name)
    if (already) {
      if (resolve(already.dir) !== resolve(cur.dir)) {
        throw new Error(
          `runtime closure needs two copies of "${cur.name}" (${already.dir} and ${cur.dir}); ` +
            'a flattened staged tree cannot express that — stage them nested, or pin one version',
        )
      }
      continue
    }
    const pkg = JSON.parse(await readFile(join(cur.dir, 'package.json'), 'utf8'))
    packages.set(cur.name, { dir: cur.dir, version: pkg.version })
    for (const dep of Object.keys(pkg.dependencies ?? {})) {
      queue.push({ name: dep, dir: resolvePackageDir(cur.dir, dep) })
    }
    const opt = PLATFORM_OPTIONAL_DEPS[platform]?.[cur.name]
    if (opt) queue.push({ name: opt, dir: resolvePackageDir(cur.dir, opt) })
  }
  if (!packages.has(KIT_PACKAGE)) throw new Error(`the runtime closure does not contain ${KIT_PACKAGE}`)
  return { packages, skipped: [...skipped] }
}

/** License-bearing files a package ships at its root (upstream's own texts, never authored here). */
const LICENSE_FILE_RE = /^(licen[cs]e|copying|notice|copyrightnotice)(\.[a-z0-9]+)?$/i

async function sha256File(file) {
  const h = createHash('sha256')
  await new Promise((res, rej) => {
    createReadStream(file).on('data', (d) => h.update(d)).on('error', rej).on('end', res)
  })
  return h.digest('hex')
}

async function walkFiles(root, rel = '', out = []) {
  for (const e of await readdir(join(root, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) await walkFiles(root, r, out)
    else if (e.isFile()) out.push(r)
  }
  return out
}

function tarExtract(tgz, dir) {
  const r = spawnSync('tar', ['-xzf', tgz, '-C', dir], { encoding: 'utf8' })
  if (r.error) throw new Error(`tar failed to run (${r.error.message}); a system tar is required to unpack a registry tarball`)
  if (r.status !== 0) throw new Error(`tar exited ${r.status}: ${(r.stderr || '').trim()}`)
}

/**
 * Download the platform package from the npm registry when it is not installed
 * (a cross-platform build host: the Linux packaging machine has no win32 payload
 * until pnpm materialises the optional dependency). Integrity is checked against
 * dist.integrity before anything is unpacked.
 */
async function fetchFromRegistry(name, version, work) {
  const registry = process.env.FATIAO_OFFICE_REGISTRY || process.env.npm_config_registry || 'https://registry.npmjs.org'
  const metaRes = await fetch(`${registry.replace(/\/$/, '')}/${name.replace('/', '%2f')}`)
  if (!metaRes.ok) throw new Error(`registry metadata for ${name} returned HTTP ${metaRes.status}`)
  const meta = await metaRes.json()
  const entry = meta.versions?.[version]
  if (!entry?.dist?.tarball) throw new Error(`${name}@${version} is not published (${Object.keys(meta.versions ?? {}).join(', ') || 'no versions'})`)
  const tarballUrl = entry.dist.tarball
  const integrity = entry.dist.integrity
  const res = await fetch(tarballUrl)
  if (!res.ok) throw new Error(`tarball ${tarballUrl} returned HTTP ${res.status}`)
  const buf = Buffer.from(await res.arrayBuffer())
  if (typeof integrity === 'string' && integrity.startsWith('sha512-')) {
    const actual = createHash('sha512').update(buf).digest('base64')
    if (`sha512-${actual}` !== integrity) throw new Error(`integrity mismatch for ${tarballUrl}: expected ${integrity}, got sha512-${actual}`)
  }
  const tarballSha256 = createHash('sha256').update(buf).digest('hex')
  const tgz = join(work, basename(tarballUrl))
  await writeFile(tgz, buf)
  tarExtract(tgz, work)
  return { dir: join(work, 'package'), tarballUrl, integrity, tarballSha256, kind: 'registry-tarball' }
}

/** Read + validate the engine package manifest the same way the kit's readEngine does. */
async function readManifest(dir, engine, expected) {
  const pkgPath = join(dir, 'package.json')
  const manifestPath = join(dir, 'prebuilds.json')
  if (!existsSync(pkgPath)) throw new Error(`source package has no package.json: ${dir}`)
  if (!existsSync(manifestPath)) throw new Error(`source package has no prebuilds.json: ${dir}`)
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  const backend = engine === 'wasm' ? 'wasm' : 'native'
  const problems = []
  if (pkg.name !== `${ENGINE_PREFIX}-${engine}`) problems.push(`package.json name is "${pkg.name}", engine resolver requires "${ENGINE_PREFIX}-${engine}"`)
  if (expected && pkg.version !== expected) problems.push(`package.json version ${pkg.version} != pinned ${expected}`)
  if (manifest.schemaVersion !== SCHEMA_VERSION) problems.push(`prebuilds.json schemaVersion ${manifest.schemaVersion} != ${SCHEMA_VERSION}`)
  if (manifest.version !== pkg.version) problems.push(`prebuilds.json version ${manifest.version} != package.json ${pkg.version}`)
  if (manifest.status !== 'built') problems.push(`prebuilds.json status "${manifest.status}" != "built"`)
  if (manifest.platform !== engine) problems.push(`prebuilds.json platform "${manifest.platform}" != "${engine}"`)
  if (manifest.engine?.kind !== backend) problems.push(`prebuilds.json engine.kind "${manifest.engine?.kind}" != "${backend}"`)
  if (!manifest.files || typeof manifest.files !== 'object') problems.push('prebuilds.json has no files map')
  if (problems.length) throw new Error(`incompatible or incomplete manifest in ${dir}:\n  - ${problems.join('\n  - ')}`)
  return { pkg, manifest }
}

async function stage({ platform, engine, out, from, forceRegistry }) {
  const name = `${ENGINE_PREFIX}-${engine}`
  const expected = expectedVersion(engine)

  let source
  let tmpWork
  if (from) {
    source = { dir: resolve(from), kind: 'from', path: resolve(from) }
  } else if (!forceRegistry) {
    const installed = findInstalled(engine)
    if (installed) source = { dir: installed, kind: 'node_modules', path: relative(REPO, installed).split(sep).join('/') }
  }
  if (!source) {
    tmpWork = await mkdtemp(join(tmpdir(), 'fatiao-office-stage-'))
    console.log(`stage-office-engine: ${name} not installed; fetching ${expected} from the registry`)
    source = await fetchFromRegistry(name, expected, tmpWork)
  }

  try {
    const { pkg, manifest } = await readManifest(source.dir, engine, expected)
    const version = pkg.version

    const listed = Object.keys(manifest.files)
    const actual = await walkFiles(source.dir)
    const actualSet = new Set(actual)
    const listedSet = new Set(listed)

    const missing = listed.filter((f) => !actualSet.has(f))
    const extras = actual.filter((f) => !listedSet.has(f) && f !== 'package.json' && f !== 'prebuilds.json')

    // Longest staged path, measured from resources/office/ (i.e. including the
    // <platform>/ dir) — the most conservative reading vs the Windows 260 limit.
    const relPrefix = `${platform}/node_modules/${name}/`
    let longest = { path: '', length: 0 }
    for (const f of actual) {
      const r = relPrefix + f
      if (r.length > longest.length) longest = { path: r, length: r.length }
    }
    if (longest.length > MAX_REL_PATH) {
      throw new Error(
        `staged path too long for Windows: ${longest.length} chars (limit ${MAX_REL_PATH})\n      ${longest.path}\n` +
          '      Shorten the install root or flatten the payload before shipping.',
      )
    }

    // Hash everything before touching the destination so a bad payload never
    // produces a half-materialised engine directory.
    const hashes = {}
    const mismatches = []
    for (const f of listed) {
      if (!actualSet.has(f)) continue // reported by `missing` below
      const got = await sha256File(join(source.dir, f))
      hashes[f] = got
      if (got !== manifest.files[f]) mismatches.push(`${f}\n      expected ${manifest.files[f]}\n      actual   ${got}`)
    }
    if (missing.length) throw new Error(`prebuilds.json lists ${missing.length} file(s) that are not in the source package:\n  ${missing.slice(0, 10).join('\n  ')}${missing.length > 10 ? `\n  ... ${missing.length - 10} more` : ''}`)
    if (mismatches.length) throw new Error(`sha256 mismatch for ${mismatches.length} file(s) — the payload does not match prebuilds.json:\n  - ${mismatches.slice(0, 5).join('\n  - ')}${mismatches.length > 5 ? `\n  ... ${mismatches.length - 5} more` : ''}`)
    if (extras.length) throw new Error(`source package has ${extras.length} file(s) not covered by prebuilds.json.files (drift/tamper):\n  ${extras.slice(0, 10).join('\n  ')}`)

    for (const required of ['licenses', 'sources']) {
      if (!existsSync(join(source.dir, required))) throw new Error(`MPL-2.0 obligation: the engine package has no ${required}/ directory`)
    }

    // The kit body and its ESM closure ride in the same staged node_modules tree (P1-C4). Computed
    // before anything is copied so a closure that cannot be expressed (a name needing two
    // versions, a dependency that is not installed) fails the stage instead of publishing a tree
    // that resolves on the build machine and nowhere else.
    const kitDir = findKitDir()
    if (!kitDir) throw new Error(`${KIT_PACKAGE} is not installed — it is what the staged CLI and the host load the engine through`)
    const closure = await collectRuntimeClosure(kitDir, platform)

    // Build in a sibling temp dir, then rename into place — an interrupted or
    // failed run must never leave a directory that the packaging gate might read
    // as "staged".
    await mkdir(out, { recursive: true })
    const buildDir = await mkdtemp(join(out, `.stage-${platform}-`))
    let published = false
    try {
      const engineDst = join(buildDir, 'node_modules', name)
      await mkdir(dirname(engineDst), { recursive: true })
      await cp(source.dir, engineDst, { recursive: true, dereference: false, force: true })

      // The native helper must stay EXECUTABLE for the platforms that have an exec bit. `fs.cp`
      // preserves the source mode today (measured: -rwxr-xr-x in every staged tree), but nothing
      // enforced it and the failure mode is silent: a bit lost between here and the user's machine
      // surfaces as EACCES inside posix_spawn, i.e. the product reports E_OFFICE_ENGINE for every
      // conversion on that OS while the build machine never shows a symptom. Fatiao ships macOS
      // arm64 + Windows x64/arm64, so darwin is the target that cares. See lib/payloadExecBits.mjs.
      const helperRel = findEngineHelperRel(engineDst)
      let engineHelper = null
      if (helperRel) {
        if (needsPosixExecBit(platform)) {
          const enforced = await enforcePosixExecBit(join(engineDst, helperRel))
          engineHelper = { rel: helperRel, mode: enforced.mode.toString(8).padStart(4, '0'), repaired: enforced.changed }
          if (enforced.changed) {
            console.log(`stage-office-engine: ${platform} helper ${helperRel} was not executable — restored mode ${engineHelper.mode}`)
          }
        } else {
          engineHelper = { rel: helperRel, mode: null, repaired: false }
        }
      }

      // Kit body + its runtime closure, flattened into the same node_modules/ (nested
      // node_modules/ dirs are stripped: every edge is re-expressed as a top-level package,
      // which the closure walk proved is conflict-free). License texts ride in licenses/.
      const closureFiles = {}
      const closureMeta = {}
      const licensesDir = join(buildDir, 'licenses')
      await mkdir(licensesDir, { recursive: true })
      for (const [name_, info] of closure.packages) {
        const dst = join(buildDir, 'node_modules', name_)
        await mkdir(dirname(dst), { recursive: true })
        await cp(info.dir, dst, {
          recursive: true,
          force: true,
          dereference: false,
          // Keep the *contents* of every package but drop npm's nesting; the flattening above is
          // what makes the tree portable (a nested node_modules/ under a symlinked pnpm store can
          // be a junction that does not survive a copy).
          filter: (src) => basename(src) !== 'node_modules',
        })
        const copied = JSON.parse(await readFile(join(dst, 'package.json'), 'utf8'))
        if (copied.name !== name_) throw new Error(`staged ${name_}/package.json declares name "${copied.name}"`)

        const rels = await walkFiles(dst)
        let bytes = 0
        for (const rel of rels) {
          const p = join(dst, rel)
          closureFiles[`${name_}/${rel}`] = await sha256File(p)
          bytes += (await stat(p)).size
        }

        // Licence obligations: ship the texts upstream actually ships. When a package ships no
        // standalone licence file (fontkit/saxes/brotli/dfa do not), its README is copied instead —
        // it is the upstream document that carries the licence statement, and inventing a text
        // here would be worse than shipping none.
        const rootEntries = await readdir(info.dir)
        let licenseFiles = rootEntries.filter((f) => LICENSE_FILE_RE.test(f)).sort()
        let readmeFallback = false
        if (!licenseFiles.length && rootEntries.includes('README.md')) {
          licenseFiles = ['README.md']
          readmeFallback = true
        }
        const shippedLicenses = []
        for (const f of licenseFiles) {
          const out = join(licensesDir, `${name_.replace(/[/@]/g, '_')}-${f}`)
          await cp(join(info.dir, f), out, { force: true })
          shippedLicenses.push(basename(out))
        }
        closureMeta[name_] = {
          version: copied.version,
          path: `node_modules/${name_}`,
          fileCount: rels.length,
          bytes,
          license: { declared: copied.license ?? null, files: shippedLicenses, readmeFallback },
        }
      }
      const licenseCount = (await readdir(licensesDir)).length
      for (const [rel, hash] of Object.entries(closureFiles)) {
        const full = `${platform}/node_modules/${rel}`
        if (full.length > longest.length) longest = { path: full, length: full.length }
      }
      if (longest.length > MAX_REL_PATH) {
        throw new Error(
          `staged path too long for Windows: ${longest.length} chars (limit ${MAX_REL_PATH})\n      ${longest.path}\n` +
            '      Shorten the install root or flatten the payload before shipping.',
        )
      }

      const totalBytes = (await Promise.all(actual.map((f) => stat(join(source.dir, f))))).reduce((n, s) => n + s.size, 0)

      const receipt = {
        schemaVersion: 1,
        script: 'stage-office-engine.mjs',
        scriptVersion: SCRIPT_VERSION,
        platform,
        // The npm package / manifest platform actually staged. Equal to
        // `platform` except on linux-x64, which ships the wasm payload.
        engineTarget: engine,
        kitVersion: expected,
        enginePackage: name,
        enginePackageVersion: version,
        backend: manifest.engine.kind,
        // Evidence only: the gate asserts the mode from the files on disk (a recorded field cannot
        // catch a payload assembled by an older script). `mode: null` on Windows (no exec bit).
        engineHelper,
        source: {
          kind: source.kind,
          path: source.path,
          tarballUrl: source.tarballUrl,
          tarballIntegrity: source.integrity,
          tarballSha256: source.tarballSha256,
        },
        // Runtime contract for P1-C2: the kit resolves the engine by module name
        // (`require.resolve('@deepseek-ai/libreoffice-kit-<target>/package.json')`),
        // so the staged tree must take part in Node's module resolution.
        //
        // 层级很关键：NODE_PATH 里的每个条目都**被当作 node_modules 目录**使用
        // （查找是 <entry>/<包名>），所以条目必须是包含 @deepseek-ai/… 的那层，
        // 即 <stagedRoot>/node_modules，而不是 <stagedRoot> 本身。写高一层会导致
        // 一条也解析不到（P1-C2 自检已实测并钉住这条）。
        layout: {
          stagedRoot: `node_modules/${name}`,
          nodePathEntry: `office/${platform}/node_modules  (NODE_PATH entry: used AS a node_modules dir, i.e. it directly contains ${name})`,
          resolveBy: `require.resolve('${name}/package.json')`,
        },
        // P1-C4: both the launcher and the host load the kit BY THIS ABSOLUTE PATH, and every
        // import it makes resolves inside the same tree — no bare-specifier lookup, no NODE_PATH,
        // no upward walk into a repo. See the file header for the measured failure this fixes.
        kitEntry: `node_modules/${KIT_PACKAGE}/lib/cli.js`,
        kitModule: `node_modules/${KIT_PACKAGE}/lib/index.js`,
        runtimeClosure: {
          why:
            'the kit is ESM; Node ignores NODE_PATH for ESM and cannot read app.asar, so the kit ' +
            'body and its whole runtime dependency closure must sit in one real node_modules tree',
          resolvedFrom: relative(REPO, kitDir).split(sep).join('/') || kitDir,
          layout: `office/${platform}/node_modules/<package>/**  (flattened: each package's nested node_modules/ is re-expressed as a sibling entry)`,
          skipped: closure.skipped.map((n) => ({ name: n, why: RUNTIME_CLOSURE_SKIP[n] })),
          packages: closureMeta,
          fileCount: Object.keys(closureFiles).length,
          bytes: Object.values(closureMeta).reduce((n, m) => n + m.bytes, 0),
          licensesDir: 'licenses/',
          files: closureFiles,
        },
        stagedAt: new Date().toISOString(),
        fileCount: actual.length,
        hashedFileCount: Object.keys(hashes).length,
        totalBytes,
        longestRelativePath: { path: longest.path, length: longest.length, limit: MAX_REL_PATH },
        files: hashes,
      }
      await writeFile(join(buildDir, 'receipt.json'), `${JSON.stringify(receipt, null, 2)}\n`)

      const dest = join(out, platform)
      if (existsSync(dest)) await rm(dest, { recursive: true, force: true })
      await rename(buildDir, dest)
      published = true

      console.log(`stage-office-engine: ${name}@${version} -> ${relative(REPO, dest) || dest}`)
      console.log(`  source        ${source.kind}${source.tarballSha256 ? ` (tarball sha256 ${source.tarballSha256.slice(0, 16)}…)` : ` (${source.path})`}`)
      console.log(`  files         ${actual.length} (${Object.keys(hashes).length} hash-verified against prebuilds.json)`)
      console.log(
        `  kit closure   ${closure.packages.size} package(s), ${Object.keys(closureFiles).length} files, ` +
          `${(receipt.runtimeClosure.bytes / 1048576).toFixed(1)} MiB → node_modules/ (skipped: ${closure.skipped.join(', ') || 'none'})`,
      )
      console.log(`  licenses      ${licenseCount} text(s) → licenses/`)
      console.log(`  size          ${(totalBytes / 1048576).toFixed(1)} MiB`)
      console.log(`  longest path  ${longest.length} chars (limit ${MAX_REL_PATH})`)
      console.log(`  receipt       ${join(relative(REPO, dest) || dest, 'receipt.json')}`)
    } finally {
      if (!published) await rm(buildDir, { recursive: true, force: true })
    }
  } finally {
    if (tmpWork) await rm(tmpWork, { recursive: true, force: true })
  }
}

async function list() {
  console.log('accepted --platform targets:\n')
  for (const p of PLATFORMS) {
    const engine = engineFor(p)
    const name = `${ENGINE_PREFIX}-${engine}`
    const installed = findInstalled(engine)
    const note = engine === p ? '' : `  [engine payload: ${engine}]`
    console.log(`  ${p.padEnd(13)} ${name.padEnd(46)} v${expectedVersion(engine)}  ${installed ? 'installed' : 'not installed (registry fetch)'}${note}`)
  }
}

const platformArg = flag('--list') ? undefined : resolvePlatform(arg('--platform'))
if (flag('--list')) {
  await list()
  process.exit(0)
}
const out = resolve(arg('--out') ?? DEFAULT_OUT)
const from = arg('--from')
try {
  await stage({ ...platformArg, out, from, forceRegistry: flag('--registry') })
} catch (err) {
  console.error(`stage-office-engine: FAILED\n  ${err.message}`)
  process.exit(1)
}
