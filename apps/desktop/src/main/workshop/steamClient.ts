/**
 * Steam workshop client — fail-closed lazy singleton.
 *
 * electron + steamworks.js are required lazily inside getSteamClient so
 * workshop.selfcheck.mjs can import this file for constants + parse/stringify
 * without loading electron or touching Steam.
 */
import { createRequire } from 'node:module'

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
 * Lazy init, cached, never throws. Relaunch handoff happens BEFORE the
 * instance lock via maybeRelaunchViaSteam; here packaged and dev both just
 * init (dev steam_appid.txt is written by scripts/dev.mjs).
 */
export function getSteamClient(): SteamClient | null {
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
 * Packaged only. Call BEFORE requestSingleInstanceLock.
 * true → Steam is relaunching us; caller must app.quit() and not take the lock.
 * Dev / load fail → false (never throw).
 */
export function maybeRelaunchViaSteam(): boolean {
  try {
    const { app } = _require('electron') as { app: { isPackaged: boolean } }
    if (!app.isPackaged) return false
    const steamworks = _require('steamworks.js') as SteamworksJs
    return Boolean(steamworks.restartAppIfNecessary(STEAM_APP_ID))
  } catch {
    return false
  }
}
