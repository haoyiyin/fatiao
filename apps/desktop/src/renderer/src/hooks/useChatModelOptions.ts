import { useState, useEffect, useCallback, useMemo } from 'react'
import { getCurrentLocale, subscribeLocales } from '../i18n/i18n.ts'
import type { ModelOverride } from '../types/session'
import {
  formatFatiaoAiDiscountBadge,
  makeOAuthLoginModelValue,
  type ModelPickerBadge,
} from '../chat/composerModelOptions.ts'

export interface ChatModelOption {
  label: string
  value: string // `${providerId}::${modelId}`
  providerId: string
  modelId: string
  /** Model context window in tokens (composer gauge denominator). Aggregated
   *  models carry the lower bound of their pool. */
  contextWindow?: number
  /** Discount / free badge shown to the right of the row label. */
  badge?: ModelPickerBadge
  discountMeta?: { savingsPct?: number; isFree?: boolean }
}

function asResult<T>(raw: unknown): { ok: true; value: T } | { ok: false; message: string } {
  if (raw && typeof raw === 'object' && 'ok' in raw) {
    const r = raw as { ok: boolean; value?: T; message?: string }
    if (r.ok) return { ok: true, value: r.value as T }
    return { ok: false, message: r.message ?? 'unknown error' }
  }
  return { ok: false, message: 'invalid response' }
}

/** Convert one IPC promise into the result envelope without letting a rejection
 *  fail the whole parallel batch (or serialise it behind an inline `await`). */
function settleResult<T>(input: Promise<unknown> | undefined): Promise<{ ok: true; value: T } | { ok: false; message: string }> {
  if (!input || typeof input.then !== 'function') {
    return Promise.resolve(asResult<T>(input))
  }
  return input.then(
    (raw) => asResult<T>(raw),
    (err: unknown) => ({ ok: false as const, message: err instanceof Error ? err.message : String(err) }),
  )
}

/**
 * 宿主把自定义模型的显示名连前缀一起存（`Custom Models / QA Keyed`，见
 * src/main/agent/customModels/store.ts 的 CUSTOM_NAME_PREFIX），设置页剥掉它、
 * 这里也要剥，否则 composer 下拉显示原始存储形态。渲染层不 import main，
 * 前缀就地字面量。空名（只有前缀 / 只有空白）回落调用方的兜底。
 */
export function stripCustomName(name: unknown): string {
  const s = typeof name === 'string' ? name : ''
  return (s.startsWith('Custom Models / ') ? s.slice(15) : s).trim()
}

export function formatProviderModelLabel(
  providerId: string,
  modelId: string,
  modelName: string | undefined,
  providerNames: ReadonlyMap<string, string>,
): string {
  const providerLabel = providerNames.get(providerId)?.trim() || providerId
  return `${providerLabel} / ${modelName ?? modelId}`
}

const LEGACY_PROVIDER_PACK_PREFIX = 'plugin_provider-'
function normalizeLegacyProviderId(providerId: string): string {
  return providerId.startsWith(LEGACY_PROVIDER_PACK_PREFIX)
    ? `apikey_${providerId.slice(LEGACY_PROVIDER_PACK_PREFIX.length)}`
    : providerId
}

export function parseModelValue(v: string): ModelOverride | null {
  const idx = v.indexOf('::')
  if (idx === -1) return null
  return { providerId: normalizeLegacyProviderId(v.slice(0, idx)), modelId: v.slice(idx + 2) }
}

export function orderFreeModelsFirst<
  T extends { discountMeta?: { isFree?: boolean }; badge?: ModelPickerBadge },
>(options: readonly T[]): T[] {
  const isFree = (item: T): boolean => item.discountMeta?.isFree === true || item.badge?.tone === 'free'
  return [...options.filter(isFree), ...options.filter((item) => !isFree(item))]
}

export function modelValueFromOverride(o: ModelOverride | null | undefined): string | undefined {
  if (!o) return undefined
  return `${normalizeLegacyProviderId(o.providerId)}::${o.modelId}`
}

// Module cache: NewTaskPage remount must NOT flip Select loading=true (antd spinner steals caret).
let cachedOptions: ChatModelOption[] = []
// Signed-out FatiaoAI preview rows: selectable only to redirect to Settings → Login,
// never runnable (kept out of `cachedOptions` so send/display/context-gauge ignore them).
let cachedLoginPromptOptions: ChatModelOption[] = []
const cachedProviderNames = new Map<string, string>()
let cachedFatiaoSignedIn = false
let cachedHasLiveFatiaoCatalog = false
// Set only while `refreshFatiaoAiLive` triggers its own full reload: the reload's
// forced fetch must not kick off a second remote catalogue refresh in a loop.
let liveRefreshDrivenReload = false

export const FATIAOAI_LIVE_POLL_MS = 30 * 60 * 1000
export const FATIAOAI_LIVE_FOCUS_THROTTLE_MS = 5 * 60 * 1000

const snapshotListeners = new Set<
  (snap: { options: ChatModelOption[]; loginPromptOptions: ChatModelOption[] }) => void
>()

function notifySnapshotListeners(): void {
  const snap = { options: cachedOptions, loginPromptOptions: cachedLoginPromptOptions }
  for (const listener of snapshotListeners) {
    try {
      listener(snap)
    } catch {
      /* listener errors must not break the refresh path */
    }
  }
}

type FatiaoCatalogModel = {
  id: string
  name?: string
  contextWindow?: number
  maxTokens?: number
  reasoning?: boolean
  input?: ('text' | 'image')[]
  savingsPct?: number
  isFree?: boolean
}

type FatiaoCatalogValue = {
  providerId?: string
  providerName?: string
  signedIn?: boolean
  models?: FatiaoCatalogModel[]
  fromFallback?: boolean
  runtimeChanged?: boolean
  fetchedAt?: number
}

export interface FatiaoAiCatalogSnapshotInput {
  providerName?: string
  signedIn?: boolean
  fromFallback?: boolean
  runtimeChanged?: boolean
  models?: FatiaoCatalogModel[]
}

export interface FatiaoAiLivePatchResult {
  options: ChatModelOption[]
  loginPromptOptions: ChatModelOption[]
  changed: boolean
  needsFullReload: boolean
  hasLiveCatalog: boolean
}

function normalizeFatiaoCatalogModels(models: FatiaoCatalogModel[] | undefined): FatiaoCatalogModel[] {
  if (!Array.isArray(models)) return []
  return models.filter(
    (m): m is FatiaoCatalogModel => !!m && typeof m.id === 'string' && m.id.length > 0,
  )
}

function badgeEquals(a?: ModelPickerBadge, b?: ModelPickerBadge): boolean {
  return a?.text === b?.text && a?.tone === b?.tone
}

function discountMetaOf(m: FatiaoCatalogModel | undefined): { savingsPct?: number; isFree?: boolean } | undefined {
  if (!m) return undefined
  const meta: { savingsPct?: number; isFree?: boolean } = {}
  if (typeof m.savingsPct === 'number') meta.savingsPct = m.savingsPct
  if (m.isFree === true) meta.isFree = true
  return Object.keys(meta).length ? meta : undefined
}

function withLocalizedBadge(o: ChatModelOption, locale?: string): ChatModelOption {
  if (!o.discountMeta) return o
  const badge = formatFatiaoAiDiscountBadge(o.discountMeta, locale ?? getCurrentLocale())
  if (!badge) {
    if (!o.badge) return o
    const next = { ...o }; delete next.badge; return next
  }
  if (badgeEquals(o.badge, badge)) return o
  return { ...o, badge }
}

export function applyFatiaoAiCatalogSnapshot(
  state: {
    options: ChatModelOption[]
    loginPromptOptions: ChatModelOption[]
    providerNames: ReadonlyMap<string, string>
    signedIn: boolean
    hasLiveCatalog: boolean
  },
  catalog: FatiaoAiCatalogSnapshotInput,
  locale?: string,
): FatiaoAiLivePatchResult {
  const resolvedLocale = locale ?? getCurrentLocale()
  const validModels = normalizeFatiaoCatalogModels(catalog.models)

  // Never overwrite previously loaded live data with an offline fallback.
  if (catalog.fromFallback === true && state.hasLiveCatalog) {
    return {
      options: state.options,
      loginPromptOptions: state.loginPromptOptions,
      changed: false,
      needsFullReload: false,
      hasLiveCatalog: true,
    }
  }

  const nextHasLive =
    state.hasLiveCatalog || (catalog.fromFallback !== true && validModels.length > 0)

  if (
    catalog.runtimeChanged === true ||
    (typeof catalog.signedIn === 'boolean' && catalog.signedIn !== state.signedIn)
  ) {
    return {
      options: state.options,
      loginPromptOptions: state.loginPromptOptions,
      changed: false,
      needsFullReload: true,
      hasLiveCatalog: nextHasLive,
    }
  }

  const providerLabel = state.providerNames.get('fatiaoai-oauth')?.trim() || catalog.providerName || 'FatiaoAI'
  const providerNamesWithFatiao = new Map(state.providerNames)
  providerNamesWithFatiao.set('fatiaoai-oauth', providerLabel)

  if (state.signedIn) {
    const byId = new Map(validModels.map((m) => [m.id, m]))
    let changed = false
    const nextOptions = state.options.map((o) => {
      if (o.providerId !== 'fatiaoai-oauth') return o
      const item = byId.get(o.modelId)
      if (!item) return o
      const nextLabel = formatProviderModelLabel('fatiaoai-oauth', o.modelId, item.name, providerNamesWithFatiao)
      const nextBadge = formatFatiaoAiDiscountBadge(item, resolvedLocale)
      const nextMeta = discountMetaOf(item)
      const nextCtx =
        typeof item.contextWindow === 'number' && item.contextWindow > 0
          ? item.contextWindow
          : o.contextWindow
      if (
        o.label !== nextLabel ||
        o.contextWindow !== nextCtx ||
        o.discountMeta?.savingsPct !== nextMeta?.savingsPct ||
        o.discountMeta?.isFree !== nextMeta?.isFree ||
        !badgeEquals(o.badge, nextBadge)
      ) {
        changed = true
      }
      const next: ChatModelOption = { ...o, label: nextLabel }
      if (nextCtx !== undefined) next.contextWindow = nextCtx
      else delete next.contextWindow
      if (nextBadge) next.badge = nextBadge
      else delete next.badge
      if (nextMeta) next.discountMeta = nextMeta
      else delete next.discountMeta
      return next
    })
    const orderedOptions = orderFreeModelsFirst(nextOptions)
    if (orderedOptions.some((o, idx) => o.value !== state.options[idx]?.value)) changed = true
    return {
      options: orderedOptions,
      loginPromptOptions: [],
      changed,
      needsFullReload: false,
      hasLiveCatalog: nextHasLive,
    }
  }

  const nextLoginPromptOptions: ChatModelOption[] = orderFreeModelsFirst(validModels.map((m) => ({
    label: formatProviderModelLabel('fatiaoai-oauth', m.id, m.name, providerNamesWithFatiao),
    value: makeOAuthLoginModelValue('fatiaoai-oauth', m.id),
    providerId: 'fatiaoai-oauth',
    modelId: m.id,
    badge: formatFatiaoAiDiscountBadge(m, resolvedLocale),
    discountMeta: discountMetaOf(m),
    ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
  })))

  const prev = state.loginPromptOptions
  let changed = prev.length !== nextLoginPromptOptions.length
  if (!changed) {
    for (let i = 0; i < prev.length; i++) {
      const a = prev[i]
      const b = nextLoginPromptOptions[i]
      if (
        a.value !== b.value ||
        a.label !== b.label ||
        a.contextWindow !== b.contextWindow ||
        !badgeEquals(a.badge, b.badge)
      ) {
        changed = true
        break
      }
    }
  }

  return {
    options: state.options,
    loginPromptOptions: nextLoginPromptOptions,
    changed,
    needsFullReload: false,
    hasLiveCatalog: nextHasLive,
  }
}

/**
 * Load-coalescing for the module cache above.
 *
 * Concurrent callers share ONE fetch (initial mount: ChatComposer + NewTaskPage both
 * call in, one IPC burst). A FORCED call — a `custom_models_changed` / `login_done`
 * event or an explicit reload — that lands while a fetch is still in flight gets ONE
 * trailing fetch queued: the running fetch started BEFORE the mutation, so answering
 * the event with it would silently drop the new model list. The forced caller's
 * promise resolves with the trailing (post-mutation) list.
 */
export function createSharedLoader(fetch: (force?: boolean, locale?: string) => Promise<ChatModelOption[]>) {
  let inflight: Promise<ChatModelOption[]> | null = null
  let pendingRefresh = false

  function start(force = false, locale?: string): Promise<ChatModelOption[]> {
    pendingRefresh = false
    const p = fetch(force, locale)
      .then((opts) => {
        cachedOptions = opts
        return opts
      })
      .catch(() => cachedOptions)
    inflight = p
    return p.then((opts) => {
      if (inflight === p) inflight = null
      return opts
    })
  }

  return function loadShared(force = false, locale?: string): Promise<ChatModelOption[]> {
    if (inflight) {
      if (!force) return inflight
      pendingRefresh = true
      return inflight.then(() => (pendingRefresh ? start(true, locale) : loadShared(false, locale)))
    }
    return start(force, locale)
  }
}

const loadShared = createSharedLoader(fetchOptions)

export function loadChatModelOptions(force = false, locale?: string): Promise<ChatModelOption[]> {
  return loadShared(force, locale)
}

/**
 * The composer's persisted choice. It is what the Select renders, so it has to
 * survive the retired-id filter on BOTH sides — dropping it makes the picker fall
 * back to options[0] and silently switches the user's model.
 */
async function persistedChatSelection(): Promise<ModelOverride | null> {
  try {
    // Dynamic import keeps this module importable by plain Node selfchecks (the
    // storage module's own runtime imports are bundler-resolved).
    const { loadSettings } = await import('../state/storage.ts')
    const m = loadSettings().lastChatModel
    if (m && typeof m.providerId === 'string' && typeof m.modelId === 'string' && m.providerId && m.modelId) {
      return { providerId: m.providerId, modelId: m.modelId }
    }
  } catch {
    /* storage unavailable — nothing to protect */
  }
  return null
}

async function fetchOptions(force = false, locale?: string): Promise<ChatModelOption[]> {
  // A forced reload (custom model CRUD / login / explicit refresh) must update the
  // picker from the cached snapshot immediately; the live HTTPS catalogue refresh
  // runs in the background and patches the snapshot when it returns.
  const resolvedLocale = locale ?? getCurrentLocale()
  const persisted = await persistedChatSelection()
  const catalogPromise: Promise<unknown> | undefined =
    window.api.modelAuthFatiaoAiPublicCatalog?.({ refresh: false })
  let [listRes, customRes, statusRes, providersRes, apiKeyProvidersRes, catalogRes] = await Promise.all([
    settleResult<{ models: Array<{ providerId: string; id: string; name?: string; contextWindow?: number }> }>(
      window.api.modelAuthListModels(undefined, persisted ?? undefined),
    ),
    settleResult<{
      models: Array<{
        id: string
        name: string
        modelId: string
        hasKey: boolean
        /** `false` = 用户在设置里关掉了这一行：配置还在，但这里不提供。 */
        enabled?: boolean
        contextWindow?: number
      }>
    }>(window.api.modelAuthListCustomModels()),
    settleResult<{
      credentials: Array<{ providerId: string; configured: boolean }>
      modelCatalogOverlay?: boolean
      modelCatalogRetired?: Record<string, string[]>
      downgradedProviders?: string[]
    }>(window.api.modelAuthStatus()),
    settleResult<{ providers: Array<{ providerId: string; name?: string }> }>(
      window.api.modelAuthListProviders(),
    ),
    settleResult<{ providers: Array<{ providerId: string; name: string; nameZh?: string }> }>(
      typeof window.api.modelAuthListApiKeyProviders === 'function'
        ? window.api.modelAuthListApiKeyProviders()
        : Promise.resolve(undefined),
    ),
    settleResult<FatiaoCatalogValue>(catalogPromise),
  ])
  // When the catalogue refresh reports that the host invalidated the runtime model
  // list, re-read it ONCE so newly added/removed models are immediately selectable.
  if (catalogRes.ok && catalogRes.value?.runtimeChanged === true) {
    listRes = asResult<{ models: Array<{ providerId: string; id: string; name?: string; contextWindow?: number }> }>(
      await window.api.modelAuthListModels(undefined, persisted ?? undefined)
    )
  }

  // Provider display-name map — plugin_* labels use model name first, fallback to provider name.
  const providerNames = new Map<string, string>()
  if (providersRes.ok && Array.isArray(providersRes.value.providers)) {
    for (const p of providersRes.value.providers) {
      if (p.name) providerNames.set(p.providerId, p.name)
    }
  }
  if (apiKeyProvidersRes.ok && Array.isArray(apiKeyProvidersRes.value.providers)) {
    const isZh = String(resolvedLocale || '').trim().toLowerCase().startsWith('zh')
    for (const p of apiKeyProvidersRes.value.providers) {
      const name = isZh ? (p.nameZh || p.name) : p.name
      if (name) providerNames.set(p.providerId, name)
    }
  }

  let configuredProviders: Set<string> | null = null
  if (statusRes.ok && Array.isArray(statusRes.value.credentials)) {
    configuredProviders = new Set<string>()
    for (const c of statusRes.value.credentials) {
      if (c.configured) configuredProviders.add(c.providerId)
    }
  }

  const downgradedProviders = new Set<string>(
    statusRes.ok && Array.isArray(statusRes.value.downgradedProviders)
      ? statusRes.value.downgradedProviders.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : [],
  )

  // FatiaoAI public catalogue: discounts for runnable rows, and the signed-out
  // preview list whose rows redirect to Settings → Model → FatiaoAI Login.
  const fatiaoCatalog = catalogRes.ok ? catalogRes.value : null
  const fatiaoCatalogById = new Map<string, FatiaoCatalogModel>()
  let catalogModels: FatiaoCatalogModel[] = []
  if (fatiaoCatalog && Array.isArray(fatiaoCatalog.models)) {
    catalogModels = fatiaoCatalog.models.filter(
      (m): m is FatiaoCatalogModel => !!m && typeof m.id === 'string' && m.id.length > 0,
    )
    for (const m of catalogModels) fatiaoCatalogById.set(m.id, m)
  }

  const seen = new Set<string>()
  const opts: ChatModelOption[] = []

  // Ids retired upstream (generated, delivered by main — see
  // src/main/agent/modelCatalog/) must not be offered here either, so 设置→模型 and
  // the composer cannot disagree when one of them is fed an unfiltered list. The
  // host already applies the same filter; this is the second exit.
  const overlayOn = statusRes.ok && statusRes.value.modelCatalogOverlay !== false
  const retired = overlayOn && statusRes.ok ? (statusRes.value.modelCatalogRetired ?? {}) : {}
  const isHidden = (providerId: string, modelId: string): boolean => {
    if (!overlayOn) return false
    if (providerId.startsWith('custom_') || providerId.startsWith('plugin_')) return false
    if (persisted && persisted.providerId === providerId && persisted.modelId === modelId) return false
    const ids = retired[providerId]
    return Array.isArray(ids) && ids.includes(modelId)
  }

  if (customRes.ok && Array.isArray(customRes.value.models)) {
    for (const m of customRes.value.models) {
      if (!m.hasKey) continue
      // 设置页关掉的模型不在这里出现（行与密钥仍在 settings.json 里）。
      if (m.enabled === false) continue
      const value = `${m.id}::${m.modelId}`
      if (seen.has(value)) continue
      seen.add(value)
      opts.push({
        label: stripCustomName(m.name) || m.modelId,
        value,
        providerId: m.id,
        modelId: m.modelId,
        ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
      })
    }
  }

  if (listRes.ok && Array.isArray(listRes.value.models)) {
    for (const m of listRes.value.models) {
      if (m.providerId.startsWith('custom_')) continue
      if (isHidden(m.providerId, m.id)) continue
      if (configuredProviders && !configuredProviders.has(m.providerId)) continue
      // #85: downgraded providers (e.g. ChatGPT on a candy-puzzle account) are
      // hidden completely from the composer model picker instead of shown with a
      // badge; Settings → Model keeps its downgrade notice.
      if (downgradedProviders.has(m.providerId)) continue
      const value = `${m.providerId}::${m.id}`
      if (seen.has(value)) continue
      seen.add(value)
      const badge =
        m.providerId === 'fatiaoai-oauth'
          ? formatFatiaoAiDiscountBadge(fatiaoCatalogById.get(m.id), resolvedLocale)
          : undefined
      const discountMeta =
        m.providerId === 'fatiaoai-oauth'
          ? discountMetaOf(fatiaoCatalogById.get(m.id))
          : undefined
      opts.push({
        label: m.providerId.startsWith('plugin_')
          ? (m.name ?? m.id ?? providerNames.get(m.providerId))
          : formatProviderModelLabel(m.providerId, m.id, m.name, providerNames),
        value,
        providerId: m.providerId,
        modelId: m.id,
        ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
        ...(badge ? { badge } : {}),
        ...(discountMeta ? { discountMeta } : {}),
      })
    }
  }

  const fatiaoSignedIn =
    (configuredProviders ? configuredProviders.has('fatiaoai-oauth') : false) ||
    opts.some((o) => o.providerId === 'fatiaoai-oauth')

  const loginPromptOptions: ChatModelOption[] = []
  if (!fatiaoSignedIn && catalogModels.length > 0) {
    const providerLabel =
      providerNames.get('fatiaoai-oauth') || fatiaoCatalog?.providerName || 'FatiaoAI'
    const providerNamesWithFatiao = new Map(providerNames)
    providerNamesWithFatiao.set('fatiaoai-oauth', providerLabel)
    for (const m of catalogModels) {
      loginPromptOptions.push({
        label: formatProviderModelLabel('fatiaoai-oauth', m.id, m.name, providerNamesWithFatiao),
        value: makeOAuthLoginModelValue('fatiaoai-oauth', m.id),
        providerId: 'fatiaoai-oauth',
        modelId: m.id,
        badge: formatFatiaoAiDiscountBadge(m, resolvedLocale),
        discountMeta: discountMetaOf(m),
        ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
      })
    }
  }

  const isFallback = fatiaoCatalog?.fromFallback === true
  if (isFallback && cachedHasLiveFatiaoCatalog) {
    // Preserve previously loaded live badges/labels/windows instead of downgrading
    // them to an offline fallback snapshot.
    const cachedFatiaoById = new Map<string, ChatModelOption>()
    for (const o of cachedOptions) {
      if (o.providerId === 'fatiaoai-oauth') cachedFatiaoById.set(o.modelId, o)
    }
    for (let i = 0; i < opts.length; i++) {
      const o = opts[i]
      if (o.providerId !== 'fatiaoai-oauth') continue
      const prev = cachedFatiaoById.get(o.modelId)
      if (!prev) continue
      const next: ChatModelOption = { ...o, label: prev.label }
      if (prev.contextWindow !== undefined) next.contextWindow = prev.contextWindow
      else delete next.contextWindow
      if (prev.badge) next.badge = prev.badge
      else delete next.badge
      if (prev.discountMeta) next.discountMeta = prev.discountMeta
      else delete next.discountMeta
      opts[i] = next
    }
    if (!fatiaoSignedIn && cachedLoginPromptOptions.length > 0) {
      loginPromptOptions.length = 0
      loginPromptOptions.push(...cachedLoginPromptOptions)
    }
  }
  const orderedOpts = orderFreeModelsFirst(opts)
  loginPromptOptions.splice(0, loginPromptOptions.length, ...orderFreeModelsFirst(loginPromptOptions))
  cachedLoginPromptOptions = loginPromptOptions
  cachedProviderNames.clear()
  for (const [k, v] of providerNames) cachedProviderNames.set(k, v)
  cachedFatiaoSignedIn = fatiaoSignedIn
  cachedHasLiveFatiaoCatalog =
    cachedHasLiveFatiaoCatalog || (!isFallback && catalogModels.length > 0)
  cachedOptions = orderedOpts
  notifySnapshotListeners()
  // Kick off the live remote refresh only AFTER the fast cached snapshot has
  // resolved and notified listeners: starting it before the `{ refresh: false }`
  // call lets it win the in-flight coalescing slot and stall the local reload
  // behind a cold/expired HTTPS catalogue fetch.
  if (force && !liveRefreshDrivenReload) {
    void refreshFatiaoAiLive({ force: true })
  }

  return orderedOpts
}

let lastLiveRefreshAt = 0
let inflightFatiaoRefresh: Promise<void> | null = null

export function refreshFatiaoAiLive(opts?: { force?: boolean }): Promise<void> {
  if (typeof window === 'undefined' || !window.api?.modelAuthFatiaoAiPublicCatalog) {
    return Promise.resolve()
  }
  if (
    !opts?.force &&
    Date.now() - lastLiveRefreshAt < FATIAOAI_LIVE_FOCUS_THROTTLE_MS
  ) {
    return Promise.resolve()
  }
  if (inflightFatiaoRefresh) return inflightFatiaoRefresh

  lastLiveRefreshAt = Date.now()
  const p = (async () => {
    let catalogRes: { ok: true; value: FatiaoCatalogValue } | { ok: false; message: string }
    try {
      catalogRes = asResult<FatiaoCatalogValue>(
        await window.api.modelAuthFatiaoAiPublicCatalog?.({ refresh: true }),
      )
    } catch {
      return
    }
    if (!catalogRes.ok) return
    const catalog = catalogRes.value ?? {}
    const result = applyFatiaoAiCatalogSnapshot(
      {
        options: cachedOptions,
        loginPromptOptions: cachedLoginPromptOptions,
        providerNames: cachedProviderNames,
        signedIn: cachedFatiaoSignedIn,
        hasLiveCatalog: cachedHasLiveFatiaoCatalog,
      },
      {
        providerName: catalog.providerName,
        signedIn: catalog.signedIn,
        fromFallback: catalog.fromFallback === true,
        runtimeChanged: catalog.runtimeChanged === true,
        models: catalog.models,
      },
    )
    if (result.needsFullReload) {
      liveRefreshDrivenReload = true
      try {
        void loadShared(true)
      } finally {
        liveRefreshDrivenReload = false
      }
    } else if (result.changed) {
      cachedOptions = result.options
      cachedLoginPromptOptions = result.loginPromptOptions
      cachedHasLiveFatiaoCatalog = result.hasLiveCatalog
      notifySnapshotListeners()
    } else {
      cachedHasLiveFatiaoCatalog = result.hasLiveCatalog
    }
  })().finally(() => {
    if (inflightFatiaoRefresh === p) inflightFatiaoRefresh = null
  })
  inflightFatiaoRefresh = p
  return p
}

let liveRefreshListenersAttached = false
let livePollTimer: ReturnType<typeof setInterval> | null = null

function onFatiaoFocusOrVisible(): void {
  void refreshFatiaoAiLive({ force: false })
}

function onFatiaoVisibilityChange(): void {
  if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
    void refreshFatiaoAiLive({ force: false })
  }
}

function attachLiveRefreshListeners(): void {
  if (liveRefreshListenersAttached) return
  if (typeof window === 'undefined' || typeof document === 'undefined') return
  liveRefreshListenersAttached = true
  window.addEventListener('focus', onFatiaoFocusOrVisible)
  document.addEventListener('visibilitychange', onFatiaoVisibilityChange)
  livePollTimer = setInterval(() => {
    if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
      void refreshFatiaoAiLive({ force: true })
    }
  }, FATIAOAI_LIVE_POLL_MS)
}

function detachLiveRefreshListeners(): void {
  if (!liveRefreshListenersAttached) return
  liveRefreshListenersAttached = false
  if (typeof window !== 'undefined') window.removeEventListener('focus', onFatiaoFocusOrVisible)
  if (typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', onFatiaoVisibilityChange)
  }
  if (livePollTimer !== null) {
    clearInterval(livePollTimer)
    livePollTimer = null
  }
}

function acquireLiveRefreshListeners(): () => void {
  if (snapshotListeners.size > 0) attachLiveRefreshListeners()
  let released = false
  return () => {
    if (released) return
    released = true
    if (snapshotListeners.size === 0) detachLiveRefreshListeners()
  }
}

export function useChatModelOptions() {
  const [localeTick, setLocaleTick] = useState(0)
  useEffect(() => subscribeLocales(() => setLocaleTick((n) => n + 1)), [])
  // Seed from cache so remount never starts with empty + loading spinner.
  const [options, setOptions] = useState<ChatModelOption[]>(() => cachedOptions)
  const [loginPromptOptions, setLoginPromptOptions] = useState<ChatModelOption[]>(
    () => cachedLoginPromptOptions,
  )
  // Only show loading when we truly have nothing yet (first app paint).
  const [loading, setLoading] = useState(() => cachedOptions.length === 0)

  // `force` = an event/explicit reload, i.e. the cached list is known stale.
  const load = useCallback(async (force = false) => {
    if (cachedOptions.length === 0) setLoading(true)
    try {
      const opts = await loadShared(force)
      setOptions(opts)
      setLoginPromptOptions(cachedLoginPromptOptions)
    } catch {
      /* ignore — main not ready */
    }
    setLoading(false)
  }, [])

  // Shared lockstep channel: every mounted composer sees live patches immediately.
  useEffect(() => {
    const onSnapshot = (snap: {
      options: ChatModelOption[]
      loginPromptOptions: ChatModelOption[]
    }): void => {
      setOptions(snap.options)
      setLoginPromptOptions(snap.loginPromptOptions)
    }
    snapshotListeners.add(onSnapshot)
    const releaseLive = acquireLiveRefreshListeners()
    return () => {
      snapshotListeners.delete(onSnapshot)
      releaseLive()
    }
  }, [])

  useEffect(() => {
    void load()
    const unsub = window.api.onModelAuthEvent((payload: unknown) => {
      const t =
        payload && typeof payload === 'object' && 'type' in payload
          ? String((payload as { type?: unknown }).type ?? '')
          : ''
      if (t === 'custom_models_changed' || t === 'login_done' || t === 'oauth_providers_changed') void load(true)
    })
    return () => {
      unsub?.()
    }
  }, [load])

  const reload = useCallback(() => load(true), [load])
  const refreshFatiaoAi = useCallback(() => {
    void refreshFatiaoAiLive({ force: true })
  }, [])
  const currentLocale = getCurrentLocale()
  const localizedOptions = useMemo(() => options.map((o) => withLocalizedBadge(o)), [options, currentLocale, localeTick])
  const localizedLoginPromptOptions = useMemo(() => loginPromptOptions.map((o) => withLocalizedBadge(o)), [loginPromptOptions, currentLocale, localeTick])
  return { options: localizedOptions, loginPromptOptions: localizedLoginPromptOptions, loading, reload, refreshFatiaoAi }
}
