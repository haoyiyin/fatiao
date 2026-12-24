/**
 * Issue #120 — In-chat Vault Prompt Card.
 *
 * Mounted inside the composer's input dock (ChatComposer + NewTaskPage). When an
 * agent calls `vault.requestCredential`, the host emits `vault_prompt` and this
 * card renders an inline form. The secret is entered in an `Input.Password` and
 * sent straight to the host vault via `vaultPromptRespond` — it never returns to
 * the model and is never stored in session state.
 */
import { useEffect, useState } from 'react'
import { Alert, Button, Input, Tag, Typography } from 'antd'
import { LockOutlined, SafetyCertificateOutlined } from '@ant-design/icons'
import { t, type AppLocale } from '../i18n/i18n'

const { Text } = Typography

export interface VaultPromptFormState {
  mode: 'create' | 'update'
  kind: BotCredentialKind
  label: string
  domains: string
  username: string
  authScheme: BotAuthScheme
  headerName: string
  envVarName: string
  allowBashEnv: boolean
  notes: string
  secret: string
}

export interface VaultPromptPending {
  sessionId: string
  requestId: string
  request: VaultPromptRequestView
}

/** Comma / newline separated domains → normalized unique list. */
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

function isValidEnvVarName(raw: string): boolean {
  return /^[A-Z_][A-Z0-9_]*$/.test(typeof raw === 'string' ? raw.trim() : '')
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null
}

/**
 * Pure queue reducer for `agent:log` payloads. Session-scoped: events for other
 * sessions are ignored; terminal run events clear this session's prompts.
 */
export function applyVaultPromptLog(
  queue: readonly VaultPromptPending[],
  payload: unknown,
  sessionId: string | null | undefined,
): VaultPromptPending[] {
  if (!sessionId) return []
  const rec = asRecord(payload)
  if (!rec) return [...queue]
  if (rec.sessionId !== sessionId) return [...queue]
  const kind = typeof rec.kind === 'string' ? rec.kind : ''
  if (kind === 'done' || kind === 'cancelled' || kind === 'error') return []
  if (kind === 'vault_prompt_resolved') {
    const resolved = asRecord(rec.vaultPromptResolved)
    const rid =
      resolved && typeof resolved.requestId === 'string'
        ? resolved.requestId
        : typeof rec.requestId === 'string'
          ? rec.requestId
          : ''
    if (!rid) return [...queue]
    const next = queue.filter((p) => p.requestId !== rid)
    return next.length === queue.length ? [...queue] : next
  }
  if (kind === 'vault_prompt') {
    const vp = asRecord(rec.vaultPrompt)
    if (!vp || typeof vp.requestId !== 'string' || !vp.requestId) return [...queue]
    const request = vp as unknown as VaultPromptRequestView
    if (queue.some((p) => p.requestId === request.requestId)) return [...queue]
    return [...queue, { sessionId, requestId: request.requestId, request }]
  }
  return [...queue]
}

export function rehydrateVaultPromptQueue(
  events: readonly unknown[],
  sessionId: string | null | undefined,
): VaultPromptPending[] {
  let q: VaultPromptPending[] = []
  for (const ev of events) {
    q = applyVaultPromptLog(q, ev, sessionId)
  }
  return q
}

/**
 * Merge replayed ring-buffer prompts with any live prompts already queued.
 * Preserves order (replayed first), drops resolved requestIds, and deduplicates
 * by requestId so a live + replayed overlap renders once.
 */
export function mergeVaultPromptQueues(
  replayed: readonly VaultPromptPending[],
  live: readonly VaultPromptPending[],
  resolvedIds: ReadonlySet<string>,
): VaultPromptPending[] {
  const out: VaultPromptPending[] = []
  const seen = new Set<string>()
  for (const p of [...replayed, ...live]) {
    if (resolvedIds.has(p.requestId)) continue
    if (seen.has(p.requestId)) continue
    seen.add(p.requestId)
    out.push(p)
  }
  return out
}

export function createVaultPromptForm(req: VaultPromptRequestView): VaultPromptFormState {
  const domains =
    req.kind === 'login'
      ? (req.domains ?? []).join(', ')
      : (req.allowedDomains ?? []).join(', ')
  return {
    mode: req.mode,
    kind: req.kind,
    label: req.label ?? req.existingLabel ?? '',
    domains,
    username: req.username ?? '',
    authScheme: req.authScheme ?? 'bearer',
    headerName: req.headerName ?? '',
    envVarName: req.envVarName ?? '',
    allowBashEnv: Boolean(req.allowBashEnv),
    notes: req.notes ?? '',
    secret: '',
  }
}

export function validateVaultPromptForm(
  state: VaultPromptFormState,
): { ok: boolean; errors: string[] } {
  const errors: string[] = []
  if (!state.label.trim()) errors.push('label')
  if (parseDomainInput(state.domains).length === 0) errors.push('domains')
  if (state.kind === 'login') {
    if (!state.username.trim()) errors.push('username')
  } else {
    if (state.authScheme === 'header' && !state.headerName.trim()) errors.push('headerName')
    const env = state.envVarName.trim()
    if ((state.allowBashEnv || env) && !isValidEnvVarName(env)) errors.push('envVarName')
  }
  if (state.mode === 'create' && !state.secret.trim()) errors.push('secret')
  return { ok: errors.length === 0, errors }
}

export function buildVaultPromptPayload(
  req: VaultPromptRequestView,
  state: VaultPromptFormState,
): BotCredentialCreateInput | BotCredentialUpdateInput {
  const label = state.label.trim()
  const domains = parseDomainInput(state.domains)
  const notes = state.notes.trim()
  const secret = state.secret
  const creating = req.mode === 'create'
  if (req.kind === 'login') {
    const username = state.username.trim()
    if (creating) {
      return {
        kind: 'login',
        label,
        domains,
        username,
        password: secret,
        ...(notes ? { notes } : {}),
      }
    }
    return {
      label,
      domains,
      username,
      ...(secret.trim() ? { password: secret } : {}),
      notes: notes || null,
    }
  }
  const authScheme = state.authScheme
  const headerName = state.headerName.trim()
  const envVarName = state.envVarName.trim()
  if (creating) {
    return {
      kind: 'api_key',
      label,
      allowedDomains: domains,
      authScheme,
      ...(authScheme === 'header' ? { headerName } : {}),
      ...(envVarName ? { envVarName } : {}),
      allowBashEnv: state.allowBashEnv,
      apiKey: secret,
      ...(notes ? { notes } : {}),
    }
  }
  return {
    label,
    allowedDomains: domains,
    authScheme,
    headerName: authScheme === 'header' ? headerName : null,
    envVarName: envVarName || null,
    allowBashEnv: state.allowBashEnv,
    ...(secret.trim() ? { apiKey: secret } : {}),
    notes: notes || null,
  }
}

function messageOf(raw: unknown): string {
  if (raw && typeof raw === 'object') {
    const m = (raw as { message?: unknown }).message
    if (typeof m === 'string' && m) return m
  }
  return ''
}

export function VaultPromptCard({
  sessionId,
  locale,
}: {
  sessionId: string | null | undefined
  locale: AppLocale
}): JSX.Element | null {
  const [queue, setQueue] = useState<VaultPromptPending[]>([])
  const [form, setForm] = useState<VaultPromptFormState | null>(null)
  const [fieldErrors, setFieldErrors] = useState<string[]>([])
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    setQueue([])
    setForm(null)
    setFieldErrors([])
    setSubmitError(null)
    setSubmitting(false)
    if (!sessionId) return
    let cancelled = false
    let liveTerminal = false
    const liveResolvedIds = new Set<string>()
    const off = window.api.onAgentLog((payload) => {
      const rec = asRecord(payload)
      if (rec && rec.sessionId === sessionId) {
        const kind = typeof rec.kind === 'string' ? rec.kind : ''
        if (kind === 'done' || kind === 'cancelled' || kind === 'error') liveTerminal = true
        if (kind === 'vault_prompt_resolved') {
          const resolved = asRecord(rec.vaultPromptResolved)
          const rid =
            resolved && typeof resolved.requestId === 'string'
              ? resolved.requestId
              : typeof rec.requestId === 'string'
                ? rec.requestId
                : ''
          if (rid) liveResolvedIds.add(rid)
        }
      }
      setQueue((prev) => applyVaultPromptLog(prev, payload, sessionId))
    })
    void (async () => {
      try {
        const res = (await window.api.agentSubscribe?.({ sessionId })) as
          | { ok?: boolean; value?: { status?: string; events?: unknown[] } }
          | undefined
        if (
          !cancelled &&
          !liveTerminal &&
          res?.ok &&
          res.value?.status === 'running' &&
          Array.isArray(res.value.events)
        ) {
          const replayed = rehydrateVaultPromptQueue(res.value.events, sessionId)
          if (replayed.length > 0) {
            setQueue((prev) => mergeVaultPromptQueues(replayed, prev, liveResolvedIds))
          }
        }
      } catch {
        // Rehydration is best-effort; live onAgentLog events still drive the card.
      }
    })()
    return () => {
      cancelled = true
      off?.()
    }
  }, [sessionId])

  const req: VaultPromptRequestView | null = queue[0]?.request ?? null
  const requestId = req?.requestId ?? null

  // Active request changed (next queued prompt, new run, or cleared): reset ALL
  // form state so a typed secret can never leak into another request.
  useEffect(() => {
    if (!req) {
      setForm(null)
    } else {
      setForm(createVaultPromptForm(req))
    }
    setFieldErrors([])
    setSubmitError(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestId])

  if (!sessionId || !req || !form) return null

  const dismiss = (id: string): void => {
    setQueue((prev) => prev.filter((p) => p.requestId !== id))
  }

  const save = async (): Promise<void> => {
    if (submitting) return
    const checked = validateVaultPromptForm(form)
    setFieldErrors(checked.errors)
    setSubmitError(null)
    if (!checked.ok) return
    setSubmitting(true)
    try {
      const res = await window.api.vaultPromptRespond({
        requestId: req.requestId,
        action: 'save',
        input: buildVaultPromptPayload(req, form),
      })
      if (res?.ok) {
        dismiss(req.requestId)
      } else {
        setSubmitError(messageOf(res) || t(locale, 'vault.prompt.failed'))
      }
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : t(locale, 'vault.prompt.failed'))
    } finally {
      setSubmitting(false)
    }
  }

  const cancel = async (): Promise<void> => {
    if (submitting) return
    setSubmitting(true)
    try {
      await window.api.vaultPromptRespond({ requestId: req.requestId, action: 'cancel' })
    } catch {
      // Cancel is best-effort; the card still dismisses so the user is not stuck.
    } finally {
      setSubmitting(false)
      dismiss(req.requestId)
    }
  }

  const hasError = (key: string): boolean => fieldErrors.includes(key)
  const fieldHelp = (key: string): string | undefined =>
    hasError(key) ? t(locale, `vault.prompt.validation.${key === 'envVarName' ? 'envVar' : key}`) : undefined

  const isLogin = req.kind === 'login'
  const title =
    req.mode === 'update'
      ? t(locale, 'vault.prompt.title.update')
      : t(locale, 'vault.prompt.title.create')
  const secretLabel = isLogin
    ? t(locale, 'vault.prompt.secret.login')
    : t(locale, 'vault.prompt.secret.apiKey')

  return (
    <div className="ft-vault-prompt-card" data-ft-vault-prompt-card="1" role="dialog" aria-label={title}>
      <div className="ft-vault-prompt-head">
        <SafetyCertificateOutlined className="ft-vault-prompt-icon" />
        <div className="ft-vault-prompt-titles">
          <Text strong className="ft-vault-prompt-title">{title}</Text>
          <div className="ft-vault-prompt-tags">
            <Tag className="ft-vault-prompt-tag">
              {t(locale, isLogin ? 'vault.prompt.kind.login' : 'vault.prompt.kind.apiKey')}
            </Tag>
            {req.existingLabel ? (
              <Text type="secondary" className="ft-vault-prompt-existing">
                {req.existingLabel}
              </Text>
            ) : null}
          </div>
        </div>
        {queue.length > 1 ? <span className="ft-vault-prompt-count">{`1 / ${queue.length}`}</span> : null}
      </div>

      {req.reason ? (
        <div className="ft-vault-prompt-reason">
          <Text type="secondary">{t(locale, 'vault.prompt.reason')}: </Text>
          <Text>{req.reason}</Text>
        </div>
      ) : null}

      <div className="ft-vault-prompt-notice" role="note">
        <LockOutlined className="ft-vault-prompt-notice-icon" />
        <span>{t(locale, 'vault.prompt.notice')}</span>
      </div>

      <div className="ft-vault-prompt-fields">
        <label className="ft-vault-prompt-field">
          <span className="ft-vault-prompt-label">{t(locale, 'vault.prompt.label')}</span>
          <Input
            value={form.label}
            status={hasError('label') ? 'error' : undefined}
            onChange={(e) => setForm((prev) => (prev ? { ...prev, label: e.target.value } : prev))}
          />
          {fieldHelp('label') ? <span className="ft-vault-prompt-error">{fieldHelp('label')}</span> : null}
        </label>

        <label className="ft-vault-prompt-field">
          <span className="ft-vault-prompt-label">{t(locale, 'vault.prompt.domains')}</span>
          <Input.TextArea
            value={form.domains}
            status={hasError('domains') ? 'error' : undefined}
            autoSize={{ minRows: 2, maxRows: 4 }}
            onChange={(e) => setForm((prev) => (prev ? { ...prev, domains: e.target.value } : prev))}
          />
          {fieldHelp('domains') ? <span className="ft-vault-prompt-error">{fieldHelp('domains')}</span> : null}
        </label>

        {isLogin ? (
          <>
            <label className="ft-vault-prompt-field">
              <span className="ft-vault-prompt-label">{t(locale, 'vault.prompt.username')}</span>
              <Input
                value={form.username}
                status={hasError('username') ? 'error' : undefined}
                onChange={(e) => setForm((prev) => (prev ? { ...prev, username: e.target.value } : prev))}
              />
              {fieldHelp('username') ? <span className="ft-vault-prompt-error">{fieldHelp('username')}</span> : null}
            </label>
          </>
        ) : (
          <>
            <label className="ft-vault-prompt-field">
              <span className="ft-vault-prompt-label">{t(locale, 'vault.prompt.authScheme')}</span>
              <select
                className="ft-vault-prompt-select"
                value={form.authScheme}
                onChange={(e) =>
                  setForm((prev) =>
                    prev ? { ...prev, authScheme: e.target.value as BotAuthScheme } : prev,
                  )
                }
              >
                <option value="bearer">{t(locale, 'vault.prompt.authScheme.bearer')}</option>
                <option value="header">{t(locale, 'vault.prompt.authScheme.header')}</option>
                <option value="basic">{t(locale, 'vault.prompt.authScheme.basic')}</option>
              </select>
            </label>
            {form.authScheme === 'header' ? (
              <label className="ft-vault-prompt-field">
                <span className="ft-vault-prompt-label">{t(locale, 'vault.prompt.headerName')}</span>
                <Input
                  value={form.headerName}
                  status={hasError('headerName') ? 'error' : undefined}
                  onChange={(e) => setForm((prev) => (prev ? { ...prev, headerName: e.target.value } : prev))}
                />
                {fieldHelp('headerName') ? (
                  <span className="ft-vault-prompt-error">{fieldHelp('headerName')}</span>
                ) : null}
              </label>
            ) : null}
            <label className="ft-vault-prompt-check">
              <input
                type="checkbox"
                checked={form.allowBashEnv}
                onChange={(e) =>
                  setForm((prev) => (prev ? { ...prev, allowBashEnv: e.target.checked } : prev))
                }
              />
              <span>{t(locale, 'vault.prompt.allowBashEnv')}</span>
            </label>
            <label className="ft-vault-prompt-field">
              <span className="ft-vault-prompt-label">{t(locale, 'vault.prompt.envVarName')}</span>
              <Input
                value={form.envVarName}
                disabled={!form.allowBashEnv}
                status={hasError('envVarName') ? 'error' : undefined}
                onChange={(e) => setForm((prev) => (prev ? { ...prev, envVarName: e.target.value } : prev))}
              />
              {fieldHelp('envVarName') ? (
                <span className="ft-vault-prompt-error">{fieldHelp('envVarName')}</span>
              ) : null}
            </label>
          </>
        )}

        <label className="ft-vault-prompt-field">
          <span className="ft-vault-prompt-label">{secretLabel}</span>
          <Input.Password
            value={form.secret}
            autoComplete="new-password"
            status={hasError('secret') ? 'error' : undefined}
            placeholder={
              req.mode === 'update'
                ? t(locale, 'vault.prompt.secretKeepHint')
                : t(locale, 'vault.prompt.secretPlaceholder')
            }
            onChange={(e) => setForm((prev) => (prev ? { ...prev, secret: e.target.value } : prev))}
          />
          {fieldHelp('secret') ? <span className="ft-vault-prompt-error">{fieldHelp('secret')}</span> : null}
        </label>

        <label className="ft-vault-prompt-field">
          <span className="ft-vault-prompt-label">{t(locale, 'vault.prompt.notes')}</span>
          <Input.TextArea
            value={form.notes}
            autoSize={{ minRows: 2, maxRows: 4 }}
            onChange={(e) => setForm((prev) => (prev ? { ...prev, notes: e.target.value } : prev))}
          />
        </label>
      </div>

      {submitError ? (
        <Alert type="error" showIcon message={submitError} className="ft-vault-prompt-alert" />
      ) : null}

      <div className="ft-vault-prompt-actions">
        <Button type="primary" loading={submitting} onClick={() => void save()}>
          {t(locale, 'vault.prompt.save')}
        </Button>
        <Button disabled={submitting} onClick={() => void cancel()}>
          {t(locale, 'vault.prompt.cancel')}
        </Button>
      </div>
    </div>
  )
}

export default VaultPromptCard
