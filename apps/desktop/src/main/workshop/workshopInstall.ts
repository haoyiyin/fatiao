/**
 * Steam workshop install — one IPC installs a listed item onto existing SoR.
 * Fail-closed: every failure throws WorkshopError or a plain Error and never
 * leaves a partial dest (stores already fail-closed).
 */
import { copyFileSync, existsSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import {
  getSteamClient,
  isSteamArchUnsupported,
  parsePublishedFileId,
  itemReadyToImport,
} from './steamClient'
import {
  findSkillDirBySlug,
  importSkillDir,
  isFactorySlug,
  isSafeSlug as isSafeSkillSlug,
  parseFrontmatter,
} from '../skillsStore'
import {
  getPlugin,
  importPluginDir,
  pluginsRoot,
  isSafeSlug as isSafePluginSlug,
  parsePluginFrontmatter,
} from '../pluginsStore'

export type InstallResult = {
  status: 'installed' | 'already_installed'
  slug: string
  itemId: string
  row?: unknown
}

export class WorkshopError extends Error {
  fatiaoCode: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'WorkshopError'
    this.fatiaoCode = code
  }
}

const POLL_INTERVAL_MS = 1000
const POLL_TIMEOUT_MS = 120_000

/**
 * Park a dir out of the way before reinstall. Old install survives until the
 * new copy succeeds, then the caller rmSync's it.
 */
function parkDir(absPath: string): string {
  const parked = absPath + '.bak-' + Date.now()
  renameSync(absPath, parked)
  return parked
}

/** Local structural view of the steamworks.js client — do not touch steamClient.ts. */
type WorkshopClient = {
  workshop: {
    subscribe: (id: bigint) => Promise<void>
    download: (id: bigint, highPriority: boolean) => void
    state: (id: bigint) => number
    installInfo: (id: bigint) => { folder: string } | null
  }
}

/**
 * Package root = marker at folder root, else exactly one real (non-symlink)
 * child dir that has the marker. No deep walk.
 * Duplicate of the private copy in workshopQuery.ts (not exported there, YAGNI).
 */
/** Copy parked plugin config.json onto dest so Reinstall keeps user secrets. */
export function restoreParkedPluginConfig(parked: string, dest: string): void {
  const parkedCfg = join(parked, 'config.json')
  if (!existsSync(parkedCfg)) return
  copyFileSync(parkedCfg, join(dest, 'config.json'))
}

function resolvePackageRoot(folder: string, marker: string): string | null {
  try {
    if (existsSync(join(folder, marker))) return folder
    const children = readdirSync(folder, { withFileTypes: true }).filter(
      (ent) => ent.isDirectory() && !ent.isSymbolicLink(),
    )
    if (children.length !== 1) return null
    const child = join(folder, children[0].name)
    return existsSync(join(child, marker)) ? child : null
  } catch {
    return null
  }
}

/**
 * Nested child (staged as <slug>/MARKER) may be any safe slug, including digits.
 * Marker at the Steam content root is a publishedFileId folder — refuse all-digit
 * basename and fall back to frontmatter name.
 */
export function derivePackageSlug(
  packageRoot: string,
  steamFolder: string,
  marker: string,
  isSkill: boolean,
): string | null {
  const isSafeSlug = isSkill ? isSafeSkillSlug : isSafePluginSlug
  const nested = resolve(packageRoot) !== resolve(steamFolder)
  const base = basename(packageRoot)
  if (isSafeSlug(base) && (nested || !/^\d+$/.test(base))) return base
  const fm = isSkill
    ? parseFrontmatter(readFileSync(join(packageRoot, marker), 'utf-8'))
    : parsePluginFrontmatter(readFileSync(join(packageRoot, marker), 'utf-8'))
  if (fm.name && isSafeSlug(fm.name) && !/^\d+$/.test(fm.name)) return fm.name
  return null
}

export async function installWorkshopItem(
  dataRoot: string,
  args: { itemId: string; kind: 'skill' | 'plugin'; reinstall?: boolean },
): Promise<InstallResult> {
  const client = getSteamClient()
  if (client === null) {
    if (isSteamArchUnsupported()) {
      throw new WorkshopError(
        'E_STEAM_ARCH_UNSUPPORTED',
        'Steam workshop requires x64 Electron on ARM64 Windows (Unsupported OS: win32 arm64)',
      )
    }
    throw new WorkshopError('E_STEAM_UNAVAILABLE', 'Steam is not running')
  }

  let id: bigint
  try {
    id = parsePublishedFileId(args.itemId)
  } catch (err) {
    throw new WorkshopError(
      'E_WORKSHOP_INVALID',
      err instanceof Error ? err.message : String(err),
    )
  }

  const steam = client as unknown as WorkshopClient
  const isSkill = args.kind === 'skill'
  const marker = isSkill ? 'SKILL.md' : 'PLUGIN.md'

  await steam.workshop.subscribe(id)
  steam.workshop.download(id, true)

  const deadline = Date.now() + POLL_TIMEOUT_MS
  let info: { folder: string } | null = null
  while (Date.now() < deadline) {
    const state = steam.workshop.state(id)
    const candidate = steam.workshop.installInfo(id)
    if (itemReadyToImport(state) && candidate?.folder) {
      info = candidate
      break
    }
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS))
  }
  if (info === null) {
    throw new WorkshopError(
      'E_WORKSHOP_TIMEOUT',
      'Timed out waiting for Steam to download the workshop item',
    )
  }

  const packageRoot = resolvePackageRoot(info.folder, marker)
  if (!packageRoot) {
    throw new WorkshopError(
      'E_WORKSHOP_INVALID',
      'workshop item is not a valid skill/plugin package',
    )
  }

  const slug = derivePackageSlug(packageRoot, info.folder, marker, isSkill)
  if (!slug) {
    throw new WorkshopError(
      'E_WORKSHOP_INVALID',
      'workshop item directory name is not a safe slug',
    )
  }

  if (isSkill && (isFactorySlug(slug) || slug === 'write-a-skill')) {
    throw new WorkshopError(
      'E_FACTORY_SLUG',
      `Factory skill cannot be overwritten: ${slug}`,
    )
  }

  const existing = isSkill
    ? findSkillDirBySlug(dataRoot, slug)
    : getPlugin(dataRoot, slug)
  if (existing && !args.reinstall) {
    return { status: 'already_installed', slug, itemId: args.itemId }
  }

  if (existing && args.reinstall) {
    // Park, import, commit: never delete the old install before a good copy.
    const originalPath = isSkill
      ? (existing as { path: string }).path
      : join(pluginsRoot(dataRoot), slug)
    const parked = parkDir(originalPath)
    try {
      const row = isSkill
        ? importSkillDir(dataRoot, packageRoot, { preferredSlug: slug })
        : importPluginDir(dataRoot, packageRoot, { preferredSlug: slug })
      if (!isSkill) restoreParkedPluginConfig(parked, originalPath)
      rmSync(parked, { recursive: true, force: true })
      return { status: 'installed', slug, itemId: args.itemId, row }
    } catch (err) {
      // Import failed: restore the old install if it left no dest behind.
      if (!existsSync(originalPath) && existsSync(parked)) {
        renameSync(parked, originalPath)
      }
      throw err
    }
  }

  const row = isSkill
    ? importSkillDir(dataRoot, packageRoot, { preferredSlug: slug })
    : importPluginDir(dataRoot, packageRoot, { preferredSlug: slug })

  return { status: 'installed', slug, itemId: args.itemId, row }
}
