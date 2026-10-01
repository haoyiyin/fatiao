import { existsSync, mkdirSync, copyFileSync, readFileSync, readdirSync, lstatSync, renameSync, rmdirSync } from 'fs'
import { join, resolve, dirname } from 'path'
import { fileURLToPath } from 'node:url'
import { pluginsRoot } from './pluginsStore'
import { validateClientJs } from './validateClientJs'
import {
  PACK_AGENT_EXTENSION_FILE,
  PACK_LEGACY_PI_EXTENSION_FILE,
} from './pluginHost/packPiExtensions'

function isPluginBundleRoot(p: string): boolean {
  try {
    const ents = readdirSync(p, { withFileTypes: true })
    // plugin.json is the load SoR; a bundled plugin dir is one that has plugin.json.
    return ents.some((e) => e.isDirectory() && existsSync(join(p, e.name, 'plugin.json')))
  } catch {
    return false
  }
}

function findPluginSeedRoot(): string | null {
  const candidates: string[] = []
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { app } = require('electron') as typeof import('electron')
    if (app?.isPackaged && typeof process.resourcesPath === 'string') {
      candidates.push(join(process.resourcesPath, 'plugins'))
    }
    if (typeof app?.getAppPath === 'function') {
      const appPath = app.getAppPath()
      candidates.push(join(appPath, 'resources', 'plugins'))
      candidates.push(join(appPath, '..', 'resources', 'plugins'))
      candidates.push(join(appPath, '..', '..', 'resources', 'plugins'))
    }
  } catch {
    // electron not available
  }
  if (typeof process.cwd === 'function') {
    const cwd = process.cwd()
    candidates.push(join(cwd, 'resources', 'plugins'))
    candidates.push(join(cwd, 'apps', 'desktop', 'resources', 'plugins'))
  }
  let selfDir: string | null = null
  try {
    selfDir = dirname(fileURLToPath(import.meta.url))
  } catch {
    selfDir = null
  }
  for (const base of [process.cwd(), selfDir ?? null].filter((x): x is string => !!x)) {
    let cur = resolve(base)
    for (let i = 0; i < 12; i++) {
      candidates.push(join(cur, 'resources', 'plugins'))
      candidates.push(join(cur, '..', 'resources', 'plugins'))
      const parent = resolve(cur, '..')
      if (parent === cur) break
      cur = parent
    }
  }
  for (const raw of candidates) {
    const p = resolve(raw)
    if (isPluginBundleRoot(p)) return p
  }
  return null
}

function listBundledSlugsAt(seedRoot: string): string[] {
  try {
    return readdirSync(seedRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && existsSync(join(seedRoot, e.name, 'plugin.json')))
      .map((e) => e.name)
  } catch {
    return []
  }
}

/**
 * Lists all bundled seed package slugs (factory fatiao-* plus locale-*
 * language-pack dirs) by probing the seed root. Returns [] when no seed root
 * is found or it cannot be read — a definite empty, not a failure.
 */
export function listBundledSlugs(): string[] {
  const seedRoot = findPluginSeedRoot()
  if (!seedRoot) return []
  return listBundledSlugsAt(seedRoot)
}

/**
 * Recursive copy of a seed pack into a fresh dataRoot. Exported for the
 * selfcheck — it is the only writer that turns shipped bytes into a user's
 * plugin tree.
 *
 * Skips (never copy these into a user's dataRoot): pack-root `config.json`
 * (user config), symlinks, and Python bytecode caches (they carry absolute
 * paths and are rebuilt on demand).
 */
export function copyTreeFiltered(srcRoot: string, destRoot: string): void {
  const stack: string[] = ['']
  while (stack.length > 0) {
    const rel = stack.pop()!
    const srcDir = rel ? join(srcRoot, rel) : srcRoot
    let ents: import('fs').Dirent[]
    try {
      ents = readdirSync(srcDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const ent of ents) {
      const childRel = rel ? join(rel, ent.name) : ent.name
      const srcPath = join(srcRoot, childRel)
      const destPath = join(destRoot, childRel)
      // Never overwrite the user's config.json — pack ROOT only. A nested
      // config.json is a pack ASSET, not user config: e.g.
      // voice-input/models/base/config.json is the Whisper model config
      // transformers.js loads first (dropping it made the plugin fall back to
      // downloading the model instead of using the bundled one).
      if (childRel === 'config.json') continue
      if (ent.isSymbolicLink()) continue
      // Python bytecode is a build artifact of whatever machine produced the
      // pack: absolute paths inside, and stale .pyc next to a newer .py is a
      // known import hazard. Regenerated on first run wherever it is needed.
      if (ent.isDirectory() && ent.name === '__pycache__') continue
      if (ent.isFile() && ent.name.endsWith('.pyc')) continue
      if (ent.isDirectory()) {
        mkdirSync(destPath, { recursive: true })
        stack.push(childRel)
      } else if (ent.isFile()) {
        // Validate client.js before copy
        if (childRel === 'ui/client.js' || childRel.endsWith('/ui/client.js')) {
          try {
            validateClientJs(readFileSync(srcPath, 'utf-8'))
          } catch (e) {
            console.warn('[seedPlugins] skip invalid client.js for', srcRoot, e)
            continue
          }
        }
        mkdirSync(dirname(destPath), { recursive: true })
        copyFileSync(srcPath, destPath)
      }
    }
  }
}

/** 方案 A — 首次安装才 seed；已存在的插件目录是用户资产，永不覆盖；墓碑照旧。 */
/**
 * Legacy store layout → pack-owned data dir (2026-09-23).
 *
 * Memory and self-improvement state used to live at agent/memory, agent/harness
 * and agent/evolution — siblings of agent/plugins, so a user browsing the data
 * root saw folders that matched no installed pack. Each pack now owns
 * <dataRoot>/agent/plugins/<slug>/data, which the workshop import preserves
 * across updates (restoreParkedPluginState) and excludes from the content hash.
 *
 * This table is a ONE-TIME layout mapping for the packs that existed when the
 * store moved; it is not a capability gate and not runtime routing. A pack with
 * no entry has nothing to migrate (no-op). The move itself is `mergeMoveInto`.
 */
const LEGACY_PACK_STORES: Readonly<
  Record<string, ReadonlyArray<{ from: string; to: readonly string[] }>>
> = {
  memory: [{ from: 'memory', to: [] }],
  evolution: [
    { from: 'harness', to: ['harness'] },
    { from: 'evolution', to: ['evolution'] },
  ],
}

/** Rename seam for the selfcheck (simulates a Windows EBUSY child on any OS). */
export type MigrateRename = (from: string, to: string) => void

function isDirectoryAbs(p: string): boolean {
  try {
    return lstatSync(p).isDirectory()
  } catch {
    return false
  }
}

/** `<dst>.pre-migration`, nudged with `-2`, `-3`, … until free. */
function uniqueAsidePath(dst: string): string {
  const base = `${dst}.pre-migration`
  if (!existsSync(base)) return base
  let n = 2
  while (existsSync(`${base}-${n}`)) n++
  return `${base}-${n}`
}

/**
 * Merge-moves a legacy store into the pack's data dir. The rule:
 *   * destination missing        → move it across (rename)
 *   * both are directories       → recurse (merge; destination wins per name)
 *   * any other name collision   → keep BOTH: the legacy entry moves aside as
 *                                  `<name>.pre-migration[-N]`
 * No legacy data is ever deleted. Each child move is wrapped individually, so
 * one locked child (Windows EBUSY) never aborts the others; the leftover is
 * retried the next time the slug is loaded (idempotent, crash-safe partial).
 */
function mergeMoveInto(from: string, to: string, rename: MigrateRename): void {
  try {
    if (!existsSync(from)) return
    mkdirSync(to, { recursive: true })
  } catch {
    return
  }
  let ents: import('fs').Dirent[] = []
  try {
    ents = readdirSync(from, { withFileTypes: true })
  } catch {
    return
  }
  for (const ent of ents) {
    const src = join(from, ent.name)
    const dst = join(to, ent.name)
    try {
      if (!existsSync(dst)) {
        rename(src, dst)
        continue
      }
      if (isDirectoryAbs(src) && isDirectoryAbs(dst)) {
        mergeMoveInto(src, dst, rename)
        continue
      }
      const aside = uniqueAsidePath(dst)
      console.warn(`[seedPlugins] kept legacy ${src} as ${aside}`)
      rename(src, aside)
    } catch {
      // Locked child: leave it for the next load of this slug.
    }
  }
  // Drop the husk only when every child moved out; a non-empty dir throws.
  try {
    rmdirSync(from)
  } catch {
    /* leftovers (or in use): leave the directory alone */
  }
}

/**
 * Migrate ONE pack's pre-ownership store into its own data/ dir.
 *
 * Inert until the pack has TAKEN OWNERSHIP of its store (it ships an extension
 * entry file — `extension.js`, or the legacy `extension.js` name): until the
 * new pack lands, nothing reads `api.dataDir`, and an older pack still uses the
 * legacy locations, so moving the files would look
 * like data loss. Called per slug from the pack backend load path (enable /
 * install / update / boot) — NOT only once at boot, because the pack that owns
 * the store is what makes reading `data/` possible in the first place.
 */
export function migratePackDataForSlug(
  dataRoot: string,
  slug: string,
  rename: MigrateRename = renameSync,
): void {
  const plan = LEGACY_PACK_STORES[slug]
  if (!plan) return
  const packDir = join(pluginsRoot(dataRoot), slug)
  // Ownership gate: the current entry file name wins, the legacy name still counts.
  if (
    !existsSync(join(packDir, PACK_AGENT_EXTENSION_FILE)) &&
    !existsSync(join(packDir, PACK_LEGACY_PI_EXTENSION_FILE))
  ) {
    return
  }
  for (const { from, to } of plan) {
    mergeMoveInto(join(dataRoot, 'agent', from), join(packDir, 'data', ...to), rename)
  }
}

/**
 * Boot-wide migration: per-slug for the known legacy stores (see the table
 * above). Idempotent; the per-slug form is also called from the pack backend
 * load path so an install / update / enable migrates immediately instead of
 * waiting for the next boot (the upgrader's first boot has the OLD pack on
 * disk, so this call is inert then — the sync replaces the pack and the load
 * path migrates it right away).
 */
export function migratePackDataDirs(dataRoot: string): void {
  for (const slug of Object.keys(LEGACY_PACK_STORES)) migratePackDataForSlug(dataRoot, slug)
}

export function seedBundledPlugins(dataRoot: string): void {
  const seedRoot = findPluginSeedRoot()
  if (!seedRoot) return
  const slugs = listBundledSlugsAt(seedRoot)
  // Tombstoned slugs (user-uninstalled factory packs → uninstalled.json) are
  // never re-seeded, so an uninstall survives re-runs.
  const tombPath = join(pluginsRoot(dataRoot), 'uninstalled.json')
  let tombstoned: string[] = []
  try {
    tombstoned = JSON.parse(readFileSync(tombPath, 'utf-8')) as unknown as string[]
    if (!Array.isArray(tombstoned)) tombstoned = []
  } catch {
    tombstoned = []
  }
  const tombstoneSet = new Set(tombstoned)
  for (const slug of slugs) {
    // The installer carries only the bundled set (7 locale packs + crawl4ai / knowledge /
    // cf-publish / ddgs / voice-input / computer-use / freeai — see the extraResources
    // filter in electron-builder*.yml). These three are workshop-only: not bundled AND
    // not auto-subscribed, so the user installs them from the market panel by hand.
    //   windows      — Win32 koffi family, platform-specific
    //   desktop-pet  — cosmetic; install it from the workshop when wanted
    //   tavern       — roleplay web page
    // Every other non-bundled pack is subscribe-only: a fresh install gets it from the
    // first-run auto-subscribe (workshop/autoSubscribe.ts + workshop/catalog.json).
    // In DEV the seed root is the repo tree, which holds all packs, so the loop below
    // still seeds the subscribe-only ones — the filter only applies to packaging. That
    // keeps the local workspace usable offline (memory/todo/models/web/... available).
    if (slug === 'windows' || slug === 'desktop-pet' || slug === 'tavern') continue
    if (tombstoneSet.has(slug)) continue
    const src = join(seedRoot, slug)
    const dest = join(pluginsRoot(dataRoot), slug)
    if (existsSync(join(dest, 'plugin.json'))) continue
    mkdirSync(dest, { recursive: true })
    copyTreeFiltered(src, dest)
  }
}

/** Back-compat alias — previously only slot-demo. Now seeds all bundled plugins. */
export function seedSlotDemoPlugin(dataRoot: string): void {
  seedBundledPlugins(dataRoot)
}
