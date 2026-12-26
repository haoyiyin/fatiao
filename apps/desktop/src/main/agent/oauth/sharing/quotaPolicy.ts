/**
 * Pure quota-availability policy for desktop model sharing (issue #105).
 *
 * Decides whether a provider has usable quota for sharing, what auto-pause
 * reason applies when it does not, and how upstream rejection bodies map to
 * machine-readable user-facing reasons. No I/O, no timers, no settings access.
 */
import type { QuotaSnapshot, QuotaWindow } from '../types'
import { canonicalModelKey } from './modelMatcher'
import { getActiveDesktopRuntimePolicy } from '../runtimePolicy'

export type SharingAutoPauseReason =
  | 'quota_exhausted'
  | 'insufficient_balance'
  | 'plan_expired'
  | 'account_banned'
  | 'quota_unavailable'

export const SHARING_AUTO_PAUSE_REASONS: readonly SharingAutoPauseReason[] = [
  'quota_exhausted',
  'insufficient_balance',
  'plan_expired',
  'account_banned',
  'quota_unavailable',
]

export type ProviderAutoPauseRecord = {
  reason: SharingAutoPauseReason
  pausedAt: string
  autoResumeAt?: string
  /** Internal background re-check timestamp (issue #109); never exposed as autoResumeAt. */
  nextCheckAt?: string
  autoResumeEligible: boolean
}

/** Default background quota re-check delay when upstream omits a reset timestamp. */
export const NO_RESET_QUOTA_RETRY_MS = 30 * 60 * 1000

/** Hard terminal pause reasons; only these turn the provider switch off. */
export function isHardSharingPauseReason(reason: SharingAutoPauseReason): boolean {
  return (
    reason === 'insufficient_balance' ||
    reason === 'plan_expired' ||
    reason === 'account_banned'
  )
}

/** Recoverable standby reasons that keep the provider switch ON while waiting to re-check. */
export function isStandbySharingPauseReason(reason: SharingAutoPauseReason): boolean {
  return reason === 'quota_exhausted' || reason === 'quota_unavailable'
}

export type SharingQuotaAvailability =
  | { available: true }
  | { available: false; reason: SharingAutoPauseReason; autoResumeEligible: boolean; autoResumeAt?: string }

/** Cap on future reset timestamps; a bogus far-future date must not strand a provider. */
export const MAX_AUTO_RESUME_HORIZON_MS = 60 * 24 * 60 * 60 * 1000

const BALANCE_ELIGIBLE_WINDOW_REASON: SharingAutoPauseReason = 'insufficient_balance'

function windowPool(w: QuotaWindow): string | undefined {
  const pool = typeof w.pool === 'string' ? w.pool.trim() : ''
  return pool ? pool : undefined
}

function windowModels(w: QuotaWindow): string[] {
  return Array.isArray(w.models)
    ? w.models.filter((m): m is string => typeof m === 'string' && m.trim() !== '').map((m) => m.trim())
    : []
}

function isPoolScoped(w: QuotaWindow): boolean {
  return windowPool(w) !== undefined || windowModels(w).length > 0
}

function scopeKeyFor(w: QuotaWindow): string {
  const pool = windowPool(w)
  if (pool !== undefined) return `pool:${pool.toLowerCase()}`
  const models = windowModels(w).map((m) => canonicalModelKey(m)).sort()
  return `models:${models.join(',')}`
}

function isBalanceOnlyWindow(w: QuotaWindow): boolean {
  return (
    typeof w.amount === 'number' &&
    Number.isFinite(w.amount) &&
    w.used === undefined &&
    w.status !== 'unlimited'
  )
}

function usedRawOf(w: QuotaWindow): number {
  if (typeof w.used === 'number') return w.used
  if (w.used === undefined || w.used === null) return NaN
  return Number(w.used)
}

function limitRawOf(w: QuotaWindow): number {
  if (typeof w.limit === 'number') return w.limit
  if (w.limit === undefined || w.limit === null) return NaN
  return Number(w.limit)
}

function usedPctOf(w: QuotaWindow): number {
  const usedRaw = usedRawOf(w)
  const limitRaw = limitRawOf(w)
  if (!Number.isFinite(usedRaw)) return NaN
  return Number.isFinite(limitRaw) && limitRaw > 0 && limitRaw !== 100
    ? (usedRaw / limitRaw) * 100
    : usedRaw
}

function normalizeExhaustedThresholdPct(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(n)) return 95
  return Math.min(100, Math.max(1, n))
}

function activeExhaustedThresholdPct(): number {
  try {
    return normalizeExhaustedThresholdPct(getActiveDesktopRuntimePolicy().sharing.quotaExhaustedThresholdPct)
  } catch {
    return 95
  }
}

function isExhaustedWindow(w: QuotaWindow, usedPct: number, thresholdPct: number): boolean {
  if (w.status === 'unlimited') return false
  return (Number.isFinite(usedPct) && usedPct >= thresholdPct) || w.status === 'rejected'
}

function validResetMs(w: QuotaWindow, nowMs: number): number | undefined {
  const raw = typeof w.resetsAt === 'string' ? w.resetsAt : undefined
  if (!raw) return undefined
  const resetMs = Date.parse(raw)
  if (!Number.isFinite(resetMs)) return undefined
  if (resetMs <= nowMs) return undefined
  if (resetMs - nowMs > MAX_AUTO_RESUME_HORIZON_MS) return undefined
  return resetMs
}

export function evaluateSharingQuotaAvailability(
  providerId: string,
  snapshot: QuotaSnapshot | null | undefined,
  nowMs = Date.now(),
  exhaustedThresholdPct?: number,
): SharingQuotaAvailability {
  void providerId
  const thresholdPct = exhaustedThresholdPct === undefined
    ? activeExhaustedThresholdPct()
    : normalizeExhaustedThresholdPct(exhaustedThresholdPct)
  if (!snapshot) {
    return { available: false, reason: 'quota_unavailable', autoResumeEligible: false }
  }
  if (snapshot.status === 'expired') {
    return { available: false, reason: 'plan_expired', autoResumeEligible: false }
  }
  const nonAside = (snapshot.windows ?? []).filter((w): w is QuotaWindow => !!w && w.aside !== true)
  if (nonAside.length === 0) {
    return { available: false, reason: 'quota_unavailable', autoResumeEligible: false }
  }

  // 1) Provider-wide wallet/balance windows. A positive balance passes; a
  //    zero/negative balance blocks even when other metered windows exist.
  const providerWideBalance = nonAside.filter((w) => isBalanceOnlyWindow(w) && !isPoolScoped(w))
  if (providerWideBalance.length > 0) {
    const hasBalance = providerWideBalance.some((w) => (w.amount as number) > 0)
    if (!hasBalance) {
      return { available: false, reason: BALANCE_ELIGIBLE_WINDOW_REASON, autoResumeEligible: false }
    }
  }

  const metered = nonAside.filter((w) => !isBalanceOnlyWindow(w))

  // 2) Provider-wide metered subscription windows. Check these before failing
  //    on snapshot.status === 'error' because some adapters (grok, omp 429)
  //    report an error status alongside real rejected windows.
  const providerWideMetered = metered.filter((w) => !isPoolScoped(w))
  const providerWideExhausted = providerWideMetered
    .map((w) => ({ w, usedPct: usedPctOf(w) }))
    .filter(({ w, usedPct }) => isExhaustedWindow(w, usedPct, thresholdPct))
  if (providerWideExhausted.length > 0) {
    const resetValues = providerWideExhausted.map(({ w }) => validResetMs(w, nowMs))
    const allHaveValidReset = resetValues.every((v): v is number => v !== undefined)
    if (allHaveValidReset) {
      const autoResumeAt = new Date(Math.max(...resetValues)).toISOString()
      return { available: false, reason: 'quota_exhausted', autoResumeEligible: true, autoResumeAt }
    }
    return { available: false, reason: 'quota_exhausted', autoResumeEligible: false }
  }

  // A provider-wide window that reports `unavailable` with no measurable
  // percentage means there is no usable subscription signal at all.
  const hasProviderWideUnavailable = providerWideMetered.some(
    (w) => w.status === 'unavailable' && !Number.isFinite(usedPctOf(w)),
  )
  if (hasProviderWideUnavailable) {
    return { available: false, reason: 'quota_unavailable', autoResumeEligible: false }
  }

  // 3) Pool/model-scoped windows. Multi-pool isolation: any healthy pool keeps
  //    the provider usable; all pools exhausted waits for the earliest pool
  //    reset (because any pool becoming available restores the provider).
  const poolScopedMetered = metered.filter((w) => isPoolScoped(w))
  if (poolScopedMetered.length > 0) {
    type PoolGroup = { windows: QuotaWindow[]; exhausted: boolean }
    const groups = new Map<string, PoolGroup>()
    for (const w of poolScopedMetered) {
      const key = scopeKeyFor(w)
      let group = groups.get(key)
      if (!group) {
        group = { windows: [], exhausted: false }
        groups.set(key, group)
      }
      group.windows.push(w)
      if (isExhaustedWindow(w, usedPctOf(w), thresholdPct)) group.exhausted = true
    }
    const allExhausted = groups.size > 0 && [...groups.values()].every((g) => g.exhausted)
    if (allExhausted) {
      const poolResetTimes: number[] = []
      for (const group of groups.values()) {
        const exhaustedWindows = group.windows.filter((w) => isExhaustedWindow(w, usedPctOf(w), thresholdPct))
        const resetValues = exhaustedWindows.map((w) => validResetMs(w, nowMs))
        if (resetValues.length > 0 && resetValues.every((v): v is number => v !== undefined)) {
          poolResetTimes.push(Math.max(...resetValues))
        }
      }
      if (poolResetTimes.length > 0) {
        const autoResumeAt = new Date(Math.min(...poolResetTimes)).toISOString()
        return { available: false, reason: 'quota_exhausted', autoResumeEligible: true, autoResumeAt }
      }
      return { available: false, reason: 'quota_exhausted', autoResumeEligible: false }
    }
  }

  // 4) No blocking window matched. Error/unavailable/stale snapshots fail
  //    closed as quota_unavailable; healthy snapshots are available.
  if (snapshot.status === 'error' || snapshot.status === 'unavailable' || snapshot.stale === true) {
    return { available: false, reason: 'quota_unavailable', autoResumeEligible: false }
  }

  return { available: true }
}

const ACCOUNT_BANNED_RE =
  /account_banned|account_suspended|account_deactivated|account_disabled|user_suspended|organization_disabled|account\s+(?:has\s+been\s+)?(?:banned|suspended|deactivated|disabled|terminated|locked|blocked)|(?:banned|suspended|deactivated|terminated)\s+account/i
const INSUFFICIENT_BALANCE_RE =
  /insufficient_balance|insufficient\s+balance|balance\s+is\s+(?:insufficient|empty|zero|too\s+low)|out\s+of\s+(?:credits|balance)|credit\s+balance\s+is\s+too\s+low|payment\s+required|billing_hard_limit_reached|arrears/i
const PLAN_EXPIRED_RE =
  /subscription\s+(?:has\s+)?expired|plan\s+(?:has\s+)?expired|membership\s+(?:has\s+)?expired|no\s+active\s+(?:subscription|plan)|subscription_expired|plan_expired|entitlement.*expired/i
const QUOTA_EXHAUSTED_RE =
  /insufficient_quota|quota\s+(?:exceeded|exhausted|depleted)|usage\s+limit\s+reached|rate_limit_exceeded.*quota|monthly\s+limit\s+reached|weekly\s+limit\s+reached/i

export function classifyUpstreamRejectionBody(
  status: number,
  bodyText: string,
): 'account_banned' | 'insufficient_balance' | 'plan_expired' | 'quota_exhausted' | null {
  const body = typeof bodyText === 'string' ? bodyText : ''
  const banStatus = status === 400 || status === 401 || status === 403 || status === 429
  if (banStatus && ACCOUNT_BANNED_RE.test(body)) return 'account_banned'

  const balanceStatus = status === 400 || status === 402 || status === 403 || status === 429
  if (status === 402 || (balanceStatus && INSUFFICIENT_BALANCE_RE.test(body))) return 'insufficient_balance'

  const planStatus = status === 400 || status === 401 || status === 403 || status === 429
  if (planStatus && PLAN_EXPIRED_RE.test(body)) return 'plan_expired'

  const quotaStatus = status === 400 || status === 403 || status === 429
  if (quotaStatus && QUOTA_EXHAUSTED_RE.test(body)) return 'quota_exhausted'

  return null
}

export function sharingErrorPrefixForReason(reason: SharingAutoPauseReason): string {
  switch (reason) {
    case 'quota_exhausted':
      return 'E_SHARING_QUOTA_EXHAUSTED'
    case 'insufficient_balance':
      return 'E_SHARING_INSUFFICIENT_BALANCE'
    case 'plan_expired':
      return 'E_SHARING_PLAN_EXPIRED'
    case 'account_banned':
      return 'E_SHARING_ACCOUNT_BANNED'
    case 'quota_unavailable':
      return 'E_SHARING_QUOTA_UNAVAILABLE'
  }
}

export function sharingAutoPauseReasonMessage(reason: SharingAutoPauseReason): string {
  switch (reason) {
    case 'quota_exhausted':
      return 'provider quota exhausted'
    case 'insufficient_balance':
      return 'provider balance is insufficient'
    case 'plan_expired':
      return 'provider plan has expired'
    case 'account_banned':
      return 'provider account is banned or suspended'
    case 'quota_unavailable':
      return 'provider quota is unavailable'
  }
}
