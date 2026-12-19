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

export const ELIGIBLE_PROVIDER_IDS: readonly string[] = [
  'claude-oauth',
  'chatgpt-api',
  'deepseek-oauth',
  'minimax-oauth',
  'kimi-oauth',
  'github-copilot',
  'grok-oauth',
  'nous-portal',
  'google-antigravity-acp',
]

export const EXCLUDED_PROVIDER_ID = 'fatiaoai-oauth'

const VENDOR_PREFIXES = ['anthropic', 'openai', 'google', 'deepseek', 'moonshot', 'minimax', 'xai']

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

function normalizeNativeApi(api: unknown, fallback: string): NativeApi {
  if (api === 'anthropic-messages' || api === 'openai-responses' || api === 'openai-completions') return api
  if (fallback === 'anthropic-messages' || fallback === 'openai-responses') return fallback
  return 'openai-completions'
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
): SharableModelMapping[] {
  if (!isEligibleProviderId(adapterId)) return []
  const catalog = new Map<string, SharableCatalogEntry>()
  for (const raw of sharableModels ?? []) {
    const entry: SharableCatalogEntry = typeof raw === 'string' ? { id: raw } : raw
    if (!entry || typeof entry.id !== 'string' || entry.id.trim() === '') continue
    if (isZeroPriced(entry)) continue
    const key = canonicalModelKey(entry.id)
    if (key && !catalog.has(key)) catalog.set(key, entry)
  }
  const out: SharableModelMapping[] = []
  const seen = new Set<string>()
  for (const m of adapterModels ?? []) {
    const upstreamId = typeof m === 'string' ? m : m.id
    if (!upstreamId) continue
    // Skip a locally zero-priced upstream model (free tier).
    const cost = (m as { cost?: { input?: number; output?: number } }).cost
    if (cost && Number(cost.input ?? 0) === 0 && Number(cost.output ?? 0) === 0 && (cost.input !== undefined || cost.output !== undefined)) {
      // Many adapters report 0 cost placeholders; only skip when explicitly free via entry. Keep: catalog is authority.
    }
    const hit = catalog.get(canonicalModelKey(upstreamId))
    if (!hit || seen.has(hit.id)) continue
    seen.add(hit.id)
    const vendor = hit.vendor === 'anthropic' || hit.vendor === 'openai' ? hit.vendor : undefined
    out.push({
      catalogModelId: hit.id,
      upstreamModelId: upstreamId,
      adapterId,
      nativeApi: normalizeNativeApi((m as { api?: string }).api, adapterDefaultApi ?? ''),
      ...(vendor ? { vendor } : {}),
    })
  }
  return out
}

/** Convenience: match many adapters. Input rows: {adapterId, models, defaultApi?}. */
export function matchAllSharableModels(
  adapters: readonly { id: string; defaultApi?: string; models: readonly OAuthModelDef[] }[],
  sharableModels: readonly (SharableCatalogEntry | string)[],
): SharableModelMapping[] {
  const out: SharableModelMapping[] = []
  for (const a of adapters) {
    if (!isEligibleProviderId(a.id)) continue
    out.push(...matchSharableModels(a.id, a.models, sharableModels, a.defaultApi))
  }
  return out
}
