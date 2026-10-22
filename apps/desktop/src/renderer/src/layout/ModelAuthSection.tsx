import { useState, useEffect, useCallback, useRef } from 'react'
import {
  Button, Input, List, Modal, App, Popconfirm, Radio, Select, Space, Tag, Tooltip
} from 'antd'
import { SettingOutlined } from '@ant-design/icons'
import { t } from '../i18n/i18n'
import type { AppLocale } from '../i18n/i18n'

// ---- types ----

interface Credential {
  providerId: string
  name?: string
  configured: boolean
  type?: 'api_key' | 'oauth'
  source?: string
  label?: string
  canLogout: boolean
  supportsApiKey: boolean
  supportsOauth: boolean
  /** provider whose endpoint the USER supplies (azure): no login until it is set */
  endpointRequired?: boolean
  endpointConfigured?: boolean
  endpoint?: string
}

interface ModelItem {
  providerId: string
  id: string
  name?: string
}

interface StatusValue {
  defaultProvider: string
  defaultModel: string
  defaultSource: 'env' | 'settings' | 'legacy_file' | 'default'
  canRunPi: boolean
  credentials: Credential[]
  envLocked: boolean
}

interface ProviderRow {
  providerId: string
  name?: string
  configured: boolean
  supportsApiKey: boolean
  supportsOauth: boolean
  /** provider whose endpoint the USER supplies (azure): no login until it is set */
  endpointRequired?: boolean
  endpointConfigured?: boolean
  endpoint?: string
  [key: string]: unknown
}

interface AuthEventPayload {
  type: string
  url?: string
  code?: string
  userCode?: string
  verificationUrl?: string
  verificationUri?: string
  message?: string
}

/** Rows (provider list + configured credentials) that can carry a user-supplied endpoint. */
interface EndpointTarget {
  providerId: string
  name?: string
  endpoint?: string
  endpointConfigured?: boolean
  endpointRequired?: boolean
}

// ---- helpers ----

function asResult<T>(raw: unknown): { ok: true; value: T } | { ok: false; message: string } {
  if (raw && typeof raw === 'object' && 'ok' in raw) {
    const r = raw as { ok: boolean; value?: T; message?: string }
    if (r.ok) return { ok: true, value: r.value as T }
    return { ok: false, message: r.message ?? 'unknown error' }
  }
  return { ok: false, message: 'invalid response' }
}

function isAuthEvent(o: unknown): o is AuthEventPayload {
  return o !== null && typeof o === 'object' && 'type' in (o as Record<string, unknown>)
}

function sourceLabel(source: string | undefined, locale: AppLocale): string {
  switch (source) {
    case 'environment':
    case 'env': return t(locale, 'settings.model.source.environment')
    case 'stored':
    case 'settings': return t(locale, 'settings.model.source.stored')
    case 'legacy_file':
    case 'legacy': return t(locale, 'settings.model.source.legacy')
    default: return source ?? ''
  }
}

// ---- EndpointModal (user-supplied endpoint providers: azure) ----

interface EndpointModalProps {
  locale: AppLocale
  open: boolean
  initialEndpoint?: string
  initialDeploymentMap?: string
  initialApiVersion?: string
  onClose: () => void
  onSaved: (value: { endpoint: string; deploymentMap?: string; apiVersion?: string }) => void
}

/**
 * Three fields: endpoint / deployment map / api version. Save goes through the
 * `modelAuth:setAzureEndpoint` IPC; a rejected endpoint keeps the modal OPEN so
 * the user can fix the host instead of losing what they typed.
 */
function EndpointModal({
  locale, open, initialEndpoint, initialDeploymentMap, initialApiVersion, onClose, onSaved,
}: EndpointModalProps): JSX.Element {
  const { message: msg } = App.useApp()
  const [endpoint, setEndpoint] = useState('')
  const [deploymentMap, setDeploymentMap] = useState('')
  const [apiVersion, setApiVersion] = useState('v1')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!open) return
    setEndpoint(initialEndpoint ?? '')
    setDeploymentMap(initialDeploymentMap ?? '')
    setApiVersion(initialApiVersion || 'v1')
    setSaving(false)
  }, [open, initialEndpoint, initialDeploymentMap, initialApiVersion])

  async function handleSave(): Promise<void> {
    if (saving) return
    setSaving(true)
    const payload = {
      endpoint: endpoint.trim(),
      deploymentMap: deploymentMap.trim() || undefined,
      apiVersion: apiVersion.trim() || undefined,
    }
    try {
      const res = asResult<{ endpoint: string; deploymentMap?: string; apiVersion?: string }>(
        await window.api.modelAuthSetAzureEndpoint(payload)
      )
      if (!res.ok) {
        // keep the modal open — the validator's text names what to fix
        msg.error(res.message)
        return
      }
      msg.success(t(locale, 'settings.model.endpoint.saved'))
      onSaved(payload)
      onClose()
    } catch (err) {
      msg.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open={open}
      title={t(locale, 'settings.model.endpoint')}
      onOk={() => { void handleSave() }}
      onCancel={onClose}
      okText={t(locale, 'settings.model.endpoint.save')}
      cancelText={t(locale, 'common.cancel')}
      confirmLoading={saving}
      destroyOnClose
      width={480}
    >
      <div style={{ marginBottom: 12 }}>
        <div style={{ marginBottom: 4, fontSize: 13 }}>{t(locale, 'settings.model.endpoint')}</div>
        <Input
          value={endpoint}
          placeholder={t(locale, 'settings.model.endpoint.placeholder')}
          onChange={(e) => setEndpoint(e.target.value)}
          onPressEnter={() => { void handleSave() }}
        />
      </div>
      <div style={{ marginBottom: 12 }}>
        <div style={{ marginBottom: 4, fontSize: 13 }}>{t(locale, 'settings.model.endpoint.deployment')}</div>
        <Input
          value={deploymentMap}
          placeholder="gpt-5.1=dep-a,gpt-5.2=dep-b"
          onChange={(e) => setDeploymentMap(e.target.value)}
        />
        <div style={{ fontSize: 12, color: 'var(--ft-text-secondary)' }}>
          {t(locale, 'settings.model.endpoint.deploymentHint')}
        </div>
      </div>
      <div>
        <div style={{ marginBottom: 4, fontSize: 13 }}>{t(locale, 'settings.model.endpoint.apiVersion')}</div>
        <Input
          value={apiVersion}
          placeholder="v1"
          onChange={(e) => setApiVersion(e.target.value)}
        />
      </div>
    </Modal>
  )
}

// ---- component ----

interface Props {
  locale: AppLocale
}

export default function ModelAuthSection({ locale }: Props): JSX.Element {
  const { modal, message: msg } = App.useApp()
  const [status, setStatus] = useState<StatusValue | null>(null)
  const [models, setModels] = useState<ModelItem[]>([])
  const [searchQuery, setSearchQuery] = useState('')
  const [providers, setProviders] = useState<ProviderRow[]>([])
  const [loginProviderId, setLoginProviderId] = useState<string | null>(null)
  const [authType, setAuthType] = useState<'api_key' | 'oauth'>('api_key')
  const [apiKey, setApiKey] = useState('')
  const apiKeyRef = useRef('')
  const [loggingIn, setLoggingIn] = useState(false)

  const [promptModal, setPromptModal] = useState<{
    requestId: string
    message?: string
    options: Array<{ label: string; value: string }>
  } | null>(null)
  const [promptValue, setPromptValue] = useState('')

  const [addProviderOpen, setAddProviderOpen] = useState(false)

  // user-supplied-endpoint modal target (null = closed)
  const [endpointTarget, setEndpointTarget] = useState<EndpointTarget | null>(null)
  // last values saved from THIS window, keyed by providerId — the provider row
  // only carries `endpoint`, so without this a re-open would silently reset the
  // deployment map / api version (omitted fields mean "cleared" host-side).
  const [endpointExtra, setEndpointExtra] = useState<Record<string, { deploymentMap?: string; apiVersion?: string }>>({})

  // ---- data loading ----

  const loadStatus = useCallback(async () => {
    try {
      const res = asResult<StatusValue>(await window.api.modelAuthStatus())
      if (res.ok) setStatus(res.value)
    } catch { /* ignore */ }
  }, [])

  const loadModels = useCallback(async () => {
    try {
      const res = asResult<{ models: ModelItem[] }>(await window.api.modelAuthListModels())
      if (res.ok && Array.isArray(res.value.models)) setModels(res.value.models)
    } catch { /* ignore */ }
  }, [])

  const loadProviders = useCallback(async (query?: string) => {
    try {
      const res = asResult<{ providers: ProviderRow[] }>(await window.api.modelAuthListProviders(query))
      if (res.ok && Array.isArray(res.value.providers)) setProviders(res.value.providers)
    } catch { /* ignore */ }
  }, [])

  // hydrate on mount (SettingsPanel Model tab mount / page remount)
  useEffect(() => {
    loadStatus()
    loadModels()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // search providers on query change
  useEffect(() => {
    loadProviders(searchQuery || undefined)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchQuery])

  // ---- event subscriptions ----

  useEffect(() => {
    const unsubEvent = window.api.onModelAuthEvent((payload: unknown) => {
      if (!isAuthEvent(payload)) return
      const ev = payload
      switch (ev.type) {
        case 'auth_url':
          msg.info(t(locale, 'settings.model.oauthOpened'))
          break
        case 'device_code': {
          const code = ev.userCode ?? ev.code ?? ''
          const uri = ev.verificationUri ?? ev.verificationUrl ?? ''
          msg.info(
            <span>
              {t(locale, 'settings.model.deviceCode', { code })}
              {uri ? (
                <> — <Button type="link" size="small" onClick={() => window.open(uri, '_blank', 'noopener,noreferrer')}>
                  {t(locale, 'settings.model.openVerify')}
                </Button></>
              ) : null}
            </span>,
            8
          )
          break
        }
        case 'login_done':
          loadStatus()
          loadModels()
          loadProviders(searchQuery || undefined)
          break
        case 'error':
          msg.error(t(locale, 'settings.model.loginFail', { message: ev.message ?? '' }))
          setLoggingIn(false)
          loadStatus()
          break
      }
    })

    const unsubPrompt = window.api.onModelAuthPrompt((payload: unknown) => {
      const p = payload as { requestId?: string; type?: string; message?: string; options?: Array<{ id?: string; label?: string; value?: string }>; prompt?: { type?: string; message?: string; options?: Array<{ id?: string; label?: string; value?: string }> } }
      const type = p.type ?? p.prompt?.type
      const requestId = p.requestId
      if (!requestId || !type) return
      const messageText = p.message ?? p.prompt?.message
      const rawOptions = p.options ?? p.prompt?.options
      const options = rawOptions?.map(o => ({ value: (o.id ?? o.value ?? ''), label: (o.label ?? o.id ?? '') })) ?? []

      if (type === 'manual_code') {
        let inputVal = ''
        modal.confirm({
          title: t(locale, 'settings.model.oauthWaitingTitle'),
          content: (
            <Input
              placeholder={t(locale, 'settings.model.deviceCodePlaceholder')}
              onChange={(e) => { inputVal = e.target.value }}
              style={{ marginTop: 12 }}
            />
          ),
          onOk: () => {
            window.api.modelAuthAnswer(requestId, inputVal)
          },
          onCancel: () => {
            window.api.modelAuthAnswer(requestId, '')
          }
        })
      } else if (type === 'select' && options.length > 0) {
        setPromptValue(options[0].value)
        setPromptModal({ requestId, message: messageText, options })
      } else if (type === 'secret') {
        // envApiKeyAuth.login prompts type:'secret'. Main patches the first
        // prompt with the typed key; if that patch misses, empty answer used
        // to look like a dead Login button. Prefer the field the user typed.
        window.api.modelAuthAnswer(requestId, apiKeyRef.current.trim())
      } else {
        window.api.modelAuthAnswer(requestId, '')
      }
    })

    return () => {
      unsubEvent()
      unsubPrompt()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locale])

  // ---- actions ----

  function openLogin(p: ProviderRow) {
    setLoginProviderId(p.providerId)
    if (p.supportsOauth && !p.supportsApiKey) setAuthType('oauth')
    else if (p.supportsApiKey) setAuthType('api_key')
    else if (p.supportsOauth) setAuthType('oauth')
    else setAuthType('api_key')
    setApiKey('')
    apiKeyRef.current = ''
  }

  async function handleLogin(providerId: string): Promise<boolean> {
    if (loggingIn) {
      msg.warning(t(locale, 'settings.model.loginBusy'))
      return false
    }
    if (authType === 'api_key' && !apiKey.trim()) {
      msg.error(t(locale, 'settings.model.loginFail', { message: 'API key required' }))
      return false
    }
    setLoggingIn(true)
    try {
      const typedKey = apiKey.trim()
      apiKeyRef.current = typedKey
      const res = asResult<unknown>(await window.api.modelAuthLogin({
        providerId,
        type: authType,
        apiKey: authType === 'api_key' ? typedKey : undefined
      }))
      if (!res.ok) {
        msg.error(t(locale, 'settings.model.loginFail', { message: res.message }))
        return false
      }
      setApiKey('')
      apiKeyRef.current = ''
      setLoginProviderId(null)
      msg.success(t(locale, 'settings.model.loginOk'))
      await loadStatus()
      await loadModels()
      await loadProviders(searchQuery || undefined)
      return true
    } catch (err) {
      msg.error(t(locale, 'settings.model.loginFail', {
        message: err instanceof Error ? err.message : String(err),
      }))
      return false
    } finally {
      setLoggingIn(false)
    }
  }

  async function handleCancelLogin() {
    try { await window.api.modelAuthCancelLogin() } catch { /* ignore */ }
    setLoggingIn(false)
    setLoginProviderId(null)
    setApiKey('')
    apiKeyRef.current = ''
  }

  async function handleLogout(providerId: string) {
    const res = asResult<unknown>(await window.api.modelAuthLogout(providerId))
    if (res.ok) {
      msg.success(t(locale, 'settings.model.logoutOk'))
      loadStatus()
      loadModels()
    } else {
      msg.error(res.message)
    }
  }

  function openAddProvider() {
    setAddProviderOpen(true)
    setLoginProviderId(null)
    setApiKey('')
    apiKeyRef.current = ''
    setLoggingIn(false)
    setSearchQuery('')
    void loadProviders()
  }

  const reloadAll = useCallback(async (query?: string) => {
    await loadStatus()
    await loadModels()
    await loadProviders(query)
  }, [loadStatus, loadModels, loadProviders])

  // ---- derived ----

  // Render EVERY credential the host reports, plugin-backed rows included. The filter
  // that used to live here dropped `custom_*` / `plugin_*`, so on a box seeded by the
  // fatiao-ai + freeai packs `modelAuthStatus()` answered with 2 credentials
  // (plugin_fatiao-ai "Fatiao-AI", plugin_freeai "免费 AI") and this list still rendered
  // 0 rows — the tab said "Add a model, then pick it in chat" while the composer was
  // running real turns on Fatiao-AI/auto off the same provider registry. This is the one
  // place that names which providers the app uses, so the row stays and the affordances
  // keep their own gates: the endpoint button on `endpointRequired`, logout on `canLogout`
  // (false for plugin rows), and the add-provider modal still filters its own catalog.
  const credentials = status?.credentials ?? []
  const noModelsConfigured = credentials.length === 0

  return (
    <div>
      {status?.envLocked && (
        <div style={{ marginBottom: 12, fontSize: 12, color: 'var(--ft-text-secondary)' }}>
          {t(locale, 'settings.model.envLocked')}
        </div>
      )}

      {/* configured credentials (every provider the host reports, plugin-backed included) */}
      {credentials.length > 0 && (
        <>
          <div style={{ marginBottom: 4, fontSize: 13, fontWeight: 500 }}>
            {t(locale, 'settings.model.configured')}
          </div>
          <List
            size="small"
            dataSource={credentials}
            renderItem={(cred) => {
              // endpoint-required row (azure): same modal as the add-provider flow
              const endpointAction = cred.endpointRequired ? (
                <Tooltip key="endpoint" title={t(locale, 'settings.model.endpoint')}>
                  <Button
                    size="small"
                    type="text"
                    icon={<SettingOutlined />}
                    aria-label={t(locale, 'settings.model.endpoint')}
                    title={t(locale, 'settings.model.endpoint')}
                    onClick={() => setEndpointTarget(cred)}
                  />
                </Tooltip>
              ) : null
              const logoutAction = cred.canLogout ? (
                <Popconfirm
                  key="logout"
                  title={t(locale, 'settings.model.logoutConfirm')}
                  onConfirm={() => handleLogout(cred.providerId)}
                  okText={t(locale, 'settings.model.logout')}
                  cancelText={t(locale, 'common.cancel')}
                >
                  <Button size="small" danger type="link">
                    {t(locale, 'settings.model.logout')}
                  </Button>
                </Popconfirm>
              ) : null
              const actions = [endpointAction, logoutAction].filter(Boolean)
              return (
                <List.Item actions={actions.length > 0 ? actions : undefined}>
                  <List.Item.Meta
                    title={cred.name ?? cred.providerId}
                    description={
                      <Space size={4} wrap>
                        {cred.type ? <Tag>{cred.type === 'api_key' ? t(locale, 'settings.model.apiKey') : t(locale, 'settings.model.oauth')}</Tag> : null}
                        {cred.source ? <Tag color="default">{sourceLabel(cred.source, locale)}</Tag> : null}
                        {cred.endpointRequired ? (
                          <Tag color={cred.endpointConfigured ? 'blue' : 'default'}>
                            {t(locale, 'settings.model.endpoint')}: {cred.endpoint ?? t(locale, 'settings.model.endpoint.notConfigured')}
                          </Tag>
                        ) : null}
                      </Space>
                    }
                  />
                </List.Item>
              )
            }}
          />
        </>
      )}

      {/* empty state */}
      {noModelsConfigured && (
        <div style={{ marginBottom: 16, fontSize: 13, color: 'var(--ft-text-secondary)' }}>
          {t(locale, 'settings.model.configuredEmpty')}
        </div>
      )}

      <Button type="primary" onClick={openAddProvider} style={{ marginBottom: 16 }}>
        {t(locale, 'settings.model.add')}
      </Button>

      {/* add-provider modal (built-in kernel providers only) */}
      <Modal
        open={addProviderOpen}
        title={t(locale, 'settings.model.add')}
        onOk={() => { /* login handled inline */ }}
        onCancel={() => {
          setAddProviderOpen(false)
          setLoginProviderId(null)
          setApiKey('')
          apiKeyRef.current = ''
          setLoggingIn(false)
        }}
        okButtonProps={{ hidden: true }}
        cancelText={t(locale, 'common.cancel')}
        destroyOnClose
        width={560}
      >
        {(() => {
          // Catalog only — never list custom_* / plugin_* entries as "built-in providers".
          const builtinProviders = providers.filter((p) => !p.providerId.startsWith('custom_') && !p.providerId.startsWith('plugin_'))
          const selectedBuiltin = builtinProviders.find((p) => p.providerId === loginProviderId) ?? null
          return (
            <>
              <div style={{ marginBottom: 12 }}>
                <div style={{ marginBottom: 4, fontSize: 13 }}>{t(locale, 'settings.model.add.mode.builtin')}</div>
                <Select
                  showSearch
                  allowClear
                  style={{ width: '100%' }}
                  placeholder={t(locale, 'settings.model.search')}
                  value={loginProviderId ?? undefined}
                  optionFilterProp="label"
                  filterOption={(input, option) => {
                    const label = String(option?.label ?? '').toLowerCase()
                    const value = String(option?.value ?? '').toLowerCase()
                    const q = input.trim().toLowerCase()
                    return !q || label.includes(q) || value.includes(q)
                  }}
                  options={builtinProviders.map((p) => ({
                    value: p.providerId,
                    label: p.name ?? p.providerId,
                  }))}
                  onChange={(val) => {
                    if (!val) {
                      handleCancelLogin()
                      return
                    }
                    const p = builtinProviders.find((x) => x.providerId === val)
                    if (p) openLogin(p)
                  }}
                  notFoundContent={t(locale, 'settings.model.noModels')}
                  popupMatchSelectWidth
                />
              </div>

              {selectedBuiltin && (
                <div style={{
                  padding: '8px 12px',
                  background: 'var(--ft-bg-elevated)',
                  borderRadius: 6,
                }}>
                  {selectedBuiltin.endpointRequired ? (
                    <div style={{ marginBottom: 12 }}>
                      <div style={{ marginBottom: 4, fontSize: 13, fontWeight: 500 }}>
                        {t(locale, 'settings.model.endpoint')}
                      </div>
                      <Space size={8} wrap>
                        <Button
                          size="small"
                          icon={<SettingOutlined />}
                          onClick={() => setEndpointTarget(selectedBuiltin)}
                        >
                          {t(locale, 'settings.model.endpoint')}
                        </Button>
                        <span style={{ fontSize: 12, color: 'var(--ft-text-secondary)' }}>
                          {selectedBuiltin.endpointConfigured && selectedBuiltin.endpoint
                            ? selectedBuiltin.endpoint
                            : t(locale, 'settings.model.endpoint.notConfigured')}
                        </span>
                      </Space>
                      <div style={{ marginTop: 4, fontSize: 12, color: 'var(--ft-text-secondary)' }}>
                        {t(locale, 'settings.model.endpoint.required')}
                      </div>
                    </div>
                  ) : null}

                  <div style={{ marginBottom: 8, fontSize: 13, fontWeight: 500 }}>
                    {t(locale, 'settings.model.authType')}
                  </div>
                  <Radio.Group
                    value={authType}
                    onChange={(e) => setAuthType(e.target.value)}
                    style={{ marginBottom: 12 }}
                  >
                    <Radio value="api_key" disabled={!selectedBuiltin.supportsApiKey}>
                      {t(locale, 'settings.model.apiKey')}
                    </Radio>
                    <Radio value="oauth" disabled={!selectedBuiltin.supportsOauth}>
                      {t(locale, 'settings.model.oauth')}
                    </Radio>
                  </Radio.Group>

                  {authType === 'api_key' && (
                    <div style={{ marginBottom: 12 }}>
                      <Input.Password
                        placeholder="sk-…"
                        value={apiKey}
                        onChange={(e) => {
                          const v = e.target.value
                          apiKeyRef.current = v
                          setApiKey(v)
                        }}
                        style={{ marginBottom: 4 }}
                      />
                      <div style={{ fontSize: 12, color: 'var(--ft-text-secondary)' }}>
                        {t(locale, 'settings.model.apiKeyHint')}
                      </div>
                    </div>
                  )}

                  <Space>
                    <Button
                      type="primary"
                      loading={loggingIn}
                      disabled={selectedBuiltin.endpointRequired === true && selectedBuiltin.endpointConfigured !== true}
                      onClick={async () => {
                        const ok = await handleLogin(selectedBuiltin.providerId)
                        if (ok) setAddProviderOpen(false)
                      }}
                    >
                      {t(locale, 'settings.model.login')}
                    </Button>
                    <Button onClick={handleCancelLogin}>
                      {t(locale, 'common.cancel')}
                    </Button>
                  </Space>
                </div>
              )}
            </>
          )
        })()}
      </Modal>

      {/* endpoint modal (azure: endpoint / deployment map / api version) */}
      <EndpointModal
        locale={locale}
        open={endpointTarget !== null}
        initialEndpoint={endpointTarget?.endpoint}
        initialDeploymentMap={endpointTarget ? endpointExtra[endpointTarget.providerId]?.deploymentMap : undefined}
        initialApiVersion={endpointTarget ? endpointExtra[endpointTarget.providerId]?.apiVersion : undefined}
        onClose={() => setEndpointTarget(null)}
        onSaved={(value) => {
          if (endpointTarget) {
            setEndpointExtra((prev) => ({
              ...prev,
              [endpointTarget.providerId]: { deploymentMap: value.deploymentMap, apiVersion: value.apiVersion },
            }))
          }
          void reloadAll(searchQuery || undefined)
        }}
      />

      {/* select-type prompt modal */}
      {promptModal && (
        <Modal
          open
          title={promptModal.message}
          onOk={() => {
            window.api.modelAuthAnswer(promptModal.requestId, promptValue)
            setPromptModal(null)
          }}
          onCancel={() => {
            window.api.modelAuthAnswer(promptModal.requestId, '')
            setPromptModal(null)
          }}
          okText={t(locale, 'common.save')}
          cancelText={t(locale, 'common.cancel')}
        >
          <Select
            value={promptValue}
            onChange={setPromptValue}
            options={promptModal.options}
            style={{ width: '100%' }}
          />
        </Modal>
      )}
    </div>
  )
}
