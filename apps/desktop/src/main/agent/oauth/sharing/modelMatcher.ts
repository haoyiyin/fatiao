/**
 * Canonical model matching for desktop sharing.
 *
 * Rules (issue #73):
 *  - case-insensitive exact match on model id;
 *  - strip a known vendor prefix (`anthropic/`, `openai/`, …) before compare;
 *  - dot<->hyphen minor-version separators are interchangeable ONLY within
 *    the same token sequence (`claude-sonnet-4.6` == `claude-sonnet-4-6`);
 *  - never cross-map tiers/versions (`sonnet` != `opus`, `4.6` != `5.5`);
 *  - `fatiaoai-oauth` is NEVER eligible (anti-loopback) and zero-priced /
 *    free models are excluded.
 *
 * Normalization tokenises on `.`/`-`/`_` so `4.6` and `4-6` produce the same
 * token stream, while `4` vs `46` and `sonnet` vs `opus` stay different.
 */
import type { NativeApi, SharableModelMapping } from './types'
import type { OAuthModelDef } from '../types'
import { getActiveDesktopRuntimePolicy } from '../runtimePolicy'

export const ELIGIBLE_PROVIDER_IDS: readonly string[] = [
  'chatgpt-api',
  'google-antigravity-acp',
  'deepseek-oauth',
  'omp-pass',
  'grok-oauth',
  'kimi-oauth',
  'minimax-oauth',
]

export const EXCLUDED_PROVIDER_ID = 'fatiaoai-oauth'

const VENDOR_PREFIXES = ['anthropic', 'openai', 'google', 'deepseek', 'moonshot', 'moonshotai', 'minimax', 'xai', 'x-ai']

export function isEligibleProviderId(providerId: unknown): boolean {
  return typeof providerId === 'string' && ELIGIBLE_PROVIDER_IDS.includes(providerId)
}

export function stripVendorPrefix(modelId: string): string {
  const slash = modelId.indexOf('/')
  if (slash <= 0) return modelId
  const head = modelId.slice(0, slash).toLowerCase()
  return VENDOR_PREFIXES.includes(head) ? modelId.slice(slash + 1) : modelId
}

/** Lowercased, vendor-prefix-stripped token stream. */
export function canonicalModelKey(modelId: string): string {
  const stripped = stripVendorPrefix(String(modelId ?? '').trim()).toLowerCase()
  return stripped.split(/[.\-_]+/).filter(Boolean).join('-')
}

export function modelsCanonicallyEqual(a: string, b: string): boolean {
  const ka = canonicalModelKey(a)
  return ka.length > 0 && ka === canonicalModelKey(b)
}

export type SharableCatalogEntry = {
  id: string
  /** Zero price => free model => never sharable even if server lists it. */
  isFree?: boolean
  priceUsd?: number | string
  price?: number | string
  savingsPct?: number
  vendor?: string
}

function isZeroPriced(entry: SharableCatalogEntry): boolean {
  if (entry.isFree === true) return true
  if (entry.savingsPct !== undefined && Number(entry.savingsPct) >= 100) return true
  const vals = [entry.priceUsd, entry.price]
    .filter((v) => v !== undefined && v !== null && String(v).trim() !== '')
    .map((v) => Number(v))
  return vals.length > 0 && vals.every((v) => Number.isFinite(v) && v === 0)
}

const VARIANT_SUFFIX_RE = /(?:^|[-_./])(?:free|auto|preview)(?:[-_./]|$)/i
const DATE_PINNED_RE = /\d{4}-\d{2}-\d{2}|(?:^|[-_./])\d{8}(?:[-_./]|$)/

/**
 * An upstream id with an explicit variant suffix (`-free`, `-auto`,
 * `-preview`, date-pinned) denotes a distinct offering from the base model;
 * display-name fallback must never collapse it onto the base catalog entry.
 */
function allowsNameFallback(upstreamId: string): boolean {
  const lower = upstreamId.trim().toLowerCase()
  if (VARIANT_SUFFIX_RE.test(lower)) return false
  if (DATE_PINNED_RE.test(lower)) return false
  return true
}

/**
 * Guard against cross-matching tiers/versions through the display name: every
 * token that makes up the upstream id must still be present in the name. A
 * short alias like `deepseek-flash` is a subset of `DeepSeek-V4.1-Flash`, while
 * `claude-sonnet-4.6` is not a subset of `Claude Opus 4.6` and `deepseek-v4-pro`
 * is not a subset of `DeepSeek-V4.1-Flash`.
 */
function nameFallbackIsSafe(upstreamId: string, name: string): boolean {
  const upTokens = canonicalModelKey(upstreamId).split('-').filter(Boolean)
  if (upTokens.length === 0) return false
  const nameTokens = new Set(canonicalModelKey(name).split('-').filter(Boolean))
  if (nameTokens.size === 0) return false
  return upTokens.every((t) => nameTokens.has(t))
}

function normalizeNativeApi(api: unknown, fallback: string): NativeApi {
  if (api === 'anthropic-messages' || api === 'openai-responses' || api === 'openai-completions') return api
  if (fallback === 'anthropic-messages' || fallback === 'openai-responses') return fallback
  return 'openai-completions'
}

const EFFORT_PREFERENCE: Record<string, number> = {
  medium: 1,
  high: 2,
  low: 3,
  xhigh: 4,
  minimal: 5,
}

/** Split a canonical model key into base + trailing reasoning-effort suffix. */
export function splitEffortSuffix(canonicalKey: string): { base: string; effort: string } | null {
  const match = /^(.*)-(minimal|low|medium|high|xhigh)$/i.exec(canonicalKey)
  if (!match || !match[1]) return null
  return { base: match[1], effort: match[2].toLowerCase() }
}

/**
 * Match one adapter's model list against the server's sharable catalog.
 * `adapterModels` items may be OAuthModelDef (with `api`) or bare strings.
 */
export function matchSharableModels(
  adapterId: string,
  adapterModels: readonly (OAuthModelDef | { id: string; api?: string; cost?: { input?: number; output?: number } })[],
  sharableModels: readonly (SharableCatalogEntry | string)[],
  adapterDefaultApi?: string,
  modelAliases?: Record<string, string>,
): SharableModelMapping[] {
  if (!isEligibleProviderId(adapterId)) return []
  let aliases: Record<string, string> | undefined = modelAliases
  if (!aliases) {
    try {
      aliases = getActiveDesktopRuntimePolicy().modelRules.modelAliases?.[adapterId]
    } catch {
      aliases = undefined
    }
  }
  const catalog = new Map<string, SharableCatalogEntry>()
  for (const raw of sharableModels ?? []) {
    const entry: SharableCatalogEntry = typeof raw === 'string' ? { id: raw } : raw
    if (!entry || typeof entry.id !== 'string' || entry.id.trim() === '') continue
    if (isZeroPriced(entry)) continue
    const key = canonicalModelKey(entry.id)
    if (key && !catalog.has(key)) catalog.set(key, entry)
  }
  const chosen = new Map<string, { mapping: SharableModelMapping; priority: number }>()
  const isAntigravity = adapterId === 'google-antigravity-acp'
  for (const m of adapterModels ?? []) {
    const upstreamId = typeof m === 'string' ? m : m.id
    if (!upstreamId) continue
    // Skip a locally zero-priced upstream model (free tier).
    const cost = (m as { cost?: { input?: number; output?: number } }).cost
    if (cost && Number(cost.input ?? 0) === 0 && Number(cost.output ?? 0) === 0 && (cost.input !== undefined || cost.output !== undefined)) {
      // Many adapters report 0 cost placeholders; only skip when explicitly free via entry. Keep: catalog is authority.
    }
    const upstreamKey = canonicalModelKey(upstreamId)
    let hit = catalog.get(upstreamKey)
    if (!hit && aliases) {
      const aliasTarget =
        (typeof aliases[upstreamId] === 'string' ? aliases[upstreamId] : undefined) ??
        (upstreamKey && typeof aliases[upstreamKey] === 'string' ? aliases[upstreamKey] : undefined)
      if (aliasTarget && aliasTarget.trim() !== '') {
        hit = catalog.get(canonicalModelKey(aliasTarget)) ?? catalog.get(aliasTarget.trim())
      }
    }
    if (!hit && adapterId === 'kimi-oauth' && upstreamKey && !upstreamKey.startsWith('kimi-')) {
      // Kimi Code reports native ids without the `kimi-` prefix while the
      // sharable catalog advertises `kimi-*`; only add the prefix on a miss.
      hit = catalog.get(`kimi-${upstreamKey}`)
    }
    let priority = 0
    if (!hit && isAntigravity) {
      // `agy models` emits effort-suffixed ids (gemini-4-neon-medium, …)
      // while the sharable catalog advertises the canonical base id.
      const effort = splitEffortSuffix(upstreamKey)
      if (effort) {
        const baseHit = catalog.get(effort.base)
        if (baseHit) {
          hit = baseHit
          priority = EFFORT_PREFERENCE[effort.effort] ?? 5
        }
      }
    }
    if (!hit && typeof m === 'object' && m !== null) {
      const name = (m as { name?: unknown }).name
      if (
        typeof name === 'string' &&
        name.trim() !== '' &&
        allowsNameFallback(upstreamId) &&
        nameFallbackIsSafe(upstreamId, name)
      ) {
        hit = catalog.get(canonicalModelKey(name))
        if (hit) priority = 5
      }
    }
    if (!hit) continue
    const existing = chosen.get(hit.id)
    if (existing) {
      if (!isAntigravity) continue
      // Deterministic preference: exact > medium > high > low > xhigh;
      // ties resolve lexicographically by upstream id regardless of input order.
      if (priority > existing.priority) continue
      if (priority === existing.priority && upstreamId >= existing.mapping.upstreamModelId) continue
    }
    const vendor = hit.vendor === 'anthropic' || hit.vendor === 'openai' ? hit.vendor : undefined
    chosen.set(hit.id, {
      priority,
      mapping: {
        catalogModelId: hit.id,
        upstreamModelId: upstreamId,
        adapterId,
        nativeApi: normalizeNativeApi((m as { api?: string }).api, adapterDefaultApi ?? ''),
        ...(vendor ? { vendor } : {}),
      },
    })
  }
  const out = [...chosen.values()].map((entry) => entry.mapping)
  if (isAntigravity) out.sort((a, b) => a.catalogModelId.localeCompare(b.catalogModelId))
  return out
}

/** Convenience: match many adapters. Input rows: {adapterId, models, defaultApi?}. */
export function matchAllSharableModels(
  adapters: readonly {
    id: string
    defaultApi?: string
    models: readonly OAuthModelDef[]
    modelAliases?: Record<string, string>
  }[],
  sharableModels: readonly (SharableCatalogEntry | string)[],
  modelAliasesByProvider?: Record<string, Record<string, string>>,
): SharableModelMapping[] {
  const out: SharableModelMapping[] = []
  for (const a of adapters) {
    if (!isEligibleProviderId(a.id)) continue
    const aliases = a.modelAliases ?? modelAliasesByProvider?.[a.id]
    out.push(...matchSharableModels(a.id, a.models, sharableModels, a.defaultApi, aliases))
  }
  return out
}
