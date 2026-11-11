/**
 * FatiaoAccountSection — Settings ▸ General account card.
 *
 * This is a CONSUMER of `window.api.fatiaoaiAccount` only. It never sees a
 * token (the bridge has no token method), never writes credentials to
 * localStorage, and never logs the password or a response body. The password
 * field is local component state cleared on submit.
 *
 * State comes from two places on purpose:
 *   · status  — cold read when the panel mounts (also triggers boot refresh),
 *   · changed — main pushes every transition, so a revoked session flips the
 *               card while Settings is open (no polling).
 */
import { useCallback, useEffect, useState } from 'react'
import type { CSSProperties } from 'react'
import { Button, Input } from 'antd'
import { SafetyCertificateOutlined } from '@ant-design/icons'
import { t } from '../i18n/i18n'
import { useSettings } from '../state/SettingsContext'

type AccountStatus = {
  state: 'signed-out' | 'signed-in' | 'revoked'
  signedIn: boolean
  user?: { id?: string; email?: string; displayName?: string }
  tenant?: { id?: string; name?: string; role?: string }
  plan?: { slug?: string; name?: string }
  quota?: {
    period?: string
    periodEnd?: string
    creditsRemaining?: number
    creditsPerPeriod?: number
  }
  warning?: 'offline'
}

type Result<T> = { ok: true; value: T } | { ok: false; message?: string; fatiaoCode?: string }

type AccountApi = {
  accountStatus: () => Promise<unknown>
  accountLogin: (params: { email: string; password: string }) => Promise<unknown>
  accountLogout: () => Promise<unknown>
  accountRefresh: () => Promise<unknown>
  onAccountChanged: (cb: (payload: unknown) => void) => () => void
}

function accountApi(): AccountApi | undefined {
  const api = (window as unknown as { api?: { fatiaoaiAccount?: AccountApi } }).api
  return api?.fatiaoaiAccount
}

function asResult<T>(raw: unknown): Result<T> {
  if (raw && typeof raw === 'object' && 'ok' in raw) {
    const r = raw as { ok: boolean; value?: T; message?: string; fatiaoCode?: string }
    return r.ok
      ? { ok: true, value: r.value as T }
      : { ok: false, ...(r.message ? { message: r.message } : {}), ...(r.fatiaoCode ? { fatiaoCode: r.fatiaoCode } : {}) }
  }
  return { ok: false }
}

function asStatus(raw: unknown): AccountStatus | null {
  if (!raw || typeof raw !== 'object') return null
  const s = raw as AccountStatus
  if (s.state !== 'signed-out' && s.state !== 'signed-in' && s.state !== 'revoked') return null
  return s
}

function errorCopy(code: string | undefined, locale: string): string {
  if (code === 'E_INVALID_CREDENTIALS') return t(locale, 'settings.account.invalidCredentials')
  if (code === 'E_TOO_MANY_ATTEMPTS') return t(locale, 'settings.account.tooManyAttempts')
  if (code === 'E_ACCOUNT_NETWORK') return t(locale, 'settings.account.offline')
  return t(locale, 'settings.account.loginFailed')
}

export function FatiaoAccountSection(): JSX.Element {
  const { settings } = useSettings()
  const locale = settings.locale
  const api = accountApi()

  const [status, setStatus] = useState<AccountStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    if (!api) return
    const res = asResult<AccountStatus>(await api.accountStatus())
    if (res.ok) setStatus(asStatus(res.value))
  }, [api])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    if (!api) return
    return api.onAccountChanged((payload) => {
      const next = asStatus(payload)
      if (next) setStatus(next)
    })
  }, [api])

  async function signIn(): Promise<void> {
    if (!api) return
    const trimmed = email.trim()
    if (!trimmed) {
      setError(t(locale, 'settings.account.emailRequired'))
      return
    }
    if (!password) {
      setError(t(locale, 'settings.account.passwordRequired'))
      return
    }
    setError(null)
    setBusy(true)
    try {
      const res = asResult<AccountStatus>(await api.accountLogin({ email: trimmed, password }))
      if (!res.ok) {
        setError(errorCopy(res.fatiaoCode, locale))
        return
      }
      const next = asStatus(res.value)
      if (next) setStatus(next)
    } finally {
      // The password lives only for this request; never keep it in component state.
      setPassword('')
      setBusy(false)
    }
  }

  async function signOut(): Promise<void> {
    if (!api) return
    setError(null)
    setBusy(true)
    try {
      const res = asResult<AccountStatus>(await api.accountLogout())
      if (!res.ok) setError(errorCopy(res.fatiaoCode, locale))
      else {
        const next = asStatus(res.value)
        if (next) setStatus(next)
      }
    } finally {
      setBusy(false)
    }
  }

  async function refresh(): Promise<void> {
    if (!api) return
    setError(null)
    setBusy(true)
    try {
      const res = asResult<AccountStatus>(await api.accountRefresh())
      if (!res.ok) setError(errorCopy(res.fatiaoCode, locale))
      else {
        const next = asStatus(res.value)
        if (next) setStatus(next)
      }
    } finally {
      setBusy(false)
    }
  }

  const labelStyle: CSSProperties = { marginBottom: 8, fontWeight: 500 }
  const muted: CSSProperties = { fontSize: 13, color: 'var(--ft-text-secondary)' }
  const row: CSSProperties = { display: 'flex', gap: 8, alignItems: 'center' }

  const signedIn = status?.signedIn === true
  const quota = status?.quota
  const quotaText =
    quota && typeof quota.creditsRemaining === 'number' && typeof quota.creditsPerPeriod === 'number'
      ? t(locale, 'settings.account.quotaValue', {
          remaining: String(quota.creditsRemaining),
          total: String(quota.creditsPerPeriod),
        })
      : t(locale, 'settings.account.quotaUnknown')
  const periodEnd = quota?.periodEnd ? new Date(quota.periodEnd) : null
  const periodEndText =
    periodEnd && !Number.isNaN(periodEnd.getTime()) ? periodEnd.toLocaleDateString(locale) : undefined

  return (
    <div data-ft-account="1" style={{ marginBottom: 24 }}>
      <div style={labelStyle}>
        <SafetyCertificateOutlined /> {t(locale, 'settings.account.title')}
      </div>
      <div style={{ ...muted, marginBottom: 10 }}>{t(locale, 'settings.account.subtitle')}</div>

      {!api || !status ? (
        <div data-ft-account-state="loading" style={muted}>
          {t(locale, 'settings.account.loading')}
        </div>
      ) : signedIn ? (
        <div
          data-ft-account-state="signed-in"
          style={{
            borderRadius: 'var(--ft-radius-lg)',
            background: 'var(--ft-bg-surface)',
            padding: '14px 16px',
          }}
        >
          <div style={{ ...row, justifyContent: 'space-between', marginBottom: 8 }}>
            <div style={{ fontWeight: 500 }}>
              {t(locale, 'settings.account.signedInAs')}
              {status.user?.email ? ` · ${status.user.email}` : ''}
            </div>
            <div style={row}>
              <Button size="small" loading={busy} onClick={() => void refresh()}>
                {t(locale, 'settings.account.refresh')}
              </Button>
              <Button size="small" loading={busy} onClick={() => void signOut()}>
                {t(locale, 'settings.account.signOut')}
              </Button>
            </div>
          </div>
          <div style={muted}>
            {t(locale, 'settings.account.plan')}: {status.plan?.name ?? status.plan?.slug ?? '—'}
            {' · '}
            {t(locale, 'settings.account.tenant')}: {status.tenant?.name ?? '—'}
            {status.tenant?.role ? ` (${status.tenant.role})` : ''}
          </div>
          <div style={{ ...muted, marginTop: 4 }}>
            {t(locale, 'settings.account.quota')}: {quotaText}
            {periodEndText ? ` · ${t(locale, 'settings.account.periodEnd', { date: periodEndText })}` : ''}
          </div>
          {status.warning === 'offline' ? (
            <div data-ft-account-warning="offline" style={{ ...muted, marginTop: 8 }}>
              {t(locale, 'settings.account.offline')}
            </div>
          ) : null}
        </div>
      ) : (
        <div data-ft-account-state={status.state}>
          {status.state === 'revoked' ? (
            <div style={{ ...muted, marginBottom: 8 }}>{t(locale, 'settings.account.revoked')}</div>
          ) : null}
          <div style={{ ...row, flexWrap: 'wrap' }}>
            <Input
              data-ft-account-email="1"
              style={{ width: 220 }}
              value={email}
              placeholder={t(locale, 'settings.account.email')}
              aria-label={t(locale, 'settings.account.email')}
              autoComplete="username"
              onChange={(e) => setEmail(e.target.value)}
              onPressEnter={() => void signIn()}
            />
            <Input.Password
              data-ft-account-password="1"
              style={{ width: 220 }}
              value={password}
              placeholder={t(locale, 'settings.account.password')}
              aria-label={t(locale, 'settings.account.password')}
              autoComplete="current-password"
              onChange={(e) => setPassword(e.target.value)}
              onPressEnter={() => void signIn()}
            />
            <Button type="primary" loading={busy} onClick={() => void signIn()}>
              {busy ? t(locale, 'settings.account.signingIn') : t(locale, 'settings.account.signIn')}
            </Button>
          </div>
          <div style={{ ...muted, marginTop: 8 }}>{t(locale, 'settings.account.signedOutHint')}</div>
        </div>
      )}

      {error ? (
        <div data-ft-account-error="1" style={{ ...muted, marginTop: 8, color: 'var(--ft-danger, #d4380d)' }}>
          {error}
        </div>
      ) : null}
    </div>
  )
}
