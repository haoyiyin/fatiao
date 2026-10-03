#!/usr/bin/env node
// stage-approval-model.mjs — materialise the self-contained approval payload into
// apps/desktop/resources/approval-model/ so the installer can ship it
// (electron-builder extraResources → <resources>/approval-model) and so
// verify-bundled-payloads.mjs can gate a build that forgot this step.
//
// WHY THIS EXISTS
// The local approval engine (`src/main/agent/approvalLocalEngine.ts` +
// `approvalNodeEmbedder.ts`) works with NO network and NO other plugin: the knowledge pack is
// user-uninstallable, so nothing under `resources/plugins/**` may be load-bearing for it. The
// payload therefore carries everything:
//
//   models/embeddinggemma-300m-q8/    the q8 ONNX graph + its external-data sidecar + tokenizer
//   node_modules/                     the per-platform Node runtime (onnxruntime-node + tokenizers),
//                                     staged by stage-approval-engine.mjs — see below
//   head.json                         the fitted logistic head (git; another owner edits it)
//   embed-golden.json                 reference vectors + the equivalence corpus (git)
//   payload.json                      THIS script's output: bytes + sha256 per payload file
//
// The heavy assets are gitignored (they are ~315 MB of model + ~30-44 MB of Node runtime per
// platform and exist only in the working tree). A clean clone therefore has an EMPTY payload, and a
// build that skipped this step would ship a hollow directory that only fails on a user's machine —
// `verify-bundled-payloads.mjs` refuses that build, and payload.json is the list it verifies.
//
// THE RUNTIME IS NO LONGER PYTHON (why this script shrank)
// It used to stage a CPython (python-build-standalone) tarball and a FULL OFFLINE pip wheel closure
// per target; the host then built a venv and spawned `embed_worker.py`. That shipped no Linux and
// no darwin-x64 build, so the engine was inert there. The engine now runs in-process on
// `onnxruntime-node` + `tokenizers` (N-API prebuilds, no interpreter, no venv, no install gate),
// staged per platform by `stage-approval-engine.mjs`. This script delegates to that stager and then
// manifests whatever is on disk; there is no Python, no wheel closure and no CPython tarball left.
//
//   node apps/desktop/scripts/stage-approval-model.mjs                 # stage (idempotent) + write payload.json
//   node apps/desktop/scripts/stage-approval-model.mjs --check         # verify only, write nothing
//   node apps/desktop/scripts/stage-approval-model.mjs --download      # allow network for the model
//   node apps/desktop/scripts/stage-approval-model.mjs --model-src <dir>
//   node apps/desktop/scripts/stage-approval-model.mjs --engine-platforms darwin-arm64,win32-x64
//   node apps/desktop/scripts/stage-approval-model.mjs --check --resources <packaged resources dir>
//
// Local sources: `--model-src` (a directory holding the model files). With --download the model is
// fetched from HuggingFace (onnx-community/embeddinggemma-300m-ONNX); the Node runtime is always
// staged from the repo's own node_modules (stage-approval-engine.mjs), never downloaded.
//
// Exit 0 = payload complete (--check: nothing missing/mismatched), 1 = something is wrong.

import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { createReadStream, createWriteStream } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, relative, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

const SCRIPT_VERSION = '2.0.0'
const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..', '..', '..')
const APP = resolve(HERE, '..')
const DEFAULT_OUT = join(APP, 'resources', 'approval-model')
const ENGINE_STAGER = join(HERE, 'stage-approval-engine.mjs')

const MODEL_SUBDIR = 'models/embeddinggemma-300m-q8'
const MODEL_FILES = ['model_quantized.onnx', 'model_quantized.onnx_data', 'tokenizer.json']

/**
 * The five targets the user fixed for the approval engine. The runtime for each is staged by
 * `stage-approval-engine.mjs`; this script only checks it is present and manifests it.
 */
const PLATFORMS = ['darwin-arm64', 'darwin-x64', 'win32-x64', 'win32-arm64', 'linux-x64']

/** platform → the native pair the staged tree must hold (mirrors stage-approval-engine.mjs). */
const ORT_BIN = {
  'darwin-arm64': 'darwin/arm64',
  'darwin-x64': 'darwin/x64',
  'win32-x64': 'win32/x64',
  'win32-arm64': 'win32/arm64',
  'linux-x64': 'linux/x64',
}
const TOKENIZERS_FILE = {
  'darwin-arm64': 'tokenizers.darwin-arm64.node',
  'darwin-x64': 'tokenizers.darwin-x64.node',
  'win32-x64': 'tokenizers.win32-x64-msvc.node',
  'win32-arm64': 'tokenizers.win32-arm64-msvc.node',
  'linux-x64': 'tokenizers.linux-x64-gnu.node',
}

/** Files that must never appear in the payload (GPU/DirectML providers the engine never loads). */
const FORBIDDEN_FILE_RE = [
  /libonnxruntime_providers_cuda\.(so|dll|dylib)$/i,
  /libonnxruntime_providers_tensorrt\.(so|dll|dylib)$/i,
  /DirectML\.dll$/i,
  /dxcompiler\.dll$/i,
  /dxil\.dll$/i,
]

const HF_BASE = 'https://huggingface.co/onnx-community/embeddinggemma-300m-ONNX/resolve/main'

const argv = process.argv.slice(2)
const flag = (n) => argv.includes(n)
function arg(name) {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}
const CHECK = flag('--check')
const DOWNLOAD = flag('--download')

async function sha256(file) {
  const h = createHash('sha256')
  await pipeline(createReadStream(file), h)
  return h.digest('hex')
}

async function fetchTo(url, dest) {
  const res = await fetch(url)
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} for ${url}`)
  mkdirSync(dirname(dest), { recursive: true })
  const tmp = `${dest}.part`
  await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp))
  renameSync(tmp, dest)
  return dest
}

/**
 * First existing file for a payload-relative name under the given source directories, or null.
 * Both the payload-relative path and the bare filename are tried, so a source may be another
 * payload root or a flat directory of the same files.
 */
function findIn(dirs, rel) {
  const base = rel.split('/').pop()
  for (const d of dirs) {
    if (!d) continue
    for (const candidate of [join(d, rel), join(d, base)]) {
      if (existsSync(candidate)) return candidate
    }
  }
  return null
}

/**
 * Explicit local sources only. Deliberately NO default that points into another plugin's tree: the
 * host owns this payload, and a stager that silently topped it up from `resources/plugins/**` would
 * hide exactly the dependency this design removes. `--download` is the other way to get bytes.
 */
const modelSources = () => [arg('--model-src')]

/**
 * Resolve one model file: already staged, else copy from a local source, else (with --download)
 * fetch it. `urlFn` is only called when a fetch is actually needed, so a normal run makes no
 * network request at all.
 */
async function materialise(out, rel, { sources, urlFn }) {
  const dest = join(out, rel)
  if (existsSync(dest)) return { rel, bytes: statSync(dest).size, from: 'staged' }
  if (CHECK) throw new Error(`missing ${rel} (run without --check to stage it)`)
  const local = findIn(sources, rel)
  if (local) {
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(local, dest)
    return { rel, bytes: statSync(dest).size, from: relative(REPO, local) }
  }
  if (!DOWNLOAD) {
    const looked = sources.filter(Boolean)
    throw new Error(
      `missing ${rel}: ${looked.length ? `not found in ${looked.join(', ')}` : 'no local source was given'}. ` +
        'Pass --model-src, or re-run with --download.',
    )
  }
  const url = await urlFn()
  await fetchTo(url, dest)
  return { rel, bytes: statSync(dest).size, from: url }
}

const fmtBytes = (n) => `${(n / 1048576).toFixed(1)} MiB`

/** The engine platforms to stage: `--engine-platforms` (comma list) or all five. */
function requestedPlatforms() {
  const raw = arg('--engine-platforms')
  if (!raw) return PLATFORMS
  const list = raw.split(',').map((s) => s.trim()).filter(Boolean)
  for (const p of list) if (!PLATFORMS.includes(p)) throw new Error(`unknown --engine-platforms entry "${p}" (accepted: ${PLATFORMS.join(', ')})`)
  return list
}

/** Stage the model files, then the Node runtime for every requested platform. */
async function stage(out, platforms) {
  const produced = []
  for (const f of MODEL_FILES) {
    const rel = `${MODEL_SUBDIR}/${f}`
    produced.push(await materialise(out, rel, { sources: modelSources(), urlFn: () => `${HF_BASE}/${f}?download=true` }))
  }
  // The Node runtime is materialised by the dedicated stager, which also owns the platform slice
  // (one `<os>/<arch>` tree per platform, the DirectML/GPU files dropped). It stages into `out`
  // directly, so a missing engine package fails HERE rather than during packaging.
  for (const platform of platforms) {
    const res = spawnSync(process.execPath, [ENGINE_STAGER, '--platform', platform, '--out', out], { encoding: 'utf8', cwd: REPO })
    if (res.status !== 0) {
      throw new Error(`stage-approval-engine.mjs --platform ${platform} failed:\n${(res.stderr || res.stdout || '').trim()}`)
    }
    produced.push({ rel: `node_modules (${platform})`, bytes: 0, from: 'stage-approval-engine.mjs' })
  }
  return produced
}

/** Every payload file except the staged runtime, relative to `out`, sorted (the manifest's set). */
function trackedFiles(out) {
  const out_ = []
  for (const rel of MODEL_FILES) out_.push(`${MODEL_SUBDIR}/${rel}`)
  return out_.sort()
}

/**
 * Check the staged runtime for one platform: the binding `.node`, the core library and the
 * tokenizers native must all be present, and nothing forbidden may have survived. Returns
 * { problems, files } where `files` are payload-relative paths.
 */
function engineTreeFiles(root, platform) {
  const problems = []
  const ortDir = join(root, 'node_modules', 'onnxruntime-node', 'bin', 'napi-v6', ...ORT_BIN[platform].split('/'))
  const binding = join(ortDir, 'onnxruntime_binding.node')
  if (!existsSync(binding)) problems.push(`node_modules/onnxruntime-node/bin/napi-v6/${ORT_BIN[platform]}/onnxruntime_binding.node missing`)
  const tokFile = join(root, 'node_modules', 'tokenizers', TOKENIZERS_FILE[platform])
  if (!existsSync(tokFile)) problems.push(`node_modules/tokenizers/${TOKENIZERS_FILE[platform]} missing`)
  if (!existsSync(join(root, 'node_modules', 'onnxruntime-node', 'package.json'))) problems.push('node_modules/onnxruntime-node/package.json missing')
  if (!existsSync(join(root, 'node_modules', 'onnxruntime-common', 'package.json'))) problems.push('node_modules/onnxruntime-common/package.json missing')
  return problems
}

/** Recursively list payload files under `dir` (relative to `dir`), sorted. */
function walk(dir) {
  const out_ = []
  const rec = (d, prefix) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      const rel = prefix ? `${prefix}/${e.name}` : e.name
      if (e.isDirectory()) rec(p, rel)
      else if (e.isFile()) out_.push(rel)
    }
  }
  rec(dir, '')
  return out_.sort()
}

async function main() {
  const root = resolve(arg('--resources') ?? arg('--out') ?? DEFAULT_OUT)
  console.log(`approval payload ${root}${CHECK ? '  (--check: nothing will be written)' : ''}`)
  const problems = []

  const platforms = requestedPlatforms()

  if (!CHECK) {
    const produced = await stage(root, platforms)
    for (const p of produced) {
      if (p.rel.startsWith('node_modules')) console.log(`  ${''.padStart(9)}  ${p.rel}  ← ${p.from}`)
      else console.log(`  ${fmtBytes(p.bytes).padStart(9)}  ${p.rel}  ← ${p.from === 'staged' ? 'already staged' : p.from}`)
    }
  }

  // 1. the model + head/golden files (git-side, never staged) must be present
  for (const f of MODEL_FILES) {
    const rel = `${MODEL_SUBDIR}/${f}`
    if (!existsSync(join(root, rel))) problems.push(`missing ${rel}`)
  }
  for (const rel of ['head.json', 'embed-golden.json']) {
    if (!existsSync(join(root, rel))) problems.push(`missing ${rel} (it is committed, not staged)`)
  }

  // 2. the staged Node runtime: per platform, the exact native pair + core JS
  const engineFilesList = []
  for (const platform of platforms) {
    const p = engineTreeFiles(root, platform)
    for (const msg of p) problems.push(`${platform}: ${msg}`)
  }
  // 2a. Per-target resolution table: for every requested platform print the exact binding +
  // tokenizers native the runtime will `require()` for `process.platform/process.arch`, and whether
  // it is on disk. `host` marks the triple THIS machine loads — so a build log / bug report shows
  // exactly which target is covered, instead of one opaque "OK".
  const hostTarget = `${process.platform}-${process.arch}`
  for (const platform of platforms) {
    const bindingRel = `node_modules/onnxruntime-node/bin/napi-v6/${ORT_BIN[platform]}/onnxruntime_binding.node`
    const tokRel = `node_modules/tokenizers/${TOKENIZERS_FILE[platform]}`
    const bindOk = existsSync(join(root, bindingRel))
    const tokOk = existsSync(join(root, tokRel))
    const host = platform === hostTarget ? ' (host)' : ''
    console.log(
      `  ${platform.padEnd(13)}${host.padEnd(8)} binding ${bindOk ? 'ok  ' : 'MISS'} ${bindingRel}  tokenizers ${tokOk ? 'ok  ' : 'MISS'} ${TOKENIZERS_FILE[platform]}`,
    )
  }
  console.log(
    `  host triple   ${hostTarget} ${platforms.includes(hostTarget) ? 'is staged (this machine can load the local engine)' : 'is NOT among the staged platforms (the local engine reports unavailable here)'}`,
  )
  const nmDir = join(root, 'node_modules')
  if (existsSync(nmDir)) {
    for (const rel of walk(nmDir)) engineFilesList.push(`node_modules/${rel}`)
  }
  if (!engineFilesList.length) problems.push('node_modules/ is not staged (run stage-approval-engine.mjs for each platform)')
  // 2b. no GPU/DirectML provider files may have survived
  for (const rel of engineFilesList) {
    if (FORBIDDEN_FILE_RE.some((re) => re.test(rel))) problems.push(`forbidden GPU/DirectML file in payload: ${rel}`)
  }

  // 3. bytes + sha256 manifest over everything that ships (model + node_modules + head/golden)
  const allFiles = [...trackedFiles(root), ...engineFilesList, 'head.json', 'embed-golden.json'].sort()
  const files = {}
  let total = 0
  for (const rel of allFiles) {
    const p = join(root, rel)
    if (!existsSync(p)) {
      problems.push(`missing ${rel}`)
      continue
    }
    const bytes = statSync(p).size
    files[rel] = { bytes, sha256: await sha256(p) }
    total += bytes
  }

  // 4. the engine receipt must exist (the stager's provenance) and record the pinned versions
  const receiptPath = join(root, 'receipt.json')
  let receipt
  if (!existsSync(receiptPath)) {
    problems.push('receipt.json missing (run stage-approval-engine.mjs)')
  } else {
    try {
      receipt = JSON.parse(readFileSync(receiptPath, 'utf8'))
      if (typeof receipt.ortVersion !== 'string') problems.push('receipt.json has no ortVersion')
      if (typeof receipt.tokenizersVersion !== 'string') problems.push('receipt.json has no tokenizersVersion')
    } catch (e) {
      problems.push(`receipt.json is not valid JSON (${e.message})`)
    }
  }

  const oldPath = join(root, 'payload.json')
  const drift = []
  if (existsSync(oldPath)) {
    try {
      const prev = JSON.parse(readFileSync(oldPath, 'utf8'))
      for (const [rel, meta] of Object.entries(files)) {
        const was = prev.files?.[rel]
        if (!was) drift.push(`new ${rel}`)
        else if (was.sha256 !== meta.sha256 || was.bytes !== meta.bytes) drift.push(`changed ${rel}`)
      }
      for (const rel of Object.keys(prev.files ?? {})) if (!files[rel]) drift.push(`dropped ${rel}`)
    } catch {
      drift.push('payload.json is not valid JSON')
    }
  } else {
    drift.push('payload.json did not exist yet')
  }

  if (problems.length) {
    console.log(`\nstage-approval-model: ${problems.length} problem(s)`)
    for (const p of problems.slice(0, 20)) console.log(`  - ${p}`)
    if (problems.length > 20) console.log(`  … +${problems.length - 20} more`)
    process.exit(1)
  }

  const manifest = {
    schemaVersion: 2,
    script: 'stage-approval-model.mjs',
    scriptVersion: SCRIPT_VERSION,
    stagedAt: new Date().toISOString(),
    model: {
      dir: MODEL_SUBDIR,
      files: MODEL_FILES,
      embedding: 'EmbeddingGemma-300M q8 ONNX, sentence_embedding output + L2 normalization (max 2048 tokens)',
    },
    engine: {
      runtime: 'onnxruntime-node + tokenizers (in-process, no CPython/venv)',
      version: receipt ? { ort: receipt.ortVersion, tokenizers: receipt.tokenizersVersion } : null,
      stager: 'stage-approval-engine.mjs',
      nodeModules: 'node_modules/',
    },
    platforms: Object.fromEntries(
      platforms.map((p) => [
        p,
        {
          onnxruntimeBinding: `node_modules/onnxruntime-node/bin/napi-v6/${ORT_BIN[p]}/onnxruntime_binding.node`,
          tokenizersNative: `node_modules/tokenizers/${TOKENIZERS_FILE[p]}`,
        },
      ]),
    ),
    fileCount: Object.keys(files).length,
    totalBytes: total,
    files,
  }

  if (CHECK) {
    console.log(`stage-approval-model --check: OK — ${manifest.fileCount} file(s), ${fmtBytes(total)}, platforms: ${platforms.join(', ')}`)
    if (drift.length) console.log(`  (payload.json note: ${drift.slice(0, 5).join(', ')}${drift.length > 5 ? ` … +${drift.length - 5}` : ''})`)
    return
  }
  writeFileSync(oldPath, `${JSON.stringify(manifest, null, 2)}\n`)
  console.log(`\nstage-approval-model: ${manifest.fileCount} file(s), ${fmtBytes(total)} → ${relative(REPO, oldPath) || oldPath}`)
  console.log(`  platforms     ${platforms.join(', ')}`)
  if (drift.length) console.log(`  manifest drift vs the previous run: ${drift.slice(0, 8).join(', ')}${drift.length > 8 ? ` … +${drift.length - 8}` : ''}`)
}

try {
  await main()
} catch (err) {
  console.error(`stage-approval-model: FAILED\n  ${err.message}`)
  process.exit(1)
}
