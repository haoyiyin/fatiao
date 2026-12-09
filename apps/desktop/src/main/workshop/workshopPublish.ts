/**
 * Steam workshop publish — create/update a workshop item for a local
 * skill/plugin package and persist the published-file map
 * (agent/workshop-published.json) so later runs update instead of re-create.
 *
 * No IPC here. Import-safe without Steam: getSteamClient is only called
 * inside publishWorkshopItem, never at module top-level.
 */
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, extname, join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  WorkshopError,
  WORKSHOP_NEEDS_AGREEMENT_CODE,
  WORKSHOP_NOT_OWNER_CODE,
  isWorkshopAgreementError,
  rethrowHelperError,
  throwSteamUnavailable,
  readSubscriptions,
} from './workshopInstall'
import {
  findSkillDirBySlug,
  listSkills,
  parseFrontmatter,
  skillsRoot,
  isSafeSlug as isSafeSkillSlug,
} from '../skillsStore'
import {
  isSafeSlug as isSafePluginSlug,
  listPlugins,
  pluginsRoot,
  resolvePluginDir,
} from '../pluginsStore'
import { getBot } from '../bots/store'
import { RETIRED_BUNDLED_SLUGS } from '../seedPlugins'
import { bundledCatalog } from '../marketplace/catalog'
import {
  isHostIntegratedPlugin,
  assertSafeBotId,
  DEFAULT_BOT_ID,
  BOT_AVATAR_MAX_CHARS,
  type BotRecord,
} from '../bots/types'
import { redactSecretText } from '../bots/botTools'
import { redactSecrets } from '../agent/traceEvents'
import {
  getWorkshopClientAsync,
  STEAM_APP_ID,
  WORKSHOP_TAG_BOT,
  WORKSHOP_TAG_PLUGIN,
  WORKSHOP_TAG_SKILL,
  publishedFileIdToString,
  parsePublishedFileId,
  type AsyncWorkshopClient,
  type WorkshopKind,
} from './steamClient'

const KIND_TAGS: readonly string[] = [WORKSHOP_TAG_SKILL, WORKSHOP_TAG_PLUGIN, WORKSHOP_TAG_BOT]

export function buildWorkshopTags(kind: WorkshopKind, extraTags?: string[]): string[] {
  const extras = (extraTags ?? [])
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0 && s.length <= 255 && !s.includes(',') && !KIND_TAGS.includes(s))
  return [kind, ...extras]
}

export const WORKSHOP_AGREEMENT_URL =
  'https://steamcommunity.com/sharedfiles/workshoplegalagreement'
export const UGC_VISIBILITY_PUBLIC = 0

// ── Agreement pending marker (fail-fast) ──
function agreementPendingPath(dataRoot: string): string {
  return join(dataRoot, 'agent', 'workshop-agreement-pending.json')
}
export function isAgreementPending(dataRoot: string): boolean {
  try {
    const raw = JSON.parse(readFileSync(agreementPendingPath(dataRoot), 'utf-8')) as unknown
    return (raw as { pending?: unknown })?.pending === true
  } catch {
    return false
  }
}
export function setAgreementPending(dataRoot: string): void {
  const target = agreementPendingPath(dataRoot)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, JSON.stringify({ pending: true }, null, 2), 'utf-8')
}
export function clearAgreementPending(dataRoot: string): void {
  try {
    rmSync(agreementPendingPath(dataRoot), { force: true })
  } catch {
    // tolerate missing
  }
}
export const UGC_VISIBILITY_FRIENDS = 1
export const UGC_VISIBILITY_PRIVATE = 2
export const WORKSHOP_MAX_CONTENT_BYTES = 1024 * 1024 * 1024

export function stagedContentBytes(root: string): number {
  let total = 0
  const walk = (dir: string) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, ent.name)
      if (ent.isDirectory()) walk(p)
      else if (ent.isFile()) total += lstatSync(p).size
    }
  }
  walk(root)
  return total
}

const PREVIEW_EXT = new Set(['.jpg', '.jpeg', '.png', '.gif'])

/** Steam-free preview check for IPC + selfcheck. */
export function validatePreviewPath(previewPath: string): string | null {
  try {
    if (!existsSync(previewPath) || !lstatSync(previewPath).isFile()) return null
    const ext = extname(previewPath).toLowerCase()
    return PREVIEW_EXT.has(ext) ? previewPath : null
  } catch {
    return null
  }
}

// ── Published-file map (SoR: agent/workshop-published.json) ──

export function publishedMapPath(dataRoot: string): string {
  return join(dataRoot, 'agent', 'workshop-published.json')
}

export function publishedMapKey(kind: WorkshopKind, slug: string): string {
  return `${kind}:${slug}`
}

// `skill:`/`plugin:` keys stay strict kebab slugs; a bot key carries the bot id
// (`[A-Za-z0-9_-]{1,64}`), which is wider but still path-safe.
const MAP_KEY_RE =
  /^(?:skill|plugin):[a-z0-9]+(?:-[a-z0-9]+)*$|^bot:[A-Za-z0-9_-]{1,64}$/
const MAP_VALUE_RE = /^\d+$/

export function readPublishedMap(dataRoot: string): Record<string, string> {
  try {
    const raw = JSON.parse(readFileSync(publishedMapPath(dataRoot), 'utf-8')) as unknown
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(raw)) {
      if (!MAP_KEY_RE.test(k) || typeof v !== 'string' || !MAP_VALUE_RE.test(v)) continue
      out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

export function writePublishedId(
  dataRoot: string,
  kind: WorkshopKind,
  slug: string,
  itemId: string,
): void {
  parsePublishedFileId(itemId) // throws on non-digits, never writes bad ids
  const map = readPublishedMap(dataRoot)
  map[publishedMapKey(kind, slug)] = itemId
  const target = publishedMapPath(dataRoot)
  mkdirSync(dirname(target), { recursive: true })
  const tmp = `${target}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(map, null, 2), 'utf-8')
  renameSync(tmp, target)
}

export function removePublishedEntryByItemId(dataRoot: string, itemIdStr: string): boolean {
  const map = readPublishedMap(dataRoot)
  let pruned = false
  for (const [k, v] of Object.entries(map)) {
    if (v === itemIdStr) {
      delete map[k]
      pruned = true
    }
  }
  if (!pruned) return false
  const target = publishedMapPath(dataRoot)
  mkdirSync(dirname(target), { recursive: true })
  const tmp = `${target}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(map, null, 2), 'utf-8')
  renameSync(tmp, target)
  return true
}

// ── Publish ──

/**
 * Stage a publish tree under a fresh temp dir: `<tmp>/<slug>/` holds the
 * package, so the UGC root has exactly one child named slug with the marker
 * inside. Plugins never ship config.json (secrets). Returns the temp parent;
 * caller removes it. Steam-free — safe to run in selfcheck.
 */
export function stageWorkshopPackage(
  kind: 'skill' | 'plugin',
  slug: string,
  sourceDir: string,
): string {
  if (lstatSync(sourceDir).isSymbolicLink()) {
    throw new WorkshopError('E_WORKSHOP_INVALID', `workshop source is a symlink: ${sourceDir}`)
  }
  const staging = mkdtempSync(join(tmpdir(), 'fatiao-workshop-'))
  try {
    cpSync(sourceDir, join(staging, slug), { recursive: true, dereference: false })
    const packed = join(staging, slug)
    // A registry symlink at any depth is either an escape or an aliased copy of
    // user data; publishing it would upload whatever it points at.
    assertNoSymlinks(packed)
    // Secrets never ship: `.env`/`.env.*`/`*.pem`/`*.key` at ANY depth.
    stripSensitiveFiles(packed)
    if (kind === 'plugin') {
      // config.json = user secrets, data/ = the pack's runtime store (memory
      // entries, harness history, ...). Neither is package content: never upload
      // them. Root only — nested `models/*/config.json` / `assets/data/` are
      // legitimate package assets.
      rmSync(join(packed, 'config.json'), { force: true })
      rmSync(join(packed, 'data'), { recursive: true, force: true })
    }
    const bytes = stagedContentBytes(packed)
    if (bytes > WORKSHOP_MAX_CONTENT_BYTES) {
      throw new WorkshopError(
        'E_WORKSHOP_INVALID',
        '内容超过 1 GB，无法上传到创意工坊',
      )
    }
    return staging
  } catch (err) {
    rmSync(staging, { recursive: true, force: true })
    throw err instanceof WorkshopError
      ? err
      : new WorkshopError('E_WORKSHOP_INVALID', err instanceof Error ? err.message : String(err))
  }
}

// ── Bot package (#289) ──
//
// A bot publishes as ONE workshop item: `<staging>/<botSlug>/bot.json` plus the
// bot's own enabled skills and the enabled, non-host-integrated plugins it uses.
//
// REDACTION IS MANDATORY AND FAILS CLOSED, not best-effort: a soul is free text a
// user may have pasted a key into, so it passes through BOTH redactors before it
// ever reaches a staging byte. Anything we cannot judge (a local avatar path, a
// `custom_*` model provider) is DROPPED — publishing less is always recoverable,
// publishing a path or a credential is not.

/** Name of the marker file inside a staged bot package. */
export const BOT_PACKAGE_MARKER = 'bot.json'
/** Schema version of `bot.json`. Bump only with a real migration. */
export const BOT_PACKAGE_VERSION = 1

/** Package-side junk that is never package content (user state). */
const NEVER_SHIP_NAMES = new Set([
  'disabled.json',
  'uninstalled.json',
  'installed.json',
  '.factory.json',
  'pluginJobs.json',
])
/**
 * User state that is only package-side junk at a plugin's ROOT. A nested
 * `config.json` or `data` directory (say under a models folder or assets) is a
 * legitimate asset and must ship.
 */
const ROOT_ONLY_NEVER_SHIP_NAMES = new Set(['config.json', 'data'])
const NEVER_SHIP_SUFFIXES = ['.pem', '.key']
/** Anything named `.env` or `.env.*` is a dotenv file, whatever the extension. */
function isSecretFileName(name: string): boolean {
  const lower = name.toLowerCase()
  if (lower === '.env' || lower.startsWith('.env.')) return true
  return NEVER_SHIP_SUFFIXES.some((s) => lower.endsWith(s))
}
function isNeverShip(rel: string, atRoot = false): boolean {
  const name = rel.split(/[/\\]/).pop() ?? rel
  const lower = name.toLowerCase()
  if (NEVER_SHIP_NAMES.has(lower)) return true
  if (atRoot && ROOT_ONLY_NEVER_SHIP_NAMES.has(lower)) return true
  return isSecretFileName(lower)
}

/** Remove dotenv/private-key material anywhere below `root` (in place). */
function stripSensitiveFiles(root: string): void {
  const stack: string[] = ['']
  while (stack.length > 0) {
    const rel = stack.pop()!
    const dir = rel ? join(root, rel) : root
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const entRel = rel ? join(rel, ent.name) : ent.name
      const abs = join(root, entRel)
      if (isSecretFileName(ent.name)) {
        rmSync(abs, { recursive: true, force: true })
        continue
      }
      if (ent.isDirectory()) stack.push(entRel)
    }
  }
}

/**
 * Throw when `root` (or anything below it) is a symlink. A staged tree must be
 * one physical subtree: a link is either an escape or an aliased copy of user
 * data, and we can prove neither is harmless.
 */
function assertNoSymlinks(root: string): void {
  const stack: string[] = ['']
  while (stack.length > 0) {
    const rel = stack.pop()!
    const dir = rel ? join(root, rel) : root
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const entRel = rel ? join(rel, ent.name) : ent.name
      const abs = join(root, entRel)
      if (lstatSync(abs).isSymbolicLink()) {
        throw new WorkshopError('E_WORKSHOP_INVALID', `bot package contains a symlink: ${entRel}`)
      }
      if (ent.isDirectory()) stack.push(entRel)
    }
  }
}

/**
 * Copy `src` → `dest`, dropping everything in `isNeverShip` and refusing any
 * symlink on the way. Nothing is dereferenced: a link stops the publish.
 */
function copyFiltered(src: string, dest: string): void {
  if (lstatSync(src).isSymbolicLink()) {
    throw new WorkshopError('E_WORKSHOP_INVALID', `bot package source is a symlink: ${src}`)
  }
  const walk = (from: string, to: string, rel: string): void => {
    mkdirSync(to, { recursive: true })
    for (const ent of readdirSync(from, { withFileTypes: true })) {
      const entRel = rel ? join(rel, ent.name) : ent.name
      const abs = join(from, ent.name)
      if (lstatSync(abs).isSymbolicLink()) {
        throw new WorkshopError('E_WORKSHOP_INVALID', `bot package contains a symlink: ${entRel}`)
      }
      if (isNeverShip(ent.name, rel === '')) continue
      if (ent.isDirectory()) walk(abs, join(to, ent.name), entRel)
      else if (ent.isFile()) copyFileSync(abs, join(to, ent.name))
    }
  }
  walk(src, dest, '')
}

/**
 * A bot avatar may only be a preset key, a single emoji, or a bounded
 * `data:image/` URL. A filesystem path (absolute, Windows, UNC, `file://`, or
 * containing `..`) is never published: it names a file on the author's machine.
 */
export function sanitizeBotAvatar(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const avatar = value.trim()
  if (avatar === '' || avatar.length > BOT_AVATAR_MAX_CHARS) return undefined
  if (avatar.includes('\0')) return undefined
  if (avatar.includes('..')) return undefined
  if (avatar.startsWith('file:')) return undefined
  if (/^[A-Za-z]:[\\/]/.test(avatar)) return undefined
  if (/^[\\/]/.test(avatar)) return undefined
  if (avatar.startsWith('data:')) return /^data:image\//i.test(avatar) ? avatar : undefined
  // Remaining forms are a preset key or an emoji: short, no separators.
  return avatar.length <= 64 && !/[\\/]/.test(avatar) ? avatar : undefined
}

/**
 * `defaultModel` is published only when it can be re-resolved on another
 * machine: a `custom_*` provider or anything secret/URL-shaped is dropped.
 */
export function sanitizeBotDefaultModel(
  value: unknown,
): { providerId: string; modelId: string } | null {
  if (!value || typeof value !== 'object') return null
  const rec = value as { providerId?: unknown; modelId?: unknown }
  if (typeof rec.providerId !== 'string' || typeof rec.modelId !== 'string') return null
  const providerId = rec.providerId.trim()
  const modelId = rec.modelId.trim()
  if (providerId === '' || modelId === '' || modelId.length > 200) return null
  if (providerId.startsWith('custom_')) return null
  if (/[:/\\]/.test(providerId) || /^sk-|^Bearer|^eyJ/i.test(providerId)) return null
  // A modelId is pasted from a provider config often enough that it must be
  // treated as free text: secret-shaped values, or anything a redactor rewrites,
  // are dropped instead of published.
  if (/^sk-|^Bearer|^eyJ/i.test(modelId)) return null
  if (redactBotText(modelId) !== modelId) return null
  return { providerId, modelId }
}

/** Both redactors, in one place: free text never leaves without passing both. */
export function redactBotText(text: unknown): string {
  if (typeof text !== 'string' || text === '') return ''
  return redactSecretText(redactSecrets(text))
}

export type BotWorkshopManifest = {
  version: 1
  name: string
  description: string
  avatar?: string
  soul?: string
  defaultModel?: { providerId: string; modelId: string } | null
  enabledSkills: string[]
  enabledPlugins: string[]
  workshopRefs?: { skills?: Record<string, string>; plugins?: Record<string, string> }
}

/**
 * Stage a bot as a workshop package. Pure filesystem + store reads: no Steam, so
 * `workshopBot.selfcheck.mjs` drives this exact code.
 *
 * Throws WorkshopError and removes its staging dir on any failure — a half
 * staged bot package must never reach updateItem.
 */
export function stageBotWorkshopPackage(
  dataRoot: string,
  botId: string,
  opts: { title?: string; description?: string } = {},
): {
  staging: string
  /** The staged child dir name — what `publishWorkshopItem` keys the map on. */
  botSlug: string
  /** Alias of `staging` for the manifest path; kept explicit for readability. */
  stagedBotDir: string
  manifest: BotWorkshopManifest
  summary: { skills: string[]; plugins: string[] }
} {
  assertSafeBotId(botId)
  const bot = getBot(dataRoot, botId)
  if (!bot) throw new WorkshopError('E_WORKSHOP_INVALID', `bot not found: ${botId}`)
  const botSlug = botId
  // assertSafeBotId already enforces [A-Za-z0-9_-]{1,64} and path safety

  const skillRows = listSkills(dataRoot, botId).filter((r) => r.enabled && isSafeSkillSlug(r.slug))
  // Official catalog packs (both bundled and workshop-only like cf-publish at 215 MB) are excluded so only third-party plugins are packaged.
  const bundledSlugs = new Set(bundledCatalog().plugins.keys())
  const pluginRows = listPlugins(dataRoot, botId).filter(
    (r) =>
      r.enabled &&
      isSafePluginSlug(r.slug) &&
      !isHostIntegratedPlugin(r.slug) &&
      !bundledSlugs.has(r.slug) &&
      // Defense-in-depth: a retired pack that could not be parked (Windows
      // EBUSY) must never end up inside a published bot package.
      !RETIRED_BUNDLED_SLUGS.has(r.slug),
  )
  const subs = readSubscriptions(dataRoot)
  const published = readPublishedMap(dataRoot)
  const refsFor = (kind: 'skill' | 'plugin', slug: string): string | undefined => {
    // Ours first (we published it), then a workshop item we are subscribed to.
    const own = published[publishedMapKey(kind, slug)]
    if (own) return own
    for (const [itemId, entry] of Object.entries(subs)) {
      if (entry.kind === kind && entry.slug === slug) return itemId
    }
    return undefined
  }
  const skillRefs: Record<string, string> = {}
  for (const row of skillRows) {
    const ref = refsFor('skill', row.slug)
    if (ref) skillRefs[row.slug] = ref
  }
  const pluginRefs: Record<string, string> = {}
  for (const row of pluginRows) {
    const ref = refsFor('plugin', row.slug)
    if (ref) pluginRefs[row.slug] = ref
  }

  const manifest: BotWorkshopManifest = {
    version: BOT_PACKAGE_VERSION,
    name: redactBotText(opts.title?.trim() || bot.name).slice(0, 64),
    description: redactBotText(opts.description ?? bot.soul ?? '').slice(0, 8000),
    enabledSkills: skillRows.map((r) => r.slug),
    enabledPlugins: pluginRows.map((r) => r.slug),
  }
  const avatar = sanitizeBotAvatar(bot.avatar)
  if (avatar) manifest.avatar = avatar
  const soul = redactBotText(bot.soul)
  if (soul) manifest.soul = soul
  manifest.defaultModel = sanitizeBotDefaultModel(bot.defaultModel)
  if (Object.keys(skillRefs).length > 0 || Object.keys(pluginRefs).length > 0) {
    manifest.workshopRefs = {}
    if (Object.keys(skillRefs).length > 0) manifest.workshopRefs.skills = skillRefs
    if (Object.keys(pluginRefs).length > 0) manifest.workshopRefs.plugins = pluginRefs
  }

  const staging = mkdtempSync(join(tmpdir(), 'fatiao-workshop-bot-'))
  try {
    const root = join(staging, botSlug)
    mkdirSync(root, { recursive: true })
    for (const row of skillRows) {
      const found = findSkillDirBySlug(dataRoot, row.slug, botId)
      if (!found) continue
      copyFiltered(found.path, join(root, 'skills', row.slug))
    }
    for (const row of pluginRows) {
      const dir = resolvePluginDir(dataRoot, row.slug)
      if (!dir) continue
      copyFiltered(dir, join(root, 'plugins', row.slug))
    }
    assertNoSymlinks(root)
    writeFileSync(join(root, BOT_PACKAGE_MARKER), JSON.stringify(manifest, null, 2), 'utf-8')
    const bytes = stagedContentBytes(root)
    if (bytes > WORKSHOP_MAX_CONTENT_BYTES) {
      throw new WorkshopError('E_WORKSHOP_INVALID', '内容超过 1 GB，无法上传到创意工坊')
    }
    return {
      staging,
      botSlug,
      stagedBotDir: root,
      manifest,
      summary: { skills: manifest.enabledSkills, plugins: manifest.enabledPlugins },
    }
  } catch (err) {
    rmSync(staging, { recursive: true, force: true })
    throw err instanceof WorkshopError
      ? err
      : new WorkshopError('E_WORKSHOP_INVALID', err instanceof Error ? err.message : String(err))
  }
}

export type PublishArgs = {
  kind: WorkshopKind // SoR / map key; Steam tag = kind (page-fixed)
  slug: string
  title?: string
  description?: string
  changeNote?: string
  visibility?: 0 | 1 | 2
  previewPath?: string
  extraTags?: string[]
}

export type PublishResult = {
  itemId: string
  created: boolean
  needsToAcceptAgreement: boolean
  agreementUrl: string
}

/** Local structural view of the steamworks.js client — do not touch steamClient.ts. */
type PublishClient = {
  localplayer: {
    getSteamId: () => { accountId: number }
  }
  workshop: {
    createItem: (appId: number) => Promise<{ itemId: bigint; needsToAcceptAgreement: boolean }>
    updateItem: (
      itemId: bigint,
      updateDetails: {
        title?: string
        description?: string
        changeNote?: string
        contentPath?: string
        previewPath?: string
        tags?: string[]
        visibility?: number
      },
      appId: number,
    ) => Promise<{ needsToAcceptAgreement?: boolean }>
    getItem: (itemId: bigint) => Promise<{ owner: { accountId: number } } | null>
    getUserItems: (
      page: number,
      accountId: number,
      listType: number, // UserListType.Published = 0
      itemType: number, // UGCType.Items = 0
      sortOrder: number, // UserListOrder.CreationOrderAsc = 0
      appIds: { creator?: number; consumer?: number },
    ) => Promise<{ items: Array<{ publishedFileId: bigint; title: string } | null | undefined> }>
  }
}

export async function publishWorkshopItem(
  dataRoot: string,
  args: PublishArgs,
): Promise<PublishResult> {
  let steam: AsyncWorkshopClient | null
  try {
    steam = await getWorkshopClientAsync()
  } catch (err) {
    rethrowHelperError(err)
  }
  if (steam === null) throw await throwSteamUnavailable()

  const { kind, slug } = args
  const safe =
    kind === 'skill'
      ? isSafeSkillSlug(slug)
      : kind === 'plugin'
        ? isSafePluginSlug(slug)
        : (() => {
            try {
              assertSafeBotId(slug) // bot ids allow uppercase and underscores
              return true
            } catch {
              return false
            }
          })()
  if (!safe) {
    throw new WorkshopError('E_WORKSHOP_INVALID', `unsafe ${kind} slug: ${JSON.stringify(slug)}`)
  }

  // A bot is staged from the bot entity (bot.json + its enabled skills/plugins),
  // not from a single source dir, so it has its own path here.
  if (kind === 'bot') return publishBotWorkshopItem(dataRoot, steam, args)

  const marker = kind === 'skill' ? 'SKILL.md' : 'plugin.json'
  let contentPath: string
  if (kind === 'skill') {
    const found = findSkillDirBySlug(dataRoot, slug)
    if (!found || !existsSync(join(found.path, marker))) {
      throw new WorkshopError('E_WORKSHOP_INVALID', `skill not found: ${slug}`)
    }
    contentPath = found.path
  } else {
    const dir = resolvePluginDir(dataRoot, slug)
    if (!dir || !existsSync(join(dir, marker))) {
      throw new WorkshopError('E_WORKSHOP_INVALID', `plugin not found: ${slug}`)
    }
    contentPath = dir
  }

  // plugin.json is the load SoR; read its name/description, not markdown frontmatter.
  const fm = kind === 'skill'
    ? parseFrontmatter(readFileSync(join(contentPath, marker), 'utf-8'))
    : (() => {
        try {
          const m = JSON.parse(readFileSync(join(contentPath, marker), 'utf-8')) as {
            name?: unknown
            description?: unknown
          }
          return {
            name: typeof m.name === 'string' ? m.name : undefined,
            description: typeof m.description === 'string' ? m.description : undefined,
          }
        } catch {
          return { name: undefined, description: undefined }
        }
      })()
  const title = (args.title?.trim() || fm.name || slug).slice(0, 128)
  const description = (args.description ?? fm.description ?? '').slice(0, 8000)
  const tags = buildWorkshopTags(args.kind, args.extraTags)
  let previewPath: string | undefined
  if (args.previewPath) {
    const ok = validatePreviewPath(args.previewPath)
    if (!ok) {
      throw new WorkshopError('E_WORKSHOP_INVALID', 'preview must be an existing jpg/png/gif file')
    }
    previewPath = ok
  }
  const visibility =
    args.visibility === UGC_VISIBILITY_FRIENDS || args.visibility === UGC_VISIBILITY_PRIVATE
      ? args.visibility
      : UGC_VISIBILITY_PUBLIC

  const map = readPublishedMap(dataRoot)
  const existingRaw = map[publishedMapKey(kind, slug)]
  let itemId: bigint | null = null
  if (existingRaw !== undefined) {
    itemId = parsePublishedFileId(existingRaw) // map values are pre-filtered digits
  }

  // Ownership gate — runs before create/update, after map lookup.
  const me = (await steam.localplayer.getSteamId()).accountId
  if (itemId !== null) {
    // Only the original publisher may update a mapped item.
    // getItem null → deleted on the web (Steam returns null for missing items);
    // prune stale map entry and fall through to create/self-heal instead of
    // blocking republish. Error/undefined → fail-closed (treat as not-ours).
    let rawOwner: { owner?: { accountId: number } } | null | undefined
    let gotError = false
    try {
      rawOwner = (await steam.workshop.getItem(itemId)) as unknown as { owner?: { accountId: number } } | null
    } catch {
      gotError = true
      rawOwner = null
    }
    if (rawOwner === null && !gotError) {
      // Deleted on the web — drop stale mapping; this publish becomes a create
      try {
        const stale = publishedFileIdToString(itemId)
        removePublishedEntryByItemId(dataRoot, stale)
      } catch {
        // best-effort prune
      }
      itemId = null
    } else {
      const owner = rawOwner?.owner?.accountId ?? null
      if (owner !== me) {
        throw new WorkshopError(WORKSHOP_NOT_OWNER_CODE, '只能更新自己发布的市场内容')
      }
    }
  }
  if (itemId === null) {
    // Self-heal: map lost (machine switch) — match our own published item by
    // title/slug and resume update. Best-effort: failure → plain create.
    try {
      const page = await steam.workshop.getUserItems(1, me, 0, 0, 0, {
        creator: STEAM_APP_ID,
        consumer: STEAM_APP_ID,
      })
      const norm = (s: string): string => s.trim().toLowerCase()
      const mine = (page?.items ?? []).find(
        (it) => it != null && (norm(it.title) === norm(title) || norm(it.title) === norm(slug)),
      )
      if (mine) {
        itemId = mine.publishedFileId
        writePublishedId(dataRoot, kind, slug, publishedFileIdToString(itemId))
      }
    } catch {
      // degrade to createItem — self-heal must not break the main path
    }
  }

  // NOTE: an agreement-pending marker never blocks a retry. It is a hint that a
  // PREVIOUS attempt hit the gate, not a lock — the user may have accepted the
  // Steam Workshop Legal Agreement since. The retry proceeds to create/update
  // and the marker is only re-armed if Steam still reports the agreement.
  const staging = stageWorkshopPackage(kind, slug, contentPath)
  let created = false
  let needsAgree = false
  try {
    if (itemId === null) {
      try {
        const createdItem = await steam.workshop.createItem(STEAM_APP_ID)
        itemId = createdItem.itemId
        // Persist NOW so a failed update still knows this id next run.
        writePublishedId(dataRoot, kind, slug, publishedFileIdToString(itemId))
        created = true
        if (createdItem.needsToAcceptAgreement === true) {
          setAgreementPending(dataRoot)
          throw new WorkshopError(
            WORKSHOP_NEEDS_AGREEMENT_CODE,
            '请先在 Steam 接受工坊法律协议',
            WORKSHOP_AGREEMENT_URL,
          )
        }
        needsAgree = needsAgree || createdItem.needsToAcceptAgreement
      } catch (e) {
        console.error('[workshop] raw steamworks error for', kind, slug, ':', e instanceof Error ? e.message : String(e))
        if (isWorkshopAgreementError(e)) {
          // orphan possible only first-ever attempt, Steam-side — createItem already created numeric placeholder
          setAgreementPending(dataRoot)
          throw new WorkshopError(
            WORKSHOP_NEEDS_AGREEMENT_CODE,
            '请先在 Steam 接受工坊法律协议',
            WORKSHOP_AGREEMENT_URL,
          )
        }
        throw e
      }
    }

    // updateItem throws → map entry already persisted, leave it.
    let updated: { needsToAcceptAgreement?: boolean }
    try {
      updated = await steam.workshop.updateItem(
        itemId,
        {
          title,
          description,
          changeNote:
            args.changeNote?.trim() || (created ? 'Initial upload' : 'Update from Fatiao'),
          contentPath: staging,
          tags,
          visibility,
          ...(previewPath ? { previewPath } : {}),
        },
        STEAM_APP_ID,
      )
    } catch (e) {
      console.error('[workshop] raw steamworks error for', kind, slug, ':', e instanceof Error ? e.message : String(e))
      if (isWorkshopAgreementError(e)) {
        setAgreementPending(dataRoot)
        throw new WorkshopError(
          WORKSHOP_NEEDS_AGREEMENT_CODE,
          '请先在 Steam 接受工坊法律协议',
          WORKSHOP_AGREEMENT_URL,
        )
      }
      throw e
    }
    needsAgree = needsAgree || Boolean(updated.needsToAcceptAgreement)
    if (updated.needsToAcceptAgreement === true) {
      setAgreementPending(dataRoot)
      throw new WorkshopError(
        WORKSHOP_NEEDS_AGREEMENT_CODE,
        '请先在 Steam 接受工坊法律协议',
        WORKSHOP_AGREEMENT_URL,
      )
    }
    clearAgreementPending(dataRoot)
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }

  return {
    itemId: publishedFileIdToString(itemId),
    created,
    needsToAcceptAgreement: needsAgree,
    agreementUrl: WORKSHOP_AGREEMENT_URL,
  }
}

/**
 * Bot half of `publishWorkshopItem`. Stages the bot package, then runs the same
 * create/update/agreement flow as a skill or plugin, keyed `bot:<botId>` in the
 * published map. Kept separate so the staging failure path can clean up before
 * any Steam call.
 */
async function publishBotWorkshopItem(
  dataRoot: string,
  steam: AsyncWorkshopClient,
  args: PublishArgs,
): Promise<PublishResult> {
  const { slug } = args
  const staged = stageBotWorkshopPackage(dataRoot, slug, {
    ...(args.title !== undefined ? { title: args.title } : {}),
    ...(args.description !== undefined ? { description: args.description } : {}),
  })
  const title = (args.title?.trim() || staged.manifest.name || slug).slice(0, 128)
  const description = (args.description ?? redactBotText(staged.manifest.description) ?? '').slice(0, 8000)
  const tags = buildWorkshopTags('bot', args.extraTags)
  let previewPath: string | undefined
  if (args.previewPath) {
    const ok = validatePreviewPath(args.previewPath)
    if (!ok) {
      rmSync(staged.staging, { recursive: true, force: true })
      throw new WorkshopError('E_WORKSHOP_INVALID', 'preview must be an existing jpg/png/gif file')
    }
    previewPath = ok
  }
  const visibility =
    args.visibility === UGC_VISIBILITY_FRIENDS || args.visibility === UGC_VISIBILITY_PRIVATE
      ? args.visibility
      : UGC_VISIBILITY_PUBLIC
  let itemId: bigint | null = null
  let created = false
  let needsAgree = false
  try {
    const existingRaw = readPublishedMap(dataRoot)[publishedMapKey('bot', slug)]
    if (existingRaw !== undefined) {
      itemId = parsePublishedFileId(existingRaw)
      const me = (await steam.localplayer.getSteamId()).accountId
      let rawOwner: { owner?: { accountId: number } } | null | undefined
      let gotError = false
      try {
        rawOwner = (await steam.workshop.getItem(itemId)) as unknown as
          | { owner?: { accountId: number } }
          | null
      } catch {
        gotError = true
        rawOwner = null
      }
      if (rawOwner === null && !gotError) {
        removePublishedEntryByItemId(dataRoot, publishedFileIdToString(itemId))
        itemId = null
      } else if ((rawOwner?.owner?.accountId ?? null) !== me) {
        throw new WorkshopError(WORKSHOP_NOT_OWNER_CODE, '只能更新自己发布的市场内容')
      }
    }
    if (itemId === null) {
      const createdItem = await steam.workshop.createItem(STEAM_APP_ID)
      itemId = createdItem.itemId
      // Persist NOW so a failed update still knows this id next run.
      writePublishedId(dataRoot, 'bot', slug, publishedFileIdToString(itemId))
      created = true
      if (createdItem.needsToAcceptAgreement === true) {
        setAgreementPending(dataRoot)
        throw new WorkshopError(
          WORKSHOP_NEEDS_AGREEMENT_CODE,
          '请先在 Steam 接受工坊法律协议',
          WORKSHOP_AGREEMENT_URL,
        )
      }
      needsAgree = needsAgree || createdItem.needsToAcceptAgreement
    }
    const updated = await steam.workshop.updateItem(
      itemId,
      {
        title: redactBotText(title).slice(0, 128),
        description: redactBotText(description).slice(0, 8000),
        changeNote: redactBotText(args.changeNote?.trim() || (created ? 'Initial upload' : 'Update from Fatiao')).slice(0, 8000),
        contentPath: staged.staging,
        tags,
        visibility,
        ...(previewPath ? { previewPath } : {}),
      },
      STEAM_APP_ID,
    )
    needsAgree = needsAgree || Boolean(updated.needsToAcceptAgreement)
    if (updated.needsToAcceptAgreement === true) {
      setAgreementPending(dataRoot)
      throw new WorkshopError(
        WORKSHOP_NEEDS_AGREEMENT_CODE,
        '请先在 Steam 接受工坊法律协议',
        WORKSHOP_AGREEMENT_URL,
      )
    }
    clearAgreementPending(dataRoot)
  } catch (err) {
    if (isWorkshopAgreementError(err)) {
      setAgreementPending(dataRoot)
      throw new WorkshopError(
        WORKSHOP_NEEDS_AGREEMENT_CODE,
        '请先在 Steam 接受工坊法律协议',
        WORKSHOP_AGREEMENT_URL,
      )
    }
    throw err
  } finally {
    rmSync(staged.staging, { recursive: true, force: true })
  }
  return {
    itemId: publishedFileIdToString(itemId),
    created,
    needsToAcceptAgreement: needsAgree,
    agreementUrl: WORKSHOP_AGREEMENT_URL,
  }
}
