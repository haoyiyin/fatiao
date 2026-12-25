/**
 * Steam workshop query — renderer-ready list path.
 *
 * Steam off → { available: false, items: [] }. Steam API throws are caught
 * fail-closed and never propagate into main. steamworks.js is loaded only
 * via getSteamClient() (lazy inside steamClient.ts), never at import time.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  getWorkshopClientAsync,
  ITEM_STATE_SUBSCRIBED,
  publishedFileIdToString,
  STEAM_APP_ID,
  yieldToEventLoop,
  type WorkshopKind,
} from './steamClient'
import {
  buildWorkshopItemSlugMap,
  filterAndTagWorkshopItems,
  isRetiredWorkshopPlugin,
} from './retiredWorkshopPlugins'
import { derivePackageSlug, readSubscriptions, resolvePackageRoot } from './workshopInstall'
import { resolveBundledCatalog } from './autoSubscribe'
import { readPublishedMap, removePublishedEntryByItemId } from './workshopPublish'

const SELF_DIR = dirname(fileURLToPath(import.meta.url))

export type WorkshopItem = {
  itemId: string // String(publishedFileId)
  title: string
  description?: string
  installed: boolean // list path does not compute this (false); SoR copy match is verified on import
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

let loggedOnce = false

/**
 * UGC queries are BLOCKING native calls on the Electron main thread (~0.4s per
 * page with the in-process macOS/Windows-x64 client). Cache the merged query
 * result briefly so repeat panel opens do not re-block; subscription flags are
 * still recomputed fresh on every call (getSubscribedItems is ~0ms).
 */
const QUERY_CACHE_TTL_MS = 60_000
// Steam page size is fixed at 50; 5 pages caps a huge catalog at 250 rows so one
// tab open cannot stall the window for N blocking queries (see fillQueryCache).
const MAX_PAGES = 5
// Spacing between the background page queries: each one blocks the main thread
// ~0.3-0.5s, so keep them from landing back to back after the fast first paint.
const FILL_PAGE_GAP_MS = 250

/** partial = the background fill has not merged the remaining pages yet. */
type QueryCacheEntry = { at: number; raws: WorkshopEntry[]; partial: boolean }
const queryCache = new Map<WorkshopKind, QueryCacheEntry>()
// Bumped by invalidate; an in-flight background fill stops writing once stale.
let cacheGeneration = 0

/** Drop the cached query (publish/install/unsubscribe change what the list shows). */
export function invalidateWorkshopQueryCache(): void {
  cacheGeneration++
  queryCache.clear()
}

type PageResult = {
  items?: Array<WorkshopEntry | null | undefined>
  returnedResults?: number
  totalResults?: number
}

function pageItems(res: PageResult): WorkshopEntry[] {
  return (res.items ?? []).filter((x): x is WorkshopEntry =>
    Boolean(x && (x as WorkshopEntry).publishedFileId != null),
  )
}

/**
 * Continue the paginated UGC query in the background. The first listWorkshopItems
 * call returns page 1 immediately so the tab paints in ~one query; this merges
 * pages 2..MAX_PAGES into the cache (the renderer re-fetches until hasMore clears).
 */
async function fillQueryCache(
  dataRoot: string,
  tag: WorkshopKind,
  gen: number,
): Promise<void> {
  const t0 = Date.now()
  const steam = await getWorkshopClientAsync()
  const entry = queryCache.get(tag)
  if (!steam || !entry) return
  const queryConfig = { requiredTags: [tag] }
  const seen = new Set(entry.raws.map((r) => String(r.publishedFileId)))
  try {
    for (let p = 2; p <= MAX_PAGES; p++) {
      await new Promise((resolve) => setTimeout(resolve, FILL_PAGE_GAP_MS))
      if (gen !== cacheGeneration) return
      await yieldToEventLoop()
      const res = (await steam.workshop.getAllItems(
        p,
        UGC_QUERY_RANKED_BY_LAST_UPDATED,
        UGC_TYPE_ITEMS,
        STEAM_APP_ID,
        STEAM_APP_ID,
        queryConfig,
      )) as PageResult
      if (gen !== cacheGeneration) return
      const items = pageItems(res)
      let added = 0
      for (const it of items) {
        const key = String(it.publishedFileId)
        if (seen.has(key)) continue
        seen.add(key)
        entry.raws.push(it)
        added++
      }
      const returned = res.returnedResults ?? items.length
      const total = res.totalResults
      if (returned < 50) break // last page
      if (typeof total === 'number' && entry.raws.length >= total) break
      if (added === 0) break // dedup stall
    }
    entry.partial = false
    entry.at = Date.now()
    timingLog(
      `list ${tag} (filled)`,
      t0,
      `pages=${MAX_PAGES} raws=${entry.raws.length}`,
    )
  } catch {
    // Best-effort: the partial list stays usable and the 60s TTL re-queries.
  }
}

/** Dev-only timing for the blocking Steam paths: FATIAO_WS_TIMING=1. */
function timingLog(label: string, startedAt: number, extra = ''): void {
  if (process.env.FATIAO_WS_TIMING === '1') {
    console.log(`[ws-timing] ${label} ${Date.now() - startedAt}ms${extra ? ' ' + extra : ''}`)
  }
}

function logOnce(msg: string): void {
  if (loggedOnce) return
  loggedOnce = true
  console.warn(`[workshop] ${msg}`)
}

export async function listWorkshopItems(
  dataRoot: string,
  tag: WorkshopKind,
  page?: number,
): Promise<{ available: boolean; items: WorkshopItem[]; hasMore: boolean }> {
  const t0 = Date.now()
  const tPhases = { client: 0, query: 0, publish: 0, tail: 0, pages: 0 }
  const steam = await getWorkshopClientAsync()
  tPhases.client = Date.now() - t0
  if (steam === null) return { available: false, items: [], hasMore: false }

  try {
    // Do not set cachedResponseMaxAge: omitting skips SetAllowCachedResponse
    // (fresh query). maxAge=0 would mean "any cached age OK" per Steamworks
    // SDK and would actually increase stale hits for newly-deleted items.
    const queryConfig = { requiredTags: [tag] }
    const cached = queryCache.get(tag)
    const cacheFresh = cached !== undefined && Date.now() - cached.at < QUERY_CACHE_TTL_MS
    let raws: WorkshopEntry[] = []
    let partial = false

    if (cacheFresh) {
      // Cached raws already include the publish-map merge performed when stored.
      raws = cached.raws
      partial = cached.partial
    } else if (page !== undefined) {
      // Explicit page: preserve caller pagination contract (single page fetch)
      await yieldToEventLoop()
      const res = await steam.workshop.getAllItems(
        page,
        UGC_QUERY_RANKED_BY_LAST_UPDATED,
        UGC_TYPE_ITEMS,
        STEAM_APP_ID,
        STEAM_APP_ID,
        queryConfig,
      )
      raws = pageItems(res)
    } else {
      // Lazy first page: one blocking query (~0.3s) so the tab paints fast;
      // the remaining pages merge in the background (hasMore -> renderer re-fetches).
      const tQ = Date.now()
      await yieldToEventLoop()
      tPhases.pages = 1
      const res = await steam.workshop.getAllItems(
        1,
        UGC_QUERY_RANKED_BY_LAST_UPDATED,
        UGC_TYPE_ITEMS,
        STEAM_APP_ID,
        STEAM_APP_ID,
        queryConfig,
      )
      raws = pageItems(res)
      partial = (res.returnedResults ?? raws.length) >= 50
      tPhases.query = Date.now() - tQ
    }

    // Local slug/publish/subscription maps are best-effort: a missing or
    // corrupt file must never fail the Steam query. Built fresh per call so
    // cached raw rows are always tagged and filtered consistently.
    let subscriptions: Record<string, { kind: string; slug: string }> = {}
    try {
      subscriptions = readSubscriptions(dataRoot)
    } catch {
      subscriptions = {}
    }
    let published: Record<string, string> = {}
    try {
      published = readPublishedMap(dataRoot)
    } catch {
      published = {}
    }
    let catalog: ReturnType<typeof resolveBundledCatalog> = null
    try {
      catalog = resolveBundledCatalog(
        (p) => readFileSync(p, 'utf-8'),
        existsSync,
        process.resourcesPath,
        SELF_DIR,
        process.cwd(),
      )
    } catch {
      catalog = null
    }
    const slugByItemId = buildWorkshopItemSlugMap({
      tag,
      subscriptions,
      published,
      catalog: catalog ?? undefined,
    })

    // Optimistic merge: item we just published is on the web but UGC query can lag
    // due to Steam indexing. If our local publish map knows an itemId that the
    // query did not return, verify via getItem so it appears immediately.
    // If getItem returns null the item was deleted on the web (Steam omits it
    // from getAllItems and getItem resolves null) — prune the stale map entry
    // instead of injecting a ghost row (which would render as slug title +
    // itemId-as-description, i.e. "a string of numbers").
    try {
      const prefix = `${tag}:`
      const knownIds = new Set(raws.map((r) => String(r.publishedFileId)))
      for (const [k, v] of Object.entries(published)) {
        if (!k.startsWith(prefix)) continue
        if (tag === 'plugin') {
          const pubSlug = k.slice(prefix.length)
          if (isRetiredWorkshopPlugin(v, pubSlug)) continue
        }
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
    if (!cacheFresh && page === undefined) {
      queryCache.set(tag, { at: Date.now(), raws, partial })
      if (partial) void fillQueryCache(dataRoot, tag, cacheGeneration)
    }

    // Subscribed bit: one batch call instead of a per-item state() round-trip.
    // If the batch call fails, fall back to per-item state() — must never
    // silently mark every item as unsubscribed.
    let subscribedSet: Set<string> | null = null
    try {
      const subs = await steam.workshop.getSubscribedItems()
      subscribedSet = new Set((subs ?? []).map((v) => String(v)))
    } catch {
      subscribedSet = null
    }

    const items: WorkshopItem[] = []
    for (const raw of raws) {
      if (!raw || raw.publishedFileId == null) continue
      const id = BigInt(raw.publishedFileId)
      const itemId = publishedFileIdToString(id)
      const subscribed = subscribedSet
        ? subscribedSet.has(String(id))
        : ((await steam.workshop.state(id)) & SUBSCRIBED_BIT) !== 0
      let slug = slugByItemId.get(itemId)
      if (tag === 'plugin' && !slug && subscribed) {
        try {
          const info = await steam.workshop.installInfo(id)
          const folder = info?.folder
          if (typeof folder === 'string' && folder) {
            const root = resolvePackageRoot(folder, 'plugin.json')
            if (root) {
              slug = derivePackageSlug(root, folder, 'plugin.json', false) ?? undefined
            }
          }
        } catch {
          // best-effort slug probe; retired official IDs are still dropped
        }
      }
      const item: WorkshopItem = {
        itemId,
        title: raw.title,
        installed: false,
        subscribed,
        ...(slug ? { slug } : {}),
      }
      if (raw.description) item.description = raw.description
      items.push(item)
    }
    const visibleItems = filterAndTagWorkshopItems(items, tag, slugByItemId)
    tPhases.tail = Date.now() - t0 - tPhases.client - tPhases.query
    timingLog(
      `list ${tag}${cacheFresh ? ' (cache)' : ''}`,
      t0,
      `client=${tPhases.client} query=${tPhases.query} pages=${tPhases.pages} raws=${raws.length} partial=${partial} tail=${Math.max(0, tPhases.tail)}`,
    )
    return { available: true, items: visibleItems, hasMore: partial }
  } catch (err) {
    logOnce(
      `workshop list failed: ${err instanceof Error ? err.message : String(err)}`,
    )
    return { available: false, items: [], hasMore: false }
  }
}
