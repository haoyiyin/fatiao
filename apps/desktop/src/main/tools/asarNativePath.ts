// tools/asarNativePath.ts — keep @ff-labs/fff-node's native library loadable
// when the app is packaged inside Electron's `app.asar`.
//
// WHY THIS EXISTS (Phase 0.6, measured — see
// docs/analysis/macos-port-phase0-decisions.md §0.6):
//   @ff-labs/fff-node/dist/src/binary.js locates its platform binary with
//     const require = createRequire(join(getPackageDir(), 'package.json'))
//     const packageJsonPath = require.resolve(`${packageName}/package.json`)
//     binaryPath = join(dirname(packageJsonPath), getLibFilename())
//     if (existsSync(binaryPath)) return binaryPath
//   Inside a packaged app that resolve() returns a VIRTUAL path under
//   `app.asar`. Electron's fs is asar-aware, so `existsSync` says the library
//   "exists" — but the path is then handed to `ffi-rs`, which does a raw native
//   `dlopen`. Raw dlopen cannot read through an archive:
//     /…/app.asar/…/libfff_c.dylib          -> errno=20 (ENOTDIR)
//     /…/app.asar.unpacked/…/libfff_c.dylib -> OK
//   `@ff-labs/fff-bin-*` is already in `asarUnpack`, so the real dylib sits at
//   the `app.asar.unpacked` twin; only the path handed to dlopen is wrong.
//
// WINDOWS IMPLICATION (do not lose this finding): Windows `LoadLibrary` behaves
// exactly like dlopen here — `…\app.asar\…\fff_c.dll` fails the same way. The
// dev/E2E/stress runs execute from `out/main/*.js` (never through asar), which is
// why this was never caught, so `file.search`/`file.grep` are very likely broken
// in the CURRENT SHIPPED WINDOWS BUILD TOO. This is therefore not a macOS-only
// fix: the same rewrite protects the packaged Windows build.
//
// The fix is host-side (we never patch node_modules): a pure path rewrite plus a
// narrow `Module._resolveFilename` patch that only touches `@ff-labs/` requests.
// In a dev run no path contains `app.asar`, so the install is a provable no-op.

import { existsSync } from 'node:fs'
import * as nodeModuleNs from 'node:module'

/** Packed-archive path segment we rewrite out of. */
const ASAR_SEGMENT = 'app.asar'
/** Marker under which the fff native loader resolves its platform package. */
const FFF_MARKER = '/node_modules/@ff-labs/'
/** Request scope that keeps the resolve patch narrow. */
const FFF_SCOPE = '@ff-labs'

/** The suffix appended to `app.asar` to reach the on-disk twin. */
const UNPACKED_SUFFIX = '.unpacked'

/**
 * Pure path rewrite. Maps a resolved path that traverses a PACKED `app.asar`
 * (and lives under `/node_modules/@ff-labs/`) to its `app.asar.unpacked` twin,
 * but only when `exists(twin)` is true; otherwise returns the input unchanged.
 *
 * Deliberately conservative:
 *   - requires `app.asar` to be a real path SEGMENT (so `myapp.asar` or a file
 *     named `app.asar.js` is untouched),
 *   - requires the `@ff-labs/` marker so nothing else in the app changes,
 *   - rejects an already-`.unpacked` path (its `after` char is `.`, not `/`),
 *     which also makes the rewrite idempotent.
 *
 * `exists` is injected for testability (production passes `fs.existsSync`).
 */
export function rewriteAsarNativePath(p: string, exists: (candidate: string) => boolean): string {
  if (typeof p !== 'string' || p.length === 0) return p
  // Forward-slash view for segment arithmetic (same length as p, so indices map).
  const posix = p.replace(/\\/g, '/')
  const markerIdx = posix.lastIndexOf(FFF_MARKER)
  if (markerIdx < 0) return p
  const head = posix.slice(0, markerIdx)
  const segStart = head.lastIndexOf(ASAR_SEGMENT)
  if (segStart < 0) return p
  const segEnd = segStart + ASAR_SEGMENT.length
  const before = segStart === 0 ? '/' : posix[segStart - 1]
  const after = posix[segEnd]
  // Must sit on path-segment boundaries: `/app.asar/…`. The `after === '/'` check
  // also rejects the already-unpacked `app.asar.unpacked/…` form.
  if (before !== '/' || after !== '/') return p
  const candidate = `${p.slice(0, segEnd)}${UNPACKED_SUFFIX}${p.slice(segEnd)}`
  return exists(candidate) ? candidate : p
}

/** Idempotency latch for installAsarNativePathRewrite(). */
let installed = false

/** Resolve the CommonJS `Module` object across CJS/ESM interop shapes. */
function resolveNodeModule(): any {
  const ns: any = nodeModuleNs as any
  return ns.default ?? ns
}

/**
 * True only when this process is actually running from a packed `app.asar`.
 * Dev/test runs execute from `out/main/*.js` (or plain node), where no candidate
 * contains `app.asar` — so the install is provably a no-op there.
 */
function processHasAsarPath(): boolean {
  const proc: any = process
  const filename = typeof __filename === 'string' ? __filename : ''
  const resourcesPath = typeof proc.resourcesPath === 'string' ? proc.resourcesPath : ''
  const mainModuleFilename =
    typeof proc.mainModule?.filename === 'string' ? proc.mainModule.filename : ''
  return [filename, resourcesPath, mainModuleFilename, proc.execPath].some(
    (candidate) => typeof candidate === 'string' && candidate.includes(ASAR_SEGMENT),
  )
}

/** Narrow gate: only `@ff-labs/` targets may be considered for rewriting. */
function isFffRequest(request: string, resolved: string): boolean {
  return request.includes(FFF_SCOPE) || resolved.includes(FFF_MARKER)
}

/**
 * Install a narrow `Module._resolveFilename` patch so that any `@ff-labs/`
 * request resolving into a packed `app.asar` is redirected to its
 * `app.asar.unpacked` twin (when that twin exists). Everything else resolves
 * untouched. Call this ONCE, before the `file` pack lazily loads
 * `@ff-labs/fff-node` (the native library is only dlopen'd on first use).
 *
 * Idempotent (a second call is skipped) and a no-op when the process is not
 * running from an `app.asar`, so dev runs keep the original resolver verbatim.
 */
export function installAsarNativePathRewrite(): void {
  if (installed) return
  installed = true
  const M = resolveNodeModule()
  const original = M?._resolveFilename
  if (typeof original !== 'function') return
  if (!processHasAsarPath()) return
  M._resolveFilename = function patchedResolveFilename(
    this: unknown,
    request: string,
    ...rest: unknown[]
  ): string {
    const resolved = original.call(this, request, ...rest)
    if (typeof resolved !== 'string' || !isFffRequest(String(request), resolved)) {
      return resolved
    }
    return rewriteAsarNativePath(resolved, existsSync)
  }
}
