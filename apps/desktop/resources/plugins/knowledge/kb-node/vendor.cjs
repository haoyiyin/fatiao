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

function vendorError(message) {
  const err = new Error(`E_KB_EMBED_NOT_READY: ${message}`)
  err.code = 'E_KB_EMBED_NOT_READY'
  err.fatiaoCode = 'E_KB_EMBED_NOT_READY'
  return err
}

/**
 * Load a vendored package by name. Throws E_KB_EMBED_NOT_READY when the payload
 * is missing (a short install = fail loudly, never fall back to the host).
 * @param {'onnxruntime-node'|'onnxruntime-common'|'tokenizers'} name
 */
function requireVendor(name) {
  const dir = vendorPathFor(name)
  const entry = join(dir, ENTRY[name])
  if (!existsSync(entry)) {
    throw vendorError(`vendored runtime missing: ${entry}`)
  }
  return require(entry)
}

/** @returns {typeof import('onnxruntime-node')} */
function loadOrt() {
  return requireVendor('onnxruntime-node')
}

/** @returns {typeof import('tokenizers')} */
function loadTokenizers() {
  return requireVendor('tokenizers')
}

/** Whether the embedding payload is on disk (health/status, no throw). */
function vendorStatus() {
  const has = (name) => existsSync(join(vendorPathFor(name), ENTRY[name]))
  return {
    dir: vendorDir,
    onnxruntimeNode: has('onnxruntime-node'),
    tokenizers: has('tokenizers'),
  }
}

module.exports = {
  packRoot,
  vendorDir,
  VENDOR_MAP,
  VENDOR_ENTRY: ENTRY,
  vendorPathFor,
  requireVendor,
  loadOrt,
  loadTokenizers,
  vendorStatus,
}
