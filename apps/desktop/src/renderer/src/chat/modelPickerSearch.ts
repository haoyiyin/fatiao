/**
 * Pure search filter for the composer's model dropdown (`ModelPicker`).
 *
 * WHY THIS IS A SEPARATE, PURE MODULE
 * ────────────────────────────────────
 * Once a user signs into several OAuth providers the composer's model list is dozens
 * of rows tall, so the dropdown carries a pinned search field at the top. The filtering
 * rule itself is the only part of that with a truth table worth pinning, and it must be
 * testable without a DOM: `modelPickerSearch.selfcheck.mjs` drives this function
 * directly (offline, no React, no Electron) and then checks the source contracts that
 * wire it into the picker.
 *
 * THE TWO RULES THAT MATTER
 *   · the query is matched as whitespace-separated TOKENS, every token must appear in
 *     the haystack (`label` + the `providerId::modelId` value with the separator turned
 *     into a space), so `"deepseek flash"` and `"minimax-oauth"` both work;
 *   · the add-model sentinel row (`__fatiao_add_model__`) is NEVER filtered out and
 *     always stays last: "no model matches" must not also hide the only row that leads
 *     to Settings → Model. The picker paints its own empty-state line beside it.
 */
import { isAddModelValue } from './composerModelOptions'

export interface ModelPickerFilterResult<T extends { value: string; label: string }> {
  /** The rows to paint: matched model rows (input order) then the add-model rows. */
  options: T[]
  /** How many MODEL rows matched (the add-model sentinel never counts). */
  matchCount: number
  /** Whether a query was actually applied (`false` ⇒ the list is unfiltered). */
  hasQuery: boolean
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

/** The searchable text of one row: its label plus `providerId::modelId` as words. */
function haystackOf(option: { value: string; label: string }): string {
  const label = typeof option.label === 'string' ? option.label : ''
  const value = typeof option.value === 'string' ? option.value.replace(/::/g, ' ') : ''
  return `${label} ${value}`.toLowerCase()
}

/**
 * Filter the dropdown rows by `rawQuery`.
 *
 * An empty/whitespace query returns every row untouched (a copy, so callers can never
 * mutate the prop array) and reports `hasQuery: false`. Otherwise every model row whose
 * searchable text contains ALL query tokens is kept in input order, the add-model rows
 * are appended after them, and `matchCount` counts only the model rows.
 */
export function filterModelPickerOptions<T extends { value: string; label: string }>(
  options: readonly T[],
  rawQuery: string,
): ModelPickerFilterResult<T> {
  const rows = Array.isArray(options) ? options : []
  const tokens = queryTokens(rawQuery)
  if (tokens.length === 0) {
    return {
      options: [...rows],
      matchCount: rows.filter((option) => !isAddModelValue(option.value)).length,
      hasQuery: false,
    }
  }
  const models: T[] = []
  const addRows: T[] = []
  for (const option of rows) {
    if (isAddModelValue(option.value)) addRows.push(option)
    else models.push(option)
  }
  const matched = models.filter((option) => {
    const haystack = haystackOf(option)
    return tokens.every((token) => haystack.includes(token))
  })
  return { options: [...matched, ...addRows], matchCount: matched.length, hasQuery: true }
}
