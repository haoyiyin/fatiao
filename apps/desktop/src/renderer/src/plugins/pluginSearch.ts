/**
 * Search haystack for the plugin list, built from the SAME localized copy the
 * row renders.
 *
 * Why this exists (QA-1101 B1): `PluginsPanel` indexed the RAW manifest row
 * (`name`/`nameEn`/descriptions) while the row itself renders
 * `hydratePluginCopy(row, locale)` and then `pickLocalizedText`. A pack that
 * ships `"nav.title"` in `<pack>/locales.json` (agents ships "Agentes" for es)
 * therefore displayed a string the search box could not find: in Spanish the
 * row reads "Agentes" but typing `Agentes` matched 0 rows, while `Agents`
 * matched 2. The user could not find the row they were looking at.
 *
 * The fix is to add the hydrated, locale-resolved name/description to the
 * haystack. The bilingual raw pair stays in the haystack on purpose — searching
 * an English name under a non-English UI (and the other way round) is a
 * feature, not the bug — so this module only ADDS fields; it never drops any.
 *
 * Pure (no React, no electron, no window) so the whole chain
 * `<pack>/locales.json` → pluginLocaleText → hydratePluginCopy →
 * pickLocalizedText can be unit-checked in node.
 */
import { pickLocalizedText } from '../i18n/localizedText'
import { hydratePluginCopy } from './pluginLocaleText'

type BilingualRow = {
  slug?: string
  name?: string
  nameEn?: string
  description?: string
  descriptionEn?: string
}

/**
 * The name and the description exactly as the row paints them for `locale`,
 * i.e. run through the pack-locale overlay first and the zh-vs-en rule second.
 *
 * Undefined entries are allowed and ignored by `listQuery.matchesQuery`, so a
 * row with neither a name nor a description simply adds nothing.
 */
export function pluginShownSearchFields(
  row: BilingualRow | null | undefined,
  locale: string | undefined | null,
): Array<string | undefined> {
  if (!row || typeof row !== 'object') return []
  const shown = hydratePluginCopy(row, locale)
  return [
    pickLocalizedText(locale, shown.name, shown.nameEn),
    pickLocalizedText(locale, shown.description, shown.descriptionEn),
  ]
}
