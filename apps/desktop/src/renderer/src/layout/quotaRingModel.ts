import { localeToLangTag, t } from '../i18n/i18n'

export type QuotaDisplayMode = 'used' | 'left'

export const QUOTA_MODE_STORAGE_KEY = 'fatiao.oauth.quotaMode'

export interface QuotaWindowView {
  id?: string
  name: string
  used?: number
  limit?: number
  amount?: number
  unit?: string
  pool?: string
  model?: string
  models?: string[]
  poolOrModel?: string
  aside?: boolean
  display?: string
  note?: string
  status?: 'ok' | 'warn' | 'rejected' | 'unlimited' | 'unavailable'
  resetsAt?: string
  spanSeconds?: number
}

export interface QuotaSnapshotView {
  providerId?: string
  status?: 'ok' | 'loading' | 'unavailable' | 'expired' | 'error'
  stale?: boolean
  displayName?: string
  accountLabel?: string
  plan?: string
  planBadge?: string
  quota?: QuotaWindowView
  windows?: QuotaWindowView[]
  source?: 'active' | 'passive' | 'unavailable'
  quotaSupport?: 'active' | 'passive' | 'hybrid' | 'available' | 'unavailable'
  usageUrl?: string
  error?: string
  actionUrl?: string
  actionLabel?: string
  readAt?: string
}

export interface OAuthProviderStatusItem {
  id?: string
  providerId: string
  displayName?: string
  authKinds?: readonly string[]
  quotaSupport?: 'active' | 'passive' | 'hybrid' | 'available' | 'unavailable'
  usageUrl?: string
  signedIn?: boolean
  status?: 'connected' | 'signed_out' | 'expired' | 'action_required'
  accountLabel?: string
  plan?: string
  planBadge?: string
  region?: string
  enterpriseDomain?: string
  error?: string | { code?: string; message?: string }
  actionUrl?: string
  actionLabel?: string
  snapshot?: QuotaSnapshotView
}

export interface OAuthRegionOption {
  id: string
  labelKey: string
  endpoint: string
  requiresEnterpriseDomain?: boolean
}

export interface OAuthProviderCatalogEntry {
  id: string
  displayName: string
  authKinds: readonly ('pkce' | 'device_code' | 'cli_bridge' | 'email_password')[]
  quotaSupport: 'active' | 'passive' | 'hybrid' | 'unavailable'
  usageUrl?: string
  endpoints: readonly string[]
  regionFieldLabelKey?: string
  regions?: readonly OAuthRegionOption[]
}

export interface RingMetrics {
  kind: 'normal' | 'unlimited' | 'unavailable'
  centerText: string
  fraction: number
  tone: 'normal' | 'warn' | 'exhausted' | 'unlimited' | 'muted'
  ariaValueNow: number
}

export const DEFAULT_OAUTH_PROVIDER_CATALOG: OAuthProviderCatalogEntry[] = [
  {
    id: 'chatgpt-api',
    displayName: 'ChatGPT',
    authKinds: ['pkce'],
    quotaSupport: 'hybrid',
    usageUrl: 'https://chatgpt.com/settings/usage',
    endpoints: ['chatgpt.com']
  },
  {
    id: 'google-antigravity-acp',
    displayName: 'Google AI (Antigravity ACP)',
    authKinds: ['cli_bridge'],
    quotaSupport: 'active',
    endpoints: ['agy CLI']
  },
  {
    id: 'kimi-oauth',
    displayName: 'Kimi',
    authKinds: ['device_code'],
    quotaSupport: 'active',
    usageUrl: 'https://api.kimi.com',
    endpoints: ['api.kimi.com', 'api.kimi.ai'],
    regionFieldLabelKey: 'oauth.form.region',
    regions: [
      { id: 'mainland-cn', labelKey: 'oauth.region.kimiCn', endpoint: 'api.kimi.com' },
      { id: 'global', labelKey: 'oauth.region.kimiGlobal', endpoint: 'api.kimi.ai' }
    ]
  },
  {
    id: 'nous-portal',
    displayName: 'Nous',
    authKinds: ['device_code'],
    quotaSupport: 'hybrid',
    usageUrl: 'https://portal.nousresearch.com',
    endpoints: ['portal.nousresearch.com']
  },
  {
    id: 'grok-oauth',
    displayName: 'Grok',
    authKinds: ['device_code'],
    quotaSupport: 'hybrid',
    endpoints: ['cli-chat-proxy.grok.com', 'auth.x.ai', 'accounts.x.ai', 'api.x.ai']
  },
  {
    id: 'github-copilot',
    displayName: 'GitHub Copilot',
    authKinds: ['device_code'],
    quotaSupport: 'active',
    usageUrl: 'https://github.com/settings/copilot',
    endpoints: ['github.com', 'api.github.com']
  },
  {
    id: 'deepseek-oauth',
    displayName: 'DeepSeek',
    authKinds: ['pkce'],
    quotaSupport: 'active',
    usageUrl: 'https://platform.deepseek.com/usage',
    endpoints: ['platform.deepseek.com', 'api.deepseek.com']
  },
  {
    id: 'minimax-oauth',
    displayName: 'MiniMax',
    authKinds: ['device_code'],
    quotaSupport: 'active',
    usageUrl: 'https://platform.minimax.io/user-center/payment/token-plan',
    endpoints: ['api.minimaxi.com', 'api.minimax.io'],
    regionFieldLabelKey: 'oauth.form.region',
    regions: [
      { id: 'cn', labelKey: 'oauth.region.minimaxCn', endpoint: 'api.minimaxi.com' },
      { id: 'global', labelKey: 'oauth.region.minimaxGlobal', endpoint: 'api.minimax.io' }
    ]
  },
  // Appended (never prepended): `DEFAULT_OAUTH_PROVIDER_CATALOG[0]` is the
  // default Login-card provider and several gates pin that id to `chatgpt-api`.
  // FatiaoAI is the first-party unified-calling account: no OAuth redirect and
  // no device code, just an email + password form (`email_password`).
  {
    id: 'fatiaoai-oauth',
    displayName: 'FatiaoAI',
    authKinds: ['email_password'],
    quotaSupport: 'active',
    usageUrl: 'https://fatiaoai.com/console',
    endpoints: ['fatiaoai.com']
  },
  // Appended after FatiaoAI so catalog[0] stays `chatgpt-api`.
  {
    id: 'omp-pass',
    displayName: 'OMP Pass',
    authKinds: ['pkce'],
    quotaSupport: 'hybrid',
    usageUrl: 'https://pass.omp.sh',
    endpoints: ['auth.stencil.so', 'cloud.stencil.so']
  }
]

export const SHARING_ELIGIBLE_PROVIDER_IDS = [
  'chatgpt-api',
  'google-antigravity-acp',
  'deepseek-oauth',
  'omp-pass',
  'grok-oauth',
  'kimi-oauth',
  'minimax-oauth',
] as const

export function isSharingEligibleProvider(providerId: string): boolean {
  return (SHARING_ELIGIBLE_PROVIDER_IDS as readonly string[]).includes(providerId)
}

export const FATIAOAI_OAUTH_PROVIDER_ID = 'fatiaoai-oauth'

/**
 * Web locale code `fatiaoai.com` understands. The desktop ships more locales than
 * the marketing site, so anything without an exact web translation falls back to
 * `en` rather than sending a code the site would ignore.
 */
const FATIAO_WEB_LANG_BY_LOCALE: Record<string, string> = {
  'zh-tw': 'zh-TW',
  'zh-hk': 'zh-TW',
  'zh-hant': 'zh-TW',
  zh: 'zh',
  ja: 'ja',
  ko: 'ko',
  es: 'es',
  fr: 'fr',
  de: 'de',
}

export interface FatiaoWebUrlOptions {
  hash?: string
  query?: Record<string, string | undefined>
}

/**
 * Build the public FatiaoAI web URL for an in-app decision point. Pure so the
 * link sites in the OAuth UI share one locale mapping and one origin: a
 * hand-written URL per component is how a stale `?lang=` ships.
 *
 * Backward compatible: the third argument is either a legacy `hash` string or
 * an options object carrying optional `query` pairs (emitted before `lang`, in
 * key order) plus an optional `hash`.
 */
export function buildFatiaoWebUrl(
  path: '/price' | '/docs' | '/console' | '/share',
  locale: string,
  hashOrOptions?: string | FatiaoWebUrlOptions,
): string {
  const code = String(locale ?? '')
    .trim()
    .toLowerCase()
    .replace(/_/g, '-')
  const base = code.split('-')[0]
  const lang = FATIAO_WEB_LANG_BY_LOCALE[code] ?? FATIAO_WEB_LANG_BY_LOCALE[base] ?? 'en'
  const options: FatiaoWebUrlOptions =
    typeof hashOrOptions === 'string' ? { hash: hashOrOptions } : (hashOrOptions ?? {})
  const params = new URLSearchParams()
  if (options.query) {
    for (const [key, value] of Object.entries(options.query)) {
      if (value === undefined || value === null) continue
      const stringValue = String(value)
      if (!key || !stringValue) continue
      if (key.toLowerCase() === 'lang') continue
      params.append(key, stringValue)
    }
  }
  params.append('lang', lang)
  const cleanHash = String(options.hash ?? '').trim().replace(/^#/, '')
  return `https://fatiaoai.com${path}?${params.toString()}${cleanHash ? `#${cleanHash}` : ''}`
}

/** Local process names for the two FatiaoAI quota windows (see `readQuota`). */
export const FATIAO_BALANCE_WINDOW_ID = 'fatiaoai_balance'
export const FATIAO_BONUS_WINDOW_ID = 'fatiaoai_bonus'

export type FatiaoBonusStatus = 'claimable' | 'stage1_granted' | 'unlocked' | 'frozen' | 'ineligible'

export interface FatiaoBalanceView {
  availableUsd: number
  availableDisplay: string
  heldUsd: number
  bonusStatus: FatiaoBonusStatus
  grantedUsd: number
  pendingUsd: number
  frozenUsd: number
  totalUsd: number
  unlockReason: string | null
  ownershipDaysElapsed: number
  ownershipDaysRequired: number
  ownershipDaysRemaining: number
  hasPaidTopup: boolean
  steamLinked: boolean
  steamPermanent: boolean
  hasEmail?: boolean | null
}

const FATIAO_BONUS_STATUSES: readonly FatiaoBonusStatus[] = [
  'claimable',
  'stage1_granted',
  'unlocked',
  'frozen',
  'ineligible',
]

const FATIAO_DEFAULT_TOTAL_USD = 5
const FATIAO_DEFAULT_OWNERSHIP_DAYS = 14

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function firstNumber(source: Record<string, unknown> | null, keys: readonly string[]): number | null {
  if (!source) return null
  for (const key of keys) {
    const value = source[key]
    if (value === null || value === undefined || value === '') continue
    const n = typeof value === 'number' ? value : Number(String(value).replace(/[^0-9.+-]/g, ''))
    if (Number.isFinite(n)) return n
  }
  return null
}

function firstBoolean(source: Record<string, unknown> | null, keys: readonly string[]): boolean | null {
  if (!source) return null
  for (const key of keys) {
    const value = source[key]
    if (value === null || value === undefined) continue
    if (typeof value === 'boolean') return value
    if (typeof value === 'number') return value !== 0
    if (typeof value === 'string') return value === 'true' || value === '1'
  }
  return null
}

function firstString(source: Record<string, unknown> | null, keys: readonly string[]): string | null {
  if (!source) return null
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return null
}

function windowById(windows: readonly QuotaWindowView[] | undefined, id: string): QuotaWindowView | undefined {
  return windows?.find((w) => w.id === id)
}

function parseBonusNote(note: string | undefined): Record<string, unknown> | null {
  if (typeof note !== 'string' || !note.trim()) return null
  try {
    const parsed = JSON.parse(note) as unknown
    const record = asRecord(parsed)
    if (!record) return null
    // Some backends wrap the payload one level deep.
    const nested =
      asRecord(record.bonus) ??
      asRecord(record.fatiaoai_bonus) ??
      asRecord(record.fatiaoaiBonus)
    return nested ?? record
  } catch {
    return null
  }
}

/**
 * Project the `readQuota` wire payload into the FatiaoAI balance/bonus view.
 *
 * The wire contract is deliberately read defensively: the two windows are
 * `fatiaoai_balance` (USD amount + display) and `fatiaoai_bonus` (a JSON
 * `note` plus fallback numeric fields). Anything missing degrades to a safe
 * zero instead of a broken row.
 */
export function extractFatiaoBalanceView(snapshot?: QuotaSnapshotView): FatiaoBalanceView | null {
  const windows = snapshot?.windows
  const balanceWin = windowById(windows, FATIAO_BALANCE_WINDOW_ID)
  if (!balanceWin) return null
  const bonusWin = windowById(windows, FATIAO_BONUS_WINDOW_ID)
  const note = parseBonusNote(bonusWin?.note)

  const fromBalanceDisplay = (balanceWin.display ?? '').replace(/[^0-9.+-]/g, '')
  const availableUsd =
    firstNumber(note, ['availableUsd', 'available_usd', 'available', 'balance']) ??
    (typeof balanceWin.amount === 'number' && Number.isFinite(balanceWin.amount) ? balanceWin.amount : null) ??
    (fromBalanceDisplay ? Number(fromBalanceDisplay) : 0)

  const heldUsd =
    firstNumber(note, ['heldUsd', 'held_usd', 'held']) ??
    (typeof balanceWin.used === 'number' && Number.isFinite(balanceWin.used) ? balanceWin.used : 0)

  const grantedUsd =
    firstNumber(note, ['grantedUsd', 'granted_usd', 'granted', 'stage1Usd', 'stage1_usd']) ??
    firstNumber(bonusWin as unknown as Record<string, unknown>, ['amount']) ??
    0
  const frozenUsd =
    firstNumber(note, ['frozenUsd', 'frozen_usd', 'frozen']) ??
    firstNumber(bonusWin as unknown as Record<string, unknown>, ['used']) ??
    0
  let pendingUsd =
    firstNumber(note, ['pendingUsd', 'pending_usd', 'pending']) ??
    firstNumber(bonusWin as unknown as Record<string, unknown>, ['pool']) ??
    0
  let totalUsd =
    firstNumber(note, ['totalUsd', 'total_usd', 'total', 'fullUsd', 'full_usd']) ??
    firstNumber(bonusWin as unknown as Record<string, unknown>, ['limit']) ??
    0
  if (!Number.isFinite(totalUsd) || totalUsd <= 0) {
    totalUsd = grantedUsd + pendingUsd + frozenUsd
  }
  if (totalUsd > 0 && pendingUsd === 0 && grantedUsd + frozenUsd < totalUsd) {
    pendingUsd = Math.max(0, totalUsd - grantedUsd - frozenUsd)
  }

  const ownershipDaysRequired =
    firstNumber(note, ['ownershipDaysRequired', 'ownership_days_required', 'requiredDays', 'required_days']) ??
    FATIAO_DEFAULT_OWNERSHIP_DAYS
  const ownershipDaysElapsed =
    firstNumber(note, ['ownershipDaysElapsed', 'ownership_days_elapsed', 'elapsedDays', 'elapsed_days']) ?? 0
  const ownershipDaysRemaining =
    firstNumber(note, [
      'ownershipDaysRemaining',
      'ownership_days_remaining',
      'remainingDays',
      'remaining_days',
    ]) ?? Math.max(0, ownershipDaysRequired - ownershipDaysElapsed)

  const hasPaidTopup =
    firstBoolean(note, ['hasPaidTopup', 'has_paid_topup', 'paidTopup', 'paid_topup']) ?? false
  const steamLinked =
    firstBoolean(note, ['steamLinked', 'steam_linked', 'linked']) ?? false
  const steamPermanent =
    firstBoolean(note, ['steamPermanent', 'steam_permanent', 'permanentOwner', 'permanent_owner', 'permanent']) ?? false
  const hasEmail = firstBoolean(note, ['hasEmail', 'has_email', 'emailBound', 'email_bound'])

  const rawStatus = firstString(note, ['bonusStatus', 'bonus_status', 'status', 'stage'])
  let bonusStatus: FatiaoBonusStatus = 'claimable'
  if (rawStatus && (FATIAO_BONUS_STATUSES as readonly string[]).includes(rawStatus)) {
    bonusStatus = rawStatus as FatiaoBonusStatus
  } else if (!steamLinked && !steamPermanent) {
    bonusStatus = 'ineligible'
  } else if (frozenUsd > 0) {
    bonusStatus = 'frozen'
  } else if (pendingUsd > 0 && grantedUsd < totalUsd) {
    bonusStatus = 'stage1_granted'
  } else if (totalUsd > 0 && grantedUsd >= totalUsd) {
    bonusStatus = 'unlocked'
  } else {
    bonusStatus = 'claimable'
  }

  const display = typeof balanceWin.display === 'string' && balanceWin.display.trim()
    ? balanceWin.display.trim()
    : typeof bonusWin?.display === 'string' && bonusWin.display.trim()
      ? bonusWin.display.trim()
      : formatUsdAmount(availableUsd)

  return {
    availableUsd,
    availableDisplay: display,
    heldUsd,
    bonusStatus,
    grantedUsd,
    pendingUsd,
    frozenUsd,
    totalUsd,
    unlockReason: firstString(note, ['unlockReason', 'unlock_reason', 'reason']),
    ownershipDaysElapsed,
    ownershipDaysRequired,
    ownershipDaysRemaining: Math.max(0, ownershipDaysRemaining),
    hasPaidTopup,
    steamLinked,
    steamPermanent,
    hasEmail,
  }
}

export function formatUsdAmount(value: number | string | null | undefined): string {
  const n = typeof value === 'number' ? value : Number(value ?? 0)
  const safe = Number.isFinite(n) ? n : 0
  return `$${safe.toFixed(2)}`
}

export type FatiaoCredValidationError =
  | 'emailInvalid'
  | 'emailMismatch'
  | 'codeRequired'
  | 'passwordTooShort'
  | 'passwordMismatch'
  | 'passwordRequired'
  | 'sendCodeFirst'

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export function validateFatiaoCredentialForm(input: {
  mode: 'steam_bind' | 'steam_link_existing' | 'email_login'
  email: string
  confirmEmail?: string
  password: string
  confirmPassword?: string
  code?: string
  accountExists?: boolean | null
}): FatiaoCredValidationError | null {
  const email = String(input.email ?? '').trim()
  if (!EMAIL_PATTERN.test(email)) return 'emailInvalid'
  if (input.mode === 'email_login') {
    if (String(input.password ?? '').length === 0) return 'passwordRequired'
    return null
  }
  if (input.mode === 'steam_link_existing') {
    if (String(input.code ?? '').trim().length < 4) return 'codeRequired'
    return null
  }
  if (input.accountExists === null) return 'sendCodeFirst'
  if (input.accountExists === true) {
    if (String(input.code ?? '').trim().length < 4) return 'codeRequired'
    return null
  }
  if (String(input.code ?? '').trim().length < 4) return 'codeRequired'
  if (String(input.password ?? '').length < 8) return 'passwordTooShort'
  if (input.password !== input.confirmPassword) return 'passwordMismatch'
  return null
}

/** Error codes the FatiaoAI bind/login endpoint can return (wire spelling). */
export const FATIAO_AUTH_ERROR_CODES = [
  'E_EMAIL_TAKEN',
  'E_EMAIL_ALREADY_BOUND',
  'E_STEAM_OWNERSHIP_REQUIRED',
  'E_STEAM_TICKET_UNAVAILABLE',
  'E_INVALID_CREDENTIALS',
  'E_REGISTRATION_CLOSED',
  'E_TOO_MANY_ATTEMPTS',
  'E_INVALID_CODE',
  'E_CODE_EXPIRED',
  'E_MAIL_DELIVERY_FAILED',
  'E_MAIL_NOT_CONFIGURED',
  'E_STEAM_ALREADY_LINKED',
  'E_IDENTITY_TAKEN',
  'E_NO_STEAM',
  'E_STATE_INVALID',
] as const

export function parseFatiaoAuthErrorCode(raw: string): string | null {
  if (typeof raw !== 'string') return null
  for (const code of FATIAO_AUTH_ERROR_CODES) {
    if (raw.includes(code)) return code
  }
  return null
}

export function loadQuotaDisplayMode(): QuotaDisplayMode {
  try {
    const stored = localStorage.getItem(QUOTA_MODE_STORAGE_KEY)
    if (stored === 'used' || stored === 'left') {
      return stored
    }
  } catch {}
  return 'used'
}

export function saveQuotaDisplayMode(mode: QuotaDisplayMode): void {
  try {
    localStorage.setItem(QUOTA_MODE_STORAGE_KEY, mode)
  } catch {}
}

export function isProviderVisibleInConnectedList(item?: OAuthProviderStatusItem): boolean {
  if (!item) {
    return false
  }
  return item.signedIn === true || item.status === 'connected' || item.status === 'expired' || item.status === 'action_required'
}

export function getProviderRegionConfig(providerId: string): { labelKey: string; options: OAuthRegionOption[]; defaultRegion: string } | null {
  const entry = DEFAULT_OAUTH_PROVIDER_CATALOG.find(e => e.id === providerId)
  if (!entry?.regions || entry.regions.length === 0) {
    return null
  }
  const options: OAuthRegionOption[] = entry.regions.map(r => ({
    id: r.id,
    labelKey: r.labelKey,
    endpoint: r.endpoint,
    requiresEnterpriseDomain: r.requiresEnterpriseDomain
  }))
  const defaultRegion = options[0].id
  return { labelKey: entry.regionFieldLabelKey!, options, defaultRegion }
}

export function buildLoginOptions(providerId: string, region?: string, enterpriseDomain?: string): { region?: string; enterpriseDomain?: string } | undefined {
  if (getProviderRegionConfig(providerId) && region) {
    return { region }
  }
  return undefined
}

export function supportsActiveQuotaRefresh(qs?: string): boolean {
  return qs === 'active' || qs === 'hybrid' || qs === 'available'
}

/**
 * A window that has no numeric used fraction to draw as a ring but carries a
 * live `display` string (wallet balance, credits). Render it as a balance chip
 * instead of letting `computeRingMetrics` fall back to a broken `—` ring.
 */
export function isBalanceOnlyWindow(w: QuotaWindowView): boolean {
  return (
    typeof w.display === 'string' &&
    w.display.trim().length > 0 &&
    (w.used == null || !Number.isFinite(w.used)) &&
    w.status !== 'unlimited'
  )
}

export function computeRingMetrics(w: QuotaWindowView, mode: QuotaDisplayMode): RingMetrics {
  if (w.status === 'unlimited') {
    return { kind: 'unlimited', centerText: '∞', fraction: 1, tone: 'unlimited', ariaValueNow: 100 }
  }
  if (w.status === 'unavailable' || w.used == null || !Number.isFinite(w.used)) {
    return { kind: 'unavailable', centerText: '—', fraction: 0, tone: 'muted', ariaValueNow: 0 }
  }
  let used
  if (typeof w.limit === 'number' && Number.isFinite(w.limit) && w.limit > 0 && w.limit !== 100) {
    used = Math.max(0, Math.min(100, (w.used / w.limit) * 100))
  } else {
    used = Math.max(0, Math.min(100, w.used))
  }
  let tone: 'normal' | 'warn' | 'exhausted' = 'normal'
  if (used >= 100 || w.status === 'rejected') {
    tone = 'exhausted'
  } else if (used >= 80 || w.status === 'warn') {
    tone = 'warn'
  }
  const displayPercent = mode === 'left' ? Math.max(0, 100 - used) : used
  const centerText = displayPercent > 0 && displayPercent < 10 && !Number.isInteger(displayPercent) ? `${displayPercent.toFixed(1)}%` : `${Math.round(displayPercent)}%`
  const fraction = displayPercent / 100
  const ariaValueNow = Math.round(displayPercent)
  return { kind: 'normal', centerText, fraction, tone, ariaValueNow }
}

export function formatResetCountdown(resetsAtIso?: string, nowMs?: number, locale = 'en'): string {
  if (!resetsAtIso) {
    return ''
  }
  const resetTime = new Date(resetsAtIso).getTime()
  if (Number.isNaN(resetTime)) {
    return ''
  }
  const now = nowMs ?? Date.now()
  const diffMs = resetTime - now
  if (diffMs <= 0) {
    return t(locale, 'oauth.quota.resetDone')
  }
  const days = Math.floor(diffMs / (1000 * 60 * 60 * 24))
  const hours = Math.floor((diffMs % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60))
  const mins = Math.floor((diffMs % (1000 * 60 * 60)) / (1000 * 60))
  if (days > 7) {
    // `zh-CN` vs raw `zh` is not the only gap this closes: the shipped packs are
    // `zh-hant` / `ja` / `ko` / …, and `toLocaleDateString('zh-hant')` is a valid
    // lookup only because ICU happens to case-fold. Go through the one mapping.
    const dateLocale = localeToLangTag(locale)
    return t(locale, 'oauth.quota.resetOnDate', { date: new Date(resetTime).toLocaleDateString(dateLocale, { month: 'short', day: 'numeric' }) })
  }
  if (days >= 1) {
    return t(locale, 'oauth.quota.resetInDm', { d: days, h: hours })
  }
  return t(locale, 'oauth.quota.resetInHm', { h: hours, m: mins })
}

// Parse antigravity CLI missing version from error message
// Matches: "agy binary >= 1.5.19 not found in PATH or common locations"
//          "Antigravity binary (agy) not found"
//          "/agy binary\s*(?:>=\s*([\d.]+)\s*)?not found/i"
export function parseAntigravityCliMissingVersion(raw: string): string | null {
  if (typeof raw !== 'string') return null
  // Pattern 1: "agy binary >= X.Y.Z not found..."
  const m1 = raw.match(/agy\s+binary\s+>=\s*([\d.]+)\s+not found/i)
  if (m1?.[1]) return m1[1]
  // Pattern 2: "Antigravity binary (agy) not found" → default 1.5.19
  const m2 = raw.match(/Antigravity\s+binary\s*\(agy\)\s+not found/i)
  if (m2) return '1.5.19'
  return null
}

export function buildRingTooltip(w: QuotaWindowView, mode: QuotaDisplayMode, locale = 'en', nowMs?: number): string {
  const parts: string[] = []
  parts.push(w.name)
  const metrics = computeRingMetrics(w, mode)
  if (metrics.kind === 'unlimited') {
    parts.push(t(locale, 'oauth.quota.tooltipUnlimited'))
    return parts.join(' ')
  }
  if (metrics.kind === 'unavailable') {
    parts.push(t(locale, 'oauth.quota.tooltipUnavailable'))
    return parts.join(' ')
  }
  // Normalize against `limit` exactly like `computeRingMetrics` does: a window
  // reported as `{ used: 500, limit: 1000 }` is 50% used, not 100%.
  const normalizedUsed = typeof w.limit === 'number' && Number.isFinite(w.limit) && w.limit > 0 && w.limit !== 100
    ? ((w.used ?? 0) / w.limit) * 100
    : (w.used ?? 0)
  const clampedUsed = Math.max(0, Math.min(100, normalizedUsed))
  const clampedLeft = Math.max(0, 100 - clampedUsed)
  parts.push(t(locale, 'oauth.quota.tooltipUsed', { pct: `${Math.round(clampedUsed)}%` }))
  parts.push(t(locale, 'oauth.quota.tooltipLeft', { pct: `${Math.round(clampedLeft)}%` }))
  if (w.amount != null && Number.isFinite(w.amount) && w.limit != null && Number.isFinite(w.limit)) {
    parts.push(`${w.amount}/${w.limit}${w.unit ? ' ' + w.unit : ''}`)
  }
  const countdown = formatResetCountdown(w.resetsAt, nowMs, locale)
  if (countdown) {
    parts.push(countdown)
  }
  const pool = w.pool ?? w.poolOrModel ?? w.model
  if (pool) {
    parts.push(t(locale, 'oauth.quota.tooltipPool', { pool }))
  }
  if (w.models && w.models.length > 0) {
    parts.push(t(locale, 'oauth.quota.tooltipModels', { models: w.models.join(', ') }))
  }
  if (w.note) {
    parts.push(w.note)
  }
  return parts.join(' · ')
}
