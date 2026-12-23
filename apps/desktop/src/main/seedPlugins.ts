import {
  constants as fsConstants,
  promises as fsPromises,
  existsSync,
  mkdirSync,
  copyFileSync,
  readFileSync,
  readdirSync,
  lstatSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
  openSync,
  readSync,
  closeSync,
  statSync,
} from 'fs'
import { crc32 } from 'node:zlib'
import { join, resolve, dirname } from 'path'
import { fileURLToPath } from 'node:url'
import { pluginsRoot } from './pluginsStore'
import { validateClientJs } from './validateClientJs'
import {
  PACK_AGENT_EXTENSION_FILE,
  PACK_LEGACY_PI_EXTENSION_FILE,
} from './pluginHost/packPiExtensions'
import { migrateLegacyDefaultSubagentPresets } from './agent/subagent/presets'

const STAMP_SIZE_THRESHOLD = 65536 // 64 KiB

type SeedFileStamp = {
  ss: number // src.size
  sm: number // Math.trunc(src.mtimeMs)
  ds: number // dest.size
  dm: number // Math.trunc(dest.mtimeMs)
  di: number // dest.ino
}

type SeedStampsFile = {
  version: 1
  files: Record<string, SeedFileStamp>
}

function readSeedStamps(dataRoot: string): SeedStampsFile | null {
  try {
    const path = join(dataRoot, 'agent', 'plugins', '.seed-stamps.json')
    const raw = readFileSync(path, 'utf-8')
    const obj = JSON.parse(raw) as unknown
    if (obj && typeof obj === 'object' && !Array.isArray(obj) && (obj as { version?: unknown }).version === 1) {
      return obj as SeedStampsFile
    }
  } catch {
    // fail-open
  }
  return null
}

function writeSeedStamps(dataRoot: string, stamps: SeedStampsFile): void {
  try {
    const path = join(dataRoot, 'agent', 'plugins', '.seed-stamps.json')
    const dir = dirname(path)
    mkdirSync(dir, { recursive: true })
    writeAtomic(path, JSON.stringify(stamps, null, 2))
  } catch {
    // fail-open
  }
}

function recordPackStamps(srcDir: string, destDir: string, slug: string, stamps: SeedStampsFile, dirty: { value: boolean }): void {
  const files = listPackBodyFiles(srcDir)
  if (!files) return
  for (const rel of files) {
    const srcPath = join(srcDir, rel)
    const destPath = join(destDir, rel)
    try {
      const srcStat = statSync(srcPath)
      const destStat = statSync(destPath)
      if (srcStat.size >= STAMP_SIZE_THRESHOLD) {
        const key = `${slug}/${rel}`
        const stamp: SeedFileStamp = {
          ss: srcStat.size,
          sm: Math.trunc(srcStat.mtimeMs),
          ds: destStat.size,
          dm: Math.trunc(destStat.mtimeMs),
          di: destStat.ino,
        }
        stamps.files[key] = stamp
        dirty.value = true
      }
    } catch {
      // skip files that can't be stat'd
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

// Wave 4 高-1: exported so `agentIpc.ts` can add the factory resources dir
// (`…/resources`) to the trusted read roots — the code below already derives the
// `resources/plugins` dir, and its parent is the factory skills root.
export function findPluginSeedRoot(): string | null {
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

/**
 * Version comparison between the bundled copy of a pack and the installed one.
 *
 * `1` = bundled newer, `0` = equal, `-1` = installed newer, `null` = either
 * version is unreadable/unparsable (caller keeps the installed copy — safe).
 */
function comparePackVersions(srcDir: string, destDir: string): number | null {
  try {
    const readVersion = (dir: string): number[] | null => {
      const raw = JSON.parse(readFileSync(join(dir, 'plugin.json'), 'utf-8')) as { version?: unknown }
      if (typeof raw.version !== 'string') return null
      const parts = raw.version.trim().split('.')
      const nums: number[] = []
      for (const p of parts) {
        const n = Number.parseInt(p, 10)
        if (!Number.isFinite(n)) return null
        nums.push(n)
      }
      return nums.length > 0 ? nums : null
    }
    const next = readVersion(srcDir)
    const cur = readVersion(destDir)
    if (!next || !cur) return null
    for (let i = 0; i < Math.max(next.length, cur.length); i++) {
      const a = next[i] ?? 0
      const b = cur[i] ?? 0
      if (a !== b) return a > b ? 1 : -1
    }
    return 0
  } catch {
    return null
  }
}

/** Reused 1 MiB read buffer — one allocation for the whole scan (256 KiB was
 * 2.2x slower on a 465 MB pack: 205 ms vs 451 ms). */
const SCAN_BUF = Buffer.allocUnsafe(1 << 20)

/** `length:crc32` of a file's bytes. Null when the size changed under us. */
function fileDigest(path: string, size: number): string | null {
  let fd = -1
  try {
    fd = openSync(path, 'r')
    let crc = 0
    let seen = 0
    for (;;) {
      const n = readSync(fd, SCAN_BUF, 0, SCAN_BUF.length, null)
      if (n <= 0) break
      seen += n
      crc = crc32(SCAN_BUF.subarray(0, n), crc)
    }
    if (seen !== size) return null
    return `${size}:${crc.toString(16)}`
  } catch {
    return null
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd)
      } catch {
        /* best-effort */
      }
    }
  }
}

/**
 * Relative paths of the files `copyTreeFiltered` would write, i.e. the pack
 * BODY. Pack-root `config.json` (user config) and pack-root `data/` (the pack's
 * own runtime store) are user assets, not shipped bytes — including them would
 * make every install look "changed" on every boot.
 */
function listPackBodyFiles(root: string): string[] | null {
  const out: string[] = []
  const stack: string[] = ['']
  try {
    while (stack.length > 0) {
      const rel = stack.pop()!
      const dir = rel ? join(root, rel) : root
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const childRel = rel ? join(rel, ent.name) : ent.name
        if (childRel === 'config.json') continue
        if (ent.isSymbolicLink()) continue
        if (ent.isDirectory() && (ent.name === '__pycache__' || (rel === '' && ent.name === 'data'))) continue
        if (ent.isFile() && ent.name.endsWith('.pyc')) continue
        if (ent.isDirectory()) stack.push(childRel)
        else if (ent.isFile()) out.push(childRel)
      }
    }
  } catch {
    return null
  }
  return out.sort()
}

/**
 * Does the installed body match the bundled one?
 *
 * Cheap-by-construction: walk the bundled files only (extra files in the
 * install are ignored — `copyTreeFiltered` never deletes, so they cannot be
 * part of a refresh either), compare byte LENGTH first and only then stream a
 * CRC32 of both sides. CRC32 is mtime-independent (a re-copied identical file
 * still matches) and one pass per file. `null` = could not tell.
 */
function packBodyMatches(srcDir: string, destDir: string, slug?: string, stamps?: SeedStampsFile, dirty?: { value: boolean }): boolean | null {
  const files = listPackBodyFiles(srcDir)
  if (!files) return null
  for (const rel of files) {
    const srcPath = join(srcDir, rel)
    const destPath = join(destDir, rel)
    let srcStat: import('fs').Stats
    try {
      srcStat = statSync(srcPath)
    } catch {
      // The BUNDLE side is unreadable — we genuinely cannot tell.
      return null
    }
    let destStat: import('fs').Stats | false
    try {
      destStat = statSync(destPath)
    } catch {
      // QA-1029c: the installed copy is MISSING a file the bundle has. That is a
      // definite difference, not "cannot tell": returning null here made
      // `bundledShouldRefresh` skip the refresh, so a pack fix that also ADDED a
      // file (e.g. `automation` gaining `uiSaveError.selfcheck.mjs`) never reached
      // any existing install while a fresh one got it — the fix shipped dead.
      return false
    }
    if (srcStat.size !== destStat.size) return false
    if (srcStat.size >= STAMP_SIZE_THRESHOLD && slug && stamps) {
      const key = `${slug}/${rel}`
      const stamp = stamps.files[key]
      if (
        stamp &&
        stamp.ss === srcStat.size &&
        stamp.sm === Math.trunc(srcStat.mtimeMs) &&
        stamp.ds === destStat.size &&
        stamp.dm === Math.trunc(destStat.mtimeMs) &&
        stamp.di === destStat.ino
      ) {
        continue
      }
    }
    const a = fileDigest(srcPath, srcStat.size)
    const b = fileDigest(destPath, destStat.size)
    if (a === null || b === null) return null
    if (a !== b) return false
    if (srcStat.size >= STAMP_SIZE_THRESHOLD && slug && stamps && dirty) {
      const key = `${slug}/${rel}`
      const stamp: SeedFileStamp = {
        ss: srcStat.size,
        sm: Math.trunc(srcStat.mtimeMs),
        ds: destStat.size,
        dm: Math.trunc(destStat.mtimeMs),
        di: destStat.ino,
      }
      stamps.files[key] = stamp
      dirty.value = true
    }
  }
  return true
}

/**
 * True when the bundled copy must overwrite the installed one.
 *
 * `bb47440f` refreshed only on a strictly newer bundled VERSION, so the very
 * next fix (`ad25b683`, a provider pack's loopback bind) shipped under an unchanged
 * `version: "1.2.0"` and never reached a machine that already had the pack on
 * disk — the exact defect class that commit exists to close. So: newer version
 * ⇒ refresh; EQUAL version ⇒ refresh only when the body actually differs (same
 * bytes ⇒ not one file is touched, no per-boot churn); older bundled version ⇒
 * never (a workshop install can be newer); unreadable on either side ⇒ never.
 */
function bundledShouldRefresh(srcDir: string, destDir: string, slug?: string, stamps?: SeedStampsFile, dirty?: { value: boolean }): boolean {
  const cmp = comparePackVersions(srcDir, destDir)
  if (cmp === null || cmp < 0) return false
  if (cmp > 0) return true
  return packBodyMatches(srcDir, destDir, slug, stamps, dirty) === false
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

function copyFileFast(src: string, dest: string): void {
  try {
    copyFileSync(src, dest, fsConstants.COPYFILE_FICLONE)
  } catch {
    copyFileSync(src, dest)
  }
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
        copyFileFast(srcPath, destPath)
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

/** Same collision ladder, caller-chosen suffix (`.retired` etc.). */
function uniqueAsidePathWithSuffix(dst: string, suffix: string): string {
  const base = `${dst}${suffix}`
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

/**
 * One-time package slug renames (old-install migration). Adding an entry means
 * "this pack used to live at <key> and now lives at <value>". This is NOT a
 * capability declaration — capabilities stay keyed by capability name.
 */
export const LEGACY_SLUG_RENAMES: Readonly<Record<string, string>> = {
  prompt: 'soul',
  'agent-bot': 'agents',
}

/**
 * Slugs whose FEATURE moved into the host and whose pack therefore must not keep
 * running on an old install. `models` is the first one: 2026-10-27 the
 * custom-model CRUD, its IPC and its three agent tools moved to
 * `src/main/agent/customModels/`, the renderer page became
 * `layout/CustomModelsSection.tsx`, and the `settings.model` seat was deleted.
 *
 * `agents` is the second (#251): its five channel adapters, its binding store and
 * its per-channel account handling moved to `src/main/bots/channels/`, and its
 * bot registry IS the host bot registry — leaving the pack installed would run a
 * SECOND gateway for the same Telegram/WeChat/QQ/Feishu/Signal accounts.
 *
 * `decisions` (legacy analytics), `phone` (deprecated telephony), the five IM
 * channels (`feishu-channel`, `qq-channel`, `signal-channel`, `telegram-channel`,
 * `wechat-channel`), `clipboard`, `notify`, and `jev` are all legacy bundled packs
 * that retired before the app shipped. Retiring them prevents stale binaries from
 * lingering on upgrades and stops users from accidentally uploading them to Bot
 * Workshop. Deleting the pack from `resources/plugins/` only stops NEW installs.
 *
 * `soul` (2026-12) is retired for a different reason: its prompt owned identity
 * and speaking style, competing with each Bot's own `name` + `soul` (persona).
 * The host keeps only the style-free `DEFAULT_RUNTIME_PROMPT`; persona lives in
 * the bot registry. An ancient `prompt/` install is renamed to `soul/` by
 * `migrateRenamedPluginSlugs` (see `LEGACY_SLUG_RENAMES`) and parked here on the
 * SAME boot, because renames run before retirements.
 *
 * A user who already ran a build with the pack on disk keeps a seeded copy under
 * `<dataRoot>/agent/plugins/<slug>`, which then (a) registers the same tool names
 * the host now owns, and (b) keeps an enabled row in the plugin list for a feature
 * the UI no longer routes to. So a retired slug is BOTH tombstoned (never
 * re-seeded, even if a lingering workshop subscription delivers it again) and its
 * installed dir is parked aside, never deleted — the user's `config.json`/`data/`
 * ride along and nothing is destroyed. `bots/migrateLegacyAgents.ts` reads BOTH the
 * parked (`<slug>.retired*`) and the still-in-place dir and adopts the agents,
 * skills, memory and channel credentials into the host bot store.
 */
// Workshop-only packs never seeded from the bundle (#31: knowledge joined
// windows/desktop-pet/tavern; proactive likewise workshop-only — not
// bundled, not auto-subscribed, installable from the Workshop panel). NOT
// retired: a pre-existing or manually installed copy keeps working untouched.
const WORKSHOP_ONLY_SEED_SKIP: ReadonlySet<string> = new Set(['windows', 'desktop-pet', 'tavern', 'crawl4ai', 'cf-publish', 'ddgs', 'web', 'knowledge', 'proactive'])

export const RETIRED_BUNDLED_SLUGS: ReadonlySet<string> = new Set([
  'models',
  'agents',
  'decisions',
  'phone',
  'feishu-channel',
  'qq-channel',
  'signal-channel',
  'telegram-channel',
  'wechat-channel',
  'clipboard',
  'notify',
  'jev',
  'soul',
  // #117: browser / file / ask / todo / subagent moved into the host.
  'ask',
  'subagent',
  'todo',
  'browser',
  'file',
  // #118: memory / automation moved into the host (memory keeps data/ in place).
  'memory',
  'automation',
  // #119: 7 locale packs, 13 API-key provider packs, 2 duplicate OAuth provider
  // packs, the chime and the evolution pack retired into host-owned features.
  'locale-ar',
  'locale-es',
  'locale-ja',
  'locale-ko',
  'locale-ru',
  'locale-vi',
  'locale-zh-hant',
  'provider-anthropic',
  'provider-azure',
  'provider-deepseek',
  'provider-google',
  'provider-groq',
  'provider-minimax',
  'provider-mistral',
  'provider-moonshot',
  'provider-openai',
  'provider-openrouter',
  'provider-qwen',
  'provider-xai',
  'provider-zai',
  'provider-github-copilot',
  'provider-openai-codex',
  'three-tone-chime',
  'evolution',
])

/**
 * Retired packs whose `data/` directory is the LIVE store of a host capability.
 * Memory keeps the default bot's memories at `<dataRoot>/agent/plugins/memory/data`
 * (see `src/main/memory`); parking the whole directory would hide them. Retiring
 * these moves every entry except `data/` into the `.retired` aside, leaving
 * `data/` untouched in place.
 */
const RETIRED_PRESERVES_DATA_DIR: ReadonlySet<string> = new Set(['memory'])

/**
 * Renames whose legacy dir keeps live user data INSIDE the pack dir: the
 * runtime store `data/**` (agents.json, per-agent skill jails, and the channel
 * bot secrets at `data/channels/<id>/bots.json`) plus the user's `config.json`.
 * When BOTH the legacy and the new dir exist — the workshop delivered the new
 * slug while the user's data still sits under the old slug — parking the legacy
 * dir whole would strand that data in a leftover the new pack never reads.
 * These merge instead (destination wins per name; a colliding legacy entry is
 * kept as `<name>.pre-migration`) before the residue is parked.
 */
const RENAME_MERGES_PACK_DATA: ReadonlySet<string> = new Set(['agent-bot'])

/** tmp + rename; best-effort caller. */
function writeAtomic(absPath: string, content: string): void {
  const tmp = `${absPath}.tmp-${process.pid}`
  writeFileSync(tmp, content, 'utf-8')
  renameSync(tmp, absPath)
}

/** Map `from` → `to` in a JSON string[] file. Missing/unreadable/unparseable
 * file, or `from` absent, is a silent no-op. Duplicates are collapsed. */
function renameSlugInArrayFile(absPath: string, from: string, to: string): void {
  try {
    if (!existsSync(absPath)) return
    const raw = JSON.parse(readFileSync(absPath, 'utf-8')) as unknown
    if (!Array.isArray(raw)) return
    const arr = raw.filter((x): x is string => typeof x === 'string')
    if (!arr.includes(from)) return
    const seen = new Set<string>()
    const out: string[] = []
    for (const s of arr) {
      const mapped = s === from ? to : s
      if (seen.has(mapped)) continue
      seen.add(mapped)
      out.push(mapped)
    }
    writeAtomic(absPath, JSON.stringify(out, null, 2))
  } catch {
    /* best-effort: a locked/corrupt key file must never abort the seed */
  }
}

/**
 * Rewrite `agent/workshop-subscriptions.json` (`itemId -> {kind, slug, sig?}`):
 * a `kind:'plugin'` entry whose slug is `from` becomes `to` (sig preserved).
 * If an entry with slug `to` already exists, the old one is deleted so the map
 * never holds two rows for the same pack (which would make sync fight itself).
 */
function renameSlugInSubscriptions(absPath: string, from: string, to: string): void {
  try {
    if (!existsSync(absPath)) return
    const raw = JSON.parse(readFileSync(absPath, 'utf-8')) as unknown
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return
    const map = raw as Record<string, unknown>
    const isPluginEntry = (v: unknown): v is { kind: unknown; slug: unknown; sig?: unknown } =>
      v !== null && typeof v === 'object' && !Array.isArray(v)
    let targetId: string | null = null
    for (const [id, v] of Object.entries(map)) {
      if (isPluginEntry(v) && v.kind === 'plugin' && v.slug === to) {
        targetId = id
        break
      }
    }
    let changed = false
    for (const [id, v] of Object.entries(map)) {
      if (!isPluginEntry(v) || v.kind !== 'plugin' || v.slug !== from) continue
      if (targetId !== null && targetId !== id) delete map[id]
      else v.slug = to
      changed = true
    }
    if (!changed) return
    writeAtomic(absPath, JSON.stringify(map, null, 2))
  } catch {
    /* best-effort */
  }
}

/** Rewrite a manifest's `id` from → to, but only when it is still `from`. */
function rewriteManifestId(manifestPath: string, from: string, to: string): void {
  try {
    const raw = JSON.parse(readFileSync(manifestPath, 'utf-8')) as unknown
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return
    const obj = raw as Record<string, unknown>
    if (obj.id !== from) return
    obj.id = to
    writeAtomic(manifestPath, JSON.stringify(obj, null, 2) + '\n')
  } catch {
    /* best-effort */
  }
}

/**
 * Old-install migration for renamed pack slugs (see LEGACY_SLUG_RENAMES).
 *
 * Runs at the very top of seedBundledPlugins, BEFORE tombstones are read, so a
 * key written under the old slug still gates the new slug in the same pass.
 *
 * Returns the set of NEW slugs whose directory this call took over (renamed),
 * so the seed loop refreshes their body from the bundled copy instead of
 * early-returning on the now-existing `plugin.json`.
 *
 * Never throws and never deletes user data: each step is independently
 * wrapped, so a locked file (Windows EBUSY) leaves the rest of the migration
 * intact and is retried next boot. Idempotent.
 */
export function migrateRenamedPluginSlugs(dataRoot: string): Set<string> {
  const migrated = new Set<string>()
  const root = pluginsRoot(dataRoot)
  for (const [from, to] of Object.entries(LEGACY_SLUG_RENAMES)) {
    // 1) Key maps first (dir move second): the seed loop below must see the
    //    tombstone/disable rows under the NEW slug in this same run.
    renameSlugInArrayFile(join(root, 'disabled.json'), from, to)
    renameSlugInArrayFile(join(root, 'uninstalled.json'), from, to)
    renameSlugInSubscriptions(join(dataRoot, 'agent', 'workshop-subscriptions.json'), from, to)

    // 2) Move the pack directory across.
    const legacy = join(root, from)
    const dest = join(root, to)
    try {
      if (!existsSync(legacy)) continue
      if (existsSync(join(dest, 'plugin.json'))) {
        // Both live. A pack that keeps its user data INSIDE its own dir must
        // hand that data over before the old tree is parked: the workshop
        // delivery replaced the whole pack dir, so the user's agents.json and
        // channel bot secrets live in the legacy dir only. Merge them into the
        // new dir — destination wins per name (a newer file is never
        // overwritten; a colliding legacy entry goes aside as
        // `<name>.pre-migration`).
        if (RENAME_MERGES_PACK_DATA.has(from)) {
          mergeMoveInto(join(legacy, 'data'), join(dest, 'data'), renameSync)
          const legacyCfg = join(legacy, 'config.json')
          if (existsSync(legacyCfg)) {
            try {
              const destCfg = join(dest, 'config.json')
              renameSync(legacyCfg, existsSync(destCfg) ? uniqueAsidePath(destCfg) : destCfg)
            } catch {
              // Locked (Windows EBUSY): leave it; the next load retries.
            }
          }
          // Park only once the data handover fully completed. A locked child
          // leaves `legacy/data` in place; leave the whole legacy dir for the
          // next load (crash-safe, resumable) instead of stranding it parked.
          if (existsSync(join(legacy, 'data'))) continue
        }
        // Keep the destination (never deleted); park the legacy dir aside for
        // the user to inspect.
        const aside = uniqueAsidePath(legacy)
        console.warn(`[seedPlugins] kept legacy plugin dir ${legacy} as ${aside}`)
        renameSync(legacy, aside)
        continue
      }
      renameSync(legacy, dest)
      migrated.add(to)
      // Keep dir and manifest id consistent even if the seed root is
      // unavailable; a dir named `soul` with id `prompt` is rejected fail-closed.
      rewriteManifestId(join(dest, 'plugin.json'), from, to)
    } catch {
      // Locked (Windows EBUSY): leave it for the next boot. Never throw.
    }
  }
  return migrated
}

/**
 * Park and tombstone every retired bundled pack (see RETIRED_BUNDLED_SLUGS).
 *
 * Runs FIRST in seedBundledPlugins: the tombstone must be on disk before the
 * seed loop reads it, so the pack is neither refreshed nor left loadable on
 * this very boot. The installed dir is renamed aside (`<slug>.retired[-N]`),
 * never deleted — an old install's config.json / data/ survive for the user and
 * for support. Idempotent: no dir on disk and the tombstone already present is
 * a no-op.
 *
 * @returns number of pack dirs parked by THIS call (0 on a steady-state boot).
 */
export function retireBundledSlugs(dataRoot: string): number {
  const root = pluginsRoot(dataRoot)
  let parked = 0
  // #117: migrate legacy default subagent presets into their canonical per-bot
  // file BEFORE the retired subagent pack directory is parked aside.
  try {
    migrateLegacyDefaultSubagentPresets(dataRoot)
  } catch {
    /* best-effort: a locked/corrupt legacy config must never block retirement */
  }
  // 1) Tombstone first: gates the seed loop below AND the workshop sync, so a
  //    lingering Steam subscription cannot re-import the pack either.
  const tombPath = join(root, 'uninstalled.json')
  let uninstalledSlugs: string[] = []
  try {
    const raw = JSON.parse(readFileSync(tombPath, 'utf-8')) as unknown
    if (Array.isArray(raw)) uninstalledSlugs = raw.filter((x): x is string => typeof x === 'string')
  } catch {
    uninstalledSlugs = []
  }
  const uninstalledToAdd = new Set<string>()
  // 2) A retired pack must not keep a disabled row either — it is gone, not
  //    switched off. (Its tombstone is what keeps it gone.)
  const disPath = join(root, 'disabled.json')
  let disabledSlugs: string[] = []
  try {
    const raw = JSON.parse(readFileSync(disPath, 'utf-8')) as unknown
    if (Array.isArray(raw)) disabledSlugs = raw.filter((x): x is string => typeof x === 'string')
  } catch {
    disabledSlugs = []
  }
  const disabledToRemove = new Set<string>()
  for (const slug of RETIRED_BUNDLED_SLUGS) {
    if (!uninstalledSlugs.includes(slug)) {
      uninstalledToAdd.add(slug)
    }
    if (disabledSlugs.includes(slug)) {
      disabledToRemove.add(slug)
    }
    // 3) Park the installed dir aside so it stops loading this boot.
    const dir = join(root, slug)
    if (!existsSync(dir) || !existsSync(join(dir, 'plugin.json'))) continue
    try {
      if (RETIRED_PRESERVES_DATA_DIR.has(slug)) {
        // Data-preservation: leave `<slug>/data/` in place (default-bot memory)
        // and move only the legacy pack files into the retired aside.
        const aside = uniqueAsidePathWithSuffix(dir, '.retired')
        let moved = false
        for (const ent of readdirSync(dir)) {
          if (ent === 'data') continue
          try {
            mkdirSync(aside, { recursive: true })
            renameSync(join(dir, ent), join(aside, ent))
            moved = true
          } catch (err) {
            console.warn(`[seedPlugins] could not park ${slug}/${ent} (will retry next boot):`, err)
          }
        }
        if (moved) parked++
      } else {
        renameSync(dir, uniqueAsidePathWithSuffix(dir, '.retired'))
        parked++
      }
    } catch {
      /* Locked (Windows EBUSY): the tombstone already gates re-seed; retry next boot. */
    }
  }
  // Write uninstalled.json once if needed
  if (uninstalledToAdd.size > 0) {
    mkdirSync(root, { recursive: true })
    writeFileSync(
      tombPath,
      JSON.stringify([...uninstalledSlugs, ...uninstalledToAdd], null, 2),
      'utf-8',
    )
  }
  // Write disabled.json once if needed
  if (disabledToRemove.size > 0) {
    const filtered = disabledSlugs.filter((s) => !disabledToRemove.has(s))
    writeFileSync(disPath, JSON.stringify(filtered, null, 2), 'utf-8')
  }
  return parked
}

export function seedBundledPlugins(dataRoot: string): void {
  // #318: a crash/kill mid-heavy-seed leaves `.seed-tmp-*` staging dirs (and the
  // parked `.seed-old-*` of an interrupted swap) behind. Sweep them BEFORE any
  // seeding so a stale staging dir can never be mistaken for an installed pack
  // and a parked old tree is either restored to its slug or removed.
  try {
    cleanupStaleSeedScratchDirs(pluginsRoot(dataRoot))
  } catch {
    /* best-effort */
  }
  // #318 upgrade order: RENAME FIRST, then retire. `agents` is a retired slug,
  // so a legacy `agent-bot/` dir must become `agents/` before retirement runs;
  // the old order left the just-renamed pack alive until the NEXT boot (and
  // tombstoned it a boot late).
  const migrated = migrateRenamedPluginSlugs(dataRoot)
  // Retired packs are parked + tombstoned before the seed loop, so the pack that
  // lost its feature to the host cannot load on this boot either.
  try {
    retireBundledSlugs(dataRoot)
  } catch {
    /* best-effort; the tombstone write inside is already guarded */
  }
  const seedRoot = findPluginSeedRoot()
  if (!seedRoot) return
  const slugs = listBundledSlugsAt(seedRoot)
  // Read stamps
  const stamps = readSeedStamps(dataRoot) ?? { version: 1, files: {} }
  const dirty = { value: false }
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
    // Not bundled: workshop-only packs (see WORKSHOP_ONLY_SEED_SKIP).
    if (WORKSHOP_ONLY_SEED_SKIP.has(slug)) continue
    if (tombstoneSet.has(slug)) continue
    const src = join(seedRoot, slug)
    // Never create a dest dir for a bundled entry that has no manifest: a
    // partial/unreadable package used to leave an empty `<slug>/` that then
    // listed forever as 「清单无效」.
    if (!existsSync(join(src, 'plugin.json'))) continue
    const dest = join(pluginsRoot(dataRoot), slug)
    // A dir taken over from a renamed legacy slug still needs its body
    // refreshed from the bundled copy (copyTreeFiltered keeps the user's
    // root config.json). Every OTHER already-installed pack keeps the
    // first-install-only rule — except when the bundled copy is NEWER, see below.
    if (existsSync(join(dest, 'plugin.json')) && !migrated.has(slug)) {
      // First-install-only is wrong for packs the app itself ships: a fix that
      // lands in the bundle (e.g. a pack whose 1.1.3 → 1.2.0 rewrite moved off a
      // plaintext key to a loopback proxy) would never reach anyone who
      // already had the pack on disk. Refresh when the bundle is newer OR when
      // the version is equal and the body changed (a fix shipped without a
      // version bump); a newer local build is never rolled back.
      if (!bundledShouldRefresh(src, dest, slug, stamps, dirty)) continue
    }
    if (HEAVY_PACK_SLUGS.has(slug)) {
      // #318: heavy packs are staged in a hidden sibling and swapped in whole, so
      // a cold boot can never observe `<pluginsRoot>/<slug>` without plugin.json
      // (which made pluginsStore log "skip empty pack dir" AND let
      // migrateLegacyPlugin rewrite a half-copied PLUGIN.md into plugin.json).
      try {
        seedHeavyPackAtomicallySync({ slug, src, dest, root: pluginsRoot(dataRoot) })
        recordPackStamps(src, dest, slug, stamps, dirty)
      } catch (err) {
        console.warn(`[seed] heavy pack ${slug} failed to seed:`, err)
      }
      continue
    }
    mkdirSync(dest, { recursive: true })
    try {
      copyTreeFiltered(src, dest)
      // Record stamps for this pack
      recordPackStamps(src, dest, slug, stamps, dirty)
    } finally {
      // A copy that produced no files (unreadable/short package) used to leave
      // an empty `<slug>/` behind, which then listed forever as 「清单无效」.
      // Remove only a truly empty destination; a partial copy stays visible.
      try {
        if (!existsSync(join(dest, 'plugin.json')) && readdirSync(dest).length === 0) rmdirSync(dest)
      } catch {
        /* best-effort */
      }
    }
  }
  // Flush stamps if dirty
  if (dirty.value) {
    writeSeedStamps(dataRoot, stamps)
  }
}

/** Back-compat alias — previously only slot-demo. Now seeds all bundled plugins. */
export function seedSlotDemoPlugin(dataRoot: string): void {
  seedBundledPlugins(dataRoot)
}

async function copyTreeFilteredAsync(srcRoot: string, destRoot: string): Promise<void> {
  // Walk srcRoot with same skip rules as copyTreeFiltered
  const files: Array<{ src: string; dest: string }> = []
  const pluginJsonPath = join(srcRoot, 'plugin.json')
  const pluginJsonDest = join(destRoot, 'plugin.json')

  const walk = (dir: string, relDir: string): void => {
    try {
      const ents = readdirSync(dir, { withFileTypes: true })
      for (const ent of ents) {
        const srcPath = join(dir, ent.name)
        const relPath = relDir ? join(relDir, ent.name) : ent.name
        const destPath = join(destRoot, relPath)

        // Skip root config.json
        if (relDir === '' && ent.name === 'config.json') continue

        // Skip symlinks
        if (ent.isSymbolicLink()) continue

        // Skip __pycache__ and .pyc files
        if (ent.name === '__pycache__' || ent.name.endsWith('.pyc')) continue

        // Skip plugin.json for now (copy last)
        if (relPath === 'plugin.json') continue

        if (ent.isDirectory()) {
          walk(srcPath, relPath)
        } else {
          files.push({ src: srcPath, dest: destPath })
        }
      }
    } catch {
      // skip unreadable dirs
    }
  }

  walk(srcRoot, '')

  // Copy all files except plugin.json (validate ui/client.js before copying, matching copyTreeFiltered)
  for (const { src, dest } of files) {
    const rel = dest.slice(destRoot.length + 1).replace(/\\/g, '/')
    if (rel === 'ui/client.js' || rel.endsWith('/ui/client.js')) {
      try {
        validateClientJs(readFileSync(src, 'utf-8'))
      } catch (e) {
        console.warn('[seedPlugins] skip invalid client.js for', srcRoot, e)
        continue
      }
    }
    await fsPromises.mkdir(dirname(dest), { recursive: true })
    await fsPromises.copyFile(src, dest, fsConstants.COPYFILE_FICLONE).catch(() => {
      return fsPromises.copyFile(src, dest)
    })
  }

  // Copy plugin.json last so no partial pack looks installed mid-copy
  if (existsSync(pluginJsonPath)) {
    await fsPromises.mkdir(dirname(pluginJsonDest), { recursive: true })
    await fsPromises.copyFile(pluginJsonPath, pluginJsonDest, fsConstants.COPYFILE_FICLONE).catch(() => {
      return fsPromises.copyFile(pluginJsonPath, pluginJsonDest)
    })
  }
}

// ── #318: atomic staging for heavy packs ────────────────────────────────────
// A heavy pack (computer-use; knowledge was workshop-only in #31) is hundreds of MB and used to
// be copied STRAIGHT into `<pluginsRoot>/<slug>`. Three readers race that copy:
//   • pluginsStore.listPlugins sees a dir without plugin.json and logs
//     "skip empty pack dir without plugin.json: computer-use" on cold boot;
//   • pluginsStore.migrateLegacyPlugin sees the half-copied `PLUGIN.md` (arrives
//     before plugin.json) and synthesizes a plugin.json — corrupting the pack.
// Fix: copy into a hidden sibling `.seed-tmp-<slug>-<pid>-<n>` (rejected by
// isSafeSlug, so listPlugins never sees it) and rename it into place only once
// plugin.json exists. A refresh preserves the user's root config.json + data/.
const HEAVY_PACK_SLUGS: ReadonlySet<string> = new Set(['computer-use'])
const SEED_TMP_PREFIX = '.seed-tmp-'
const SEED_OLD_SUFFIX = '.seed-old'

function removeDirBestEffort(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    /* locked (Windows EBUSY) — retried by the next boot's sweep */
  }
}

function nextSeedTmpDir(root: string, slug: string): string {
  for (let n = 0; n < 1000; n++) {
    const p = join(root, `${SEED_TMP_PREFIX}${slug}-${process.pid}-${n}`)
    if (!existsSync(p)) return p
  }
  throw new Error(`could not allocate a staging dir for ${slug}`)
}

/**
 * Sweep leftovers of an interrupted heavy seed: `.seed-tmp-*` staging dirs are
 * deleted; a parked `<slug>.seed-old-*` is restored to `<slug>` when the swap
 * died before the rename-in (the old tree is the user's only copy) and deleted
 * when the new tree did make it. Current-process dirs are skipped, so a sweep
 * can never race this process' own staging. Returns the number of dirs handled.
 */
export function cleanupStaleSeedScratchDirs(root: string, keepPid = process.pid): number {
  let handled = 0
  let ents: import('fs').Dirent[]
  try {
    ents = readdirSync(root, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const ent of ents) {
    if (!ent.isDirectory()) continue
    const full = join(root, ent.name)
    if (ent.name.startsWith(SEED_TMP_PREFIX)) {
      if (ent.name.includes(`-${keepPid}-`)) continue
      removeDirBestEffort(full)
      handled++
      continue
    }
    const idx = ent.name.indexOf(SEED_OLD_SUFFIX)
    if (idx <= 0) continue
    const pidPart = ent.name.slice(idx + SEED_OLD_SUFFIX.length).replace(/^-/, '')
    if (pidPart === String(keepPid)) continue
    const slug = ent.name.slice(0, idx)
    const dest = join(root, slug)
    if (!existsSync(dest)) {
      try {
        renameSync(full, dest)
        handled++
        continue
      } catch {
        /* fall through: leave it for the user rather than deleting their data */
        continue
      }
    }
    removeDirBestEffort(full)
    handled++
  }
  return handled
}

/** Keep the user's pack-root config.json and pack-owned data/ across a refresh. */
function preservePackUserState(dest: string, staged: string): void {
  if (!existsSync(dest)) return
  const cfg = join(dest, 'config.json')
  if (existsSync(cfg)) {
    try {
      copyFileFast(cfg, join(staged, 'config.json'))
    } catch {
      /* best-effort: a locked config stays where it is */
    }
  }
  const data = join(dest, 'data')
  if (existsSync(data)) {
    try {
      copyTreeFiltered(data, join(staged, 'data'))
    } catch {
      /* best-effort: never block the pack update on user store quirks */
    }
  }
}

/** Rename `staged` over `dest`, parking the old tree only for the swap window. */
function swapStagedPackIntoPlace(staged: string, dest: string): void {
  if (!existsSync(dest)) {
    mkdirSync(dirname(dest), { recursive: true })
    renameSync(staged, dest)
    return
  }
  const aside = uniqueAsidePathWithSuffix(dest, `${SEED_OLD_SUFFIX}-${process.pid}`)
  renameSync(dest, aside)
  try {
    renameSync(staged, dest)
  } catch (err) {
    try {
      renameSync(aside, dest)
    } catch {
      /* the next boot's cleanupStaleSeedScratchDirs restores it */
    }
    throw err
  }
  removeDirBestEffort(aside)
}

async function stageHeavyPack(opts: {
  slug: string
  src: string
  dest: string
  root: string
  copy: (src: string, staged: string) => void | Promise<void>
  /** Test seam: runs once staging is complete and BEFORE the atomic swap. */
  onStaged?: (stagedDir: string) => void
}): Promise<void> {
  const { slug, src, dest, root } = opts
  const staged = nextSeedTmpDir(root, slug)
  removeDirBestEffort(staged)
  mkdirSync(staged, { recursive: true })
  try {
    await opts.copy(src, staged)
    if (!existsSync(join(staged, 'plugin.json'))) {
      throw new Error(`staged pack ${slug} has no plugin.json`)
    }
    preservePackUserState(dest, staged)
    opts.onStaged?.(staged)
    swapStagedPackIntoPlace(staged, dest)
  } catch (err) {
    removeDirBestEffort(staged)
    throw err
  }
}

/** Atomic heavy seed for the boot path (async copy). */
export async function seedHeavyPackAtomically(opts: {
  slug: string
  src: string
  dest: string
  root: string
  onStaged?: (stagedDir: string) => void
}): Promise<void> {
  await stageHeavyPack({ ...opts, copy: (src, staged) => copyTreeFilteredAsync(src, staged) })
}

/** Atomic heavy seed for the synchronous path (seedBundledPlugins / tests). */
export function seedHeavyPackAtomicallySync(opts: {
  slug: string
  src: string
  dest: string
  root: string
  onStaged?: (stagedDir: string) => void
}): void {
  const { slug, src, dest, root } = opts
  const staged = nextSeedTmpDir(root, slug)
  removeDirBestEffort(staged)
  mkdirSync(staged, { recursive: true })
  try {
    copyTreeFiltered(src, staged)
    if (!existsSync(join(staged, 'plugin.json'))) {
      throw new Error(`staged pack ${slug} has no plugin.json`)
    }
    preservePackUserState(dest, staged)
    opts.onStaged?.(staged)
    swapStagedPackIntoPlace(staged, dest)
  } catch (err) {
    removeDirBestEffort(staged)
    throw err
  }
}

export function seedBundledPluginsBoot(dataRoot: string): {
  heavyPromise: Promise<void>
  /**
   * Slugs the heavy seed actually wrote (installed or refreshed). The boot path
   * reads this AFTER awaiting `heavyPromise` to notify the renderer and refresh
   * plugin providers — otherwise `knowledge` UI slots / provider-pack models stay
   * invisible until the next launch (#318).
   */
  heavySeeded: string[]
} {
  // #318: sweep interrupted staging dirs before seeding (see seedBundledPlugins).
  try {
    cleanupStaleSeedScratchDirs(pluginsRoot(dataRoot))
  } catch {
    /* best-effort */
  }
  // #318 upgrade order: rename BEFORE retire (a legacy `agent-bot/` renamed to
  // the retired `agents/` must be parked on THIS boot, not the next one).
  const migrated = migrateRenamedPluginSlugs(dataRoot)
  // Retired packs are parked + tombstoned before ANY other seed step, so the
  // pack that lost its feature to the host cannot load on this boot either.
  try {
    retireBundledSlugs(dataRoot)
  } catch {
    /* best-effort; the tombstone write inside is already guarded */
  }
  const seedRoot = findPluginSeedRoot()
  const heavySeeded: string[] = []
  if (!seedRoot) {
    return { heavyPromise: Promise.resolve(), heavySeeded }
  }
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
  // Read stamps
  const stamps = readSeedStamps(dataRoot) ?? { version: 1, files: {} }
  const dirty = { value: false }
  const deferredHeavy: Array<{ slug: string; src: string; dest: string }> = []
  for (const slug of slugs) {
    // Not bundled: workshop-only packs (see WORKSHOP_ONLY_SEED_SKIP).
    if (WORKSHOP_ONLY_SEED_SKIP.has(slug)) continue
    if (tombstoneSet.has(slug)) continue
    const src = join(seedRoot, slug)
    // Never create a dest dir for a bundled entry that has no manifest: a
    // partial/unreadable package used to leave an empty `<slug>/` that then
    // listed forever as 「清单无效」.
    if (!existsSync(join(src, 'plugin.json'))) continue
    const dest = join(pluginsRoot(dataRoot), slug)
    // A dir taken over from a renamed legacy slug still needs its body
    // refreshed from the bundled copy (copyTreeFiltered keeps the user's
    // root config.json). Every OTHER already-installed pack keeps the
    // first-install-only rule — except when the bundled copy is NEWER, see below.
    const isHeavy = HEAVY_PACK_SLUGS.has(slug)
    if (existsSync(join(dest, 'plugin.json')) && !migrated.has(slug)) {
      if (!bundledShouldRefresh(src, dest, slug, stamps, dirty)) continue
      if (isHeavy) {
        deferredHeavy.push({ slug, src, dest })
        continue
      }
    } else if (isHeavy) {
      deferredHeavy.push({ slug, src, dest })
      continue
    }
    mkdirSync(dest, { recursive: true })
    try {
      copyTreeFiltered(src, dest)
      recordPackStamps(src, dest, slug, stamps, dirty)
    } finally {
      // A copy that produced no files (unreadable/short package) used to leave
      // an empty `<slug>/` behind, which then listed forever as 「清单无效」.
      // Remove only a truly empty destination; a partial copy stays visible.
      try {
        if (!existsSync(join(dest, 'plugin.json')) && readdirSync(dest).length === 0) rmdirSync(dest)
      } catch {
        /* best-effort */
      }
    }
  }
  // Flush light-pack stamps if dirty
  if (dirty.value) {
    writeSeedStamps(dataRoot, stamps)
  }
  // Handle heavy packs
  if (deferredHeavy.length === 0) {
    return { heavyPromise: Promise.resolve(), heavySeeded }
  }
  const heavyPromise = (async () => {
    for (const { slug, src, dest } of deferredHeavy) {
      try {
        await seedHeavyPackAtomically({ slug, src, dest, root: pluginsRoot(dataRoot) })
        // Record stamps
        recordPackStamps(src, dest, slug, stamps, dirty)
        heavySeeded.push(slug)
      } catch (err) {
        // `seedHeavyPackAtomically` cleans its own staging dir; the destination
        // is either the previous complete pack or absent — never a partial one.
        console.warn(`[seed] heavy pack ${slug} failed to seed:`, err)
      }
    }
    // Flush stamps
    if (dirty.value) {
      writeSeedStamps(dataRoot, stamps)
    }
  })()
  return { heavyPromise, heavySeeded }
}
