/**
 * Issue #120 — Bot Config ▸ Credentials. Per-bot Website Logins and API Keys.
 *
 * STRICTLY bot-scoped: every call passes `botId`, and switching bots clears any
 * revealed plaintext immediately. Secrets are only ever fetched on an explicit
 * Reveal or Copy click through `botCredentialsReveal`; list responses carry
 * metadata only (`hasSecret: true`, never the value).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  App,
  Button,
  Form,
  Input,
  Modal,
  Popconfirm,
  Select,
  Spin,
  Switch,
  Tag,
  Typography,
} from 'antd'
import {
  CopyOutlined,
  DeleteOutlined,
  EditOutlined,
  EyeInvisibleOutlined,
  EyeOutlined,
  KeyOutlined,
  PlusOutlined,
} from '@ant-design/icons'
import { t } from '../i18n/i18n'

const { Text } = Typography
export const MASKED_SECRET = '••••••••'

export interface CredentialFormState {
  kind: BotCredentialKind
  label: string
  domains: string
  username: string
  password: string
  authScheme: BotAuthScheme
  headerName: string
  envVarName: string
  allowBashEnv: boolean
  apiKey: string
  notes: string
}

export const EMPTY_CREDENTIAL_FORM: CredentialFormState = {
  kind: 'login',
  label: '',
  domains: '',
  username: '',
  password: '',
  authScheme: 'bearer',
  headerName: '',
  envVarName: '',
  allowBashEnv: false,
  apiKey: '',
  notes: '',
}

/**
 * Comma / newline separated domains → normalized unique list.
 * Lowercases, trims, drops a scheme/trailing slash and dedupes while keeping order.
 */
export function parseDomainInput(raw: string): string[] {
  if (typeof raw !== 'string') return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const part of raw.split(/[\n,]+/)) {
    let d = part.trim().toLowerCase()
    if (!d) continue
    d = d.replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.+$/, '')
    if (!d) continue
    if (!seen.has(d)) {
      seen.add(d)
      out.push(d)
    }
  }
  return out
}

/** POSIX environment variable name validation (mirrors the host contract). */
export function isValidEnvVarName(raw: string): boolean {
  return /^[A-Z_][A-Z0-9_]*$/.test(typeof raw === 'string' ? raw.trim() : '')
}

export function validateCredentialForm(
  state: CredentialFormState,
  editingId: string | null,
): { ok: boolean; errors: Record<string, string> } {
  const errors: Record<string, string> = {}
  const editing = Boolean(editingId)
  if (!state.label.trim()) errors.label = 'label'
  if (parseDomainInput(state.domains).length === 0) errors.domains = 'domains'
  if (state.kind === 'login') {
    if (!state.username.trim()) errors.username = 'username'
    if (!editing && !state.password.trim()) errors.password = 'password'
  } else {
    if (!editing && !state.apiKey.trim()) errors.apiKey = 'apiKey'
    if (state.authScheme === 'header' && !state.headerName.trim()) errors.headerName = 'headerName'
    const env = state.envVarName.trim()
    if (state.allowBashEnv && !isValidEnvVarName(env)) errors.envVarName = 'envVar'
    else if (env && !isValidEnvVarName(env)) errors.envVarName = 'envVar'
  }
  return { ok: Object.keys(errors).length === 0, errors }
}

export function buildCredentialInput(
  state: CredentialFormState,
  editing: { id: string; kind: BotCredentialKind } | null,
): BotCredentialCreateInput | BotCredentialUpdateInput {
  const label = state.label.trim()
  const domains = parseDomainInput(state.domains)
  const notes = state.notes.trim()
  if (state.kind === 'login') {
    const username = state.username.trim()
    if (editing) {
      const patch: BotCredentialUpdateInput = {
        label,
        domains,
        username,
        notes: notes || null,
      }
      if (state.password.trim()) patch.password = state.password
      return patch
    }
    return {
      kind: 'login',
      label,
      domains,
      username,
      password: state.password,
      ...(notes ? { notes } : {}),
    }
  }
  const authScheme = state.authScheme
  const headerName = state.headerName.trim()
  const envVarName = state.envVarName.trim()
  if (editing) {
    const patch: BotCredentialUpdateInput = {
      label,
      allowedDomains: domains,
      authScheme,
      headerName: authScheme === 'header' ? headerName : null,
      envVarName: envVarName || null,
      allowBashEnv: state.allowBashEnv,
      notes: notes || null,
    }
    if (state.apiKey.trim()) patch.apiKey = state.apiKey
    return patch
  }
  return {
    kind: 'api_key',
    label,
    allowedDomains: domains,
    authScheme,
    ...(authScheme === 'header' ? { headerName } : {}),
    ...(envVarName ? { envVarName } : {}),
    allowBashEnv: state.allowBashEnv,
    apiKey: state.apiKey,
    ...(notes ? { notes } : {}),
  }
}

function formFromMetadata(row: BotCredentialMetadata): CredentialFormState {
  if (row.kind === 'login') {
    return {
      ...EMPTY_CREDENTIAL_FORM,
      kind: 'login',
      label: row.label,
      domains: row.domains.join(', '),
      username: row.username,
      notes: row.notes ?? '',
    }
  }
  return {
    ...EMPTY_CREDENTIAL_FORM,
    kind: 'api_key',
    label: row.label,
    domains: row.allowedDomains.join(', '),
    authScheme: row.authScheme,
    headerName: row.headerName ?? '',
    envVarName: row.envVarName ?? '',
    allowBashEnv: Boolean(row.allowBashEnv),
    notes: row.notes ?? '',
  }
}

function valueOf<T>(raw: unknown): T | null {
  if (raw && typeof raw === 'object' && (raw as { ok?: unknown }).ok === true) {
    return ((raw as { value?: T }).value ?? null) as T | null
  }
  return null
}

function messageOf(raw: unknown): string {
  if (raw && typeof raw === 'object') {
    const m = (raw as { message?: unknown }).message
    if (typeof m === 'string' && m) return m
  }
  return ''
}

function authSchemeLabel(locale: string, scheme: BotAuthScheme): string {
  return t(locale, `bot.credentials.authScheme.${scheme}`)
}

export function BotCredentialsTab({ botId, locale }: { botId: string; locale: string }): JSX.Element {
  const { message } = App.useApp()
  const [rows, setRows] = useState<BotCredentialMetadata[]>([])
  const [loading, setLoading] = useState(true)
  const [revealed, setRevealed] = useState<Record<string, string>>({})
  const [modalOpen, setModalOpen] = useState(false)
  const [editing, setEditing] = useState<BotCredentialMetadata | null>(null)
  const [form, setForm] = useState<CredentialFormState>(EMPTY_CREDENTIAL_FORM)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  const aliveRef = useRef(true)
  const seqRef = useRef(0)

  useEffect(() => {
    aliveRef.current = true
    const seq = ++seqRef.current
    setRevealed({})
    setRows([])
    setModalOpen(false)
    setEditing(null)
    setForm(EMPTY_CREDENTIAL_FORM)
    setErrors({})
    setLoading(true)
    void window.api
      .botCredentialsList(botId)
      .then((res) => {
        if (!aliveRef.current || seq !== seqRef.current) return
        if (!(res as { ok?: boolean })?.ok) {
          message.error(messageOf(res) || t(locale, 'bot.credentials.loadFailed'))
          setRows([])
          return
        }
        const value = valueOf<BotCredentialMetadata[]>(res)
        setRows(Array.isArray(value) ? value : [])
      })
      .catch((err) => {
        if (!aliveRef.current || seq !== seqRef.current) return
        message.error(err instanceof Error ? err.message : t(locale, 'bot.credentials.loadFailed'))
        setRows([])
      })
      .finally(() => {
        if (!aliveRef.current || seq !== seqRef.current) return
        setLoading(false)
      })
    return () => {
      aliveRef.current = false
      seqRef.current++
      // Never retain a revealed secret after bot switch / unmount.
      setRevealed({})
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [botId])

  const load = useCallback(() => {
    if (!aliveRef.current) return
    const seq = ++seqRef.current
    setLoading(true)
    void window.api
      .botCredentialsList(botId)
      .then((res) => {
        if (!aliveRef.current || seq !== seqRef.current) return
        const value = valueOf<BotCredentialMetadata[]>(res)
        setRows(Array.isArray(value) ? value : [])
      })
      .catch(() => {
        if (!aliveRef.current || seq !== seqRef.current) return
        setRows([])
      })
      .finally(() => {
        if (!aliveRef.current || seq !== seqRef.current) return
        setLoading(false)
      })
  }, [botId])

  const logins = useMemo(() => rows.filter((r): r is BotLoginMetadata => r.kind === 'login'), [rows])
  const apiKeys = useMemo(() => rows.filter((r): r is BotApiKeyMetadata => r.kind === 'api_key'), [rows])

  const toggleReveal = async (row: BotCredentialMetadata): Promise<void> => {
    if (revealed[row.id]) {
      setRevealed((prev) => {
        const next = { ...prev }
        delete next[row.id]
        return next
      })
      return
    }
    try {
      const res = await window.api.botCredentialsReveal(botId, row.id)
      if (!(res as { ok?: boolean })?.ok || !valueOf<{ secret: string }>(res)?.secret) {
        message.error(messageOf(res) || t(locale, 'bot.credentials.revealFailed'))
        return
      }
      const secret = valueOf<{ secret: string }>(res)?.secret ?? ''
      if (aliveRef.current) setRevealed((prev) => ({ ...prev, [row.id]: secret }))
    } catch (err) {
      message.error(err instanceof Error ? err.message : t(locale, 'bot.credentials.revealFailed'))
    }
  }

  const copySecret = async (row: BotCredentialMetadata): Promise<void> => {
    try {
      let secret = revealed[row.id]
      if (!secret) {
        const res = await window.api.botCredentialsReveal(botId, row.id)
        const fetched = valueOf<{ secret: string }>(res)?.secret
        if (!(res as { ok?: boolean })?.ok || !fetched) {
          message.error(messageOf(res) || t(locale, 'bot.credentials.revealFailed'))
          return
        }
        secret = fetched
      }
      await navigator.clipboard.writeText(secret)
      message.success(t(locale, 'bot.credentials.copied'))
    } catch (err) {
      message.error(err instanceof Error ? err.message : t(locale, 'bot.credentials.copyFailed'))
    }
  }

  const removeRow = async (row: BotCredentialMetadata): Promise<void> => {
    try {
      const res = await window.api.botCredentialsDelete(botId, row.id)
      if (!(res as { ok?: boolean })?.ok) {
        message.error(messageOf(res) || t(locale, 'bot.credentials.deleteFailed'))
        return
      }
      setRevealed((prev) => {
        const next = { ...prev }
        delete next[row.id]
        return next
      })
      message.success(t(locale, 'bot.credentials.deleted'))
      load()
    } catch (err) {
      message.error(err instanceof Error ? err.message : t(locale, 'bot.credentials.deleteFailed'))
    }
  }

  const openCreate = (kind: BotCredentialKind): void => {
    setEditing(null)
    setForm({ ...EMPTY_CREDENTIAL_FORM, kind })
    setErrors({})
    setModalOpen(true)
  }

  const openEdit = (row: BotCredentialMetadata): void => {
    setEditing(row)
    setForm(formFromMetadata(row))
    setErrors({})
    setModalOpen(true)
  }

  const closeModal = (): void => {
    setModalOpen(false)
    setEditing(null)
    setForm(EMPTY_CREDENTIAL_FORM)
    setErrors({})
  }

  const save = async (): Promise<void> => {
    const checked = validateCredentialForm(form, editing?.id ?? null)
    setErrors(checked.errors)
    if (!checked.ok) return
    const payload = buildCredentialInput(form, editing ? { id: editing.id, kind: editing.kind } : null)
    setSaving(true)
    try {
      const res = editing
        ? await window.api.botCredentialsUpdate(botId, editing.id, payload as BotCredentialUpdateInput)
        : await window.api.botCredentialsCreate(botId, payload as BotCredentialCreateInput)
      if (!(res as { ok?: boolean })?.ok) {
        message.error(messageOf(res) || t(locale, 'bot.credentials.saveFailed'))
        return
      }
      message.success(t(locale, 'bot.credentials.saved'))
      closeModal()
      load()
    } catch (err) {
      message.error(err instanceof Error ? err.message : t(locale, 'bot.credentials.saveFailed'))
    } finally {
      setSaving(false)
    }
  }

  const fieldError = (field: string): { validateStatus?: 'error'; help?: string } => {
    const code = errors[field]
    if (!code) return {}
    return { validateStatus: 'error', help: t(locale, `bot.credentials.validation.${code}`) }
  }

  const renderSecret = (row: BotCredentialMetadata): JSX.Element => (
    <span className="ft-credential-secret" data-ft-credential-secret={revealed[row.id] ? 'revealed' : 'masked'}>
      {revealed[row.id] ?? MASKED_SECRET}
    </span>
  )

  const renderActions = (row: BotCredentialMetadata): JSX.Element => {
    const isRevealed = Boolean(revealed[row.id])
    return (
      <div className="ft-credential-actions">
        <Button
          type="text"
          size="small"
          icon={isRevealed ? <EyeInvisibleOutlined /> : <EyeOutlined />}
          onClick={() => void toggleReveal(row)}
          title={t(locale, isRevealed ? 'bot.credentials.hide' : 'bot.credentials.reveal')}
          aria-label={t(locale, isRevealed ? 'bot.credentials.hide' : 'bot.credentials.reveal')}
        >
          {t(locale, isRevealed ? 'bot.credentials.hide' : 'bot.credentials.reveal')}
        </Button>
        <Button
          type="text"
          size="small"
          icon={<CopyOutlined />}
          onClick={() => void copySecret(row)}
          title={t(locale, 'bot.credentials.copy')}
          aria-label={t(locale, 'bot.credentials.copy')}
        >
          {t(locale, 'bot.credentials.copy')}
        </Button>
        <Button
          type="text"
          size="small"
          icon={<EditOutlined />}
          onClick={() => openEdit(row)}
          title={t(locale, 'bot.credentials.edit')}
          aria-label={t(locale, 'bot.credentials.edit')}
        >
          {t(locale, 'bot.credentials.edit')}
        </Button>
        <Popconfirm
          title={t(locale, 'bot.credentials.deleteConfirm')}
          okText={t(locale, 'bot.credentials.delete')}
          cancelText={t(locale, 'common.cancel')}
          okButtonProps={{ danger: true }}
          onConfirm={() => void removeRow(row)}
        >
          <Button
            danger
            type="text"
            size="small"
            icon={<DeleteOutlined />}
            title={t(locale, 'bot.credentials.delete')}
            aria-label={t(locale, 'bot.credentials.delete')}
          >
            {t(locale, 'bot.credentials.delete')}
          </Button>
        </Popconfirm>
      </div>
    )
  }

  return (
    <div className="ft-botconfig-panel ft-credentials-tab" role="tabpanel" id="ft-bot-panel-credentials" aria-labelledby="ft-bot-tab-credentials">
      {loading ? <Spin size="small" /> : null}

      <section className="ft-credentials-section">
        <div className="ft-credentials-section-head">
          <Text strong>{t(locale, 'bot.credentials.section.logins')}</Text>
          <Button type="text" size="small" icon={<PlusOutlined />} onClick={() => openCreate('login')}>
            {t(locale, 'bot.credentials.addLogin')}
          </Button>
        </div>
        {!loading && logins.length === 0 ? (
          <div className="ft-empty-line">{t(locale, 'bot.credentials.empty.logins')}</div>
        ) : null}
        <ul className="ft-credentials-list">
          {logins.map((row) => (
            <li key={row.id} className="ft-credential-card">
              <div className="ft-credential-card-head">
                <Text strong className="ft-credential-label">{row.label}</Text>
                <div className="ft-credential-tags">
                  {row.domains.map((d) => (
                    <Tag key={d} className="ft-credential-tag">{d}</Tag>
                  ))}
                </div>
              </div>
              <div className="ft-credential-meta">
                <span>{t(locale, 'bot.credentials.username')}: {row.username}</span>
                <span>
                  {t(locale, 'bot.credentials.password')}: {renderSecret(row)}
                </span>
              </div>
              {row.notes ? <div className="ft-credential-notes">{row.notes}</div> : null}
              {renderActions(row)}
            </li>
          ))}
        </ul>
      </section>

      <section className="ft-credentials-section">
        <div className="ft-credentials-section-head">
          <Text strong>{t(locale, 'bot.credentials.section.apiKeys')}</Text>
          <Button type="text" size="small" icon={<PlusOutlined />} onClick={() => openCreate('api_key')}>
            {t(locale, 'bot.credentials.addApiKey')}
          </Button>
        </div>
        {!loading && apiKeys.length === 0 ? (
          <div className="ft-empty-line">{t(locale, 'bot.credentials.empty.apiKeys')}</div>
        ) : null}
        <ul className="ft-credentials-list">
          {apiKeys.map((row) => (
            <li key={row.id} className="ft-credential-card">
              <div className="ft-credential-card-head">
                <Text strong className="ft-credential-label">{row.label}</Text>
                <div className="ft-credential-tags">
                  {row.allowedDomains.map((d) => (
                    <Tag key={d} className="ft-credential-tag">{d}</Tag>
                  ))}
                </div>
              </div>
              <div className="ft-credential-meta">
                <span>
                  {t(locale, 'bot.credentials.authScheme')}:{' '}
                  {authSchemeLabel(locale, row.authScheme)}
                  {row.authScheme === 'header' && row.headerName ? ` (${row.headerName})` : ''}
                </span>
                <span>
                  {t(locale, 'bot.credentials.apiKey')}: {renderSecret(row)}
                </span>
                {row.allowBashEnv ? (
                  <span className="ft-credential-badge">
                    <KeyOutlined /> {t(locale, 'bot.credentials.bashEnvBadge')}
                    {row.envVarName ? ` · ${row.envVarName}` : ''}
                  </span>
                ) : row.envVarName ? (
                  <span>{t(locale, 'bot.credentials.envVarName')}: {row.envVarName}</span>
                ) : null}
              </div>
              {row.notes ? <div className="ft-credential-notes">{row.notes}</div> : null}
              {renderActions(row)}
            </li>
          ))}
        </ul>
      </section>

      <Modal
        open={modalOpen}
        title={t(locale, editing ? 'bot.credentials.editTitle' : 'bot.credentials.createTitle')}
        okText={t(locale, 'bot.credentials.save')}
        cancelText={t(locale, 'common.cancel')}
        confirmLoading={saving}
        onOk={() => void save()}
        onCancel={closeModal}
        destroyOnClose
      >
        <Form layout="vertical" className="ft-credential-form">
          <Form.Item label={t(locale, 'bot.credentials.kind')}>
            <Select
              value={form.kind}
              disabled={Boolean(editing)}
              onChange={(kind: BotCredentialKind) => setForm((prev) => ({ ...prev, kind }))}
              options={[
                { value: 'login', label: t(locale, 'bot.credentials.kind.login') },
                { value: 'api_key', label: t(locale, 'bot.credentials.kind.apiKey') },
              ]}
            />
          </Form.Item>
          <Form.Item label={t(locale, 'bot.credentials.label')} {...fieldError('label')}>
            <Input value={form.label} onChange={(e) => setForm((prev) => ({ ...prev, label: e.target.value }))} />
          </Form.Item>
          <Form.Item
            label={t(locale, form.kind === 'login' ? 'bot.credentials.domains' : 'bot.credentials.allowedDomains')}
            extra={t(locale, 'bot.credentials.domainsHint')}
            {...fieldError('domains')}
          >
            <Input.TextArea
              value={form.domains}
              placeholder={t(locale, 'bot.credentials.domainsPlaceholder')}
              autoSize={{ minRows: 2, maxRows: 5 }}
              onChange={(e) => setForm((prev) => ({ ...prev, domains: e.target.value }))}
            />
          </Form.Item>

          {form.kind === 'login' ? (
            <>
              <Form.Item label={t(locale, 'bot.credentials.username')} {...fieldError('username')}>
                <Input value={form.username} onChange={(e) => setForm((prev) => ({ ...prev, username: e.target.value }))} />
              </Form.Item>
              <Form.Item
                label={t(locale, 'bot.credentials.password')}
                extra={editing ? t(locale, 'bot.credentials.passwordKeepHint') : undefined}
                {...fieldError('password')}
              >
                <Input.Password
                  value={form.password}
                  placeholder={t(locale, 'bot.credentials.passwordPlaceholder')}
                  autoComplete="new-password"
                  onChange={(e) => setForm((prev) => ({ ...prev, password: e.target.value }))}
                />
              </Form.Item>
            </>
          ) : (
            <>
              <Form.Item label={t(locale, 'bot.credentials.authScheme')}>
                <Select
                  value={form.authScheme}
                  onChange={(authScheme: BotAuthScheme) => setForm((prev) => ({ ...prev, authScheme }))}
                  options={[
                    { value: 'bearer', label: t(locale, 'bot.credentials.authScheme.bearer') },
                    { value: 'header', label: t(locale, 'bot.credentials.authScheme.header') },
                    { value: 'basic', label: t(locale, 'bot.credentials.authScheme.basic') },
                  ]}
                />
              </Form.Item>
              {form.authScheme === 'header' ? (
                <Form.Item label={t(locale, 'bot.credentials.headerName')} {...fieldError('headerName')}>
                  <Input value={form.headerName} onChange={(e) => setForm((prev) => ({ ...prev, headerName: e.target.value }))} />
                </Form.Item>
              ) : null}
              <Form.Item label={t(locale, 'bot.credentials.allowBashEnv')}>
                <Switch
                  checked={form.allowBashEnv}
                  onChange={(allowBashEnv) => setForm((prev) => ({ ...prev, allowBashEnv }))}
                />
              </Form.Item>
              <Form.Item
                label={t(locale, 'bot.credentials.envVarName')}
                extra={t(locale, 'bot.credentials.envHint')}
                {...fieldError('envVarName')}
              >
                <Input
                  value={form.envVarName}
                  disabled={!form.allowBashEnv}
                  onChange={(e) => setForm((prev) => ({ ...prev, envVarName: e.target.value }))}
                />
              </Form.Item>
              <Form.Item
                label={t(locale, 'bot.credentials.apiKey')}
                extra={editing ? t(locale, 'bot.credentials.apiKeyKeepHint') : undefined}
                {...fieldError('apiKey')}
              >
                <Input.Password
                  value={form.apiKey}
                  placeholder={t(locale, 'bot.credentials.apiKeyPlaceholder')}
                  autoComplete="new-password"
                  onChange={(e) => setForm((prev) => ({ ...prev, apiKey: e.target.value }))}
                />
              </Form.Item>
            </>
          )}

          <Form.Item label={t(locale, 'bot.credentials.notes')}>
            <Input.TextArea
              value={form.notes}
              placeholder={t(locale, 'bot.credentials.notesPlaceholder')}
              autoSize={{ minRows: 2, maxRows: 5 }}
              onChange={(e) => setForm((prev) => ({ ...prev, notes: e.target.value }))}
            />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  )
}

export default BotCredentialsTab
