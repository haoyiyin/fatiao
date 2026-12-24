/**
 * Pure projection helpers for the FatiaoAI Steam top-up modal.
 *
 * The host owns the truth (`steamMicrotxn*` IPC). This module only (a) validates the
 * pack catalog envelope, (b) turns platform-fee basis points into copy, (c) maps a
 * canonical `E_*` code out of a wrapped error message, and (d) maps a UI locale to
 * the ISO 639-1 code `ISteamMicroTxn/InitTxn` expects. No react, no DOM.
 */

export type SteamTopupPackId = 'pack_5' | 'pack_10' | 'pack_20' | 'pack_50'

export interface SteamTopupPackView {
  packId: SteamTopupPackId
  itemId: number
  creditUsd: string
  creditCents: number
  chargeCents: number
  chargeUsd: string
  bonusCents: number
  bonusUsd: string
  totalCreditCents: number
  totalCreditUsd: string
  promoActive: boolean
  promoEndsAt: string | null
  description: string
}

export interface SteamTopupPacksCatalog {
  enabled: boolean
  sandbox: boolean
  platformFeeBps: number
  dailyCapUsd: string
  monthlyCapUsd: string
  packs: SteamTopupPackView[]
}

export type SteamTopupPhase =
  | 'idle'
  | 'loading'
  | 'initiating'
  | 'awaiting_overlay'
  | 'finalizing'
  | 'succeeded'
  | 'cancelled'
  | 'error'

export const STEAM_TOPUP_PACK_IDS: readonly SteamTopupPackId[] = [
  'pack_5',
  'pack_10',
  'pack_20',
  'pack_50',
]

export const STEAM_TOPUP_PHASES: readonly SteamTopupPhase[] = [
  'idle',
  'loading',
  'initiating',
  'awaiting_overlay',
  'finalizing',
  'succeeded',
  'cancelled',
  'error',
]

/** Canonical error codes the host can answer with (wrapped or bare). */
export const STEAM_TOPUP_ERROR_CODES: readonly string[] = [
  'E_STEAM_MICROTXN_DISABLED',
  'E_NO_STEAM',
  'E_STEAM_UNAVAILABLE',
  'E_DAILY_CAP_EXCEEDED',
  'E_MONTHLY_CAP_EXCEEDED',
  'E_ACCOUNT_SUSPENDED',
  'E_OAUTH_EXPIRED',
  'E_TOPUP_TIMEOUT',
  'E_TOPUP_IN_PROGRESS',
  'E_ORDER_NOT_FINALIZABLE',
]

/**
 * Steam's `language` argument is an ISO 639-1 code, not the overlay's own token.
 * `english` / `schinese` / `tchinese` answer `errorcode 3 (Invalid language for
 * app)` from `ISteamMicroTxn/InitTxn/v3`; `en` / `zh` / `ja` succeed.
 */
const STEAM_LANGUAGE_BY_LOCALE: Record<string, string> = {
  en: 'en',
  zh: 'zh',
  ja: 'ja',
  ko: 'ko',
  es: 'es',
  ru: 'ru',
  vi: 'vi',
  ar: 'ar',
}

/**
 * `3000 -> '30%'`, `2550 -> '25.5%'`. Basis points are the wire unit; the copy is
 * the percentage users can check against the Steam Wallet charge.
 */
export function formatFeePercent(platformFeeBps: number): string {
  const bps = typeof platformFeeBps === 'number' && Number.isFinite(platformFeeBps) ? platformFeeBps : 0
  const percent = Math.round((bps / 100) * 100) / 100
  let text: string
  if (Number.isInteger(percent)) {
    text = String(percent)
  } else {
    text = percent.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')
  }
  return `${text}%`
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value.trim().replace(/[^0-9.+-]/g, ''))
    if (Number.isFinite(n)) return n
  }
  return null
}

function toInt(value: unknown): number {
  const n = toFiniteNumber(value)
  return n === null ? 0 : Math.round(n)
}

function toBool(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (normalized === 'true' || normalized === '1') return true
    if (normalized === 'false' || normalized === '0') return false
  }
  return fallback
}

function toText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function formatCents(cents: number): string {
  return `$${(Number.isFinite(cents) ? cents / 100 : 0).toFixed(2)}`
}

function toUsd(value: unknown, cents: number): string {
  const text = toText(value)
  if (text) {
    if (/^\$/.test(text)) return text
    const n = toFiniteNumber(text)
    if (n !== null) return formatCents(Math.round(n * 100))
  }
  return formatCents(cents)
}

function isPackId(value: unknown): value is SteamTopupPackId {
  return typeof value === 'string' && (STEAM_TOPUP_PACK_IDS as readonly string[]).includes(value)
}

function normalizePack(raw: unknown): SteamTopupPackView | null {
  const record = asRecord(raw)
  if (!record) return null
  const packId = record.packId ?? record.pack_id ?? record.id
  if (!isPackId(packId)) return null
  const creditCents = toInt(record.creditCents ?? record.credit_cents)
  const chargeCents = toInt(record.chargeCents ?? record.charge_cents)
  const bonusCents = Math.max(0, toInt(record.bonusCents ?? record.bonus_cents))
  const rawTotal = toInt(record.totalCreditCents ?? record.total_credit_cents)
  const totalCreditCents = rawTotal > 0 ? rawTotal : creditCents + bonusCents
  return {
    packId,
    itemId: toInt(record.itemId ?? record.item_id),
    creditUsd: toUsd(record.creditUsd ?? record.credit_usd, creditCents),
    creditCents,
    chargeCents,
    chargeUsd: toUsd(record.chargeUsd ?? record.charge_usd, chargeCents),
    bonusCents,
    bonusUsd: formatCents(bonusCents),
    totalCreditCents,
    totalCreditUsd: formatCents(totalCreditCents),
    promoActive: toBool(record.promoActive ?? record.promo_active, false),
    promoEndsAt: toText(record.promoEndsAt ?? record.promo_ends_at) || null,
    description: toText(record.description),
  }
}

/**
 * Accept either a bare catalog or the IPC envelope `{ ok: true, value }`.
 * Returns `null` when the shape is unusable (no `packs` array); individual
 * malformed pack rows are dropped rather than breaking the whole grid.
 */
export function normalizePacksCatalog(raw: unknown): SteamTopupPacksCatalog | null {
  const outer = asRecord(raw)
  if (!outer) return null
  const payload = asRecord(outer.value) ?? outer
  const rawPacks = payload.packs
  if (!Array.isArray(rawPacks)) return null
  const packs = rawPacks
    .map(normalizePack)
    .filter((pack): pack is SteamTopupPackView => pack !== null)
    .sort((a, b) => STEAM_TOPUP_PACK_IDS.indexOf(a.packId) - STEAM_TOPUP_PACK_IDS.indexOf(b.packId))
  return {
    enabled: toBool(payload.enabled, false),
    sandbox: toBool(payload.sandbox, false),
    platformFeeBps: toInt(payload.platformFeeBps ?? payload.platform_fee_bps),
    dailyCapUsd: toText(payload.dailyCapUsd ?? payload.daily_cap_usd),
    monthlyCapUsd: toText(payload.monthlyCapUsd ?? payload.monthly_cap_usd),
    packs,
  }
}

/**
 * True only when a pack is grossed up (`chargeCents > creditCents`), i.e. the
 * legacy backend that charges a fee on top of the face value. A 1:1 pack
 * (`chargeCents === creditCents`) must render a single face-value price and no
 * fee subtitle, otherwise the card shows the same amount twice.
 */
export function hasPackFeeMarkup(
  pack: Pick<SteamTopupPackView, 'creditCents' | 'chargeCents'> | null | undefined,
): boolean {
  if (!pack) return false
  const credit = Number.isFinite(pack.creditCents) ? pack.creditCents : 0
  const charge = Number.isFinite(pack.chargeCents) ? pack.chargeCents : 0
  return charge > credit
}

/** True only when the catalog marks the pack as an active promo with a bonus. */
export function hasPackPromoBonus(
  pack: Pick<SteamTopupPackView, 'promoActive' | 'bonusCents'> | null | undefined,
): boolean {
  if (!pack) return false
  return pack.promoActive === true && Number.isFinite(pack.bonusCents) && pack.bonusCents > 0
}

/** First canonical code found in a (possibly wrapped) host message, else `null`. */
export function parseSteamTopupErrorCode(raw: string): string | null {
  if (typeof raw !== 'string' || !raw) return null
  for (const code of STEAM_TOPUP_ERROR_CODES) {
    if (raw.includes(code)) return code
  }
  return null
}

/**
 * UI locale -> ISO 639-1 `language` code for `ISteamMicroTxn/InitTxn/v3`
 * (default `en`). Every Chinese variant collapses to `zh` first, so `zh-Hant`
 * does not accidentally fall through to the English default.
 */
export function steamLanguageFromLocale(locale: string): string {
  const code = String(locale ?? '')
    .trim()
    .toLowerCase()
    .replace(/_/g, '-')
  if (!code) return 'en'
  const exact = STEAM_LANGUAGE_BY_LOCALE[code]
  if (exact) return exact
  const base = code.split('-')[0]
  return STEAM_LANGUAGE_BY_LOCALE[base] ?? 'en'
}
