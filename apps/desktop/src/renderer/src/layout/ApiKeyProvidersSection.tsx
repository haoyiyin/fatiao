/**
 * API-key providers section for Settings → Model (#119).
 *
 * Flat list + inline expand form (no dialog), matching OAuthProvidersSection
 * and CustomModelsSection. Keys are write-only from the renderer: the host
 * never returns a saved secret, so the password field always starts blank and
 * is only sent when the user types a replacement.
 */
import { useCallback, useEffect, useState } from 'react'
import type { CSSProperties } from 'react'
import { App, Button, Input, Popconfirm, Select } from 'antd'
import { t } from '../i18n/i18n'
import { useSettings } from '../state/SettingsContext'

export interface ApiKeyProviderRow {
  slug: string
  name: string
  nameEn?: string
  nameZh?: string
  description?: string
  descriptionEn?: string
  hasKey: boolean
  configured?: boolean
  requiresEndpoint?: boolean
  endpointConfigured?: boolean
  endpoint?: string
  hostChoices?: string[]
  host?: string
  defaultHost?: string
  modelCount?: number
  models?: unknown[]
}

export interface ApiKeyProviderForm {
  apiKey: string
  endpoint?: string
  host?: string
}

export interface ApiKeyProviderSaveValues {
  slug: string
  apiKey?: string
  endpoint?: string
  host?: string
}

export type ApiKeyFormValidation =
  | { ok: true; values: Omit<ApiKeyProviderSaveValues, 'slug'> }
  | { ok: false; errorKey: string }

export type ApiKeyProviderStatus = 'configured' | 'needsEndpoint' | 'notConfigured'

/** Pick the localized display name (zh UI uses `name`, all other locales prefer `nameEn`). */
export function displayProviderName(
  row: Pick<ApiKeyProviderRow, 'slug' | 'name'> & { nameEn?: string; nameZh?: string },
  locale: string,
): string {
  const isZh = String(locale || '').trim().toLowerCase().startsWith('zh')
  if (isZh) return row.nameZh || row.name || row.nameEn || row.slug || ''
  return row.nameEn || row.name || row.slug || ''
}

/** Configured / needs-endpoint / not-configured status for the row badge. */
export function getProviderStatus(row: ApiKeyProviderRow): ApiKeyProviderStatus {
  const hasKey = row.hasKey === true || row.configured === true
  if (row.requiresEndpoint && row.endpointConfigured !== true && !row.endpoint) return 'needsEndpoint'
  return hasKey ? 'configured' : 'notConfigured'
}

/**
 * Validate and normalize the inline form for a provider:
 *  - standard: a key is required only on first setup (existing key + blank keeps it)
 *  - azure (`requiresEndpoint`): endpoint must be a valid http(s) URL
 *  - qwen (`hostChoices`): host defaults to the first choice and must be listed
 */
export function validateApiKeyForm(
  row: ApiKeyProviderRow,
  form: ApiKeyProviderForm,
): ApiKeyFormValidation {
  const apiKey = String(form.apiKey ?? '').trim()
  const hasKey = row.hasKey === true
  if (!apiKey && !hasKey) {
    return { ok: false, errorKey: 'settings.apiKeys.emptyKeyError' }
  }
  const values: Omit<ApiKeyProviderSaveValues, 'slug'> = {}
  if (apiKey) values.apiKey = apiKey

  if (row.requiresEndpoint) {
    const endpoint = String(form.endpoint ?? '').trim()
    if (!endpoint) return { ok: false, errorKey: 'settings.apiKeys.needsEndpoint' }
    try {
      const parsed = new URL(endpoint)
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        return { ok: false, errorKey: 'settings.apiKeys.needsEndpoint' }
      }
    } catch {
      return { ok: false, errorKey: 'settings.apiKeys.needsEndpoint' }
    }
    values.endpoint = endpoint
  }

  if (Array.isArray(row.hostChoices) && row.hostChoices.length > 0) {
    const host =
      String(form.host ?? '').trim() || row.defaultHost || row.hostChoices[0]
    if (!row.hostChoices.includes(host)) {
      return { ok: false, errorKey: 'settings.apiKeys.hostLabel' }
    }
    values.host = host
  }

  return { ok: true, values }
}

const EMPTY_FORM: ApiKeyProviderForm = { apiKey: '', endpoint: '', host: '' }

const ellipsis: CSSProperties = {
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}

export function ApiKeyProvidersSection(): JSX.Element {
  const { settings } = useSettings()
  const locale = settings.locale
  const { message: msg } = App.useApp()

  const [rows, setRows] = useState<ApiKeyProviderRow[]>([])
  const [expandedSlug, setExpandedSlug] = useState<string | null>(null)
  const [form, setForm] = useState<ApiKeyProviderForm>(EMPTY_FORM)
  const [savingSlug, setSavingSlug] = useState<string | null>(null)
  const [clearingSlug, setClearingSlug] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      const res = await window.api.modelAuthListApiKeyProviders()
      if (res && res.ok === true) {
        const providers = Array.isArray(res.value?.providers) ? res.value.providers : []
        setRows(providers)
      } else {
        msg.error(
          t(locale, 'settings.apiKeys.loadFailed', {
            message: res && res.ok === false ? res.message : '',
          }),
        )
      }
    } catch (err) {
      msg.error(
        t(locale, 'settings.apiKeys.loadFailed', {
          message: err instanceof Error ? err.message : String(err),
        }),
      )
    }
  }, [locale, msg])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    const api = typeof window !== 'undefined' ? window.api : undefined
    if (typeof api?.onModelAuthEvent !== 'function') return undefined
    const off = api.onModelAuthEvent((payload: unknown) => {
      const ev = payload as { type?: string } | null
      if (ev && ev.type === 'custom_models_changed') void load()
    })
    return () => {
      off?.()
    }
  }, [load])

  function openRow(row: ApiKeyProviderRow): void {
    if (expandedSlug === row.slug) {
      setExpandedSlug(null)
      setForm(EMPTY_FORM)
      return
    }
    setExpandedSlug(row.slug)
    setForm({
      apiKey: '',
      endpoint: row.endpoint ?? '',
      host: row.host ?? row.defaultHost ?? row.hostChoices?.[0] ?? '',
    })
  }

  async function handleSave(row: ApiKeyProviderRow): Promise<void> {
    if (savingSlug) return
    const checked = validateApiKeyForm(row, form)
    if (!checked.ok) {
      msg.error(t(locale, checked.errorKey))
      return
    }
    setSavingSlug(row.slug)
    try {
      const res = await window.api.modelAuthSaveApiKeyProvider({
        slug: row.slug,
        ...checked.values,
      })
      if (res && res.ok === true) {
        msg.success(t(locale, 'settings.apiKeys.saved'))
        setExpandedSlug(null)
        setForm(EMPTY_FORM)
        await load()
      } else {
        msg.error(
          t(locale, 'settings.apiKeys.saveFailed', {
            message: res && res.ok === false ? res.message : '',
          }),
        )
      }
    } catch (err) {
      msg.error(
        t(locale, 'settings.apiKeys.saveFailed', {
          message: err instanceof Error ? err.message : String(err),
        }),
      )
    } finally {
      setSavingSlug(null)
    }
  }

  async function handleClear(row: ApiKeyProviderRow): Promise<void> {
    if (clearingSlug) return
    setClearingSlug(row.slug)
    try {
      const res = await window.api.modelAuthClearApiKeyProvider({ slug: row.slug })
      if (res && res.ok === true) {
        msg.success(t(locale, 'settings.apiKeys.cleared'))
        if (expandedSlug === row.slug) {
          setForm((f) => ({ ...f, apiKey: '' }))
        }
        await load()
      } else {
        msg.error(
          t(locale, 'settings.apiKeys.clearFailed', {
            message: res && res.ok === false ? res.message : '',
          }),
        )
      }
    } catch (err) {
      msg.error(
        t(locale, 'settings.apiKeys.clearFailed', {
          message: err instanceof Error ? err.message : String(err),
        }),
      )
    } finally {
      setClearingSlug(null)
    }
  }

  const fieldLabel: CSSProperties = {
    marginBottom: 4,
    fontSize: 13,
    color: 'var(--ft-text-secondary)',
  }

  return (
    <div data-ft-api-keys-section="1">
      <div style={{ marginBottom: 16 }}>
        <div style={{ fontSize: 16, fontWeight: 600, lineHeight: '22px', color: 'var(--ft-text-title)' }}>
          {t(locale, 'settings.apiKeys.title')}
        </div>
        <div style={{ marginTop: 4, fontSize: 12, color: 'var(--ft-text-secondary)' }}>
          {t(locale, 'settings.apiKeys.subtitle')}
        </div>
        <div
          data-ft-api-keys-security-note="1"
          style={{ marginTop: 6, fontSize: 12, color: 'var(--ft-text-muted)' }}
        >
          {t(locale, 'settings.apiKeys.securityNote')}
        </div>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {rows.map((row) => {
          const status = getProviderStatus(row)
          const statusKey =
            status === 'configured'
              ? 'settings.apiKeys.configured'
              : status === 'needsEndpoint'
                ? 'settings.apiKeys.needsEndpoint'
                : 'settings.apiKeys.notConfigured'
          const statusColor =
            status === 'configured'
              ? 'var(--ft-text-title)'
              : status === 'needsEndpoint'
                ? 'var(--ft-danger-text, var(--ft-text-secondary))'
                : 'var(--ft-text-secondary)'
          const count =
            typeof row.modelCount === 'number'
              ? row.modelCount
              : Array.isArray(row.models)
                ? row.models.length
                : 0
          const isOpen = expandedSlug === row.slug
          const hasKey = row.hasKey === true
          const name = displayProviderName(row, locale)
          return (
            <div
              key={row.slug}
              data-ft-api-key-row={row.slug}
              data-ft-api-key-status={status}
              style={{
                padding: '14px 16px',
                border: 'var(--ft-border)',
                borderRadius: 'var(--ft-radius-lg)',
                background: 'var(--ft-bg-elevated)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                    <span
                      style={{
                        ...ellipsis,
                        fontSize: 14,
                        fontWeight: 600,
                        color: 'var(--ft-text-title)',
                      }}
                    >
                      {name}
                    </span>
                    <span
                      data-ft-api-key-badge={status}
                      style={{
                        flex: '0 0 auto',
                        fontSize: 12,
                        color: statusColor,
                        border: 'var(--ft-border)',
                        borderRadius: 999,
                        padding: '1px 8px',
                      }}
                    >
                      {t(locale, statusKey)}
                    </span>
                    <span
                      data-ft-api-key-model-count={row.slug}
                      style={{ flex: '0 0 auto', fontSize: 12, color: 'var(--ft-text-muted)' }}
                    >
                      {t(locale, 'settings.apiKeys.modelCount', { count })}
                    </span>
                  </div>
                </div>
                <Button
                  type="text"
                  size="small"
                  data-ft-api-key-toggle={row.slug}
                  aria-expanded={isOpen}
                  onClick={() => openRow(row)}
                >
                  {t(locale, isOpen ? 'settings.apiKeys.collapse' : 'settings.apiKeys.configure')}
                </Button>
              </div>

              {isOpen ? (
                <div
                  data-ft-api-key-form={row.slug}
                  style={{ marginTop: 12, paddingTop: 12, borderTop: 'var(--ft-border)' }}
                >
                  <div style={{ marginBottom: 12 }}>
                    <div style={fieldLabel}>{t(locale, 'settings.apiKeys.apiKeyLabel')}</div>
                    <Input.Password
                      aria-label={t(locale, 'settings.apiKeys.apiKeyLabel')}
                      value={form.apiKey}
                      autoComplete="new-password"
                      placeholder={t(
                        locale,
                        hasKey
                          ? 'settings.apiKeys.apiKeyReplacePlaceholder'
                          : 'settings.apiKeys.apiKeyPlaceholder',
                      )}
                      onChange={(e) => setForm((f) => ({ ...f, apiKey: e.target.value }))}
                    />
                  </div>

                  {row.requiresEndpoint ? (
                    <div style={{ marginBottom: 12 }}>
                      <div style={fieldLabel}>{t(locale, 'settings.apiKeys.endpointLabel')}</div>
                      <Input
                        aria-label={t(locale, 'settings.apiKeys.endpointLabel')}
                        value={form.endpoint ?? ''}
                        placeholder={t(locale, 'settings.apiKeys.endpointPlaceholder')}
                        onChange={(e) => setForm((f) => ({ ...f, endpoint: e.target.value }))}
                      />
                    </div>
                  ) : null}

                  {Array.isArray(row.hostChoices) && row.hostChoices.length > 0 ? (
                    <div style={{ marginBottom: 12 }}>
                      <div style={fieldLabel}>{t(locale, 'settings.apiKeys.hostLabel')}</div>
                      <Select
                        aria-label={t(locale, 'settings.apiKeys.hostLabel')}
                        style={{ width: '100%' }}
                        value={form.host || row.defaultHost || row.hostChoices[0]}
                        options={row.hostChoices.map((h) => ({ value: h, label: h }))}
                        onChange={(value) => setForm((f) => ({ ...f, host: String(value) }))}
                      />
                    </div>
                  ) : null}

                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <Button
                      type="primary"
                      size="small"
                      data-ft-api-key-save={row.slug}
                      loading={savingSlug === row.slug}
                      disabled={savingSlug !== null && savingSlug !== row.slug}
                      onClick={() => void handleSave(row)}
                    >
                      {t(locale, 'settings.apiKeys.save')}
                    </Button>
                    {hasKey ? (
                      <Popconfirm
                        title={t(locale, 'settings.apiKeys.clearConfirm')}
                        okText={t(locale, 'settings.apiKeys.clear')}
                        cancelText={t(locale, 'common.cancel')}
                        onConfirm={() => void handleClear(row)}
                      >
                        <Button
                          size="small"
                          danger
                          data-ft-api-key-clear={row.slug}
                          loading={clearingSlug === row.slug}
                        >
                          {t(locale, 'settings.apiKeys.clear')}
                        </Button>
                      </Popconfirm>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </div>
          )
        })}
      </div>
    </div>
  )
}

export default ApiKeyProvidersSection
