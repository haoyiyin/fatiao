// pluginAssets.ts — jailed asset read + cache read/write for plugin UIs.
//
// Pure node (fs/path only, no electron). Plugin UIs reach this through a
// capability-gated IPC boundary; this module enforces the jail so a revoked
// or misbehaving UI cannot read outside its own plugin dir or cache dir.

import { join, isAbsolute, basename, sep } from 'path'
import {
  statSync,
  lstatSync,
  realpathSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
  mkdirSync,
  readdirSync,
  type Stats,
} from 'fs'
import {
  resolveUnder,
  isSafeSlug,
  listPlugins,
  pluginsRoot,
  isPluginEnabledForAnyBot,
} from '../pluginsStore'

export const PLUGIN_ASSET_MAX_READ_BYTES = 64 * 1024 * 1024
// cap 只限缓存体积（在线下载的模型权重），插件包本体不占此限。
export const PLUGIN_CACHE_CAP_BYTES = 1024 * 1024 * 1024

export type PluginAssetErrorCode =
  | 'E_PLUGIN_ASSET_NOT_FOUND'
  | 'E_PLUGIN_ASSET_DENIED'
  | 'E_PLUGIN_ASSET_BAD_NAME'
  | 'E_PLUGIN_ASSET_TOO_LARGE'

export type FatiaoError = Error & { fatiaoCode?: string }

function fail(code: PluginAssetErrorCode, message: string): never {
  const e = new Error(message) as FatiaoError
  e.fatiaoCode = code
  throw e
}

export function pluginsCacheRoot(dataRoot: string): string {
  return join(dataRoot, 'agent', 'plugins-cache')
}

function assertEnabledPlugin(dataRoot: string, slug: string): void {
  const exists = isSafeSlug(slug) && listPlugins(dataRoot).some((p) => p.slug === slug)
  if (!exists || !isPluginEnabledForAnyBot(dataRoot, slug)) {
    throw fail('E_PLUGIN_ASSET_DENIED', `plugin not enabled: ${slug}`)
  }
}

// Split a client-supplied relPath into jail-safe segments. Rejects absolute
// paths and any `.`/`..`/empty segments before resolveUnder sees them.
function splitJailPath(relPath: string): string[] {
  if (relPath === '' || isAbsolute(relPath)) {
    throw fail('E_PLUGIN_ASSET_DENIED', `bad asset path: ${relPath}`)
  }
  const parts = relPath.split(/[/\\]/)
  for (const p of parts) {
    if (p === '') throw fail('E_PLUGIN_ASSET_DENIED', `empty path segment in: ${relPath}`)
    if (p === '.' || p === '..') throw fail('E_PLUGIN_ASSET_DENIED', `disallowed segment: ${p}`)
    if (isAbsolute(p)) throw fail('E_PLUGIN_ASSET_DENIED', `absolute segment: ${p}`)
  }
  return parts
}

export function readPluginAsset(
  dataRoot: string,
  slug: string,
  relPath: string,
): Uint8Array {
  assertEnabledPlugin(dataRoot, slug)
  const pluginDir = resolveUnder(pluginsRoot(dataRoot), slug)

  let abs: string
  try {
    abs = resolveUnder(pluginDir, ...splitJailPath(relPath))
  } catch (e) {
    if (e instanceof Error && (e as FatiaoError).fatiaoCode) throw e
    throw fail('E_PLUGIN_ASSET_DENIED', `asset path denied: ${relPath}`)
  }

  let st: Stats
  try {
    st = statSync(abs)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'ENOENT') throw fail('E_PLUGIN_ASSET_NOT_FOUND', `asset not found: ${relPath}`)
    throw fail('E_PLUGIN_ASSET_DENIED', `asset access denied: ${relPath}`)
  }

  if (!st.isFile()) throw fail('E_PLUGIN_ASSET_DENIED', `asset is not a file: ${relPath}`)
  // Canonical check: resolveUnder only rejects a symlink on the FINAL
  // component; a symlinked intermediate dir inside the plugin dir would
  // otherwise escape. Compare resolved real paths.
  try {
    const real = realpathSync(abs)
    if (!real.startsWith(realpathSync(pluginDir) + sep)) {
      throw fail('E_PLUGIN_ASSET_DENIED', `asset path denied: ${relPath}`)
    }
  } catch (e) {
    if (e instanceof Error && (e as FatiaoError).fatiaoCode) throw e
    throw fail('E_PLUGIN_ASSET_DENIED', `asset path denied: ${relPath}`)
  }
  if (st.size > PLUGIN_ASSET_MAX_READ_BYTES) {
    throw fail('E_PLUGIN_ASSET_TOO_LARGE', `asset too large: ${relPath}`)
  }
  return readFileSync(abs)
}

// Validate a cache entry name. Throws BAD_NAME on any violation.
export function safeCacheName(name: string): void {
  if (typeof name !== 'string' || name.length === 0 || name.length > 255) {
    throw fail('E_PLUGIN_ASSET_BAD_NAME', `bad cache name: ${JSON.stringify(name)}`)
  }
  if (name === '.' || name === '..') {
    throw fail('E_PLUGIN_ASSET_BAD_NAME', `bad cache name: ${name}`)
  }
  if (name !== basename(name)) {
    throw fail('E_PLUGIN_ASSET_BAD_NAME', `bad cache name: ${name}`)
  }
  if (name.includes('/') || name.includes('\\') || name.includes('\0')) {
    throw fail('E_PLUGIN_ASSET_BAD_NAME', `bad cache name: ${name}`)
  }
}

export function writePluginCache(
  dataRoot: string,
  slug: string,
  name: string,
  bytes: Uint8Array,
  opts?: { cap?: number },
): void {
  assertEnabledPlugin(dataRoot, slug)
  safeCacheName(name)
  // ponytail: opts.cap is a TEST SEAM only — not a config surface. Production
  // always uses PLUGIN_CACHE_CAP_BYTES; the override exists solely so tests
  // can exercise the cap without writing 512MB.
  const cap = opts?.cap ?? PLUGIN_CACHE_CAP_BYTES

  const dir = join(pluginsCacheRoot(dataRoot), slug)
  mkdirSync(dir, { recursive: true })
  const target = join(dir, basename(name))

  // Reject pre-planted symlinks at the cache file itself (name has no
  // separators, so only the final component can be a link).
  try {
    if (lstatSync(target).isSymbolicLink()) {
      throw fail('E_PLUGIN_ASSET_DENIED', `cache target denied: ${name}`)
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      // absent — fine, will be created below
    } else if (e instanceof Error && (e as FatiaoError).fatiaoCode) {
      throw e
    } else {
      throw fail('E_PLUGIN_ASSET_DENIED', `cache target denied: ${name}`)
    }
  }

  let oldSize = 0
  try {
    const st = statSync(target)
    oldSize = st.isFile() ? st.size : 0
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw fail('E_PLUGIN_ASSET_DENIED', `cache target denied: ${name}`)
    }
  }

  const delta = bytes.length - oldSize
  let total = 0
  try {
    for (const ent of readdirSync(dir)) {
      try {
        const st = statSync(join(dir, ent))
        if (st.isFile()) total += st.size
      } catch {
        // skip unstatable entry
      }
    }
  } catch {
    // skip dir read
  }

  if (total + delta > cap) {
    throw fail('E_PLUGIN_ASSET_TOO_LARGE', `cache cap exceeded: ${name}`)
  }
  writeFileSync(target, bytes)
}

export function readPluginCache(
  dataRoot: string,
  slug: string,
  name: string,
): Uint8Array {
  assertEnabledPlugin(dataRoot, slug)
  safeCacheName(name)

  let root: string
  try {
    root = resolveUnder(pluginsCacheRoot(dataRoot), slug)
  } catch {
    throw fail('E_PLUGIN_ASSET_DENIED', `cache dir denied: ${slug}`)
  }
  const target = join(root, basename(name))
  try {
    const lst = lstatSync(target)
    if (lst.isSymbolicLink()) {
      throw fail('E_PLUGIN_ASSET_DENIED', `cache access denied: ${name}`)
    }
    if (lst.size > PLUGIN_ASSET_MAX_READ_BYTES) {
      throw fail('E_PLUGIN_ASSET_TOO_LARGE', `cache entry too large: ${name}`)
    }
    return readFileSync(target)
  } catch (e) {
    if (e instanceof Error && (e as FatiaoError).fatiaoCode) throw e
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'ENOENT') throw fail('E_PLUGIN_ASSET_NOT_FOUND', `cache not found: ${name}`)
    throw fail('E_PLUGIN_ASSET_DENIED', `cache access denied: ${name}`)
  }
}

// Remove a cached file (and any chunked parts) for an enabled plugin.
// Idempotent: missing files are skipped, never thrown. Symlinks at any
// candidate path are rejected (DENIED) so a planted link cannot escape the
// cache dir. Returns the count removed and bytes freed.
//
// ponytail: chunked-model convention — a companion `name.meta` file holds
// {"n":k}; the data lives in `name` plus `name.p0`..`name.p(k-1)`. Single-file
// caches have no meta, so candidates collapse to [name]. Upgrade path: move
// the part-count authority into a shared writer/reader helper if a second
// cache writer (besides the voice-model downloader) needs the same layout.
export function deletePluginCache(
  dataRoot: string,
  slug: string,
  name: string,
): { removed: number; freedBytes: number } {
  assertEnabledPlugin(dataRoot, slug)
  safeCacheName(name)

  const dir = join(pluginsCacheRoot(dataRoot), slug)
  const target = join(dir, basename(name))

  let candidates = [name]
  // writePluginCache commits the meta JSON AT `name` itself (commit marker).
  // If `name` parses as a chunked meta, also delete the parts.
  try {
    const metaLst = lstatSync(target)
    if (metaLst.isSymbolicLink()) {
      throw fail('E_PLUGIN_ASSET_DENIED', `cache target denied: ${name}`)
    }
    if (metaLst.size > 0 && metaLst.size <= 1024) {
      const parsed = JSON.parse(readFileSync(target, 'utf8')) as unknown
      if (
        parsed !== null &&
        typeof parsed === 'object' &&
        typeof (parsed as { n?: unknown }).n === 'number' &&
        Number.isInteger((parsed as { n: number }).n) &&
        (parsed as { n: number }).n >= 1
      ) {
        const n = (parsed as { n: number }).n
        if (n > 4096) {
          throw fail('E_PLUGIN_ASSET_DENIED', 'cache meta n out of range')
        }
        candidates = [name, ...Array.from({ length: n }, (_, i) => `${name}.p${i}`)]
      }
    }
  } catch {
    // no meta or unreadable → single-file cache, candidates stays [name]
  }

  let removed = 0
  let freedBytes = 0
  for (const cand of candidates) {
    const candPath = join(dir, basename(cand))
    let lst: Stats
    try {
      lst = lstatSync(candPath)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw fail('E_PLUGIN_ASSET_DENIED', `cache target denied: ${cand}`)
    }
    if (lst.isSymbolicLink()) {
      throw fail('E_PLUGIN_ASSET_DENIED', `cache target denied: ${cand}`)
    }
    try {
      const st = statSync(candPath)
      if (st.isFile()) freedBytes += st.size
    } catch {
      // unstatable — still attempt unlink below
    }
    try {
      unlinkSync(candPath)
      removed++
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw fail('E_PLUGIN_ASSET_DENIED', `cache delete failed: ${cand}`)
      }
    }
  }

  return { removed, freedBytes }
}
