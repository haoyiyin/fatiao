#!/usr/bin/env node
// kb-node/vendorRuntime.selfcheck.mjs — L2 gate for native runtime loading + diagnostics.
//
//   node apps/desktop/resources/plugins/knowledge/kb-node/vendorRuntime.selfcheck.mjs
//
// Plain node, no framework, no real native library. The vendored payload is a
// gitignored build artifact that is absent in most worktrees, so this check uses a
// fake msvc dir + a stubbed `process.platform` to exercise both PATH branches and a
// fake package dir to exercise the failure diagnostics. Everything is restored and
// every mkdtempSync dir is removed before exit.

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)
const vendor = require(join(HERE, 'vendor.cjs'))
const SOURCE = readFileSync(join(HERE, 'vendor.cjs'), 'utf8')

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

/** Run fn with `process.platform` redefined; always restore the original descriptor. */
function withPlatform(value, fn) {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value, writable: false, enumerable: true, configurable: true })
  try {
    return fn()
  } finally {
    Object.defineProperty(process, 'platform', original)
  }
}

/** Extract a function body by brace matching (source guard only, not a parser). */
function bodyOf(src, name) {
  const start = src.indexOf(`function ${name}(`)
  if (start === -1) return null
  const open = src.indexOf('{', start)
  if (open === -1) return null
  let depth = 0
  for (let i = open; i < src.length; i++) {
    const ch = src[i]
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return src.slice(open + 1, i)
    }
  }
  return null
}

// ── (a) ensureRuntimePath: prepend once, win32 only ─────────────────────────
{
  const fakeDir = mkdtempSync(join(tmpdir(), 'kb-vendor-msvc-'))
  const hadPath = Object.prototype.hasOwnProperty.call(process.env, 'PATH')
  const originalPath = process.env.PATH
  try {
    eq('ensureRuntimePath is exported', typeof vendor.ensureRuntimePath, 'function')

    // win32 + existing dir → prepend, exactly once.
    process.env.PATH = 'SENTINEL'
    const first = withPlatform('win32', () => vendor.ensureRuntimePath(fakeDir))
    const afterFirst = process.env.PATH
    const second = withPlatform('win32', () => vendor.ensureRuntimePath(fakeDir))
    check('win32 prepends the msvc dir to PATH', first === true && afterFirst === `${fakeDir};SENTINEL`, afterFirst)
    check('win32 second call is a no-op', second === false && process.env.PATH === afterFirst, process.env.PATH)

    // win32 + absent dir → no mutation.
    process.env.PATH = 'SENTINEL'
    const absent = withPlatform('win32', () => vendor.ensureRuntimePath(join(fakeDir, 'nope')))
    check('win32 absent dir leaves PATH untouched', absent === false && process.env.PATH === 'SENTINEL', process.env.PATH)

    // non-win32 → never touches PATH even when the dir exists.
    const untouched = withPlatform('darwin', () => vendor.ensureRuntimePath(fakeDir))
    check('non-win32 keeps PATH untouched', untouched === false && process.env.PATH === 'SENTINEL', process.env.PATH)
  } finally {
    rmSync(fakeDir, { recursive: true, force: true })
    if (hadPath) process.env.PATH = originalPath
    else delete process.env.PATH
  }
}

// ── (b) vendorStatus: stable shape, never throws on a missing msvc dir ──────
{
  let status = null
  let threw = null
  try {
    status = vendor.vendorStatus()
  } catch (err) {
    threw = err
  }
  check('vendorStatus() does not throw when payload/msvc is absent', threw === null, threw && threw.message)
  if (status) {
    eq('vendorStatus exposes the frozen keys',
      Object.keys(status).sort(),
      ['arch', 'dir', 'msvcDir', 'msvcFiles', 'onnxruntimeNode', 'platform', 'tokenizers'].sort())
    check('vendorStatus.dir is pack-relative', status.dir === join(dirname(HERE), 'vendor'), status.dir)
    check('vendorStatus.msvcDir matches platform-arch',
      status.msvcDir === vendor.msvcDirFor(`${process.platform}-${process.arch}`),
      status.msvcDir)
    check('vendorStatus.msvcFiles is an array of known DLL names',
      Array.isArray(status.msvcFiles) && status.msvcFiles.every((f) => vendor.MSVC_RUNTIME_FILES.includes(f)),
      JSON.stringify(status.msvcFiles))
  }
}

// ── (c) failure diagnostics: platform/arch + expected runtime files + raw error ──
{
  const fakePkg = mkdtempSync(join(tmpdir(), 'kb-vendor-pkg-'))
  try {
    withPlatform('win32', () => {
      // Missing entry file.
      let missing = null
      try {
        vendor.requireVendor('tokenizers', fakePkg)
      } catch (err) {
        missing = err
      }
      const msg = missing ? missing.message : ''
      check('missing payload throws E_KB_EMBED_NOT_READY', missing && missing.code === 'E_KB_EMBED_NOT_READY', msg)
      check('missing payload message names platform-arch', msg.includes('win32-x64') && msg.includes('load failed (win32-x64)'), msg)
      check('missing payload message lists the expected runtime files',
        msg.includes('msvcp140_1.dll') && msg.includes('vcruntime140.dll') && msg.includes('vendor/msvc/win32-x64'), msg)
      check('missing payload message keeps the raw reason', msg.includes('vendored runtime missing'), msg)

      // Entry exists but the native load throws: raw message must survive.
      writeFileSync(join(fakePkg, 'index.js'), "throw new Error('The specified module could not be found.')\n")
      let native = null
      try {
        vendor.requireVendor('tokenizers', fakePkg)
      } catch (err) {
        native = err
      }
      const nmsg = native ? native.message : ''
      check('native load error is wrapped as E_KB_EMBED_NOT_READY', native && native.code === 'E_KB_EMBED_NOT_READY', nmsg)
      check('native load error keeps the original message',
        nmsg.includes('The specified module could not be found.'), nmsg)
      check('native load error names platform-arch + expected files',
        nmsg.includes('win32-x64') && nmsg.includes('msvcp140_1.dll'), nmsg)
      check('native load error keeps the cause', native && native.cause instanceof Error, native && native.cause)
    })
  } finally {
    rmSync(fakePkg, { recursive: true, force: true })
  }
}

// ── (d) source guard: ensureRuntimePath() runs before any vendored require ──
{
  const loadOrt = bodyOf(SOURCE, 'loadOrt')
  const loadTok = bodyOf(SOURCE, 'loadTokenizers')
  const requireVend = bodyOf(SOURCE, 'requireVendor')

  check('loadOrt calls ensureRuntimePath()',
    loadOrt !== null && loadOrt.includes('ensureRuntimePath()'), loadOrt)
  check('loadTokenizers calls ensureRuntimePath()',
    loadTok !== null && loadTok.includes('ensureRuntimePath()'), loadTok)

  if (loadOrt) {
    check('loadOrt prepares the runtime path before requireVendor()',
      loadOrt.indexOf('ensureRuntimePath()') !== -1 &&
      loadOrt.indexOf('ensureRuntimePath()') < loadOrt.indexOf('requireVendor('), loadOrt)
  }
  if (requireVend) {
    const ensure = requireVend.indexOf('ensureRuntimePath()')
    const req = requireVend.indexOf('require(entry)')
    check('requireVendor prepares the runtime path before require(entry)',
      ensure !== -1 && req !== -1 && ensure < req, `ensure@${ensure} require@${req}`)
  } else {
    check('requireVendor body was found', false, 'bodyOf returned null')
  }
}

console.log(`\nvendorRuntime.selfcheck: ${passed} pass / ${failed} fail`)
process.exit(failed ? 1 : 0)
