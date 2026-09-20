/**
 * Steam workshop client — fail-closed lazy singleton.
 *
 * electron + steamworks.js are required lazily inside getSteamClient so
 * workshop.selfcheck.mjs can import this file for constants + parse/stringify
 * without loading electron or touching Steam.
 *
 * ARM64 Windows cannot load steamworks.js (win32-x64 native only). On that
 * host the main process talks to a separate x64 helper over JSONL RPC (see
 * steamHelper/). In helper mode getSteamClient() returns null and the
 * consumer-facing async APIs (getWorkshopClientAsync / isSteamAvailableAsync
 * / …) route through the helper. Win32-x64 / macOS / Linux keep the exact
 * in-process behavior as before.
 */
import { createRequire } from 'node:module'
import { resolveSteamHelperPaths } from './steamHelper/resolveHelperPaths'

// createRequire from this module so resolution follows the main bundle tree
// (steamworks.js stays external — native .node, loaded from the app dir).
// import.meta.url works in both the CJS bundle (rollup rewrites it) and the
// typeless-ESM selfcheck import.
const _require = createRequire(import.meta.url)

export const STEAM_APP_ID = 1416190
export const WORKSHOP_TAG_SKILL = 'skill'
export const WORKSHOP_TAG_PLUGIN = 'plugin'

// EItemState bits (Valve / steamworks.js client.d.ts)
export const ITEM_STATE_SUBSCRIBED = 1
export const ITEM_STATE_INSTALLED = 4
export const ITEM_STATE_NEEDS_UPDATE = 8
export const ITEM_STATE_DOWNLOADING = 16
export const ITEM_STATE_DOWNLOAD_PENDING = 32

/**
 * True only when the item is installed and Steam is not about to swap the
 * folder (needs-update / downloading / pending). `state & 4` alone copies
 * the stale folder.
 */
export function itemReadyToImport(state: number): boolean {
  return (
    (state & ITEM_STATE_INSTALLED) !== 0 &&
    (state & (ITEM_STATE_NEEDS_UPDATE | ITEM_STATE_DOWNLOADING | ITEM_STATE_DOWNLOAD_PENDING)) === 0
  )
}

/** Loose structural view of the steamworks.js client; call sites type each member they use. */
export type SteamClient = { [key: string]: unknown }

/**
 * Yield to the Electron main thread's event loop. In-process steamworks.js
 * calls block the main thread (UGC queries ~0.4s/page), so callers sprinkle
 * this between native calls to keep the window painting instead of beachballing.
 */
export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/**
 * Async workshop client used by consumers. Identical method shape whether it
 * wraps the in-process client (non-helper) or dispatches over the x64 helper
 * RPC (helper mode) — call sites are written once with `await`. BigInt ids
 * round-trip transparently (see steamHelper/protocol.ts).
 */
export interface AsyncWorkshopItem {
  publishedFileId: bigint | number | string
  title: string
  description?: string
}

export interface AsyncWorkshopClient {
  workshop: {
    getAllItems: (
      page: number,
      queryType: number,
      itemType: number,
      creatorAppId: number,
      consumerAppId: number,
      queryConfig?: { requiredTags?: string[]; cachedResponseMaxAge?: number },
    ) => Promise<{
      items: Array<AsyncWorkshopItem | null | undefined>
      totalResults?: number
      returnedResults?: number
      wasCached?: boolean
    }>
    getItem: (itemId: bigint) => Promise<AsyncWorkshopItem | null>
    state: (itemId: bigint) => Promise<number>
    installInfo: (itemId: bigint) => Promise<{ folder: string } | null>
    subscribe: (itemId: bigint) => Promise<void>
    unsubscribe: (itemId: bigint) => Promise<void>
    download: (itemId: bigint, highPriority: boolean) => Promise<void>
    getSubscribedItems: () => Promise<bigint[]>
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
    getUserItems: (
      page: number,
      accountId: number,
      listType: number,
      itemType: number,
      sortOrder: number,
      appIds: { creator?: number; consumer?: number },
    ) => Promise<{
      items: Array<{ publishedFileId: bigint; title: string } | null | undefined>
    }>
  }
  localplayer: {
    getSteamId: () => Promise<{ accountId: number }>
  }
}

type SteamworksJs = {
  init: (appId: number) => SteamClient | undefined
  restartAppIfNecessary: (appId: number) => boolean
}

let cached: SteamClient | null = null
let lastInitError: string | null = null
let attempted = false
let logged = false

function logOnce(msg: string): void {
  if (logged) return
  logged = true
  console.warn(`[steam] ${msg}`)
}

export function publishedFileIdToString(id: bigint | number | string): string {
  return String(id)
}

export function parsePublishedFileId(raw: string): bigint {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid published file id: ${JSON.stringify(raw)}`)
  }
  return BigInt(raw)
}

/**
 * True only when the ARM64 Windows main process must route every steamworks
 * call through the x64 helper. Mirrors resolveSteamHelperPaths' `dev`/`packaged`
 * modes (both are the ARM64-helper scenarios); `x64host` (win32-x64) and
 * `unsupported` (non-Windows) keep in-process loading.
 */
export function isHelperMode(): boolean {
  const mode = resolveSteamHelperPaths().mode
  return mode === 'dev' || mode === 'packaged'
}

/**
 * Lazy init, cached, never throws. Relaunch handoff happens BEFORE the
 * instance lock via maybeRelaunchViaSteam; here packaged and dev both just
 * init (dev steam_appid.txt is written by scripts/dev.mjs).
 *
 * In helper mode steamworks.js cannot load inside this process, so we never
 * attempt it — return null and let the async APIs route to the helper. The
 * in-process require is therefore NEVER executed on ARM64 Windows (it would
 * throw a native dlopen error).
 */
export function getSteamClient(): SteamClient | null {
  if (isHelperMode()) {
    logOnce(
      'Steam helper mode (ARM64 Windows): in-process steamworks.js cannot load; use the async Steam APIs (getWorkshopClientAsync etc.).',
    )
    return null
  }
  if (attempted) return cached
  attempted = true
  try {
    const steamworks = _require('steamworks.js') as SteamworksJs
    const client = steamworks.init(STEAM_APP_ID)
    if (!client) {
      cached = null
      lastInitError = 'steamworks.init returned no client (Steam not running?)'
      logOnce(lastInitError)
      return cached
    }
    cached = client
    lastInitError = null
  } catch (err) {
    cached = null
    lastInitError = err instanceof Error ? err.message : String(err)
    if (isSteamArchUnsupported()) {
      logOnce(`steam init failed (ARM64): ${lastInitError} — run via x64 Electron (pnpm dev:desktop)`)
    } else {
      logOnce(`steam init failed: ${lastInitError}`)
    }
  }
  return cached
}

export function getSteamInitError(): string | null {
  return lastInitError
}

export function isSteamArchUnsupported(): boolean {
  return lastInitError !== null && /Unsupported OS/i.test(lastInitError) && /arm64/i.test(lastInitError)
}

export function isSteamAvailable(): boolean {
  return getSteamClient() !== null
}

/**
 * Pure decision for the test-only Steam-relaunch escape hatch.
 *
 * Skipping is deliberately narrow: the env var must be the exact string `1`
 * (not `0`, `true`, `yes`, empty, padded, or unset) AND the app must be
 * packaged. A dev run is therefore unaffected — identical behaviour to before.
 * Kept pure (env + isPackaged in, boolean out) so it is unit-testable without
 * Electron; the caller passes the live `process.env` / `app.isPackaged`.
 */
export function shouldSkipSteamRelaunch(
  env: NodeJS.ProcessEnv | undefined,
  isPackaged: boolean,
): boolean {
  if (!isPackaged) return false
  return env?.FATIAO_SKIP_STEAM_RELAUNCH === '1'
}

/**
 * Packaged only. Call BEFORE requestSingleInstanceLock.
 * true → Steam is relaunching us; caller must app.quit() and not take the lock.
 * Dev / load fail → false (never throw). In helper mode returns false: the
 * relaunch check moves to maybeRelaunchViaSteamAsync (wired in Step 4).
 *
 * Test-only bypass: FATIAO_SKIP_STEAM_RELAUNCH=1 (packaged only) makes this
 * return false without touching Steam, so packaged smoke tests work on a
 * machine without Steam. See shouldSkipSteamRelaunch for the exact rule.
 */
export function maybeRelaunchViaSteam(): boolean {
  if (isHelperMode()) return false
  try {
    const { app } = _require('electron') as { app: { isPackaged: boolean } }
    if (!app.isPackaged) return false
    if (shouldSkipSteamRelaunch(process.env, app.isPackaged)) {
      console.warn(
        '[steam] FATIAO_SKIP_STEAM_RELAUNCH=1 — skipping Steam relaunch check (test only)',
      )
      return false
    }
    const steamworks = _require('steamworks.js') as SteamworksJs
    return Boolean(steamworks.restartAppIfNecessary(STEAM_APP_ID))
  } catch {
    return false
  }
}

// ── Helper-mode RPC error codes ──
// Centralized in @fatiao/shared (FatiaoErrorCode) so desktop + shared agree on
// the strings. Re-exported here for existing importers (workshopInstall.ts)
// WITHOUT pulling in helperHost (which imports 'electron' and must not load
// under the typeless selfcheck).
import { FatiaoErrorCode as SHARED_CODES } from '@fatiao/shared'
export const E_STEAM_HELPER_TIMEOUT = SHARED_CODES.STEAM_HELPER_TIMEOUT
export const E_STEAM_HELPER_MISSING = SHARED_CODES.STEAM_HELPER_MISSING
export const E_STEAM_HELPER_CRASHED = SHARED_CODES.STEAM_HELPER_CRASHED
export const E_STEAM_X64_DOWNLOAD_FAILED = SHARED_CODES.STEAM_X64_DOWNLOAD_FAILED

/** Wrap the in-process client into the async facade (non-helper path). */
function wrapWorkshopClient(client: SteamClient): AsyncWorkshopClient {
  const sc = client as unknown as {
    workshop: Record<string, (...args: any[]) => any>
    localplayer: Record<string, (...args: any[]) => any>
  }
  return {
    workshop: {
      getAllItems: (...args) => Promise.resolve(sc.workshop.getAllItems(...args)),
      getItem: (id) => Promise.resolve(sc.workshop.getItem?.(id) ?? null),
      state: (id) => Promise.resolve(sc.workshop.state(id)),
      installInfo: (id) => Promise.resolve(sc.workshop.installInfo(id)),
      subscribe: (id) => Promise.resolve(sc.workshop.subscribe(id)),
      unsubscribe: (id) => Promise.resolve(sc.workshop.unsubscribe(id)),
      download: (id, hp) => Promise.resolve(sc.workshop.download(id, hp)),
      getSubscribedItems: () => Promise.resolve(sc.workshop.getSubscribedItems()),
      createItem: (appId) => Promise.resolve(sc.workshop.createItem(appId)),
      updateItem: (itemId, d, appId) => Promise.resolve(sc.workshop.updateItem(itemId, d, appId)),
      getUserItems: (...args) => Promise.resolve(sc.workshop.getUserItems(...args)),
    },
    localplayer: {
      getSteamId: () => Promise.resolve(sc.localplayer.getSteamId()),
    },
  } as AsyncWorkshopClient
}

/** Build the async facade backed by the x64 helper RPC (helper-mode path). */
function makeHelperWorkshopClient(): AsyncWorkshopClient {
  const hostP = import('./steamHelper/helperHost')
  const rpc = async <T>(method: string, params?: unknown): Promise<T> => {
    const { steamHelperHost } = await hostP
    return steamHelperHost.call<T>(method, params)
  }
  return {
    workshop: {
      getAllItems: (page, queryType, itemType, creatorAppId, consumerAppId, queryConfig) =>
        rpc('getAllItems', { page, queryType, itemType, creatorAppId, consumerAppId, queryConfig }),
      getItem: (id) => rpc('getItem', { itemId: id }),
      state: (id) => rpc('getState', { itemId: id }),
      installInfo: (id) => rpc('getInstallInfo', { itemId: id }),
      subscribe: (id) => rpc('subscribe', { itemId: id }),
      unsubscribe: (id) => rpc('unsubscribe', { itemId: id }),
      download: (id, hp) => rpc('download', { itemId: id, highPriority: hp }),
      getSubscribedItems: () => rpc('getSubscribedItems'),
      createItem: (appId) => rpc('createItem', { appId }),
      updateItem: (itemId, updateDetails, appId) =>
        rpc('updateItem', { itemId, updateDetails, appId }),
      getUserItems: (page, accountId, listType, itemType, sortOrder, appIds) =>
        rpc('getUserItems', { page, accountId, listType, itemType, sortOrder, appIds }),
    },
    localplayer: {
      getSteamId: () => rpc('getSteamId'),
    },
  } as AsyncWorkshopClient
}

/**
 * Resolve a unified async workshop client, or null when Steam is unavailable.
 * Non-helper: the in-process client (wrapped). Helper mode: lazily spawn the
 * x64 helper, init it, and return the RPC-backed facade. A failed helper
 * spawn (missing/crashed) rejects with a SteamHelperError carrying the
 * matching E_STEAM_HELPER_* code; the consumer maps it to a WorkshopError.
 */
export async function getWorkshopClientAsync(): Promise<AsyncWorkshopClient | null> {
  if (!isHelperMode()) {
    const client = getSteamClient()
    if (!client) return null
    return wrapWorkshopClient(client)
  }
  const { steamHelperHost } = await import('./steamHelper/helperHost')
  const res = await steamHelperHost.call<{ ok?: boolean }>('init')
  if (!res || res.ok === false) return null
  return makeHelperWorkshopClient()
}

/** Helper-mode-aware availability check. */
export async function isSteamAvailableAsync(): Promise<boolean> {
  if (!isHelperMode()) return isSteamAvailable()
  try {
    const { steamHelperHost } = await import('./steamHelper/helperHost')
    const { available } = await steamHelperHost.call<{ available: boolean }>('status')
    return available
  } catch {
    return false
  }
}

/** Helper-mode-aware init error. */
export async function getSteamInitErrorAsync(): Promise<string | null> {
  if (!isHelperMode()) return getSteamInitError()
  try {
    const { steamHelperHost } = await import('./steamHelper/helperHost')
    const { initError } = await steamHelperHost.call<{ initError: string | null }>('getInitError')
    return initError
  } catch {
    return null
  }
}

/** Helper-mode-aware arch-unsupported detection (from the helper's own init throw). */
export async function isSteamArchUnsupportedAsync(): Promise<boolean> {
  const e = await getSteamInitErrorAsync()
  return e !== null && /Unsupported OS/i.test(e) && /arm64/i.test(e)
}

/** Helper-mode-aware relaunch check. Non-helper wraps the sync logic. */
export async function maybeRelaunchViaSteamAsync(): Promise<boolean> {
  if (!isHelperMode()) return maybeRelaunchViaSteam()
  try {
    const { steamHelperHost } = await import('./steamHelper/helperHost')
    const { restart } = await steamHelperHost.restartCheck()
    return Boolean(restart)
  } catch {
    return false
  }
}
