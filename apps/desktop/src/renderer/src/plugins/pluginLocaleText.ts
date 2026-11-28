/**
 * Pack-declared display copy for the plugin list rows and the plugin detail
 * header.
 *
 * Why this exists: every pack ships `<pack>/locales.json` with its chrome copy
 * translated into the languages it declares (agents declares ja/ko/ru/vi/ar/es/
 * zh-hant and puts `"nav.title": "エージェント"` in the ja table, automation and
 * knowledge likewise), and the plugin UI loader already fetches those tables over
 * `plugins:listLocales`. The list row and the detail page, however, only ever
 * rendered the manifest's bilingual `name`/`nameEn` pair through
 * `pickLocalizedText`, which resolves to Chinese or English and nothing else —
 * so a ja/ko/ru/vi/ar/es/zh-hant reader saw the pack's English name even though
 * the pack ships the exact localized string for that language.
 *
 * The pack table is therefore a THIRD, HIGHER-priority source, but ONLY for a
 * locale the pack actually declares: with no table for the active locale (or no
 * non-empty value for the key), the caller keeps today's fields and today's
 * `pickLocalizedText` result verbatim. The zh-vs-en product rule inside
 * `localizedText.ts` is deliberately NOT touched — this module only decides
 * which strings get handed to it.
 *
 * The tables are filled by the plugin UI loader from the same fetch it already
 * performs for the i18n overlay (no new channel, no second round trip); the
 * panels subscribe to the version so a table that lands after mount still
 * re-renders them. This module is pure (no React, no electron, no window) so the
 * whole fallback chain is unit-testable in node.
 */

/** slug → locale → key → string, exactly the shape `plugins:listLocales` serves. */
export type PluginLocaleTables = Record<string, Record<string, Record<string, string>>>

let tables: PluginLocaleTables = {}
let version = 0
const listeners = new Set<() => void>()

function bump(): void {
  version += 1
  for (const cb of listeners) cb()
}

/** Replace the whole table set (the loader re-reads every enabled pack at once). */
export function setPluginLocaleTables(next: PluginLocaleTables | null | undefined): void {
  tables = {}
  if (next && typeof next === 'object') {
    for (const [slug, byLocale] of Object.entries(next)) {
      if (!slug || !byLocale || typeof byLocale !== 'object') continue
      const copy: Record<string, Record<string, string>> = {}
      for (const [locale, entries] of Object.entries(byLocale)) {
        if (!locale || !entries || typeof entries !== 'object') continue
        const strings: Record<string, string> = {}
        for (const [key, val] of Object.entries(entries)) {
          if (typeof val === 'string') strings[key] = val
        }
        copy[locale] = strings
      }
      tables[slug] = copy
    }
  }
  bump()
}

/** Drop every table (locale fetch failed / nothing enabled): back to the manifest pair. */
export function clearPluginLocaleTables(): void {
  tables = {}
  bump()
}

/** Bumped on every table change; panels pass it as the useSyncExternalStore snapshot. */
export function getPluginLocaleVersion(): number {
  return version
}

export function subscribePluginLocaleTables(cb: () => void): () => void {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}

/**
 * Locale keys to try for `locale`, most specific first: the exact code the UI
 * uses, its lowercase form, then the base language of a region tag ('ja-JP' →
 * 'ja'). Only keys the pack itself declares are ever returned, so an undeclared
 * locale never silently borrows another language's table.
 */
function localeCandidates(locale: string | undefined | null): string[] {
  const raw = String(locale ?? '').trim()
  if (!raw) return []
  const lower = raw.toLowerCase()
  const base = lower.split('-')[0]
  return [...new Set([raw, lower, base])].filter((c) => c.length > 0)
}

/**
 * The pack's own string for `key` in `locale`, or undefined when the pack
 * declares no table for that locale or no (non-blank) value for that key.
 */
export function pluginLocaleText(
  slug: string,
  key: string,
  locale: string | undefined | null,
): string | undefined {
  if (!slug || !key) return undefined
  const byLocale = tables[slug]
  if (!byLocale) return undefined
  for (const candidate of localeCandidates(locale)) {
    const entries = byLocale[candidate]
    if (!entries) continue
    const val = entries[key]
    if (typeof val === 'string' && val.trim() !== '') return val
  }
  return undefined
}

/**
 * Keys a pack may use for its display name, most canonical first. `nav.title` is
 * what the packs that pin a sidebar entry ship (agents, tavern, agent-phone);
 * `nav.label` is the same thing under the other name automation and knowledge
 * use; `page.title` / `title` cover packs whose panel title is the only name
 * they declare. Nothing is invented here — a pack that ships none of these
 * simply keeps the manifest pair.
 */
const TITLE_KEYS = ['nav.title', 'nav.label', 'page.title', 'title'] as const

/** Same ordering idea for the one-line description under the name. */
const DESCRIPTION_KEYS = ['page.subtitle', 'config.subtitle', 'desc', 'description', 'subtitle'] as const

function firstKey(
  slug: string,
  keys: readonly string[],
  locale: string | undefined | null,
): string | undefined {
  for (const key of keys) {
    const val = pluginLocaleText(slug, key, locale)
    if (val !== undefined) return val
  }
  return undefined
}

/** Pack-table title for `locale`, or undefined when the pack declares none. */
export function pluginLocaleTitle(
  slug: string,
  locale: string | undefined | null,
): string | undefined {
  return firstKey(slug, TITLE_KEYS, locale)
}

/** Pack-table description for `locale`, or undefined when the pack declares none. */
export function pluginLocaleDescription(
  slug: string,
  locale: string | undefined | null,
): string | undefined {
  return firstKey(slug, DESCRIPTION_KEYS, locale)
}

type BilingualFields = {
  slug?: string
  name?: string
  nameEn?: string
  description?: string
  descriptionEn?: string
}

/**
 * Overlay the pack's own copy for `locale` onto a manifest-shaped row.
 *
 * Both language slots are set to the pack value on purpose: the caller still
 * resolves the pair with `pickLocalizedText`, which reads the Chinese slot for a
 * `zh*` locale and the English slot for every other locale. Writing the pack
 * string into only one slot would therefore drop it for exactly the readers it
 * was translated for (a ja table value in the `name` slot is invisible to a ja
 * reader, who reads `nameEn`).
 *
 * Returns the input object unchanged when the pack declares nothing for this
 * locale, so today's rendering path is byte-for-byte what it was.
 */
export function hydratePluginCopy<T extends BilingualFields>(
  row: T,
  locale: string | undefined | null,
): T {
  const slug = row?.slug
  if (!slug) return row
  const title = pluginLocaleTitle(slug, locale)
  const description = pluginLocaleDescription(slug, locale)
  if (title === undefined && description === undefined) return row
  const out: T = { ...row }
  if (title !== undefined) {
    out.name = title
    out.nameEn = title
  }
  if (description !== undefined) {
    out.description = description
    out.descriptionEn = description
  }
  return out
}
