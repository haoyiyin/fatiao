/**
 * Composer model dropdown sentinel row.
 *
 * The model Select always ends with an "add model" row that jumps to Settings → Model.
 * The sentinel value must NEVER enter the real options array: displayModelValue,
 * sendDisabled (`options.length >= 1`) and the context ring all read that array.
 */
import { getCurrentLocale, t } from '../i18n/i18n.ts'

export const ADD_MODEL_OPTION_VALUE = '__fatiao_add_model__'

/** Returns a NEW array — input untouched. The add row is appended last, always
 *  (0-model case included) and is never deduped away. */
export function withAddModelRow<T extends { label: string; value: string }>(
  options: T[],
  label: string,
): Array<T | { label: string; value: string }> {
  return [...options, { label, value: ADD_MODEL_OPTION_VALUE }]
}

export function isAddModelValue(v: string | undefined): boolean {
  return v === ADD_MODEL_OPTION_VALUE
}

export type ModelPickerBadge = { text: string; tone: 'discount' | 'free' | 'downgraded' }

/**
 * Sentinel prefix for FatiaoAI catalogue rows shown while signed out. Clicking one
 * jumps to Settings → Model → FatiaoAI Login; the value never enters the runnable
 * options array (so send/display/context-gauge cannot pick it by accident).
 */
export const OAUTH_LOGIN_MODEL_PREFIX = '__fatiao_oauth_login__::'

export function makeOAuthLoginModelValue(providerId: string, modelId: string): string {
  return `${OAUTH_LOGIN_MODEL_PREFIX}${providerId}::${modelId}`
}

export function parseOAuthLoginModelProvider(v: string | undefined): string | null {
  if (typeof v !== 'string' || !v.startsWith(OAUTH_LOGIN_MODEL_PREFIX)) return null
  const rest = v.slice(OAUTH_LOGIN_MODEL_PREFIX.length)
  const sep = rest.indexOf('::')
  if (sep <= 0) return null
  return rest.slice(0, sep)
}

export function isOAuthLoginModelValue(v: string | undefined): boolean {
  return parseOAuthLoginModelProvider(v) !== null
}

export function formatFatiaoAiDiscountBadge(
  meta?: { savingsPct?: number; isFree?: boolean } | null,
  locale?: string,
): ModelPickerBadge | undefined {
  if (!meta) return undefined
  const resolvedLocale = locale ?? getCurrentLocale()
  if (meta.isFree === true) return { text: t(resolvedLocale, 'composer.model.badge.free'), tone: 'free' }
  if (typeof meta.savingsPct === 'number' && Number.isFinite(meta.savingsPct)) {
    const pct = Math.round(meta.savingsPct)
    if (pct >= 100) return { text: t(resolvedLocale, 'composer.model.badge.free'), tone: 'free' }
    if (pct >= 1) return { text: t(resolvedLocale, 'composer.model.badge.discount', { pct: String(pct) }), tone: 'discount' }
  }
  return undefined
}

export function formatDowngradedBadge(locale?: string): ModelPickerBadge {
  const resolvedLocale = locale ?? getCurrentLocale()
  return { text: t(resolvedLocale, 'composer.model.badge.downgraded'), tone: 'downgraded' }
}
