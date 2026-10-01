// phone/i18n.js — the pack's own bilingual string catalogue and the one lookup
// both halves resolve through.
//
// Why this module exists: the UI half gets `ctx.t` from the host (which knows the
// app locale), but the backend half is loaded in the Electron main process, where
// the host passes NO locale (see pluginRuntime / hostBridge — no locale is injected
// into service args). So the backend resolves the locale itself: the UI reports it
// on every service call, the backend remembers it in module state and persists it
// to <dataDir>/locale.json, and on a cold start with nothing ever reported it falls
// back to 'en'.
//
// The catalogue is DATA (locales.json); keys are bare (the host prefixes
// `plugin.<slug>.` when it registers the overlay). The backend reads the SAME file
// straight off disk, so both halves speak one vocabulary.

import { readFileSync } from 'node:fs'

const CATALOG = JSON.parse(readFileSync(new URL('./locales.json', import.meta.url), 'utf-8'))

export const CATALOG_LOCALES = ['zh', 'en']

/**
 * Map any locale tag onto the two the pack ships. `zh*` (incl. zh-hant) is
 * Chinese; anything else non-empty is English (matches the host's own product
 * rule in renderer/i18n/localizedText.ts). Empty/unknown → null, so callers
 * keep their own explicit default.
 */
export function normalizeLocale(locale) {
  const s = String(locale ?? '').trim()
  if (!s) return null
  return /^zh/i.test(s) ? 'zh' : 'en'
}

/** Exact catalogue entry, or null when the key is absent from both locales. */
export function lookup(key, locale) {
  const lang = normalizeLocale(locale) || 'zh'
  const table = CATALOG[lang] || {}
  if (Object.prototype.hasOwnProperty.call(table, key)) return table[key]
  const zhTable = CATALOG.zh || {}
  if (Object.prototype.hasOwnProperty.call(zhTable, key)) return zhTable[key]
  return null
}

/**
 * Translate one key. `{name}` placeholders are replaced globally (the host's
 * own `ctx.t` replaces only the first occurrence, so backend messages with a
 * repeated placeholder must not rely on it). A missing key returns the key
 * itself — callers that render to a user must supply their own fallback.
 */
export function t(key, params, locale = 'zh') {
  let s = lookup(key, locale)
  if (s == null) s = key
  if (params) {
    for (const k in params) {
      if (Object.prototype.hasOwnProperty.call(params, k)) s = s.split('{' + k + '}').join(String(params[k]))
    }
  }
  return s
}
