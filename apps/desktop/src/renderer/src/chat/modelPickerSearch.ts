/**
 * Pure search + provider filter for the composer's model dropdown (`ModelPicker`).
 *
 * WHY THIS IS A SEPARATE, PURE MODULE
 * ────────────────────────────────────
 * Once a user signs into several OAuth providers the composer's model list is dozens
 * of rows tall, so the dropdown carries a pinned search field AND a compact provider
 * filter at the top. The filtering rules themselves are the only part with a truth
 * table worth pinning, and they must be testable without a DOM:
 * `modelPickerSearch.selfcheck.mjs` drives these functions directly (offline, no
 * React, no Electron) and then checks the source contracts that wire them in.
 *
 * THE RULES THAT MATTER
 *   · the query is matched as whitespace-separated TOKENS, every token must appear in
 *     the haystack (`label` + the `providerId::modelId` value with the separator turned
 *     into a space), so `"deepseek flash"` and `"minimax-oauth"` both work;
 *   · the optional provider filter is combined with the text query as AND
 *     (`selectedProviderId` is empty/omitted = all providers, backward compatible);
 *   · the add-model sentinel row (`__fatiao_add_model__`) is NEVER filtered out and
 *     always stays last: "no model matches" must not also hide the only row that leads
 *     to Settings → Model. The picker paints its own empty-state line beside it.
 */
import { isAddModelValue, OAUTH_LOGIN_MODEL_PREFIX } from './composerModelOptions'

export interface ModelPickerFilterResult<T extends { value: string; label: string }> {
  /** The rows to paint: matched model rows (input order) then the add-model rows. */
  options: T[]
  /** How many MODEL rows matched (the add-model sentinel never counts). */
  matchCount: number
  /** Whether any filter (text query or provider) was actually applied. */
  hasQuery: boolean
  /** Whether any filter (text query or provider) was actually applied. */
  hasFilter: boolean
}

export interface ModelPickerProvider {
  id: string
  label: string
}

type ProviderOptionShape = {
  value: string
  label: string
  providerId?: string
  providerLabel?: string
}

/** Split a raw query into normalized, non-empty lowercase tokens. */
function queryTokens(rawQuery: string): string[] {
  const normalized = typeof rawQuery === 'string' ? rawQuery : ''
  return normalized
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0)
}

/** Provider id encoded by `providerId::modelId` (or the OAuth login sentinel). */
function providerIdFromValue(value: unknown): string {
  if (typeof value !== 'string') return ''
  let rest = value
  if (rest.startsWith(OAUTH_LOGIN_MODEL_PREFIX)) rest = rest.slice(OAUTH_LOGIN_MODEL_PREFIX.length)
  const sep = rest.indexOf('::')
  return sep > 0 ? rest.slice(0, sep) : ''
}

/** Provider display name already present as a label prefix (`Provider / Model`). */
function providerLabelFromLabel(label: unknown, fallback: string): string {
  if (typeof label !== 'string') return fallback
  const dot = label.indexOf(' · ')
  const slash = label.indexOf(' / ')
  let at = -1
  if (dot >= 0 && slash >= 0) at = Math.min(dot, slash)
  else at = dot >= 0 ? dot : slash
  if (at <= 0) return fallback
  const prefix = label.slice(0, at).trim()
  return prefix || fallback
}

/**
 * Extract the unique providers present in the current non-add-model options,
 * preserving first-seen order.
 *
 * `id` comes from `option.providerId` when present, otherwise from the option value
 * (`providerId::modelId` or the OAuth login sentinel). `label` comes from
 * `option.providerLabel` when present, otherwise from the `Provider · Model` /
 * `Provider / Model` prefix already in the label, falling back to the provider id.
 */
export function extractModelPickerProviders(
  options: readonly ProviderOptionShape[],
): ModelPickerProvider[] {
  const rows = Array.isArray(options) ? options : []
  const seen = new Set<string>()
  const providers: ModelPickerProvider[] = []
  for (const option of rows) {
    if (!option || isAddModelValue(option.value)) continue
    const explicitId = typeof option.providerId === 'string' ? option.providerId.trim() : ''
    const id = explicitId || providerIdFromValue(option.value)
    if (!id || seen.has(id)) continue
    seen.add(id)
    const explicitLabel =
      typeof option.providerLabel === 'string' ? option.providerLabel.trim() : ''
    const label = explicitLabel || providerLabelFromLabel(option.label, id)
    providers.push({ id, label })
  }
  return providers
}

/** The searchable text of one row: its label plus `providerId::modelId` as words. */
function haystackOf(option: { value: string; label: string }): string {
  const label = typeof option.label === 'string' ? option.label : ''
  const value = typeof option.value === 'string' ? option.value.replace(/::/g, ' ') : ''
  return `${label} ${value}`.toLowerCase()
}

/** The provider a model row belongs to: explicit `providerId`, else parsed value. */
function providerIdOf(option: ProviderOptionShape): string {
  const explicit = typeof option.providerId === 'string' ? option.providerId.trim() : ''
  return explicit || providerIdFromValue(option.value)
}

/**
 * Filter the dropdown rows by `rawQuery` and optional `selectedProviderId`.
 *
 * An empty/whitespace query with no provider filter returns every row untouched (a
 * copy, so callers can never mutate the prop array) and reports `hasQuery: false`.
 * Otherwise every model row matching the provider (when one is selected) AND ALL query
 * tokens is kept in input order, the add-model rows are appended after them, and
 * `matchCount` counts only the model rows.
 */
export function filterModelPickerOptions<T extends ProviderOptionShape>(
  options: readonly T[],
  rawQuery: string,
  selectedProviderId = '',
): ModelPickerFilterResult<T> {
  const rows = Array.isArray(options) ? options : []
  const tokens = queryTokens(rawQuery)
  const providerId = typeof selectedProviderId === 'string' ? selectedProviderId.trim() : ''
  const hasFilter = tokens.length > 0 || providerId !== ''
  if (!hasFilter) {
    return {
      options: [...rows],
      matchCount: rows.filter((option) => !isAddModelValue(option.value)).length,
      hasQuery: false,
      hasFilter: false,
    }
  }
  const models: T[] = []
  const addRows: T[] = []
  for (const option of rows) {
    if (isAddModelValue(option.value)) addRows.push(option)
    else models.push(option)
  }
  const matched = models.filter((option) => {
    if (providerId !== '' && providerIdOf(option) !== providerId) return false
    if (tokens.length === 0) return true
    const haystack = haystackOf(option)
    return tokens.every((token) => haystack.includes(token))
  })
  return {
    options: [...matched, ...addRows],
    matchCount: matched.length,
    hasQuery: true,
    hasFilter: true,
  }
}
