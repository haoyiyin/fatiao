/**
 * Plugin chrome pins — where each factory plugin's UI seats are pinned.
 *
 * SoR lives at `<dataRoot>/agent/plugins/chrome.json`:
 *   { [storageKey]: { [seat]: boolean } }
 *
 * Pure node fs — no electron, no @fatiao/shared.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { readPluginManifestFile } from '../pluginManifest'

/** Known UI seats a plugin can be pinned to. */
export const PIN_SEATS = [
  'shell.nav.item',
  'settings.tab',
  'conversation.input.left',
] as const
export type PinSeat = (typeof PIN_SEATS)[number]

/** Pack plugin dir: `<dataRoot>/agent/plugins/<slug>`. */
function packDir(dataRoot: string, slug: string): string {
  return join(dataRoot, 'agent', 'plugins', slug)
}

/**
 * Default pins for the given pack slugs, declared in each pack's manifest
 * `pins` map (replaces the old host-side default-pins table). Only seats that
 * are actually declared `true` are returned. Unknown packs / missing or
 * invalid manifests contribute nothing.
 */
export function defaultPinsFromManifests(
  dataRoot: string,
  slugs: string[],
): Record<string, Record<string, boolean>> {
  const out: Record<string, Record<string, boolean>> = {}
  for (const slug of slugs) {
    const manifest = readPluginManifestFile(packDir(dataRoot, slug))
    if (!manifest?.pins) continue
    const seatMap: Record<string, boolean> = {}
    for (const seat of PIN_SEATS) {
      if (manifest.pins[seat] === true) seatMap[seat] = true
    }
    if (Object.keys(seatMap).length > 0) out[slug] = seatMap
  }
  return out
}

/** `^[a-z0-9]+(-[a-z0-9]+)*$` — mirrors skillsStore.isSafeSlug. */
const SAFE_SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/

function chromePath(dataRoot: string): string {
  return join(dataRoot, 'agent', 'plugins', 'chrome.json')
}

const seatSet = new Set<string>(PIN_SEATS)

/**
 * Read raw chrome pins. Missing file or invalid JSON → `{}`.
 * Unknown seats are dropped; unknown storageKeys are kept (pinWanted
 * only consults known seats).
 */
export function readChrome(dataRoot: string): Record<string, Record<string, boolean>> {
  const path = chromePath(dataRoot)
  if (!existsSync(path)) return {}
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf-8'))
  } catch {
    return {}
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
  const out: Record<string, Record<string, boolean>> = {}
  for (const [storageKey, seats] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof seats !== 'object' || seats === null || Array.isArray(seats)) continue
    const seatMap: Record<string, boolean> = {}
    for (const [seat, pinned] of Object.entries(seats as Record<string, unknown>)) {
      if (!seatSet.has(seat)) continue
      if (typeof pinned !== 'boolean') continue
      seatMap[seat] = pinned
    }
    out[storageKey] = seatMap
  }
  return out
}

/**
 * Whether `seat` should be pinned for `storageKey`.
 * Explicit chrome value wins; else default; else false.
 */
export function pinWanted(dataRoot: string, storageKey: string, seat: string): boolean {
  const chrome = readChrome(dataRoot)
  const explicit = chrome[storageKey]?.[seat]
  if (typeof explicit === 'boolean') return explicit
  const manifest = readPluginManifestFile(packDir(dataRoot, storageKey))
  return manifest?.pins?.[seat] === true
}

/**
 * Persist a pin. Throws if `seat` is not a known seat or `storageKey` is not
 * a safe slug. Merge into file; atomic write (temp then rename).
 */
export function setPin(
  dataRoot: string,
  storageKey: string,
  seat: string,
  pinned: boolean,
): void {
  if (!seatSet.has(seat)) throw new Error(`unknown pin seat: ${seat}`)
  if (!SAFE_SLUG.test(storageKey)) {
    throw new Error(`invalid pin storageKey: ${storageKey}`)
  }
  const chrome = readChrome(dataRoot)
  const seatMap = (chrome[storageKey] ??= {})
  seatMap[seat] = pinned
  const path = chromePath(dataRoot)
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp`
  writeFileSync(tmp, JSON.stringify(chrome, null, 2), 'utf-8')
  renameSync(tmp, path)
}
