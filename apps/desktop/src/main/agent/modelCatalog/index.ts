/**
 * Model catalog overlay — generated data + the merge/filter helpers the host and
 * the renderer share.
 *
 * WHY
 *   The app ships `@earendil-works/pi-ai@0.80.10` (pinned; upgrading pi is
 *   vetoed). Its built-in chat catalog is frozen at that release, so 设置 → 模型
 *   offered models that upstream has since retired and could not offer any model
 *   released afterwards. Two data files fix that without touching pi:
 *
 *     model-catalog-patch.mjs   — the only model ids pi's `applyModelsJson()`
 *                                  needs to ADD or OVERRIDE in `agent/models.json`
 *                                  (same id → overwrite, new id → append).
 *     model-catalog-retired.mjs — built-in ids that no longer exist upstream.
 *                                  models.json has no delete/hide field, so these
 *                                  are hidden by this module at the app's list
 *                                  exits instead.
 *
 *   `model-catalog-patch.mjs` carries a THIRD top-level key, `providersUserEndpoint`:
 *   provider entries (`azure`) whose ENDPOINT comes from the user (settings.json),
 *   not from the upstream catalog. They are written into models.json only while a
 *   valid endpoint is configured — pi's models.json schema requires a non-empty
 *   `baseUrl` on the provider, and an empty one would be rejected wholesale,
 *   taking the user's `custom_*` entries down with it.
 *
 *   Both files are ESM data modules, not .json, on purpose: they are reached
 *   transitively by selfchecks that run as plain `node <file>`, where a bare
 *   `import './x.json'` is a hard error (needs `with { type: 'json' }`).
 *
 *   Both are produced by `apps/desktop/scripts/gen-model-catalog-patch.mjs`
 *   from a newer pi-ai catalog dump, diffed against the pinned pi's own catalog.
 *   Do not hand-edit them; re-run the generator. `source` / `generatedAt` /
 *   `baseline` / `catalogGeneratedAt` inside each file record the provenance.
 *
 * KILL SWITCH
 *   `FATIAO_MODEL_CATALOG_PATCH=0` (also `false`/`no`/`off`) disables BOTH halves
 *   — nothing is written to models.json and no id is hidden — which is the full
 *   rollback: the app behaves exactly as it did before this feature existed.
 */

import patchData from './model-catalog-patch.mjs'
import retiredData from './model-catalog-retired.mjs'
import { normalizeAzureEndpoint } from './azureEndpoint'

/** One entry of `providers.<id>.models[]` in the patch file. */
export type ModelCatalogModelDefinition = {
  id: string
  name?: string
  /** pi api id — must be one the pinned pi can stream (see SUPPORTED_MODEL_APIS). */
  api: string
  /** Always `chat` in the generated file; image/classifier entries are filtered out. */
  type?: string
  baseUrl?: string
  reasoning?: boolean
  thinkingLevelMap?: Record<string, unknown>
  input?: readonly string[]
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number }
  contextWindow?: number
  maxTokens?: number
  compat?: Record<string, unknown>
  [key: string]: unknown
}

/**
 * A provider entry the pinned pi does NOT ship, created purely through
 * `models.json` (pi's `applyModelsJson` accepts a provider-level name/baseUrl/api
 * plus a model list, so a new provider needs no runtime code).
 */
export type ModelCatalogNewProvider = {
  name: string
  baseUrl: string
  api?: string
  /** `radius` is the one that needs it: the pinned pi ships radiusProvider + pi-messages. */
  oauth?: 'radius'
  models: ModelCatalogModelDefinition[]
}

/**
 * A provider whose base URL is NOT in the catalog: the user supplies the endpoint
 * (settings.json `azureEndpoint.endpoint`). The emitted models therefore carry no
 * `baseUrl` of their own — `applyModelCatalogPatch` adds the provider-level one.
 */
export type ModelCatalogEndpointProvider = {
  name: string
  api: string
  /** Same whitelisted chat definitions as `providersNew` — no `baseUrl` on purpose. */
  models: ModelCatalogModelDefinition[]
  /** Reserved for a gateway provider that needs oauth (none today). */
  oauth?: 'radius'
}

export type ModelCatalogPatchFile = {
  source: string
  generatedAt: string
  baseline: string
  catalogGeneratedAt?: string
  command: string
  /** Providers the pinned pi ALREADY knows — models are merged/overridden by id. */
  providers: Record<string, { models: ModelCatalogModelDefinition[] }>
  /**
   * Providers the pinned pi does NOT know, created from scratch through models.json.
   * `<providerId> → { name, baseUrl, api?, oauth?, models[] }`.
   */
  providersNew?: Record<string, ModelCatalogNewProvider>
  /**
   * Providers created from scratch through models.json whose `baseUrl` is the USER'S
   * endpoint — written only while that endpoint is configured and valid.
   * `<providerId> → { name, api, models[] }` (no `baseUrl` in the data).
   */
  providersUserEndpoint?: Record<string, ModelCatalogEndpointProvider>
}

export type ModelCatalogRetiredFile = {
  source: string
  generatedAt: string
  baseline: string
  catalogGeneratedAt?: string
  command: string
  retired: Record<string, string[]>
}

/** A user-visible model choice; kept in the list even when the id is retired. */
export type ModelSelection = { providerId: string; modelId: string }

/**
 * The chat apis the pinned pi (0.80.10) registers streaming implementations for.
 * Kept in sync with `getApiProviders()` of the installed pi — the selfcheck
 * asserts every entry here is registered there, and that the generated patch
 * only references these. `pi-messages` is the api of the `radius` gateway
 * provider, which the pinned pi ships as `radiusProvider`.
 */
export const SUPPORTED_MODEL_APIS: readonly string[] = Object.freeze([
  'anthropic-messages',
  'azure-openai-responses',
  'bedrock-converse-stream',
  'google-generative-ai',
  'google-vertex',
  'mistral-conversations',
  'openai-codex-responses',
  'openai-completions',
  'openai-responses',
  'pi-messages',
])

export const MODEL_CATALOG_PATCH_ENV = 'FATIAO_MODEL_CATALOG_PATCH'

export const MODEL_CATALOG_PATCH: ModelCatalogPatchFile = patchData

/** Provider ids whose models.json entry depends on a user-supplied endpoint. */
export const MODEL_CATALOG_ENDPOINT_PROVIDER_IDS: readonly string[] = Object.freeze(
  Object.keys(MODEL_CATALOG_PATCH.providersUserEndpoint ?? {}),
)

export const MODEL_CATALOG_RETIRED: ModelCatalogRetiredFile = retiredData

const NO_IDS: readonly string[] = Object.freeze([])

/** custom_* / plugin_* providers are user- or pack-owned — never patched or filtered. */
function isUserOwnedProvider(providerId: string): boolean {
  return providerId.startsWith('custom_') || providerId.startsWith('plugin_')
}

function truthy(value: string): boolean {
  const v = value.trim().toLowerCase()
  return !(v === '0' || v === 'false' || v === 'no' || v === 'off')
}

/** Overlay on unless explicitly switched off. Reads process.env by default. */
export function modelCatalogOverlayEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env[MODEL_CATALOG_PATCH_ENV]
  if (raw === undefined || raw === null) return true
  return truthy(String(raw))
}

/** Built-in ids retired upstream for this provider — `[]` for user-owned providers and unknown ones. */
export function retiredModelIds(providerId: string): readonly string[] {
  if (isUserOwnedProvider(providerId)) return NO_IDS
  return MODEL_CATALOG_RETIRED.retired[providerId] ?? NO_IDS
}

export function isModelRetired(
  providerId: string,
  modelId: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!modelCatalogOverlayEnabled(env)) return false
  const ids = retiredModelIds(providerId)
  return ids.length > 0 && ids.includes(modelId)
}

function asSelectionList(
  keep: ModelSelection | readonly ModelSelection[] | null | undefined,
): readonly ModelSelection[] {
  if (!keep) return NO_IDS as unknown as readonly ModelSelection[]
  return Array.isArray(keep) ? keep : [keep as ModelSelection]
}

function isKept(
  providerId: string,
  modelId: string,
  keep: ModelSelection | readonly ModelSelection[] | null | undefined,
): boolean {
  for (const sel of asSelectionList(keep)) {
    if (sel && sel.providerId === providerId && sel.modelId === modelId) return true
  }
  return false
}

/**
 * Drop retired ids for one provider.
 *
 * A currently selected model is NEVER dropped (the settings-backed selection
 * would leave the Select empty and the composer sending a model the picker no
 * longer shows). Everything else about retired ids is unchanged — they still
 * stream if something else references them, they are just not offered.
 */
export function filterRetiredModels<T extends { id: string }>(
  providerId: string,
  models: readonly T[],
  keep?: ModelSelection | readonly ModelSelection[] | null,
  env: Record<string, string | undefined> = process.env,
): T[] {
  const retired = modelCatalogOverlayEnabled(env) ? retiredModelIds(providerId) : NO_IDS
  if (retired.length === 0) return [...models]
  const hidden = new Set(retired)
  return models.filter((m) => !hidden.has(m.id) || isKept(providerId, m.id, keep))
}

/** Same as filterRetiredModels for `modelAuth:listModels` rows (they carry providerId). */
export function filterRetiredModelRows<T extends { providerId: string; id: string }>(
  rows: readonly T[],
  keep?: ModelSelection | readonly ModelSelection[] | null,
  env: Record<string, string | undefined> = process.env,
): T[] {
  if (!modelCatalogOverlayEnabled(env)) return [...rows]
  return rows.filter((r) => !isModelRetired(r.providerId, r.id, env) || isKept(r.providerId, r.id, keep))
}

function modelIdOf(entry: unknown): string | undefined {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined
  const id = (entry as { id?: unknown }).id
  return typeof id === 'string' && id.length > 0 ? id : undefined
}

/**
 * Merge the patch's model definitions into an existing `models[]` array:
 * same id → replace in place, new id → append. Order is a pure function of the
 * inputs, so re-running is a byte-identical no-op.
 */
export function mergeCatalogModels(
  existing: readonly unknown[],
  patchModels: readonly ModelCatalogModelDefinition[],
): unknown[] {
  const pending = new Map<string, ModelCatalogModelDefinition>()
  for (const def of patchModels) pending.set(def.id, def)
  const merged = existing.map((entry) => {
    const id = modelIdOf(entry)
    if (id === undefined || !pending.has(id)) return entry
    const replacement = pending.get(id) as ModelCatalogModelDefinition
    pending.delete(id)
    return replacement
  })
  for (const def of pending.values()) merged.push(def)
  return merged
}

/**
 * `providers[id]` as WE wrote it, i.e. safe to delete: the api matches the data's and
 * every model id is one the generated data ships. A hand-written entry that happens
 * to reuse the id (different api, or models we do not know) is never "ours" — it is
 * left exactly as the user saved it.
 */
function isOurEndpointEntry(
  current: unknown,
  entry: ModelCatalogEndpointProvider,
  generatedIds: ReadonlySet<string>,
): boolean {
  if (!current || typeof current !== 'object' || Array.isArray(current)) return false
  const obj = current as Record<string, unknown>
  if (obj.api !== entry.api) return false
  const models = obj.models
  if (!Array.isArray(models) || models.length === 0) return false
  for (const model of models) {
    const id = modelIdOf(model)
    if (id === undefined || !generatedIds.has(id)) return false
  }
  return true
}

/** Options for `applyModelCatalogPatch` — the user's endpoint per endpoint provider. */
export type ModelCatalogPatchOptions = {
  /** `<providerId> → raw endpoint string` ('' / absent = not configured). */
  endpointBaseUrls?: Record<string, string>
}

/**
 * Apply the generated patch to a models.json `providers` map. Returns a new map;
 * every other field of every provider entry is preserved, and `custom_*` /
 * `plugin_*` keys are never touched (the patch has no such keys, and the guard
 * keeps that true if the generated data is ever wrong).
 * No-op when the kill switch is set.
 *
 * `opts.endpointBaseUrls[id]` carries the USER'S endpoint for the
 * `providersUserEndpoint` class (`azure`). Three outcomes per such provider:
 *   · endpoint present and valid  → the provider entry is (re)written with the
 *     normalized URL as its provider-level `baseUrl` (pi cannot compose a model
 *     without one, and its schema forbids an empty string);
 *   · endpoint absent/invalid     → an existing entry is REMOVED, but only when it
 *     is ours (see `isOurEndpointEntry`); a foreign entry stays verbatim;
 *   · kill switch off             → neither write nor removal, like everywhere else.
 */
export function applyModelCatalogPatch(
  providers: Record<string, unknown>,
  env: Record<string, string | undefined> = process.env,
  opts: ModelCatalogPatchOptions = {},
): Record<string, unknown> {
  if (!modelCatalogOverlayEnabled(env)) return providers
  const next: Record<string, unknown> = { ...providers }
  for (const [providerId, entry] of Object.entries(MODEL_CATALOG_PATCH.providers)) {
    if (isUserOwnedProvider(providerId)) continue
    const models = entry?.models
    if (!Array.isArray(models) || models.length === 0) continue
    const current = next[providerId]
    const currentObj =
      current && typeof current === 'object' && !Array.isArray(current)
        ? (current as Record<string, unknown>)
        : {}
    const existingModels = Array.isArray(currentObj.models) ? currentObj.models : []
    next[providerId] = { ...currentObj, models: mergeCatalogModels(existingModels, models) }
  }
  // Providers the pinned pi does not ship: created from scratch through models.json
  // (pi's applyModelsJson needs a provider-level name + baseUrl; every other field
  // here is a constant of the upstream catalog). A user entry for the same id wins —
  // never rewrite a provider the user configured by hand.
  for (const [providerId, entry] of Object.entries(MODEL_CATALOG_PATCH.providersNew ?? {})) {
    if (isUserOwnedProvider(providerId)) continue
    if (!entry || !Array.isArray(entry.models) || entry.models.length === 0) continue
    const current = next[providerId]
    if (current !== undefined) continue
    next[providerId] = {
      name: entry.name,
      baseUrl: entry.baseUrl,
      ...(entry.api ? { api: entry.api } : {}),
      ...(entry.oauth ? { oauth: entry.oauth } : {}),
      models: mergeCatalogModels([], entry.models),
    }
  }
  // Providers whose baseUrl is the USER'S endpoint (settings.json → opts). Written
  // only while that endpoint is valid: models.json cannot hold a provider without a
  // baseUrl, and writing an invalid one would make pi discard the whole file.
  for (const [providerId, entry] of Object.entries(MODEL_CATALOG_PATCH.providersUserEndpoint ?? {})) {
    if (isUserOwnedProvider(providerId)) continue
    const models = entry?.models
    if (!Array.isArray(models) || models.length === 0) continue
    const configured = opts.endpointBaseUrls?.[providerId]
    const normalized = normalizeAzureEndpoint(typeof configured === 'string' ? configured : '')
    const current = next[providerId]
    if (normalized.ok) {
      // Keep any extra field an existing entry carries (headers/apiKey/…): this
      // module owns name/baseUrl/api/models for an endpoint provider, nothing else.
      const currentObj =
        current && typeof current === 'object' && !Array.isArray(current)
          ? (current as Record<string, unknown>)
          : {}
      next[providerId] = {
        ...currentObj,
        name: entry.name,
        baseUrl: normalized.url,
        api: entry.api,
        ...(entry.oauth ? { oauth: entry.oauth } : {}),
        models: mergeCatalogModels([], models),
      }
      continue
    }
    // Not configured (or the user's endpoint is bad): drop the entry we created
    // earlier so the provider disappears from the picker instead of being offered
    // with a dead baseUrl. Anyone else's entry under the same id survives.
    const generatedIds = new Set(models.map((def) => def.id))
    if (current !== undefined && isOurEndpointEntry(current, entry, generatedIds)) {
      delete next[providerId]
    }
  }
  return next
}
