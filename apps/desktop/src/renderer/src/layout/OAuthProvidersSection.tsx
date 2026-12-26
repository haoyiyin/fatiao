import React, { useEffect, useState, useCallback, useRef } from 'react'
import { Popover } from 'antd'
import { useSettings } from '../state/SettingsContext'
import { t, localeToLangTag } from '../i18n/i18n'
import { QuotaRing } from './QuotaRing'
import { OAuthModelsModal } from './OAuthModelsModal'
import { FatiaoTopupModal } from './FatiaoTopupModal'
import { FatiaoGiftCardModal } from './FatiaoGiftCardModal'
import {
  defaultSharingLimitsForProvider,
  FatiaoSharingModal,
  formatUsdFromUnits,
  normalizeRuntimePolicyStatus,
  normalizeSharingSnapshot,
  parseUnitsString,
  parseUsdToUnits,
  pickVersionGateNotice,
  sharingLimitBoundsForProvider,
  sharingMasterState,
  sharingProviderState,
  type SharingProviderDisplayStateView,
} from './FatiaoSharingModal'
import SteamBonusBanner from './SteamBonusBanner'
export { sharingLimitBoundsForProvider } from './FatiaoSharingModal'

import {
  DEFAULT_OAUTH_PROVIDER_CATALOG,
  type QuotaSnapshotView,
  type QuotaWindowView,
  loadQuotaDisplayMode,
  saveQuotaDisplayMode,
  type QuotaDisplayMode,
  isProviderVisibleInConnectedList,
  getProviderRegionConfig,
  buildLoginOptions,
  supportsActiveQuotaRefresh,
  isBalanceOnlyWindow,
  type OAuthProviderStatusItem,
  parseAntigravityCliMissingVersion,
  FATIAOAI_OAUTH_PROVIDER_ID,
  extractFatiaoBalanceView,
  formatUsdAmount,
  validateFatiaoCredentialForm,
  parseFatiaoAuthErrorCode,
  buildFatiaoWebUrl,
  isSharingEligibleProvider,
} from './quotaRingModel'

interface OAuthProviderStatusItemView extends OAuthProviderStatusItem {
  subscribeUrl?: string
}

function validSubscribeUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'https:' ? trimmed : null
  } catch {
    return null
  }
}

interface PendingDeviceCode {
  kind: 'device_code'
  providerId: string
  userCode: string
  verificationUrl: string
}

interface PendingAuthUrl {
  kind: 'auth_url'
  providerId: string
  url: string
}

interface PendingInfo {
  kind: 'info'
  providerId: string
  message: string
}

type PendingState = PendingDeviceCode | PendingAuthUrl | PendingInfo

interface PromptState {
  requestId: string
  providerId: string
  type: 'text' | 'select'
  message: string
  placeholder: string
  options?: { id: string; label: string }[]
}

const PROVIDER_COOLDOWN_MS = 30000
const BUILTIN_OAUTH_PROVIDER_IDS = new Set(DEFAULT_OAUTH_PROVIDER_CATALOG.map(p => p.id))
/** FatiaoAI lives in its own section above Subscription Accounts; the
 *  third-party login select / connected list / quota gating must never
 *  include it (the catalog itself keeps all 10 built-in providers). */
const THIRD_PARTY_OAUTH_PROVIDER_CATALOG = DEFAULT_OAUTH_PROVIDER_CATALOG.filter(p => p.id !== FATIAOAI_OAUTH_PROVIDER_ID)

const SHARING_DEFAULT_CONCURRENCY = 3
const SHARING_DEFAULT_RPM = 20

function findSharingProvider(
  status: FatiaoSharingStatusSnapshot | null,
  providerId: string,
): FatiaoSharingProviderItem | undefined {
  return status?.providers.find((p) => p.providerId === providerId)
}

function parseProbeCooldownUntil(raw?: string): number | null {
  if (!raw) return null
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? ms : null
}

export type SharingAutoPauseTone = 'warn' | 'danger'

/** Format a sharing auto-resume ISO timestamp for the active locale. */
export function formatSharingAutoResumeTime(locale: string, raw?: string | null): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const parsed = Date.parse(trimmed)
  if (!Number.isFinite(parsed)) return null
  const target = new Date(parsed)
  const now = new Date()
  const sameCalendarDay =
    target.getFullYear() === now.getFullYear() &&
    target.getMonth() === now.getMonth() &&
    target.getDate() === now.getDate()
  const options: Intl.DateTimeFormatOptions = sameCalendarDay
    ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }
    : { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }
  try {
    return new Intl.DateTimeFormat(localeToLangTag(locale), options).format(target)
  } catch {
    return null
  }
}

export function sharingAutoPauseTone(reason?: string | null): SharingAutoPauseTone {
  return reason === 'account_banned' || reason === 'plan_expired' || reason === 'insufficient_balance'
    ? 'danger'
    : 'warn'
}

/** Localized auto-pause notice for a sharing provider row; null means render nothing. */
export function formatSharingAutoPauseNotice(
  locale: string,
  reason?: string | null,
  autoResumeAt?: string | null,
): string | null {
  if (!reason) return null
  switch (reason) {
    case 'quota_exhausted': {
      const time = formatSharingAutoResumeTime(locale, autoResumeAt)
      return time
        ? t(locale, 'oauth.sharing.autoPause.quotaExhaustedResume', { time })
        : t(locale, 'oauth.sharing.autoPause.quotaExhausted')
    }
    case 'quota_threshold':
      return t(locale, 'oauth.sharing.autoPause.quotaExhausted')
    case 'insufficient_balance':
      return t(locale, 'oauth.sharing.autoPause.insufficientBalance')
    case 'plan_expired':
      return t(locale, 'oauth.sharing.autoPause.planExpired')
    case 'account_banned':
      return t(locale, 'oauth.sharing.autoPause.accountBanned')
    case 'quota_unavailable':
      return t(locale, 'oauth.sharing.autoPause.quotaUnavailable')
    case 'rate_limited':
      return t(locale, 'oauth.sharing.autoPause.rateLimited')
    case 'upstream_403_breaker':
      return t(locale, 'oauth.sharing.autoPause.upstreamRejected')
    case 'downgrade':
      return null
    default:
      return null
  }
}

/**
 * Merge the sharing snapshot's version gate with the standalone runtime-policy
 * status: a server-side `blocked` verdict always wins, otherwise the sharing
 * snapshot gate is preferred so signed-in users keep the richer snapshot.
 */
export function mergeVersionGateStatus(
  sharingGate: FatiaoDesktopVersionGateStatus | null | undefined,
  runtimeGate: FatiaoDesktopVersionGateStatus | null | undefined,
): FatiaoDesktopVersionGateStatus | undefined {
  if (sharingGate?.status === 'blocked') return sharingGate
  if (runtimeGate?.status === 'blocked') return runtimeGate
  return sharingGate ?? runtimeGate ?? undefined
}

export function sharingProviderStateLabel(
  locale: string,
  providerState: SharingProviderDisplayStateView,
): string {
  switch (providerState) {
    case 'on':
      return t(locale, 'oauth.sharing.statusOn')
    case 'cooling_down':
      return t(locale, 'oauth.sharing.statusCoolingDown')
    case 'downgraded':
      return t(locale, 'oauth.sharing.statusDowngraded')
    case 'paused':
      return t(locale, 'oauth.sharing.statusPaused')
  }
}

/** Map a pre-enable sharing rejection message to localized inline copy. */
export function formatSharingActionError(locale: string, rawMessage?: string | null): string {
  const raw = typeof rawMessage === 'string' ? rawMessage : ''
  if (raw.includes('E_SHARING_QUOTA_EXHAUSTED')) {
    const match = /resetsAt\s*=\s*([^\s,;)]+)/i.exec(raw)
    const rawReset = match ? match[1].trim().replace(/^["']|["']$/g, '') : ''
    const time = formatSharingAutoResumeTime(locale, rawReset)
    return time
      ? t(locale, 'oauth.sharing.error.quotaExhaustedResume', { time })
      : t(locale, 'oauth.sharing.error.quotaExhausted')
  }
  if (raw.includes('E_SHARING_INSUFFICIENT_BALANCE')) {
    return t(locale, 'oauth.sharing.error.insufficientBalance')
  }
  if (raw.includes('E_SHARING_PLAN_EXPIRED')) {
    return t(locale, 'oauth.sharing.error.planExpired')
  }
  if (raw.includes('E_SHARING_ACCOUNT_BANNED')) {
    return t(locale, 'oauth.sharing.error.accountBanned')
  }
  if (raw.includes('E_SHARING_QUOTA_UNAVAILABLE')) {
    return t(locale, 'oauth.sharing.error.quotaUnavailable')
  }
  if (raw.includes('E_SHARING_NO_ELIGIBLE_QUOTA')) {
    return t(locale, 'oauth.sharing.error.noEligibleQuota')
  }
  return raw || t(locale, 'oauth.sharing.errorGeneric')
}

function formatRecheckCooldown(remainingMs: number): string {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return ''
  const totalSeconds = Math.max(1, Math.ceil(remainingMs / 1000))
  if (totalSeconds < 60) return `${totalSeconds}s`
  return `${Math.ceil(totalSeconds / 60)}m`
}

/** Only the built-in subscription providers own this panel — plugin-pack OAuth flows must not hijack it. */
export function isBuiltinOAuthProviderId(id: unknown): id is string {
  return typeof id === 'string' && BUILTIN_OAUTH_PROVIDER_IDS.has(id)
}

export interface OAuthProvidersSectionProps {
  initialLoginIntent?: { providerId: string; nonce: number } | null
  onConsumeLoginIntent?: () => void
  /** "open the FatiaoAI top-up modal" jump (chat-area balance reminder). */
  initialTopupIntent?: { providerId: string; nonce: number } | null
  onConsumeTopupIntent?: () => void
}

type FatiaoLoginMode = 'steam_bind' | 'email_login'

export function OAuthProvidersSection(
  {
    initialLoginIntent = null,
    onConsumeLoginIntent,
    initialTopupIntent = null,
    onConsumeTopupIntent,
  }: OAuthProvidersSectionProps = {},
) {
  const { settings } = useSettings()
  const locale = settings.locale
  const [mode, setMode] = useState<QuotaDisplayMode>(loadQuotaDisplayMode())
  const [providers, setProviders] = useState<OAuthProviderStatusItemView[]>([])
  const [quotas, setQuotas] = useState<Record<string, QuotaSnapshotView>>({})
  const [cooldowns, setCooldowns] = useState<Record<string, number>>({})
  const [pending, setPending] = useState<PendingState | null>(null)
  const [prompt, setPrompt] = useState<PromptState | null>(null)
  const [loginOpen, setLoginOpen] = useState(false)
  const [selectedProviderId, setSelectedProviderId] = useState<string>(() => THIRD_PARTY_OAUTH_PROVIDER_CATALOG[0].id)
  const selectedProviderIdRef = useRef<string>(THIRD_PARTY_OAUTH_PROVIDER_CATALOG[0].id)
  useEffect(() => { selectedProviderIdRef.current = selectedProviderId }, [selectedProviderId])
  const [selectedRegion, setSelectedRegion] = useState<string>(() => getProviderRegionConfig(THIRD_PARTY_OAUTH_PROVIDER_CATALOG[0].id)?.defaultRegion ?? '')
  const [loginInFlight, setLoginInFlight] = useState(false)
  const [fatiaoLoginInFlight, setFatiaoLoginInFlight] = useState(false)
  const [copiedCode, setCopiedCode] = useState(false)
  const [promptInput, setPromptInput] = useState('')
  const [loginError, setLoginError] = useState<string | null>(null)
  const [fatiaoLoginError, setFatiaoLoginError] = useState<string | null>(null)
  const [nowMs, setNowMs] = useState(() => Date.now())
  const [refreshingAll, setRefreshingAll] = useState(false)
  const [refreshError, setRefreshError] = useState<string | null>(null)
  const refreshAllSeqRef = useRef(0)
  const cooldownTimeoutsRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
  const loginSeqRef = useRef(0)
  // ── FatiaoAI email/password binding form ──────────────────────────────────
  /** Dedicated FatiaoAI-section sign-in form (never inside the third-party login card). */
  const [fatiaoLoginOpen, setFatiaoLoginOpen] = useState(false)
  const [fatiaoMode, setFatiaoMode] = useState<FatiaoLoginMode>('email_login')
  const [fatiaoEmail, setFatiaoEmail] = useState('')
  const [fatiaoPassword, setFatiaoPassword] = useState('')
  const [fatiaoConfirmPassword, setFatiaoConfirmPassword] = useState('')
  const [fatiaoEmailCode, setFatiaoEmailCode] = useState('')
  const [fatiaoCodeSending, setFatiaoCodeSending] = useState(false)
  const [fatiaoCodeCooldown, setFatiaoCodeCooldown] = useState(0)
  const [fatiaoCodeNotice, setFatiaoCodeNotice] = useState<string | null>(null)
  const [fatiaoBindAccountExists, setFatiaoBindAccountExists] = useState<boolean | null>(null)
  const [fatiaoBindCheckedEmail, setFatiaoBindCheckedEmail] = useState('')
  const [steamAvailable, setSteamAvailable] = useState(false)
  const fatiaoActiveConnectedRef = useRef(false)
  const clearFatiaoSecrets = useCallback(() => {
    setFatiaoPassword('')
    setFatiaoConfirmPassword('')
    setFatiaoEmailCode('')
    setFatiaoCodeNotice(null)
    setFatiaoBindAccountExists(null)
    setFatiaoBindCheckedEmail('')
  }, [])
  useEffect(() => {
    if (!(fatiaoCodeCooldown > 0)) return
    const timer = setInterval(() => {
      setFatiaoCodeCooldown((prev) => (prev > 0 ? prev - 1 : 0))
    }, 1000)
    return () => clearInterval(timer)
  }, [fatiaoCodeCooldown > 0])
  /** Provider whose models the management modal is open for (null = closed). */
  const [managingProvider, setManagingProvider] = useState<{ id: string; displayName: string } | null>(null)
  /** FatiaoAI Steam top-up modal (only the connected FatiaoAI row opens it). */
  const [topupOpen, setTopupOpen] = useState(false)
  /** FatiaoAI gift-card redemption modal (connected FatiaoAI row). */
  const [giftCardOpen, setGiftCardOpen] = useState(false)
  /** Unified FatiaoAI balance popover (Top Up / Pricing / Usage Details / Docs). */
  const [fatiaoMenuOpen, setFatiaoMenuOpen] = useState(false)
  /** FatiaoAI model-sharing snapshot + earnings modal (Lane B2 renderer). */
  const [sharingStatus, setSharingStatus] = useState<FatiaoSharingStatusSnapshot | null>(null)
  /** Runtime-policy version gate usable even when signed out / sharing off. */
  const [runtimePolicyGate, setRuntimePolicyGate] = useState<FatiaoDesktopVersionGateStatus | null>(null)
  const [sharingOpen, setSharingOpen] = useState(false)
  const [sharingHelpOpen, setSharingHelpOpen] = useState(false)
  const [sharingBusy, setSharingBusy] = useState(false)
  const [sharingError, setSharingError] = useState<string | null>(null)
  const [busyProviderIds, setBusyProviderIds] = useState<Record<string, boolean>>({})
  const [chatgptRecheckBusy, setChatgptRecheckBusy] = useState(false)
  const [chatgptRecheckError, setChatgptRecheckError] = useState<string | null>(null)
  const [limitsOpenProviderId, setLimitsOpenProviderId] = useState<string | null>(null)
  const [limitsDraft, setLimitsDraft] = useState<{ maxConcurrency: number | ''; maxRpm: number | '' }>({
    maxConcurrency: SHARING_DEFAULT_CONCURRENCY,
    maxRpm: SHARING_DEFAULT_RPM,
  })
  const [limitsSaving, setLimitsSaving] = useState(false)
  const [limitsError, setLimitsError] = useState<string | null>(null)
  const [modelsOpenProviderId, setModelsOpenProviderId] = useState<string | null>(null)
  const [modelsSavingProviderId, setModelsSavingProviderId] = useState<string | null>(null)
  const [modelsError, setModelsError] = useState<string | null>(null)
  const loadSharingStatus = useCallback(async (refresh = false) => {
    if (typeof window.api.modelAuthSharingGetStatus !== 'function') return null
    try {
      const snapshot = normalizeSharingSnapshot(await window.api.modelAuthSharingGetStatus({ refresh }))
      if (snapshot) setSharingStatus(snapshot)
      return snapshot
    } catch {
      return null
    }
  }, [])
  const loadRuntimePolicyStatus = useCallback(async () => {
    if (typeof window.api.modelAuthGetRuntimePolicyStatus !== 'function') return null
    try {
      const normalized = normalizeRuntimePolicyStatus(await window.api.modelAuthGetRuntimePolicyStatus())
      if (normalized?.versionGate) setRuntimePolicyGate(normalized.versionGate)
      return normalized
    } catch {
      return null
    }
  }, [])

  const chatgptProbeCooldownMs = (() => {
    const item = findSharingProvider(sharingStatus, 'chatgpt-api')
    const downgrade = item?.downgrade ?? sharingStatus?.chatgptDowngrade
    return parseProbeCooldownUntil(downgrade?.probeCooldownUntil)
  })()
  const hasActiveCooldowns =
    Object.keys(cooldowns).length > 0 ||
    (chatgptProbeCooldownMs !== null && chatgptProbeCooldownMs > nowMs)
  useEffect(() => {
    if (!hasActiveCooldowns) return
    const id = setInterval(() => setNowMs(Date.now()), 1000)
    return () => clearInterval(id)
  }, [hasActiveCooldowns])
  useEffect(() => () => {
    for (const handle of cooldownTimeoutsRef.current.values()) clearTimeout(handle)
    cooldownTimeoutsRef.current.clear()
  }, [])
  const activeLoginProviderRef = useRef<string | null>(null)
  const cancelActiveProviderLogin = useCallback((fallbackProviderId?: string): void => {
    const prevProviderId = activeLoginProviderRef.current ?? fallbackProviderId ?? null
    if (prevProviderId) {
      void window.api.modelAuthOAuthCancel(prevProviderId).catch(() => {})
    }
    activeLoginProviderRef.current = null
  }, [])

  const fetchProviders = useCallback(async (): Promise<OAuthProviderStatusItemView[] | null> => {
    try {
      const res = await window.api.modelAuthListOAuthProviders()
      const data = (res as { ok?: boolean; value?: { providers: OAuthProviderStatusItemView[] } }).value?.providers ?? (res as { providers?: OAuthProviderStatusItemView[] }).providers
      if (data) {
        const normalized: OAuthProviderStatusItemView[] = data.map(p => ({
          ...p,
          status: p.status ?? (p.signedIn === true ? 'connected' : 'signed_out'),
        }))
        setProviders(normalized)
        // A fresh provider list is the source of truth for a stale popover:
        // once FatiaoAI is no longer actively connected the open balance menu closes.
        const fatiaoActive = normalized.some((p) => {
          if ((p.providerId ?? p.id) !== FATIAOAI_OAUTH_PROVIDER_ID) return false
          return (
            p.status === 'connected' ||
            (p.signedIn === true && p.status !== 'expired' && p.status !== 'action_required')
          )
        })
        if (!fatiaoActive) setFatiaoMenuOpen(false)
        return normalized
      }
    } catch {}
    return null
  }, [])

  const subscribeQuotas = useCallback(async (subscribe: boolean) => {
    try {
      const res = await window.api.modelAuthOAuthQuotas(subscribe)
      const data = (res as { ok?: boolean; value?: { quotas: Record<string, QuotaSnapshotView> } }).value?.quotas ?? (res as { quotas?: Record<string, QuotaSnapshotView> }).quotas
      if (data) {
        setQuotas(data)
      }
    } catch {}
  }, [])

  useEffect(() => {
    fetchProviders()
    subscribeQuotas(true)
    void loadSharingStatus(false)
    void loadRuntimePolicyStatus()

    const unsubAll = window.api.onModelAuthEvent((payload) => {
      const ev = payload as { type?: string; providerId?: string; status?: unknown; sharing?: unknown; snapshot?: QuotaSnapshotView; message?: string; userCode?: string; code?: string; verificationUri?: string; verificationUrl?: string; url?: string }
      if (ev.type === 'runtime-policy-updated') {
        void loadRuntimePolicyStatus()
      } else if (ev.type === 'fatiaoai_sharing_changed') {
        void loadRuntimePolicyStatus()
        const snapshot = normalizeSharingSnapshot(ev.status ?? ev.sharing ?? payload)
        if (snapshot) setSharingStatus(snapshot)
        else void loadSharingStatus(true)
      } else if (ev.type === 'oauth_providers_changed') {
        fetchProviders()
        subscribeQuotas(true)
        void loadSharingStatus(true)
      } else if (ev.type === 'oauth_quota_updated') {
        const pid = ev.providerId ?? ev.snapshot?.providerId
        const snap = ev.snapshot
        if (snap && isBuiltinOAuthProviderId(pid)) {
          setQuotas(prev => ({ ...prev, [pid]: snap }))
        }
      } else if (ev.type === 'device_code' && isBuiltinOAuthProviderId(ev.providerId) && ev.providerId !== FATIAOAI_OAUTH_PROVIDER_ID) {
        activeLoginProviderRef.current = ev.providerId
        setPending({
          kind: 'device_code',
          providerId: ev.providerId,
          userCode: ev.userCode ?? ev.code!,
          verificationUrl: ev.verificationUri ?? ev.verificationUrl!,
        })
        setLoginOpen(true)
        setSelectedProviderId(ev.providerId)
      } else if (ev.type === 'auth_url' && isBuiltinOAuthProviderId(ev.providerId) && ev.providerId !== FATIAOAI_OAUTH_PROVIDER_ID) {
        activeLoginProviderRef.current = ev.providerId
        setPending({
          kind: 'auth_url',
          providerId: ev.providerId,
          url: ev.url!,
        })
        setLoginOpen(true)
        setSelectedProviderId(ev.providerId)
      } else if (ev.type === 'info' && isBuiltinOAuthProviderId(ev.providerId)) {
        activeLoginProviderRef.current = ev.providerId
        setPending({
          kind: 'info',
          providerId: ev.providerId,
          message: ev.message!,
        })
      }

    })

    const unsubPrompt = window.api.onModelAuthPrompt((payload) => {
      const p = payload as { requestId: string; providerId?: string; type?: string; message?: string; placeholder?: string; options?: { id: string; label: string }[] }
      if (p.providerId != null && !isBuiltinOAuthProviderId(p.providerId)) return
      const pid = p.providerId ?? selectedProviderIdRef.current
      activeLoginProviderRef.current = pid
      setPrompt({
        requestId: p.requestId,
        providerId: pid,
        type: (p.type === 'select' ? 'select' : 'text') as 'text' | 'select',
        message: p.message ?? '',
        placeholder: p.placeholder ?? '',
        options: p.options,
      })
      if (pid !== FATIAOAI_OAUTH_PROVIDER_ID) {
        setLoginOpen(true)
        setSelectedProviderId(pid)
      }
    })

    return () => {
      unsubAll()
      unsubPrompt()
      subscribeQuotas(false)
    }
  }, [fetchProviders, subscribeQuotas, loadSharingStatus, loadRuntimePolicyStatus])

  // Probe local Steam availability for the signed-out "Continue with Steam"
  // direct login. This probe never switches the login card into bind mode.
  useEffect(() => {
    let cancelled = false
    const probeSteam = window.api?.steamProfile
    if (typeof probeSteam !== 'function') {
      setSteamAvailable(false)
      return
    }
    void probeSteam()
      .then((raw) => {
        if (cancelled) return
        const res = raw as { ok?: boolean; entitled?: boolean; reason?: string; steamId64?: string; value?: { entitled?: boolean; reason?: string; steamId64?: string } } | null | undefined
        const profile = res?.value ?? res
        const entitled = Boolean(res?.ok === false ? false : (profile?.entitled ?? res?.entitled))
        const reason = profile?.reason ?? res?.reason
        const available = reason !== 'no-steam' && (Boolean(profile?.steamId64 ?? res?.steamId64) || entitled)
        setSteamAvailable(available)
      })
      .catch(() => {
        if (cancelled) return
        setSteamAvailable(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  /**
   * Put the Login card on screen, pre-selected on `providerId`, and wipe any
   * half-finished device-code / prompt / error state from a previous attempt.
   * Shared by the two navigation intents below so they cannot drift apart.
   */
  const openFatiaoLogin = useCallback((options?: { steamBind?: boolean }): void => {
    cancelActiveProviderLogin(
      activeLoginProviderRef.current ??
        (loginInFlight || pending || prompt
          ? selectedProviderIdRef.current
          : fatiaoLoginInFlight
            ? FATIAOAI_OAUTH_PROVIDER_ID
            : undefined),
    )
    loginSeqRef.current++
    setLoginOpen(false)
    setFatiaoLoginOpen(true)
    setLoginInFlight(false)
    setLoginError(null)
    setFatiaoLoginInFlight(false)
    setFatiaoLoginError(null)
    setPending(null)
    setPrompt(null)
    setPromptInput('')
    clearFatiaoSecrets()
    if (options?.steamBind && fatiaoActiveConnectedRef.current) {
      setFatiaoMode('steam_bind')
    } else {
      setFatiaoMode('email_login')
    }
  }, [cancelActiveProviderLogin, clearFatiaoSecrets, fatiaoLoginInFlight, loginInFlight, pending, prompt])

  const closeFatiaoLogin = useCallback((): void => {
    cancelActiveProviderLogin(
      fatiaoLoginInFlight || activeLoginProviderRef.current === FATIAOAI_OAUTH_PROVIDER_ID
        ? FATIAOAI_OAUTH_PROVIDER_ID
        : undefined,
    )
    loginSeqRef.current++
    setFatiaoLoginOpen(false)
    setFatiaoLoginInFlight(false)
    setFatiaoLoginError(null)
    clearFatiaoSecrets()
  }, [cancelActiveProviderLogin, clearFatiaoSecrets, fatiaoLoginInFlight])

  const openLoginCard = useCallback((providerId: string): void => {
    // FatiaoAI intents land on the dedicated FatiaoAI section form, never the
    // third-party login card (whose select no longer contains fatiaoai-oauth).
    if (providerId === FATIAOAI_OAUTH_PROVIDER_ID) {
      openFatiaoLogin()
      return
    }
    cancelActiveProviderLogin(
      activeLoginProviderRef.current ??
        (fatiaoLoginInFlight
          ? FATIAOAI_OAUTH_PROVIDER_ID
          : loginInFlight || pending || prompt
            ? selectedProviderIdRef.current
            : undefined),
    )
    loginSeqRef.current++
    setFatiaoLoginOpen(false)
    setFatiaoLoginInFlight(false)
    setFatiaoLoginError(null)
    setLoginOpen(true)
    setSelectedProviderId(providerId)
    setSelectedRegion(getProviderRegionConfig(providerId)?.defaultRegion ?? '')
    setLoginInFlight(false)
    setPending(null)
    setPrompt(null)
    setPromptInput('')
    setLoginError(null)
  }, [cancelActiveProviderLogin, fatiaoLoginInFlight, loginInFlight, openFatiaoLogin, pending, prompt])

  // Banner / sidebar jump: open the Login card on the requested provider.
  useEffect(() => {
    const providerId = initialLoginIntent?.providerId
    if (!providerId || !isBuiltinOAuthProviderId(providerId)) return
    openLoginCard(providerId)
    onConsumeLoginIntent?.()
    // `nonce` makes a repeated jump re-open the card even if it is already open.
  }, [initialLoginIntent?.nonce, initialLoginIntent?.providerId, onConsumeLoginIntent, openLoginCard])

  /**
   * Chat-area balance reminder → Steam top-up. The wallet belongs to the FatiaoAI
   * account, so the jump opens the existing top-up modal for a connected account
   * and the Login card when the account is somehow signed out (there is nothing
   * to top up yet).
   *
   * Consumption is guarded by a `nonce` ref exactly like the login intent above:
   * one request opens the modal once, and re-renders / tab switches before the
   * shell clears the intent can never resurrect a stale Steam checkout.
   */
  const topupIntentNonceRef = useRef<number | null>(null)
  useEffect(() => {
    const intent = initialTopupIntent
    if (!intent || intent.providerId !== FATIAOAI_OAUTH_PROVIDER_ID) return
    if (topupIntentNonceRef.current === intent.nonce) return
    topupIntentNonceRef.current = intent.nonce
    let cancelled = false
    void (async () => {
      // The intent arrives before the provider list may have loaded; resolve the
      // connection state from a fresh read so "connected" is never a guess.
      const list = await fetchProviders()
      if (cancelled) return
      const fatiao = list?.find((p) => p.providerId === FATIAOAI_OAUTH_PROVIDER_ID)
      const connected =
        fatiao?.status === 'connected' ||
        (fatiao?.signedIn === true && fatiao?.status !== 'expired' && fatiao?.status !== 'action_required')
      if (connected) {
        setFatiaoMenuOpen(false)
        setTopupOpen(true)
      } else openLoginCard(FATIAOAI_OAUTH_PROVIDER_ID)
      onConsumeTopupIntent?.()
    })()
    return () => {
      cancelled = true
    }
  }, [initialTopupIntent?.nonce, initialTopupIntent?.providerId, fetchProviders, onConsumeTopupIntent, openLoginCard])

  const fatiaoErrorText = useCallback(
    (raw: string): string => {
      const code = parseFatiaoAuthErrorCode(raw)
      return code ? t(locale, `oauth.fatiao.error.${code}`) : raw
    },
    [locale],
  )

  const normalizedFatiaoEmail = fatiaoEmail.trim().toLowerCase()
  const bindAccountState = fatiaoBindCheckedEmail && fatiaoBindCheckedEmail === normalizedFatiaoEmail ? fatiaoBindAccountExists : null

  const handleFatiaoSendBindCode = async () => {
    if (fatiaoCodeSending || fatiaoCodeCooldown > 0 || fatiaoLoginInFlight) return
    const validationError = validateFatiaoCredentialForm({
      mode: 'email_login',
      email: fatiaoEmail,
      password: 'x',
    })
    if (validationError === 'emailInvalid') {
      setFatiaoLoginError(t(locale, `oauth.fatiao.error.${validationError}`))
      return
    }
    const sendBindEmailCode = window.api?.modelAuthFatiaoAiSendBindEmailCode
    if (typeof sendBindEmailCode !== 'function') {
      setFatiaoLoginError(t(locale, 'oauth.fatiao.error.E_MAIL_NOT_CONFIGURED'))
      return
    }
    setFatiaoCodeSending(true)
    setFatiaoCodeNotice(null)
    setFatiaoLoginError(null)
    try {
      const res = (await sendBindEmailCode(fatiaoEmail.trim())) as {
        ok?: boolean
        value?: { sent?: boolean; cooldownSeconds?: number; accountExists?: boolean }
        message?: string
      } | null | undefined
      if (res?.ok === false || res?.value?.sent === false) {
        setFatiaoLoginError(fatiaoErrorText(res?.message || ''))
        return
      }
      const accountExists = res?.value?.accountExists === true
      setFatiaoBindAccountExists(accountExists)
      setFatiaoBindCheckedEmail(fatiaoEmail.trim().toLowerCase())
      if (accountExists) {
        setFatiaoPassword('')
        setFatiaoConfirmPassword('')
      }
      const cooldown = Number(res?.value?.cooldownSeconds)
      setFatiaoCodeCooldown(Number.isFinite(cooldown) && cooldown > 0 ? cooldown : 60)
      setFatiaoCodeNotice(t(locale, accountExists ? 'oauth.fatiao.codeSentExisting' : 'oauth.fatiao.codeSent'))
      setFatiaoLoginError(null)
    } catch (err) {
      setFatiaoLoginError(fatiaoErrorText(err instanceof Error ? err.message : String(err)))
    } finally {
      setFatiaoCodeSending(false)
    }
  }

  const handleFatiaoLogin = async () => {
    const validationError = validateFatiaoCredentialForm({
      mode: isBindEmailForm ? 'steam_bind' : 'email_login',
      email: fatiaoEmail,
      password: fatiaoPassword,
      confirmPassword: fatiaoConfirmPassword,
      code: fatiaoEmailCode,
      ...(isBindEmailForm ? { accountExists: bindAccountState } : {}),
    })
    if (validationError) {
      setFatiaoLoginError(t(locale, `oauth.fatiao.error.${validationError}`))
      return
    }

    const trimmedEmail = fatiaoEmail.trim()
    const trimmedCode = fatiaoEmailCode.trim()
    const loginOptions = !isBindEmailForm
      ? { method: 'email_login', email: trimmedEmail, password: fatiaoPassword }
      : bindAccountState === true
        ? { method: 'steam_link_existing', email: trimmedEmail, code: trimmedCode }
        : { method: 'steam_bind', email: trimmedEmail, password: fatiaoPassword, code: trimmedCode }

    const mySeq = ++loginSeqRef.current
    const myProviderId = FATIAOAI_OAUTH_PROVIDER_ID
    activeLoginProviderRef.current = myProviderId
    setFatiaoLoginInFlight(true)
    setFatiaoLoginError(null)
    let succeeded = false
    try {
      const res = (await window.api.modelAuthOAuthLogin(myProviderId, loginOptions)) as { ok?: boolean; message?: string }
      if (loginSeqRef.current !== mySeq) {
        void fetchProviders()
        return
      }
      if (res?.ok === false) {
        setFatiaoLoginError(fatiaoErrorText(res.message || ''))
      } else {
        succeeded = true
        setLoginOpen(false)
        setFatiaoLoginOpen(false)
        setFatiaoLoginError(null)
        clearFatiaoSecrets()
        setFatiaoEmail('')
      }
    } catch (err) {
      if (loginSeqRef.current !== mySeq) {
        void fetchProviders()
        return
      }
      setFatiaoLoginError(fatiaoErrorText(err instanceof Error ? err.message : String(err)))
    } finally {
      if (loginSeqRef.current !== mySeq) {
        void fetchProviders()
        return
      }
      setFatiaoLoginInFlight(false)
      activeLoginProviderRef.current = null
      if (succeeded) {
        await fetchProviders()
        await subscribeQuotas(true)
      } else {
        await fetchProviders()
      }
    }
  }

  const handleFatiaoSteamDirectLogin = async () => {
    const mySeq = ++loginSeqRef.current
    const myProviderId = FATIAOAI_OAUTH_PROVIDER_ID
    activeLoginProviderRef.current = myProviderId
    setFatiaoLoginInFlight(true)
    setFatiaoLoginError(null)
    let succeeded = false
    try {
      const res = (await window.api.modelAuthOAuthLogin(myProviderId, { method: 'steam_ticket' })) as { ok?: boolean; message?: string }
      if (loginSeqRef.current !== mySeq) { void fetchProviders(); return }
      if (res?.ok === false) {
        setFatiaoLoginError(fatiaoErrorText(res.message || ''))
      } else {
        succeeded = true
        setFatiaoLoginOpen(false)
        setFatiaoLoginError(null)
        clearFatiaoSecrets()
      }
    } catch (err) {
      if (loginSeqRef.current !== mySeq) { void fetchProviders(); return }
      setFatiaoLoginError(fatiaoErrorText(err instanceof Error ? err.message : String(err)))
    } finally {
      if (loginSeqRef.current !== mySeq) { void fetchProviders(); return }
      setFatiaoLoginInFlight(false)
      activeLoginProviderRef.current = null
      if (succeeded) { await fetchProviders(); await subscribeQuotas(true) } else { await fetchProviders() }
    }
  }

  const handleStartLogin = async () => {
    let succeeded = false
    const mySeq = ++loginSeqRef.current
    const myProviderId = selectedProviderId
    setLoginInFlight(true)
    setPending(null)
    setPrompt(null)
    setLoginError(null)
    setPromptInput('')
    activeLoginProviderRef.current = selectedProviderId
    try {
      const res = await window.api.modelAuthOAuthLogin(selectedProviderId, buildLoginOptions(selectedProviderId, selectedRegion)) as { ok?: boolean; message?: string }
      if (res?.ok === false) {
        let msg = res.message || t(locale, 'oauth.status.actionRequired')
        const version = parseAntigravityCliMissingVersion(msg)
        if (version) msg = t(locale, 'oauth.error.antigravityCliMissing', { version })
        if (loginSeqRef.current !== mySeq) {
          void fetchProviders()
          return
        }
        setLoginError(msg)
      } else {
        if (loginSeqRef.current !== mySeq) {
          void fetchProviders()
          return
        }
        setLoginError(null)
        succeeded = true
        setLoginOpen(false)
      }
    } catch (err) {
      let msg = err instanceof Error ? err.message : String(err)
      // Format antigravity CLI missing error with localized message
      const version = parseAntigravityCliMissingVersion(msg)
      if (version) {
        msg = t(locale, 'oauth.error.antigravityCliMissing', { version })
      }
      if (loginSeqRef.current !== mySeq) {
        void fetchProviders()
        return
      }
      setLoginError(msg)
    } finally {
      if (loginSeqRef.current !== mySeq) {
        void fetchProviders()
        return
      }
      setLoginInFlight(false)
      setPending(null)
      setPrompt(null)
      activeLoginProviderRef.current = null
      if (succeeded) {
        await fetchProviders()
        await subscribeQuotas(true)
      } else {
        await fetchProviders()
      }
    }
  }

  const handleSignOut = async (id: string) => {
    if (id === FATIAOAI_OAUTH_PROVIDER_ID) {
      setFatiaoMenuOpen(false)
      setSharingOpen(false)
      setGiftCardOpen(false)
      setFatiaoBindAccountExists(null)
      setFatiaoBindCheckedEmail('')
    }
    try {
      await window.api.modelAuthOAuthLogout(id)
    } catch {}
    await fetchProviders()
  }

  const handleRefreshAll = useCallback(async () => {
    if (refreshingAll) return
    const mySeq = ++refreshAllSeqRef.current
    setRefreshingAll(true)
    setRefreshError(null)
    try {
      const res = await window.api.modelAuthOAuthRefreshQuota(undefined, true)
      if (refreshAllSeqRef.current !== mySeq) return
      const data = (res as { ok?: boolean; value?: { quotas: Record<string, QuotaSnapshotView> } }).value?.quotas ?? (res as { quotas?: Record<string, QuotaSnapshotView> }).quotas
      if ((res as { ok?: boolean } | undefined)?.ok === false) {
        setRefreshError((res as { message?: string }).message || t(locale, 'oauth.quota.unavailable'))
      } else if (data) {
        setQuotas(data)
      }
    } catch (err) {
      if (refreshAllSeqRef.current === mySeq) setRefreshError(err instanceof Error ? err.message : String(err))
    } finally {
      if (refreshAllSeqRef.current === mySeq) setRefreshingAll(false)
    }
    if (refreshAllSeqRef.current === mySeq) await fetchProviders()
  }, [fetchProviders, locale, refreshingAll])

  // A completed top-up changes the wallet immediately: pull the fresh FatiaoAI
  // quota snapshot (force) so the row's balance does not wait for the next tick.
  const handleTopupCompleted = useCallback(async () => {
    try {
      const res = await window.api.modelAuthOAuthRefreshQuota(FATIAOAI_OAUTH_PROVIDER_ID, true)
      const data = (res as { ok?: boolean; value?: { quotas: Record<string, QuotaSnapshotView> } }).value?.quotas ?? (res as { quotas?: Record<string, QuotaSnapshotView> }).quotas
      if (data) setQuotas(data)
    } catch {}
    await fetchProviders()
  }, [fetchProviders])

  const handleSharingMasterToggle = useCallback(async () => {
    if (sharingBusy) return
    if (typeof window.api.modelAuthSharingSetEnabled !== 'function') return
    const nextEnabled = sharingMasterState(sharingStatus) !== 'on'
    setSharingBusy(true)
    setSharingError(null)
    try {
      const raw = await window.api.modelAuthSharingSetEnabled(nextEnabled)
      const snapshot = normalizeSharingSnapshot(raw)
      const outer = raw as { ok?: boolean; message?: string; error?: string } | null
      if (outer?.ok === false) {
        setSharingError(formatSharingActionError(locale, outer.message ?? outer.error))
        if (snapshot) {
          setSharingStatus(snapshot)
        } else {
          await loadSharingStatus(false)
        }
        return
      }
      if (snapshot) {
        setSharingStatus(snapshot)
      } else {
        await loadSharingStatus(true)
      }
    } catch {
      setSharingError(t(locale, 'oauth.sharing.errorGeneric'))
    } finally {
      setSharingBusy(false)
    }
  }, [loadSharingStatus, locale, sharingBusy, sharingStatus])

  const handleSharingProviderToggle = useCallback(async (providerId: string) => {
    if (busyProviderIds[providerId]) return
    if (!isSharingEligibleProvider(providerId)) return
    if (typeof window.api.modelAuthSharingSetProviderPaused !== 'function') return
    const switchOn = sharingProviderState(sharingStatus, providerId) !== 'paused'
    setBusyProviderIds(prev => ({ ...prev, [providerId]: true }))
    setSharingError(null)
    try {
      const raw = await window.api.modelAuthSharingSetProviderPaused(providerId, switchOn)
      const outer = raw as { ok?: boolean; message?: string; error?: string } | null
      const snapshot = normalizeSharingSnapshot(raw)
      if (outer?.ok === false) {
        setSharingError(formatSharingActionError(locale, outer.message ?? outer.error))
        if (snapshot) {
          setSharingStatus(snapshot)
        } else {
          await loadSharingStatus(false)
        }
        return
      }
      if (snapshot) {
        setSharingStatus(snapshot)
      } else {
        await loadSharingStatus(true)
      }
    } catch {
      setSharingError(t(locale, 'oauth.sharing.errorGeneric'))
    } finally {
      setBusyProviderIds(prev => ({ ...prev, [providerId]: false }))
    }
  }, [busyProviderIds, loadSharingStatus, locale, sharingStatus])

  const handleChatgptRecheck = useCallback(async () => {
    if (chatgptRecheckBusy) return
    if (typeof window.api.modelAuthSharingRecheckChatgptDowngrade !== 'function') {
      setChatgptRecheckError(t(locale, 'oauth.chatgpt.recheckError'))
      return
    }
    setChatgptRecheckBusy(true)
    setChatgptRecheckError(null)
    try {
      const raw = await window.api.modelAuthSharingRecheckChatgptDowngrade()
      const outer = raw as { ok?: boolean; message?: string; error?: string } | null
      if (outer?.ok === false) {
        setChatgptRecheckError(outer.message || outer.error || t(locale, 'oauth.chatgpt.recheckError'))
        return
      }
      const snapshot = normalizeSharingSnapshot(raw)
      if (snapshot) {
        setSharingStatus(snapshot)
      } else {
        await loadSharingStatus(true)
      }
    } catch (err) {
      setChatgptRecheckError(err instanceof Error && err.message ? err.message : t(locale, 'oauth.chatgpt.recheckError'))
    } finally {
      setChatgptRecheckBusy(false)
    }
  }, [chatgptRecheckBusy, loadSharingStatus, locale])

  const openLimitsPopover = useCallback((providerId: string) => {
    const item = findSharingProvider(sharingStatus, providerId)
    const defaults = defaultSharingLimitsForProvider(providerId)
    setLimitsDraft({
      maxConcurrency:
        typeof item?.maxConcurrency === 'number' && Number.isFinite(item.maxConcurrency)
          ? item.maxConcurrency
          : defaults.maxConcurrency,
      maxRpm:
        typeof item?.maxRpm === 'number' && Number.isFinite(item.maxRpm)
          ? item.maxRpm
          : defaults.maxRpm,
    })
    setLimitsError(null)
    setModelsOpenProviderId(null)
    setModelsError(null)
    setLimitsOpenProviderId(providerId)
  }, [sharingStatus])

  const openModelsPopover = useCallback((providerId: string) => {
    setLimitsOpenProviderId(null)
    setLimitsError(null)
    setModelsError(null)
    setModelsOpenProviderId(providerId)
  }, [])

  const handleSaveSharingLimits = useCallback(async (providerId: string) => {
    if (limitsSaving) return
    const maxConcurrency = limitsDraft.maxConcurrency
    const maxRpm = limitsDraft.maxRpm
    const bounds = sharingLimitBoundsForProvider(providerId, sharingStatus)
    if (
      typeof maxConcurrency !== 'number' ||
      !Number.isInteger(maxConcurrency) ||
      maxConcurrency < bounds.minConcurrency ||
      maxConcurrency > bounds.maxConcurrency ||
      typeof maxRpm !== 'number' ||
      !Number.isInteger(maxRpm) ||
      maxRpm < bounds.minRpm ||
      maxRpm > bounds.maxRpm
    ) {
      setLimitsError(t(locale, 'oauth.sharing.limitsErrorRange', {
        maxConcurrency: bounds.maxConcurrency,
        maxRpm: bounds.maxRpm,
      }))
      return
    }
    if (typeof window.api.modelAuthSharingSetProviderLimits !== 'function') {
      setLimitsError(t(locale, 'oauth.sharing.limitsSaveFailed'))
      return
    }
    setLimitsSaving(true)
    setLimitsError(null)
    try {
      const raw = await window.api.modelAuthSharingSetProviderLimits({ providerId, maxConcurrency, maxRpm })
      const outer = raw as { ok?: boolean; message?: string; error?: string } | null
      if (outer?.ok === false) {
        setLimitsError(outer.message || outer.error || t(locale, 'oauth.sharing.limitsSaveFailed'))
        return
      }
      const snapshot = normalizeSharingSnapshot(raw)
      if (snapshot) {
        setSharingStatus(snapshot)
      } else {
        await loadSharingStatus(true)
      }
      setLimitsOpenProviderId((prev) => (prev === providerId ? null : prev))
      setLimitsError(null)
    } catch (err) {
      setLimitsError(err instanceof Error && err.message ? err.message : t(locale, 'oauth.sharing.limitsSaveFailed'))
    } finally {
      setLimitsSaving(false)
    }
  }, [limitsDraft, limitsSaving, loadSharingStatus, locale, sharingStatus])

  const updateProviderExcludedModels = useCallback(async (providerId: string, excludedModels: string[]) => {
    if (modelsSavingProviderId) return
    if (typeof window.api.modelAuthSharingSetProviderExcludedModels !== 'function') {
      setModelsError(t(locale, 'oauth.sharing.modelsSaveFailed'))
      return
    }
    setModelsSavingProviderId(providerId)
    setModelsError(null)
    try {
      const raw = await window.api.modelAuthSharingSetProviderExcludedModels({ providerId, excludedModels })
      const outer = raw as { ok?: boolean; message?: string; error?: string } | null
      if (outer?.ok === false) {
        setModelsError(outer.message || outer.error || t(locale, 'oauth.sharing.modelsSaveFailed'))
        return
      }
      const snapshot = normalizeSharingSnapshot(raw)
      if (snapshot) {
        setSharingStatus(snapshot)
      } else {
        await loadSharingStatus(true)
      }
      setModelsError(null)
    } catch (err) {
      setModelsError(err instanceof Error && err.message ? err.message : t(locale, 'oauth.sharing.modelsSaveFailed'))
    } finally {
      setModelsSavingProviderId(null)
    }
  }, [loadSharingStatus, locale, modelsSavingProviderId])

  const handleToggleSharedModel = useCallback(async (providerId: string, targetModelId: string) => {
    const provider = findSharingProvider(sharingStatus, providerId)
    const availableModels = provider?.availableModels ?? []
    const excludedModels = availableModels
      .filter((model) => {
        const nextEnabled = model.id === targetModelId ? !model.enabled : model.enabled
        return nextEnabled === false
      })
      .map((model) => model.id)
    await updateProviderExcludedModels(providerId, excludedModels)
  }, [sharingStatus, updateProviderExcludedModels])

  const handleSelectAllSharedModels = useCallback(async (providerId: string) => {
    await updateProviderExcludedModels(providerId, [])
  }, [updateProviderExcludedModels])

  const handleCancel = async () => {
    const providerId = pending?.providerId ?? prompt?.providerId ?? selectedProviderId
    try {
      await window.api.modelAuthOAuthCancel(providerId)
    } catch {}
    loginSeqRef.current++
    activeLoginProviderRef.current = null
    setPending(null)
    setPrompt(null)
    setPromptInput('')
    setLoginInFlight(false)
    setLoginError(null)
    setFatiaoLoginInFlight(false)
    setFatiaoLoginError(null)
    setFatiaoLoginOpen(false)
    clearFatiaoSecrets()
    await fetchProviders()
  }

  const handleToggleLogin = () => {
    if (!loginOpen) {
      cancelActiveProviderLogin(
        activeLoginProviderRef.current ??
          (fatiaoLoginInFlight
            ? FATIAOAI_OAUTH_PROVIDER_ID
            : loginInFlight || pending || prompt
              ? selectedProviderIdRef.current
              : undefined),
      )
      loginSeqRef.current++
      setFatiaoLoginOpen(false)
      setFatiaoLoginInFlight(false)
      setFatiaoLoginError(null)
      clearFatiaoSecrets()
      setLoginOpen(true)
      return
    }
    // Closing the card must also cancel an in-flight login, otherwise the next
    // click lands on a stale "Login already in progress" error.
    const providerIdToCancel =
      activeLoginProviderRef.current ??
      pending?.providerId ??
      prompt?.providerId ??
      (loginInFlight ? selectedProviderIdRef.current : null)
    if (providerIdToCancel) cancelActiveProviderLogin(providerIdToCancel)
    loginSeqRef.current++
    setLoginInFlight(false)
    setPending(null)
    setPrompt(null)
    setPromptInput('')
    setLoginError(null)
    setLoginOpen(false)
    clearFatiaoSecrets()
  }

  useEffect(() => () => {
    const prevProviderId = activeLoginProviderRef.current
    if (prevProviderId) void window.api.modelAuthOAuthCancel(prevProviderId).catch(() => {})
    activeLoginProviderRef.current = null
  }, [])

  const handleAnswer = async (value: string) => {
    try {
      if (prompt?.requestId) {
        await window.api.modelAuthAnswer(prompt.requestId, value)
      }
    } catch {}
    setPrompt(null)
    await fetchProviders()
  }

  const copyToClipboard = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text)
    } catch {}
  }

  const openExternal = async (url: string) => {
    try {
      await window.api.modelAuthOAuthOpenExternal?.(url)
    } catch {}
  }

  const mergedRows = (() => {
    const map = new Map(providers.map(p => [p.providerId ?? p.id, p]))
    return DEFAULT_OAUTH_PROVIDER_CATALOG.map(cat => {
      const status = map.get(cat.id)
      const quotaSnap = quotas[cat.id]
      const mergedStatus = status ? {
        ...status,
        snapshot: quotaSnap ?? status.snapshot,
        planBadge: status.planBadge ?? status.plan ?? quotaSnap?.plan,
        accountLabel: status.accountLabel ?? quotaSnap?.accountLabel,
        actionUrl: status.actionUrl ?? quotaSnap?.actionUrl,
        actionLabel: status.actionLabel ?? quotaSnap?.actionLabel,
      } : undefined
      return { ...cat, statusInfo: mergedStatus }
    })
  })()

  // The top-up modal reads the wallet from the same snapshot the row renders.
  const fatiaoBalanceView = (() => {
    const fatiaoRow = mergedRows.find((row) => row.id === FATIAOAI_OAUTH_PROVIDER_ID)
    return extractFatiaoBalanceView(fatiaoRow?.statusInfo?.snapshot)
  })()

  const thirdPartyRows = mergedRows.filter((r) => r.id !== FATIAOAI_OAUTH_PROVIDER_ID)
  const fatiaoMergedRow = mergedRows.find((row) => row.id === FATIAOAI_OAUTH_PROVIDER_ID)
  const hasConnectedThirdPartyAccounts = thirdPartyRows.some((r) => isProviderVisibleInConnectedList(r.statusInfo))
  const hasConnectedAccounts = hasConnectedThirdPartyAccounts
  const fatiaoRowVisible = mergedRows.some((row) =>
    row.id === FATIAOAI_OAUTH_PROVIDER_ID && isProviderVisibleInConnectedList(row.statusInfo),
  )
  const fatiaoStatusInfo = fatiaoMergedRow?.statusInfo
  const fatiaoActiveConnected = Boolean(
    fatiaoStatusInfo &&
      (fatiaoStatusInfo.status === 'connected' ||
        (fatiaoStatusInfo.signedIn === true &&
          fatiaoStatusInfo.status !== 'expired' &&
          fatiaoStatusInfo.status !== 'action_required')),
  )
  const fatiaoNeedsRelogin = Boolean(
    fatiaoStatusInfo &&
      (fatiaoStatusInfo.status === 'expired' || fatiaoStatusInfo.status === 'action_required'),
  )
  const isBindEmailForm = fatiaoActiveConnected && fatiaoMode === 'steam_bind'
  const showBindPasswordFields = isBindEmailForm && bindAccountState === false
  const bindExistingAccountMode = isBindEmailForm && bindAccountState === true
  fatiaoActiveConnectedRef.current = fatiaoActiveConnected
  useEffect(() => {
    if (!fatiaoActiveConnected) setFatiaoMode('email_login')
  }, [fatiaoActiveConnected])
  const effectiveVersionGate = mergeVersionGateStatus(sharingStatus?.versionGate, runtimePolicyGate)
  const sharingAvailableUnits =
    parseUnitsString(sharingStatus?.earnings?.availableUnits) ??
    parseUsdToUnits(sharingStatus?.earnings?.availableUsd ?? '') ??
    0n
  useEffect(() => {
    if (!fatiaoActiveConnected) setFatiaoMenuOpen(false)
  }, [fatiaoActiveConnected])
  useEffect(() => {
    if (!fatiaoActiveConnected) return
    void loadSharingStatus(false)
  }, [fatiaoActiveConnected, loadSharingStatus])
  const renderFatiaoBalanceTrigger = () => {
    const snapshot = fatiaoStatusInfo?.snapshot
    const fatiaoBalance = extractFatiaoBalanceView(snapshot)
    const snapshotStatus = snapshot?.status === 'error' ? 'error' : snapshot?.status === 'expired' ? 'expired' : !snapshot || snapshot.status === 'loading' ? 'loading' : 'unavailable'
    const loading = snapshotStatus === 'loading'
    const stateText = snapshotStatus === 'expired' ? t(locale, 'oauth.status.expired') : snapshotStatus === 'error' ? (snapshot?.error || t(locale, 'oauth.status.actionRequired')) : loading ? t(locale, 'oauth.fatiao.balanceLoading') : t(locale, 'oauth.quota.unavailable')
    const bonusStatusText = fatiaoBalance
      ? fatiaoBalance.bonusStatus === 'ineligible'
        ? ''
        : fatiaoBalance.bonusStatus === 'stage1_granted'
          ? t(locale, 'oauth.fatiao.bonus.stage1_granted', {
              pending: formatUsdAmount(fatiaoBalance.pendingUsd),
              days: String(fatiaoBalance.ownershipDaysRemaining),
            })
          : fatiaoBalance.bonusStatus === 'frozen'
            ? t(locale, 'oauth.fatiao.bonus.frozen', {
                amount: formatUsdAmount(fatiaoBalance.frozenUsd),
              })
            : t(locale, `oauth.fatiao.bonus.${fatiaoBalance.bonusStatus}`)
      : ''
    const closeMenuAndRun = (action: () => void) => {
      setFatiaoMenuOpen(false)
      action()
    }
    const balanceMenu = (
      <div
        className="ft-fatiao-balance-menu"
        data-ft-oauth-fatiao-menu="1"
        role="menu"
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            setFatiaoMenuOpen(false)
          }
        }}
      >
        <div className="ft-fatiao-balance-menu-header" data-ft-oauth-fatiao-menu-header="1">
          <div className="ft-fatiao-balance-menu-label">{t(locale, 'oauth.fatiao.balance')}</div>
          {fatiaoBalance ? (
            <div className="ft-fatiao-balance-menu-amount">{formatUsdAmount(fatiaoBalance.availableUsd)}</div>
          ) : (
            <div className="ft-fatiao-balance-menu-amount ft-fatiao-balance-menu-amount--muted">{stateText}</div>
          )}
          {fatiaoBalance && fatiaoBalance.heldUsd > 0 && (
            <div className="ft-fatiao-balance-menu-held" data-ft-oauth-fatiao-held="1">
              {t(locale, 'oauth.fatiao.balance.held', { amount: formatUsdAmount(fatiaoBalance.heldUsd) })}
            </div>
          )}
          {fatiaoBalance && bonusStatusText && (
            <div
              className={`ft-fatiao-balance-menu-bonus ft-oauth-bonus-status ft-oauth-bonus-status--${fatiaoBalance.bonusStatus}`}
              data-ft-oauth-fatiao-bonus-status={fatiaoBalance.bonusStatus}
            >
              {bonusStatusText}
            </div>
          )}
        </div>
        <div className="ft-fatiao-balance-menu-divider" />
        <div className="ft-fatiao-balance-menu-actions">
          <button
            type="button"
            role="menuitem"
            className="ft-fatiao-balance-menu-item ft-fatiao-balance-menu-item--primary"
            data-ft-oauth-fatiao-topup="1"
            onClick={() => closeMenuAndRun(() => setTopupOpen(true))}
          >
            {t(locale, 'oauth.fatiao.topup.button')}
          </button>
          <button
            type="button"
            role="menuitem"
            className="ft-fatiao-balance-menu-item"
            data-ft-fatiao-pricing-link="1"
            onClick={() => closeMenuAndRun(() => { void openExternal(buildFatiaoWebUrl('/price', locale)) })}
          >
            {t(locale, 'oauth.fatiao.menu.pricing')}
          </button>
          <button
            type="button"
            role="menuitem"
            className="ft-fatiao-balance-menu-item"
            data-ft-fatiao-usage-link="1"
            onClick={() => closeMenuAndRun(() => { void openExternal(buildFatiaoWebUrl('/console', locale, { query: { tab: 'usage' } })) })}
          >
            {t(locale, 'oauth.fatiao.menu.usageDetails')}
          </button>
          <button
            type="button"
            role="menuitem"
            className="ft-fatiao-balance-menu-item ft-fatiao-balance-menu-item--secondary"
            data-ft-fatiao-docs-link="1"
            onClick={() => closeMenuAndRun(() => { void openExternal(buildFatiaoWebUrl('/docs', locale)) })}
          >
            {t(locale, 'oauth.fatiao.links.docs')}
          </button>
        </div>
      </div>
    )
    return (
      <Popover
        open={fatiaoMenuOpen}
        onOpenChange={setFatiaoMenuOpen}
        trigger="click"
        placement="bottomRight"
        content={balanceMenu}
      >
        <button
          type="button"
          className="ft-oauth-balance-block ft-oauth-balance-trigger"
          data-ft-oauth-fatiao-balance="1"
          data-ft-oauth-fatiao-balance-trigger="1"
          aria-haspopup="menu"
          aria-expanded={fatiaoMenuOpen}
          aria-label={t(locale, 'oauth.fatiao.balance.menuAria')}
        >
          <span className="ft-oauth-balance-label">{t(locale, 'oauth.fatiao.balance')}</span>
          {fatiaoBalance ? (
            <>
              {(snapshot?.status === 'error' || snapshot?.status === 'expired') && (
                <span className="ft-oauth-error" data-ft-quota-state={snapshot.status}>
                  {snapshot.status === 'expired' ? t(locale, 'oauth.status.expired') : (snapshot.error || t(locale, 'oauth.status.actionRequired'))}
                </span>
              )}
              <span className="ft-oauth-balance-amount-row">
                <span className="ft-oauth-balance-amount" data-ft-oauth-fatiao-balance-amount="1">
                  {formatUsdAmount(fatiaoBalance.availableUsd)}
                </span>
                <span className="ft-oauth-balance-caret" aria-hidden="true">▾</span>
              </span>
              {bonusStatusText && (
                <span
                  className={`ft-oauth-bonus-status ft-oauth-bonus-status--${fatiaoBalance.bonusStatus}`}
                  data-ft-oauth-fatiao-bonus-status={fatiaoBalance.bonusStatus}
                >
                  {bonusStatusText}
                </span>
              )}
            </>
          ) : (
            <>
              <span className="ft-oauth-balance-amount-row">
                <span
                  className="ft-oauth-balance-amount ft-oauth-balance-amount--muted"
                  data-ft-oauth-fatiao-balance-amount="1"
                  data-ft-oauth-fatiao-balance-state={snapshotStatus}
                >
                  {stateText}
                </span>
                <span className="ft-oauth-balance-caret" aria-hidden="true">▾</span>
              </span>
              {(snapshotStatus === 'error' || snapshotStatus === 'expired') && (
                <span className="ft-oauth-error" data-ft-quota-state={snapshotStatus}>{stateText}</span>
              )}
            </>
          )}
        </button>
      </Popover>
    )
  }

  const renderSubscribeLink = (providerId: string, rawUrl?: string) => {
    const url = validSubscribeUrl(rawUrl)
    if (!url) return null
    return (
      <a
        href={url}
        className="ft-oauth-subscribe-link"
        data-ft-oauth-subscribe={providerId}
        title={t(locale, 'oauth.actions.subscribeHint')}
        onClick={(e) => {
          e?.preventDefault?.()
          e?.stopPropagation?.()
          void openExternal(url)
        }}
      >
        {t(locale, 'oauth.actions.subscribe')}
      </a>
    )
  }

  return (
    <>
    <div className="ft-fatiao-section" data-ft-fatiao-section="1">
      {effectiveVersionGate && effectiveVersionGate.status !== 'ok' && (() => {
        const gate = effectiveVersionGate
        const blocked = gate.status === 'blocked'
        const notice = pickVersionGateNotice(gate, locale)
        return (
          <div
            className={blocked ? 'ft-sharing-warning ft-version-gate-banner' : 'ft-version-gate-banner ft-version-gate-banner--info'}
            role={blocked ? 'alert' : 'status'}
            data-ft-version-gate={gate.status}
          >
            <div className="ft-version-gate-message">
              {blocked
                ? t(locale, 'oauth.sharing.versionGateBlocked', {
                    currentVersion: gate.currentVersion || '-',
                    minSharingVersion: gate.minSharingVersion || '-',
                  })
                : t(locale, 'oauth.sharing.versionGateUpdateAvailable', {
                    recommendedVersion: gate.recommendedVersion || '-',
                  })}
            </div>
            {notice && (
              <div className="ft-version-gate-notice" data-ft-version-gate-notice="1">
                {notice}
              </div>
            )}
          </div>
        )
      })()}
      <div
        className="ft-fatiao-header"
        data-ft-fatiao-header="1"
        {...(fatiaoRowVisible && fatiaoStatusInfo ? {} : { 'data-ft-fatiao-signed-out': '1' })}
      >
        <div className="ft-fatiao-title-wrap">
          <h2>{t(locale, 'oauth.fatiao.sectionTitle')}</h2>
          <p className="ft-fatiao-subtitle">{t(locale, 'oauth.fatiao.sectionSubtitle')}</p>
        </div>
        <div className="ft-fatiao-header-controls">
          {!(fatiaoActiveConnected && fatiaoStatusInfo) && !fatiaoLoginOpen && (
            <button
              type="button"
              className="ft-oauth-btn ft-oauth-btn-primary"
              data-ft-fatiao-signin="1"
              onClick={() => openFatiaoLogin()}
            >
              {t(locale, 'oauth.fatiao.signInButton')}
            </button>
          )}
        </div>
      </div>
      <SteamBonusBanner onClaim={() => openFatiaoLogin({ steamBind: true })} fatiaoAiBonusStatus={fatiaoBalanceView?.bonusStatus ?? null} fatiaoAiHasEmail={fatiaoBalanceView?.hasEmail ?? null} />
      {fatiaoRowVisible && fatiaoStatusInfo && (
        <div className="ft-oauth-row ft-fatiao-row" data-ft-oauth-row={FATIAOAI_OAUTH_PROVIDER_ID} data-ft-fatiao-row="1">
          <div className="ft-oauth-row-left">
            <span className={`ft-oauth-dot ${fatiaoStatusInfo.status === 'expired' ? 'ft-oauth-dot--danger' : fatiaoStatusInfo.status === 'action_required' || fatiaoStatusInfo.snapshot?.stale ? 'ft-oauth-dot--warn' : 'ft-oauth-dot--ok'}`} />
            <div className="ft-oauth-row-content">
              <div className="ft-oauth-row-name">
                FatiaoAI
                {fatiaoStatusInfo.planBadge && fatiaoStatusInfo.planBadge.trim().toLowerCase() !== 'fatiaoai' && <span className="ft-oauth-pill">{fatiaoStatusInfo.planBadge}</span>}
              </div>
              <div className="ft-oauth-row-meta">
                {fatiaoStatusInfo.accountLabel && <span>{fatiaoStatusInfo.accountLabel}</span>}
                {fatiaoStatusInfo.snapshot && fatiaoStatusInfo.snapshot.source !== 'unavailable' && (
                  <span className="ft-oauth-chip">{fatiaoStatusInfo.snapshot.source === 'active' ? t(locale, 'oauth.source.active') : t(locale, 'oauth.source.passive')}</span>
                )}
                {fatiaoStatusInfo.snapshot?.stale && <span className="ft-oauth-chip">{t(locale, 'oauth.stale')}</span>}
                {fatiaoStatusInfo.error && <span className="ft-oauth-error">{typeof fatiaoStatusInfo.error === 'string' ? fatiaoStatusInfo.error : (fatiaoStatusInfo.error.message ?? fatiaoStatusInfo.error.code ?? t(locale, 'oauth.status.actionRequired'))}</span>}
                {(fatiaoStatusInfo.snapshot?.status === 'error' || fatiaoStatusInfo.snapshot?.status === 'expired') && (
                  <span className="ft-oauth-error" data-ft-oauth-quota-error={fatiaoStatusInfo.snapshot.status}>
                    {fatiaoStatusInfo.snapshot.status === 'expired' ? t(locale, 'oauth.status.expired') : (fatiaoStatusInfo.snapshot.error || t(locale, 'oauth.status.actionRequired'))}
                  </span>
                )}
                {fatiaoStatusInfo.actionUrl && (
                  <a href="#" onClick={(e) => { e.preventDefault(); void openExternal(fatiaoStatusInfo.actionUrl!) }}>{fatiaoStatusInfo.actionLabel}</a>
                )}
              </div>
            </div>
          </div>
          <div className="ft-oauth-row-right">
            {renderFatiaoBalanceTrigger()}
          </div>
          <div className="ft-oauth-row-actions">
            {fatiaoActiveConnected && fatiaoBalanceView?.hasEmail === false && (
              <button
                type="button"
                className="ft-oauth-btn ft-oauth-btn-primary"
                data-ft-fatiao-bind-email="1"
                onClick={() => openFatiaoLogin({ steamBind: true })}
              >
                {t(locale, 'oauth.fatiao.bindEmailButton')}
              </button>
            )}
            {fatiaoActiveConnected && (
              <button
                type="button"
                className="ft-oauth-btn ft-oauth-btn-ghost"
                data-ft-fatiao-giftcard-open="1"
                onClick={() => setGiftCardOpen(true)}
              >
                {t(locale, 'oauth.fatiao.redeemGiftCardButton')}
              </button>
            )}
            {fatiaoNeedsRelogin && (
              <button
                type="button"
                className="ft-oauth-btn ft-oauth-btn-primary"
                data-ft-fatiao-reauth="1"
                onClick={() => openFatiaoLogin()}
              >
                {t(locale, 'oauth.actions.reauth')}
              </button>
            )}
            {supportsActiveQuotaRefresh(fatiaoStatusInfo.snapshot?.quotaSupport ?? fatiaoStatusInfo.quotaSupport ?? fatiaoMergedRow?.quotaSupport) && (
              <button type="button" className="ft-oauth-btn ft-oauth-btn-ghost" onClick={async () => {
                setRefreshError(null)
                try {
                  const res = await window.api.modelAuthOAuthRefreshQuota(FATIAOAI_OAUTH_PROVIDER_ID, true)
                  const resObj = res as { ok?: boolean; message?: string; value?: { quotas: Record<string, QuotaSnapshotView> }; quotas?: Record<string, QuotaSnapshotView> } | undefined
                  if (resObj?.ok === false) {
                    setRefreshError(resObj.message || t(locale, 'oauth.quota.unavailable'))
                  } else {
                    const data = resObj?.value?.quotas ?? resObj?.quotas
                    if (data) setQuotas(data)
                    const cooldownUntil = Date.now() + PROVIDER_COOLDOWN_MS
                    setCooldowns(prev => ({ ...prev, [FATIAOAI_OAUTH_PROVIDER_ID]: cooldownUntil }))
                    const existingTimer = cooldownTimeoutsRef.current.get(FATIAOAI_OAUTH_PROVIDER_ID)
                    if (existingTimer) clearTimeout(existingTimer)
                    const timer = setTimeout(() => {
                      cooldownTimeoutsRef.current.delete(FATIAOAI_OAUTH_PROVIDER_ID)
                      setCooldowns(prev => { const next = { ...prev }; delete next[FATIAOAI_OAUTH_PROVIDER_ID]; return next })
                    }, PROVIDER_COOLDOWN_MS)
                    cooldownTimeoutsRef.current.set(FATIAOAI_OAUTH_PROVIDER_ID, timer)
                  }
                } catch (err) {
                  setRefreshError(err instanceof Error ? err.message : String(err))
                }
                await fetchProviders()
              }} disabled={(cooldowns[FATIAOAI_OAUTH_PROVIDER_ID] || 0) > Date.now()}>
                {(cooldowns[FATIAOAI_OAUTH_PROVIDER_ID] || 0) > Date.now() ? `${Math.max(0, Math.ceil(((cooldowns[FATIAOAI_OAUTH_PROVIDER_ID] || 0) - Date.now()) / 1000))}s` : t(locale, 'oauth.actions.refresh')}
              </button>
            )}
            <button type="button" className="ft-oauth-btn ft-oauth-btn-ghost" onClick={() => handleSignOut(FATIAOAI_OAUTH_PROVIDER_ID)}>
              {t(locale, 'oauth.actions.signout')}
            </button>
          </div>
        </div>
      )}
      {fatiaoRowVisible && fatiaoStatusInfo && (
        <div className="ft-sharing-bar" data-ft-sharing-master-bar="1">
          <span className="ft-sharing-bar-label">{t(locale, 'oauth.sharing.masterLabel')}</span>
          <Popover
            open={sharingHelpOpen}
            onOpenChange={setSharingHelpOpen}
            trigger={['hover', 'click']}
            placement="bottomLeft"
            content={(
              <div className="ft-sharing-help-popover" data-ft-sharing-help-popover="1">
                <div className="ft-sharing-help-title">{t(locale, 'oauth.sharing.helpTitle')}</div>
                <div className="ft-sharing-help-desc">{t(locale, 'oauth.sharing.helpDesc')}</div>
                <ul className="ft-sharing-help-list">
                  <li>{t(locale, 'oauth.sharing.helpBulletKeys')}</li>
                  <li>{t(locale, 'oauth.sharing.helpBulletControl')}</li>
                  <li>{t(locale, 'oauth.sharing.helpBulletEarnings')}</li>
                </ul>
                <button
                  type="button"
                  className="ft-sharing-help-link"
                  data-ft-sharing-help-link="1"
                  onClick={() => {
                    setSharingHelpOpen(false)
                    void openExternal(buildFatiaoWebUrl('/share', locale))
                  }}
                >
                  {t(locale, 'oauth.sharing.helpLearnMore')}
                </button>
              </div>
            )}
          >
            <button
              type="button"
              className="ft-sharing-help-trigger"
              data-ft-sharing-help-trigger="1"
              aria-label={t(locale, 'oauth.sharing.helpAriaLabel')}
              title={t(locale, 'oauth.sharing.helpAriaLabel')}
              aria-expanded={sharingHelpOpen}
            >
              ?
            </button>
          </Popover>
          <button
            type="button"
            role="switch"
            aria-checked={sharingMasterState(sharingStatus) === 'on'}
            aria-label={t(locale, 'oauth.sharing.masterLabel')}
            className="ft-sharing-master-toggle"
            data-ft-sharing-master-toggle="1"
            disabled={sharingBusy || typeof window.api.modelAuthSharingSetEnabled !== 'function'}
            onClick={() => { void handleSharingMasterToggle() }}
          >
            <span className="ft-sharing-toggle-thumb" aria-hidden="true" />
          </button>
          <span
            className={`ft-sharing-badge ft-sharing-badge--${sharingMasterState(sharingStatus)}`}
            data-ft-sharing-master-state={sharingMasterState(sharingStatus)}
          >
            {sharingMasterState(sharingStatus) === 'on' ? t(locale, 'oauth.sharing.statusOn') : t(locale, 'oauth.sharing.statusPaused')}
          </span>
          <span className="ft-sharing-earnings" data-ft-sharing-earnings-amount="1">
            {t(locale, 'oauth.sharing.earningsSummary', { amount: formatUsdFromUnits(sharingAvailableUnits) })}
          </span>
          <button
            type="button"
            className="ft-oauth-btn ft-oauth-btn-ghost"
            data-ft-sharing-open-modal="1"
            onClick={() => { setSharingOpen(true); void loadSharingStatus(true) }}
          >
            {t(locale, 'oauth.sharing.openEarnings')}
          </button>
          <button
            type="button"
            className="ft-oauth-btn ft-oauth-btn-ghost"
            data-ft-sharing-details-link="1"
            onClick={() => { void openExternal(buildFatiaoWebUrl('/console', locale, { query: { tab: 'sharer-usage' } })) }}
          >
            {t(locale, 'oauth.sharing.viewDetails')}
          </button>
          {sharingError && <span className="ft-oauth-error ft-sharing-error-inline" data-ft-sharing-error="1" role="alert">{sharingError}</span>}
        </div>
      )}
      {fatiaoLoginOpen && (!fatiaoActiveConnected || fatiaoMode === 'steam_bind') && (
        <div className="ft-oauth-login-card ft-fatiao-login-card" data-ft-fatiao-login-form="1" data-ft-oauth-fatiao-form="1">
          {!fatiaoActiveConnected && steamAvailable && (
            <>
              <div className="ft-oauth-fatiao-steam-direct">
                <button
                  type="button"
                  className="ft-oauth-btn ft-oauth-btn-primary ft-oauth-fatiao-steam-btn"
                  data-ft-oauth-fatiao-steam-direct="1"
                  onClick={() => void handleFatiaoSteamDirectLogin()}
                  disabled={fatiaoLoginInFlight}
                >
                  <svg
                    width={15}
                    height={15}
                    viewBox="0 0 24 24"
                    fill="currentColor"
                    aria-hidden="true"
                    focusable="false"
                    data-ft-oauth-steam-logo="1"
                    style={{ flexShrink: 0 }}
                  >
                    <path d="M11.98 2a10 10 0 0 0-9.95 9.13l5.35 2.21a2.84 2.84 0 0 1 1.6-.49l2.43-3.52v-.05a3.78 3.78 0 1 1 3.78 3.78h-.09l-3.47 2.48a2.85 2.85 0 0 1-5.67.35l-3.83-1.58A10 10 0 1 0 11.98 2zm3.21 4.9a2.52 2.52 0 1 0 0 5.04 2.52 2.52 0 0 0 0-5.04zm0 1.26a1.26 1.26 0 1 1 0 2.52 1.26 1.26 0 0 1 0-2.52zM8.98 14.3a1.9 1.9 0 1 0 1.07 3.47l-1.26-.52a1.42 1.42 0 0 1 1.1-2.62l1.23.51a1.9 1.9 0 0 0-2.14-.84z" />
                  </svg>
                  {t(locale, 'oauth.fatiao.steamDirectButton')}
                </button>
              </div>
              <div className="ft-fatiao-login-divider" data-ft-fatiao-login-divider="1">
                <span>{t(locale, 'oauth.fatiao.orEmailDivider')}</span>
              </div>
            </>
          )}
          <div className="ft-oauth-fatiao-form">
            <div className="ft-oauth-fatiao-fields">
              <div className="ft-oauth-form-field">
                <label>{t(locale, 'oauth.fatiao.email')}</label>
                <input
                  type="email"
                  className="ft-oauth-fatiao-input"
                  data-ft-oauth-email="1"
                  autoComplete="email"
                  placeholder="name@example.com"
                  value={fatiaoEmail}
                  onChange={(e) => setFatiaoEmail(e.target.value)}
                />
              </div>
              {(!isBindEmailForm || showBindPasswordFields) && (
                <div className="ft-oauth-form-field">
                  <label>{t(locale, 'oauth.fatiao.password')}</label>
                  <input
                    type="password"
                    className="ft-oauth-fatiao-input"
                    data-ft-oauth-password="1"
                    autoComplete={showBindPasswordFields ? 'new-password' : 'current-password'}
                    placeholder="••••••••"
                    value={fatiaoPassword}
                    onChange={(e) => setFatiaoPassword(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') void handleFatiaoLogin() }}
                  />
                </div>
              )}
              {showBindPasswordFields && (
                <div className="ft-oauth-form-field">
                  <label>{t(locale, 'oauth.fatiao.confirmPassword')}</label>
                  <input
                    type="password"
                    className="ft-oauth-fatiao-input"
                    data-ft-oauth-confirm-password="1"
                    autoComplete="new-password"
                    value={fatiaoConfirmPassword}
                    onChange={(e) => setFatiaoConfirmPassword(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') void handleFatiaoLogin() }}
                  />
                </div>
              )}
              {isBindEmailForm && (
                <div className="ft-oauth-form-field ft-oauth-fatiao-code-field">
                  <label>{t(locale, 'oauth.fatiao.emailCode')}</label>
                  <div className="ft-oauth-fatiao-code-row">
                    <input
                      type="text"
                      className="ft-oauth-fatiao-input"
                      data-ft-oauth-email-code="1"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      maxLength={6}
                      placeholder="123456"
                      value={fatiaoEmailCode}
                      onChange={(e) => setFatiaoEmailCode(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter') void handleFatiaoLogin() }}
                    />
                    <button
                      type="button"
                      className="ft-oauth-btn"
                      data-ft-oauth-send-code="1"
                      onClick={() => void handleFatiaoSendBindCode()}
                      disabled={fatiaoCodeSending || fatiaoCodeCooldown > 0 || fatiaoLoginInFlight}
                    >
                      {fatiaoCodeCooldown > 0
                        ? t(locale, 'oauth.fatiao.resendCodeIn', { seconds: String(fatiaoCodeCooldown) })
                        : t(locale, 'oauth.fatiao.sendCode')}
                    </button>
                  </div>
                </div>
              )}
            </div>
            {isBindEmailForm && showBindPasswordFields && (
              <div className="ft-oauth-fatiao-hint" data-ft-oauth-new-email-hint="1">
                {t(locale, 'oauth.fatiao.bindNewEmailHint')}
              </div>
            )}
            {bindExistingAccountMode && (
              <div className="ft-oauth-fatiao-hint" data-ft-oauth-fatiao-existing-hint="1">
                {t(locale, 'oauth.fatiao.linkExistingCodeHint')}
              </div>
            )}
            {isBindEmailForm && fatiaoCodeNotice && (
              <div className="ft-oauth-fatiao-code-notice" data-ft-oauth-code-notice="1">
                {fatiaoCodeNotice}
              </div>
            )}
            {(isBindEmailForm || !steamAvailable) && (
              <div className="ft-oauth-fatiao-hint">
                {t(locale, isBindEmailForm ? 'oauth.fatiao.bindHint' : 'oauth.fatiao.loginHint')}
              </div>
            )}
          </div>
          {fatiaoLoginError && <div className="ft-oauth-login-error" data-ft-oauth-login-error="1">{fatiaoLoginError}</div>}
          <div className="ft-fatiao-login-footer" data-ft-fatiao-login-footer="1">
            <div className="ft-fatiao-web-links">
              <button
                type="button"
                className="ft-fatiao-web-link"
                data-ft-fatiao-pricing-link="1"
                onClick={() => { void openExternal(buildFatiaoWebUrl('/price', locale)) }}
              >
                {t(locale, 'oauth.fatiao.links.viewPricing')} <span className="ft-dir-arrow" aria-hidden="true">→</span>
              </button>
              {!fatiaoActiveConnected && (
                <button
                  type="button"
                  className="ft-fatiao-web-link"
                  data-ft-fatiao-register-link="1"
                  onClick={() => { void openExternal(buildFatiaoWebUrl('/console', locale, { query: { step: 'register' } })) }}
                >
                  {t(locale, 'oauth.fatiao.registerLink')} <span className="ft-dir-arrow" aria-hidden="true">→</span>
                </button>
              )}
            </div>
            <div className="ft-oauth-form-actions">
              <button type="button" className="ft-oauth-btn ft-oauth-btn-ghost" data-ft-fatiao-collapse="1" onClick={() => closeFatiaoLogin()}>
                {t(locale, 'oauth.actions.collapse')}
              </button>
              <button
                type="button"
                className={
                  !fatiaoActiveConnected && steamAvailable
                    ? 'ft-oauth-btn ft-oauth-fatiao-submit-secondary'
                    : 'ft-oauth-btn ft-oauth-btn-primary'
                }
                data-ft-oauth-start-login="1"
                data-ft-oauth-fatiao-submit="1"
                onClick={() => void handleFatiaoLogin()}
                disabled={fatiaoLoginInFlight}
              >
                {t(
                  locale,
                  isBindEmailForm
                    ? bindExistingAccountMode
                      ? 'oauth.fatiao.linkExistingSubmit'
                      : fatiaoBalanceView?.bonusStatus === 'claimable'
                        ? 'oauth.fatiao.bindEmailSubmit'
                        : 'oauth.fatiao.bindEmailButton'
                    : 'oauth.fatiao.loginSubmit',
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
    <div className="ft-oauth-section">
      <div className="ft-oauth-header">
        <div className="ft-oauth-header-left">
          <div className="ft-oauth-title-wrap">
            <h2>{t(locale, 'oauth.section.title')}</h2>
            <p className="ft-oauth-subtitle">{t(locale, 'oauth.section.subtitle')}</p>
          </div>
        </div>
        <div className="ft-oauth-header-controls">
          {hasConnectedAccounts && (
            <div className="ft-quota-mode-pill" aria-disabled={!hasConnectedAccounts}>
              <button type="button" disabled={!hasConnectedAccounts} onClick={() => { setMode('used'); saveQuotaDisplayMode('used'); }} className={mode === 'used' ? 'active' : ''} data-ft-quota-mode="used">
                {t(locale, 'oauth.mode.used')}
              </button>
              <button type="button" disabled={!hasConnectedAccounts} onClick={() => { setMode('left'); saveQuotaDisplayMode('left'); }} className={mode === 'left' ? 'active' : ''} data-ft-quota-mode="left">
                {t(locale, 'oauth.mode.left')}
              </button>
            </div>
          )}
          <button type="button" className="ft-oauth-btn" data-ft-oauth-refresh-all="1" onClick={handleRefreshAll} disabled={!hasConnectedAccounts || refreshingAll}>
            {t(locale, 'oauth.refresh')}
          </button>
          <button type="button" className="ft-oauth-btn ft-oauth-btn-primary" data-ft-oauth-add="1" onClick={handleToggleLogin}>
            {t(locale, 'oauth.addLogin')}
          </button>
        </div>
      </div>

      {loginOpen && (
        <div className="ft-oauth-login-card" data-ft-oauth-login-form={loginOpen ? 'open' : 'closed'}>
          <div className="ft-oauth-form-row">
            <div className="ft-oauth-form-field">
              <label>{t(locale, 'oauth.form.provider')}</label>
              <select
                data-ft-oauth-provider-select="1"
                className="ft-oauth-select"
                value={selectedProviderId}
                onChange={(e) => {
                  const nextId = e.target.value
                  if (loginInFlight || pending || prompt || activeLoginProviderRef.current) {
                    cancelActiveProviderLogin(selectedProviderIdRef.current)
                  } else {
                    activeLoginProviderRef.current = null
                  }
                  loginSeqRef.current++
                  setSelectedProviderId(nextId)
                  setSelectedRegion(getProviderRegionConfig(nextId)?.defaultRegion ?? '')
                  setLoginInFlight(false)
                  setPending(null)
                  setPrompt(null)
                  setPromptInput('')
                  setLoginError(null)
                  clearFatiaoSecrets()
                }}
              >
                {THIRD_PARTY_OAUTH_PROVIDER_CATALOG.map(p => {
                  const statusInfo = mergedRows.find(r => r.id === p.id)?.statusInfo
                  const statusKey = statusInfo?.status === 'connected' ? 'oauth.status.connected' : statusInfo?.status === 'expired' ? 'oauth.status.expired' : statusInfo?.status === 'action_required' ? 'oauth.status.actionRequired' : 'oauth.status.not_connected'
                  const suffix = ` (${t(locale, statusKey)})`
                  return <option key={p.id} value={p.id}>{p.displayName}{suffix}</option>
                })}
              </select>
            </div>

            {(() => {
              const cfg = getProviderRegionConfig(selectedProviderId)
              if (!cfg) return null
              return (
                <div className="ft-oauth-form-field">
                  <label>{t(locale, cfg.labelKey)}</label>
                  <select
                    data-ft-oauth-region-select="1"
                    className="ft-oauth-select"
                    value={selectedRegion}
                    onChange={(e) => {
                      const nextRegion = e.target.value
                      setSelectedRegion(nextRegion)
                      setLoginError(null)
                    }}
                  >
                    {cfg.options.map(opt => <option key={opt.id} value={opt.id}>{t(locale, opt.labelKey)}</option>)}
                  </select>
                </div>
              )
            })()}

            <div className="ft-oauth-form-actions">
              {(() => {
                const isAuthActive = loginInFlight || (pending !== null && pending.providerId === selectedProviderId)
                if (isAuthActive) return null
                return (
                  <button
                    type="button"
                    className="ft-oauth-btn ft-oauth-btn-primary"
                    data-ft-oauth-start-login="1"
                    onClick={handleStartLogin}
                    disabled={loginInFlight || (pending?.providerId === selectedProviderId && pending.kind !== 'info')}
                  >
                    {loginInFlight && !pending ? t(locale, 'oauth.pending.inFlight') : (() => {
                      const statusInfo = mergedRows.find(r => r.id === selectedProviderId)?.statusInfo
                      return statusInfo?.status === 'connected' ? t(locale, 'oauth.actions.reauth') : t(locale, 'oauth.actions.signin')
                    })()}
                  </button>
                )
              })()}
              <button type="button" className="ft-oauth-btn ft-oauth-btn-ghost" onClick={() => {
                const providerIdToCancel = activeLoginProviderRef.current ?? pending?.providerId ?? prompt?.providerId ?? selectedProviderId
                if (loginOpen && activeLoginProviderRef.current) {
                  void window.api.modelAuthOAuthCancel(providerIdToCancel).catch(() => {})
                }
                loginSeqRef.current++
                activeLoginProviderRef.current = null
                setLoginInFlight(false)
                setPending(null)
                setPrompt(null)
                setLoginOpen(false)
                setLoginError(null)
                clearFatiaoSecrets()
              }}>
                {t(locale, 'oauth.actions.collapse')}
              </button>
            </div>
          </div>

          <div className="ft-oauth-form-meta">
            <div className="ft-oauth-auth-kinds">
              {(() => {
                const entry = DEFAULT_OAUTH_PROVIDER_CATALOG.find(p => p.id === selectedProviderId)
                if (!entry?.authKinds) return null
                return entry.authKinds.map(k => <span key={k} className="ft-oauth-chip">{t(locale, k === 'device_code' ? 'oauth.authKind.deviceCode' : k === 'cli_bridge' ? 'oauth.authKind.cliBridge' : k === 'email_password' ? 'oauth.authKind.emailPassword' : 'oauth.authKind.pkce')}</span>)
              })()}
            </div>
            <div className="ft-oauth-endpoint-chips">
              {(() => {
                const entry = DEFAULT_OAUTH_PROVIDER_CATALOG.find(p => p.id === selectedProviderId)
                if (!entry?.endpoints) return null
                const cfg = getProviderRegionConfig(selectedProviderId)
                if (cfg) {
                  const opt = cfg.options.find(o => o.id === selectedRegion) ?? cfg.options[0]
                  const endpoint = opt?.endpoint
                  if (endpoint) return <span className="ft-oauth-chip">{endpoint}</span>
                  return null
                }
                return <>{entry.endpoints.map(ep => <span key={ep} className="ft-oauth-chip">{ep}</span>)}</>
              })()}
            </div>
            {(() => {
              const selectedStatus = mergedRows.find(r => r.id === selectedProviderId)?.statusInfo
              return renderSubscribeLink(selectedProviderId, selectedStatus?.subscribeUrl)
            })()}
          </div>

          {loginError && <div className="ft-oauth-login-error" data-ft-oauth-login-error="1">{loginError}</div>}

          {pending && pending.providerId === selectedProviderId && (
            <div className="ft-oauth-pending">
              {pending.kind === 'device_code' && (
                <>
                  <div className="ft-oauth-pending-message">{t(locale, 'oauth.pending.deviceCodeHint')}</div>
                  <div className="ft-oauth-device-code-row">
                    <code className="ft-oauth-device-code" data-ft-oauth-device-code="1">{pending.userCode}</code>
                    <button
                      type="button"
                      className="ft-oauth-btn"
                      onClick={() => {
                        copyToClipboard(pending.userCode)
                        setCopiedCode(true)
                        setTimeout(() => setCopiedCode(false), 2000)
                      }}
                    >
                      {copiedCode ? t(locale, 'chat.copied') : t(locale, 'oauth.actions.copyCode')}
                    </button>
                    <button type="button" className="ft-oauth-btn" onClick={() => openExternal(pending.verificationUrl)}>
                      {t(locale, 'oauth.actions.openUrl')}
                    </button>
                    <button type="button" className="ft-oauth-btn" onClick={handleCancel}>
                      {t(locale, 'oauth.actions.cancel')}
                    </button>
                  </div>
                </>
              )}
              {pending.kind === 'auth_url' && (
                <>
                  <div className="ft-oauth-pending-message">{t(locale, 'oauth.pending.authUrlHint')}</div>
                  <div className="ft-oauth-pending-url-row">
                    <a href="#" title={pending.url} onClick={(e) => { e.preventDefault(); void openExternal(pending.url) }}>{pending.url}</a>
                    <button type="button" className="ft-oauth-btn" onClick={() => openExternal(pending.url)}>
                      {t(locale, 'oauth.actions.openUrl')}
                    </button>
                    <button type="button" className="ft-oauth-btn" onClick={handleCancel}>
                      {t(locale, 'oauth.actions.cancel')}
                    </button>
                  </div>
                </>
              )}
              {pending.kind === 'info' && (
                <div>
                  <div className="ft-oauth-pending-message">{pending.message}</div>
                  <button type="button" className="ft-oauth-btn" onClick={handleCancel}>
                    {t(locale, 'oauth.actions.cancel')}
                  </button>
                </div>
              )}
            </div>
          )}

          {prompt && prompt.providerId === selectedProviderId && (
            <div className="ft-oauth-prompt">
              <div className="ft-oauth-prompt-message">{prompt.message}</div>
              {prompt.type === 'select' && prompt.options?.length ? (
                <div className="ft-oauth-prompt-options">
                  {prompt.options.map(opt => (
                    <button key={opt.id} type="button" className="ft-oauth-btn" data-ft-oauth-prompt-option={opt.id} onClick={() => handleAnswer(opt.id)}>
                      {opt.label}
                    </button>
                  ))}
                </div>
              ) : (
                <div className="ft-oauth-prompt-input-row">
                  <input
                    className="ft-oauth-prompt-input"
                    placeholder={prompt.placeholder}
                    value={promptInput}
                    onChange={(e) => setPromptInput(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') handleAnswer(promptInput) }}
                  />
                  <button type="button" className="ft-oauth-btn" onClick={() => handleAnswer(promptInput)}>
                    {t(locale, 'oauth.actions.submit')}
                  </button>
                  <button type="button" className="ft-oauth-btn" onClick={handleCancel}>
                    {t(locale, 'oauth.actions.cancel')}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      <div className="ft-oauth-list">
        {thirdPartyRows.filter(row => isProviderVisibleInConnectedList(row.statusInfo)).length === 0 ? (
          <div className="ft-oauth-empty" data-ft-oauth-empty="1">{t(locale, 'oauth.empty')}</div>
        ) : (
          thirdPartyRows.filter(row => isProviderVisibleInConnectedList(row.statusInfo)).map(row => {
            const statusInfo = row.statusInfo!
            const snapshot = statusInfo.snapshot
            const quotaSupport = snapshot?.quotaSupport ?? statusInfo.quotaSupport ?? row.quotaSupport
            const usageUrl = statusInfo.usageUrl ?? snapshot?.usageUrl ?? row.usageUrl
            const cooldownUntil = cooldowns[row.id!]
            const timeLeft = cooldownUntil ? Math.max(0, Math.ceil((cooldownUntil - nowMs) / 1000)) : 0
            const providerSharingItem = findSharingProvider(sharingStatus, row.id!)
            const policyDisabled = providerSharingItem?.policyDisabled === true
            const sharingEligible = isSharingEligibleProvider(row.id!)
            const providerState = sharingProviderState(sharingStatus, row.id!)
            const limitBounds = sharingLimitBoundsForProvider(row.id!, sharingStatus)
            const isChatgptRow = row.id === 'chatgpt-api'
            const chatgptDowngrade = isChatgptRow
              ? (providerSharingItem?.downgrade ?? sharingStatus?.chatgptDowngrade)
              : undefined
            const chatgptDowngraded = isChatgptRow && chatgptDowngrade?.downgraded === true
            const probeCooldownUntilMs = isChatgptRow
              ? parseProbeCooldownUntil(chatgptDowngrade?.probeCooldownUntil)
              : null
            const probeCooldownRemainingMs =
              probeCooldownUntilMs !== null && probeCooldownUntilMs > nowMs
                ? probeCooldownUntilMs - nowMs
                : 0
            const recheckDisabled =
              chatgptRecheckBusy ||
              probeCooldownRemainingMs > 0 ||
              typeof window.api.modelAuthSharingRecheckChatgptDowngrade !== 'function'

            return (
              <div key={row.id} className="ft-oauth-row" data-ft-oauth-row={row.id!}>
                {/*
                  The info block doubles as the "manage models" door: clicking the
                  provider row opens the model modal. A nested link (the quota action
                  anchor) keeps its own meaning — those clicks must not open it.
                */}
                <div
                  className="ft-oauth-row-left ft-oauth-row-left--clickable"
                  role="button"
                  tabIndex={0}
                  data-ft-oauth-row-manage={row.id!}
                  aria-label={`${row.displayName} · ${t(locale, 'oauth.models.clickHint')}`}
                  title={t(locale, 'oauth.models.clickHint')}
                  onClick={(e) => {
                    const target = e.target as HTMLElement | null
                    if (target && typeof target.closest === 'function' && target.closest('a')) return
                    setManagingProvider({ id: row.id!, displayName: row.displayName })
                  }}
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Spacebar') return
                    e.preventDefault()
                    setManagingProvider({ id: row.id!, displayName: row.displayName })
                  }}
                >
                  <span className={`ft-oauth-dot ${statusInfo.status === 'expired' ? 'ft-oauth-dot--danger' : statusInfo.status === 'action_required' || snapshot?.stale ? 'ft-oauth-dot--warn' : 'ft-oauth-dot--ok'}`} />
                  <div className="ft-oauth-row-content">
                    <div className="ft-oauth-row-name">
                      {row.displayName}
                      {statusInfo.planBadge && statusInfo.planBadge.trim().toLowerCase() !== row.displayName.trim().toLowerCase() && <span className="ft-oauth-pill">{statusInfo.planBadge}</span>}
                      {(() => {
                        const cfg = getProviderRegionConfig(row.id!)
                        const region = statusInfo.region
                        if (!cfg || !region) return null
                        if (region === 'ghe') {
                          const domain = statusInfo.enterpriseDomain
                          if (domain) return <span className="ft-oauth-pill">{domain}</span>
                          return <span className="ft-oauth-pill">{t(locale, 'oauth.region.githubGhe')}</span>
                        }
                        const opt = cfg.options.find(o => o.id === region)
                        if (!opt) return null
                        const planBadgeStr = statusInfo.planBadge || ''
                        const mainlandMatch = planBadgeStr.includes('CN')
                        const globalMatch = planBadgeStr.includes('Global')
                        const gheDomain = region === 'ghe' ? statusInfo.enterpriseDomain : undefined
                        const hasRegionText = mainlandMatch || globalMatch || (gheDomain && gheDomain.length > 0)
                        if (hasRegionText) return null
                        return <span className="ft-oauth-pill">{t(locale, opt.labelKey)}</span>
                      })()}
                    </div>
                    <div className="ft-oauth-row-meta">
                      {statusInfo.accountLabel && <span>{statusInfo.accountLabel}</span>}
                      {snapshot && snapshot.source !== 'unavailable' && (
                        <span className="ft-oauth-chip">{snapshot.source === 'active' ? t(locale, 'oauth.source.active') : t(locale, 'oauth.source.passive')}</span>
                      )}
                      {snapshot?.stale && <span className="ft-oauth-chip">{t(locale, 'oauth.stale')}</span>}
                      {statusInfo.error && <span className="ft-oauth-error">{typeof statusInfo.error === 'string' ? statusInfo.error : (statusInfo.error.message ?? statusInfo.error.code ?? t(locale, 'oauth.status.actionRequired'))}</span>}
                      {(snapshot?.status === 'error' || snapshot?.status === 'expired') && (
                        <span className="ft-oauth-error" data-ft-oauth-quota-error={snapshot.status}>
                          {snapshot.status === 'expired' ? t(locale, 'oauth.status.expired') : (snapshot.error || t(locale, 'oauth.status.actionRequired'))}
                        </span>
                      )}
                      {statusInfo.actionUrl && (
                        <a href="#" onClick={(e) => { e.preventDefault(); void openExternal(statusInfo.actionUrl!) }}>{statusInfo.actionLabel}</a>
                      )}
                    </div>
                  </div>
                </div>
                {sharingEligible && policyDisabled && (
                  <div
                    className="ft-sharing-autopause-notice ft-sharing-autopause-notice--warn"
                    data-ft-sharing-policy-disabled="1"
                    role="status"
                  >
                    {t(locale, 'oauth.sharing.policyDisabledNotice')}
                  </div>
                )}
                {sharingEligible && providerSharingItem?.autoPauseReason && (() => {
                  if (providerState === 'on' || providerState === 'downgraded') return null
                  const notice = formatSharingAutoPauseNotice(locale, providerSharingItem.autoPauseReason, providerSharingItem.autoResumeAt)
                  if (!notice) return null
                  const tone = sharingAutoPauseTone(providerSharingItem.autoPauseReason)
                  return (
                    <div
                      className={`ft-sharing-autopause-notice ft-sharing-autopause-notice--${tone}`}
                      data-ft-sharing-auto-pause-reason={providerSharingItem.autoPauseReason}
                      data-ft-sharing-auto-resume-at={providerSharingItem.autoResumeAt || undefined}
                      role="status"
                    >
                      {notice}
                    </div>
                  )
                })()}
                {chatgptDowngraded && (
                  <div className="ft-chatgpt-downgrade-notice" data-ft-chatgpt-downgrade-notice="1" role="alert">
                    {chatgptDowngrade?.requestedModel && chatgptDowngrade?.actualModel && chatgptDowngrade.actualModel !== chatgptDowngrade.requestedModel
                      ? t(locale, 'oauth.chatgpt.downgradeNotice', {
                          requested: chatgptDowngrade.requestedModel,
                          actual: chatgptDowngrade.actualModel,
                        })
                      : chatgptDowngrade?.requestedModel
                        ? t(locale, 'oauth.chatgpt.downgradeNoticeProbe', {
                            requested: chatgptDowngrade.requestedModel,
                          })
                        : t(locale, 'oauth.chatgpt.downgradeNoticeActual', {
                            actual: chatgptDowngrade?.actualModel ?? '',
                          })}
                  </div>
                )}
                {isChatgptRow && chatgptRecheckError && (
                  <div className="ft-chatgpt-recheck-error" data-ft-chatgpt-recheck-error="1" role="alert">
                    {chatgptRecheckError}
                  </div>
                )}
                <div className="ft-oauth-row-right">
                  {snapshot?.windows?.length ? (
                    (() => {
                      const ringWindows = snapshot.windows.filter((w: QuotaWindowView) => !isBalanceOnlyWindow(w))
                      const balanceWindows = snapshot.windows.filter((w: QuotaWindowView) => isBalanceOnlyWindow(w))
                      return (
                        <>
                          {(snapshot.status === 'error' || snapshot.status === 'expired') && (
                            <div className="ft-oauth-error" data-ft-quota-state={snapshot.status}>{snapshot.status === 'expired' ? t(locale, 'oauth.status.expired') : (snapshot.error || t(locale, 'oauth.status.actionRequired'))}</div>
                          )}
                          {ringWindows.length > 0 && (
                            <div className="ft-quota-rings">
                              {ringWindows.map((w: QuotaWindowView, idx: number) => (
                                <QuotaRing key={w.id ?? w.name ?? idx} window={w} mode={mode} locale={locale} />
                              ))}
                            </div>
                          )}
                          {balanceWindows.length > 0 && (
                            <div className="ft-quota-balances">
                              {balanceWindows.map((w: QuotaWindowView, idx: number) => (
                                <div
                                  key={w.id ?? w.name ?? idx}
                                  className="ft-quota-balance-chip"
                                  data-ft-quota-balance={w.id ?? w.name}
                                  title={w.note ? `${w.name} · ${w.note}` : w.name}
                                >
                                  <span className="ft-quota-balance-val">{w.display}</span>
                                  <span className="ft-quota-balance-label">{w.name}</span>
                                </div>
                              ))}
                            </div>
                          )}
                        </>
                      )
                    })()
                  ) : snapshot?.status === 'expired' ? (
                    <div className="ft-quota-unavailable" data-ft-quota-state="expired">
                      {t(locale, 'oauth.status.expired')}
                    </div>
                  ) : snapshot?.status === 'error' ? (
                    <div className="ft-quota-unavailable" data-ft-quota-state="error">
                      {snapshot.error || t(locale, 'oauth.quota.unavailable')}
                      {usageUrl && <button type="button" className="ft-oauth-btn" onClick={() => openExternal(usageUrl)}>{t(locale, 'oauth.quota.external')}</button>}
                    </div>
                  ) : quotaSupport === 'unavailable' || (snapshot?.status === 'unavailable' && snapshot?.source === 'unavailable') ? (
                    <div className="ft-quota-unavailable">
                      {t(locale, 'oauth.quota.unavailable')}
                      {usageUrl && <button type="button" className="ft-oauth-btn" onClick={() => openExternal(usageUrl)}>{t(locale, 'oauth.quota.external')}</button>}
                    </div>
                  ) : (
                    <div className="ft-quota-passive">{t(locale, 'oauth.quota.afterFirstRequest')}</div>
                  )}
                </div>
                <div className="ft-oauth-row-actions">
                  {sharingEligible && (() => {
                    const defaults = defaultSharingLimitsForProvider(row.id)
                    const currentMaxConcurrency =
                      typeof providerSharingItem?.maxConcurrency === 'number' && Number.isFinite(providerSharingItem.maxConcurrency)
                        ? providerSharingItem.maxConcurrency
                        : defaults.maxConcurrency
                    const currentMaxRpm =
                      typeof providerSharingItem?.maxRpm === 'number' && Number.isFinite(providerSharingItem.maxRpm)
                        ? providerSharingItem.maxRpm
                        : defaults.maxRpm
                    const limitsOpen = limitsOpenProviderId === row.id!
                    const availableModels = providerSharingItem?.availableModels ?? []
                    const totalModelCount = availableModels.length
                    const enabledModelCount = availableModels.filter((model) => model.enabled).length
                    const modelsOpen = modelsOpenProviderId === row.id!
                    const modelsSaving = modelsSavingProviderId === row.id!
                    const hasExcludedModels =
                      availableModels.some((model) => !model.enabled) ||
                      (providerSharingItem?.excludedModels?.length ?? 0) > 0
                    return (
                      <>
                        <span
                          className="ft-sharing-provider-control"
                          data-ft-sharing-provider-control={row.id!}
                          title={policyDisabled ? t(locale, 'oauth.sharing.policyDisabledTooltip') : undefined}
                        >
                          <span
                            className={`ft-sharing-badge ft-sharing-badge--${providerState}`}
                            data-ft-sharing-provider-state={providerState}
                            data-ft-sharing-policy-badge={policyDisabled ? '1' : undefined}
                            title={policyDisabled ? t(locale, 'oauth.sharing.policyDisabledTooltip') : undefined}
                          >
                            {policyDisabled ? t(locale, 'oauth.sharing.policyDisabledBadge') : sharingProviderStateLabel(locale, providerState)}
                          </span>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={providerState !== 'paused'}
                            aria-label={t(locale, 'oauth.sharing.providerToggleAria', { name: row.displayName })}
                            className="ft-sharing-provider-toggle"
                            data-ft-sharing-provider-toggle={row.id!}
                            disabled={Boolean(busyProviderIds[row.id!]) || typeof window.api.modelAuthSharingSetProviderPaused !== 'function'}
                            onClick={(e) => {
                              e.stopPropagation()
                              void handleSharingProviderToggle(row.id!)
                            }}
                          >
                            <span className="ft-sharing-toggle-thumb" aria-hidden="true" />
                          </button>
                        </span>
                        <Popover
                          open={limitsOpen}
                          onOpenChange={(open) => {
                            if (open) {
                              openLimitsPopover(row.id!)
                            } else {
                              setLimitsOpenProviderId((prev) => (prev === row.id ? null : prev))
                              setLimitsError(null)
                            }
                          }}
                          trigger="click"
                          placement="bottomRight"
                          content={(
                            <div
                              className="ft-sharing-limits-popover"
                              data-ft-sharing-limits-popover={row.id!}
                              onClick={(e) => e.stopPropagation()}
                            >
                              <div className="ft-sharing-limits-title">{t(locale, 'oauth.sharing.limitsTitle')}</div>
                              <div className="ft-sharing-limits-note" data-ft-sharing-limits-range="1">
                                {t(locale, 'oauth.sharing.limitsRangeHint', {
                                  minConcurrency: limitBounds.minConcurrency,
                                  maxConcurrency: limitBounds.maxConcurrency,
                                  minRpm: limitBounds.minRpm,
                                  maxRpm: limitBounds.maxRpm,
                                })}
                              </div>
                              <label className="ft-sharing-limits-field">
                                <span>{t(locale, 'oauth.sharing.limitsConcurrencyLabel')}</span>
                                <input
                                  type="number"
                                  min={limitBounds.minConcurrency}
                                  max={limitBounds.maxConcurrency}
                                  step={1}
                                  className="ft-sharing-input ft-sharing-limits-input"
                                  data-ft-sharing-limit-concurrency={row.id!}
                                  value={limitsDraft.maxConcurrency}
                                  onChange={(e) => {
                                    const raw = e.target.value
                                    setLimitsDraft((prev) => ({
                                      ...prev,
                                      maxConcurrency: raw === '' ? '' : Number(raw),
                                    }))
                                  }}
                                />
                              </label>
                              <label className="ft-sharing-limits-field">
                                <span>{t(locale, 'oauth.sharing.limitsRpmLabel')}</span>
                                <input
                                  type="number"
                                  min={limitBounds.minRpm}
                                  max={limitBounds.maxRpm}
                                  step={1}
                                  className="ft-sharing-input ft-sharing-limits-input"
                                  data-ft-sharing-limit-rpm={row.id!}
                                  value={limitsDraft.maxRpm}
                                  onChange={(e) => {
                                    const raw = e.target.value
                                    setLimitsDraft((prev) => ({
                                      ...prev,
                                      maxRpm: raw === '' ? '' : Number(raw),
                                    }))
                                  }}
                                />
                              </label>
                              <div className="ft-sharing-limits-note" data-ft-sharing-limits-note="1">
                                {t(locale, 'oauth.sharing.limitsRiskNote', { concurrency: defaults.maxConcurrency, rpm: defaults.maxRpm })}
                              </div>
                              {limitsOpen && limitsError && (
                                <div className="ft-sharing-limits-error" data-ft-sharing-limits-error={row.id!} role="alert">
                                  {limitsError}
                                </div>
                              )}
                              <div className="ft-sharing-limits-actions">
                                <button
                                  type="button"
                                  className="ft-oauth-btn ft-oauth-btn-primary"
                                  data-ft-sharing-limits-save={row.id!}
                                  disabled={limitsSaving}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    void handleSaveSharingLimits(row.id!)
                                  }}
                                >
                                  {limitsSaving ? t(locale, 'oauth.sharing.limitsSaving') : t(locale, 'oauth.sharing.limitsSave')}
                                </button>
                              </div>
                            </div>
                          )}
                        >
                          <button
                            type="button"
                            className="ft-sharing-limits-trigger"
                            data-ft-sharing-limits-trigger={row.id!}
                            aria-label={t(locale, 'oauth.sharing.limitsTriggerAria', { name: row.displayName })}
                            aria-expanded={limitsOpen}
                            onClick={(e) => {
                              e.stopPropagation()
                              if (limitsOpen) {
                                setLimitsOpenProviderId(null)
                                setLimitsError(null)
                              } else {
                                openLimitsPopover(row.id!)
                              }
                            }}
                          >
                            {t(locale, 'oauth.sharing.limitsSummary', {
                              concurrency: String(currentMaxConcurrency),
                              rpm: String(currentMaxRpm),
                            })}
                          </button>
                        </Popover>
                        <Popover
                          open={modelsOpen}
                          onOpenChange={(open) => {
                            if (open) {
                              openModelsPopover(row.id!)
                            } else {
                              setModelsOpenProviderId((prev) => (prev === row.id ? null : prev))
                              setModelsError(null)
                            }
                          }}
                          trigger="click"
                          placement="bottomRight"
                          content={(
                            <div
                              className="ft-sharing-models-popover"
                              data-ft-sharing-models-popover={row.id!}
                              onClick={(e) => e.stopPropagation()}
                            >
                              <div className="ft-sharing-models-header">
                                <div className="ft-sharing-models-title">{t(locale, 'oauth.sharing.modelsTitle')}</div>
                                {hasExcludedModels && (
                                  <button
                                    type="button"
                                    className="ft-oauth-btn ft-oauth-btn-ghost ft-sharing-models-select-all"
                                    data-ft-sharing-models-select-all={row.id!}
                                    disabled={modelsSaving || typeof window.api.modelAuthSharingSetProviderExcludedModels !== 'function'}
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      void handleSelectAllSharedModels(row.id!)
                                    }}
                                  >
                                    {t(locale, 'oauth.sharing.modelsSelectAll')}
                                  </button>
                                )}
                              </div>
                              <div className="ft-sharing-models-note">{t(locale, 'oauth.sharing.modelsNote')}</div>
                              {modelsError && (
                                <div className="ft-sharing-models-error" data-ft-sharing-models-error={row.id!} role="alert">
                                  {modelsError}
                                </div>
                              )}
                              {availableModels.length === 0 ? (
                                <div className="ft-sharing-models-empty" data-ft-sharing-models-empty={row.id!}>
                                  {t(locale, 'oauth.sharing.modelsEmpty')}
                                </div>
                              ) : (
                                <div className="ft-sharing-models-list">
                                  {availableModels.map((model) => (
                                    <label key={model.id} className="ft-sharing-models-row">
                                      <input
                                        type="checkbox"
                                        className="ft-sharing-models-checkbox"
                                        data-ft-sharing-model-toggle={model.id}
                                        checked={model.enabled}
                                        disabled={modelsSaving || typeof window.api.modelAuthSharingSetProviderExcludedModels !== 'function'}
                                        onChange={() => void handleToggleSharedModel(row.id!, model.id)}
                                      />
                                      <span className="ft-sharing-models-label">
                                        <span className="ft-sharing-models-name">{model.displayName || model.id}</span>
                                        {model.displayName && model.displayName !== model.id && (
                                          <span className="ft-sharing-models-id">{model.id}</span>
                                        )}
                                      </span>
                                      {model.coolingDown === true && (
                                        <span className="ft-sharing-models-cooldown" data-ft-sharing-model-cooldown={model.id}>
                                          {t(locale, 'oauth.sharing.modelsCoolingDown')}
                                        </span>
                                      )}
                                    </label>
                                  ))}
                                </div>
                              )}
                            </div>
                          )}
                        >
                          <button
                            type="button"
                            className="ft-sharing-models-trigger"
                            data-ft-sharing-models-trigger={row.id!}
                            aria-label={t(locale, 'oauth.sharing.modelsTriggerAria', { name: row.displayName })}
                            aria-expanded={modelsOpen}
                            onClick={(e) => {
                              e.stopPropagation()
                              if (modelsOpen) {
                                setModelsOpenProviderId(null)
                                setModelsError(null)
                              } else {
                                openModelsPopover(row.id!)
                              }
                            }}
                          >
                            {totalModelCount > 0
                              ? t(locale, 'oauth.sharing.modelsSummary', {
                                  enabled: String(enabledModelCount),
                                  total: String(totalModelCount),
                                })
                              : t(locale, 'oauth.sharing.modelsSummaryEmpty')}
                          </button>
                        </Popover>
                      </>
                    )
                  })()}
                  {isChatgptRow && (
                    <button
                      type="button"
                      className={
                        chatgptDowngraded
                          ? 'ft-oauth-btn ft-oauth-btn-primary ft-chatgpt-recheck-btn ft-chatgpt-recheck-btn--prominent'
                          : 'ft-oauth-btn ft-oauth-btn-ghost ft-chatgpt-recheck-btn ft-chatgpt-recheck-btn--compact'
                      }
                      data-ft-chatgpt-recheck-btn="1"
                      disabled={recheckDisabled}
                      aria-busy={chatgptRecheckBusy ? true : undefined}
                      onClick={(e) => {
                        e.stopPropagation()
                        if (recheckDisabled) return
                        void handleChatgptRecheck()
                      }}
                    >
                      {chatgptRecheckBusy
                        ? t(locale, 'oauth.chatgpt.rechecking')
                        : probeCooldownRemainingMs > 0
                          ? t(locale, 'oauth.chatgpt.recheckCooldown', { time: formatRecheckCooldown(probeCooldownRemainingMs) })
                          : t(locale, 'oauth.chatgpt.recheck')}
                    </button>
                  )}
                  <button
                    type="button"
                    className="ft-oauth-btn ft-oauth-btn-ghost"
                    data-ft-oauth-manage-models={row.id!}
                    onClick={() => setManagingProvider({ id: row.id!, displayName: row.displayName })}
                  >
                    {t(locale, 'oauth.actions.manageModels')}
                  </button>
                  {supportsActiveQuotaRefresh(quotaSupport) && (
                    <button type="button" className="ft-oauth-btn ft-oauth-btn-ghost" onClick={async () => {
                      setRefreshError(null)
                      try {
                        const res = await window.api.modelAuthOAuthRefreshQuota(row.id!, true)
                        const resObj = res as { ok?: boolean; message?: string; value?: { quotas: Record<string, QuotaSnapshotView> }; quotas?: Record<string, QuotaSnapshotView> } | undefined
                        if (resObj?.ok === false) {
                          setRefreshError(resObj.message || t(locale, 'oauth.quota.unavailable'))
                        } else {
                          const data = resObj?.value?.quotas ?? resObj?.quotas
                          if (data) setQuotas(data)
                          const cooldownUntil = Date.now() + PROVIDER_COOLDOWN_MS
                          setCooldowns(prev => ({ ...prev, [row.id!]: cooldownUntil }))
                          const existingTimer = cooldownTimeoutsRef.current.get(row.id!)
                          if (existingTimer) clearTimeout(existingTimer)
                          const timer = setTimeout(() => {
                            cooldownTimeoutsRef.current.delete(row.id!)
                            setCooldowns(prev => { const next = { ...prev }; delete next[row.id!]; return next })
                          }, PROVIDER_COOLDOWN_MS)
                          cooldownTimeoutsRef.current.set(row.id!, timer)
                        }
                      } catch (err) {
                        setRefreshError(err instanceof Error ? err.message : String(err))
                      }
                      await fetchProviders()
                    }} disabled={(cooldowns[row.id!] || 0) > Date.now()}>
                      {(cooldowns[row.id!] || 0) > Date.now() ? `${Math.max(0, Math.ceil(((cooldowns[row.id!] || 0) - Date.now()) / 1000))}s` : t(locale, 'oauth.actions.refresh')}
                    </button>
                  )}
                  <button type="button" className="ft-oauth-btn ft-oauth-btn-ghost" onClick={() => handleSignOut(row.id!)}>
                    {t(locale, 'oauth.actions.signout')}
                  </button>
                </div>
              </div>
            )
          })
        )}
      </div>

      {refreshError && <div className="ft-oauth-login-error" data-ft-oauth-refresh-error="1">{refreshError}</div>}
      {hasConnectedAccounts && (
      <div className="ft-oauth-legend">
        <div className="ft-oauth-legend-item"><span className="ft-legend-dot ft-legend-dot--normal" />{t(locale, 'oauth.legend.normal')} ({mode === 'used' ? '<80%' : '>20%'})</div>
        <div className="ft-oauth-legend-item"><span className="ft-legend-dot ft-legend-dot--warn" />{t(locale, 'oauth.legend.warn')} ({mode === 'used' ? '80–99%' : '1–20%'})</div>
        <div className="ft-oauth-legend-item"><span className="ft-legend-dot ft-legend-dot--exhausted" />{t(locale, 'oauth.legend.exhausted')} ({mode === 'used' ? '100%' : '0%'})</div>
        <div className="ft-oauth-legend-item"><span className="ft-legend-dot ft-legend-dot--unlimited" style={{ flex: '0 0 8px', alignSelf: 'center' }} />{t(locale, 'oauth.legend.unlimited')} (∞)</div>
      </div>
      )}

      {managingProvider && (
        <OAuthModelsModal
          providerId={managingProvider.id}
          displayName={managingProvider.displayName}
          locale={locale}
          onClose={() => setManagingProvider(null)}
        />
      )}

      {topupOpen && (
        <FatiaoTopupModal
          open={topupOpen}
          locale={locale}
          balanceView={fatiaoBalanceView}
          onClose={() => setTopupOpen(false)}
          onCompleted={handleTopupCompleted}
        />
      )}
      {giftCardOpen && (
        <FatiaoGiftCardModal
          open={giftCardOpen}
          locale={locale}
          onClose={() => setGiftCardOpen(false)}
          onCompleted={() => { void handleTopupCompleted() }}
        />
      )}
      {sharingOpen && (
        <FatiaoSharingModal
          open={sharingOpen}
          locale={locale}
          status={sharingStatus}
          onClose={() => setSharingOpen(false)}
          onStatusUpdated={(snapshot) => setSharingStatus(snapshot)}
          onBalanceChanged={() => { void handleTopupCompleted() }}
        />
      )}
    </div>
    </>
  )
}



export default OAuthProvidersSection
