/**
 * fsJail — worker-side filesystem write-path jail.
 *
 * Installs BEFORE the pi agent session initializes. Patches Node's `fs`
 * and `fs.promises` write-family functions so writes outside a whitelist
 * of roots throw `E_ACCESS_DENIED`.
 *
 * Reads are NOT locked (v1).
 *
 * ponytail: symlink/rename race residuals — path.resolve does NOT follow
 * symlinks, so a crafted symlink inside the whitelist could point outside.
 * Phase S will audit and add realpath resolution.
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

function isInsideAny(target: string, roots: string[]): boolean {
  const normalized = path.resolve(target)
  for (const root of roots) {
    const normalizedRoot = path.resolve(root)
    if (process.platform === 'win32') {
      // Exact match against root directory itself
      if (normalized.toLowerCase() === normalizedRoot.toLowerCase()) return true
      // Inside root: target starts with root + path separator
      if (normalized.toLowerCase().startsWith(normalizedRoot.toLowerCase() + path.sep)) return true
    } else {
      if (normalized === normalizedRoot) return true
      if (normalized.startsWith(normalizedRoot + path.sep)) return true
    }
  }
  return false
}

function checkWriteAllowed(args: unknown[], pathIndices: number[], roots: string[]): void {
  for (const idx of pathIndices) {
    const normalized = normalizePathArg(args[idx])
    if (normalized === null) continue // fd or unknown — pass through
    if (!isInsideAny(normalized, roots)) {
      throw new Error(`E_ACCESS_DENIED: write outside sandbox roots: ${normalized}`)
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
  ['symlink', [0, 1]],
  ['symlinkSync', [0, 1]],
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
  ['symlink', [0, 1]],
]

// ── Public API ─────────────────────────────────────────────────────────────────

/**
 * Install fs write-path jail.
 *
 * Patches `fs` sync/callback and `fs.promises` write-family functions so
 * any write targeting a path outside `whitelistRoots` throws `E_ACCESS_DENIED`.
 *
 * Idempotent — returns `true` on first install, `false` if already installed.
 */
export function installFsJail(whitelistRoots: string[]): boolean {
  if (installed) return false

  const roots = whitelistRoots.map((r) => path.resolve(r))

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
      if (!isInsideAny(p, roots)) {
        const cb = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : null
        const err = new Error(`E_ACCESS_DENIED: write outside sandbox roots: ${p}`)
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
      if (!isInsideAny(p, roots)) {
        throw new Error(`E_ACCESS_DENIED: write outside sandbox roots: ${p}`)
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
        if (!isInsideAny(p, roots)) {
          return Promise.reject(new Error(`E_ACCESS_DENIED: write outside sandbox roots: ${p}`))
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
    if (p !== null && !isInsideAny(p, roots)) {
      throw new Error(`E_ACCESS_DENIED: write outside sandbox roots: ${p}`)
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
  installed = false
}

/** Returns whether the fs jail is currently installed. */
export function isFsJailInstalled(): boolean {
  return installed
}
