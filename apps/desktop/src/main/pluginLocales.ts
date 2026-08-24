// pluginLocales.ts — pure node fs (no electron). Reads + validates locales.json
// so enabled plugins can expose i18n strings over IPC plugins:listLocales.
//
// locales.json is DATA ONLY: JSON.parse never eval. The manifest schema does
// NOT validate it (brick presence is enough there); the deep validation lives
// here.

import { existsSync, readFileSync, statSync } from 'fs'
import { join } from 'path'
import { LOCALE_CODE, readPluginManifestFile } from './pluginManifest'
import { listPlugins, resolvePluginDir } from './pluginsStore'

const MAX_LOCALE_FILE_BYTES = 256 * 1024
const MAX_KEY_LEN = 100
const MAX_VALUE_LEN = 2000
const MAX_ENTRIES_PER_LOCALE = 2000

export type PluginLocales = Record<string, Record<string, string>>

export type EnabledPluginLocales = {
  slug: string
  locales: PluginLocales
  hostLocales?: PluginLocales
}

/**
 * Reads + validates locales.json from a plugin dir. Returns null when the file
 * is missing. Throws on malformed/invalid data (fail-closed). Only JSON.parse
 * is used — never evaluated as code.
 */
function parseLocales(raw: unknown, label: string): PluginLocales {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`invalid ${label}: top-level must be an object`)
  }

  const out: PluginLocales = {}
  for (const [code, entries] of Object.entries(raw as Record<string, unknown>)) {
    if (!LOCALE_CODE.test(code)) {
      throw new Error(`invalid ${label}: bad locale code '${code}'`)
    }
    if (entries === null || typeof entries !== 'object' || Array.isArray(entries)) {
      throw new Error(`invalid ${label}: locale '${code}' must be an object of strings`)
    }
    const pairs = entries as Record<string, unknown>
    const pairCount = Object.keys(pairs).length
    if (pairCount > MAX_ENTRIES_PER_LOCALE) {
      throw new Error(
        `invalid ${label}: locale '${code}' has too many entries (max ${MAX_ENTRIES_PER_LOCALE})`,
      )
    }
    const map: Record<string, string> = {}
    for (const [key, val] of Object.entries(pairs)) {
      if (typeof key !== 'string' || key.length > MAX_KEY_LEN) {
        throw new Error(
          `invalid ${label}: locale '${code}' key must be a string ≤ ${MAX_KEY_LEN} chars`,
        )
      }
      if (typeof val !== 'string' || val.length > MAX_VALUE_LEN) {
        throw new Error(
          `invalid ${label}: locale '${code}' value must be a string ≤ ${MAX_VALUE_LEN} chars`,
        )
      }
      map[key] = val
    }
    out[code] = map
  }
  return out
}

function readLocaleFile(pluginDir: string, file: string): PluginLocales | null {
  const p = join(pluginDir, file)
  if (!existsSync(p)) return null

  const stat = statSync(p)
  if (typeof stat.size === 'number' && stat.size > MAX_LOCALE_FILE_BYTES) {
    throw new Error(`invalid ${file}: file exceeds 256 KB`)
  }

  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(p, 'utf-8'))
  } catch {
    throw new Error(`invalid ${file}: not valid JSON`)
  }

  return parseLocales(raw, file)
}

/**
 * Reads + validates locales.json from a plugin dir. Returns null when the file
 * is missing. Throws on malformed/invalid data (fail-closed). Only JSON.parse
 * is used — never evaluated as code.
 */
export function readPluginLocales(pluginDir: string): PluginLocales | null {
  return readLocaleFile(pluginDir, 'locales.json')
}

/**
 * Reads + validates hostLocales.json from a plugin dir. Same caps as
 * readPluginLocales (LOCALE_CODE, ≤2000 entries, key ≤100, value ≤2000,
 * JSON.parse only, fail-closed). Returns null when the file is missing.
 * Host chrome overrides use UNPREFIXED keys (whitelisted at the renderer).
 */
export function readHostLocales(pluginDir: string): PluginLocales | null {
  return readLocaleFile(pluginDir, 'hostLocales.json')
}

/**
 * Collects locales.json from every enabled disk plugin. Skips plugins with no
 * locales.json. A malformed locales.json throws (fail-closed: bad data must
 * not silently ship to the renderer).
 */
export function collectEnabledPluginLocales(dataRoot: string): EnabledPluginLocales[] {
  const out: EnabledPluginLocales[] = []
  for (const row of listPlugins(dataRoot)) {
    if (!row.enabled) continue
    const pluginDir = resolvePluginDir(dataRoot, row.slug)
    if (!pluginDir) continue
    const locales = readPluginLocales(pluginDir)
    // Host chrome overrides (unprefixed keys) require the 'i18n' brick — the
    // fail-closed gate. Brick absent → hostLocales ignored (undefined).
    const manifest = readPluginManifestFile(pluginDir)
    const hasI18nBrick = (manifest?.bricks ?? []).includes('i18n')
    const hostLocales = hasI18nBrick ? readHostLocales(pluginDir) ?? undefined : undefined
    if (locales || hostLocales) {
      out.push({ slug: row.slug, locales: locales ?? {}, hostLocales })
    }
  }
  return out
}
