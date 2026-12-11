import { t } from '../i18n/i18n'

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
  authKinds: readonly ('pkce' | 'device_code' | 'cli_bridge')[]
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
    quotaSupport: 'unavailable',
    usageUrl: 'https://chatgpt.com/settings/usage',
    endpoints: ['chatgpt.com']
  },
  {
    id: 'claude-oauth',
    displayName: 'Claude',
    authKinds: ['pkce', 'cli_bridge'],
    quotaSupport: 'hybrid',
    usageUrl: 'https://claude.ai/settings/usage',
    endpoints: ['claude.ai', 'api.anthropic.com']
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
    quotaSupport: 'unavailable',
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
    quotaSupport: 'unavailable',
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
  }
]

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
    const dateLocale = locale === 'zh' ? 'zh-CN' : locale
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
