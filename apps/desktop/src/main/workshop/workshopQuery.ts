/**
 * Steam workshop query — renderer-ready list path.
 *
 * Steam off → { available: false, items: [] }. Steam API throws are caught
 * fail-closed and never propagate into main. steamworks.js is loaded only
 * via getSteamClient() (lazy inside steamClient.ts), never at import time.
 */
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  getSteamClient,
  ITEM_STATE_SUBSCRIBED,
  publishedFileIdToString,
  STEAM_APP_ID,
} from './steamClient'
import { findSkillDirBySlug } from '../skillsStore'
import { getPlugin } from '../pluginsStore'
import { derivePackageSlug, hashPackageDir } from './workshopInstall'

export type WorkshopItem = {
  itemId: string // String(publishedFileId)
  title: string
  description?: string
  installed: boolean // true = Steam subscribed AND SoR copy matches content
  subscribed: boolean // true = Steam state bit 1 (subscribed) — bit 4 (installed) clears async
  slug?: string // only when folder readable + safe slug
}

// steamworks.js 0.4.0 client.d.ts enum values:
//   UGCQueryType.RankedByTotalUniqueSubscriptions = 12
//   UGCType.Items = 0
const UGC_QUERY_RANKED_BY_TOTAL_UNIQUE_SUBSCRIPTIONS = 12
const UGC_TYPE_ITEMS = 0

const SUBSCRIBED_BIT = ITEM_STATE_SUBSCRIBED

type WorkshopEntry = {
  publishedFileId: bigint | number | string
  title: string
  description?: string
}

/** Local structural view of the steamworks.js client — do not touch steamClient.ts. */
type WorkshopClient = {
  workshop: {
    getAllItems: (
      page: number,
      queryType: number,
      itemType: number,
      creatorAppId: number,
      consumerAppId: number,
      queryConfig?: { requiredTags?: string[] },
    ) => Promise<{ items: Array<WorkshopEntry | null | undefined> }>
    state: (itemId: bigint) => number
    installInfo: (itemId: bigint) => { folder: string } | null
  }
}

let loggedOnce = false

function logOnce(msg: string): void {
  if (loggedOnce) return
  loggedOnce = true
  console.warn(`[workshop] ${msg}`)
}

/**
 * Package root = marker at folder root, else exactly one real (non-symlink)
 * child dir that has the marker. No deep walk.
 */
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

export async function listWorkshopItems(
  dataRoot: string,
  tag: 'skill' | 'plugin',
  page?: number,
): Promise<{ available: boolean; items: WorkshopItem[] }> {
  const client = getSteamClient()
  if (client === null) return { available: false, items: [] }

  const steam = client as unknown as WorkshopClient
  const marker = tag === 'skill' ? 'SKILL.md' : 'PLUGIN.md'

  try {
    const res = await steam.workshop.getAllItems(
      page ?? 1,
      UGC_QUERY_RANKED_BY_TOTAL_UNIQUE_SUBSCRIPTIONS,
      UGC_TYPE_ITEMS,
      STEAM_APP_ID,
      STEAM_APP_ID,
      { requiredTags: [tag] },
    )

    const items: WorkshopItem[] = []
    for (const raw of res.items) {
      if (!raw || raw.publishedFileId == null) continue
      const id = BigInt(raw.publishedFileId)
      const subscribed = (steam.workshop.state(id) & SUBSCRIBED_BIT) !== 0
      const item: WorkshopItem = {
        itemId: publishedFileIdToString(id),
        title: raw.title,
        installed: false,
        subscribed,
      }
      if (raw.description) item.description = raw.description

      if (subscribed) {
        const info = steam.workshop.installInfo(id)
        if (info?.folder) {
          const root = resolvePackageRoot(info.folder, marker)
          if (root) {
            const slug = derivePackageSlug(root, info.folder, marker, tag === 'skill') ?? undefined
            if (slug) {
              item.slug = slug
              const inSor =
                tag === 'skill'
                  ? findSkillDirBySlug(dataRoot, slug)
                  : getPlugin(dataRoot, slug)
              if (inSor) {
                // Subscribed alone is not "installed" for the button label —
                // only mark installed when the SoR copy matches the subscribed content.
                try {
                  const existingRoot =
                    tag === 'skill'
                      ? (inSor as { path: string }).path
                      : join(dataRoot, 'agent', 'plugins', slug)
                  const a = hashPackageDir(root, marker)
                  const b = hashPackageDir(existingRoot, marker)
                  item.installed = a === b
                } catch {
                  item.installed = true
                }
              }
            }
          }
        }
      }
      items.push(item)
    }
    return { available: true, items }
  } catch (err) {
    logOnce(
      `workshop list failed: ${err instanceof Error ? err.message : String(err)}`,
    )
    return { available: false, items: [] }
  }
}
