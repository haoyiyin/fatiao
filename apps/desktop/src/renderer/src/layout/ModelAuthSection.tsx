import { useState, useEffect, useCallback, useRef } from 'react'
import {
  Button, Input, InputNumber, List, Modal, App, Popconfirm, Radio, Segmented, Select, Space, Tag, Tooltip
} from 'antd'
import { DeleteOutlined, EditOutlined } from '@ant-design/icons'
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
  contextWindow?: number
  maxTokens?: number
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

  // custom models
  const [customModels, setCustomModels] = useState<CustomModelRow[]>([])
  const [customModalOpen, setCustomModalOpen] = useState(false)
  const [customEditingId, setCustomEditingId] = useState<string | null>(null)
  const [customForm, setCustomForm] = useState<{
    name: string
    baseUrl: string
    modelId: string
    apiKey: string
    contextWindow: number | undefined
    maxTokens: number | undefined
  }>({ name: '', baseUrl: '', modelId: '', apiKey: '', contextWindow: undefined, maxTokens: undefined })
  const [ctxMode, setCtxMode] = useState<'default' | 'custom'>('default')
  const [maxMode, setMaxMode] = useState<'default' | 'custom'>('default')

  // add modal mode (builtin|custom), only used when !customEditingId
  const [addMode, setAddMode] = useState<'builtin' | 'custom'>('custom')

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

  const loadCustomModels = useCallback(async () => {
    try {
      const res = asResult<{ models: CustomModelRow[] }>(await window.api.modelAuthListCustomModels())
      if (res.ok && Array.isArray(res.value.models)) setCustomModels(res.value.models)
    } catch { /* ignore */ }
  }, [])

  // hydrate on mount (SettingsPanel Model tab mount / page remount)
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
          loadCustomModels()
          loadProviders(searchQuery || undefined)
          break
        case 'custom_models_changed':
          loadStatus()
          loadModels()
          loadCustomModels()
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

  // ---- custom model actions ----

  function openCustomAdd() {
    setCustomEditingId(null)
    setAddMode('custom')
    setLoginProviderId(null)
    setApiKey('')
    apiKeyRef.current = ''
    setSearchQuery('')
    setCustomForm({ name: '', baseUrl: '', modelId: '', apiKey: '', contextWindow: undefined, maxTokens: undefined })
    setCtxMode('default')
    setMaxMode('default')
    setCustomModalOpen(true)
    void loadProviders()
  }

  function openCustomEdit(m: CustomModelRow) {
    setCustomEditingId(m.id)
    setCtxMode(m.contextWindow != null ? 'custom' : 'default')
    setMaxMode(m.maxTokens != null ? 'custom' : 'default')
    setCustomForm({ name: m.name, baseUrl: m.baseUrl, modelId: m.modelId, apiKey: '', contextWindow: m.contextWindow, maxTokens: m.maxTokens })
    setCustomModalOpen(true)
  }

  async function handleCustomSave() {
    const { name, baseUrl, modelId, apiKey } = customForm
    if (!name.trim() || !baseUrl.trim() || !modelId.trim()) return
    try {
      const url = new URL(baseUrl)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        msg.error(t(locale, 'settings.model.custom.invalidUrl'))
        return
      }
    } catch {
      msg.error(t(locale, 'settings.model.custom.invalidUrl'))
      return
    }
    const input: Parameters<typeof window.api.modelAuthUpsertCustomModel>[0] = {
      name: name.trim(),
      baseUrl: baseUrl.trim(),
      modelId: modelId.trim(),
      contextWindow: ctxMode === 'custom' ? customForm.contextWindow : undefined,
      maxTokens: maxMode === 'custom' ? customForm.maxTokens : undefined,
    }
    if (customEditingId) input.id = customEditingId
    if (apiKey.trim()) input.apiKey = apiKey.trim()

    const res = asResult<unknown>(await window.api.modelAuthUpsertCustomModel(input as { id: string; name: string; baseUrl: string; modelId: string; apiKey?: string }))
    if (res.ok) {
      msg.success(t(locale, 'settings.model.custom.saveOk'))
      setCustomModalOpen(false)
      await loadCustomModels()
      await loadModels()
      await loadStatus()
    } else {
      const errText = res.message || ''
      msg.error(
        /already exists|name already/i.test(errText)
          ? t(locale, 'settings.model.custom.duplicateName')
          : errText,
      )
    }
  }

  async function handleCustomRemove(id: string) {
    const res = asResult<unknown>(await window.api.modelAuthRemoveCustomModel(id))
    if (res.ok) {
      msg.success(t(locale, 'settings.model.custom.removeOk'))
      await loadCustomModels()
      await loadModels()
    } else {
      msg.error(res.message)
    }
  }

  // ---- derived ----

  const customNameById = new Map(customModels.map((c) => [c.id, c.name]))

  // built-in credentials only (exclude custom_)
  const builtinCredentials = (status?.credentials ?? []).filter(c => !c.providerId.startsWith('custom_') && !c.providerId.startsWith('plugin_'))
  const hasBuiltinCredentials = builtinCredentials.length > 0
  const noModelsConfigured = customModels.length === 0 && !hasBuiltinCredentials

  return (
    <div>
      {status?.envLocked && (
        <div style={{ marginBottom: 12, fontSize: 12, color: 'var(--ft-text-secondary)' }}>
          {t(locale, 'settings.model.envLocked')}
        </div>
      )}

      {/* configured credentials (built-in only) */}
      {hasBuiltinCredentials && (
        <>
          <div style={{ marginBottom: 4, fontSize: 13, fontWeight: 500 }}>
            {t(locale, 'settings.model.configured')}
          </div>
          <List
            size="small"
            dataSource={builtinCredentials}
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
                  title={cred.name ?? cred.providerId}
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

      {/* custom models list */}
      {customModels.length > 0 && (
        <>
          <div style={{ marginBottom: 4, marginTop: hasBuiltinCredentials ? 12 : 0, fontSize: 13, fontWeight: 500 }}>
            {t(locale, 'settings.model.custom')}
          </div>
          <List
            size="small"
            dataSource={customModels}
            style={{ marginBottom: 8 }}
            renderItem={(m) => (
              <List.Item
                actions={[
                  <Tooltip key="edit" title={t(locale, 'settings.model.custom.edit')}>
                    <Button size="small" type="text" icon={<EditOutlined />} aria-label={t(locale, 'settings.model.custom.edit')} onClick={() => openCustomEdit(m)} />
                  </Tooltip>,
                  <Popconfirm
                    key="remove"
                    title={t(locale, 'settings.model.custom.removeConfirm')}
                    onConfirm={() => handleCustomRemove(m.id)}
                    okText={t(locale, 'common.delete')}
                    cancelText={t(locale, 'common.cancel')}
                  >
                    <Tooltip title={t(locale, 'settings.model.custom.remove')}>
                      <Button size="small" type="text" danger icon={<DeleteOutlined />} aria-label={t(locale, 'settings.model.custom.remove')} />
                    </Tooltip>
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
                      {m.contextWindow != null ? (
                        <Tag>{Math.round(m.contextWindow / 1024)}k</Tag>
                      ) : (
                        <Tag>{t(locale, 'settings.model.custom.modeDefault')}</Tag>
                      )}
                      <Tag color={m.hasKey ? 'green' : 'default'}>
                        {t(locale, m.hasKey ? 'settings.model.custom.hasKey' : 'settings.model.custom.noKey')}
                      </Tag>
                    </Space>
                  }
                />
              </List.Item>
            )}
          />
        </>
      )}

      {/* empty state */}
      {noModelsConfigured && (
        <div style={{ marginBottom: 16, fontSize: 13, color: 'var(--ft-text-secondary)' }}>
          {t(locale, 'settings.model.configuredEmpty')}
        </div>
      )}

      <Button type="primary" onClick={openCustomAdd} style={{ marginBottom: 16 }}>
        {t(locale, 'settings.model.addModel')}
      </Button>

      {/* add/edit modal */}
      <Modal
        open={customModalOpen}
        title={
          customEditingId
            ? t(locale, 'settings.model.custom.edit')
            : t(locale, 'settings.model.addModel')
        }
        onOk={() => {
          if (customEditingId || addMode === 'custom') {
            handleCustomSave()
          }
          // builtin mode: login is handled inline, no modal-ok action
        }}
        onCancel={() => {
          setCustomModalOpen(false)
          setLoginProviderId(null)
          setApiKey('')
          apiKeyRef.current = ''
          setLoggingIn(false)
        }}
        okText={customEditingId || addMode === 'custom' ? t(locale, 'common.save') : undefined}
        okButtonProps={{
          hidden: !customEditingId && addMode === 'builtin',
        }}
        cancelText={t(locale, 'common.cancel')}
        destroyOnClose
        width={560}
      >
        {/* mode selector — only when adding (not editing) */}
        {!customEditingId && (
          <div style={{ marginBottom: 16 }}>
            <Segmented
              value={addMode}
              onChange={(val) => {
                const mode = val as 'builtin' | 'custom'
                setAddMode(mode)
                setLoginProviderId(null)
                setApiKey('')
                apiKeyRef.current = ''
                setLoggingIn(false)
                if (mode === 'builtin') {
                  setSearchQuery('')
                  void loadProviders()
                }
              }}
              options={[
                { label: t(locale, 'settings.model.add.mode.builtin'), value: 'builtin' },
                { label: t(locale, 'settings.model.add.mode.custom'), value: 'custom' },
              ]}
              block
            />
          </div>
        )}

        {/* builtin mode UI */}
        {!customEditingId && addMode === 'builtin' && (() => {
          // Catalog only — never list custom_* entries as "built-in providers".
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
                      onClick={async () => {
                        const ok = await handleLogin(selectedBuiltin.providerId)
                        if (ok) setCustomModalOpen(false)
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

        {/* custom mode UI */}
        {(customEditingId || addMode === 'custom') && (
          <>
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
            <div style={{ marginBottom: 12 }}>
              <div style={{ marginBottom: 4, fontSize: 13 }}>{t(locale, 'settings.model.custom.contextWindow')}</div>
              <Segmented
                size="small"
                value={ctxMode}
                onChange={(val) => setCtxMode(val as 'default' | 'custom')}
                options={[
                  { label: t(locale, 'settings.model.custom.modeDefault'), value: 'default' },
                  { label: t(locale, 'settings.model.custom.modeCustom'), value: 'custom' },
                ]}
              />
              {ctxMode === 'custom' && (
                <InputNumber
                  min={4096}
                  max={1048576}
                  step={1024}
                  value={customForm.contextWindow}
                  onChange={(v) => {
                    if (v == null) return
                    setCustomForm(prev => ({ ...prev, contextWindow: v }))
                  }}
                  style={{ width: '100%', marginTop: 8 }}
                />
              )}
            </div>
            <div style={{ marginBottom: 12 }}>
              <div style={{ marginBottom: 4, fontSize: 13 }}>{t(locale, 'settings.model.custom.maxTokens')}</div>
              <Segmented
                size="small"
                value={maxMode}
                onChange={(val) => setMaxMode(val as 'default' | 'custom')}
                options={[
                  { label: t(locale, 'settings.model.custom.modeDefault'), value: 'default' },
                  { label: t(locale, 'settings.model.custom.modeCustom'), value: 'custom' },
                ]}
              />
              {maxMode === 'custom' && (
                <InputNumber
                  min={512}
                  max={262144}
                  step={512}
                  value={customForm.maxTokens}
                  onChange={(v) => {
                    if (v == null) return
                    setCustomForm(prev => ({ ...prev, maxTokens: v }))
                  }}
                  style={{ width: '100%', marginTop: 8 }}
                />
              )}
            </div>
          </>
        )}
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
