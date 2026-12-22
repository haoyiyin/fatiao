/**
 * OAuth model overrides — pure, secret-free data layer.
 *
 * Subscription providers discover their models at runtime, but the user must be
 * able to (a) add a model the discovery call missed, (b) override metadata for a
 * discovered model, and (c) hide a discovered model from the picker. This module
 * owns the persisted shape and the merge rules; it has **no Electron imports** and
 * no side effects, so the host CRUD layer, the settings schema and plain-node
 * selfchecks can all share exactly one implementation.
 *
 * Invariants worth protecting:
 *  - `id` is trimmed and may not contain `::`, because `settings/store.ts`
 *    `thinkingLevelKey()` uses `providerId::modelId` and a `::` inside a model id
 *    would alias another model's thinking-level preference.
 *  - Sanitizing never throws: a hand-edited `settings.json` costs only the bad
 *    field, never the whole profile (same policy as `thinkingLevels`).
 *  - Custom entries always win over a hidden discovered entry with the same id, so
 *    "add back a model I hid" needs no two-step state.
 */

import type { OAuthModelDef } from './types.js'

/** Wire API families a managed OAuth model may use. */
export type OAuthApiType = 'openai-completions' | 'openai-responses' | 'anthropic-messages'

const API_TYPES: readonly OAuthApiType[] = ['openai-completions', 'openai-responses', 'anthropic-messages']

/** Same cap as `isThinkingKeySegment`: keeps hostile settings.json keys small. */
const MAX_MODEL_ID_LENGTH = 200
const CONTROL_CHARS = /[\x00-\x1f\x7f]/
const CONTEXT_WINDOW_MIN = 4_096
const CONTEXT_WINDOW_MAX = 2_000_000
const MAX_TOKENS_MIN = 256
const MAX_TOKENS_MAX = 512_000
const DEFAULT_CUSTOM_CONTEXT_WINDOW = 128_000
const DEFAULT_CUSTOM_MAX_TOKENS = 16_384

/** A user-defined model added to a provider's discovered catalog. */
export interface OAuthCustomModelEntry {
  id: string
  name?: string
  api?: OAuthApiType
  reasoning?: boolean
  input?: Array<'text' | 'image'>
  contextWindow?: number
  maxTokens?: number
}

/** Per-provider user overrides, keyed by OAuth provider id. */
export interface OAuthProviderModelOverrides {
  customModels?: OAuthCustomModelEntry[]
  hiddenModelIds?: string[]
}

export type OAuthModelOverridesMap = Record<string, OAuthProviderModelOverrides>

/** One row the model-management UI renders (discovered or user-added). */
export interface OAuthManagedModelItem {
  id: string
  name: string
  api: OAuthApiType
  reasoning: boolean
  input: Array<'text' | 'image'>
  contextWindow: number
  maxTokens: number
  source: 'discovered' | 'custom'
  hidden: boolean
}

export interface MergedOAuthModelsResult {
  effectiveModels: OAuthModelDef[]
  managedItems: OAuthManagedModelItem[]
  discoveredCount: number
  customCount: number
  hiddenCount: number
}

// ── primitives ──

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isApiType(v: unknown): v is OAuthApiType {
  return typeof v === 'string' && (API_TYPES as readonly string[]).includes(v)
}

function isPositiveInteger(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v) && v > 0
}

function positiveIntegerInRange(v: unknown, min: number, max: number): number | undefined {
  if (!isPositiveInteger(v)) return undefined
  return v >= min && v <= max ? v : undefined
}

/**
 * A value usable as an OAuth model id.
 *
 * Rejecting `::` is load-bearing: `thinkingLevelKey` joins `providerId` and
 * `modelId` with it, so a model id containing `::` could be used to address a
 * different model's thinking-level entry. Control characters are rejected because
 * the id reaches prompts, logs and `settings.json`.
 */
export function isValidOAuthModelId(id: unknown): id is string {
  if (typeof id !== 'string') return false
  const trimmed = id.trim()
  if (trimmed.length < 1 || trimmed.length > MAX_MODEL_ID_LENGTH) return false
  if (trimmed.includes('::')) return false
  if (CONTROL_CHARS.test(trimmed)) return false
  return true
}

function isProviderKey(key: string): boolean {
  const trimmed = key.trim()
  return trimmed.length > 0
    && trimmed.length <= MAX_MODEL_ID_LENGTH
    && !trimmed.includes('::')
    && !CONTROL_CHARS.test(trimmed)
}

/** Valid, de-duplicated modalities; `undefined` when the field is not a list. */
function normalizeInputList(raw: unknown): Array<'text' | 'image'> | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: Array<'text' | 'image'> = []
  for (const v of raw) {
    if ((v === 'text' || v === 'image') && !out.includes(v)) out.push(v)
  }
  return out.length > 0 ? out : undefined
}

// ── sanitizing ──

function sanitizeCustomEntry(raw: unknown): OAuthCustomModelEntry | undefined {
  if (!isPlainObject(raw)) return undefined
  if (!isValidOAuthModelId(raw.id)) return undefined
  const entry: OAuthCustomModelEntry = { id: raw.id.trim() }

  if (typeof raw.name === 'string') {
    const name = raw.name.trim()
    if (name.length > 0) entry.name = name
  }
  if (isApiType(raw.api)) entry.api = raw.api
  if (typeof raw.reasoning === 'boolean') entry.reasoning = raw.reasoning

  const input = normalizeInputList(raw.input)
  if (input) entry.input = input

  const contextWindow = positiveIntegerInRange(raw.contextWindow, CONTEXT_WINDOW_MIN, CONTEXT_WINDOW_MAX)
  if (contextWindow !== undefined) entry.contextWindow = contextWindow

  const maxTokens = positiveIntegerInRange(raw.maxTokens, MAX_TOKENS_MIN, MAX_TOKENS_MAX)
  if (maxTokens !== undefined) entry.maxTokens = maxTokens

  return entry
}

function sanitizeProviderOverrides(raw: Record<string, unknown>): OAuthProviderModelOverrides | undefined {
  // Last write wins on duplicate ids: a later entry can correct an earlier one.
  const customById = new Map<string, OAuthCustomModelEntry>()
  if (Array.isArray(raw.customModels)) {
    for (const candidate of raw.customModels) {
      const entry = sanitizeCustomEntry(candidate)
      if (entry) customById.set(entry.id, entry)
    }
  }

  const hiddenModelIds: string[] = []
  const seenHidden = new Set<string>()
  if (Array.isArray(raw.hiddenModelIds)) {
    for (const candidate of raw.hiddenModelIds) {
      if (!isValidOAuthModelId(candidate)) continue
      const id = candidate.trim()
      if (seenHidden.has(id)) continue
      seenHidden.add(id)
      hiddenModelIds.push(id)
    }
  }

  const out: OAuthProviderModelOverrides = {}
  if (customById.size > 0) out.customModels = [...customById.values()]
  if (hiddenModelIds.length > 0) out.hiddenModelIds = hiddenModelIds
  return out.customModels || out.hiddenModelIds ? out : undefined
}

/**
 * Defensive normalizer for the persisted `oauthModelOverrides` field.
 *
 * Never throws and never rejects the surrounding settings object: malformed
 * provider keys and model entries are dropped individually, and a field that
 * sanitizes to nothing disappears instead of becoming an empty husk.
 */
export function sanitizeOAuthModelOverrides(raw: unknown): OAuthModelOverridesMap {
  const out: OAuthModelOverridesMap = {}
  if (!isPlainObject(raw)) return out
  for (const [providerKey, providerValue] of Object.entries(raw)) {
    try {
      if (!isProviderKey(providerKey)) continue
      if (!isPlainObject(providerValue)) continue
      const normalized = sanitizeProviderOverrides(providerValue)
      if (normalized) out[providerKey.trim()] = normalized
    } catch {
      // A single hostile entry must never fail the whole settings load.
    }
  }
  return out
}

// ── merging ──

function customEntryToDef(
  entry: OAuthCustomModelEntry,
  defaultApi: OAuthApiType,
  defaultCompat?: Record<string, unknown>,
): OAuthModelDef {
  const id = entry.id.trim()
  const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : id
  const input = normalizeInputList(entry.input)
  const def: OAuthModelDef = {
    id,
    name,
    api: isApiType(entry.api) ? entry.api : defaultApi,
    reasoning: typeof entry.reasoning === 'boolean' ? entry.reasoning : true,
    input: input ?? ['text', 'image'],
    contextWindow: isPositiveInteger(entry.contextWindow) ? entry.contextWindow : DEFAULT_CUSTOM_CONTEXT_WINDOW,
    maxTokens: isPositiveInteger(entry.maxTokens) ? entry.maxTokens : DEFAULT_CUSTOM_MAX_TOKENS,
  }
  if (defaultCompat !== undefined) def.compat = { ...defaultCompat }
  return def
}

function managedItemFromDef(
  def: OAuthModelDef,
  defaultApi: OAuthApiType,
  source: 'discovered' | 'custom',
  hidden: boolean,
): OAuthManagedModelItem {
  const id = def.id.trim()
  const name = typeof def.name === 'string' && def.name.trim() ? def.name.trim() : id
  return {
    id,
    name,
    api: isApiType(def.api) ? def.api : defaultApi,
    reasoning: typeof def.reasoning === 'boolean' ? def.reasoning : true,
    input: normalizeInputList(def.input) ?? ['text'],
    contextWindow: isPositiveInteger(def.contextWindow) ? def.contextWindow : DEFAULT_CUSTOM_CONTEXT_WINDOW,
    maxTokens: isPositiveInteger(def.maxTokens) ? def.maxTokens : DEFAULT_CUSTOM_MAX_TOKENS,
    source,
    hidden,
  }
}

/**
 * Merge discovered provider models with user overrides.
 *
 * Rules:
 *  - hidden discovered models stay in `managedItems` (`hidden: true`) but leave
 *    `effectiveModels`;
 *  - a custom entry with the same id as a discovered model replaces it, so there
 *    is exactly one row and no duplicate wire model;
 *  - a custom entry always un-hides its id, even if it is present in
 *    `hiddenModelIds` (add-back is a single operation).
 */
export function mergeOAuthProviderModels(
  discovered: readonly OAuthModelDef[],
  overrides: OAuthProviderModelOverrides | undefined,
  defaultApi: OAuthApiType,
  defaultCompat?: Record<string, unknown>,
): MergedOAuthModelsResult {
  const hiddenSet = new Set<string>()
  for (const candidate of overrides?.hiddenModelIds ?? []) {
    if (isValidOAuthModelId(candidate)) hiddenSet.add(candidate.trim())
  }

  const customById = new Map<string, OAuthCustomModelEntry>()
  for (const candidate of overrides?.customModels ?? []) {
    if (!isPlainObject(candidate) || !isValidOAuthModelId(candidate.id)) continue
    const id = candidate.id.trim()
    customById.set(id, { ...candidate, id })
  }

  const effectiveModels: OAuthModelDef[] = []
  const managedItems: OAuthManagedModelItem[] = []
  const seenDiscovered = new Set<string>()
  const emittedCustom = new Set<string>()
  let discoveredCount = 0

  for (const model of discovered) {
    if (!isPlainObject(model) || !isValidOAuthModelId(model.id)) continue
    const id = model.id.trim()
    if (seenDiscovered.has(id)) continue
    seenDiscovered.add(id)
    discoveredCount += 1

    const custom = customById.get(id)
    if (custom) {
      const def = customEntryToDef(custom, defaultApi, defaultCompat)
      effectiveModels.push(def)
      managedItems.push(managedItemFromDef(def, defaultApi, 'custom', false))
      emittedCustom.add(id)
      continue
    }

    const hidden = hiddenSet.has(id)
    const def: OAuthModelDef = {
      ...model,
      id,
      name: typeof model.name === 'string' && model.name.trim() ? model.name : id,
      ...(defaultCompat !== undefined
        ? { compat: { ...defaultCompat, ...(model.compat ?? {}) } }
        : {}),
    }
    if (!hidden) effectiveModels.push(def)
    managedItems.push(managedItemFromDef(def, defaultApi, 'discovered', hidden))
  }

  for (const [id, custom] of customById) {
    if (emittedCustom.has(id)) continue
    const def = customEntryToDef(custom, defaultApi, defaultCompat)
    effectiveModels.push(def)
    managedItems.push(managedItemFromDef(def, defaultApi, 'custom', false))
  }

  return {
    effectiveModels,
    managedItems,
    discoveredCount,
    customCount: customById.size,
    hiddenCount: managedItems.filter(item => item.hidden).length,
  }
}

// ── immutable mutation helpers (host CRUD in Wave 2) ──

function normalizeCurrent(
  current: OAuthProviderModelOverrides | undefined,
): { customModels: OAuthCustomModelEntry[]; hiddenModelIds: string[] } {
  const normalized = sanitizeProviderOverrides((current ?? {}) as Record<string, unknown>) ?? {}
  return {
    customModels: normalized.customModels ?? [],
    hiddenModelIds: normalized.hiddenModelIds ?? [],
  }
}

function buildOverride(
  customModels: OAuthCustomModelEntry[],
  hiddenModelIds: string[],
): OAuthProviderModelOverrides {
  const out: OAuthProviderModelOverrides = {}
  if (customModels.length > 0) out.customModels = customModels
  if (hiddenModelIds.length > 0) out.hiddenModelIds = hiddenModelIds
  return out
}

function invalidIdError(id: unknown): Error {
  return new Error(
    `Invalid OAuth model id ${JSON.stringify(id)}: expected a non-empty string of 1..${MAX_MODEL_ID_LENGTH} `
    + 'characters without "::" or control characters',
  )
}

/** Add or upsert a custom model and un-hide its id. Never mutates `current`. */
export function applyAddOAuthCustomModel(
  current: OAuthProviderModelOverrides | undefined,
  input: OAuthCustomModelEntry,
): OAuthProviderModelOverrides {
  if (!isPlainObject(input)) throw invalidIdError(undefined)
  if (!isValidOAuthModelId(input.id)) throw invalidIdError(input.id)
  const id = input.id.trim()
  const sanitized = sanitizeCustomEntry({ ...input, id })
  if (!sanitized) throw invalidIdError(input.id)

  const { customModels, hiddenModelIds } = normalizeCurrent(current)
  const index = customModels.findIndex(entry => entry.id === id)
  const nextCustomModels = index >= 0
    ? customModels.map((entry, i) => (i === index ? sanitized : entry))
    : [...customModels, sanitized]
  const nextHiddenModelIds = hiddenModelIds.filter(hiddenId => hiddenId !== id)
  return buildOverride(nextCustomModels, nextHiddenModelIds)
}

/**
 * Remove a model: a custom entry is deleted outright, while a discovered model is
 * hidden (deleting discovered data would be undone by the next discovery call).
 */
export function applyRemoveOAuthModel(
  current: OAuthProviderModelOverrides | undefined,
  modelId: string,
): { next: OAuthProviderModelOverrides; action: 'deleted_custom' | 'hidden_discovered' } {
  if (!isValidOAuthModelId(modelId)) throw invalidIdError(modelId)
  const id = modelId.trim()
  const { customModels, hiddenModelIds } = normalizeCurrent(current)

  if (customModels.some(entry => entry.id === id)) {
    return {
      next: buildOverride(customModels.filter(entry => entry.id !== id), hiddenModelIds),
      action: 'deleted_custom',
    }
  }

  const nextHiddenModelIds = hiddenModelIds.includes(id) ? hiddenModelIds : [...hiddenModelIds, id]
  return {
    next: buildOverride(customModels, nextHiddenModelIds),
    action: 'hidden_discovered',
  }
}

/**
 * Restore hidden models: one id when provided, otherwise the whole hidden set.
 * Custom models are never touched — hiding is a discovered-model concept.
 */
export function applyRestoreOAuthModel(
  current: OAuthProviderModelOverrides | undefined,
  modelId?: string,
): OAuthProviderModelOverrides {
  const { customModels, hiddenModelIds } = normalizeCurrent(current)
  if (modelId === undefined) return buildOverride(customModels, [])
  const id = typeof modelId === 'string' ? modelId.trim() : ''
  const nextHiddenModelIds = id.length > 0
    ? hiddenModelIds.filter(hiddenId => hiddenId !== id)
    : hiddenModelIds
  return buildOverride(customModels, nextHiddenModelIds)
}
