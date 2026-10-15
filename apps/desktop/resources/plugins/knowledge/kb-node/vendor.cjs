// kb-node/vendor.cjs — resolve the pack's own native runtime, never the host's.
//
// D5: the pack ships its runtime under <pack>/vendor/ (gitignored payload, staged
// by scripts/stage-kb-node.mjs). Node's resolver will not find bare
// 'onnxruntime-node' there, and onnxruntime-node itself does
// require("onnxruntime-common") from inside vendor/. Both are solved with one
// scoped hook: a bare specifier is rewritten ONLY when the requiring file lives
// under <pack>/vendor. Host code is never affected and the pack never resolves
// into the host's node_modules.
//
// Windows native users (msvcp140*.dll / vcruntime140*.dll) are staged next to the
// .node bindings under vendor/msvc/<os>-<arch>/; ensureRuntimePath() prepends that
// directory to PATH before any native require so a machine without the VC++ 2015-2022
// redistributable can still load onnxruntime-node / tokenizers.
//
// Proven in Phase 0 (docs/plans/kb-node-vendor-spike.md).

const Module = require('node:module')
const { existsSync } = require('node:fs')
const { join, dirname, sep } = require('node:path')

/** <pack>/kb-node/vendor.cjs → <pack> */
const packRoot = dirname(__dirname)
/** <pack>/vendor */
const vendorDir = join(packRoot, 'vendor')

/** bare specifier → directory inside vendor/. */
const VENDOR_MAP = Object.freeze({
  'onnxruntime-common': join(vendorDir, 'onnxruntime-common'),
  'onnxruntime-node': join(vendorDir, 'onnxruntime-node'),
  tokenizers: join(vendorDir, 'tokenizers'),
})

/** Entry files (relative to vendor/<pkg>) used for the explicit loads below. */
const ENTRY = Object.freeze({
  'onnxruntime-node': 'dist/index.js',
  'onnxruntime-common': 'dist/cjs/index.js',
  tokenizers: 'index.js',
})

/** VC++ 2015-2022 runtime DLLs staged next to the native bindings (win32 only).
 * 9-file set: the KB-original 4 plus the CRT-adjacent DLLs the office engine's native
 * helper needs on a redist-less machine (fresh-Win11-VM evidence: 4-DLL dir insufficient). */
const MSVC_RUNTIME_FILES = Object.freeze([
  'concrt140.dll',
  'msvcp140.dll',
  'msvcp140_1.dll',
  'msvcp140_2.dll',
  'msvcp140_atomic_wait.dll',
  'msvcp140_codecvt_ids.dll',
  'vccorlib140.dll',
  'vcruntime140.dll',
  'vcruntime140_1.dll',
])

let patched = false
function installResolutionHook() {
  if (patched) return
  patched = true
  const orig = Module._resolveFilename
  Module._resolveFilename = function (request, parent, ...rest) {
    if (Object.prototype.hasOwnProperty.call(VENDOR_MAP, request)) {
      const from = parent && typeof parent.filename === 'string' ? parent.filename : ''
      if (from.startsWith(vendorDir + sep)) request = VENDOR_MAP[request]
    }
    return orig.call(this, request, parent, ...rest)
  }
}
installResolutionHook()

/** Absolute path of a vendored package directory (may not exist yet). */
function vendorPathFor(name) {
  if (!Object.prototype.hasOwnProperty.call(VENDOR_MAP, name)) {
    throw vendorError(`unknown vendored package: ${name}`)
  }
  return VENDOR_MAP[name]
}

/** <pack>/vendor/msvc/<os>-<arch> for the given platform key. */
function msvcDirFor(platform = `${process.platform}-${process.arch}`) {
  return join(vendorDir, 'msvc', platform)
}

/** Remembers the directory already prepended so ensureRuntimePath() only mutates once. */
let runtimePathDir = null

/**
 * On win32, prepend vendor/msvc/<os>-<arch> to PATH so the VC++ runtime DLLs shipped
 * with the pack are found by the native loader. No-op on other platforms, when the
 * directory is absent, or when it has already been applied.
 * @returns {boolean} true when PATH was mutated by this call
 */
function ensureRuntimePath(dir = msvcDirFor()) {
  if (process.platform !== 'win32') return false
  if (!existsSync(dir)) return false
  if (runtimePathDir === dir) return false
  const path = process.env.PATH || ''
  // win32 PATH delimiter is ';' (process.platform is stubbed in selfchecks).
  if (path.split(';').includes(dir)) {
    runtimePathDir = dir
    return false
  }
  process.env.PATH = dir + ';' + path
  runtimePathDir = dir
  return true
}

function vendorError(message) {
  const err = new Error(`E_KB_EMBED_NOT_READY: ${message}`)
  err.code = 'E_KB_EMBED_NOT_READY'
  err.fatiaoCode = 'E_KB_EMBED_NOT_READY'
  return err
}

/** Human-readable native-load failure: platform/arch + expected msvc files + raw error. */
function loadFailureMessage(name, original) {
  const platform = `${process.platform}-${process.arch}`
  const msvcDir = msvcDirFor()
  const expected = MSVC_RUNTIME_FILES.join(',')
  let msvc
  if (process.platform !== 'win32') {
    msvc = `vendor/msvc not required on ${platform}`
  } else if (!existsSync(msvcDir)) {
    msvc = `vendor/msvc/${platform} missing (expected ${expected})`
  } else {
    const missing = MSVC_RUNTIME_FILES.filter((f) => !existsSync(join(msvcDir, f)))
    msvc = missing.length
      ? `vendor/msvc/${platform} expected ${expected} (actual: missing ${missing.join(',')})`
      : `vendor/msvc/${platform} complete (${expected})`
  }
  return `${name} load failed (${platform}): ${original} — ${msvc}`
}

/**
 * Load a vendored package by name. Throws E_KB_EMBED_NOT_READY when the payload
 * is missing (a short install = fail loudly, never fall back to the host).
 * @param {'onnxruntime-node'|'onnxruntime-common'|'tokenizers'} name
 * @param {string} [dirOverride] test seam: a fake package dir
 */
function requireVendor(name, dirOverride) {
  ensureRuntimePath()
  const dir = typeof dirOverride === 'string' && dirOverride.length > 0 ? dirOverride : vendorPathFor(name)
  const entry = join(dir, ENTRY[name])
  if (!existsSync(entry)) {
    throw vendorError(loadFailureMessage(name, `vendored runtime missing: ${entry}`))
  }
  try {
    return require(entry)
  } catch (err) {
    const wrapped = vendorError(loadFailureMessage(name, err && err.message ? err.message : String(err)))
    wrapped.cause = err
    throw wrapped
  }
}

/** @returns {typeof import('onnxruntime-node')} */
function loadOrt() {
  ensureRuntimePath()
  return requireVendor('onnxruntime-node')
}

/** @returns {typeof import('tokenizers')} */
function loadTokenizers() {
  ensureRuntimePath()
  return requireVendor('tokenizers')
}

/** Whether the embedding payload is on disk (health/status, no throw). */
function vendorStatus() {
  const platform = `${process.platform}-${process.arch}`
  const msvcDir = msvcDirFor(platform)
  const has = (name) => existsSync(join(vendorPathFor(name), ENTRY[name]))
  return {
    dir: vendorDir,
    msvcDir,
    msvcFiles: MSVC_RUNTIME_FILES.filter((f) => existsSync(join(msvcDir, f))),
    onnxruntimeNode: has('onnxruntime-node'),
    tokenizers: has('tokenizers'),
    platform: process.platform,
    arch: process.arch,
  }
}

module.exports = {
  packRoot,
  vendorDir,
  VENDOR_MAP,
  VENDOR_ENTRY: ENTRY,
  MSVC_RUNTIME_FILES,
  vendorPathFor,
  msvcDirFor,
  ensureRuntimePath,
  requireVendor,
  loadOrt,
  loadTokenizers,
  vendorStatus,
}
