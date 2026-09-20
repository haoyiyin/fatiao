/**
 * Steam workshop query — renderer-ready list path.
 *
 * Steam off → { available: false, items: [] }. Steam API throws are caught
 * fail-closed and never propagate into main. steamworks.js is loaded only
 * via getSteamClient() (lazy inside steamClient.ts), never at import time.
 */
import {
  getWorkshopClientAsync,
  ITEM_STATE_SUBSCRIBED,
  publishedFileIdToString,
  STEAM_APP_ID,
  yieldToEventLoop,
} from './steamClient'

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
const queryCache = new Map<'skill' | 'plugin', { at: number; raws: WorkshopEntry[] }>()

/** Drop the cached query (publish/install/unsubscribe change what the list shows). */
export function invalidateWorkshopQueryCache(): void {
  queryCache.clear()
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
  tag: 'skill' | 'plugin',
  page?: number,
): Promise<{ available: boolean; items: WorkshopItem[] }> {
  const t0 = Date.now()
  const tPhases = { client: 0, query: 0, publish: 0, tail: 0, pages: 0 }
  const steam = await getWorkshopClientAsync()
  tPhases.client = Date.now() - t0
  if (steam === null) return { available: false, items: [] }

  try {
    // Do not set cachedResponseMaxAge: omitting skips SetAllowCachedResponse
    // (fresh query). maxAge=0 would mean "any cached age OK" per Steamworks
    // SDK and would actually increase stale hits for newly-deleted items.
    const queryConfig = { requiredTags: [tag] }
    const cached = queryCache.get(tag)
    const cacheFresh = cached !== undefined && Date.now() - cached.at < QUERY_CACHE_TTL_MS
    let raws: WorkshopEntry[] = []

    if (cacheFresh) {
      // Cached raws already include the publish-map merge performed when stored.
      raws = cached.raws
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
      raws = (res.items ?? []).filter((x): x is WorkshopEntry => Boolean(x && (x as WorkshopEntry).publishedFileId != null)) as WorkshopEntry[]
    } else {
      // No page: paginate to surface low-sub new items that RankedByTotalUniqueSubscriptions hid.
      // Steam page size is fixed at 50; keep sort newest-first so new publish is on page 1,
      // but still merge all pages so full catalog (popular tail) remains visible.
      const MAX_PAGES = 5 // 250 items — enough for current catalog; growth → increase or add UI paging
      const seen = new Set<string>()
      const tQ = Date.now()
      for (let p = 1; p <= MAX_PAGES; p++) {
        // Let the window paint between page blocks (each native call stalls the loop).
        await yieldToEventLoop()
        tPhases.pages++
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
      tPhases.query = Date.now() - tQ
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
    if (!cacheFresh) queryCache.set(tag, { at: Date.now(), raws })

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
      const subscribed = subscribedSet
        ? subscribedSet.has(String(id))
        : ((await steam.workshop.state(id)) & SUBSCRIBED_BIT) !== 0
      const item: WorkshopItem = {
        itemId: publishedFileIdToString(id),
        title: raw.title,
        installed: false,
        subscribed,
      }
      if (raw.description) item.description = raw.description
      items.push(item)
    }
    tPhases.tail = Date.now() - t0 - tPhases.client - tPhases.query
    timingLog(
      `list ${tag}${cacheFresh ? ' (cache)' : ''}`,
      t0,
      `client=${tPhases.client} query=${tPhases.query} pages=${tPhases.pages} raws=${raws.length} tail=${Math.max(0, tPhases.tail)}`,
    )
    return { available: true, items }
  } catch (err) {
    logOnce(
      `workshop list failed: ${err instanceof Error ? err.message : String(err)}`,
    )
    return { available: false, items: [] }
  }
}
