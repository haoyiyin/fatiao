#!/usr/bin/env node
// kbBootstrap.selfcheck — verifies the knowledge backend on-demand bootstrap constants stay in sync.
// Run from repo root: node apps/desktop/scripts/kbBootstrap.selfcheck.mjs

import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const repoRoot = join(import.meta.dirname, '..', '..', '..')
const backendPath = join(repoRoot, 'apps/desktop/resources/plugins/knowledge/backend.js')

let passes = 0
let fails = 0
function assert(label, ok) {
  if (ok) { console.log(`  pass: ${label}`); passes++ }
  else { console.error(`  FAIL: ${label}`); fails++ }
}

let backend = ''
try { backend = readFileSync(backendPath, 'utf8') }
catch { console.error(`FAIL: backend.js not found at ${backendPath}`); fails++; backend = '' }

assert('backend.js readable', backend.length > 0)

for (const [label, hash] of [
  ['win aarch64 PBS sha256', '57dd692b459609127d1b2d448e2033606da7089b9c5d3f9868a54899a87fad26'],
  ['win x86_64 PBS sha256', '15d25c455ea25d6b24d7e58eabdf744fd0db3cfb977934ae08fd2237acd8ccc1'],
  ['mac aarch64 PBS sha256', '62eef3fcf48fa4f792d0d6d267c140b81aaea0edca4ae0641d8021854314f966'],
  ['mac x86_64 PBS sha256', '65da7bc373ea36cb7e413f2a20bcced9eeb7e5a83fa554ce9f6ec79abb8d7e31'],
  ['MODEL_SHA256', 'b5ce9d77a3fc4b3b39ccb5643c36777911cc4eb46a66962eadfa3f5f60490d63'],
]) assert(hash, backend.includes(hash))

// PBS URL is templated as `.../releases/download/${PBS_RELEASE}` with PBS_RELEASE='20260825' — accept either literal or template+var.
const hasPbsUrl =
  backend.includes('python-build-standalone/releases/download/20260825') ||
  (backend.includes('python-build-standalone/releases/download/${PBS_RELEASE}') && backend.includes("PBS_RELEASE = '20260825'")) ||
  (backend.includes('python-build-standalone/releases/download/') && backend.includes('20260825'))
assert('URL fragment: python-build-standalone/releases/download/20260825', hasPbsUrl)
for (const frag of [
  'cpython-3.12.14',
  'ggml-org/embeddinggemma-300M-GGUF',
  'abetlen.github.io/llama-cpp-python/whl/cpu',
]) assert(`URL fragment: ${frag}`, backend.includes(frag))

assert('FATIAO_KB_PYTHON_SRC in backend', backend.includes('FATIAO_KB_PYTHON_SRC'))
assert('FATIAO_KB_MODEL_SRC in backend', backend.includes('FATIAO_KB_MODEL_SRC'))

// ── llama-cpp-python wheel integrity (Phase 6.1 / Phase 0.8) ────────────────
// The pin + the pre-install zip-integrity gate must land together: an unpinned
// resolve picks 0.3.35, whose macosx_11_0_arm64 wheel is corrupt.
const LLAMA_PIN = 'llama-cpp-python==0.3.29'
assert('backend.js pins llama-cpp-python==0.3.29', backend.includes(LLAMA_PIN))
{
  const reqPath = join(repoRoot, 'apps/desktop/resources/plugins/knowledge/kb-service/requirements.txt')
  const req = existsSync(reqPath) ? readFileSync(reqPath, 'utf8') : ''
  assert('requirements.txt pins llama-cpp-python==0.3.29', req.includes(LLAMA_PIN))
  // No bare/unpinned llama-cpp-python line may survive in either file.
  const bareLine = /^llama-cpp-python\s*$/m
  assert('requirements.txt has no unpinned llama-cpp-python line', !bareLine.test(req))
}
assert('integrity gate kbVerifyPinnedWheels defined', backend.includes('function kbVerifyPinnedWheels('))
assert('integrity gate uses zipfile.testzip', backend.includes('zipfile.ZipFile(sys.argv[1]).testzip()'))
// Source-order assertion: the gate must run BEFORE the pip install on the
// requirements.txt path (only a single such install exists in backend.js).
{
  const reqInstall = backend.indexOf("'-r', join(kbServiceDir(), 'requirements.txt')")
  const gateCall = backend.indexOf('await kbVerifyPinnedWheels(')
  assert('integrity gate is called before pip install -r requirements.txt',
    gateCall !== -1 && reqInstall !== -1 && gateCall < reqInstall)
}
// macOS tesseract: no Windows .exe download on darwin, clear fallback exists.
{
  const tessPath = join(repoRoot, 'apps/desktop/resources/plugins/knowledge/kb-service/ensure_tesseract.py')
  const tess = existsSync(tessPath) ? readFileSync(tessPath, 'utf8') : ''
  assert('ensure_tesseract.py has a darwin install hint', tess.includes('brew install tesseract tesseract-lang'))
  assert('ensure_tesseract.py probes darwin Homebrew paths', tess.includes('/opt/homebrew/bin'))
  assert('ensure_tesseract.py skips silent install on darwin', tess.includes('sys.platform != "darwin"'))
}

// Build/runtime helper scripts must stay in sync with backend constants.
// build-kb-runtime owns PBS_RELEASE/PY_VER; sync-kb-models owns the GGUF filename.
const scriptExpect = {
  'scripts/build-kb-runtime.mjs': ['20260825', '3.12.14'],
  'scripts/sync-kb-models.mjs': ['embeddinggemma-300M-Q8_0.gguf'],
}
for (const [rel, needles] of Object.entries(scriptExpect)) {
  const p = join(repoRoot, rel)
  if (!existsSync(p)) { assert(`${rel} exists`, false); continue }
  const t = readFileSync(p, 'utf8')
  for (const n of needles) assert(`${rel} contains ${n}`, t.includes(n))
}
// Cross-check: sync helper should still reference its HF prefix / build helper its PBS prefix
{
  const b = join(repoRoot, 'scripts/build-kb-runtime.mjs')
  if (existsSync(b)) {
    const t = readFileSync(b, 'utf8')
    assert('scripts/build-kb-runtime.mjs PBS base', t.includes('python-build-standalone'))
  }
  const s = join(repoRoot, 'scripts/sync-kb-models.mjs')
  if (existsSync(s)) {
    const t = readFileSync(s, 'utf8')
    assert('scripts/sync-kb-models.mjs HF model', t.includes('embeddinggemma'))
  }
}

assert('pythonError only surfaces when sidecar failed', /sidecarState === 'failed' \? pythonError/.test(backend))
assert('kbEnsureVenv tries pack PBS before system python3', backend.indexOf('Pack PBS first') !== -1 && backend.indexOf('Pack PBS first') < backend.indexOf('const py = await kbDiscoverPython()'))
assert('kbRunFile does not surface Command failed as stderr', backend.includes("stderr: (stderr || '').trim()"))
assert('darwin probe failure uses hint not execFile message', /pythonError = kbPythonRequirementHint\(\)/.test(backend))
assert('FATIAO_KB_ONNX_DIR forwarded to sidecar', backend.includes('FATIAO_KB_ONNX_DIR'))
assert('kbBundledOnnxDir defined', backend.includes('function kbBundledOnnxDir('))
{
  const embed = readFileSync(join(repoRoot, 'apps/desktop/resources/plugins/knowledge/kb-service/embed.py'), 'utf8')
  assert('embed.py default runtime is onnx', embed.includes('_embed_runtime = env if env in ("onnx", "gguf") else "onnx"'))
  assert('embed.py no longer defaults gguf off Windows', !embed.includes('"onnx" if sys.platform == "win32" else "gguf"'))
  const ensure = readFileSync(join(repoRoot, 'apps/desktop/resources/plugins/knowledge/kb-service/ensure_models.py'), 'utf8')
  assert('ensure_embedding_models prefers onnx unless gguf override', ensure.includes('if runtime != "gguf"'))
  const client = readFileSync(join(repoRoot, 'apps/desktop/resources/plugins/knowledge/ui/client.js'), 'utf8')
  assert('UI paints pythonError only on failed sidecar', client.includes("s.state === 'failed' && (s.error || s.fatiaoCode)"))
  const manifest = JSON.parse(readFileSync(join(repoRoot, 'apps/desktop/resources/plugins/knowledge/plugin.json'), 'utf8'))
  assert('knowledge plugin.json bumped past 1.1.2-bundled', manifest.version !== '1.1.1-bundled' && manifest.version !== '1.1.2-bundled')
}

console.log(`kbBootstrap.selfcheck: ${passes} pass / ${fails} fail`)
process.exit(fails ? 1 : 0)
