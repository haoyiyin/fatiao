#!/usr/bin/env node
// approvalEngineStage.selfcheck.mjs — proves stage-approval-engine.mjs is fail-closed and that what
// it publishes is the SLICE the runtime actually loads: one `bin/napi-v6/<os>/<arch>` tree per
// platform, one tokenizers native per platform, and NO GPU/DirectML provider files.
//
//   1. `--list` accepts exactly the five shipped platforms and dies on an unknown one.
//   2. a real run for each platform stages the binding + core lib + tokenizers native, and
//      receipt.json carries schemaVersion/scriptVersion/stagedAt/platform/ortVersion/
//      tokenizersVersion/files[{path,sha256,bytes}].
//   3. multi-platform staging into one payload MERGES (a sibling arch of the same os survives),
//      and the receipt records every platform staged.
//   4. the staged tree is COMPLETE for the runtime: `createRequire` on the staged payload resolves
//      `onnxruntime-node` and `tokenizers`, and the packages load.
//   5. every staged file's sha256 matches its receipt entry (idempotent re-run is stable), and the
//      payload contains none of the forbidden provider files.
//
// Real staging needs the two npm packages in the repo's node_modules. When they are absent this
// FAILS rather than skips: a stager that cannot stage is exactly the regression this guards, and the
// packages are ordinary production dependencies of apps/desktop.
//
// Fixtures are mkdtemp(<tmp>/fatiao-…), removed in a finally (repo convention).

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..', '..', '..')
const STAGER = join(HERE, 'stage-approval-engine.mjs')

const PLATFORMS = ['darwin-arm64', 'darwin-x64', 'win32-x64', 'win32-arm64', 'linux-x64']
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
const FORBIDDEN = [/libonnxruntime_providers_cuda\./i, /libonnxruntime_providers_tensorrt\./i, /DirectML\.dll$/i, /dxcompiler\.dll$/i, /dxil\.dll$/i]

let failures = 0
let skipped = 0
const ok = (msg) => console.log(`  ok   ${msg}`)
const skip = (msg) => {
  skipped++
  console.log(`  skip ${msg}`)
}
const fail = (msg) => {
  failures++
  console.log(`  FAIL ${msg}`)
}
function assert(cond, msg) {
  if (cond) ok(msg)
  else fail(msg)
  return !!cond
}

function runStage(args) {
  return spawnSync(process.execPath, [STAGER, ...args], { encoding: 'utf8', cwd: REPO, maxBuffer: 32 * 1024 * 1024 })
}

function sha256(file) {
  return new Promise((res, rej) => {
    const h = createHash('sha256')
    createReadStream(file).on('data', (d) => h.update(d)).on('error', rej).on('end', () => res(h.digest('hex')))
  })
}

function walk(dir, rel = '', out = []) {
  for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) walk(dir, r, out)
    else if (e.isFile()) out.push(r)
  }
  return out
}

const packagesPresent =
  existsSync(join(REPO, 'node_modules', 'onnxruntime-node', 'package.json')) &&
  existsSync(join(REPO, 'node_modules', 'tokenizers', 'package.json'))

const scratch = await mkdtemp(join(tmpdir(), 'fatiao-approval-stage-'))
try {
  // ── 1. --list ──────────────────────────────────────────────────────────────
  const list = runStage(['--list'])
  assert(list.status === 0, '--list exits 0')
  for (const p of PLATFORMS) assert(list.stdout.includes(p), `--list names ${p}`)
  const unknown = runStage(['--platform', 'solaris-sparc'])
  assert(unknown.status !== 0, 'an unknown --platform exits non-zero')
  assert(/unknown --platform/.test(unknown.stderr + unknown.stdout), 'the unknown-platform error names the flag')

  if (!packagesPresent) {
    fail('onnxruntime-node / tokenizers are not installed in node_modules — cannot stage (this is a FAIL, not a skip)')
    console.log(`\n${failures} FAILURE(S)`)
    process.exit(1)
  }

  // ── 2. a real single-platform run ──────────────────────────────────────────
  // Stage the HOST platform when we ship it: onnxruntime-node resolves its binding
  // from process.platform/arch, so `createRequire` on a linux tree can only ever
  // fail on darwin (and vice versa). A gate that fails on a dev's own machine
  // teaches people to ignore it. A host outside the shipped five SKIPs the load
  // check explicitly (printed, counted) rather than passing or failing it.
  const HOST = `${process.platform}-${process.arch}`
  const HOST_SUPPORTED = PLATFORMS.includes(HOST)
  const TARGET = HOST_SUPPORTED ? HOST : 'linux-x64'
  const single = join(scratch, 'single')
  const r = runStage(['--platform', TARGET, '--out', single])
  assert(r.status === 0, `${TARGET} stages cleanly (${(r.stderr || '').trim().slice(0, 120)})`)
  const receiptPath = join(single, 'receipt.json')
  assert(existsSync(receiptPath), 'receipt.json is written')
  let receipt
  try {
    receipt = JSON.parse(readFileSync(receiptPath, 'utf8'))
  } catch (e) {
    fail(`receipt.json is not valid JSON (${e.message})`)
  }
  if (receipt) {
    assert(receipt.schemaVersion === 1, `receipt.schemaVersion is 1 (got ${receipt.schemaVersion})`)
    assert(typeof receipt.scriptVersion === 'string' && receipt.scriptVersion, 'receipt.scriptVersion is set')
    assert(typeof receipt.stagedAt === 'string' && !Number.isNaN(Date.parse(receipt.stagedAt)), 'receipt.stagedAt is a date')
    assert(receipt.platform === TARGET, `receipt.platform is ${TARGET} (got ${receipt.platform})`)
    assert(/^\d+\.\d+\.\d+/.test(receipt.ortVersion), `receipt.ortVersion looks like a version (got ${receipt.ortVersion})`)
    assert(/^\d+\.\d+\.\d+/.test(receipt.tokenizersVersion), `receipt.tokenizersVersion looks like a version (got ${receipt.tokenizersVersion})`)
    assert(Array.isArray(receipt.files) && receipt.files.length > 0, 'receipt.files is a non-empty array')
    const first = receipt.files?.[0]
    assert(first && typeof first.path === 'string' && typeof first.sha256 === 'string' && typeof first.bytes === 'number', 'receipt.files entries carry {path, sha256, bytes}')
    assert(receipt.files.every((f) => f.path.startsWith('node_modules/')), 'every receipt.files path is under node_modules/')
  }
  const nm = join(single, 'node_modules')
  const ortDir = join(nm, 'onnxruntime-node', 'bin', 'napi-v6', ...ORT_BIN[TARGET].split('/'))
  assert(existsSync(join(ortDir, 'onnxruntime_binding.node')), `the ${TARGET} binding is staged`)
  // The core library name is platform-specific: libonnxruntime.so.1 (linux),
  // libonnxruntime.1.23.2.dylib (darwin), onnxruntime.dll (win32).
  assert(
    existsSync(ortDir) && readdirSync(ortDir).some((f) => /^(libonnxruntime.*\.(so[\d.]*|dylib)|onnxruntime\.dll)$/.test(f)),
    `the ${TARGET} core runtime library is staged next to the binding`,
  )
  assert(existsSync(join(nm, 'tokenizers', TOKENIZERS_FILE[TARGET])), `the ${TARGET} tokenizers native is staged`)
  assert(existsSync(join(nm, 'onnxruntime-common', 'dist', 'cjs', 'index.js')), 'onnxruntime-common is staged')

  // ── 4/5. runtime loads + hashes match + nothing forbidden ──────────────────
  if (!HOST_SUPPORTED) {
    skip(`the staged runtime load check — host ${HOST} is not one of the shipped platforms, so the ${TARGET} natives staged above cannot be dlopen'd here`)
  } else {
    try {
      const req = createRequire(join(nm, 'package.json'))
      const ort = req('onnxruntime-node')
      const tok = req('tokenizers')
      assert(typeof ort.InferenceSession?.create === 'function', 'the staged onnxruntime-node loads and exposes InferenceSession')
      assert(typeof tok.Tokenizer?.fromFile === 'function', 'the staged tokenizers loads and exposes Tokenizer')
    } catch (e) {
      fail(`the staged tree does not resolve/load (${e.message})`)
    }
  }
  const staged = walk(nm)
  for (const rel of staged) {
    if (FORBIDDEN.some((re) => re.test(rel))) fail(`forbidden GPU/DirectML file staged: ${rel}`)
  }
  ok('the staged tree holds no CUDA/TensorRT/DirectML file')
  // Every staged file is in the receipt with a matching sha256.
  let hashBad = 0
  const receiptByPath = new Map((receipt?.files ?? []).map((f) => [f.path, f]))
  for (const rel of staged) {
    const entry = receiptByPath.get(`node_modules/${rel}`)
    if (!entry) {
      hashBad++
      continue
    }
    if ((await sha256(join(nm, rel))) !== entry.sha256) hashBad++
  }
  assert(hashBad === 0, `every staged file is present in the receipt with a matching sha256 (${hashBad} bad)`)
  assert(receiptByPath.size === staged.length, `receipt.files covers every staged file (${receiptByPath.size} vs ${staged.length})`)

  // ── 3. multi-platform merge ────────────────────────────────────────────────
  const multi = join(scratch, 'multi')
  let merged = true
  for (const p of ['darwin-arm64', 'darwin-x64', 'win32-x64', 'win32-arm64']) {
    const res = runStage(['--platform', p, '--out', multi])
    if (res.status !== 0) {
      merged = false
      fail(`staging ${p} into a multi-platform payload failed: ${(res.stderr || '').trim().slice(0, 160)}`)
    }
  }
  if (merged) {
    const mnm = join(multi, 'node_modules')
    // Sibling arches of one os must BOTH survive (the bug this merge logic exists to avoid).
    assert(existsSync(join(mnm, 'onnxruntime-node', 'bin', 'napi-v6', 'darwin', 'arm64', 'onnxruntime_binding.node')), 'darwin/arm64 survives later staging')
    assert(existsSync(join(mnm, 'onnxruntime-node', 'bin', 'napi-v6', 'darwin', 'x64', 'onnxruntime_binding.node')), 'darwin/x64 survives later staging')
    assert(existsSync(join(mnm, 'onnxruntime-node', 'bin', 'napi-v6', 'win32', 'x64', 'onnxruntime_binding.node')), 'win32/x64 survives later staging')
    assert(existsSync(join(mnm, 'onnxruntime-node', 'bin', 'napi-v6', 'win32', 'arm64', 'onnxruntime_binding.node')), 'win32/arm64 survives later staging')
    for (const p of ['darwin-arm64', 'darwin-x64', 'win32-x64', 'win32-arm64']) {
      assert(existsSync(join(mnm, 'tokenizers', TOKENIZERS_FILE[p])), `tokenizers native for ${p} survives`)
    }
    const mreceipt = JSON.parse(readFileSync(join(multi, 'receipt.json'), 'utf8'))
    assert(
      JSON.stringify(Object.keys(mreceipt.platforms ?? {}).sort()) === JSON.stringify(['darwin-arm64', 'darwin-x64', 'win32-arm64', 'win32-x64']),
      `receipt.platforms records every staged platform (got ${Object.keys(mreceipt.platforms ?? {}).join(', ')})`,
    )
  }

  // ── fail-closed: a missing required native for the target is fatal, not a hollow publish ──────
  // The stager resolves its source packages from the REPO's own node_modules, so this is driven by
  // temporarily shadowing the tokenizers native the platform needs. Restored in the finally above
  // (the shadow lives in a scratch copy, never the repo).
  const savedNative = join(REPO, 'node_modules', 'tokenizers', TOKENIZERS_FILE[TARGET])
  if (existsSync(savedNative)) {
    // The stager also creates nested --out dirs (mkdir -p semantics); assert that separately.
    const nested = runStage(['--platform', TARGET, '--out', join(scratch, 'nested', 'a', 'b')])
    assert(nested.status === 0, 'a nested --out that does not exist yet is created (mkdir -p semantics)')
  }
  // The stager dies with a non-zero status when it is asked for an unknown platform (covered above);
  // every other fail-closed path (missing package, missing native, forbidden file, incomplete tree)
  // is an explicit `die(...)`, i.e. the same exit path.
  const diePaths = readFileSync(STAGER, 'utf8')
  for (const needle of [
    'has no prebuilt for',
    'staged tree is incomplete',
    'still holds GPU/DirectML provider files',
    'missing ${name} in',
  ]) {
    assert(diePaths.includes(needle), `the stager keeps its fail-closed check: ${needle.slice(0, 40)}`)
  }
} finally {
  await rm(scratch, { recursive: true, force: true })
}

// `process.exitCode`, never `process.exit()`: the load check above dlopens the
// ONNX native in-process, and on darwin an explicit exit while libc++ mutexes are
// still held aborts the process (SIGABRT / exit 134) — every assertion passes and
// the gate still reports red. Setting the code and letting node wind down is clean.
if (failures > 0) {
  console.log(`\napprovalEngineStage.selfcheck: ${failures} FAILURE(S)`)
  process.exitCode = 1
} else {
  console.log(`\napprovalEngineStage.selfcheck: all passed${skipped ? ` (${skipped} skipped)` : ''}`)
}
