/**
 * darwin — macOS Seatbelt launcher for the sandboxed agent worker.
 *
 * Applies the pure SBPL policy built by ./darwinProfile.ts by wrapping the
 * existing non-win32 `spawn(process.execPath, [workerPath, …])` with
 * `/usr/bin/sandbox-exec -p <profile>`. No caller changes: this module returns a
 * child process that spawnSandboxedWorker.ts adapts into the same `SandboxChild`
 * shape it already returns for win32 / plain spawns.
 *
 * IMPORTANT: this module must stay free of `electron` (and of any module that
 * imports it) — `sandboxSupported()` is imported statically by agentIpc.ts,
 * which the plain-node selfchecks load with a stubbed Electron. Pulling in the
 * worker-host graph here would break them (and would drag koffi in on darwin).
 *
 * Depth: /usr/bin/sandbox-exec is SIP-protected and shipped by Apple; it is
 * deprecated with no published replacement, which is why the launcher sits
 * behind `sandboxSupported()` (a pluggable seam for a future sandbox_init helper).
 */

import { spawn, type ChildProcess } from 'child_process'
import { existsSync, mkdirSync, realpathSync } from 'fs'
import { basename, dirname, join, resolve } from 'path'
import { buildDarwinProfile } from './darwinProfile'

export const SEATBELT_EXEC = '/usr/bin/sandbox-exec'

// ── Availability (probe once, memoise) ───────────────────────────────────────

let _seatbeltAvailable: boolean | null = null

/**
 * Is Seatbelt usable here? Probes `/usr/bin/sandbox-exec` exactly once and
 * memoises. Only true on darwin with the binary present.
 */
export function seatbeltAvailable(): boolean {
  if (_seatbeltAvailable === null) {
    try {
      _seatbeltAvailable = process.platform === 'darwin' && existsSync(SEATBELT_EXEC)
    } catch {
      _seatbeltAvailable = false
    }
  }
  return _seatbeltAvailable
}

/** Test hook — clears the memoised probe. Never call this in product code. */
export function resetSeatbeltProbeForTest(): void {
  _seatbeltAvailable = null
}

/**
 * Canonical "is an OS-level agent sandbox reachable on this host?" predicate.
 *
 * - win32: always true (restricted token + Job Object — unchanged decision).
 * - darwin: true iff `sandbox-exec`/Seatbelt is present.
 * - everything else: false.
 *
 * agentIpc.ts uses this in place of its former `process.platform === 'win32'`
 * gates so the darwin path becomes reachable; the win32 result is identical to
 * the literal check it replaces, so Windows takes exactly the same branches.
 */
export function sandboxSupported(): boolean {
  if (process.platform === 'win32') return true
  if (process.platform === 'darwin') return seatbeltAvailable()
  return false
}

// ── Root handling ────────────────────────────────────────────────────────────

/**
 * realpath-style resolver that tolerates a not-yet-existing leaf by resolving
 * the deepest existing ancestor and re-appending the missing suffix.
 *
 * Seatbelt matches the RESOLVED path on macOS (`/tmp`→`/private/tmp`,
 * `/var`→`/private/var`, `/etc`→`/private/etc`), so building the profile from a
 * configured path silently denies the very thing it meant to allow.
 */
export function resolveRealRoot(p: string): string {
  const abs = resolve(p)
  try {
    return realpathSync.native(abs)
  } catch {
    /* leaf missing — walk up */
  }
  let probe = abs
  const missing: string[] = []
  for (;;) {
    try {
      const real = realpathSync.native(probe)
      return missing.length > 0 ? join(real, ...missing.reverse()) : real
    } catch {
      const parent = dirname(probe)
      if (parent === probe) return abs
      missing.push(basename(probe))
      probe = parent
    }
  }
}

/** Create every root that does not exist yet so realpath + the first write succeed. */
export function ensureRootsExist(roots: readonly string[]): void {
  for (const r of roots) {
    try {
      mkdirSync(r, { recursive: true })
    } catch {
      /* best-effort: realpath fallback still resolves the existing ancestor */
    }
  }
}

export interface SeatbeltSpawnOpts {
  /** Electron binary (used as ELECTRON_RUN_AS_NODE node). */
  execPath: string
  /** Absolute path to agentWorker.js. */
  workerPath: string
  args?: readonly string[]
  env: NodeJS.ProcessEnv
  cwd: string
  /** Roots the worker may write to (session cwd, private tmp, dataRoot). */
  writableRoots: readonly string[]
  /** Extra read roots (v1 reads all, this is reserved). */
  readRoots?: readonly string[]
  /** Loopback egress-proxy port (sandboxNetwork=locked). Undefined ⇒ no outbound allow. */
  proxyPort?: number
  /** sandboxNetwork=open: allow outbound to any host (the profile cannot pin it). */
  allowOutbound?: boolean
}

export type SeatbeltSpawnResult =
  | { ok: true; child: ChildProcess; profile: string }
  | { ok: false; phase: 'sandbox.spawn'; message: string }

/**
 * Spawn `agentWorker.js` under Seatbelt. Caller adapts `child` to SandboxChild.
 *
 * Roots are created if missing, then realpath-resolved by the profile builder's
 * injected resolver. A profile build failure is fail-closed (the caller's
 * `ok:false`), NOT a silent fallback — a missing `sandbox-exec` is handled
 * earlier by `sandboxSupported()` returning false (fail-open, opt-in feature).
 */
export function spawnSeatbeltWorker(opts: SeatbeltSpawnOpts): SeatbeltSpawnResult {
  if (!seatbeltAvailable()) {
    return { ok: false, phase: 'sandbox.spawn', message: `${SEATBELT_EXEC} not available` }
  }

  ensureRootsExist(opts.writableRoots)

  let profile: string
  try {
    profile = buildProfile(opts)
  } catch (err) {
    return {
      ok: false,
      phase: 'sandbox.spawn',
      message: `Seatbelt profile build failed: ${err instanceof Error ? err.message : String(err)}`,
    }
  }

  const cp = spawn(
    SEATBELT_EXEC,
    ['-p', profile, opts.execPath, opts.workerPath, ...(opts.args ?? [])],
    {
      env: opts.env,
      cwd: opts.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      // own process group: the worker's bash children join it, so the caller's
      // kill can target the whole tree (negative pid) instead of orphaning them.
      detached: true,
    },
  )

  return { ok: true, child: cp, profile }
}

function buildProfile(opts: SeatbeltSpawnOpts): string {
  return buildDarwinProfile({
    writableRoots: opts.writableRoots,
    readRoots: opts.readRoots,
    proxyPort: opts.proxyPort,
    allowOutbound: opts.allowOutbound,
    // Inject the realpath resolver: every emitted root is resolved, never the
    // path the app was configured with.
    resolvePath: resolveRealRoot,
  })
}
