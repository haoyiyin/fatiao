/**
 * fsJail — worker-side filesystem write-path jail.
 *
 * Installs BEFORE the pi agent session initializes. Patches Node's `fs`
 * and `fs.promises` write-family functions so writes outside a whitelist
 * of workspace-write roots throw an `E_SANDBOX_DENIED`-shaped error.
 *
 * Targets are canonicalized via realpathSync.native before containment so
 * a symlink inside a root pointing outside is denied. Containment then runs
 * a lexical prefix fast path (case-insensitive on win32) with a dev/ino
 * ancestor-walk fallback to catch a symlink ancestor swapped between
 * canonicalize-time and write-time. Reads are NOT locked.
 */

import { createRequire } from 'module'
import * as path from 'path'
import { fileURLToPath } from 'url'

// Use require to get a mutable fs module object (ESM namespace is frozen)
const nodeRequire = createRequire(import.meta.url)
const fs = nodeRequire('fs') as typeof import('fs')

// ── State ──────────────────────────────────────────────────────────────────────

let installed = false
const originals = new Map<string, unknown>()

/** Escalation modes that can relax the fs write jail for one exec. */
export type EscalationMode = 'workspace-write' | 'danger-full-access'

export interface ActiveEscalation {
  mode: EscalationMode
  expiresAt: number
}

/** Canonicalized workspace-write roots captured at install (for wsw escalation). */
let workspaceRoots: string[] = []
let activeEscalation: ActiveEscalation | null = null

// ── Path helpers ───────────────────────────────────────────────────────────────

function normalizePathArg(p: unknown): string | null {
  // Skip numeric fds — fd-based writes are passed through
  if (typeof p === 'number') return null
  // { fd: number } — also a numeric-fd call, pass through
  if (typeof p === 'object' && p !== null && 'fd' in p) return null

  let s: string
  if (p instanceof URL) {
    s = fileURLToPath(p)
  } else if (Buffer.isBuffer(p) || p instanceof Uint8Array) {
    s = (p as Buffer).toString('utf-8')
  } else if (typeof p === 'string') {
    s = p
  } else {
    // Unknown type — pass through (best-effort)
    return null
  }

  return path.resolve(s)
}

/**
 * Canonicalize a target path, neutralizing symlinks.
 * Exists → realpathSync.native(target). Not exists → realpath the deepest
 * existing ancestor, then re-append the non-existent remainder.
 */
export function canonicalizePath(target: string): string {
  const resolved = path.resolve(target)
  let probe = resolved
  const missing: string[] = []
  for (;;) {
    try {
      const real = fs.realpathSync.native(probe)
      if (missing.length === 0) return real
      return path.join(real, ...missing.reverse())
    } catch {
      const parent = path.dirname(probe)
      if (parent === probe) return resolved
      missing.push(path.basename(probe))
      probe = parent
    }
  }
}

/**
 * Containment check: is `candidate` (canonicalized) inside `root` (canonicalized)?
 *
 * 1) Lexical prefix fast path on normalized absolute paths. Comparison is
 *    case-insensitive on win32 (case-insensitive filesystem).
 * 2) Fallback: walk the candidate's existing ancestors (deepest existing
 *    ancestor first, then parents), statSync each, and compare dev+ino
 *    against the root's statSync dev+ino — equal → inside. The statSync
 *    re-checks the resolved location at write time, catching a symlink
 *    ancestor swapped between canonicalize-time and write-time.
 */
export function isPathUnderSafe(candidate: string, root: string): boolean {
  const normalizedCandidate = path.resolve(candidate)
  const normalizedRoot = path.resolve(root)
  const caseSensitive = process.platform !== 'win32'

  // 1) Lexical prefix fast path
  if (caseSensitive) {
    if (normalizedCandidate === normalizedRoot) return true
    if (normalizedCandidate.startsWith(normalizedRoot + path.sep)) return true
  } else {
    const candidateLower = normalizedCandidate.toLowerCase()
    const rootLower = normalizedRoot.toLowerCase()
    if (candidateLower === rootLower) return true
    if (candidateLower.startsWith(rootLower + path.sep)) return true
  }

  // 2) dev/ino ancestor walk (deepseek-style)
  let rootStat: import('fs').Stats
  try {
    rootStat = fs.statSync(normalizedRoot)
  } catch {
    return false
  }

  let existing = normalizedCandidate
  for (;;) {
    let st: import('fs').Stats
    try {
      st = fs.statSync(existing)
    } catch {
      const parent = path.dirname(existing)
      if (parent === existing) return false
      existing = parent
      continue
    }
    if (st.dev === rootStat.dev && st.ino === rootStat.ino) return true
    const parent = path.dirname(existing)
    if (parent === existing) return false
    existing = parent
  }
}

function isInsideAny(canonicalTarget: string, roots: string[]): boolean {
  for (const root of roots) {
    if (isPathUnderSafe(canonicalTarget, root)) return true
  }
  return false
}

/**
 * Write-allow decision for a canonicalized target.
 *
 * An active, unexpired escalation temporarily widens the jail:
 *   danger-full-access → allow any write
 *   workspace-write    → allow writes inside the workspace roots captured at install
 * Otherwise fall back to the installed whitelist roots.
 */
function isWriteAllowed(canonical: string, roots: string[]): boolean {
  if (activeEscalation !== null && activeEscalation.expiresAt > Date.now()) {
    if (activeEscalation.mode === 'danger-full-access') return true
    if (activeEscalation.mode === 'workspace-write') {
      return isInsideAny(canonical, workspaceRoots)
    }
  }
  return isInsideAny(canonical, roots)
}

function checkWriteAllowed(args: unknown[], pathIndices: number[], roots: string[]): void {
  for (const idx of pathIndices) {
    const normalized = normalizePathArg(args[idx])
    if (normalized === null) continue // fd or unknown — pass through
    const canonical = canonicalizePath(normalized)
    if (!isWriteAllowed(canonical, roots)) {
      throw new Error(`E_SANDBOX_DENIED: write outside sandbox roots: ${canonical}`)
    }
  }
}

// ── Write-family function descriptors ─────────────────────────────────────────

/**
 * Write-intent check for open() flags.
 *
 * Treat a flag as write-intent unless it is EXACTLY 'r' (or 0 = O_RDONLY).
 * This covers: w, w+, wx, wx+, a, a+, ax, ax+, as, as+, r+, rs+, sr+, and
 * any numeric flag whose low 2 bits (O_WRONLY=1 / O_RDWR=2) are non-zero.
 */
function isWriteFlag(flag: unknown): boolean {
  if (typeof flag === 'string') {
    // fast-path: the only read-only string flag is exactly 'r'
    return flag !== 'r'
  }
  if (typeof flag === 'number') {
    // O_WRONLY = 1, O_RDWR = 2 (POSIX / libuv constants)
    return (flag & 3) !== 0
  }
  // Unknown type — conservative: treat as write-intent
  return true
}

// Use a Function-typed apply helper to avoid TS tuple arity errors
// when forwarding any[] thru typed fs callbacks (existing pattern).
function applyFn(fn: Function, ctx: unknown, args: any[]): any {
  return fn.apply(ctx, args)
}

/** Functions on `fs` (sync + callback) with path-arg indices. */
const FS_WRITE_FUNCTIONS: Array<[string, number[]]> = [
  ['writeFile', [0]],
  ['writeFileSync', [0]],
  ['appendFile', [0]],
  ['appendFileSync', [0]],
  ['mkdir', [0]],
  ['mkdirSync', [0]],
  ['rmdir', [0]],
  ['rm', [0]],
  ['rmSync', [0]],
  ['unlink', [0]],
  ['unlinkSync', [0]],
  ['rename', [0, 1]],
  ['renameSync', [0, 1]],
  ['mkdtemp', [0]],
  ['mkdtempSync', [0]],
  ['copyFile', [0, 1]],
  ['copyFileSync', [0, 1]],
  ['cp', [0, 1]],
  ['cpSync', [0, 1]],
  ['truncate', [0]],
  ['truncateSync', [0]],
  ['chmod', [0]],
  ['chmodSync', [0]],
  ['chown', [0]],
  ['chownSync', [0]],
  ['lchown', [0]],
  ['lchownSync', [0]],
  ['link', [1]],
  ['linkSync', [1]],
  ['symlink', [1]],
  ['symlinkSync', [1]],
]

/** Functions on `fs.promises` with path-arg indices. */
const FS_PROMISES_WRITE_FUNCTIONS: Array<[string, number[]]> = [
  ['writeFile', [0]],
  ['appendFile', [0]],
  ['mkdir', [0]],
  ['rmdir', [0]],
  ['rm', [0]],
  ['unlink', [0]],
  ['rename', [0, 1]],
  ['mkdtemp', [0]],
  ['copyFile', [0, 1]],
  ['cp', [0, 1]],
  ['truncate', [0]],
  ['chmod', [0]],
  ['chown', [0]],
  ['lchown', [0]],
  ['link', [1]],
  ['symlink', [1]],
]

// ── Public API ─────────────────────────────────────────────────────────────────

/**
 * Install fs write-path jail.
 *
 * Patches `fs` sync/callback and `fs.promises` write-family functions so
 * any write targeting a path outside `whitelistRoots` throws an
 * `E_SANDBOX_DENIED`-shaped error. Roots and targets are canonicalized
 * (realpathSync.native) before containment so symlink escapes are denied.
 *
 * Idempotent — returns `true` on first install, `false` if already installed.
 */
export function installFsJail(whitelistRoots: string[]): boolean {
  if (installed) return false

  const roots = whitelistRoots.map((r) => canonicalizePath(r))
  workspaceRoots = roots

  // ── Patch fs sync + callback functions ──────────────────────────────
  for (const [name, pathIndices] of FS_WRITE_FUNCTIONS) {
    if (typeof (fs as any)[name] !== 'function') continue // defensive
    const key = `fs.${name}`
    if (!originals.has(key)) {
      originals.set(key, (fs as any)[name])
    }
    const original = originals.get(key) as (...args: any[]) => any
    ;(fs as any)[name] = function (this: any, ...args: any[]): any {
      checkWriteAllowed(args, pathIndices, roots)
      return original.apply(this, args)
    }
  }

  // ── Patch fs.promises async functions ───────────────────────────────
  const fsp = fs.promises as Record<string, unknown>
  for (const [name, pathIndices] of FS_PROMISES_WRITE_FUNCTIONS) {
    if (typeof fsp[name] !== 'function') continue // defensive
    const key = `fs.promises.${name}`
    if (!originals.has(key)) {
      originals.set(key, fsp[name])
    }
    const original = originals.get(key) as (...args: any[]) => Promise<any>
    fsp[name] = function (this: any, ...args: any[]): Promise<any> {
      checkWriteAllowed(args, pathIndices, roots)
      return original.apply(this, args)
    }
  }

  // ── Patch fs.open / openSync (flag-dependent write check) ───────────
  const origOpen = originals.has('fs.open')
    ? (originals.get('fs.open') as typeof fs.open)
    : fs.open
  if (!originals.has('fs.open')) originals.set('fs.open', origOpen)
  ;(fs as any).open = function (this: any, ...args: any[]): any {
    // args: (path, flags, mode?, callback?)
    const p = normalizePathArg(args[0])
    if (p !== null && isWriteFlag(args[1])) {
      const canonical = canonicalizePath(p)
      if (!isWriteAllowed(canonical, roots)) {
        const cb = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : null
        const err = new Error(`E_SANDBOX_DENIED: write outside sandbox roots: ${canonical}`)
        if (cb) {
          process.nextTick(() => cb(err))
          return undefined
        }
        throw err
      }
    }
    return origOpen.apply(this, args as any)
  }

  const origOpenSync = originals.has('fs.openSync')
    ? (originals.get('fs.openSync') as typeof fs.openSync)
    : fs.openSync
  if (!originals.has('fs.openSync')) originals.set('fs.openSync', origOpenSync)
  ;(fs as any).openSync = function (this: any, ...args: any[]): any {
    const p = normalizePathArg(args[0])
    if (p !== null && isWriteFlag(args[1])) {
      const canonical = canonicalizePath(p)
      if (!isWriteAllowed(canonical, roots)) {
        throw new Error(`E_SANDBOX_DENIED: write outside sandbox roots: ${canonical}`)
      }
    }
    return origOpenSync.apply(this, args as any)
  }

  // fs.promises.open
  const origPromisesOpen = (fsp.open as typeof fs.promises.open) ?? null
  if (origPromisesOpen && !originals.has('fs.promises.open')) {
    originals.set('fs.promises.open', origPromisesOpen)
  }
  if (origPromisesOpen) {
    fsp.open = function (this: any, ...args: any[]): Promise<any> {
      const p = normalizePathArg(args[0])
      if (p !== null && isWriteFlag(args[1])) {
        const canonical = canonicalizePath(p)
        if (!isWriteAllowed(canonical, roots)) {
          return Promise.reject(new Error(`E_SANDBOX_DENIED: write outside sandbox roots: ${canonical}`))
        }
      }
      return origPromisesOpen.apply(this, args as any)
    }
  }

  // ── Patch fs.createWriteStream (always write-intent) ─────────────────
  const origCreateWriteStream = originals.has('fs.createWriteStream')
    ? (originals.get('fs.createWriteStream') as typeof fs.createWriteStream)
    : fs.createWriteStream
  if (!originals.has('fs.createWriteStream')) originals.set('fs.createWriteStream', origCreateWriteStream)
  ;(fs as any).createWriteStream = function (this: any, ...args: any[]): any {
    const p = normalizePathArg(args[0])
    if (p !== null) {
      const canonical = canonicalizePath(p)
      if (!isWriteAllowed(canonical, roots)) {
        throw new Error(`E_SANDBOX_DENIED: write outside sandbox roots: ${canonical}`)
      }
    }
    return origCreateWriteStream.apply(this, args as any)
  }

  installed = true
  return true
}

/**
 * Uninstall fs write-path jail and restore all original fs functions.
 */
export function uninstallFsJail(): void {
  if (!installed) return

  // Restore fs functions
  for (const [name] of FS_WRITE_FUNCTIONS) {
    const key = `fs.${name}`
    const original = originals.get(key)
    if (original !== undefined) {
      ;(fs as any)[name] = original
    }
  }
  // Restore special fs functions
  for (const key of ['fs.open', 'fs.openSync', 'fs.createWriteStream']) {
    const original = originals.get(key)
    if (original !== undefined) {
      const name = key.slice(3) // strip 'fs.' prefix
      ;(fs as any)[name] = original
    }
  }

  // Restore fs.promises functions
  const fsp = fs.promises as Record<string, unknown>
  for (const [name] of FS_PROMISES_WRITE_FUNCTIONS) {
    const key = `fs.promises.${name}`
    const original = originals.get(key)
    if (original !== undefined) {
      fsp[name] = original
    }
  }
  // Restore fs.promises.open
  const origPromisesOpen = originals.get('fs.promises.open')
  if (origPromisesOpen !== undefined) {
    fsp.open = origPromisesOpen
  }

  originals.clear()
  workspaceRoots = []
  activeEscalation = null
  installed = false
}

/** Returns whether the fs jail is currently installed. */
export function isFsJailInstalled(): boolean {
  return installed
}

/**
 * Set (or clear) the temporary escalation for one bash exec.
 *
 * ponytail: this relaxes ONLY the worker-process fs jail (write/edit tools and
 * other in-worker fs calls). The bash CHILD process is confined by the OS
 * restricted token, not fsJail — so a danger-full-access escalation cannot
 * relax the child's token writes. Token-level escalation is out of scope here.
 */
export function setActiveEscalation(esc: ActiveEscalation | null): void {
  activeEscalation = esc
}

/** True when a non-null escalation is set and its expiry is still in the future. */
export function isActiveEscalation(): boolean {
  return activeEscalation !== null && activeEscalation.expiresAt > Date.now()
}
