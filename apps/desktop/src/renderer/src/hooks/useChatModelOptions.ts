import { useState, useEffect, useCallback } from 'react'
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
}

function asResult<T>(raw: unknown): { ok: true; value: T } | { ok: false; message: string } {
  if (raw && typeof raw === 'object' && 'ok' in raw) {
    const r = raw as { ok: boolean; value?: T; message?: string }
    if (r.ok) return { ok: true, value: r.value as T }
    return { ok: false, message: r.message ?? 'unknown error' }
  }
  return { ok: false, message: 'invalid response' }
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

export function parseModelValue(v: string): ModelOverride | null {
  const idx = v.indexOf('::')
  if (idx === -1) return null
  return { providerId: v.slice(0, idx), modelId: v.slice(idx + 2) }
}

export function modelValueFromOverride(o: ModelOverride | null | undefined): string | undefined {
  if (!o) return undefined
  return `${o.providerId}::${o.modelId}`
}

// Module cache: NewTaskPage remount must NOT flip Select loading=true (antd spinner steals caret).
let cachedOptions: ChatModelOption[] = []
// Signed-out FatiaoAI preview rows: selectable only to redirect to Settings → Login,
// never runnable (kept out of `cachedOptions` so send/display/context-gauge ignore them).
let cachedLoginPromptOptions: ChatModelOption[] = []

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
export function createSharedLoader(fetch: () => Promise<ChatModelOption[]>) {
  let inflight: Promise<ChatModelOption[]> | null = null
  let pendingRefresh = false

  function start(): Promise<ChatModelOption[]> {
    pendingRefresh = false
    const p = fetch()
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

  return function loadShared(force = false): Promise<ChatModelOption[]> {
    if (inflight) {
      if (!force) return inflight
      pendingRefresh = true
      // `start()` clears the flag, so a second waiter falls into loadShared(false)
      // and joins the trailing fetch instead of starting a third one.
      return inflight.then(() => (pendingRefresh ? start() : loadShared(false)))
    }
    return start()
  }
}

const loadShared = createSharedLoader(fetchOptions)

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
}

async function fetchOptions(): Promise<ChatModelOption[]> {
  const persisted = await persistedChatSelection()
  const catalogPromise: Promise<unknown> =
    window.api.modelAuthFatiaoAiPublicCatalog?.().catch(() => null) ?? Promise.resolve(null)
  const [listRes, customRes, statusRes, providersRes, catalogRes] = await Promise.all([
    asResult<{ models: Array<{ providerId: string; id: string; name?: string; contextWindow?: number }> }>(
      await window.api.modelAuthListModels(undefined, persisted ?? undefined)
    ),
    asResult<{
      models: Array<{
        id: string
        name: string
        modelId: string
        hasKey: boolean
        /** `false` = 用户在设置里关掉了这一行：配置还在，但这里不提供。 */
        enabled?: boolean
        contextWindow?: number
      }>
    }>(await window.api.modelAuthListCustomModels()),
    asResult<{
      credentials: Array<{ providerId: string; configured: boolean }>
      modelCatalogOverlay?: boolean
      modelCatalogRetired?: Record<string, string[]>
    }>(
      await window.api.modelAuthStatus()
    ),
    asResult<{ providers: Array<{ providerId: string; name?: string }> }>(
      await window.api.modelAuthListProviders()
    ),
    asResult<FatiaoCatalogValue>(await catalogPromise),
  ])

  // Provider display-name map — plugin_* labels use model name first, fallback to provider name.
  const providerNames = new Map<string, string>()
  if (providersRes.ok && Array.isArray(providersRes.value.providers)) {
    for (const p of providersRes.value.providers) {
      if (p.name) providerNames.set(p.providerId, p.name)
    }
  }

  let configuredProviders: Set<string> | null = null
  if (statusRes.ok && Array.isArray(statusRes.value.credentials)) {
    configuredProviders = new Set<string>()
    for (const c of statusRes.value.credentials) {
      if (c.configured) configuredProviders.add(c.providerId)
    }
  }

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
      const value = `${m.providerId}::${m.id}`
      if (seen.has(value)) continue
      seen.add(value)
      const badge =
        m.providerId === 'fatiaoai-oauth'
          ? formatFatiaoAiDiscountBadge(fatiaoCatalogById.get(m.id))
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
        badge: formatFatiaoAiDiscountBadge(m),
        ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
      })
    }
  }
  cachedLoginPromptOptions = loginPromptOptions

  return opts
}

export function useChatModelOptions() {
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
  return { options, loginPromptOptions, loading, reload }
}
