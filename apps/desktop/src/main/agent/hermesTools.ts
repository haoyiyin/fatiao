/**
 * better-sqlite3 probe retained for the agent-face e2e (the memory pack owns
 * its own DB now; this only asserts the native module loads in the host).
 */
import { createRequire } from 'node:module'

/** better-sqlite3 / Electron ABI or arch mismatch. */
export function isHermesNativeAbiError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '')
  // Do NOT match bare "better-sqlite3" (path/module missing is not ABI).
  return (
    /NODE_MODULE_VERSION/i.test(msg) ||
    /was compiled against a different Node.js version/i.test(msg) ||
    /not a valid Win32 application/i.test(msg) ||
    /ERR_DLOPEN_FAILED/i.test(msg)
  )
}

export const SQLITE_ABI_SOFT_MESSAGE =
  'memory search unavailable (native module ABI mismatch); markdown memory tools still work'

// createRequire from this module so resolution follows main/worker bundle tree
// (better-sqlite3 stays external; host Node may fail after Electron rebuild — expected).
const _require = createRequire(__filename)

/** Synchronous check — does better-sqlite3 load without Electron ABI errors? */
export function probeBetterSqlite3(): { ok: true } | { ok: false; message: string } {
  try {
    const Database = _require('better-sqlite3') as new (file: string) => { close(): void }
    const db = new Database(':memory:')
    db.close()
    return { ok: true }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { ok: false, message: msg }
  }
}
