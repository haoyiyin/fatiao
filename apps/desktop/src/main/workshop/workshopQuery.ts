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
//   UGCQueryType.RankedByTotalUniqueSubscriptions = 12 (popularity — buries 0-sub new items)
//   RankedByLastUpdatedDate = 19 — newest/updated first, guarantees newly published visibility
//   RankedByPublicationDate = 1 — alternative; we use 19 so updates also bump.
//   UGCType.Items = 0
const UGC_QUERY_RANKED_BY_LAST_UPDATED = 19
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
      queryConfig?: { requiredTags?: string[]; cachedResponseMaxAge?: number },
    ) => Promise<{
      items: Array<WorkshopEntry | null | undefined>
      totalResults?: number
      returnedResults?: number
      wasCached?: boolean
    }>
    getItem?: (itemId: bigint) => Promise<WorkshopEntry | null>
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
  const marker = tag === 'skill' ? 'SKILL.md' : 'plugin.json'

  try {
    // Do not set cachedResponseMaxAge: omitting skips SetAllowCachedResponse
    // (fresh query). maxAge=0 would mean "any cached age OK" per Steamworks
    // SDK and would actually increase stale hits for newly-deleted items.
    const queryConfig = { requiredTags: [tag] }
    let raws: WorkshopEntry[] = []

    if (page !== undefined) {
      // Explicit page: preserve caller pagination contract (single page fetch)
      const res = await steam.workshop.getAllItems(
        page,
        UGC_QUERY_RANKED_BY_LAST_UPDATED,
        UGC_TYPE_ITEMS,
        STEAM_APP_ID,
        STEAM_APP_ID,
        queryConfig,
      )
      raws = (res.items ?? []).filter((x): x is WorkshopEntry => Boolean(x && (x as WorkshopEntry).publishedFileId != null)) as WorkshopEntry[]
    } else {
      // No page: paginate to surface low-sub new items that RankedByTotalUniqueSubscriptions hid.
      // Steam page size is fixed at 50; keep sort newest-first so new publish is on page 1,
      // but still merge all pages so full catalog (popular tail) remains visible.
      const MAX_PAGES = 5 // 250 items — enough for current catalog; growth → increase or add UI paging
      const seen = new Set<string>()
      for (let p = 1; p <= MAX_PAGES; p++) {
        const res = await steam.workshop.getAllItems(
          p,
          UGC_QUERY_RANKED_BY_LAST_UPDATED,
          UGC_TYPE_ITEMS,
          STEAM_APP_ID,
          STEAM_APP_ID,
          queryConfig,
        )
        const pageItems = (res.items ?? []).filter((x): x is WorkshopEntry => Boolean(x && (x as WorkshopEntry).publishedFileId != null)) as WorkshopEntry[]
        let added = 0
        for (const it of pageItems) {
          const key = String(it.publishedFileId)
          if (seen.has(key)) continue
          seen.add(key)
          raws.push(it)
          added++
        }
        const returned = res.returnedResults ?? pageItems.length
        const total = res.totalResults
        if (returned < 50) break // last page
        if (typeof total === 'number' && raws.length >= total) break
        if (added === 0) break // dedup stall
      }
    }

    // Optimistic merge: item we just published is on the web but UGC query can lag
    // due to Steam indexing. If our local publish map knows an itemId that the
    // query did not return, verify via getItem so it appears immediately.
    // If getItem returns null the item was deleted on the web (Steam omits it
    // from getAllItems and getItem resolves null) — prune the stale map entry
    // instead of injecting a ghost row (which would render as slug title +
    // itemId-as-description, i.e. "a string of numbers").
    try {
      const { readPublishedMap, removePublishedEntryByItemId } = await import('./workshopPublish')
      const map = readPublishedMap(dataRoot)
      const prefix = `${tag}:`
      const knownIds = new Set(raws.map((r) => String(r.publishedFileId)))
      for (const [k, v] of Object.entries(map)) {
        if (!k.startsWith(prefix)) continue
        if (knownIds.has(v)) continue
        if (typeof steam.workshop.getItem === 'function') {
          let it: WorkshopEntry | null = null
          let gotNull = false
          try {
            const res = await steam.workshop.getItem(BigInt(v))
            if (res === null) {
              gotNull = true
            } else if (res && (res as WorkshopEntry).publishedFileId != null) {
              it = res as WorkshopEntry
            } else if (res) {
              // Unexpected shape but treat as hydrated
              it = res as unknown as WorkshopEntry
            }
          } catch {
            // Transient Steam failure — keep map entry, do not prune/injet
            continue
          }
          if (gotNull) {
            // Deleted on the web — drop the stale mapping so the row disappears
            // on next list and the slug can be republished.
            try {
              removePublishedEntryByItemId(dataRoot, v)
            } catch {
              // best-effort prune
            }
            continue
          }
          if (it) {
            raws.unshift(it) // put own just-published at head
            knownIds.add(String(it.publishedFileId))
          }
        }
      }
    } catch {
      // publish map merge is best-effort only
    }

    const items: WorkshopItem[] = []
    for (const raw of raws) {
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
