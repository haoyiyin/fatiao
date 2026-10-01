/**
 * Private scratch directories for the artifact renderers (PDF / raster / deck measurement).
 *
 * Why a directory instead of a bare temp FILE: those renderers used to drop a randomly-named `.html`
 * (the artifact's whole page, webfonts inlined) straight into the SHARED `os.tmpdir()`, created with
 * the process umask — i.e. 0644, readable by any other user on the machine — and only deleted it on
 * whichever path the code happened to take. A renderer crash or a killed window left that page behind,
 * world-readable, forever. A per-render dir created 0700 closes the read leak even if the process dies
 * before teardown, and it makes cleanup a single `rmSync` that cannot miss a file because the file's
 * name changed.
 *
 * Scope: this is DIRECTORY isolation within one machine, NOT a process sandbox. It does not stop the
 * renderer from reading other paths, and other processes running as the SAME user can still read the
 * dir. It guarantees owner-only mode, uniqueness, and teardown — nothing more.
 */
import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Prefix gate. Every private dir must sit under the `fatiao-` namespace because that is also the marker
 * the selfcheck runner uses to garbage-collect abandoned fixtures; a dir outside it would leak silently
 * from the runner's point of view (that oversight once let ~15GB of fixtures accumulate and fill the disk).
 */
function assertFatiaoPrefix(prefix: string): void {
  if (!prefix.startsWith('fatiao-')) {
    throw new Error(`private temp dir prefix must start with "fatiao-" (got "${prefix}")`)
  }
}

/**
 * Create a fresh private scratch dir (mode 0700) under the OS temp root. Prefer `withPrivateTempDir`;
 * callers that genuinely need the dir across several independent awaits take ownership of its removal.
 */
export function createPrivateTempDir(prefix: string): string {
  assertFatiaoPrefix(prefix)
  // @types/node omits `mode` from mkdtemp's options type even though Node honors it (verified: the dir
  // comes out 0700). The cast keeps the documented runtime arg without loosening strictness elsewhere.
  const dir = (mkdtempSync as (p: string, o: { mode: number }) => string)(join(tmpdir(), prefix), { mode: 0o700 })
  try {
    // mkdtempSync's mode is masked by the umask, which a hostile/odd setting could widen. chmod is
    // best-effort: a filesystem that refuses chmod is already owner-only under any ordinary umask, and
    // failing a render over a hardening step would itself be a new failure mode.
    chmodSync(dir, 0o700)
  } catch {
    /* the mode mkdtempSync applied still stands */
  }
  return dir
}

/**
 * Delete a private dir, retrying transient locks. Windows: Defender / an AV scanner and Electron's
 * renderer can still hold the just-loaded page open, so a single rmSync fails EBUSY/EPERM. Cleanup never
 * throws — converting a completed render into a failure (or replacing the caller's exception) because we
 * lost a handle race would be worse than a leaked dir, which is logged instead.
 */
function removePrivateTempDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  } catch (err) {
    console.warn(`[artifact] private temp dir left behind: ${dir}`, err)
  }
}

/**
 * Create a private scratch dir, hand it to `fn`, and remove it once `fn` SETTLES — success or throw.
 * Async by design: a synchronous finally would delete the dir while an async `fn` still had the page
 * open, which is exactly the case for every renderer here (loadFile → measure/capture → teardown).
 */
export async function withPrivateTempDir<T>(prefix: string, fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = createPrivateTempDir(prefix)
  try {
    return await fn(dir)
  } finally {
    removePrivateTempDir(dir)
  }
}
