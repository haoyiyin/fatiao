#!/usr/bin/env node
// stage-office-engine.mjs — materialise the @deepseek-ai/libreoffice-kit platform
// engine payload into apps/desktop/resources/office/<platform>/ so the installer can
// ship it (electron-builder extraResources → <resources>/office) and so
// verify-bundled-payloads.mjs can gate a build that forgot this step.
//
// WHY THIS EXISTS
// The kit body (@deepseek-ai/libreoffice-kit, ~400 KB, an ordinary ESM dependency)
// is not the engine. The engine is a per-platform optional package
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
import { createReadStream, existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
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
const KIT_PKG = '@deepseek-ai/libreoffice-kit'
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
    const kit = require_(`${KIT_PKG}/package.json`)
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
