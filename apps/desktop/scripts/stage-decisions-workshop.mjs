#!/usr/bin/env node
// stage-decisions-workshop.mjs — assemble the complete, self-contained decisions pack that
// gets uploaded to the Steam workshop.
//
// The workshop item must be "subscribe and it works": no second download for the
// model and no network for the runtime. So the package carries
//   * the ONNX model + tokenizer            (models/,  ~647MB)
//   * a CPython tarball per shipped platform (runtime/, ~114MB)
//   * the inference wheels per platform      (wheels/,  ~111MB)
// and pythonenv installs everything offline from those files.
//
// Source of truth for the *code* stays resources/plugins/decisions (git). Only this
// script writes the heavy assets, and only into the app data root — the repo and
// the packaged app stay small.
//
// The staged tree is the *upload* source and must stay pristine: the live pack
// under the app data root accumulates generated state (pylibs/, status.json) that
// must never ship. So staging goes to a dedicated root, and --into-pack additionally
// refreshes the data-root copy for local testing.
//
// Usage:
//   node apps/desktop/scripts/stage-decisions-workshop.mjs [--dry-run] [--skip-model] [--into-pack]
//   node apps/desktop/scripts/stage-decisions-workshop.mjs --model-src <dir>   # reuse an already-fetched model

import { createHash } from 'node:crypto'
import {
  copyFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..', '..', '..')
const SRC = join(REPO, 'apps', 'desktop', 'resources', 'plugins', 'decisions')

const argv = process.argv.slice(2)
const DRY = argv.includes('--dry-run')
const SKIP_MODEL = argv.includes('--skip-model')
const INTO_PACK = argv.includes('--into-pack')
const OUT_ARG = argv.indexOf('--out')
const MODEL_SRC_ARG = argv.indexOf('--model-src')
const STAGE_ROOT = OUT_ARG >= 0 ? argv[OUT_ARG + 1] : join(homedir(), 'fatiao-decisions-workshop')

// fatiao ships win-x64 (Steam), win-arm64 (repo build) and mac-arm64.
const PBS_TARGETS = [
  'x86_64-pc-windows-msvc',
  'aarch64-pc-windows-msvc',
  'aarch64-apple-darwin',
]
// onnxruntime: 1.23.2 is the last release with a macOS 13 wheel; 1.30.0 dropped
// x86_64 (irrelevant here) but has win_arm64, which 1.23.2 lacks. Ship both mac
// wheels + the 1.30.0 windows pair and let pip pick by platform tag.
const WHEELS = [
  ['onnxruntime', '1.23.2', 'macosx_13_0_arm64'],
  ['onnxruntime', '1.30.0', 'macosx_14_0_arm64'],
  ['onnxruntime', '1.30.0', 'win_amd64'],
  ['onnxruntime', '1.30.0', 'win_arm64'],
  ['numpy', '2.5.3', 'macosx_11_0_arm64'],
  ['numpy', '2.5.3', 'win_amd64'],
  ['numpy', '2.5.3', 'win_arm64'],
  ['tokenizers', '0.23.2', 'macosx_11_0_arm64'],
  ['tokenizers', '0.23.2', 'win_amd64'],
  ['tokenizers', '0.23.2', 'win_arm64'],
]
const SKIP_DIRS = new Set(['.probe-cache', 'pylibs', '__pycache__', 'node_modules'])
const SKIP_FILES = new Set(['config.json', 'control.json', 'status.json'])

function dataRoot() {
  if (process.env.FATIAO_DATA_ROOT) return process.env.FATIAO_DATA_ROOT
  if (process.platform === 'win32') return join(process.env.APPDATA || homedir(), 'Fatiao')
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'Fatiao')
  return join(homedir(), '.config', 'Fatiao')
}

async function sha256(file) {
  const h = createHash('sha256')
  await pipeline(createReadStream(file), h)
  return h.digest('hex')
}

async function fetchTo(url, dest, { sha256: want, size } = {}, redirects = 0) {
  if (existsSync(dest)) {
    const st = statSync(dest)
    if ((size && st.size === size) || (!size && want && (await sha256(dest)) === want)) {
      console.log(`  have ${relative(dataRoot(), dest)} (${(st.size / 1e6).toFixed(1)} MB)`)
      return dest
    }
  }
  if (DRY) {
    console.log(`  would download ${url}`)
    return null
  }
  if (redirects > 5) throw new Error('too many redirects')
  const res = await fetch(url, { redirect: 'manual' })
  if (res.status >= 300 && res.status < 400) {
    const loc = res.headers.get('location')
    return fetchTo(new URL(loc, url).toString(), dest, { sha256: want, size }, redirects + 1)
  }
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} for ${url}`)
  mkdirSync(dirname(dest), { recursive: true })
  const tmp = `${dest}.part`
  const total = Number(res.headers.get('content-length') || 0)
  let seen = 0
  const counter = new TransformStream({
    transform(chunk, controller) {
      seen += chunk.byteLength || 0
      if (total) process.stdout.write(`\r  downloading ${(seen / 1e6).toFixed(0)}/${(total / 1e6).toFixed(0)} MB`)
      controller.enqueue(chunk)
    },
  })
  await pipeline(Readable.fromWeb(res.body.pipeThrough(counter)), createWriteStream(tmp))
  process.stdout.write('\r')
  if (size && statSync(tmp).size !== size) {
    rmSync(tmp, { force: true })
    throw new Error(`size mismatch for ${url}`)
  }
  if (want && (await sha256(tmp)) !== want) {
    rmSync(tmp, { force: true })
    throw new Error(`sha256 mismatch for ${url}`)
  }
  const { renameSync } = await import('node:fs')
  renameSync(tmp, dest)
  console.log(`  got ${relative(dataRoot(), dest)} (${(statSync(dest).size / 1e6).toFixed(1)} MB)`)
  return dest
}

function pbsHashes() {
  // single source: the pinned hashes in pythonenv.mjs
  const src = readFileSync(join(SRC, 'pythonenv.mjs'), 'utf-8')
  const block = src.slice(src.indexOf('const PBS_HASHES'), src.indexOf('}', src.indexOf('const PBS_HASHES')))
  const out = {}
  for (const m of block.matchAll(/'([^']+\.tar\.gz)':\s*\n?\s*'([0-9a-f]{64})'/g)) out[m[1]] = m[2]
  return out
}

async function main() {
  const dr = dataRoot()
  const dest = join(STAGE_ROOT, 'decisions')
  console.log(`source  ${SRC}`)
  console.log(`upload  ${dest}${DRY ? '  (dry run)' : ''}`)
  console.log(`pack    ${join(dr, 'agent', 'plugins', 'decisions')}${INTO_PACK ? '  (will refresh)' : '  (unchanged)'}`)
  mkdirSync(dest, { recursive: true })

  // 1) code + small assets (everything except the heavy, generated dirs)
  let copied = 0
  const walk = (from, to, depth = 0) => {
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      // SKIP_FILES are the pack's own settings files: strip them at the pack root only,
      // never a nested config.json (voice-input's model and the whisper snapshot ship one).
      if (SKIP_DIRS.has(entry.name)) continue
      if (depth === 0 && SKIP_FILES.has(entry.name)) continue
      const src = join(from, entry.name)
      const dst = join(to, entry.name)
      if (entry.isDirectory()) {
        mkdirSync(dst, { recursive: true })
        walk(src, dst)
      } else {
        mkdirSync(dirname(dst), { recursive: true })
        copyFileSync(src, dst)
        copied++
      }
    }
  }
  walk(SRC, dest)
  console.log(`copied ${copied} source files`)

  // 2) python runtimes
  const hashes = pbsHashes()
  mkdirSync(join(dest, 'runtime'), { recursive: true })
  for (const target of PBS_TARGETS) {
    const name = `cpython-3.12.14+20260825-${target}-install_only.tar.gz`
    const want = hashes[name]
    if (!want) throw new Error(`no pinned hash for ${name}`)
    const url = `https://github.com/astral-sh/python-build-standalone/releases/download/20260825/${name}`
    await fetchTo(url, join(dest, 'runtime', name), { sha256: want })
  }

  // 3) wheels
  mkdirSync(join(dest, 'wheels'), { recursive: true })
  for (const [pkg, version, tag] of WHEELS) {
    const meta = await (await fetch(`https://pypi.org/pypi/${pkg}/${version}/json`)).json()
    const file = (meta.urls || []).find((u) => u.filename.endsWith(`-${tag}.whl`) && (u.filename.includes('cp312') || u.filename.includes('abi3')))
    if (!file) throw new Error(`no ${tag} wheel for ${pkg} ${version}`)
    await fetchTo(file.url, join(dest, 'wheels', file.filename), { sha256: file.digests?.sha256 || null, size: file.size })
  }

  // 4) model — the one asset that is not in the repo
  const modelDest = join(dest, 'models', 'laya-multilingual-fp16')
  const manifest = JSON.parse(readFileSync(join(SRC, 'model_files.json'), 'utf-8'))
  const modelSrc = MODEL_SRC_ARG >= 0 ? argv[MODEL_SRC_ARG + 1] : join(dr, 'decisions', 'models', 'laya-multilingual-fp16')
  if (SKIP_MODEL) {
    console.log('skipping model (--skip-model)')
  } else if (!existsSync(join(modelSrc, 'model.onnx'))) {
    throw new Error(
      `model not found at ${modelSrc}\n` +
        `Fetch it first (see PLUGIN.md) or pass --model-src <dir>. ` +
        `Expected files: ${Object.keys(manifest.files).join(', ')}`,
    )
  } else {
    for (const [rel, meta] of Object.entries(manifest.files)) {
      const from = join(modelSrc, rel)
      if (!existsSync(from)) throw new Error(`missing model file ${from}`)
      if (statSync(from).size !== meta.size) throw new Error(`size mismatch for ${rel}`)
      const to = join(modelDest, rel)
      mkdirSync(dirname(to), { recursive: true })
      copyFileSync(from, to)
      console.log(`  model ${rel} (${(meta.size / 1e6).toFixed(1)} MB)`)
    }
  }

  // 5) size report
  let total = 0
  const parts = []
  const sizeOf = (dir) => {
    let sum = 0
    const rec = (d) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name)
        if (e.isDirectory()) rec(p)
        else sum += statSync(p).size
      }
    }
    if (existsSync(dir)) rec(dir)
    return sum
  }
  for (const sub of ['', 'models', 'runtime', 'wheels']) {
    const s = sizeOf(sub ? join(dest, sub) : dest)
    if (sub) parts.push(`${sub}=${(s / 1e6).toFixed(1)}MB`)
    if (sub !== 'models' || existsSync(join(dest, 'models'))) total += s
  }
  total = sizeOf(dest)
  console.log(`\ntotal ${(total / 1e6).toFixed(1)} MB (${parts.join(', ')})`)
  if (total > 1_000_000_000) {
    console.warn('WARNING: over the 1GB workshop comfort limit — consider dropping a platform or the model hash manifest')
  }
  if (!DRY) {
    writeFileSync(join(dest, 'STAGED.json'), JSON.stringify({ at: new Date().toISOString(), totalBytes: total, parts }, null, 2) + '\n')
    if (INTO_PACK) {
      const packDest = join(dr, 'agent', 'plugins', 'decisions')
      for (const entry of readdirSync(SRC, { withFileTypes: true })) {
        if (SKIP_DIRS.has(entry.name) || SKIP_FILES.has(entry.name)) continue
        const from = join(SRC, entry.name)
        const to = join(packDest, entry.name)
        if (entry.isDirectory()) {
          mkdirSync(to, { recursive: true })
          const rec = (a, b) => {
            for (const e of readdirSync(a, { withFileTypes: true })) {
              if (SKIP_DIRS.has(e.name)) continue
              if (e.isDirectory()) { mkdirSync(join(b, e.name), { recursive: true }); rec(join(a, e.name), join(b, e.name)) }
              else copyFileSync(join(a, e.name), join(b, e.name))
            }
          }
          rec(from, to)
        } else {
          copyFileSync(from, to)
        }
      }
      console.log(`refreshed code in ${packDest} (model/runtime/wheels left as-is)`)
    }
  }
}

main().catch((e) => {
  console.error(`stage-decisions-workshop failed: ${e.message}`)
  process.exit(1)
})
