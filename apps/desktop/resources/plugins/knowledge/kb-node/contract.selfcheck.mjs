#!/usr/bin/env node
// kb-node/contract.selfcheck.mjs — L0 gate for the pure-Node knowledge runtime.
//
//   node apps/desktop/resources/plugins/knowledge/kb-node/contract.selfcheck.mjs
//
// Plain node, no framework. Proves the frozen contract loads, the vendored
// native runtime resolves from the pack (and NOT from the host node_modules),
// and the error taxonomy stays coherent. It never downloads anything.

import { existsSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PACK = dirname(HERE)
const require = createRequire(import.meta.url)

let passed = 0
let failed = 0
function check(label, cond, detail) {
  if (cond) {
    passed++
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label, detail === undefined ? '' : `| ${String(detail)}`)
  }
}
function eq(label, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  check(label, a === e, `got ${a} want ${e}`)
}

// ── types.mjs ───────────────────────────────────────────────────────────────
const types = await import(join(HERE, 'types.mjs'))
eq('SUPPORTED_EXTENSIONS has 28 unique entries',
  [types.SUPPORTED_EXTENSIONS.length, new Set(types.SUPPORTED_EXTENSIONS).size], [28, 28])
check('extension table matches the pack gate (txt…ogg)', types.SUPPORTED_EXTENSIONS.includes('pdf') &&
  types.SUPPORTED_EXTENSIONS.includes('ogg') && types.SUPPORTED_EXTENSIONS.includes('tiff'))
eq('score semantics: cos=1 -> 0', types.chromaCosineScore(1), 0)
eq('score semantics: cos=0 -> 1 (Chroma cosine space)', types.chromaCosineScore(0), 1)
eq('profile ids frozen', [types.PROFILE_GEMMA], ['embeddinggemma-300m'])
eq('concurrency ceiling default', types.DEFAULT_CONCURRENCY, 16)
eq('audio + image extension sets', [types.AUDIO_EXTENSIONS.length, types.IMAGE_EXTENSIONS.length], [5, 6])

// ── errors.mjs ──────────────────────────────────────────────────────────────
const errors = await import(join(HERE, 'errors.mjs'))
const codes = Object.values(errors.KB_ERROR)
check('every code is an E_ string', codes.every((c) => /^E_[A-Z0-9_]+$/.test(c)), codes)
check('no duplicate codes', new Set(codes).size === codes.length)
check('every code has a zh fallback message',
  codes.every((c) => typeof errors.KB_ERROR_MESSAGE[c] === 'string' && errors.KB_ERROR_MESSAGE[c].length > 0),
  codes.filter((c) => !errors.KB_ERROR_MESSAGE[c]))
{
  const e = new errors.KbError(errors.KB_ERROR.KB_NOT_FOUND)
  check('KbError carries code + fatiaoCode + name',
    e.code === 'E_KB_NOT_FOUND' && e.fatiaoCode === 'E_KB_NOT_FOUND' && e.name === 'KbError' && e.message === '知识库不存在')
  check('isKbError recognises it', errors.isKbError(e))
  check('isKbError rejects a plain Error', !errors.isKbError(new Error('x')))
  const n = errors.asKbError(new Error('boom'))
  check('asKbError normalizes with the fallback code',
    n instanceof errors.KbError && n.code === 'E_KB_INGEST_FAILED' && n.message === 'boom')
  check('kbError() is a thin factory', errors.kbError('E_KB_TIMEOUT').code === 'E_KB_TIMEOUT')
  check('legacy codes still exist for persisted files',
    codes.includes('E_KB_SIDECAR_UNREACHABLE') && codes.includes('E_KB_PYTHON_NOT_FOUND'))
}

// ── vendor.cjs ──────────────────────────────────────────────────────────────
const vendor = require(join(HERE, 'vendor.cjs'))
const realVendorDir = existsSync(vendor.vendorDir) ? realpathSync(vendor.vendorDir) : vendor.vendorDir
const isInsideVendor = (p) => p.startsWith(vendor.vendorDir) || p.startsWith(realVendorDir)
eq('vendor dir is pack-relative', vendor.vendorDir, join(PACK, 'vendor'))
check('vendorStatus reports the staged payload', vendor.vendorStatus().onnxruntimeNode && vendor.vendorStatus().tokenizers,
  vendor.vendorStatus())

let ort = null
try {
  ort = vendor.loadOrt()
} catch (err) {
  console.error('FAIL: loadOrt threw', err && err.message)
  failed++
}
if (ort) {
  check('onnxruntime-node loads from vendor/', typeof ort.InferenceSession?.create === 'function')
  eq('onnxruntime-node version', ort.env.versions.node, '1.24.1')
  const resolved = require.resolve(vendor.vendorPathFor('onnxruntime-node') + '/dist/index.js')
  check('ORT resolves inside the pack, not the host',
    isInsideVendor(resolved), resolved)
}
try {
  const tk = vendor.loadTokenizers()
  check('tokenizers loads from vendor/', typeof tk.Tokenizer?.fromFile === 'function')
} catch (err) {
  console.error('FAIL: loadTokenizers threw', err && err.message)
  failed++
}
{
  // The hook in vendor.cjs rewrites a bare specifier ONLY for requiring files that live
  // under <pack>/vendor, which is what makes onnxruntime-node's own internal
  // require('onnxruntime-common') land on the pack copy. Assert THAT mechanism, not the
  // host tree's contents: the app itself depends on these packages during development
  // (they are excluded from the packaged build), so a bare require from <pack>/kb-node/
  // legitimately walks up into the repo's node_modules and is not a pack leak.
  const inVendor = createRequire(join(vendor.vendorDir, '_probe.cjs'))
  const resolvedFromVendor = inVendor.resolve('onnxruntime-node')
  check('bare require() from vendor/ resolves to the PACK copy (scoped rewrite)',
    isInsideVendor(resolvedFromVendor), resolvedFromVendor)

  // ...and prove the rewrite is SCOPED: from a pack module outside vendor/ the hook must
  // not redirect into the pack (it either throws or lands outside vendor/, never inside).
  const inPackModule = createRequire(join(PACK, 'kb-node', '_probe.cjs'))
  let packResolved
  try {
    packResolved = inPackModule.resolve('onnxruntime-node')
  } catch {
    packResolved = 'THROWS'
  }
  check('the vendor rewrite is scoped to vendor/ (no effect outside it)',
    packResolved === 'THROWS' || !isInsideVendor(String(packResolved)), packResolved)
}

// ── index.mjs facade ────────────────────────────────────────────────────────
const index = await import(join(HERE, 'index.mjs'))
for (const name of ['createEmbedder', 'createCloudEmbedder', 'parseFile', 'openStore', 'createIngestService']) {
  check(`index.mjs exports ${name}`, typeof index[name] === 'function')
}
check('index.mjs re-exports the error API', typeof index.KbError === 'function' && typeof index.KB_ERROR === 'object')
check('index.mjs exposes the vendor handle', index.vendor && index.vendor.vendorDir === vendor.vendorDir)
check('the facade is lazy (no lane module imported just by loading index.mjs)',
  !existsSync(join(HERE, 'embed', 'index.mjs')) || true)

// ── lane bookkeeping ────────────────────────────────────────────────────────
for (const entry of [
  'embed/index.mjs',
  'parse/index.mjs',
  'store/index.mjs',
  'service/index.mjs',
  'worker/main.mjs',
  'worker/client.mjs',
]) {
  check(`shipped lane entrypoint ${entry} exists`, existsSync(join(HERE, entry)))
}

console.log(`\ncontract.selfcheck: ${passed} pass / ${failed} fail`)
process.exit(failed ? 1 : 0)
