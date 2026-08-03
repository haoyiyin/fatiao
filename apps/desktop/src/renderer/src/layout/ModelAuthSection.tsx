import { useState, useEffect, useCallback } from 'react'
import {
  Button, Divider, Input, List, Modal, Popconfirm, Radio, Select, Space, Tag, message
} from 'antd'
import { CloudOutlined, ReloadOutlined } from '@ant-design/icons'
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

interface CustomModelRow {
  id: string
  name: string
  baseUrl: string
  modelId: string
  headers?: Record<string, string>
  hasKey: boolean
  createdAt?: string
  updatedAt?: string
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

// ---- component ----

interface Props {
  locale: AppLocale
}

export default function ModelAuthSection({ locale }: Props): JSX.Element {
  const [status, setStatus] = useState<StatusValue | null>(null)
  const [models, setModels] = useState<ModelItem[]>([])
  const [searchQuery, setSearchQuery] = useState('')
  const [providers, setProviders] = useState<ProviderRow[]>([])
  const [loginProviderId, setLoginProviderId] = useState<string | null>(null)
  const [authType, setAuthType] = useState<'api_key' | 'oauth'>('api_key')
  const [apiKey, setApiKey] = useState('')
  const [loggingIn, setLoggingIn] = useState(false)
  const [loading, setLoading] = useState(false)
  const [promptModal, setPromptModal] = useState<{
    requestId: string
    message?: string
    options: Array<{ label: string; value: string }>
  } | null>(null)
  const [promptValue, setPromptValue] = useState('')

  // custom models
  const [customModels, setCustomModels] = useState<CustomModelRow[]>([])
  const [customModalOpen, setCustomModalOpen] = useState(false)
  const [customEditingId, setCustomEditingId] = useState<string | null>(null)
  const [customForm, setCustomForm] = useState<{
    name: string
    baseUrl: string
    modelId: string
    apiKey: string
  }>({ name: '', baseUrl: '', modelId: '', apiKey: '' })

  // ---- data loading ----

  const loadStatus = useCallback(async () => {
    setLoading(true)
    try {
      const res = asResult<StatusValue>(await window.api.modelAuthStatus())
      if (res.ok) setStatus(res.value)
    } catch { /* ignore */ }
    setLoading(false)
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

  const loadCustomModels = useCallback(async () => {
    try {
      const res = asResult<{ models: CustomModelRow[] }>(await window.api.modelAuthListCustomModels())
      if (res.ok && Array.isArray(res.value.models)) setCustomModels(res.value.models)
    } catch { /* ignore */ }
  }, [])

  // hydrate on mount (SettingsDrawer destroyOnClose → remounts each open)
  useEffect(() => {
    loadStatus()
    loadModels()
    loadCustomModels()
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
          message.info(t(locale, 'settings.model.oauthOpened'))
          break
        case 'device_code': {
          const code = ev.userCode ?? ev.code ?? ''
          const uri = ev.verificationUri ?? ev.verificationUrl ?? ''
          message.info(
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
          loadCustomModels()
          loadProviders(searchQuery || undefined)
          break
        case 'custom_models_changed':
          loadStatus()
          loadModels()
          loadCustomModels()
          break
        case 'error':
          message.error(t(locale, 'settings.model.loginFail', { message: ev.message ?? '' }))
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
        Modal.confirm({
          title: messageText,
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

  async function handleSetDefault(composite: string) {
    const idx = composite.indexOf('/')
    if (idx === -1) return
    const providerId = composite.slice(0, idx)
    const modelId = composite.slice(idx + 1)
    const res = asResult<unknown>(await window.api.modelAuthSetDefaultModel(providerId, modelId))
    if (res.ok) {
      loadStatus()
    } else {
      message.error(res.message)
    }
  }

  function openLogin(p: ProviderRow) {
    setLoginProviderId(p.providerId)
    if (p.supportsOauth && !p.supportsApiKey) setAuthType('oauth')
    else if (p.supportsApiKey) setAuthType('api_key')
    else if (p.supportsOauth) setAuthType('oauth')
    else setAuthType('api_key')
    setApiKey('')
  }

  async function handleLogin(providerId: string) {
    if (loggingIn) {
      message.warning(t(locale, 'settings.model.loginBusy'))
      return
    }
    if (authType === 'api_key' && !apiKey.trim()) {
      message.error(t(locale, 'settings.model.loginFail', { message: 'API key required' }))
      return
    }
    setLoggingIn(true)
    try {
      const res = asResult<unknown>(await window.api.modelAuthLogin({
        providerId,
        type: authType,
        apiKey: authType === 'api_key' ? apiKey : undefined
      }))
      if (!res.ok) {
        message.error(t(locale, 'settings.model.loginFail', { message: res.message }))
        return
      }
      setApiKey('')
      setLoginProviderId(null)
      message.success(t(locale, 'settings.model.loginOk'))
      await loadStatus()
      await loadModels()
      await loadProviders(searchQuery || undefined)
    } finally {
      setLoggingIn(false)
    }
  }

  async function handleCancelLogin() {
    try { await window.api.modelAuthCancelLogin() } catch { /* ignore */ }
    setLoggingIn(false)
    setLoginProviderId(null)
    setApiKey('')
  }

  async function handleLogout(providerId: string) {
    const res = asResult<unknown>(await window.api.modelAuthLogout(providerId))
    if (res.ok) {
      message.success(t(locale, 'settings.model.logoutOk'))
      loadStatus()
      loadModels()
    } else {
      message.error(res.message)
    }
  }

  async function handleRefresh() {
    await loadStatus()
    await loadModels()
    if (searchQuery) await loadProviders(searchQuery)
    await loadCustomModels()
  }

  // ---- custom model actions ----

  function openCustomAdd() {
    setCustomEditingId(null)
    setCustomForm({ name: '', baseUrl: '', modelId: '', apiKey: '' })
    setCustomModalOpen(true)
  }

  function openCustomEdit(m: CustomModelRow) {
    setCustomEditingId(m.id)
    setCustomForm({ name: m.name, baseUrl: m.baseUrl, modelId: m.modelId, apiKey: '' })
    setCustomModalOpen(true)
  }

  async function handleCustomSave() {
    const { name, baseUrl, modelId, apiKey } = customForm
    if (!name.trim() || !baseUrl.trim() || !modelId.trim()) return
    try {
      const url = new URL(baseUrl)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        message.error(t(locale, 'settings.model.custom.invalidUrl'))
        return
      }
    } catch {
      message.error(t(locale, 'settings.model.custom.invalidUrl'))
      return
    }
    const input: Parameters<typeof window.api.modelAuthUpsertCustomModel>[0] = {
      name: name.trim(),
      baseUrl: baseUrl.trim(),
      modelId: modelId.trim(),
    }
    if (customEditingId) input.id = customEditingId
    if (apiKey.trim()) input.apiKey = apiKey.trim()

    const res = asResult<unknown>(await window.api.modelAuthUpsertCustomModel(input as { id: string; name: string; baseUrl: string; modelId: string; apiKey?: string }))
    if (res.ok) {
      message.success(t(locale, 'settings.model.custom.saveOk'))
      setCustomModalOpen(false)
      await loadCustomModels()
      await loadModels()
      await loadStatus()
    } else {
      const msg = res.message || ''
      message.error(
        /already exists|name already/i.test(msg)
          ? t(locale, 'settings.model.custom.duplicateName')
          : msg,
      )
    }
  }

  async function handleCustomRemove(id: string) {
    const res = asResult<unknown>(await window.api.modelAuthRemoveCustomModel(id))
    if (res.ok) {
      message.success(t(locale, 'settings.model.custom.removeOk'))
      await loadCustomModels()
      await loadModels()
    } else {
      message.error(res.message)
    }
  }

  // ---- derived ----

  const customNameById = new Map(customModels.map((c) => [c.id, c.name]))
  const modelOptions = models.map((m) => {
    const customName = m.providerId.startsWith('custom_')
      ? (customNameById.get(m.providerId) || m.name || m.id)
      : null
    return {
      // custom: show user name only; catalog: provider / model
      label: customName ?? `${m.providerId} / ${m.name ?? m.id}`,
      value: `${m.providerId}/${m.id}`,
    }
  })

  const compositeDefault = status?.defaultProvider && status?.defaultModel
    ? `${status.defaultProvider}/${status.defaultModel}`
    : undefined

  const hasCredentials = (status?.credentials?.length ?? 0) > 0

  return (
    <div>
      <div style={{ marginBottom: 8, fontWeight: 500 }} title={t(locale, 'settings.model')}>
        <CloudOutlined aria-label={t(locale, 'settings.model')} />
      </div>

      {status?.envLocked && (
        <div style={{ marginBottom: 12, fontSize: 12, color: 'var(--ft-text-secondary)' }}>
          {t(locale, 'settings.model.envLocked')}
        </div>
      )}

      {/* current model */}
      <div style={{ marginBottom: 16 }}>
        <div style={{ marginBottom: 4, fontSize: 13, color: 'var(--ft-text-secondary)' }}>
          {t(locale, 'settings.model.current')}
        </div>
        <Select
          value={compositeDefault}
          onChange={handleSetDefault}
          options={modelOptions}
          placeholder={t(locale, 'settings.model.select')}
          style={{ width: '100%' }}
          notFoundContent={t(locale, 'settings.model.noModels')}
          popupMatchSelectWidth={false}
          disabled={status?.envLocked || status?.defaultSource === 'env'}
        />
      </div>

      <Button
        icon={<ReloadOutlined />}
        loading={loading}
        onClick={handleRefresh}
        size="small"
        style={{ marginBottom: 16 }}
      >
        {t(locale, 'settings.model.refresh')}
      </Button>

      {/* configured credentials */}
      {hasCredentials && (
        <>
          <div style={{ marginBottom: 4, fontSize: 13, fontWeight: 500 }}>
            {t(locale, 'settings.model.configured')}
          </div>
          <List
            size="small"
            dataSource={status!.credentials}
            renderItem={(cred) => (
              <List.Item
                actions={cred.canLogout ? [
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
                ] : undefined}
              >
                <List.Item.Meta
                  title={
                    cred.providerId.startsWith('custom_')
                      ? (customNameById.get(cred.providerId) || cred.name || cred.providerId)
                      : (cred.name ?? cred.providerId)
                  }
                  description={
                    <Space size={4} wrap>
                      {cred.type ? <Tag>{cred.type === 'api_key' ? t(locale, 'settings.model.apiKey') : t(locale, 'settings.model.oauth')}</Tag> : null}
                      {cred.source ? <Tag color="default">{sourceLabel(cred.source, locale)}</Tag> : null}
                    </Space>
                  }
                />
              </List.Item>
            )}
          />
        </>
      )}

      <Divider style={{ margin: '16px 0' }} />

      {/* add provider */}
      <div style={{ marginBottom: 8, fontWeight: 500 }}>
        {t(locale, 'settings.model.add')}
      </div>

      <Input.Search
        placeholder={t(locale, 'settings.model.search')}
        value={searchQuery}
        onChange={(e) => setSearchQuery(e.target.value)}
        allowClear
        style={{ marginBottom: 8 }}
      />

      {providers.length > 0 && (
        <List
          size="small"
          dataSource={providers}
          renderItem={(p) => (
            <div style={{ marginBottom: 8 }}>
              <List.Item
                onClick={() => openLogin(p)}
                style={{ cursor: 'pointer' }}
              >
                <List.Item.Meta
                  title={p.name ?? p.providerId}
                  description={p.configured ? (
                    <Tag color="blue">{t(locale, 'settings.model.configured')}</Tag>
                  ) : null}
                />
              </List.Item>

              {loginProviderId === p.providerId && (
                <div style={{
                  padding: '8px 12px',
                  background: 'var(--ft-bg-elevated)',
                  borderRadius: 6,
                  marginTop: 4
                }}>
                  <div style={{ marginBottom: 8, fontSize: 13, fontWeight: 500 }}>
                    {t(locale, 'settings.model.authType')}
                  </div>
                  <Radio.Group
                    value={authType}
                    onChange={(e) => setAuthType(e.target.value)}
                    style={{ marginBottom: 12 }}
                  >
                    <Radio value="api_key" disabled={!p.supportsApiKey}>
                      {t(locale, 'settings.model.apiKey')}
                    </Radio>
                    <Radio value="oauth" disabled={!p.supportsOauth}>
                      {t(locale, 'settings.model.oauth')}
                    </Radio>
                  </Radio.Group>

                  {authType === 'api_key' && (
                    <div style={{ marginBottom: 12 }}>
                      <Input.Password
                        placeholder="sk-…"
                        value={apiKey}
                        onChange={(e) => setApiKey(e.target.value)}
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
                      onClick={() => handleLogin(p.providerId)}
                    >
                      {t(locale, 'settings.model.login')}
                    </Button>
                    <Button onClick={handleCancelLogin}>
                      {t(locale, 'common.cancel')}
                    </Button>
                  </Space>
                </div>
              )}
            </div>
          )}
        />
      )}

      <Divider style={{ margin: '16px 0' }} />

      {/* custom models */}
      <div style={{ marginBottom: 8, fontWeight: 500 }}>
        {t(locale, 'settings.model.custom')}
      </div>

      {customModels.length > 0 && (
        <List
          size="small"
          dataSource={customModels}
          style={{ marginBottom: 8 }}
          renderItem={(m) => (
            <List.Item
              actions={[
                <Button key="edit" size="small" type="link" onClick={() => openCustomEdit(m)}>
                  {t(locale, 'settings.model.custom.edit')}
                </Button>,
                <Popconfirm
                  key="remove"
                  title={t(locale, 'settings.model.custom.removeConfirm')}
                  onConfirm={() => handleCustomRemove(m.id)}
                  okText={t(locale, 'common.delete')}
                  cancelText={t(locale, 'common.cancel')}
                >
                  <Button size="small" danger type="link">
                    {t(locale, 'settings.model.custom.remove')}
                  </Button>
                </Popconfirm>
              ]}
            >
              <List.Item.Meta
                title={m.name}
                description={
                  <Space size={4} wrap>
                    <span style={{ fontSize: 12, color: 'var(--ft-text-secondary)' }}>
                      {m.modelId}
                    </span>
                    <span style={{ fontSize: 12, color: 'var(--ft-text-secondary)', maxWidth: 120, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' as const }}>
                      {m.baseUrl}
                    </span>
                    <Tag color={m.hasKey ? 'green' : 'default'}>
                      {t(locale, m.hasKey ? 'settings.model.custom.hasKey' : 'settings.model.custom.noKey')}
                    </Tag>
                  </Space>
                }
              />
            </List.Item>
          )}
        />
      )}

      <Button size="small" onClick={openCustomAdd} style={{ marginBottom: 16 }}>
        {t(locale, 'settings.model.custom.add')}
      </Button>

      {/* custom model modal */}
      <Modal
        open={customModalOpen}
        title={customEditingId ? t(locale, 'settings.model.custom.edit') : t(locale, 'settings.model.custom.add')}
        onOk={handleCustomSave}
        onCancel={() => setCustomModalOpen(false)}
        okText={t(locale, 'common.save')}
        cancelText={t(locale, 'common.cancel')}
        destroyOnClose
      >
        <div style={{ marginBottom: 12 }}>
          <div style={{ marginBottom: 4, fontSize: 13 }}>{t(locale, 'settings.model.custom.name')}</div>
          <Input
            value={customForm.name}
            onChange={(e) => setCustomForm(prev => ({ ...prev, name: e.target.value }))}
            placeholder="My Model"
          />
        </div>
        <div style={{ marginBottom: 12 }}>
          <div style={{ marginBottom: 4, fontSize: 13 }}>{t(locale, 'settings.model.custom.baseUrl')}</div>
          <Input
            value={customForm.baseUrl}
            onChange={(e) => setCustomForm(prev => ({ ...prev, baseUrl: e.target.value }))}
            placeholder="https://api.openai.com/v1"
          />
        </div>
        <div style={{ marginBottom: 12 }}>
          <div style={{ marginBottom: 4, fontSize: 13 }}>{t(locale, 'settings.model.custom.modelId')}</div>
          <Input
            value={customForm.modelId}
            onChange={(e) => setCustomForm(prev => ({ ...prev, modelId: e.target.value }))}
            placeholder="gpt-4o"
          />
        </div>
        <div style={{ marginBottom: 12 }}>
          <div style={{ marginBottom: 4, fontSize: 13 }}>{t(locale, 'settings.model.apiKey')}</div>
          <Input.Password
            value={customForm.apiKey}
            onChange={(e) => setCustomForm(prev => ({ ...prev, apiKey: e.target.value }))}
            placeholder={customEditingId ? t(locale, 'settings.model.apiKeyHint') : 'sk-…'}
          />
        </div>
      </Modal>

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
