/**
 * Per-provider OAuth model management modal.
 *
 * A subscription provider discovers its models at runtime, and the picker must let
 * the user (a) add a model discovery missed, (b) hide one discovery returned, and
 * (c) restore a hidden one. The host owns the truth (`oauth/index.ts` +
 * `oauth/modelOverrides.ts`); this component is a thin view over four IPC
 * channels and never keeps an authoritative copy.
 *
 * Escape ownership: the modal handles `onKeyDown` on its dialog element (stopping
 * propagation so Settings underneath stays open) AND registers one window-level
 * keydown listener while open so Escape still closes when focus escapes the dialog.
 * The listener is torn down on unmount; it never registers a document-level owner
 * (`layout/overlayEscape.selfcheck.mjs` counts those). Tab/Shift+Tab are trapped
 * inside the dialog.
 *
 * Mirrors `quotaRingModel.ts`: the view types are declared locally because main's
 * types are not importable from the renderer build.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from 'react'
import { t } from '../i18n/i18n'
import { FATIAOAI_OAUTH_PROVIDER_ID, buildFatiaoWebUrl } from './quotaRingModel'

/** One row the modal renders — discovered or user-added. */
export interface OAuthManagedModelView {
  id: string
  name: string
  api?: string
  reasoning?: boolean
  contextWindow?: number
  maxTokens?: number
  source: 'discovered' | 'custom'
  hidden: boolean
}

/** Host answer for one provider (`listOAuthManagedModels`). */
export interface OAuthManagedModelsView {
  providerId: string
  displayName: string
  defaultApi?: string
  models: OAuthManagedModelView[]
  discoveredCount?: number
  customCount?: number
  hiddenCount?: number
  refreshedAt?: number
}

export type OAuthModelsFilter = 'all' | 'active' | 'hidden'

/** Same cap as the host (`isValidOAuthModelId`), duplicated as a pre-flight check. */
const MAX_MODEL_ID_LENGTH = 200
const CONTROL_CHARS = /[\x00-\x1f\x7f]/

/**
 * Pre-flight validation so the form can fail before a round-trip. The host is
 * still the authority (it re-validates); this only avoids a pointless IPC call.
 */
export function isManageableModelId(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  if (trimmed.length < 1 || trimmed.length > MAX_MODEL_ID_LENGTH) return false
  if (trimmed.includes('::')) return false
  return !CONTROL_CHARS.test(trimmed)
}

/**
 * Case-insensitive, multi-token search over `name` + `id`, combined with the
 * source/visibility pill. Every token must appear in one of the two fields, so
 * "grok 4" matches `grok-4.7` and a pasted id matches exactly.
 */
export function filterManagedModels(
  models: readonly OAuthManagedModelView[],
  query: string,
  filter: OAuthModelsFilter,
): OAuthManagedModelView[] {
  const tokens = query.toLowerCase().split(/\s+/).filter((token) => token.length > 0)
  return models.filter((model) => {
    if (filter === 'active' && model.hidden) return false
    if (filter === 'hidden' && !model.hidden) return false
    if (tokens.length === 0) return true
    const name = (model.name ?? '').toLowerCase()
    const id = (model.id ?? '').toLowerCase()
    return tokens.every((token) => name.includes(token) || id.includes(token))
  })
}

/** Normalize one host row; a hostile/partial payload must not break the list. */
export function normalizeManagedModel(raw: unknown): OAuthManagedModelView | null {
  if (!raw || typeof raw !== 'object') return null
  const row = raw as Partial<OAuthManagedModelView>
  if (typeof row.id !== 'string' || row.id.length === 0) return null
  return {
    id: row.id,
    name: typeof row.name === 'string' && row.name.length > 0 ? row.name : row.id,
    api: typeof row.api === 'string' ? row.api : undefined,
    reasoning: typeof row.reasoning === 'boolean' ? row.reasoning : undefined,
    contextWindow: typeof row.contextWindow === 'number' ? row.contextWindow : undefined,
    maxTokens: typeof row.maxTokens === 'number' ? row.maxTokens : undefined,
    source: row.source === 'custom' ? 'custom' : 'discovered',
    hidden: row.hidden === true,
  }
}

/** Unwrap the `{ok,value}` envelope (or a bare value) the host returns. */
function readResult(res: unknown): { value?: OAuthManagedModelsView; error?: string } {
  const envelope = res as { ok?: boolean; value?: unknown; message?: unknown } | undefined
  if (envelope && typeof envelope === 'object' && envelope.ok === false) {
    return { error: typeof envelope.message === 'string' && envelope.message.length > 0 ? envelope.message : undefined }
  }
  const raw = envelope && typeof envelope === 'object' && 'value' in envelope ? envelope.value : res
  if (!raw || typeof raw !== 'object') return {}
  const snapshot = raw as Partial<OAuthManagedModelsView>
  if (!Array.isArray(snapshot.models)) return {}
  const models: OAuthManagedModelView[] = []
  for (const candidate of snapshot.models) {
    const row = normalizeManagedModel(candidate)
    if (row) models.push(row)
  }
  return {
    value: {
      providerId: typeof snapshot.providerId === 'string' ? snapshot.providerId : '',
      displayName: typeof snapshot.displayName === 'string' ? snapshot.displayName : '',
      defaultApi: typeof snapshot.defaultApi === 'string' ? snapshot.defaultApi : undefined,
      models,
      discoveredCount: typeof snapshot.discoveredCount === 'number' ? snapshot.discoveredCount : undefined,
      customCount: typeof snapshot.customCount === 'number' ? snapshot.customCount : undefined,
      hiddenCount: typeof snapshot.hiddenCount === 'number' ? snapshot.hiddenCount : undefined,
      refreshedAt: typeof snapshot.refreshedAt === 'number' ? snapshot.refreshedAt : undefined,
    },
  }
}

export function OAuthModelsModal({
  providerId,
  displayName,
  locale,
  onClose,
}: {
  providerId: string
  displayName: string
  locale: string
  onClose: () => void
}): JSX.Element {
  const [snapshot, setSnapshot] = useState<OAuthManagedModelsView | null>(null)
  const [loading, setLoading] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [adding, setAdding] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<OAuthModelsFilter>('all')
  const [draftId, setDraftId] = useState('')
  const [draftName, setDraftName] = useState('')
  const searchRef = useRef<HTMLInputElement | null>(null)
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const opSeqRef = useRef(0)
  const addingRef = useRef(false)

  const applyResult = useCallback((res: unknown, fallback: string): OAuthManagedModelsView | null => {
    const { value, error: message } = readResult(res)
    if (!value) {
      setError(message ?? fallback)
      return null
    }
    setError(null)
    setSnapshot(value)
    return value
  }, [])

  const run = useCallback(
    async (op: () => Promise<unknown>, opts?: { refresh?: boolean }): Promise<OAuthManagedModelsView | null> => {
      const mySeq = ++opSeqRef.current
      if (opts?.refresh) setRefreshing(true)
      else setLoading(true)
      try {
        const res = await op()
        if (opSeqRef.current !== mySeq) return null
        return applyResult(res, t(locale, 'oauth.models.empty'))
      } catch (err) {
        if (opSeqRef.current === mySeq) {
          setError(err instanceof Error ? err.message : String(err))
        }
        return null
      } finally {
        if (opSeqRef.current === mySeq) {
          setLoading(false)
          setRefreshing(false)
        }
      }
    },
    [applyResult, locale],
  )

  const load = useCallback(
    (refresh?: boolean) => run(() => window.api.modelAuthOAuthListModels(providerId, refresh === true), { refresh }),
    [providerId, run],
  )

  // Mount = one non-forced read: the host's 5-minute discovery cache answers it.
  useEffect(() => {
    void load(false)
  }, [load])

  useEffect(() => {
    dialogRef.current?.focus()
  }, [])

  const handleAdd = async (): Promise<void> => {
    if (addingRef.current) return
    const id = draftId.trim()
    if (!isManageableModelId(id)) {
      setError(t(locale, 'oauth.models.invalidId'))
      return
    }
    const name = draftName.trim()
    addingRef.current = true
    setAdding(true)
    try {
      const value = await run(() =>
        window.api.modelAuthOAuthAddModel(providerId, name.length > 0 ? { id, name } : { id }),
      )
      if (value) {
        setDraftId('')
        setDraftName('')
      }
    } finally {
      addingRef.current = false
      setAdding(false)
    }
  }

  const handleRemove = (model: OAuthManagedModelView) => run(() => window.api.modelAuthOAuthRemoveModel(providerId, model.id))
  const handleRestore = (modelId: string) => run(() => window.api.modelAuthOAuthRestoreModel(providerId, modelId))
  const handleRestoreAll = () => run(() => window.api.modelAuthOAuthRestoreModel(providerId))

  const trapFocus = useCallback((e: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'preventDefault'>): void => {
    if (e.key !== 'Tab') return
    const dialog = dialogRef.current
    if (!dialog) return
    const focusables = Array.from(
      dialog.querySelectorAll<HTMLElement>('button, input, select, textarea, a[href], [tabindex]'),
    ).filter((el) => !el.hasAttribute('disabled') && el.getAttribute('tabindex') !== '-1')
    if (focusables.length === 0) {
      e.preventDefault()
      dialog.focus()
      return
    }
    const active = typeof document !== 'undefined' ? document.activeElement : null
    const first = focusables[0]
    const last = focusables[focusables.length - 1]
    const inside = Boolean(active && typeof dialog.contains === 'function' && dialog.contains(active))
    if (e.shiftKey) {
      if (!inside || active === first) {
        e.preventDefault()
        last.focus()
      }
    } else if (!inside || active === last) {
      e.preventDefault()
      first.focus()
    }
  }, [])

  // Escape belongs to THIS dialog only: stopping propagation keeps the Settings
  // panel underneath open. Tab/Shift+Tab stay inside the dialog while it is open.
  const handleKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onClose()
      return
    }
    if (e.key === 'Tab') trapFocus(e)
  }

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.defaultPrevented) return
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onClose()
        return
      }
      if (e.key === 'Tab') trapFocus(e)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose, trapFocus])

  const handleBackdropClick = (e: ReactMouseEvent<HTMLDivElement>): void => {
    // A click that started inside the dialog and ended on the backdrop must not close.
    if (e.target === e.currentTarget) onClose()
  }

  const rowBusy = loading || refreshing || adding
  const models = snapshot?.models ?? []
  // Only FatiaoAI has a public live pricing table; every other provider's model
  // list is a subscription-local view and must not grow a pricing door.
  const isFatiaoProvider = providerId === FATIAOAI_OAUTH_PROVIDER_ID || providerId === 'fatiaoai'
  const hiddenCount = snapshot?.hiddenCount ?? models.filter((model) => model.hidden).length
  const activeCount = models.length - models.filter((model) => model.hidden).length
  const visible = filterManagedModels(models, query, filter)
  const summary = t(locale, 'oauth.models.summary', { active: String(activeCount), hidden: String(hiddenCount) })

  return (
    <div
      className="ft-oauth-models-backdrop"
      data-ft-oauth-models-modal="1"
      onClick={handleBackdropClick}
    >
      <div
        ref={dialogRef}
        className="ft-oauth-models-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={`${displayName} ${t(locale, 'oauth.models.title')}`}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        <div className="ft-oauth-models-header">
          <div className="ft-oauth-models-heading">
            <div className="ft-oauth-models-title">
              {displayName} <span className="ft-oauth-models-title-sep">·</span> {t(locale, 'oauth.models.title')}
            </div>
            <div className="ft-oauth-models-summary" data-ft-oauth-models-summary="1">{summary}</div>
            {isFatiaoProvider && (
              <button
                type="button"
                className="ft-oauth-models-pricing-link"
                data-ft-oauth-models-pricing-link="1"
                onClick={() => { void window.api?.modelAuthOAuthOpenExternal?.(buildFatiaoWebUrl('/price', locale)) }}
              >
                {t(locale, 'oauth.fatiao.links.livePricing')} <span className="ft-dir-arrow" aria-hidden="true">→</span>
              </button>
            )}
          </div>
          <div className="ft-oauth-models-header-actions">
            <button
              type="button"
              className="ft-oauth-btn"
              data-ft-oauth-models-refresh="1"
              onClick={() => void load(true)}
              disabled={refreshing}
            >
              {refreshing ? t(locale, 'oauth.models.refreshing') : t(locale, 'oauth.models.refresh')}
            </button>
            <button
              type="button"
              className="ft-oauth-btn ft-oauth-btn-ghost"
              data-ft-oauth-models-close="1"
              onClick={onClose}
            >
              ×
            </button>
          </div>
        </div>

        <div className="ft-oauth-models-add">
          <input
            className="ft-oauth-prompt-input"
            data-ft-oauth-model-id="1"
            value={draftId}
            placeholder={t(locale, 'oauth.models.idPlaceholder')}
            onChange={(e) => setDraftId(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void handleAdd()
            }}
          />
          <input
            className="ft-oauth-prompt-input"
            data-ft-oauth-model-name="1"
            value={draftName}
            placeholder={t(locale, 'oauth.models.namePlaceholder')}
            onChange={(e) => setDraftName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void handleAdd()
            }}
          />
          <button
            type="button"
            className="ft-oauth-btn ft-oauth-btn-primary"
            data-ft-oauth-model-add="1"
            onClick={() => void handleAdd()}
            disabled={adding}
          >
            {t(locale, 'oauth.models.add')}
          </button>
        </div>

        {error && <div className="ft-oauth-login-error" data-ft-oauth-models-error="1">{error}</div>}

        <div className="ft-oauth-models-toolbar">
          <div className="ft-oauth-models-search">
            <input
              ref={searchRef}
              className="ft-oauth-prompt-input"
              data-ft-oauth-models-search="1"
              value={query}
              placeholder={t(locale, 'oauth.models.searchPlaceholder')}
              onChange={(e) => setQuery(e.target.value)}
              autoFocus
            />
            <button
              type="button"
              className={`ft-oauth-models-search-btn${query.length > 0 ? ' ft-oauth-models-search-btn--clear' : ''}`}
              data-ft-oauth-models-search-icon={query.length > 0 ? 'clear' : 'search'}
              aria-label={query.length > 0 ? t(locale, 'common.close') : t(locale, 'common.search')}
              onClick={() => {
                if (query.length > 0) setQuery('')
                searchRef.current?.focus()
              }}
            >
              {query.length > 0 ? '×' : '⌕'}
            </button>
          </div>
          <div className="ft-oauth-models-filters">
            {(['all', 'active', 'hidden'] as const).map((key) => (
              <button
                key={key}
                type="button"
                className={`ft-oauth-models-filter${filter === key ? ' active' : ''}`}
                data-ft-oauth-models-filter={key}
                aria-pressed={filter === key}
                onClick={() => setFilter(key)}
              >
                {t(
                  locale,
                  key === 'all'
                    ? 'oauth.models.filterAll'
                    : key === 'active'
                      ? 'oauth.models.filterActive'
                      : 'oauth.models.filterHidden',
                )}
              </button>
            ))}
            {hiddenCount > 0 && (
              <button
                type="button"
                className="ft-oauth-btn ft-oauth-btn-ghost"
                data-ft-oauth-models-restore-all="1"
                onClick={() => void handleRestoreAll()}
                disabled={rowBusy}
              >
                {t(locale, 'oauth.models.restoreAll')}
              </button>
            )}
          </div>
        </div>

        <div className="ft-oauth-models-list" data-ft-oauth-models-loading={loading ? '1' : '0'}>
          {visible.length === 0 ? (
            <div className="ft-oauth-empty" data-ft-oauth-models-none="1">{t(locale, 'oauth.models.empty')}</div>
          ) : (
            visible.map((model) => (
              <div
                key={model.id}
                className={`ft-oauth-models-row${model.hidden ? ' ft-oauth-models-row--hidden' : ''}`}
                data-ft-oauth-model-row={model.id}
                data-ft-oauth-model-hidden={model.hidden ? '1' : '0'}
              >
                <div className="ft-oauth-models-row-main">
                  <div className="ft-oauth-models-row-name">{model.name}</div>
                  <code className="ft-oauth-models-row-id">{model.id}</code>
                </div>
                <span className="ft-oauth-chip" data-ft-oauth-model-source={model.source}>
                  {model.source === 'custom'
                    ? t(locale, 'oauth.models.sourceCustom')
                    : t(locale, 'oauth.models.sourceDiscovered')}
                </span>
                {model.source === 'custom' ? (
                  <button
                    type="button"
                    className="ft-oauth-btn ft-oauth-btn-ghost"
                    data-ft-oauth-model-remove={model.id}
                    onClick={() => void handleRemove(model)}
                    disabled={rowBusy}
                  >
                    {t(locale, 'oauth.models.delete')}
                  </button>
                ) : model.hidden ? (
                  <button
                    type="button"
                    className="ft-oauth-btn ft-oauth-btn-ghost"
                    data-ft-oauth-model-restore={model.id}
                    onClick={() => void handleRestore(model.id)}
                    disabled={rowBusy}
                  >
                    {t(locale, 'oauth.models.restore')}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="ft-oauth-btn ft-oauth-btn-ghost"
                    data-ft-oauth-model-remove={model.id}
                    onClick={() => void handleRemove(model)}
                    disabled={rowBusy}
                  >
                    {t(locale, 'oauth.models.hide')}
                  </button>
                )}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  )
}

export default OAuthModelsModal
