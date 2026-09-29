// verify-bundled-payloads.mjs — fail-closed gate for packs that only work with
// their payload present.
//
// Why this exists: the app package copies resources/plugins/** as-is. The heavy
// payloads (models, runtime, wheels, drivers) are gitignored and historically
// lived only in the workshop item, so the app shipped a hollow 1 MB shell and the
// plugin could not work until a ~900 MB subscription finished (or it quietly
// fetched everything from the internet). A packaging run that forgets to
// materialise the payload would look successful and ship the same broken state —
// so refuse to build instead.
//
//   node apps/desktop/scripts/verify-bundled-payloads.mjs           # check the repo tree
//   node apps/desktop/scripts/verify-bundled-payloads.mjs --dir <packaged resources dir>
//
// Exit 0 = every declared payload is present, 1 = something is missing.

import { existsSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..', '..', '..')

const argDir = process.argv.indexOf('--dir')
const root = argDir >= 0 ? process.argv[argDir + 1] : join(REPO, 'apps', 'desktop', 'resources', 'plugins')

/**
 * Each entry lists what a pack needs before it can work with no network at all.
 * `anyOf` = at least one of these must exist (platform variants), `allOf` = all must.
 */
const REQUIRED = {
  decisions: {
    why: 'local engine: the model, the bundled CPython and the wheels ride along so the first use is offline',
    allOf: [
      'models/laya-multilingual-fp16/model.onnx',
      'models/laya-multilingual-fp16/tokenizer/tokenizer.json',
    ],
    anyOf: ['runtime'],          // one tarball per shipped platform, checked below
    minFiles: { wheels: 3, runtime: 1 },
  },
  'voice-input': {
    why: 'offline speech-to-text: whisper weights + the bundled transformers.js / onnxruntime-web runtime',
    allOf: [
      'models/base',
      'vendor/transformers/transformers.min.js',
      'vendor/transformers/ort-wasm-simd-threaded.jsep.mjs',
      'vendor/transformers/ort-wasm-simd-threaded.jsep.wasm',
    ],
  },
  'computer-use': {
    why: 'the desktop driver binary (otherwise it is fetched from the internet on first use)',
    minFiles: { vendor: 1 },
  },
  knowledge: {
    why: 'local embeddings + the interpreter, the wheel set per platform and tesseract to build the sidecar offline',
    allOf: [
      'models',
      'models/embeddinggemma-300m-onnx/model_quantized.onnx',
      'models/embeddinggemma-300m-onnx/tokenizer.json',
      // Audio ingest (faster-whisper) used to pip-install from PyPI on first use
      // (macOS fresh-install audit, 2026-09-24). Pin one file per package per
      // platform so a re-staged wheel set cannot silently drop the audio stack.
      'wheels/darwin-arm64/faster_whisper-1.2.1-py3-none-any.whl',
      'wheels/darwin-arm64/ctranslate2-4.8.2-cp312-cp312-macosx_11_0_arm64.whl',
      'wheels/darwin-arm64/av-14.1.0-cp312-cp312-macosx_11_0_arm64.whl',
      'wheels/win32-x64/faster_whisper-1.2.1-py3-none-any.whl',
      'wheels/win32-x64/ctranslate2-4.8.2-cp312-cp312-win_amd64.whl',
      'wheels/win32-x64/av-18.1.0-cp311-abi3-win_amd64.whl',
    ],
    minFiles: {
      runtime: 3,              // one CPython tarball per shipped platform
      'wheels/darwin-arm64': 10,
      'wheels/win32-x64': 10,
      'runtime/tesseract': 1,  // OCR ships with the app too
    },
  },
  ddgs: {
    why: 'offline Python runtime and wheel sets for aggregated search',
    minFiles: {
      runtime: 3,              // one CPython tarball per shipped platform
      'wheels/darwin-arm64': 4,
      'wheels/win32-x64': 4,
    },
  },
  'cf-publish': {
    // Binaries are gitignored (**/bin/, same convention as officecli) and live only
    // in the working tree: a clean clone must run
    // apps/desktop/resources/plugins/cf-publish/scripts/fetch-cloudflared.mjs first.
    why: 'offline cloudflared per platform: publishing works with no download and no Cloudflare account',
    allOf: [
      'bin/darwin-arm64/cloudflared',
      'bin/darwin-x64/cloudflared',
      'bin/linux-x64/cloudflared',
      'bin/win32-x64/cloudflared.exe',
    ],
  },
  crawl4ai: {
    why: 'offline Python runtime, wheel sets and Chromium so crawl works with no system Chrome/Edge',
    allOf: [
      'vendor/win32-x64/chromium-1243.zip',
      'vendor/win32-x64/chromium-headless-shell-1243.zip',
      'vendor/darwin-arm64/chromium-1243.zip',
      'vendor/darwin-arm64/chromium-headless-shell-1243.zip',
    ],
    minFiles: {
      runtime: 3,              // one CPython tarball per shipped platform
      'wheels/darwin-arm64': 90,
      'wheels/win32-x64': 90,
      vendor: 2,
    },
  },
}

let failed = 0
let workerMissing = false
const rows = []
for (const [slug, spec] of Object.entries(REQUIRED)) {
  const dir = join(root, slug)
  const problems = []
  if (!existsSync(dir)) {
    problems.push('pack directory missing')
  } else {
    for (const rel of spec.allOf ?? []) if (!existsSync(join(dir, rel))) problems.push(`missing ${rel}`)
    if (spec.anyOf && !spec.anyOf.some((rel) => existsSync(join(dir, rel)))) {
      problems.push(`none of ${spec.anyOf.join(' | ')}`)
    }
    for (const [sub, min] of Object.entries(spec.minFiles ?? {})) {
      const p = join(dir, sub)
      const n = existsSync(p) ? readdirSync(p).length : 0
      if (n < min) problems.push(`${sub}/ has ${n} entries, needs >= ${min}`)
    }
    // a payload directory that exists but is empty is the failure mode this guards
    for (const sub of Object.keys(spec.minFiles ?? {})) {
      const p = join(dir, sub)
      if (existsSync(p) && statSync(p).isDirectory()) {
        // recursive: vendor/ nests one level per platform
        const bytes = (function walk(dir) {
          return readdirSync(dir).reduce((sum, f) => {
            const child = join(dir, f)
            return sum + (statSync(child).isDirectory() ? walk(child) : statSync(child).size)
          }, 0)
        })(p)
        if (bytes < 1024) problems.push(`${sub}/ holds ${bytes} bytes`)
      }
    }
  }
  rows.push({ slug, problems })
  if (problems.length) failed++
}

const width = Math.max(...rows.map((r) => r.slug.length))
for (const { slug, problems } of rows) {
  console.log(`  ${problems.length ? 'FAIL' : 'ok  '} ${slug.padEnd(width)}  ${problems.join('; ') || REQUIRED[slug].why}`)
}
console.log(`\nverify-bundled-payloads: ${rows.length - failed}/${rows.length} present (root: ${root})`)
if (failed) {
  console.log('Packaging aborted: run the payload staging step (see AGENTS.md, "真随包") before building.')
}
// The sandboxed agent runs out of this single-file bundle. electron-vite's production
// build empties out/, so a package built without re-running the worker build ships an
// app whose agent cannot start ("agentWorker.js not found").
if (argDir >= 0) {
  const candidates = [
    join(root, '..', 'app.asar.unpacked', 'out', 'main', 'agentWorker.js'), // packaged tree
    join(root, '..', '..', '..', 'out', 'main', 'agentWorker.js'), // repo (apps/desktop/out)
  ]
  if (!candidates.some((p) => existsSync(p))) {
    console.log(`  FAIL worker        agentWorker.js missing near ${root} - run the worker build before packaging`)
    workerMissing = true
  } else {
    console.log('  ok   worker        agentWorker.js')
  }
}
process.exit(failed || workerMissing ? 1 : 0)
