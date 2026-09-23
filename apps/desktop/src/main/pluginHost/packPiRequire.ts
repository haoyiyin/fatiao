// packPiRequire — the worker-side `api.require` shim for pack pi extensions.
//
// The in-process host path reuses the full plugins/hostBridge REQUIRE_ALLOWLIST
// (koffi/linkedom/turndown/@mozilla/readability/electron/@ff-labs/fff-node). The
// sandboxed agent worker has NO host bridge and cannot resolve arbitrary npm
// packages: its single-file bundle only leaves `node:*` + a handful of native
// externals at require time (see electron.vite.worker.config.ts isWorkerExternal).
//
// This shim mirrors the SAME allowlist so a pack's pi-extension.js behaves
// identically in both processes, and imports the id bundle-relatively (the
// worker bundle keeps those externals, so the runtime resolver walks up to
// node_modules from the bundle location). Fail-closed: a non-allowlisted id
// throws immediately and the never-throw loader logs + skips the pack.

import { createRequire } from 'node:module'
import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * The npm ids a pack pi extension may import in the sandboxed worker. Kept a
 * SUBSET of the host-side REQUIRE_ALLOWLIST (a pack authored against one process
 * must not silently gain modules in the other) AND limited to ids the worker
 * bundle actually keeps external (electron.vite.worker.config.ts isWorkerExternal).
 *
 * linkedom / turndown / @mozilla/readability are allowlisted in the HOST process
 * but are bundled (inlined) into the single-file worker, so a runtime `import(id)`
 * cannot resolve them there — they are deliberately omitted rather than faked.
 *
 * better-sqlite3 IS externalised by the worker bundle (electron.vite.worker.config
 * `isWorkerExternal`) and asar-unpacked (electron-builder.yml asarUnpack), so a
 * bundle-relative require resolves it under Electron-as-node; verified against
 * the packaged app.asar.unpacked layout before allowlisting.
 */
export const WORKER_PI_REQUIRE_ALLOWLIST = [
  'koffi',
  '@ff-labs/fff-node',
  'better-sqlite3',
] as const

/** Node reports `__filename` for the CJS worker bundle; plain-node ESM checks fall back. */
function bundleFilename(): string {
  return typeof __filename === 'string' && __filename.length > 0
    ? __filename
    : pathToFileURL(process.cwd() + '/').href
}

/**
 * Builds the worker `require(id)` used by pack pi extensions. Resolution is
 * bundle-relative (`createRequire(__filename)`); a non-absolute/bare resolution
 * (e.g. an ESM-only package) falls back to a bare-specifier dynamic import so
 * both CJS and ESM host modules load.
 */
export function makeWorkerPackRequire(slug: string): (id: string) => Promise<any> {
  const req = createRequire(bundleFilename())
  return async (id: string): Promise<any> => {
    if (!(WORKER_PI_REQUIRE_ALLOWLIST as readonly string[]).includes(id)) {
      throw new Error(
        `[packPi ${slug}] require denied: '${id}' not in worker allowlist [${WORKER_PI_REQUIRE_ALLOWLIST.join(', ')}]`,
      )
    }
    let resolved: string
    try {
      resolved = req.resolve(id)
    } catch {
      const mod: any = await import(id)
      return (mod.default ?? mod) as any
    }
    if (resolved === id || !isAbsolute(resolved)) {
      return import(id)
    }
    return import(pathToFileURL(resolved).href)
  }
}
