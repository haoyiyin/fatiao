#!/usr/bin/env node
// stage-approval-model.mjs — materialise the self-contained approval payload into
// apps/desktop/resources/approval-model/ so the installer can ship it
// (electron-builder extraResources → <resources>/approval-model) and so
// verify-bundled-payloads.mjs can gate a build that forgot this step.
//
// WHY THIS EXISTS
// The local approval engine (`src/main/agent/approvalPyWorker.ts`) is designed to work with
// NO network and NO other plugin: the knowledge pack is user-uninstallable, so nothing under
// `resources/plugins/**` may be load-bearing for it. The payload therefore carries everything:
//
//   models/embeddinggemma-300m-q8/    the q8 ONNX graph + its external-data sidecar + tokenizer
//   runtime/                          one CPython (python-build-standalone) tarball per shipped target
//   wheels/<platform>/                onnxruntime + numpy + tokenizers, per shipped target
//   embed_worker.py                   the self-contained JSONL worker (git)
//   head.json                         the fitted logistic head (git; another owner edits it)
//   payload.json                      THIS script's output: bytes + sha256 per payload file
//
// The heavy assets are gitignored (they are ~330 MB of model + ~110 MB of runtime + ~90 MB of
// wheels and exist only in the working tree). A clean clone therefore has an EMPTY payload, and a
// build that skipped this step would ship a hollow directory that only fails on a user's machine —
// `verify-bundled-payloads.mjs` refuses that build, and payload.json is the list it verifies.
//
//   node apps/desktop/scripts/stage-approval-model.mjs                 # stage (idempotent) + write payload.json
//   node apps/desktop/scripts/stage-approval-model.mjs --check         # verify only, write nothing
//   node apps/desktop/scripts/stage-approval-model.mjs --download      # allow network for what is missing
//   node apps/desktop/scripts/stage-approval-model.mjs --model-src <dir> --runtime-src <dir> --wheels-src <dir>
//   node apps/desktop/scripts/stage-approval-model.mjs --check --resources <packaged resources dir>
//
// Local sources, in order (there is NO default source: nothing here reads another plugin's tree —
// the payload is the host's own copy, so re-staging must be told where to read bytes from):
//   model   : --model-src (the dev machine usually has an export at
//             <dataRoot>/knowledge/models/embeddinggemma-300m-onnx)
//   runtime : --runtime-src (a directory holding the CPython tarballs)
//   wheels  : --wheels-src  (a directory holding the wheels)
// With --download, whatever is missing is fetched from HuggingFace
// (onnx-community/embeddinggemma-300m-ONNX), github astral-sh/python-build-standalone and PyPI.
//
// Exit 0 = payload complete (--check: nothing missing/mismatched), 1 = something is wrong.

import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createReadStream, createWriteStream } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { homedir } from 'node:os'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

const SCRIPT_VERSION = '1.0.0'
const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..', '..', '..')
const APP = resolve(HERE, '..')
const DEFAULT_OUT = join(APP, 'resources', 'approval-model')

const MODEL_SUBDIR = 'models/embeddinggemma-300m-q8'
const MODEL_FILES = ['model_quantized.onnx', 'model_quantized.onnx_data', 'tokenizer.json']

// The three targets fatiao ships (mac arm64 + win x64/arm64). Same PBS release the knowledge pack
// and the deleted decisions pack used, so the two packs cannot drift onto different interpreters.
const PBS_RELEASE = '20260825'
const PY_VER = '3.12.14'
const PLATFORMS = {
  'darwin-arm64': { pbs: 'aarch64-apple-darwin', wheels: 'darwin-arm64' },
  'win32-x64': { pbs: 'x86_64-pc-windows-msvc', wheels: 'win32-x64' },
  'win32-arm64': { pbs: 'aarch64-pc-windows-msvc', wheels: 'win32-arm64' },
}
const tarballName = (pbs) => `cpython-${PY_VER}+${PBS_RELEASE}-${pbs}-install_only.tar.gz`

// Exact wheel filenames. `onnxruntime` ships two macOS wheels on purpose: 1.23.2 is the last
// release with a macOS-13 wheel, 1.30.0 the first with win_arm64 — pip picks by platform tag, so
// both stay. (Precedent: the deleted decisions pack staged the same pair.)
const WHEELS = {
  'darwin-arm64': [
    'numpy-2.5.3-cp312-cp312-macosx_11_0_arm64.whl',
    'onnxruntime-1.23.2-cp312-cp312-macosx_13_0_arm64.whl',
    'onnxruntime-1.30.0-cp312-cp312-macosx_14_0_arm64.whl',
    'tokenizers-0.23.2-cp310-abi3-macosx_11_0_arm64.whl',
  ],
  'win32-x64': [
    'numpy-2.5.3-cp312-cp312-win_amd64.whl',
    'onnxruntime-1.30.0-cp312-cp312-win_amd64.whl',
    'tokenizers-0.23.2-cp310-abi3-win_amd64.whl',
  ],
  'win32-arm64': [
    'numpy-2.5.3-cp312-cp312-win_arm64.whl',
    'onnxruntime-1.30.0-cp312-cp312-win_arm64.whl',
    'tokenizers-0.23.2-cp310-abi3-win_arm64.whl',
  ],
}
/** The wheel packages every shipped platform must carry (the host installs exactly these). */
const WHEEL_PKGS = ['numpy', 'onnxruntime', 'tokenizers']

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
 * payload root (`<dir>/wheels/darwin-arm64/x.whl`) or a flat directory of the same files.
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
 * Explicit local sources only. Deliberately NO default that points into another plugin's tree:
 * the host owns this payload, and a stager that silently topped it up from `resources/plugins/**`
 * would hide exactly the dependency this change removes. `--download` is the other way to get bytes.
 */
const modelSources = () => [arg('--model-src')]
const runtimeSources = () => [arg('--runtime-src')]
const wheelSources = () => [arg('--wheels-src')]

/**
 * Resolve one payload file: already staged, else copy from a local source, else (with --download)
 * fetch it. `urlFn` is only called when a fetch is actually needed, so a normal run makes no
 * network request at all. Returns { rel, bytes, from } or throws with the reason it failed.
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
        'Pass --model-src/--runtime-src/--wheels-src, or re-run with --download.',
    )
  }
  const url = await urlFn()
  await fetchTo(url, dest)
  return { rel, bytes: statSync(dest).size, from: url }
}

/** PyPI serves a file by its own filename; resolve the real URL through the JSON API. */
async function resolveWheelUrl(filename) {
  const [pkg, version] = filename.split('-')
  const meta = await (await fetch(`https://pypi.org/pypi/${pkg}/${version}/json`)).json()
  const hit = (meta.urls || []).find((u) => u.filename === filename)
  if (!hit) throw new Error(`${pkg} ${version} has no published wheel named ${filename}`)
  return hit.url
}

const fmtBytes = (n) => `${(n / 1048576).toFixed(1)} MiB`

async function stage(out) {
  const produced = []
  for (const f of MODEL_FILES) {
    const rel = `${MODEL_SUBDIR}/${f}`
    produced.push(await materialise(out, rel, { sources: modelSources(), urlFn: () => `${HF_BASE}/${f}?download=true` }))
  }
  for (const spec of Object.values(PLATFORMS)) {
    const name = tarballName(spec.pbs)
    produced.push(
      await materialise(out, `runtime/${name}`, {
        sources: runtimeSources(),
        urlFn: () => `https://github.com/astral-sh/python-build-standalone/releases/download/${PBS_RELEASE}/${name}`,
      }),
    )
    for (const whl of WHEELS[spec.wheels]) {
      produced.push(
        await materialise(out, `wheels/${spec.wheels}/${whl}`, {
          sources: wheelSources(),
          urlFn: async () => {
            try {
              return await resolveWheelUrl(whl)
            } catch (e) {
              throw new Error(`wheels/${spec.wheels}/${whl}: ${e.message}`)
            }
          },
        }),
      )
    }
  }
  return produced
}

/** Every payload file, relative to `out`, sorted — the manifest's file set. */
function payloadFiles(out) {
  const out_ = []
  for (const sub of ['models', 'runtime', 'wheels']) {
    const dir = join(out, sub)
    if (!existsSync(dir)) continue
    const walk = (d) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name)
        if (e.isDirectory()) walk(p)
        else if (e.isFile()) out_.push(relative(out, p).split('\\').join('/'))
      }
    }
    walk(dir)
  }
  return out_.sort()
}

/** The required file set implied by PLATFORMS + WHEELS + MODEL_FILES (independent of the tree). */
function requiredFiles() {
  const req = MODEL_FILES.map((f) => `${MODEL_SUBDIR}/${f}`)
  for (const spec of Object.values(PLATFORMS)) {
    req.push(`runtime/${tarballName(spec.pbs)}`)
    for (const whl of WHEELS[spec.wheels]) req.push(`wheels/${spec.wheels}/${whl}`)
  }
  return req.sort()
}

async function main() {
  const out = resolve(arg('--resources') ?? arg('--out') ?? DEFAULT_OUT)
  console.log(`approval payload ${out}${CHECK ? '  (--check: nothing will be written)' : ''}`)
  const problems = []

  if (!CHECK) {
    const produced = await stage(out)
    for (const p of produced) console.log(`  ${fmtBytes(p.bytes).padStart(9)}  ${p.rel}  ← ${p.from === 'staged' ? 'already staged' : p.from}`)
  }

  // 1. required set + byte/sha256 manifest
  const req = requiredFiles()
  const files = {}
  let total = 0
  for (const rel of req) {
    const p = join(out, rel)
    if (!existsSync(p)) {
      problems.push(`missing ${rel}`)
      continue
    }
    const bytes = statSync(p).size
    files[rel] = { bytes, sha256: await sha256(p) }
    total += bytes
  }
  // 2. a staged payload must not hold files the manifest does not describe (drift/tamper)
  const onDisk = payloadFiles(out)
  for (const rel of onDisk) if (!files[rel]) problems.push(`unexpected file in the payload: ${rel}`)

  // 3. per platform: tarball + all three wheel packages
  for (const [platform, spec] of Object.entries(PLATFORMS)) {
    const names = onDisk.filter((f) => f.startsWith(`wheels/${spec.wheels}/`)).map((f) => f.split('/').pop())
    for (const pkg of WHEEL_PKGS) {
      if (!names.some((n) => n.startsWith(`${pkg}-`))) problems.push(`${spec.wheels}: no ${pkg} wheel`)
    }
    if (!names.some((n) => /onnxruntime-.*macosx|onnxruntime-.*win_/.test(n))) {
      problems.push(`${spec.wheels}: no platform-tagged onnxruntime wheel`)
    }
    void platform
  }

  const oldPath = join(out, 'payload.json')
  let drift = []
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
    for (const p of problems) console.log(`  - ${p}`)
    process.exit(1)
  }

  const manifest = {
    schemaVersion: 1,
    script: 'stage-approval-model.mjs',
    scriptVersion: SCRIPT_VERSION,
    stagedAt: new Date().toISOString(),
    model: {
      dir: MODEL_SUBDIR,
      files: MODEL_FILES,
      embedding: 'EmbeddingGemma-300M q8 ONNX, mean pooling + L2 normalization (max 2048 tokens)',
    },
    platforms: Object.fromEntries(
      Object.entries(PLATFORMS).map(([p, spec]) => [
        p,
        { python: PY_VER, pbsTarget: spec.pbs, runtime: `runtime/${tarballName(spec.pbs)}`, wheels: WHEELS[spec.wheels] },
      ]),
    ),
    fileCount: Object.keys(files).length,
    totalBytes: total,
    files,
  }

  if (CHECK) {
    console.log(`stage-approval-model --check: OK — ${manifest.fileCount} file(s), ${fmtBytes(total)}`)
    if (drift.length) console.log(`  (payload.json note: ${drift.slice(0, 5).join(', ')}${drift.length > 5 ? ` … +${drift.length - 5}` : ''})`)
    return
  }
  writeFileSync(oldPath, `${JSON.stringify(manifest, null, 2)}\n`)
  console.log(`\nstage-approval-model: ${manifest.fileCount} file(s), ${fmtBytes(total)} → ${relative(REPO, oldPath) || oldPath}`)
  if (drift.length) console.log(`  manifest drift vs the previous run: ${drift.slice(0, 8).join(', ')}${drift.length > 8 ? ` … +${drift.length - 8}` : ''}`)
}

try {
  await main()
} catch (err) {
  console.error(`stage-approval-model: FAILED\n  ${err.message}`)
  process.exit(1)
}
