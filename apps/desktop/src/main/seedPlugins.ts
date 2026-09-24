import { existsSync, mkdirSync, copyFileSync, readFileSync, readdirSync, lstatSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'fs'
import { join, resolve, dirname } from 'path'
import { fileURLToPath } from 'node:url'
import { pluginsRoot } from './pluginsStore'
import { validateClientJs } from './validateClientJs'

/**
 * Slug prefix migration (2026-09-04): all bundled plugin slugs dropped their
 * `fatiao-` prefix (fatiao-windows → windows, fatiao-knowledge → knowledge, …).
 * boot runs `migrateLegacySlugPrefixes` BEFORE `seedBundledPlugins` so existing
 * installs keep their on-disk packs, configs and pins. Safe on fresh installs
 * (nothing matches → no-op) and fully idempotent.
 */

const LEGACY_SLUG_PREFIX = 'fatiao-'

/** New (prefix-free) slug for a legacy `fatiao-<x>` slug, or null when not legacy. */
function newSlugFor(legacySlug: string): string | null {
  if (!legacySlug.startsWith(LEGACY_SLUG_PREFIX)) return null
  const next = legacySlug.slice(LEGACY_SLUG_PREFIX.length)
  // Guard against a future slug legitimately starting with 'fatiao-' again:
  // only pure prefix removals map (non-empty remainder).
  return next.length > 0 ? next : null
}

/** dotted factory ids (`fatiao.knowledge`) map via hyphen → legacy hyphen form first. */
function legacyIdToSlug(manifestId: string): string | null {
  return manifestId.replace(/\./g, '-').startsWith(LEGACY_SLUG_PREFIX)
    ? manifestId.replace(/\./g, '-')
    : null
}

function readJsonFile(path: string): unknown | null {
  try {
    return JSON.parse(readFileSync(path, 'utf-8'))
  } catch {
    return null
  }
}

/** Rewrite one JSON-array slug file (disabled.json / uninstalled.json). */
function migrateSlugArrayFile(path: string): void {
  const raw = readJsonFile(path)
  if (!Array.isArray(raw)) return
  let changed = false
  const mapped = raw.map((v) => {
    if (typeof v !== 'string') return v
    const next = newSlugFor(v)
    if (next === null) return v
    changed = true
    return next
  })
  if (changed) {
    try {
      writeFileSync(path, JSON.stringify(mapped, null, 2) + '\n', 'utf-8')
    } catch {
      // best-effort: a locked/readonly sidecar must not abort the dir renames
    }
  }
}

/** Rewrite one JSON-object keyed-by-slug file (chrome.json). */
function migrateSlugKeyedFile(path: string): void {
  const raw = readJsonFile(path)
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return
  const out: Record<string, unknown> = {}
  let changed = false
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const next = newSlugFor(key)
    if (next === null) out[key] = value
    else {
      out[next] = value
      changed = true
    }
  }
  if (changed) {
    try {
      writeFileSync(path, JSON.stringify(out, null, 2) + '\n', 'utf-8')
    } catch {
      // best-effort: see migrateSlugArrayFile
    }
  }
}

/**
 * Rewrite `items[].pluginSlug` inside a job-store JSON ({version, items} shape:
 * pluginJobs.json / automations.json). Legacy `fatiao-<x>` slugs in stored job
 * rows would fail-closed after migration (no dir with the old slug ⇒ backend
 * treats the pack as missing and silently skips firing) — remap them to the
 * bare slug in place. Corrupt/missing/foreign shapes are left untouched.
 */
function migrateJobStoreFile(path: string): void {
  const raw = readJsonFile(path)
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return
  const obj = raw as Record<string, unknown>
  if (!Array.isArray(obj.items)) return
  let changed = false
  for (const item of obj.items) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
    const row = item as Record<string, unknown>
    if (typeof row.pluginSlug !== 'string') continue
    const next = newSlugFor(row.pluginSlug)
    if (next !== null) {
      row.pluginSlug = next
      changed = true
    }
  }
  if (changed) {
    try {
      writeFileSync(path, JSON.stringify(obj, null, 2) + '\n', 'utf-8')
    } catch {
      // best-effort: see migrateSlugArrayFile
    }
  }
}

/**
 * Remap `plugin_<legacy-slug>` provider pointers inside settings.json
 * ({llmProvider, lastModel:{providerId}}) to the bare-slug form. llmConfig.ts
 * slices the id after `plugin_` and looks up the pack by slug — a stale
 * `plugin_fatiao-<x>` would resolve to no provider and silently fall back.
 * settings.json is the host settings store (dataRoot root, NOT agent/plugins);
 * a corrupt/missing file is left alone (the settings layer owns repair).
 */
function migrateSettingsProviderPointers(settingsPath: string): void {
  const raw = readJsonFile(settingsPath)
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return
  const obj = raw as Record<string, unknown>
  let changed = false
  const remapProviderId = (v: unknown): string | unknown => {
    if (typeof v !== 'string' || !v.startsWith('plugin_')) return v
    const next = newSlugFor(v.slice('plugin_'.length))
    if (next === null) return v
    return `plugin_${next}`
  }
  const before = obj.llmProvider
  obj.llmProvider = remapProviderId(obj.llmProvider)
  if (obj.llmProvider !== before) changed = true
  if (typeof obj.lastModel === 'object' && obj.lastModel !== null && !Array.isArray(obj.lastModel)) {
    const lm = obj.lastModel as Record<string, unknown>
    const beforePid = lm.providerId
    lm.providerId = remapProviderId(lm.providerId)
    if (lm.providerId !== beforePid) changed = true
  }
  if (changed) {
    try {
      writeFileSync(settingsPath, JSON.stringify(obj, null, 2) + '\n', 'utf-8')
    } catch {
      // best-effort: see migrateSlugArrayFile
    }
  }
}

/**
 * Remap `plugin:<legacy-slug>` keys in the workshop published-map
 * (agent/workshop-published.json, SoR workshopPublish.publishedMapKey) so a
 * later publish UPDATES the same Steam item instead of creating a duplicate
 * under the bare slug. workshop-subscriptions.json keys are Steam itemIds and
 * its slug values are already remapped via migrateSlugKeyedFile-like logic —
 * here we only remap the object KEYS of the published map by prefix rule.
 */
function migrateWorkshopPublishedMap(mapPath: string): void {
  const raw = readJsonFile(mapPath)
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return
  const out: Record<string, unknown> = {}
  let changed = false
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const m = /^(plugin):(.+)$/.exec(key)
    if (m) {
      const next = newSlugFor(m[2])
      if (next !== null) {
        out[`${m[1]}:${next}`] = value
        changed = true
        continue
      }
    }
    out[key] = value
  }
  if (changed) {
    try {
      writeFileSync(mapPath, JSON.stringify(out, null, 2) + '\n', 'utf-8')
    } catch {
      // best-effort: see migrateSlugArrayFile
    }
  }
}

/**
 * One-time disk migration for the slug prefix removal:
 * 1. rename `agent/plugins/fatiao-<x>/` → `agent/plugins/<x>/` (config.json and
 *    all user assets move with it); when the target already exists the legacy
 *    dir is removed and a tombstone written (parity with park→overwrite).
 * 2. rewrite each migrated pack's `plugin.json` `id` (`fatiao.<x>` / `fatiao-<x>` → `<x>`).
 * 3. remap slug keys in `disabled.json` / `uninstalled.json` / `chrome.json`,
 *    job-store `items[].pluginSlug` (pluginJobs.json / automations.json),
 *    settings.json `plugin_<slug>` provider pointers, and the workshop
 *    published-map `plugin:<slug>` keys.
 * 4. REFRESH bundle files of the migrated dir from the bundled seed pack when a
 *    seed root is found (copyTreeFiltered semantics: config.json never touched).
 *    Rationale: first-install-only seed never overwrites pack code, but a slug
 *    rename changes the pack's self-references (backend.js channel namespace,
 *    client.js locale prefixes). Stale code would register `fatiao-knowledge:*`
 *    channels / `plugin.fatiao-knowledge.*` strings against the renamed host
 *    gates and fail-closed. User-only config.json survives the refresh.
 * 5. when the target dir ALREADY exists (user installed a same-named pack),
 *    the legacy copy is removed after salvaging its config.json into the
 *    survivor, and the NEW slug is tombstoned (seed probes bare slugs —
 *    tombstoning the legacy form would not prevent resurrection).
 * Never runs for slugs whose new dir already exists (idempotent; the new-pack
 * form wins). No electron import — safe to call from bare-node selfchecks.
 */
export function migrateLegacySlugPrefixes(dataRoot: string): void {
  const root = pluginsRoot(dataRoot)
  if (!existsSync(root)) return

  // 3. sidecar slug-keyed JSONs first (before dir renames invalidate lookups)
  migrateSlugArrayFile(join(root, 'disabled.json'))
  migrateSlugArrayFile(join(root, 'uninstalled.json'))
  migrateSlugKeyedFile(join(root, 'chrome.json'))
  // Job stores live at the dataRoot level (pack backend owns them; see
  // automation/backend.js pluginJobsFilePath) — legacy pluginSlug rows would
  // fail-closed after rename (pack treated as missing ⇒ jobs silently skip).
  migrateJobStoreFile(join(dataRoot, 'pluginJobs.json'))
  migrateJobStoreFile(join(dataRoot, 'automations.json'))
  // Host settings provider pointers (plugin_<slug>) + workshop publish map
  // (plugin:<slug> keys) so an existing default model / publish mapping
  // survives the rename instead of resolving to a nonexistent provider.
  migrateSettingsProviderPointers(join(dataRoot, 'settings.json'))
  migrateWorkshopPublishedMap(join(dataRoot, 'agent', 'workshop-published.json'))

  let dirs: string[] = []
  try {
    dirs = readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith(LEGACY_SLUG_PREFIX))
      .map((e) => e.name)
  } catch {
    return
  }
  for (const legacy of dirs) {
    const next = newSlugFor(legacy)
    if (next === null) continue
    const legacyDir = join(root, legacy)
    const nextDir = join(root, next)
    if (existsSync(join(nextDir, 'plugin.json'))) {
      // New-form pack already installed: salvage the user's config.json from
      // the legacy dir (packed seed never carries one), remove the stale copy
      // and tombstone the NEW slug — the tombstone must match what seed
      // probes (listBundledSlugsAt returns bare slugs), otherwise seed would
      // resurrect the pack the user removed.
      const legacyConfig = join(legacyDir, 'config.json')
      if (existsSync(legacyConfig) && !existsSync(join(nextDir, 'config.json'))) {
        try {
          copyFileSync(legacyConfig, join(nextDir, 'config.json'))
        } catch {
          // salvage best-effort; removal below still proceeds
        }
      }
      try {
        rmSync(legacyDir, { recursive: true, force: true })
      } catch {
        continue
      }
      try {
        const tombPath = join(root, 'uninstalled.json')
        const raw = readJsonFile(tombPath)
        const arr = Array.isArray(raw) ? raw.filter((v) => typeof v === 'string') : []
        if (!arr.includes(next)) arr.push(next)
        writeFileSync(tombPath, JSON.stringify(arr, null, 2) + '\n', 'utf-8')
      } catch {
        // tombstone best-effort; removal itself already happened
      }
      continue
    }
    // 1. rename the pack dir (all user assets move with it)
    try {
      renameSync(legacyDir, nextDir)
    } catch {
      continue
    }
    // 2. rewrite the manifest id when it still carries a legacy form
    const manifestPath = join(nextDir, 'plugin.json')
    const raw = readJsonFile(manifestPath)
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue
    const manifest = raw as Record<string, unknown>
    if (typeof manifest.id !== 'string') continue
    const legacySlugFromId = legacyIdToSlug(manifest.id) ?? (manifest.id.startsWith(LEGACY_SLUG_PREFIX) ? manifest.id : null)
    if (legacySlugFromId === legacy) {
      manifest.id = next
      try {
        writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf-8')
      } catch {
        // dir already renamed; a stale id here is handled by the load gates below
      }
    }
    // 4. refresh bundle files from the seed root so self-references match the
    // new slug (config.json excluded — user asset). Best-effort: a missing
    // seed root (packaged app without bundled pack) leaves the dir as-is.
    const seedRoot = findPluginSeedRoot()
    if (seedRoot) {
      const seedPack = join(seedRoot, next)
      if (existsSync(join(seedPack, 'plugin.json'))) {
        try {
          copyTreeFiltered(seedPack, nextDir)
        } catch {
          // stale code stays; load gates / self-referencing channels fail-closed
        }
      }
    }
  }
}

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
 * Inert until the pack has TAKEN OWNERSHIP of its store (it ships a
 * pi-extension.js): until the new pack lands, nothing reads `api.dataDir`, and
 * an older pack still uses the legacy locations, so moving the files would look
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
  if (!existsSync(join(packDir, 'pi-extension.js'))) return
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
    // deepseek-web / doubao-web now ship WITH the app (see AGENTS.md rule 24).
    if (slug === 'windows') continue // 随包不带，工坊可装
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
