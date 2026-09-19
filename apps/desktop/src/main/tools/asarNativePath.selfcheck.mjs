// asarNativePath.selfcheck.mjs — plain node, no Electron.
// Run: node apps/desktop/src/main/tools/asarNativePath.selfcheck.mjs
//
// Locks the Phase 0.6 fix contract:
//   (a) rewriteAsarNativePath maps a packed `app.asar/node_modules/@ff-labs/…`
//       path to its `app.asar.unpacked` twin when the twin exists, else returns
//       the input unchanged;
//   (b) paths that merely contain `app.asar` but are NOT under `@ff-labs/` are
//       left alone (plus segment-boundary + already-unpacked guards);
//   (c) the rewrite is idempotent when applied twice;
//   (d) installAsarNativePathRewrite() is a no-op in this dev process — the
//       resolver reference and a real normal resolve are unchanged after install.
//
// The packaged (`app.asar`) case cannot be exercised end-to-end here (no packaged
// launch on a Steam-less machine); we verify the pure function's truth table and
// the dev-no-op guarantee, which is what this environment can prove.

import Module from 'node:module'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rewriteAsarNativePath, installAsarNativePathRewrite } from './asarNativePath.ts'

let failures = 0
function check(label, cond, detail) {
  if (cond) console.log(`PASS  ${label}`)
  else {
    failures++
    console.log(`FAIL  ${label}${detail !== undefined ? `  -> ${detail}` : ''}`)
  }
}

// ── Fixtures ──
const PACKED =
  '/Applications/Fatiao.app/Contents/Resources/app.asar/node_modules/@ff-labs/fff-bin-darwin-arm64/libfff_c.dylib'
const TWIN =
  '/Applications/Fatiao.app/Contents/Resources/app.asar.unpacked/node_modules/@ff-labs/fff-bin-darwin-arm64/libfff_c.dylib'
const twinExists = (p) => p === TWIN

// (a) truth table
check('(a) packed @ff-labs path -> unpacked twin when twin exists', rewriteAsarNativePath(PACKED, twinExists) === TWIN, rewriteAsarNativePath(PACKED, twinExists))
check('(a) returns input unchanged when twin does NOT exist', rewriteAsarNativePath(PACKED, () => false) === PACKED)
check('(a) never consults exists() for a non-app.asar path', (() => { let called = 0; rewriteAsarNativePath('/plain/fs/path/@ff-labs/x', () => { called++; return false }); return called === 0 })())

// Windows twin (backslashes preserved verbatim)
const WIN_PACKED = 'C:\\Games\\Fatiao\\resources\\app.asar\\node_modules\\@ff-labs\\fff-bin-win32-x64\\fff_c.dll'
const WIN_TWIN = 'C:\\Games\\Fatiao\\resources\\app.asar.unpacked\\node_modules\\@ff-labs\\fff-bin-win32-x64\\fff_c.dll'
check('(a) windows path -> windows unpacked twin', rewriteAsarNativePath(WIN_PACKED, (p) => p === WIN_TWIN) === WIN_TWIN, rewriteAsarNativePath(WIN_PACKED, (p) => p === WIN_TWIN))

// (b) out-of-scope paths must be untouched even if a twin "exists"
const NON_FFF = '/Applications/Fatiao.app/Contents/Resources/app.asar/out/main/index.js'
check('(b) non-@ff-labs path under app.asar is left alone', rewriteAsarNativePath(NON_FFF, () => true) === NON_FFF, rewriteAsarNativePath(NON_FFF, () => true))
const SUBSTRING = '/Applications/myapp.asar.d/node_modules/@ff-labs/x/libfff.dylib'
check('(b) `app.asar` as a substring (not a segment) is left alone', rewriteAsarNativePath(SUBSTRING, () => true) === SUBSTRING, rewriteAsarNativePath(SUBSTRING, () => true))
const NO_ASAR = '/repo/node_modules/@ff-labs/fff-bin-darwin-arm64/libfff_c.dylib'
check('(b) @ff-labs path with no app.asar is left alone', rewriteAsarNativePath(NO_ASAR, () => true) === NO_ASAR)
check('(b) already-unpacked path is left alone', rewriteAsarNativePath(TWIN, () => true) === TWIN)
check('(b) empty string is returned as-is', rewriteAsarNativePath('', () => true) === '')

// (c) idempotency
const once = rewriteAsarNativePath(PACKED, twinExists)
const twice = rewriteAsarNativePath(once, twinExists)
check('(c) applying the rewrite twice yields the same twin', once === TWIN && twice === TWIN, `${once} / ${twice}`)

// (d) dev-process no-op: reference identity + a real resolve before/after
const parentModule = new Module('asarNativePath.selfcheck', null)
const REAL_MODULE = fileURLToPath(new URL('./asarNativePath.ts', import.meta.url))
const beforeFn = Module._resolveFilename
const normalBefore = Module._resolveFilename(REAL_MODULE, parentModule, false)
installAsarNativePathRewrite()
const afterFn = Module._resolveFilename
check('(d) resolver reference unchanged after install (dev no-op)', beforeFn === afterFn)
const normalAfter = Module._resolveFilename(REAL_MODULE, parentModule, false)
check('(d) same normal resolve result before/after install', normalBefore === normalAfter, `${normalBefore} / ${normalAfter}`)
check('(d) this dev process has no app.asar path (why the install is a no-op)', !String(import.meta.url ?? '').includes('app.asar') && !String(process.execPath).includes('app.asar'))

// install is safe to call again (module-level idempotency latch)
let secondCallThrew = ''
try {
  installAsarNativePathRewrite()
  installAsarNativePathRewrite()
} catch (e) {
  secondCallThrew = String(e)
}
check('install() is idempotent / never throws on repeat calls', secondCallThrew === '' && Module._resolveFilename === beforeFn, secondCallThrew)

// (e) SIMULATED packaged process: prove the resolver patch actually redirects a
// real @ff-labs/fff-node-style resolve into app.asar.unpacked. We build a fake
// packed layout on disk, fake process.resourcesPath, and load a FRESH copy of
// the module (query-string) so its install latch is still open. The dev-process
// install above is untouched by this.
const simRoot = mkdtempSync(join(tmpdir(), 'fatiao-asar-sim-'))
try {
  const pkgRel = 'node_modules/@ff-labs/fff-bin-darwin-arm64'
  const packedPkgDir = join(simRoot, 'app.asar', pkgRel)
  const unpackedPkgDir = join(simRoot, 'app.asar.unpacked', pkgRel)
  const fffNodeDir = join(simRoot, 'app.asar', 'node_modules', '@ff-labs', 'fff-node')
  mkdirSync(packedPkgDir, { recursive: true })
  mkdirSync(unpackedPkgDir, { recursive: true })
  mkdirSync(fffNodeDir, { recursive: true })
  writeFileSync(join(packedPkgDir, 'package.json'), '{"name":"@ff-labs/fff-bin-darwin-arm64"}')
  writeFileSync(join(unpackedPkgDir, 'package.json'), '{"name":"@ff-labs/fff-bin-darwin-arm64"}')
  writeFileSync(join(packedPkgDir, 'libfff_c.dylib'), 'packed')
  writeFileSync(join(unpackedPkgDir, 'libfff_c.dylib'), 'twin')

  // Mirrors fff-node's createRequire(join(getPackageDir(), 'package.json')).
  const reqFromFffNode = createRequire(join(fffNodeDir, 'package.json'))
  const savedResolve = Module._resolveFilename
  const savedResources = process.resourcesPath
  try {
    process.resourcesPath = join(simRoot, 'app.asar')
    const fresh = await import('./asarNativePath.ts?simulated-asar=1')
    fresh.installAsarNativePathRewrite()
    check('(e) patch installed in a simulated packed process', Module._resolveFilename !== savedResolve)
    const resolved = reqFromFffNode.resolve('@ff-labs/fff-bin-darwin-arm64/package.json')
    check(
      '(e) @ff-labs resolve is redirected to the app.asar.unpacked twin',
      resolved === join(unpackedPkgDir, 'package.json') ||
        resolved === join(realpathSync(simRoot), 'app.asar.unpacked', pkgRel, 'package.json'),
      resolved,
    )
  } finally {
    Module._resolveFilename = savedResolve
    process.resourcesPath = savedResources
  }
} finally {
  rmSync(simRoot, { recursive: true, force: true })
}

console.log(failures === 0 ? '\nPASSED' : `\n${failures} failed`)
if (failures) process.exit(1)
