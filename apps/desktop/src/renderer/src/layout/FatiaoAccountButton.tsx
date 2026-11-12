/**
 * FatiaoAccountButton.tsx — the compact FatiaoAI account control on the Models page.
 *
 * Why it lives here and not in Settings ▸ General: the account exists to spend
 * plan quota on Fatiao-AI models, so its only affordance belongs next to the
 * model list (user decision 2026-11-12). The old email/password card is gone —
 * sign-in now happens on the website and comes back through `fatiao://`.
 *
 * What the renderer does NOT do: build or open any URL. `accountSignIn()` takes
 * no arguments and main constructs the start URL from the configured account
 * origin; the session arrives later as a pushed `FatiaoAccountStatus`.
 */
import { useEffect, useRef, useState } from 'react'
import { App, Button } from 'antd'
import { t } from '../i18n/i18n'
import { useSettings } from '../state/SettingsContext'

type AccountStatus = {
  state?: 'signed-out' | 'signed-in' | 'revoked'
  signedIn?: boolean
  user?: { email?: string; displayName?: string }
  tenant?: { name?: string; role?: string }
  plan?: { slug?: string; name?: string; interval?: string }
  quota?: {
    period?: string
    periodEnd?: string
    creditsRemaining?: number
    creditsPerPeriod?: number
  }
  warning?: 'offline'
  /** Main's code for an accepted-but-unexchangeable callback (never a URL). */
  failed?: string
}
type Result<T> = { ok: true; value: T } | { ok: false; message: string; fatiaoCode?: string }

/** Narrow the `unknown` the preload bridge returns; anything else is "signed out". */
function readStatus(raw: unknown): AccountStatus | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  return raw as AccountStatus
}

/**
 * The compact plan/tenant/quota line shown next to the account identity.
 *
 * The old Settings card printed three labelled rows; this module has no room for
 * them beside `+` (user decision: the account control lives on the Models page),
 * so the same values become ONE muted line + a tooltip that spells out the
 * tenant, the period end and the offline warning. Nothing here is a new page or
 * card, and nothing here is a token.
 */
function accountSummary(status: AccountStatus, locale: string): { line: string; detail: string } {
  const planName = status.plan?.name || status.plan?.slug || '—'
  const quota = status.quota
  const quotaText =
    quota && typeof quota.creditsRemaining === 'number' && typeof quota.creditsPerPeriod === 'number'
      ? t(locale, 'settings.account.quotaValue', {
          remaining: String(quota.creditsRemaining),
          total: String(quota.creditsPerPeriod),
        })
      : t(locale, 'settings.account.quotaUnknown')
  const periodEnd = typeof quota?.periodEnd === 'string' ? new Date(quota.periodEnd) : null
  const periodEndText =
    periodEnd && !Number.isNaN(periodEnd.getTime()) ? periodEnd.toLocaleDateString(locale) : undefined
  const tenantName = status.tenant?.name
  const tenantText = tenantName
    ? `${t(locale, 'settings.account.tenant')}: ${tenantName}${status.tenant?.role ? ` (${status.tenant.role})` : ''}`
    : undefined
  const detail = [
    `${t(locale, 'settings.account.plan')}: ${planName}`,
    ...(tenantText ? [tenantText] : []),
    `${t(locale, 'settings.account.quota')}: ${quotaText}${periodEndText ? ` · ${t(locale, 'settings.account.periodEnd', { date: periodEndText })}` : ''}`,
    ...(status.warning === 'offline' ? [t(locale, 'settings.account.offline')] : []),
    ...(status.state === 'revoked' ? [t(locale, 'settings.account.revoked')] : []),
  ].join('\n')
  // One muted line, still all three values the old card showed: plan, tenant (when
  // the backend sends one) and quota. Truncation is CSS (ellipsis + tooltip), so a
  // narrow window never drops the numbers from the DOM.
  return { line: [planName, tenantName, quotaText].filter(Boolean).join(' · '), detail }
}

export function FatiaoAccountButton(): JSX.Element | null {
  const { settings } = useSettings()
  const { locale } = settings
  const { message } = App.useApp()
  const [status, setStatus] = useState<AccountStatus | undefined>(undefined)
  const [pending, setPending] = useState(false)
  const [busy, setBusy] = useState(false)
  // The subscription is installed ONCE; it must not re-install when antd hands
  // back a new `message` object or the locale changes. Refs carry the live values
  // into that one closure.
  const messageRef = useRef(message)
  messageRef.current = message
  const localeRef = useRef(locale)
  localeRef.current = locale

  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const res = (await window.api.fatiaoaiAccount.accountStatus()) as Result<AccountStatus>
        if (alive && res?.ok) setStatus(readStatus(res.value))
      } catch {
        /* the account surface is best-effort: no status ⇒ the sign-in button */
      }
    })()
    const off = window.api.fatiaoaiAccount.onAccountChanged((payload) => {
      const next = readStatus(payload)
      if (!next) return
      setStatus(next)
      // A callback that arrives while we wait IS the result of the click —
      // whether it produced a session or an exchange the backend refused.
      if (next.signedIn || next.failed) {
        setPending(false)
        if (next.failed) messageRef.current.error(t(localeRef.current, 'settings.account.loginFailed'))
      }
    })
    return () => {
      alive = false
      off?.()
    }
  }, [])

  const signIn = async (): Promise<void> => {
    setPending(true)
    try {
      const res = (await window.api.fatiaoaiAccount.accountSignIn()) as Result<{ started: true }>
      if (!res?.ok) {
        setPending(false)
        message.error(t(locale, 'settings.account.loginFailed'))
      }
    } catch {
      setPending(false)
      message.error(t(locale, 'settings.account.loginFailed'))
    }
  }

  const signOut = async (): Promise<void> => {
    setBusy(true)
    try {
      await window.api.fatiaoaiAccount.accountLogout()
    } catch {
      /* logout is local-first; a failed revoke still signs this device out */
    } finally {
      setBusy(false)
    }
  }

  if (status?.signedIn) {
    const who = status.user?.displayName || status.user?.email || ''
    const { line, detail } = accountSummary(status, locale)
    return (
      <span data-ft-account-status="signed-in" style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
        <span
          style={{ fontSize: 13, color: 'var(--ft-text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
          title={who}
        >
          {t(locale, 'settings.account.signedInAs')}
          {who ? ` · ${who}` : ''}
        </span>
        <span
          data-ft-account-summary="1"
          title={detail}
          style={{
            fontSize: 12,
            color: 'var(--ft-text-muted)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            maxWidth: 260,
          }}
        >
          {line}
          {status.warning === 'offline' ? (
            <span aria-label={t(locale, 'settings.account.offline')} style={{ marginLeft: 6 }}>
              ⚠
            </span>
          ) : null}
        </span>
        <Button type="text" size="small" loading={busy} data-ft-account-signout="1" onClick={() => void signOut()}>
          {t(locale, 'settings.account.signOut')}
        </Button>
      </span>
    )
  }

  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
      {status?.state === 'revoked' ? (
        <span
          data-ft-account-revoked="1"
          style={{ fontSize: 12, color: 'var(--ft-text-muted)', whiteSpace: 'nowrap' }}
        >
          {t(locale, 'settings.account.revoked')}
        </span>
      ) : null}
      <Button
        type="text"
        loading={pending}
        data-ft-account-signin="1"
        aria-label={t(locale, 'settings.account.signInFatiao')}
        title={t(locale, 'settings.account.signInFatiao')}
        onClick={() => void signIn()}
      >
        {pending ? t(locale, 'settings.account.signingIn') : t(locale, 'settings.account.signInFatiao')}
      </Button>
    </span>
  )
}
