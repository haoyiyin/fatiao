/**
 * Steam workshop publish — create/update a workshop item for a local
 * skill/plugin package and persist the published-file map
 * (agent/workshop-published.json) so later runs update instead of re-create.
 *
 * No IPC here. Import-safe without Steam: getSteamClient is only called
 * inside publishWorkshopItem, never at module top-level.
 */
import {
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
} from './workshopInstall'
import {
  findSkillDirBySlug,
  parseFrontmatter,
  isSafeSlug as isSafeSkillSlug,
} from '../skillsStore'
import {
  resolvePluginDir,
  isSafeSlug as isSafePluginSlug,
} from '../pluginsStore'
import {
  getWorkshopClientAsync,
  STEAM_APP_ID,
  WORKSHOP_TAG_PLUGIN,
  WORKSHOP_TAG_SKILL,
  publishedFileIdToString,
  parsePublishedFileId,
  type AsyncWorkshopClient,
} from './steamClient'

export function buildWorkshopTags(kind: 'skill' | 'plugin', extraTags?: string[]): string[] {
  const extras = (extraTags ?? [])
    .map((s) => s.trim().toLowerCase())
    .filter(
      (s) =>
        s.length > 0 &&
        s.length <= 255 &&
        !s.includes(',') &&
        s !== WORKSHOP_TAG_SKILL &&
        s !== WORKSHOP_TAG_PLUGIN,
    )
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

export function publishedMapKey(kind: 'skill' | 'plugin', slug: string): string {
  return `${kind}:${slug}`
}

const MAP_KEY_RE = /^(skill|plugin):[a-z0-9]+(-[a-z0-9]+)*$/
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
  kind: 'skill' | 'plugin',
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
  cpSync(sourceDir, join(staging, slug), { recursive: true, dereference: false })
  if (kind === 'plugin') {
    // config.json = user secrets, data/ = the pack's runtime store (memory
    // entries, harness history, ...). Neither is package content: never upload them.
    rmSync(join(staging, slug, 'config.json'), { force: true })
    rmSync(join(staging, slug, 'data'), { recursive: true, force: true })
  }
  const packed = join(staging, slug)
  const bytes = stagedContentBytes(packed)
  if (bytes > WORKSHOP_MAX_CONTENT_BYTES) {
    rmSync(staging, { recursive: true, force: true })
    throw new WorkshopError(
      'E_WORKSHOP_INVALID',
      '内容超过 1 GB，无法上传到创意工坊',
    )
  }
  return staging
}

export type PublishArgs = {
  kind: 'skill' | 'plugin' // SoR / map key; Steam tag = kind (page-fixed)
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
  const safe = kind === 'skill' ? isSafeSkillSlug(slug) : isSafePluginSlug(slug)
  if (!safe) {
    throw new WorkshopError('E_WORKSHOP_INVALID', `unsafe ${kind} slug: ${JSON.stringify(slug)}`)
  }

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

  if (isAgreementPending(dataRoot)) {
    throw new WorkshopError(
      WORKSHOP_NEEDS_AGREEMENT_CODE,
      '请先在 Steam 接受工坊法律协议',
      WORKSHOP_AGREEMENT_URL,
    )
  }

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
