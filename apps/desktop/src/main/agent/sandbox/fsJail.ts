/**
 * fsJail — worker-side filesystem write-path jail.
 *
 * Installs BEFORE the pi agent session initializes. Patches Node's `fs`
 * and `fs.promises` write-family functions so writes outside a whitelist
 * of workspace-write roots throw an `E_SANDBOX_DENIED`-shaped error.
 *
 * Targets are canonicalized via realpathSync.native before containment so
 * a symlink inside a root pointing outside is denied. Containment then runs
 * a lexical prefix fast path (case-insensitive on win32/darwin; NFC-normalised
 * on darwin) with a dev/ino ancestor-walk fallback to catch a symlink ancestor
 * swapped between canonicalize-time and write-time. Reads are NOT locked.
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

/**
 * Canonicalize a target path, neutralizing symlinks.
 * Exists → realpathSync.native(target). Not exists → realpath the deepest
 * existing ancestor, then re-append the non-existent remainder.
 */
export function canonicalizePath(target: string): string {
  const resolved = path.resolve(target)
  let probe = resolved
  let missing: string[] = []
  let hops = 0
  for (;;) {
    try {
      const real = fs.realpathSync.native(probe)
      if (missing.length === 0) return real
      return path.join(real, ...missing.reverse())
    } catch {
      // Dangling symlink: realpath fails (ENOENT/ELOOP) but lstat sees a link.
      // Follow it manually so a dangling link to a protected/outside target
      // canonicalizes to that target and is denied, instead of stopping at
      // the link location inside the jail.
      let isLink = false
      try {
        isLink = fs.lstatSync(probe).isSymbolicLink()
      } catch {
        isLink = false
      }
      if (isLink) {
        hops++
        if (hops > 40) {
          throw new Error('E_SANDBOX_DENIED: symlink loop detected: ' + target)
        }
        let linkTarget = ''
        try {
          linkTarget = fs.readlinkSync(probe)
        } catch {
          linkTarget = ''
        }
        if (linkTarget) {
          const resolvedLink = path.resolve(path.dirname(probe), linkTarget)
          probe =
            missing.length === 0
              ? resolvedLink
              : path.join(resolvedLink, ...[...missing].reverse())
          missing = []
          continue
        }
      }
      const parent = path.dirname(probe)
      if (parent === probe) return resolved
      missing.push(path.basename(probe))
      probe = parent
    }
  }
}

/**
 * Filesystem case sensitivity for the platform's DEFAULT volume layout.
 *
 * - win32 (NTFS): case-insensitive, case-preserving.
 * - darwin: the default APFS/HFS+ volume is case-INsensitive and
 *   case-preserving (a case-SENSITIVE APFS volume is an opt-in format). So the
 *   old `platform !== 'win32'` spelling was wrong on macOS.
 * - linux: case-sensitive.
 *
 * Exported so the plain-node selfcheck can assert the darwin branch on any host.
 * The dev/ino ancestor walk below stays the source of truth regardless.
 */
export function isCaseInsensitiveFS(platform: string = process.platform): boolean {
  return platform === 'win32' || platform === 'darwin'
}

/**
 * Fold a path for lexical comparison on a case-insensitive volume.
 *
 * macOS stores filenames decomposed (NFD-ish) while callers may pass NFC, so a
 * raw `toLowerCase()` still mis-matches `é` (U+00E9) against `e` + U+0301. We
 * normalise to NFC before case-folding so both spellings compare equal. This
 * only affects the lexical FAST PATH; the dev/ino walk resolves the real path.
 */
function foldForCompare(p: string): string {
  return p.normalize('NFC').toLowerCase()
}

/**
 * Containment check: is `candidate` (canonicalized) inside `root` (canonicalized)?
 *
 * 1) Lexical prefix fast path on normalized absolute paths. Comparison is
 *    case-insensitive on win32 AND darwin (both default case-insensitive
 *    volumes); on darwin the comparison is also NFC-normalised (see
 *    foldForCompare).
 * 2) Fallback: walk the candidate's existing ancestors (deepest existing
 *    ancestor first, then parents), statSync each, and compare dev+ino
 *    against the root's statSync dev+ino — equal → inside. The statSync
 *    re-checks the resolved location at write time, catching a symlink
 *    ancestor swapped between canonicalize-time and write-time.
 */
export function isPathUnderSafe(candidate: string, root: string): boolean {
  const normalizedCandidate = path.resolve(candidate)
  const normalizedRoot = path.resolve(root)
  const caseInsensitive = isCaseInsensitiveFS()

  // 1) Lexical prefix fast path
  if (!caseInsensitive) {
    if (normalizedCandidate === normalizedRoot) return true
    if (normalizedCandidate.startsWith(normalizedRoot + path.sep)) return true
  } else {
    const candidateFold = foldForCompare(normalizedCandidate)
    const rootFold = foldForCompare(normalizedRoot)
    if (candidateFold === rootFold) return true
    if (candidateFold.startsWith(rootFold + path.sep)) return true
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

// ── Protected host paths (deny even when inside a writable root) ──────────────

const PROTECTED_RELATIVE_FILES = [
  'settings.json',
  'bots.json',
  // Bot registry's real on-disk location (#248).
  path.join('bots', 'bots.json'),
  path.join('agent', 'credentials.enc'),
  path.join('agent', 'auth.json'),
  path.join('agent', 'models.json'),
  path.join('agent', 'mcp.json'),
  path.join('agent', 'custom-models.json'),
] as const

function isSameOrSiblingFile(canonical: string, protectedFile: string): boolean {
  const c = foldForCompare(canonical)
  const b = foldForCompare(protectedFile)
  // The file itself plus atomic-write / backup siblings: foo.tmp-*, foo.bak,
  // foo.corrupt.<ts>, foo.<pid>.tmp, etc.
  return c === b || c.startsWith(b + '.')
}

function isSameOrDescendant(canonical: string, root: string): boolean {
  const c = foldForCompare(canonical)
  const r = foldForCompare(root)
  if (c === r) return true
  return c.startsWith(r + path.sep)
}

/**
 * Build the protected-host-path predicate for a canonicalized dataRoot.
 * Checked BEFORE the writable-root whitelist (deny wins). `agent/` itself stays
 * writable (PI_CODING_AGENT_DIR / skills/custom / plugins data), but host-owned
 * config, credentials, and pack code must never be writable by the worker.
 */
function buildProtectedWritePolicy(dataRootCanonical: string): (canonical: string) => boolean {
  const protectedFiles = PROTECTED_RELATIVE_FILES.map((rel) => path.join(dataRootCanonical, rel))
  const pluginsRoot = path.join(dataRootCanonical, 'agent', 'plugins')
  const botsRoot = path.join(dataRootCanonical, 'bots')
  return (canonical: string): boolean => {
    for (const f of protectedFiles) {
      if (isSameOrSiblingFile(canonical, f)) return true
    }
    if (isSameOrDescendant(canonical, botsRoot)) {
      const prefix = foldForCompare(botsRoot) + path.sep
      const folded = foldForCompare(canonical)
      if (folded.startsWith(prefix)) {
        const parts = folded.slice(prefix.length).split(path.sep)
        if (
          parts.length === 2 &&
          isSameOrSiblingFile(canonical, path.join(botsRoot, parts[0], 'credentials.enc'))
        ) {
          return true
        }
      }
    }
    if (isSameOrDescendant(canonical, pluginsRoot)) {
      if (foldForCompare(canonical) === foldForCompare(pluginsRoot)) return true
      const prefix = foldForCompare(pluginsRoot) + path.sep
      const folded = foldForCompare(canonical)
      if (!folded.startsWith(prefix)) return true
      const rest = folded.slice(prefix.length)
      const parts = rest.split(path.sep)
      // Only <slug>/data (and descendants) stays writable; disabled.json,
      // foo/plugin.json, foo/config.json, foo/backend.js, etc. are denied.
      if (parts.length >= 2 && parts[1] === 'data') return false
      return true
    }
    return false
  }
}

/** Strict ancestors of protected host files — destructive ops on these must be denied. */
function buildProtectedAncestorPolicy(dataRootCanonical: string): (canonical: string) => boolean {
  const ancestors = [
    dataRootCanonical,
    path.join(dataRootCanonical, 'agent'),
    path.join(dataRootCanonical, 'bots'),
    path.join(dataRootCanonical, 'agent', 'plugins'),
  ]
  const pluginsRoot = path.join(dataRootCanonical, 'agent', 'plugins')
  const botsRoot = path.join(dataRootCanonical, 'bots')
  return (canonical: string): boolean => {
    const c = foldForCompare(canonical)
    for (const a of ancestors) {
      if (c === foldForCompare(a)) return true
    }
    const prefix = foldForCompare(pluginsRoot) + path.sep
    if (c.startsWith(prefix)) {
      const rest = c.slice(prefix.length)
      if (rest && !rest.includes(path.sep)) return true // <slug> itself
    }
    const botsPrefix = foldForCompare(botsRoot) + path.sep
    if (c.startsWith(botsPrefix)) {
      const rest = c.slice(botsPrefix.length)
      if (rest && !rest.includes(path.sep)) return true // <botId> itself
    }
    return false
  }
}

/** Exported predicate: is this a strict ancestor of protected host paths? */
export function isProtectedAncestorPath(canonicalTarget: string, dataRoot: string): boolean {
  if (!dataRoot) return false
  const canonicalRoot = canonicalizePath(dataRoot)
  const canonical = canonicalizePath(canonicalTarget)
  return buildProtectedAncestorPolicy(canonicalRoot)(canonical)
}

/** Exported predicate for selfchecks: is this write denied despite lying under a root? */
export function isProtectedWritePath(canonicalTarget: string, dataRoot: string): boolean {
  if (!dataRoot) return false
  const canonicalRoot = canonicalizePath(dataRoot)
  const canonical = canonicalizePath(canonicalTarget)
  return buildProtectedWritePolicy(canonicalRoot)(canonical)
}

/** Write-allow decision for a canonicalized target: protected-host deny wins over roots. */
function isWriteAllowed(
  canonical: string,
  roots: string[],
  isProtected?: (canonical: string) => boolean,
): boolean {
  if (isProtected && isProtected(canonical)) return false
  return isInsideAny(canonical, roots)
}

const DESTRUCTIVE_METHODS = new Set([
  'rm', 'rmSync', 'rmdir', 'rmdirSync', 'unlink', 'unlinkSync', 'rename', 'renameSync',
  'chmod', 'chmodSync', 'chown', 'chownSync', 'lchown', 'lchownSync',
  'utimes', 'utimesSync', 'lutimes', 'lutimesSync',
])

function checkWriteAllowed(
  args: unknown[],
  pathIndices: number[],
  roots: string[],
  isProtected?: (canonical: string) => boolean,
  isProtectedAncestor?: (canonical: string) => boolean,
  isDestructive = false,
): void {
  for (const idx of pathIndices) {
    const normalized = normalizePathArg(args[idx])
    if (normalized === null) continue // fd or unknown — pass through
    const canonical = canonicalizePath(normalized)
    if (isDestructive && isProtectedAncestor && isProtectedAncestor(canonical)) {
      throw new Error(`E_SANDBOX_DENIED: write outside sandbox roots: ${canonical}`)
    }
    if (!isWriteAllowed(canonical, roots, isProtected)) {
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
  ['rmdirSync', [0]],
  ['utimes', [0]],
  ['utimesSync', [0]],
  ['lutimes', [0]],
  ['lutimesSync', [0]],
  ['link', [0, 1]],
  ['linkSync', [0, 1]],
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
  ['utimes', [0]],
  ['lutimes', [0]],
  ['link', [0, 1]],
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
export function installFsJail(
  whitelistRoots: string[],
  opts: { dataRoot?: string } = {},
): boolean {
  if (installed) return false

  const roots = whitelistRoots.map((r) => canonicalizePath(r))
  const dataRoot = opts.dataRoot ?? process.env['FATIAO_DATA_ROOT']
  const dataCanonical = dataRoot ? canonicalizePath(dataRoot) : undefined
  const isProtected = dataCanonical
    ? buildProtectedWritePolicy(dataCanonical)
    : undefined
  const isProtectedAncestor = dataCanonical
    ? buildProtectedAncestorPolicy(dataCanonical)
    : undefined

  // ── Patch fs sync + callback functions ──────────────────────────────
  for (const [name, pathIndices] of FS_WRITE_FUNCTIONS) {
    if (typeof (fs as any)[name] !== 'function') continue // defensive
    const key = `fs.${name}`
    if (!originals.has(key)) {
      originals.set(key, (fs as any)[name])
    }
    const original = originals.get(key) as (...args: any[]) => any
    ;(fs as any)[name] = function (this: any, ...args: any[]): any {
      checkWriteAllowed(args, pathIndices, roots, isProtected, isProtectedAncestor, DESTRUCTIVE_METHODS.has(name))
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
      checkWriteAllowed(args, pathIndices, roots, isProtected, isProtectedAncestor, DESTRUCTIVE_METHODS.has(name))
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
      if (!isWriteAllowed(canonical, roots, isProtected)) {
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
      if (!isWriteAllowed(canonical, roots, isProtected)) {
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
        if (!isWriteAllowed(canonical, roots, isProtected)) {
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
      if (!isWriteAllowed(canonical, roots, isProtected)) {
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
  installed = false
}

/** Returns whether the fs jail is currently installed. */
export function isFsJailInstalled(): boolean {
  return installed
}
