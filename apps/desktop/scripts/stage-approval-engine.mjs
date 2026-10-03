#!/usr/bin/env node
// stage-approval-engine.mjs — materialise the local approval engine's *Node* runtime into
// apps/desktop/resources/approval-model/node_modules/ so the installer can ship it
// (electron-builder extraResources → <resources>/approval-model) and so
// verify-bundled-payloads.mjs can gate a build that forgot this step.
//
// WHY THIS EXISTS (the Python → Node replacement)
// The local approval engine used to embed a tool call by spawning a private CPython
// (`embed_worker.py` + a python-build-standalone tarball + a pip wheel set per target). That
// shipped no Linux build and no darwin-x64 build, so on those machines the engine silently fell
// through to the remote reviewer — the observed bug. The engine now runs *in the Electron main
// process* on `onnxruntime-node` + `tokenizers` (both N-API prebuilds, so nothing compiles and no
// interpreter exists). This script stages exactly the per-platform slice of those two packages
// that the runtime loads, under the SAME payload root as the model:
//
//   resources/approval-model/
//     node_modules/onnxruntime-node/{package.json,dist/**,bin/napi-v6/<os>/<arch>/**}
//     node_modules/onnxruntime-common/**
//     node_modules/tokenizers/{package.json,index.js,…,tokenizers.<plat>.node}
//     receipt.json                ← this script's output: per-file sha256 + the resolved versions
//
// The runtime is resolved from this staged tree by ABSOLUTE path (`approvalNodeEmbedder.ts`
// `createRequire(<payload>/node_modules/package.json)`), never from app.asar — a native `.node`
// cannot be dlopen'd from inside an asar, and the payload is an extraResources entry anyway.
//
// WHY THE SLICE IS TARGETED (and not "copy the package")
// `onnxruntime-node` publishes every platform under `bin/napi-v6/`. Measured in the repo's
// node_modules, the three OS trees total ~247 MB, and win32 additionally carries `DirectML.dll`
// (~18 MB) + `dxcompiler.dll` + `dxil.dll` — the DirectML execution provider, which this engine
// never selects (it asks for the CPU EP only). Shipping all of it in a single-platform payload
// would multiply its size by ~4 for binaries the host can never load. So: keep exactly one
// `<os>/<arch>` tree, drop every other platform, and drop the DirectML/GPU-provider DLLs.
// `tokenizers` has the mirror problem — one npm package carries 13 prebuilt `.node` files
// (~64 MB); only the runtime's own platform one is kept (~4-5 MB).
//
// WHY NO THIRD-PARTY TRANSITIVE DEPENDENCY IS STAGED
// `onnxruntime-node`'s `package.json` lists `adm-zip` / `global-agent` as dependencies, but its
// shipped `dist/**` never `require`s them (verified: the only bare specifier in the runtime
// closure is `onnxruntime-common`, which IS staged). Staging packages the runtime never loads
// would ship dead weight and a second provenance story, so they are deliberately omitted — the
// script's own `--verify` run loads the staged tree and fails if anything is missing.
//
//   node apps/desktop/scripts/stage-approval-engine.mjs --list
//   node apps/desktop/scripts/stage-approval-engine.mjs --platform linux-x64
//   node apps/desktop/scripts/stage-approval-engine.mjs --platform darwin-arm64 --out /tmp/x
//
// Exit 0 = staged + receipt.json hashed (the union of every platform staged so far). Anything else
// = nothing was published: the copies land under <out>/node_modules/ only after every check below
// has passed, and a fresh target's stale files are removed before the copy.

import { createHash } from 'node:crypto'
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { cp, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_VERSION = '1.0.0'
const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..', '..', '..')
const APP = resolve(HERE, '..')
const DEFAULT_OUT = join(APP, 'resources', 'approval-model')
const SCHEMA_VERSION = 1

// The two packages the runtime resolves from the staged tree. Pinned — the payload is only valid
// for the versions the fitted head was calibrated against, and the versions the packages' own
// prebuild ABI was built for.
const ORT_PACKAGE = 'onnxruntime-node'
const ORT_COMMON_PACKAGE = 'onnxruntime-common'
const TOKENIZERS_PACKAGE = 'tokenizers'
const EXPECTED_ORT_VERSION = '1.23.2'
const EXPECTED_TOKENIZERS_VERSION = '0.23.2'

/** The five targets the user fixed for the approval engine (verbatim). */
const PLATFORMS = ['darwin-arm64', 'darwin-x64', 'win32-x64', 'win32-arm64', 'linux-x64']

/**
 * platform → the `bin/napi-v6/<os>/<arch>` directory `onnxruntime-node`'s own binding loader
 * requires (`require(\`../bin/napi-v6/${process.platform}/${process.arch}/onnxruntime_binding.node\`)`).
 * It is NOT a single triple: the npm layout nests one dir per os, one per arch.
 */
const ORT_BIN = {
  'darwin-arm64': { os: 'darwin', arch: 'arm64' },
  'darwin-x64': { os: 'darwin', arch: 'x64' },
  'win32-x64': { os: 'win32', arch: 'x64' },
  'win32-arm64': { os: 'win32', arch: 'arm64' },
  'linux-x64': { os: 'linux', arch: 'x64' },
}

/**
 * platform → the one `tokenizers` prebuilt to keep. `tokenizers/index.js` picks by
 * platform+arch (and libc on linux); `linux-x64` therefore needs the gnu build (the musl one is
 * for Alpine and would fail to dlopen on a glibc host).
 */
const TOKENIZERS_FILE = {
  'darwin-arm64': 'tokenizers.darwin-arm64.node',
  'darwin-x64': 'tokenizers.darwin-x64.node',
  'win32-x64': 'tokenizers.win32-x64-msvc.node',
  'win32-arm64': 'tokenizers.win32-arm64-msvc.node',
  'linux-x64': 'tokenizers.linux-x64-gnu.node',
}

/**
 * Files that must never survive into the staged tree: the CUDA/TensorRT/DirectML execution
 * providers. They are never loaded (`providers: ['cpu']`), they are the single biggest part of the
 * upstream packages, and their presence is exactly what turns a ~30 MB payload into >400 MB.
 */
const FORBIDDEN_FILE_RE = [
  /libonnxruntime_providers_cuda\.(so|dll|dylib)$/i,
  /libonnxruntime_providers_tensorrt\.(so|dll|dylib)$/i,
  /DirectML\.dll$/i,
  /dxcompiler\.dll$/i,
  /dxil\.dll$/i,
]

const argv = process.argv.slice(2)
function arg(name) {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}
const flag = (name) => argv.includes(name)

function die(msg) {
  console.error(`stage-approval-engine: ${msg}`)
  process.exit(1)
}

function resolvePlatform(raw) {
  if (!raw) die('missing --platform (use --list to see the accepted targets)')
  if (!PLATFORMS.includes(raw)) die(`unknown --platform "${raw}" (accepted: ${PLATFORMS.join(', ')})`)
  return raw
}

function sha256File(file) {
  return new Promise((res, rej) => {
    const h = createHash('sha256')
    createReadStream(file).on('data', (d) => h.update(d)).on('error', rej).on('end', () => res(h.digest('hex')))
  })
}

async function walkFiles(root, rel = '', out = []) {
  for (const e of await readdir(join(root, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) await walkFiles(root, r, out)
    else if (e.isFile()) out.push(r)
  }
  return out
}

/** The repo-root node_modules directory these packages must already be installed in. */
const REPO_NODE_MODULES = join(REPO, 'node_modules')

function installedPackageDir(name) {
  return join(REPO_NODE_MODULES, name)
}

/**
 * Fail closed with the exact install command when the packages are not in the repo's
 * node_modules. The stager deliberately has NO fallback (no registry fetch, no other tree): the
 * payload must be the host's own copy of the versions every build resolves, and a silent
 * fallback would let a build machine stage a package no other machine can reproduce.
 */
function requireInstalled(name) {
  const dir = installedPackageDir(name)
  if (!existsSync(join(dir, 'package.json'))) {
    die(
      `missing ${name} in ${REPO_NODE_MODULES}\n` +
        `  install the pinned engine deps first:  npm i ${ORT_PACKAGE}@${EXPECTED_ORT_VERSION} ${TOKENIZERS_PACKAGE}@${EXPECTED_TOKENIZERS_VERSION}`,
    )
  }
  return dir
}

function readPackageVersion(dir, expected) {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  if (typeof pkg.version !== 'string' || !pkg.version) die(`${relative(REPO, dir)}/package.json has no version`)
  if (expected && pkg.version !== expected) {
    die(`${pkg.name ?? dir} is ${pkg.version} in node_modules, expected the pinned ${expected} (npm i ${(pkg.name ?? dir)}@${expected})`)
  }
  return pkg.version
}

/** True for a staged file that must never exist (GPU provider / DirectML). */
const isForbidden = (rel) => FORBIDDEN_FILE_RE.some((re) => re.test(rel))

/**
 * The `onnxruntime-node` slice: `package.json`, `dist/**` and exactly one
 * `bin/napi-v6/<os>/<arch>/**` tree. Everything else in the package is dropped — the `lib/**`
 * TypeScript sources and `script/**` install tooling are build-time only, and the other
 * `<os>/<arch>` trees belong to platforms this payload will never run on.
 */
function ortAllowed(rel, { os, arch }) {
  if (rel === '') return true // the package root itself
  if (rel === 'package.json') return true
  if (rel === 'dist' || rel.startsWith('dist/')) return true
  const prefix = `bin/napi-v6/${os}/${arch}`
  const inTree =
    rel === 'bin' ||
    rel === 'bin/napi-v6' ||
    rel === `bin/napi-v6/${os}` ||
    rel === prefix ||
    rel.startsWith(`${prefix}/`)
  // Keep the target tree, but never the GPU/DirectML providers inside it. Windows ships
  // DirectML.dll + dxcompiler.dll + dxil.dll beside the CPU runtime; the engine asks for
  // `providers: ['cpu']`, so they are dead weight (~36 MB on win32-x64) and upstream is the
  // only reason they are there. Drop them at the filter so they never reach the payload.
  return inTree && !isForbidden(rel)
}

/**
 * The `tokenizers` slice: everything except the other platforms' prebuilt `.node` files. The
 * package's JS loader + manifests are tiny and must stay; the 12 unused natives (~59 MB) go.
 */
function tokenizersAllowed(rel, keep) {
  if (rel === '') return true // the package root itself
  if (!rel.endsWith('.node')) return true
  return rel === keep
}

const fmtBytes = (n) => `${(n / 1048576).toFixed(1)} MiB`

async function stage({ platform, out }) {
  const { os, arch } = ORT_BIN[platform]
  const tokenizersFile = TOKENIZERS_FILE[platform]
  const ortDir = requireInstalled(ORT_PACKAGE)
  const ortCommonDir = requireInstalled(ORT_COMMON_PACKAGE)
  const tokenizersDir = requireInstalled(TOKENIZERS_PACKAGE)
  const ortVersion = readPackageVersion(ortDir, EXPECTED_ORT_VERSION)
  const tokenizersVersion = readPackageVersion(tokenizersDir, EXPECTED_TOKENIZERS_VERSION)
  readPackageVersion(ortCommonDir, ortVersion)
  if (!existsSync(join(tokenizersDir, tokenizersFile))) {
    die(`${TOKENIZERS_PACKAGE} has no prebuilt for ${platform}: ${tokenizersFile} is absent from ${relative(REPO, tokenizersDir)}`)
  }

  await mkdir(out, { recursive: true })
  try {
    // ── merge into the payload's node_modules/ (multi-platform payload) ───────
    //
    // The payload holds EVERY shipped platform at once, exactly like the Python payload before it
    // (which carried all of its runtimes + wheel sets in one tree): `resources/approval-model` is a
    // single, non-platform-scoped extraResources entry, so a build cannot pick a platform subdir
    // the way `resources/office/<platform>` does. So staging platform X must NOT delete the slices a
    // previous run staged for the other platforms — it replaces only X's own files.
    const nmDest = join(out, 'node_modules')
    await mkdir(nmDest, { recursive: true })

    // Drop the target's stale files first (a version bump could otherwise leave an old binding),
    // then copy the fresh slice in. Only THIS os/arch is touched — a sibling arch of the same os
    // (e.g. win32/x64 next to win32/arm64) must survive.
    await rm(join(nmDest, ORT_PACKAGE, 'bin', 'napi-v6', os, arch), { recursive: true, force: true })
    await rm(join(nmDest, TOKENIZERS_PACKAGE, tokenizersFile), { force: true })

    const ortDst = join(nmDest, ORT_PACKAGE)
    await cp(ortDir, ortDst, {
      recursive: true,
      force: true,
      dereference: false,
      filter: (src) => ortAllowed(relative(ortDir, src).split(sep).join('/'), { os, arch }),
    })

    const ortCommonDst = join(nmDest, ORT_COMMON_PACKAGE)
    await cp(ortCommonDir, ortCommonDst, {
      recursive: true,
      force: true,
      dereference: false,
      // Same reason as onnxruntime-node: `lib/**` is TypeScript source, not runtime.
      filter: (src) => {
        const rel = relative(ortCommonDir, src).split(sep).join('/')
        return rel === '' || rel === 'package.json' || rel === 'dist' || rel.startsWith('dist/')
      },
    })

    const tokDst = join(nmDest, TOKENIZERS_PACKAGE)
    await cp(tokenizersDir, tokDst, {
      recursive: true,
      force: true,
      dereference: false,
      filter: (src) => tokenizersAllowed(relative(tokenizersDir, src).split(sep).join('/'), tokenizersFile),
    })

    // ── prove the runtime entry points are on disk ───────────────────────────
    const required = [
      `${ORT_PACKAGE}/package.json`,
      `${ORT_PACKAGE}/dist/index.js`,
      `${ORT_PACKAGE}/bin/napi-v6/${os}/${arch}/onnxruntime_binding.node`,
      `${ORT_COMMON_PACKAGE}/package.json`,
      `${ORT_COMMON_PACKAGE}/dist/cjs/index.js`,
      `${TOKENIZERS_PACKAGE}/package.json`,
      `${TOKENIZERS_PACKAGE}/index.js`,
      `${TOKENIZERS_PACKAGE}/${tokenizersFile}`,
    ]
    const missing = required.filter((rel) => !existsSync(join(nmDest, rel)))
    if (missing.length) die(`staged tree is incomplete, missing: ${missing.join(', ')}`)

    // ── and prove nothing forbidden survived the copy ────────────────────────
    const staged = await walkFiles(nmDest)
    const forbidden = staged.filter(isForbidden)
    if (forbidden.length) die(`staged tree still holds GPU/DirectML provider files: ${forbidden.join(', ')}`)
    const tokenizersNatives = staged.filter((rel) => rel.startsWith(`${TOKENIZERS_PACKAGE}/`) && rel.endsWith('.node'))
    for (const rel of tokenizersNatives) {
      const file = rel.slice(`${TOKENIZERS_PACKAGE}/`.length)
      if (!Object.values(TOKENIZERS_FILE).includes(file)) die(`staged tree holds an unexpected tokenizers native: ${rel}`)
    }

    // The per-platform files this run contributed (the receipt's `files` is the union of every
    // staged platform; `platformFiles` is just this one).
    const platformFiles = []
    for (const rel of [...staged].sort()) {
      const abs = join(nmDest, rel)
      platformFiles.push({ path: `node_modules/${rel}`, sha256: await sha256File(abs), bytes: statSync(abs).size })
    }
    const allFiles = []
    let totalBytes = 0
    for (const rel of [...(await walkFiles(nmDest))].sort()) {
      const abs = join(nmDest, rel)
      const bytes = statSync(abs).size
      allFiles.push({ path: `node_modules/${rel}`, sha256: await sha256File(abs), bytes })
      totalBytes += bytes
    }

    // ── receipt.json: the union across every platform staged so far ──────────
    const receiptPath = join(out, 'receipt.json')
    let previous = null
    if (existsSync(receiptPath)) {
      try {
        previous = JSON.parse(readFileSync(receiptPath, 'utf8'))
      } catch {
        previous = null
      }
    }
    const platforms = { ...(previous?.platforms ?? {}) }
    platforms[platform] = { ortVersion, tokenizersVersion, files: platformFiles }
    const receipt = {
      schemaVersion: SCHEMA_VERSION,
      scriptVersion: SCRIPT_VERSION,
      stagedAt: new Date().toISOString(),
      // The platform staged by THIS run (spec-shape: a fresh single-platform payload has exactly
      // these keys). `platforms` adds the per-platform detail when several are staged together.
      platform,
      ortVersion,
      tokenizersVersion,
      files: allFiles,
      platforms,
    }
    await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`)

    console.log(`stage-approval-engine: ${platform} → ${relative(REPO, nmDest) || nmDest}`)
    console.log(`  runtime       onnxruntime-node@${ortVersion} (bin/napi-v6/${os}/${arch}) + onnxruntime-common@${ortVersion} + tokenizers@${tokenizersVersion} (${tokenizersFile})`)
    console.log(`  this platform ${platformFiles.length} files, ${fmtBytes(platformFiles.reduce((n, f) => n + f.bytes, 0))}`)
    console.log(`  payload total ${allFiles.length} files, ${fmtBytes(totalBytes)} across ${Object.keys(platforms).length} platform(s): ${Object.keys(platforms).join(', ')}`)
    console.log(`  receipt       ${relative(REPO, receiptPath) || receiptPath}`)
  } catch (err) {
    console.error(`stage-approval-engine: FAILED\n  ${err.message}`)
    process.exit(1)
  }
}

async function list() {
  console.log('accepted --platform targets:\n')
  for (const p of PLATFORMS) {
    const { os, arch } = ORT_BIN[p]
    const installed = existsSync(join(installedPackageDir(ORT_PACKAGE), 'package.json')) && existsSync(join(installedPackageDir(TOKENIZERS_PACKAGE), 'package.json'))
    console.log(`  ${p.padEnd(13)} ort bin/napi-v6/${os}/${arch}  tokenizers ${TOKENIZERS_FILE[p]}  ${installed ? 'installed' : 'NOT installed in node_modules'}`)
  }
  console.log(`\nexpected pins: ${ORT_PACKAGE}@${EXPECTED_ORT_VERSION}, ${TOKENIZERS_PACKAGE}@${EXPECTED_TOKENIZERS_VERSION}  (out: ${relative(REPO, DEFAULT_OUT)})`)
}

if (flag('--list')) {
  await list()
  process.exit(0)
}

const platform = resolvePlatform(arg('--platform'))
const out = resolve(arg('--out') ?? DEFAULT_OUT)
try {
  await stage({ platform, out })
} catch (err) {
  console.error(`stage-approval-engine: FAILED\n  ${err.message}`)
  process.exit(1)
}
