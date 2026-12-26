/**
 * FatiaoAI model-sharing earnings modal (withdraw to BSC / transfer to balance).
 *
 * Controlled antd `<Modal>` modelled on `FatiaoTopupModal`: antd owns Escape
 * and backdrop dismissal, so this file registers NO `document` keydown
 * listener. All host calls are defensively guarded — the `modelAuthSharing*`
 * preload family ships in a parallel lane, so an older preload simply makes
 * every action a no-op error instead of a crash.
 *
 * The transfer leg is irreversible by design: the submit stays disabled until
 * the user checks the explicit confirmation box AND enters an amount that is
 * > 0 and ≤ the available sharing earnings.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Modal } from 'antd'
import { t } from '../i18n/i18n'
import { buildFatiaoWebUrl, isSharingEligibleProvider } from './quotaRingModel'
import {
  GIFT_CARD_FACES,
  GIFT_CARD_HEIGHT,
  GIFT_CARD_WIDTH,
  buildGiftCardRedeemUrl,
  buildGiftCardShareText,
  ensureGiftCardLogoReady,
  giftCardFaceGradient,
  giftCardFileName,
  renderGiftCardCanvas,
} from './giftCardCanvas'

declare global {
  interface FatiaoSharingProviderItem {
    maxConcurrencyLimit?: number
    maxRpmLimit?: number
  }
}

export interface FatiaoSharingModalProps {
  open: boolean
  locale: string
  status: FatiaoSharingStatusSnapshot | null
  onClose: () => void
  onStatusUpdated: (status: FatiaoSharingStatusSnapshot) => void
  onBalanceChanged: () => void
}

export interface FatiaoSharingGiftCardPreview {
  id?: string
  code: string
  amountText: string
  note?: string
}

export type SharingDisplayStateView = 'on' | 'paused'
export type SharingProviderDisplayStateView = 'on' | 'paused' | 'cooling_down' | 'downgraded'

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function readText(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text ? text : null
}

function usdText(value: unknown): string {
  const text = readText(value)
  if (!text) return '0.00'
  return text.replace(/^\$/, '')
}

function readNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

function normalizeDisplayState(value: unknown, fallbackEnabled: boolean): SharingDisplayStateView {
  if (value === 'on') return 'on'
  if (value === 'paused') return 'paused'
  return fallbackEnabled ? 'on' : 'paused'
}

export function normalizeProviderDisplayState(
  value: unknown,
  fallbackEnabled: boolean,
): SharingProviderDisplayStateView {
  if (value === 'on' || value === 'paused' || value === 'cooling_down' || value === 'downgraded') {
    return value
  }
  return fallbackEnabled ? 'on' : 'paused'
}

function snapshotRecord(rec: Record<string, unknown> | null): Record<string, unknown> | null {
  return rec && typeof rec.enabled === 'boolean' ? rec : null
}

export function defaultSharingLimitsForProvider(providerId?: string): { maxConcurrency: number; maxRpm: number } {
  if (providerId === 'deepseek-oauth') return { maxConcurrency: 500, maxRpm: 2000 }
  return providerId === 'google-antigravity-acp'
    ? { maxConcurrency: 5, maxRpm: 30 }
    : { maxConcurrency: 3, maxRpm: 20 }
}

export interface SharingLimitBounds {
  minConcurrency: number
  maxConcurrency: number
  minRpm: number
  maxRpm: number
}

export function defaultSharingLimitBoundsForProvider(providerId?: string): SharingLimitBounds {
  return providerId === 'deepseek-oauth'
    ? { minConcurrency: 1, maxConcurrency: 500, minRpm: 1, maxRpm: 2000 }
    : { minConcurrency: 1, maxConcurrency: 16, minRpm: 1, maxRpm: 120 }
}

export function sharingLimitBoundsForProvider(
  providerId: string | undefined,
  status: FatiaoSharingStatusSnapshot | null | undefined,
): SharingLimitBounds {
  const fallback = defaultSharingLimitBoundsForProvider(providerId)
  const item = providerId ? status?.providers?.find((p) => p.providerId === providerId) : undefined
  const maxConcurrency = readLimitNumber(item?.maxConcurrencyLimit, fallback.maxConcurrency)
  const maxRpm = readLimitNumber(item?.maxRpmLimit, fallback.maxRpm)
  return {
    minConcurrency: fallback.minConcurrency,
    maxConcurrency,
    minRpm: fallback.minRpm,
    maxRpm,
  }
}

function readLimitNumber(value: unknown, fallback: number): number {
  const parsed =
    typeof value === 'number' && Number.isFinite(value)
      ? value
      : typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))
        ? Number(value)
        : NaN
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

export function normalizeChatgptDowngrade(raw: unknown): ChatgptDowngradeStatus | undefined {
  const rec = asRecord(raw)
  if (!rec) return undefined
  const out: ChatgptDowngradeStatus = { downgraded: rec.downgraded === true }
  const requestedModel = readText(rec.requestedModel)
  if (requestedModel) out.requestedModel = requestedModel
  const actualModel = readText(rec.actualModel)
  if (actualModel) out.actualModel = actualModel
  const reason = readText(rec.reason)
  if (reason) out.reason = reason
  const detectedAt = readText(rec.detectedAt)
  if (detectedAt) out.detectedAt = detectedAt
  if (rec.source === 'passive' || rec.source === 'probe') out.source = rec.source
  const lastProbeAt = readText(rec.lastProbeAt)
  if (lastProbeAt) out.lastProbeAt = lastProbeAt
  const lastAutoProbeAt = readText(rec.lastAutoProbeAt)
  if (lastAutoProbeAt) out.lastAutoProbeAt = lastAutoProbeAt
  const probeCooldownUntil = readText(rec.probeCooldownUntil)
  if (probeCooldownUntil) out.probeCooldownUntil = probeCooldownUntil
  return out
}

function readOptionalNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

export function normalizeVersionGate(raw: unknown): FatiaoDesktopVersionGateStatus | undefined {
  const outer = asRecord(raw)
  if (!outer) return undefined
  const valueRec = asRecord(outer.value)
  const rec =
    valueRec && (typeof valueRec.status === 'string' || typeof valueRec.currentVersion === 'string')
      ? valueRec
      : outer
  const status = rec.status
  if (status !== 'ok' && status !== 'update_available' && status !== 'blocked') return undefined
  const gate: FatiaoDesktopVersionGateStatus = {
    status,
    currentVersion: readText(rec.currentVersion ?? rec.current_version) ?? '',
  }
  const recommendedVersion = readText(rec.recommendedVersion ?? rec.recommended_version)
  if (recommendedVersion) gate.recommendedVersion = recommendedVersion
  const minSharingVersion = readText(rec.minSharingVersion ?? rec.min_sharing_version)
  if (minSharingVersion) gate.minSharingVersion = minSharingVersion
  const noticeZh = readText(rec.noticeZh ?? rec.notice_zh)
  if (noticeZh) gate.noticeZh = noticeZh
  const noticeEn = readText(rec.noticeEn ?? rec.notice_en)
  if (noticeEn) gate.noticeEn = noticeEn
  return gate
}

export interface NormalizedRuntimePolicyStatus {
  policyVersion?: number
  versionGate?: FatiaoDesktopVersionGateStatus
}

/**
 * Normalize `modelAuthGetRuntimePolicyStatus` responses. The IPC channel may
 * return `{ ok: true, value: DesktopRuntimePolicyStatus }`, a bare status
 * object, or an error result; never throw on malformed payloads.
 */
export function normalizeRuntimePolicyStatus(raw: unknown): NormalizedRuntimePolicyStatus | null {
  const outer = asRecord(raw)
  if (!outer || outer.ok === false) return null
  const valueRec = asRecord(outer.value)
  const inner = valueRec ?? outer
  let versionGate = normalizeVersionGate(inner.versionGate ?? inner.gate)
  if (!versionGate && typeof inner.status === 'string') versionGate = normalizeVersionGate(inner)
  const policyVersion = readOptionalNumber(inner.policyVersion ?? inner.policy_version)
  if (!versionGate && policyVersion === undefined) return null
  return {
    ...(policyVersion !== undefined ? { policyVersion } : {}),
    ...(versionGate ? { versionGate } : {}),
  }
}

export function pickVersionGateNotice(
  gate: FatiaoDesktopVersionGateStatus | null | undefined,
  locale: string,
): string | null {
  if (!gate) return null
  const noticeZh = readText(gate.noticeZh)
  const noticeEn = readText(gate.noticeEn)
  const isZh = String(locale ?? '').toLowerCase().startsWith('zh')
  return (isZh ? noticeZh || noticeEn : noticeEn || noticeZh) ?? null
}

function normalizeGiftCardStatus(value: unknown, redeemedAt: string | null, voidedAt: string | null): FatiaoSharingGiftCardStatus {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (text === 'active' || text === 'redeemed' || text === 'voided') return text
  if (voidedAt) return 'voided'
  if (redeemedAt) return 'redeemed'
  return 'active'
}

export function normalizeGiftCardItem(raw: unknown): FatiaoSharingGiftCardItem | null {
  const rec = asRecord(raw)
  if (!rec) return null
  const id = readText(rec.id)
  if (!id) return null
  const createdAt = readText(rec.createdAt ?? rec.created_at) ?? ''
  const redeemedAt = readText(rec.redeemedAt ?? rec.redeemed_at)
  const voidedAt = readText(rec.voidedAt ?? rec.voided_at)
  const status = normalizeGiftCardStatus(rec.status, redeemedAt, voidedAt)
  const code = status === 'active' ? readText(rec.code) : null
  return {
    id,
    code,
    codePrefix: readText(rec.codePrefix ?? rec.code_prefix) ?? '',
    amountUnits: readText(rec.amountUnits ?? rec.amount_units) ?? '',
    amountUsd: usdText(rec.amountUsd ?? rec.amount_usd),
    status,
    note: readText(rec.note),
    createdAt,
    redeemedAt,
    voidedAt,
  }
}

function normalizeGiftCards(raw: unknown): FatiaoSharingGiftCardItem[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((entry) => {
    const item = normalizeGiftCardItem(entry)
    return item ? [item] : []
  })
}

/**
 * The host may wrap a snapshot in `{ ok, value: { status, ... } }` (action
 * responses), `{ ok, value }` / `{ ok, status }`, or send it bare. Requiring
 * `enabled` to be a boolean keeps action results that only carry `transfer` or
 * `payout` from being mistaken for a full status snapshot.
 */
export function normalizeSharingSnapshot(raw: unknown): FatiaoSharingStatusSnapshot | null {
  const outer = asRecord(raw)
  if (!outer) return null
  const valueRec = asRecord(outer.value)
  const inner =
    snapshotRecord(asRecord(valueRec?.status)) ??
    snapshotRecord(valueRec) ??
    snapshotRecord(asRecord(outer.status)) ??
    snapshotRecord(asRecord(outer.sharing)) ??
    snapshotRecord(outer)
  if (!inner) return null

  const providersRaw = Array.isArray(inner.providers) ? inner.providers : []
  const providers: FatiaoSharingProviderItem[] = []
  for (const entry of providersRaw) {
    const rec = asRecord(entry)
    if (!rec) continue
    const providerId = readText(rec.providerId ?? rec.id)
    if (!providerId) continue
    const paused = rec.paused === true
    const defaults = defaultSharingLimitsForProvider(providerId)
    const limitBounds = defaultSharingLimitBoundsForProvider(providerId)
    const matchedModels = Array.isArray(rec.matchedModels)
      ? rec.matchedModels.map((model) => readText(model)).filter((model): model is string => model !== null)
      : []
    const provider: FatiaoSharingProviderItem = {
      providerId,
      displayName: readText(rec.displayName) ?? providerId,
      signedIn: rec.signedIn === true,
      state: normalizeProviderDisplayState(rec.state, !paused),
      paused,
      matchedModelCount: readNumber(rec.matchedModelCount ?? matchedModels.length),
      matchedModels,
      maxConcurrency: readLimitNumber(rec.maxConcurrency, defaults.maxConcurrency),
      maxRpm: readLimitNumber(rec.maxRpm, defaults.maxRpm),
      maxConcurrencyLimit: readLimitNumber(
        rec.maxConcurrencyLimit ?? rec.max_concurrency_limit,
        limitBounds.maxConcurrency,
      ),
      maxRpmLimit: readLimitNumber(rec.maxRpmLimit ?? rec.max_rpm_limit, limitBounds.maxRpm),
    }
    if (Array.isArray(rec.availableModels)) {
      const availableModels: FatiaoSharingAvailableModelItem[] = []
      for (const modelEntry of rec.availableModels) {
        const modelRec = asRecord(modelEntry)
        if (!modelRec) continue
        const id = readText(modelRec.id)
        if (!id) continue
        const displayName = readText(modelRec.displayName)
        const model: FatiaoSharingAvailableModelItem = {
          id,
          ...(displayName ? { displayName } : {}),
          enabled: modelRec.enabled !== false,
          ...(modelRec.coolingDown === true ? { coolingDown: true } : {}),
        }
        availableModels.push(model)
      }
      provider.availableModels = availableModels
    }
    if (Array.isArray(rec.excludedModels)) {
      const excludedModels = rec.excludedModels
        .map((model) => readText(model))
        .filter((model): model is string => model !== null)
      provider.excludedModels = excludedModels
    }
    const autoPauseReason = readText(rec.autoPauseReason)
    if (autoPauseReason) provider.autoPauseReason = autoPauseReason
    const autoResumeAt = readText(rec.autoResumeAt)
    if (autoResumeAt) provider.autoResumeAt = autoResumeAt
    const downgrade = normalizeChatgptDowngrade(rec.downgrade)
    if (downgrade) provider.downgrade = downgrade
    if (rec.policyDisabled === true) provider.policyDisabled = true
    providers.push(provider)
  }

  const earningsRaw = inner.earnings == null ? null : asRecord(inner.earnings)
  const earnings: FatiaoSharingEarningsSummary | null = earningsRaw
    ? {
        settledUsd: usdText(earningsRaw.settledUsd),
        committedUsd: usdText(earningsRaw.committedUsd),
        availableUsd: usdText(earningsRaw.availableUsd),
        availableUnits: readText(earningsRaw.availableUnits) ?? '',
        minPayoutUnits: readText(earningsRaw.minPayoutUnits) ?? '',
        minPayoutUsd: usdText(earningsRaw.minPayoutUsd),
        bscPayoutsEnabled: earningsRaw.bscPayoutsEnabled === true,
        shareBps: readNumber(earningsRaw.shareBps),
      }
    : null
  if (earnings && earningsRaw) {
    const minGiftCardUnits = readText(earningsRaw.minGiftCardUnits ?? earningsRaw.min_gift_card_units)
    if (minGiftCardUnits) earnings.minGiftCardUnits = minGiftCardUnits
    const minGiftCardUsdRaw = earningsRaw.minGiftCardUsd ?? earningsRaw.min_gift_card_usd
    if (readText(minGiftCardUsdRaw) !== null) earnings.minGiftCardUsd = usdText(minGiftCardUsdRaw)
    const maxActiveGiftCards = readOptionalNumber(earningsRaw.maxActiveGiftCards ?? earningsRaw.max_active_gift_cards)
    if (maxActiveGiftCards !== undefined) earnings.maxActiveGiftCards = maxActiveGiftCards
    const activeGiftCardCount = readOptionalNumber(earningsRaw.activeGiftCardCount ?? earningsRaw.active_gift_card_count)
    if (activeGiftCardCount !== undefined) earnings.activeGiftCardCount = activeGiftCardCount
  }

  const payoutsRaw = Array.isArray(inner.payouts) ? inner.payouts : []
  const transfersRaw = Array.isArray(inner.transfers) ? inner.transfers : []
  const enabled = inner.enabled === true
  const chatgptDowngrade = normalizeChatgptDowngrade(inner.chatgptDowngrade ?? outer.chatgptDowngrade)
  const boundEmail = readText(inner.boundEmail ?? inner.bound_email) ?? null
  const emailBound = inner.emailBound === true || inner.email_bound === true || Boolean(boundEmail)
  const snapshot: FatiaoSharingStatusSnapshot = {
    fatiaoSignedIn: inner.fatiaoSignedIn === true,
    desktopSharingEnabled: inner.desktopSharingEnabled === true,
    enabled,
    state: normalizeDisplayState(inner.state, enabled),
    providers,
    earnings,
    payoutAddress: readText(inner.payoutAddress ?? inner.payout_address) ?? null,
    payoutAddressUpdatedAt:
      readText(inner.payoutAddressUpdatedAt ?? inner.payout_address_updated_at) ?? null,
    boundEmail,
    emailBound,
    payouts: payoutsRaw.flatMap((entry) => {
      const rec = asRecord(entry)
      if (!rec) return []
      return [{
        id: readText(rec.id) ?? '',
        status: readText(rec.status) ?? '',
        asset: readText(rec.asset) ?? '',
        chain: readText(rec.chain) ?? '',
        destinationAddress: readText(rec.destinationAddress) ?? '',
        grossUsd: usdText(rec.grossUsd),
        netUsd: readText(rec.netUsd) ?? '',
        txHash: readText(rec.txHash),
        failureReason: readText(rec.failureReason),
        createdAt: readText(rec.createdAt) ?? '',
        completedAt: readText(rec.completedAt),
      }]
    }),
    transfers: transfersRaw.flatMap((entry) => {
      const rec = asRecord(entry)
      if (!rec) return []
      return [{
        id: readText(rec.id) ?? '',
        amountUnits: readText(rec.amountUnits) ?? '',
        amountUsd: readText(rec.amountUsd) ?? '',
        createdAt: readText(rec.createdAt) ?? '',
      }]
    }),
    error: readText(inner.error) ?? readText(outer.error) ?? undefined,
  }
  const giftCardsRaw = inner.giftCards ?? inner.gift_cards ?? outer.giftCards ?? outer.gift_cards
  if (Array.isArray(giftCardsRaw)) snapshot.giftCards = normalizeGiftCards(giftCardsRaw)
  if (chatgptDowngrade) snapshot.chatgptDowngrade = chatgptDowngrade
  const versionGate = normalizeVersionGate(inner.versionGate ?? inner.version_gate)
  if (versionGate) snapshot.versionGate = versionGate
  const policyVersion = readOptionalNumber(inner.policyVersion ?? inner.policy_version)
  if (policyVersion !== undefined) snapshot.policyVersion = policyVersion
  return snapshot
}

function extractCreatedGiftCard(raw: unknown): FatiaoSharingGiftCardItem | null {
  const outer = asRecord(raw)
  const value = asRecord(outer?.value) ?? outer
  const candidates: unknown[] = [
    value?.giftCard,
    value?.gift_card,
    value?.item,
    outer?.giftCard,
    outer?.gift_card,
    value,
  ]
  for (const candidate of candidates) {
    const item = normalizeGiftCardItem(candidate)
    if (item && item.status === 'active' && item.code) return item
  }
  const snapshot = normalizeSharingSnapshot(raw)
  const cards = snapshot?.giftCards ?? []
  for (let i = cards.length - 1; i >= 0; i--) {
    const item = cards[i]
    if (item.status === 'active' && item.code) return item
  }
  return null
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    const clipboard = (globalThis as {
      navigator?: { clipboard?: { writeText?: (value: string) => Promise<void> } }
    }).navigator?.clipboard
    if (typeof clipboard?.writeText === 'function') {
      await clipboard.writeText(text)
      return true
    }
  } catch {
    /* clipboard unavailable or denied */
  }
  return false
}

function createRenderCanvas(preferred?: HTMLCanvasElement | null): HTMLCanvasElement | null {
  if (preferred && typeof preferred.getContext === 'function') return preferred
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    try {
      const created = document.createElement('canvas')
      if (created && typeof created.getContext === 'function') return created
    } catch {
      /* no DOM canvas available */
    }
  }
  return null
}

function readCanvasPngDataUrl(canvas: HTMLCanvasElement): string {
  try {
    if (typeof canvas.toDataURL === 'function') return canvas.toDataURL('image/png')
  } catch {
    /* canvas tainted or unavailable */
  }
  return ''
}

function triggerAnchorDownload(dataUrl: string, fileName: string): boolean {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') return false
  try {
    const anchor = document.createElement('a')
    if (!anchor) return false
    anchor.href = dataUrl
    anchor.download = fileName
    anchor.rel = 'noopener'
    if (typeof anchor.click === 'function') {
      anchor.click()
      return true
    }
  } catch {
    /* download unavailable */
  }
  return false
}

function dataUrlToBlob(dataUrl: string): Blob | null {
  if (typeof Blob !== 'function') return null
  const comma = dataUrl.indexOf(',')
  if (comma < 0) return null
  const header = dataUrl.slice(0, comma)
  const body = dataUrl.slice(comma + 1)
  const mime = /^data:([^;]+)/.exec(header)?.[1] || 'image/png'
  try {
    if (typeof atob !== 'function') return null
    const binary = atob(body)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return new Blob([bytes], { type: mime })
  } catch {
    return null
  }
}

interface ShareCapableNavigator {
  share?: (data: Record<string, unknown>) => Promise<void>
  canShare?: (data: Record<string, unknown>) => boolean
  clipboard?: {
    write?: (items: unknown[]) => Promise<void>
    writeText?: (text: string) => Promise<void>
  }
}

async function shareOrCopyGiftCardImage(
  dataUrl: string,
  fileName: string,
  shareText: string,
): Promise<'image' | 'text' | null> {
  const nav = (globalThis as { navigator?: ShareCapableNavigator }).navigator
  const blob = dataUrlToBlob(dataUrl)
  if (nav && typeof nav.share === 'function') {
    try {
      const shareData: Record<string, unknown> = { title: 'Fatiao AI', text: shareText }
      if (blob && typeof File === 'function') {
        const file = new File([blob], fileName, { type: 'image/png' })
        const canShare = typeof nav.canShare === 'function' ? nav.canShare({ files: [file] }) : true
        if (canShare) shareData.files = [file]
      }
      await nav.share(shareData)
      return 'image'
    } catch {
      /* user dismissed share or share failed — fall through */
    }
  }
  if (blob && nav?.clipboard && typeof nav.clipboard.write === 'function') {
    const ClipboardItemCtor = (globalThis as {
      ClipboardItem?: new (items: Record<string, Blob>) => unknown
    }).ClipboardItem
    if (typeof ClipboardItemCtor === 'function') {
      try {
        await nav.clipboard.write([new ClipboardItemCtor({ 'image/png': blob })])
        return 'image'
      } catch {
        /* clipboard image write denied — fall through */
      }
    }
  }
  if (await copyTextToClipboard(shareText)) return 'text'
  return null
}

/** Two-state derivation shared with the section's provider rows. */
export function sharingMasterState(status: FatiaoSharingStatusSnapshot | null): SharingDisplayStateView {
  if (!status) return 'paused'
  return normalizeDisplayState(status.state, status.enabled)
}

export function sharingProviderState(
  status: FatiaoSharingStatusSnapshot | null,
  providerId: string,
): SharingProviderDisplayStateView {
  if (!isSharingEligibleProvider(providerId)) return 'paused'
  if (!status || !status.enabled) return 'paused'
  const item = status.providers.find((p) => p.providerId === providerId)
  if (item?.paused === true) return 'paused'
  if (
    providerId === 'chatgpt-api' &&
    (item?.downgrade?.downgraded === true || status.chatgptDowngrade?.downgraded === true)
  ) {
    return 'downgraded'
  }
  if (!item) return normalizeProviderDisplayState(status.state, status.enabled)
  return normalizeProviderDisplayState(item.state, !item.paused)
}

export function isValidBscAddress(address: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(address.trim())
}

const USD_UNITS = 100_000_000n
const DEFAULT_MIN_GIFT_CARD_UNITS = 500_000_000n

/** Parse a USD string (up to 8 decimals) into exact 1e-8 integer units. */
export function parseUsdToUnits(value: string): bigint | null {
  const text = value.trim().replace(/^\$/, '')
  if (!/^\d+(?:\.\d{1,8})?$/.test(text)) return null
  const [whole, fraction = ''] = text.split('.')
  return BigInt(whole) * USD_UNITS + BigInt(fraction.padEnd(8, '0') || '0')
}

export function parseUnitsString(value: string | null | undefined): bigint | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!/^\d+$/.test(text)) return null
  try {
    return BigInt(text)
  } catch {
    return null
  }
}

/** Exact decimal input string with at least 2dp and no trailing zeros beyond 2dp. */
export function unitsToInputUsd(units: bigint): string {
  const negative = units < 0n
  const abs = negative ? -units : units
  const whole = abs / USD_UNITS
  const fraction = abs % USD_UNITS
  let fractionText = fraction.toString().padStart(8, '0').replace(/0+$/, '')
  if (fractionText.length < 2) fractionText = fractionText.padEnd(2, '0')
  return `${negative ? '-' : ''}${whole.toString()}.${fractionText}`
}

export function formatUsdFromUnits(units: bigint): string {
  return `$${unitsToInputUsd(units)}`
}

function formatUsdText(value: string): string {
  const units = parseUsdToUnits(value)
  return units === null ? '$0.00' : formatUsdFromUnits(units)
}

function historyAmountText(amountUsd: string | null | undefined, amountUnits = ''): string {
  const parsed = typeof amountUsd === 'string' ? parseUsdToUnits(amountUsd) : null
  if (parsed !== null) return formatUsdFromUnits(parsed)
  const units = parseUnitsString(amountUnits)
  return units === null ? '$0.00' : formatUsdFromUnits(units)
}

/**
 * Format an ISO-8601 timestamp for display in the history rows. Date-only
 * strings (`2026-01-01`) and unparseable input are returned unchanged; the
 * exact raw value stays available via the row's `title` tooltip.
 */
export function formatHistoryTimestamp(raw: string, locale: string): string {
  const text = raw.trim()
  if (!text || !/T\d{2}:\d{2}/.test(text)) return raw
  const date = new Date(text)
  if (Number.isNaN(date.getTime())) return raw
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(date)
  } catch {
    return raw
  }
}

export type PayoutStatusClass = 'withdrawing' | 'completed' | 'failed'

const PAYOUT_COMPLETED_STATUSES = new Set(['confirmed', 'completed', 'succeeded', 'paid'])
const PAYOUT_FAILED_STATUSES = new Set(['failed', 'rejected', 'cancelled', 'canceled'])
const PAYOUT_EXPLORER_TX_RE = /^0x[0-9a-fA-F]{64}$/

/**
 * Collapse the backend's payout lifecycle into three calm user-facing buckets.
 * Anything unknown or still in flight stays in the in-progress bucket so an
 * operator-side state name never leaks into the UI.
 */
export function classifyPayoutStatus(status: string): PayoutStatusClass {
  const normalized = String(status ?? '').trim().toLowerCase()
  if (PAYOUT_COMPLETED_STATUSES.has(normalized)) return 'completed'
  if (PAYOUT_FAILED_STATUSES.has(normalized)) return 'failed'
  return 'withdrawing'
}

export function formatPayoutStatus(status: string, locale: string): string {
  const bucket = classifyPayoutStatus(status)
  if (bucket === 'completed') return t(locale, 'oauth.sharing.payoutStatusCompleted')
  if (bucket === 'failed') return t(locale, 'oauth.sharing.payoutStatusFailed')
  return t(locale, 'oauth.sharing.payoutStatusWithdrawing')
}

const PAYOUT_FAILURE_KEY_BY_TOKEN: Array<[RegExp, string]> = [
  [/tx_reverted|reverted|tx_failed|execution_reverted/, 'oauth.sharing.payoutFailureTxReverted'],
  [/broadcast|send_failed|sendfailed/, 'oauth.sharing.payoutFailureBroadcast'],
  [/timeout|timed_out|time_out|deadline/, 'oauth.sharing.payoutFailureTimeout'],
  [/invalid_address|address_invalid|bad_address/, 'oauth.sharing.payoutFailureInvalidAddress'],
]

/**
 * Explain a failed payout in calm localized copy and reassure the user that the
 * committed amount was released back to withdrawable earnings. Returns `null`
 * for in-progress/completed rows (operator refill/hot-wallet reasons are never
 * surfaced) and never echoes the raw backend failure string.
 */
export function formatPayoutFailureNotice(
  status: string,
  failureReason: string | null | undefined,
  locale: string,
): string | null {
  if (classifyPayoutStatus(status) !== 'failed') return null
  const normalized = String(failureReason ?? '').trim().toLowerCase()
  for (const [pattern, key] of PAYOUT_FAILURE_KEY_BY_TOKEN) {
    if (pattern.test(normalized)) return t(locale, key)
  }
  return t(locale, 'oauth.sharing.payoutFailureNotice')
}

/** Shorten a 42-char address / 66-char tx hash for inline display. */
export function truncateHexId(value: string, head = 6, tail = 4): string {
  const trimmed = String(value ?? '').trim()
  if (trimmed.length > head + tail + 2) {
    return `${trimmed.slice(0, head)}…${trimmed.slice(-tail)}`
  }
  return trimmed
}

export function isValidPayoutTxHash(value: string | null | undefined): value is string {
  return typeof value === 'string' && PAYOUT_EXPLORER_TX_RE.test(value.trim())
}

function makeIdempotencyKey(prefix: string): string {
  const cryptoObj = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
  const suffix = typeof cryptoObj?.randomUUID === 'function'
    ? cryptoObj.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  return `${prefix}-${suffix}`
}

export const GIFT_CARD_DRAFT_PLACEHOLDER_CODE = 'FTGC-XXXX-XXXX-XXXX-XXXX'

function formatGiftCardDraftUnits(units: bigint): string {
  const cents = (units + 500_000n) / 1_000_000n
  const whole = cents / 100n
  const fraction = (cents % 100n).toString().padStart(2, '0')
  return `${whole.toString()}.${fraction}`
}

/** Format the draft preview amount to 2 decimals, falling back to the minimum amount. */
export function formatGiftCardDraftAmount(rawAmount: string, fallbackUnits: bigint): string {
  const parsed = parseUsdToUnits(rawAmount)
  if (parsed === null || parsed <= 0n) return `$${formatGiftCardDraftUnits(fallbackUnits)}`
  return `$${formatGiftCardDraftUnits(parsed)}`
}

type SharingTab = 'withdraw' | 'transfer' | 'giftCards'

export function FatiaoSharingModal({
  open,
  locale,
  status,
  onClose,
  onStatusUpdated,
  onBalanceChanged,
}: FatiaoSharingModalProps): JSX.Element | null {
  const [tab, setTab] = useState<SharingTab>('withdraw')
  const [address, setAddress] = useState('')
  const [editingAddress, setEditingAddress] = useState(false)
  const [addressBusy, setAddressBusy] = useState(false)
  const [emailInput, setEmailInput] = useState('')
  const [otpCode, setOtpCode] = useState('')
  const [codeBusy, setCodeBusy] = useState(false)
  const [codeCooldown, setCodeCooldown] = useState(0)
  const [withdrawAmount, setWithdrawAmount] = useState('')
  const [transferAmount, setTransferAmount] = useState('')
  const [transferConfirmed, setTransferConfirmed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [successText, setSuccessText] = useState<string | null>(null)
  const [giftCardAmount, setGiftCardAmount] = useState('')
  const [giftCardNote, setGiftCardNote] = useState('')
  const [giftCardBusy, setGiftCardBusy] = useState(false)
  const [createdCard, setCreatedCard] = useState<FatiaoSharingGiftCardItem | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [deletingGiftCardId, setDeletingGiftCardId] = useState<string | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [selectedFaceId, setSelectedFaceId] = useState('crimson')
  const [previewCard, setPreviewCard] = useState<FatiaoSharingGiftCardPreview | null>(null)
  const [previewHideAmount, setPreviewHideAmount] = useState(false)
  const [previewMaskCode, setPreviewMaskCode] = useState(false)
  const [imageActionNotice, setImageActionNotice] = useState<string | null>(null)
  const openRef = useRef(open)
  const createdCardRef = useRef<HTMLDivElement | null>(null)
  const createdCopyBtnRef = useRef<HTMLButtonElement | null>(null)
  const createdCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const draftCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const faceThumbCanvasRefs = useRef<Record<string, HTMLCanvasElement | null>>({})
  openRef.current = open

  useEffect(() => {
    if (!open) return
    setTab('withdraw')
    setAddress('')
    setEditingAddress(false)
    setAddressBusy(false)
    setEmailInput('')
    setOtpCode('')
    setCodeBusy(false)
    setCodeCooldown(0)
    setWithdrawAmount('')
    setTransferAmount('')
    setTransferConfirmed(false)
    setBusy(false)
    setErrorText(null)
    setSuccessText(null)
    setGiftCardAmount('')
    setGiftCardNote('')
    setGiftCardBusy(false)
    setCreatedCard(null)
    setConfirmDeleteId(null)
    setDeletingGiftCardId(null)
    setCopiedId(null)
    setSelectedFaceId('crimson')
    setPreviewCard(null)
    setPreviewHideAmount(false)
    setPreviewMaskCode(false)
    setImageActionNotice(null)
  }, [open])

  useEffect(() => {
    if (!open || codeCooldown <= 0) return
    const timer = setInterval(() => {
      setCodeCooldown((prev) => (prev > 0 ? prev - 1 : 0))
    }, 1000)
    return () => clearInterval(timer)
  }, [open, codeCooldown])

  useEffect(() => {
    if (!open || tab !== 'giftCards' || !createdCard?.code) return
    const modalBody = createdCardRef.current?.closest?.('.ant-modal-body') as HTMLElement | null | undefined
    if (modalBody && typeof modalBody.scrollTop === 'number') {
      modalBody.scrollTop = 0
    } else {
      createdCardRef.current?.scrollIntoView?.({ block: 'nearest' })
    }
    createdCopyBtnRef.current?.focus?.({ preventScroll: true })
  }, [open, tab, createdCard?.id, createdCard?.code])

  useEffect(() => {
    if (!open || tab !== 'giftCards' || !createdCard?.code) return
    const canvas = createdCanvasRef.current
    if (!canvas || typeof canvas.getContext !== 'function') return
    let cancelled = false
    const amountText = historyAmountText(createdCard.amountUsd, createdCard.amountUnits)
    void (async () => {
      let logo = null
      try {
        logo = await ensureGiftCardLogoReady()
      } catch {
        logo = null
      }
      if (cancelled) return
      try {
        renderGiftCardCanvas(
          canvas,
          {
            id: createdCard.id,
            code: createdCard.code ?? '',
            amountText,
            note: createdCard.note ?? undefined,
          },
          { locale, faceId: selectedFaceId, logo },
        )
      } catch {
        /* canvas unavailable in headless environments */
      }
    })()
    return () => {
      cancelled = true
    }
  }, [
    open,
    tab,
    createdCard?.id,
    createdCard?.code,
    createdCard?.amountUsd,
    createdCard?.amountUnits,
    createdCard?.note,
    selectedFaceId,
    locale,
  ])

  useEffect(() => {
    if (!open || !previewCard?.code) return
    const canvas = previewCanvasRef.current
    if (!canvas || typeof canvas.getContext !== 'function') return
    let cancelled = false
    void (async () => {
      let logo = null
      try {
        logo = await ensureGiftCardLogoReady()
      } catch {
        logo = null
      }
      if (cancelled) return
      try {
        renderGiftCardCanvas(
          canvas,
          {
            id: previewCard.id,
            code: previewCard.code,
            amountText: previewCard.amountText,
            note: previewCard.note,
          },
          {
            locale,
            faceId: selectedFaceId,
            hideAmount: previewHideAmount,
            maskCode: previewMaskCode,
            logo,
          },
        )
      } catch {
        /* canvas unavailable in headless environments */
      }
    })()
    return () => {
      cancelled = true
    }
  }, [
    open,
    previewCard?.id,
    previewCard?.code,
    previewCard?.amountText,
    previewCard?.note,
    selectedFaceId,
    previewHideAmount,
    previewMaskCode,
    locale,
  ])

  const earnings = status?.earnings ?? null
  const availableUnits =
    parseUnitsString(earnings?.availableUnits) ??
    parseUsdToUnits(earnings?.availableUsd ?? '') ??
    0n
  const settledUnits = parseUsdToUnits(earnings?.settledUsd ?? '') ?? 0n
  const committedUnits = parseUsdToUnits(earnings?.committedUsd ?? '') ?? 0n
  const minPayoutUnits =
    parseUnitsString(earnings?.minPayoutUnits) ??
    parseUsdToUnits(earnings?.minPayoutUsd ?? '') ??
    0n
  const bscEnabled = earnings?.bscPayoutsEnabled === true
  const sharePct = `${((earnings?.shareBps ?? 0) / 100).toString().replace(/\.0+$/, '')}%`

  const withdrawUnits = parseUsdToUnits(withdrawAmount)
  const transferUnits = parseUsdToUnits(transferAmount)
  const boundAddress = readText(status?.payoutAddress) ?? null
  const boundEmail = readText(status?.boundEmail) ?? null
  const emailBound = status?.emailBound === true || Boolean(boundEmail)
  const emailInputValid =
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailInput.trim()) && emailInput.trim().length <= 190
  const otpCodeValid = /^\d{6}$/.test(otpCode.trim())
  const addressValid = isValidBscAddress(address)
  const addressUnchanged =
    !!boundAddress && address.trim().toLowerCase() === boundAddress.toLowerCase()
  const sendCodeDisabled =
    codeBusy ||
    addressBusy ||
    codeCooldown > 0 ||
    (!emailBound && !emailInputValid) ||
    (address.trim() !== '' && !addressValid)
  const bindSubmitDisabled =
    !addressValid ||
    !otpCodeValid ||
    (!emailBound && !emailInputValid) ||
    addressBusy ||
    (editingAddress && addressUnchanged)

  const withdrawAmountError = ((): string | null => {
    if (busy) return null
    if (!withdrawAmount.trim()) return null
    if (withdrawUnits === null || withdrawUnits <= 0n) return t(locale, 'oauth.sharing.amountInvalid')
    if (withdrawUnits > availableUnits) return t(locale, 'oauth.sharing.amountExceeds', { amount: formatUsdFromUnits(availableUnits) })
    if (minPayoutUnits > 0n && withdrawUnits < minPayoutUnits) return t(locale, 'oauth.sharing.amountBelowMin', { amount: formatUsdFromUnits(minPayoutUnits) })
    return null
  })()

  const transferAmountError = ((): string | null => {
    if (busy) return null
    if (!transferAmount.trim()) return null
    if (transferUnits === null || transferUnits <= 0n) return t(locale, 'oauth.sharing.amountInvalid')
    if (availableUnits <= 0n) return t(locale, 'oauth.sharing.insufficient')
    if (transferUnits > availableUnits) return t(locale, 'oauth.sharing.amountExceeds', { amount: formatUsdFromUnits(availableUnits) })
    return null
  })()

  const withdrawReady =
    bscEnabled &&
    !!boundAddress &&
    !editingAddress &&
    withdrawUnits !== null &&
    withdrawUnits > 0n &&
    !withdrawAmountError
  const transferReady = transferConfirmed && transferUnits !== null && transferUnits > 0n && !transferAmountError

  const giftCards = status?.giftCards ?? []
  const activeGiftCardCount =
    earnings?.activeGiftCardCount ?? giftCards.filter((card) => card.status === 'active').length
  const maxActiveGiftCards = earnings?.maxActiveGiftCards ?? 50
  const minGiftCardUnits = (() => {
    const configured =
      parseUnitsString(earnings?.minGiftCardUnits) ??
      parseUsdToUnits(earnings?.minGiftCardUsd ?? '')
    return configured !== null && configured > 0n ? configured : DEFAULT_MIN_GIFT_CARD_UNITS
  })()
  const giftCardAmountUnits = parseUsdToUnits(giftCardAmount)
  const giftCardLimitReached = activeGiftCardCount >= maxActiveGiftCards
  const giftCardAmountError = ((): string | null => {
    if (giftCardBusy) return null
    if (!giftCardAmount.trim()) return null
    if (giftCardAmountUnits === null || giftCardAmountUnits <= 0n || giftCardAmountUnits < minGiftCardUnits) {
      return t(locale, 'oauth.sharing.giftCardAmountTooSmall', { amount: formatUsdFromUnits(minGiftCardUnits) })
    }
    if (giftCardAmountUnits > availableUnits) {
      return t(locale, 'oauth.sharing.giftCardAmountExceeds', { amount: formatUsdFromUnits(availableUnits) })
    }
    return null
  })()
  const giftCardReady =
    giftCardAmountUnits !== null &&
    giftCardAmountUnits >= minGiftCardUnits &&
    giftCardAmountUnits <= availableUnits &&
    !giftCardAmountError &&
    !giftCardLimitReached
  const createdGiftCardPreview: FatiaoSharingGiftCardPreview | null =
    createdCard && createdCard.code
      ? {
          id: createdCard.id,
          code: createdCard.code,
          amountText: historyAmountText(createdCard.amountUsd, createdCard.amountUnits),
          note: createdCard.note ?? undefined,
        }
      : null
  const giftCardDraftAmountText = formatGiftCardDraftAmount(giftCardAmount, minGiftCardUnits)
  const giftCardDraftNote = giftCardNote.trim()

  useEffect(() => {
    if (!open || tab !== 'giftCards') return
    const entries = GIFT_CARD_FACES
      .map((face) => ({ face, canvas: faceThumbCanvasRefs.current[face.id] }))
      .filter((entry): entry is { face: (typeof GIFT_CARD_FACES)[number]; canvas: HTMLCanvasElement } =>
        !!entry.canvas && typeof entry.canvas.getContext === 'function')
    if (entries.length === 0) return
    let cancelled = false
    void (async () => {
      let logo = null
      try {
        logo = await ensureGiftCardLogoReady()
      } catch {
        logo = null
      }
      if (cancelled) return
      for (const entry of entries) {
        try {
          renderGiftCardCanvas(
            entry.canvas,
            {
              code: GIFT_CARD_DRAFT_PLACEHOLDER_CODE,
              amountText: formatGiftCardDraftAmount('', minGiftCardUnits),
            },
            { locale, faceId: entry.face.id, logo },
          )
        } catch {
          /* canvas unavailable in headless environments */
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [open, tab, locale, minGiftCardUnits])

  useEffect(() => {
    if (!open || tab !== 'giftCards') return
    const canvas = draftCanvasRef.current
    if (!canvas || typeof canvas.getContext !== 'function') return
    let cancelled = false
    void (async () => {
      let logo = null
      try {
        logo = await ensureGiftCardLogoReady()
      } catch {
        logo = null
      }
      if (cancelled) return
      try {
        renderGiftCardCanvas(
          canvas,
          {
            code: GIFT_CARD_DRAFT_PLACEHOLDER_CODE,
            amountText: giftCardDraftAmountText,
            note: giftCardDraftNote,
          },
          { locale, faceId: selectedFaceId, logo },
        )
      } catch {
        /* canvas unavailable in headless environments */
      }
    })()
    return () => {
      cancelled = true
    }
  }, [open, tab, selectedFaceId, giftCardDraftAmountText, giftCardDraftNote, locale])

  const refreshStatus = useCallback(async (): Promise<FatiaoSharingStatusSnapshot | null> => {
    if (typeof window.api.modelAuthSharingGetStatus !== 'function') return null
    try {
      return normalizeSharingSnapshot(await window.api.modelAuthSharingGetStatus({ refresh: true }))
    } catch {
      return null
    }
  }, [])

  const applyResult = useCallback(async (raw: unknown): Promise<boolean> => {
    const snapshot = normalizeSharingSnapshot(raw)
    if (snapshot) {
      onStatusUpdated(snapshot)
      return true
    }
    const refreshed = await refreshStatus()
    if (refreshed) {
      onStatusUpdated(refreshed)
      return true
    }
    return false
  }, [onStatusUpdated, refreshStatus])

  const resultError = (raw: unknown): string => {
    const outer = asRecord(raw)
    const inner = asRecord(outer?.value) ?? outer
    return readText(inner?.message) ?? readText(outer?.message) ?? readText(inner?.error) ?? t(locale, 'oauth.sharing.actionFailed')
  }

  const handleSendCode = async () => {
    if (codeBusy || addressBusy || codeCooldown > 0) return
    if (!emailBound && !emailInputValid) return
    const destinationAddress = address.trim()
    if (destinationAddress !== '' && !addressValid) return
    if (typeof window.api.modelAuthSharingSendPayoutAddressCode !== 'function') {
      setErrorText(t(locale, 'oauth.sharing.actionFailed'))
      return
    }
    setCodeBusy(true)
    setErrorText(null)
    setSuccessText(null)
    try {
      const raw = await window.api.modelAuthSharingSendPayoutAddressCode({
        ...(emailBound ? {} : { email: emailInput.trim() }),
        ...(addressValid ? { destinationAddress } : {}),
      })
      const outer = asRecord(raw)
      if (outer?.ok === false) {
        if (openRef.current) setErrorText(resultError(raw))
        return
      }
      const value = asRecord(outer?.value) ?? outer
      const cooldownRaw = value?.cooldownSeconds ?? value?.cooldown_seconds
      const cooldownSeconds =
        typeof cooldownRaw === 'number' && Number.isFinite(cooldownRaw)
          ? cooldownRaw
          : typeof cooldownRaw === 'string' && cooldownRaw.trim() !== '' && Number.isFinite(Number(cooldownRaw))
            ? Number(cooldownRaw)
            : 60
      const sentEmail = readText(value?.email) ?? (emailBound ? boundEmail ?? '' : emailInput.trim())
      if (openRef.current) {
        setCodeCooldown(cooldownSeconds)
        setSuccessText(t(locale, 'oauth.sharing.codeSentNotice', { email: sentEmail }))
      }
    } catch {
      if (openRef.current) setErrorText(t(locale, 'oauth.sharing.actionFailed'))
    } finally {
      if (openRef.current) setCodeBusy(false)
    }
  }

  const handleSaveAddress = async () => {
    if (addressBusy) return
    const destinationAddress = address.trim()
    const code = otpCode.trim()
    if (!isValidBscAddress(destinationAddress)) return
    if (!/^\d{6}$/.test(code)) return
    if (!emailBound && !emailInputValid) return
    if (boundAddress && editingAddress && destinationAddress.toLowerCase() === boundAddress.toLowerCase()) return
    if (typeof window.api.modelAuthSharingSetPayoutAddress !== 'function') {
      setErrorText(t(locale, 'oauth.sharing.actionFailed'))
      return
    }
    const wasBound = !!boundAddress
    setAddressBusy(true)
    setErrorText(null)
    setSuccessText(null)
    try {
      const raw = await window.api.modelAuthSharingSetPayoutAddress({
        destinationAddress,
        code,
        ...(emailBound ? {} : { email: emailInput.trim() }),
      })
      const outer = asRecord(raw)
      if (outer?.ok === false) {
        if (openRef.current) setErrorText(resultError(raw))
        return
      }
      const value = asRecord(outer?.value) ?? outer
      const emailNewlyBound = value?.emailNewlyBound === true || value?.email_newly_bound === true
      await applyResult(raw)
      if (openRef.current) {
        setEditingAddress(false)
        setAddress('')
        setEmailInput('')
        setOtpCode('')
        setCodeCooldown(0)
        setSuccessText(
          t(
            locale,
            emailNewlyBound
              ? 'oauth.sharing.addressAndEmailBindSuccess'
              : wasBound
                ? 'oauth.sharing.addressUpdateSuccess'
                : 'oauth.sharing.addressBindSuccess',
          ),
        )
      }
    } catch {
      if (openRef.current) setErrorText(t(locale, 'oauth.sharing.actionFailed'))
    } finally {
      if (openRef.current) setAddressBusy(false)
    }
  }

  const handleWithdraw = async () => {
    if (!withdrawReady || busy) return
    if (typeof window.api.modelAuthSharingRequestPayout !== 'function') {
      setErrorText(t(locale, 'oauth.sharing.actionFailed'))
      return
    }
    setBusy(true)
    setErrorText(null)
    setSuccessText(null)
    try {
      const raw = await window.api.modelAuthSharingRequestPayout({
        amountUsd: withdrawAmount.trim().replace(/^\$/, ''),
        destinationAddress: boundAddress,
        idempotencyKey: makeIdempotencyKey('fatiao-sharing-payout'),
      })
      const outer = asRecord(raw)
      if (outer?.ok === false) {
        setErrorText(resultError(raw))
        return
      }
      if (openRef.current) setWithdrawAmount('')
      await applyResult(raw)
      if (openRef.current) {
        setSuccessText(t(locale, 'oauth.sharing.withdrawSuccess'))
      }
    } catch {
      if (openRef.current) setErrorText(t(locale, 'oauth.sharing.actionFailed'))
    } finally {
      if (openRef.current) setBusy(false)
    }
  }

  const handleTransfer = async () => {
    if (!transferReady || busy) return
    if (typeof window.api.modelAuthSharingTransferToBalance !== 'function') {
      setErrorText(t(locale, 'oauth.sharing.actionFailed'))
      return
    }
    setBusy(true)
    setErrorText(null)
    setSuccessText(null)
    try {
      const raw = await window.api.modelAuthSharingTransferToBalance({
        amountUsd: transferAmount.trim().replace(/^\$/, ''),
        idempotencyKey: makeIdempotencyKey('fatiao-sharing-transfer'),
      })
      const outer = asRecord(raw)
      if (outer?.ok === false) {
        setErrorText(resultError(raw))
        return
      }
      if (openRef.current) {
        setTransferAmount('')
        setTransferConfirmed(false)
      }
      await applyResult(raw)
      onBalanceChanged()
      if (openRef.current) {
        setSuccessText(t(locale, 'oauth.sharing.transferSuccess'))
      }
    } catch {
      if (openRef.current) setErrorText(t(locale, 'oauth.sharing.actionFailed'))
    } finally {
      if (openRef.current) setBusy(false)
    }
  }

  const handleCreateGiftCard = async () => {
    if (!giftCardReady || giftCardBusy) return
    if (typeof window.api.modelAuthSharingCreateGiftCard !== 'function') {
      setErrorText(t(locale, 'oauth.sharing.actionFailed'))
      return
    }
    setGiftCardBusy(true)
    setErrorText(null)
    setSuccessText(null)
    setCopiedId(null)
    setImageActionNotice(null)
    try {
      const note = giftCardNote.trim()
      const raw = await window.api.modelAuthSharingCreateGiftCard({
        amountUsd: giftCardAmount.trim().replace(/^\$/, ''),
        note,
        idempotencyKey: makeIdempotencyKey('fatiao-sharing-giftcard'),
      })
      const outer = asRecord(raw)
      if (outer?.ok === false) {
        if (openRef.current) setErrorText(resultError(raw))
        return
      }
      const created = extractCreatedGiftCard(raw)
      await applyResult(raw)
      if (openRef.current) {
        if (created && created.code) {
          setCreatedCard(created)
          setSuccessText(null)
        } else {
          setCreatedCard(null)
          setSuccessText(t(locale, 'oauth.sharing.giftCardCreateSuccess'))
        }
        setGiftCardAmount('')
        setGiftCardNote('')
      }
    } catch {
      if (openRef.current) setErrorText(t(locale, 'oauth.sharing.actionFailed'))
    } finally {
      if (openRef.current) setGiftCardBusy(false)
    }
  }

  const handleDeleteGiftCard = async (card: FatiaoSharingGiftCardItem) => {
    if (deletingGiftCardId) return
    if (typeof window.api.modelAuthSharingDeleteGiftCard !== 'function') {
      setErrorText(t(locale, 'oauth.sharing.giftCardDeleteFailed'))
      return
    }
    setDeletingGiftCardId(card.id)
    setErrorText(null)
    setSuccessText(null)
    try {
      const raw = await window.api.modelAuthSharingDeleteGiftCard({ id: card.id })
      const outer = asRecord(raw)
      if (outer?.ok === false) {
        if (openRef.current) setErrorText(resultError(raw))
        return
      }
      await applyResult(raw)
      if (openRef.current) {
        setCreatedCard((prev) => (prev && prev.id === card.id ? null : prev))
        if (createdCard?.id === card.id) setCreatedCard(null)
        setPreviewCard((prev) => (prev && prev.id === card.id ? null : prev))
        setConfirmDeleteId(null)
        setSuccessText(t(locale, 'oauth.sharing.giftCardDeleteSuccess'))
      }
    } catch {
      if (openRef.current) setErrorText(t(locale, 'oauth.sharing.giftCardDeleteFailed'))
    } finally {
      if (openRef.current) setDeletingGiftCardId(null)
    }
  }

  const handleCopy = async (id: string, code: string | null | undefined) => {
    if (!code) return
    if (await copyTextToClipboard(code)) {
      if (openRef.current) setCopiedId(id)
    }
  }

  const notifyImageAction = (message: string): void => {
    if (openRef.current) setImageActionNotice(message)
  }

  const openGiftCardPreview = (card: FatiaoSharingGiftCardPreview): void => {
    setPreviewCard(card)
    setPreviewHideAmount(false)
    setPreviewMaskCode(false)
    setImageActionNotice(null)
  }

  const renderCardForImageAction = async (
    preferredCanvas: HTMLCanvasElement | null | undefined,
    card: FatiaoSharingGiftCardPreview,
    faceId: string,
    options?: { hideAmount?: boolean; maskCode?: boolean },
  ): Promise<HTMLCanvasElement | null> => {
    const canvas = createRenderCanvas(preferredCanvas)
    if (!canvas) return null
    let logo = null
    try {
      logo = await ensureGiftCardLogoReady()
    } catch {
      logo = null
    }
    try {
      renderGiftCardCanvas(
        canvas,
        {
          id: card.id,
          code: card.code,
          amountText: card.amountText,
          note: card.note,
        },
        {
          locale,
          faceId,
          hideAmount: options?.hideAmount === true,
          maskCode: options?.maskCode === true,
          logo,
        },
      )
      return canvas
    } catch {
      return null
    }
  }

  const handleDownloadGiftCardPng = async (
    preferredCanvas: HTMLCanvasElement | null | undefined,
    card: FatiaoSharingGiftCardPreview,
    faceId: string,
    options?: { hideAmount?: boolean; maskCode?: boolean },
  ): Promise<void> => {
    const canvas = await renderCardForImageAction(preferredCanvas, card, faceId, options)
    if (!canvas) {
      notifyImageAction(t(locale, 'oauth.sharing.giftCardImageFailed'))
      return
    }
    const dataUrl = readCanvasPngDataUrl(canvas)
    if (!dataUrl) {
      notifyImageAction(t(locale, 'oauth.sharing.giftCardImageFailed'))
      return
    }
    const fileName = giftCardFileName(faceId)
    if (typeof window.api?.modelAuthSharingSaveGiftCardImage === 'function') {
      try {
        const raw = await window.api?.modelAuthSharingSaveGiftCardImage?.({
          pngBase64: dataUrl,
          defaultFileName: fileName,
        })
        const outer = asRecord(raw)
        if (outer?.ok === false) {
          notifyImageAction(t(locale, 'oauth.sharing.giftCardImageFailed'))
          return
        }
        const value = asRecord(outer?.value) ?? outer
        if (value?.saved === true) {
          notifyImageAction(t(locale, 'oauth.sharing.giftCardImageSaved'))
        } else if (value?.canceled === true || value?.saved === false) {
          notifyImageAction(t(locale, 'oauth.sharing.giftCardImageSaveCanceled'))
        } else {
          notifyImageAction(t(locale, 'oauth.sharing.giftCardImageFailed'))
        }
      } catch {
        notifyImageAction(t(locale, 'oauth.sharing.giftCardImageFailed'))
      }
      return
    }
    if (triggerAnchorDownload(dataUrl, fileName)) {
      notifyImageAction(t(locale, 'oauth.sharing.giftCardImageSaved'))
    } else {
      notifyImageAction(t(locale, 'oauth.sharing.giftCardImageFailed'))
    }
  }

  const handleShareOrCopyGiftCardImage = async (
    preferredCanvas: HTMLCanvasElement | null | undefined,
    card: FatiaoSharingGiftCardPreview,
    faceId: string,
    options?: { hideAmount?: boolean; maskCode?: boolean },
  ): Promise<void> => {
    const canvas = await renderCardForImageAction(preferredCanvas, card, faceId, options)
    if (!canvas) {
      notifyImageAction(t(locale, 'oauth.sharing.giftCardImageFailed'))
      return
    }
    const dataUrl = readCanvasPngDataUrl(canvas)
    if (!dataUrl) {
      notifyImageAction(t(locale, 'oauth.sharing.giftCardImageFailed'))
      return
    }
    const shareText = buildGiftCardShareText({
      amountText: card.amountText,
      code: card.code,
      locale,
      hideAmount: options?.hideAmount === true,
    })
    if (typeof window.api?.modelAuthSharingCopyGiftCardImage === 'function') {
      try {
        const raw = await window.api?.modelAuthSharingCopyGiftCardImage?.({ pngBase64: dataUrl })
        const outer = asRecord(raw)
        if (outer?.ok === false) {
          notifyImageAction(t(locale, 'oauth.sharing.giftCardImageFailed'))
          return
        }
        const value = asRecord(outer?.value) ?? outer
        if (value?.copied === true) {
          notifyImageAction(t(locale, 'oauth.sharing.giftCardImageCopied'))
        } else {
          notifyImageAction(t(locale, 'oauth.sharing.giftCardImageFailed'))
        }
      } catch {
        notifyImageAction(t(locale, 'oauth.sharing.giftCardImageFailed'))
      }
      return
    }
    const fallback = await shareOrCopyGiftCardImage(dataUrl, giftCardFileName(faceId), shareText)
    if (fallback === 'image') notifyImageAction(t(locale, 'oauth.sharing.giftCardImageCopied'))
    else if (fallback === 'text') notifyImageAction(t(locale, 'oauth.sharing.giftCardShareTextCopied'))
    else notifyImageAction(t(locale, 'oauth.sharing.giftCardImageFailed'))
  }

  const handleCopyGiftCardShareText = async (
    card: FatiaoSharingGiftCardPreview,
    hideAmount = false,
  ): Promise<void> => {
    const shareText = buildGiftCardShareText({
      amountText: card.amountText,
      code: card.code,
      locale,
      hideAmount,
    })
    if (await copyTextToClipboard(shareText)) {
      notifyImageAction(t(locale, 'oauth.sharing.giftCardShareTextCopied'))
    } else {
      notifyImageAction(t(locale, 'oauth.sharing.giftCardImageFailed'))
    }
  }

  const handleCopyGiftCardRedeemLink = async (card: FatiaoSharingGiftCardPreview): Promise<void> => {
    const url = buildGiftCardRedeemUrl(card.code, locale)
    if (await copyTextToClipboard(url)) {
      notifyImageAction(t(locale, 'oauth.sharing.giftCardRedeemLinkCopied'))
    } else {
      notifyImageAction(t(locale, 'oauth.sharing.giftCardImageFailed'))
    }
  }

  if (!open) return null

  const payouts = status?.payouts ?? []
  const transfers = status?.transfers ?? []

  const renderVerificationFields = () => (
    <>
      {emailBound ? (
        <div className="ft-sharing-hint" data-ft-sharing-bound-email-note="1">
          {t(locale, 'oauth.sharing.boundEmailNote', { email: boundEmail ?? '' })}
        </div>
      ) : (
        <>
          <div className="ft-sharing-hint" data-ft-sharing-email-bind-hint="1">
            {t(locale, 'oauth.sharing.emailBindHint')}
          </div>
          <label className="ft-sharing-field">
            <span>{t(locale, 'oauth.sharing.emailLabel')}</span>
            <input
              type="email"
              className="ft-sharing-input"
              data-ft-sharing-payout-email="1"
              value={emailInput}
              placeholder={t(locale, 'oauth.sharing.emailPlaceholder')}
              onChange={(e) => setEmailInput(e.target.value)}
              aria-invalid={emailInput.trim() !== '' && !emailInputValid}
            />
          </label>
          {emailInput.trim() !== '' && !emailInputValid && (
            <div className="ft-sharing-field-error" data-ft-sharing-email-error="1">
              {t(locale, 'oauth.sharing.emailInvalid')}
            </div>
          )}
        </>
      )}
      <label className="ft-sharing-field">
        <span>{t(locale, 'oauth.sharing.codeLabel')}</span>
        <span className="ft-sharing-code-row">
          <input
            type="text"
            inputMode="numeric"
            maxLength={6}
            className="ft-sharing-input"
            data-ft-sharing-payout-code="1"
            value={otpCode}
            placeholder={t(locale, 'oauth.sharing.codePlaceholder')}
            onChange={(e) => setOtpCode(e.target.value)}
            aria-invalid={otpCode.trim() !== '' && !otpCodeValid}
          />
          <button
            type="button"
            className="ft-oauth-btn ft-oauth-btn-ghost"
            data-ft-sharing-send-code="1"
            disabled={sendCodeDisabled}
            onClick={() => { void handleSendCode() }}
          >
            {codeCooldown > 0
              ? t(locale, 'oauth.sharing.resendCodeIn', { seconds: String(codeCooldown) })
              : codeBusy
                ? t(locale, 'oauth.sharing.sendingCode')
                : t(locale, 'oauth.sharing.sendCode')}
          </button>
        </span>
      </label>
    </>
  )

  return (
    <>
    <Modal
      open={open}
      onCancel={onClose}
      centered
      footer={null}
      title={t(locale, 'oauth.sharing.modalTitle')}
      className="ft-sharing-modal"
      data-ft-sharing-modal="1"
      destroyOnHidden
    >
      <div className="ft-sharing-modal-body">
        {status?.versionGate && status.versionGate.status !== 'ok' && (() => {
          const gate = status.versionGate
          const blocked = gate.status === 'blocked'
          const notice = pickVersionGateNotice(gate, locale)
          return (
            <div
              className={blocked ? 'ft-sharing-warning ft-version-gate-banner' : 'ft-version-gate-banner ft-version-gate-banner--info'}
              role={blocked ? 'alert' : 'status'}
              data-ft-sharing-version-gate={gate.status}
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
        <div className="ft-sharing-summary">
          <div className="ft-sharing-summary-available">
            <span className="ft-sharing-summary-label">{t(locale, 'oauth.sharing.available')}</span>
            <span className="ft-sharing-summary-amount">{formatUsdFromUnits(availableUnits)}</span>
          </div>
          {settledUnits > 0n && committedUnits > 0n && (
            <div className="ft-sharing-summary-item">
              <span>{t(locale, 'oauth.sharing.pending')}</span>
              <span>{formatUsdFromUnits(settledUnits)}</span>
            </div>
          )}
          {committedUnits > 0n && (
            <div className="ft-sharing-summary-item">
              <span>{t(locale, 'oauth.sharing.committed')}</span>
              <span>{formatUsdFromUnits(committedUnits)}</span>
            </div>
          )}
          <div className="ft-sharing-summary-item">
            <span>{t(locale, 'oauth.sharing.shareSplit', { pct: sharePct })}</span>
          </div>
          <div className="ft-sharing-summary-item">
            <button
              type="button"
              className="ft-oauth-btn ft-oauth-btn-ghost"
              data-ft-sharing-modal-details-link="1"
              onClick={() => { void window.api?.modelAuthOAuthOpenExternal?.(buildFatiaoWebUrl('/console', locale, { query: { tab: 'sharer-usage' } })) }}
            >
              {t(locale, 'oauth.sharing.viewDetails')}
            </button>
          </div>
        </div>

        <div className="ft-sharing-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'withdraw'}
            className={`ft-sharing-tab${tab === 'withdraw' ? ' ft-sharing-tab--active' : ''}`}
            data-ft-sharing-tab="withdraw"
            onClick={() => { setTab('withdraw'); setErrorText(null); setSuccessText(null) }}
          >
            {t(locale, 'oauth.sharing.tabWithdraw')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'transfer'}
            className={`ft-sharing-tab${tab === 'transfer' ? ' ft-sharing-tab--active' : ''}`}
            data-ft-sharing-tab="transfer"
            onClick={() => { setTab('transfer'); setErrorText(null); setSuccessText(null) }}
          >
            {t(locale, 'oauth.sharing.tabTransfer')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'giftCards'}
            className={`ft-sharing-tab${tab === 'giftCards' ? ' ft-sharing-tab--active' : ''}`}
            data-ft-sharing-tab="giftCards"
            onClick={() => { setTab('giftCards'); setErrorText(null); setSuccessText(null); setConfirmDeleteId(null) }}
          >
            {t(locale, 'oauth.sharing.tabGiftCards')}
          </button>
        </div>

        {errorText && <div className="ft-sharing-error" role="alert" data-ft-sharing-error="1">{errorText}</div>}
        {successText && <div className="ft-sharing-success" role="status" data-ft-sharing-success="1">{successText}</div>}

        {tab === 'withdraw' ? (
          <div className="ft-sharing-pane" data-ft-sharing-pane="withdraw">
            <div className="ft-sharing-hint">{t(locale, 'oauth.sharing.minPayout', { amount: formatUsdFromUnits(minPayoutUnits) })}</div>
            <div className="ft-sharing-hint">{bscEnabled ? t(locale, 'oauth.sharing.bscEnabledHint') : t(locale, 'oauth.sharing.bscDisabledHint')}</div>
            {!boundAddress ? (
              <div className="ft-sharing-bound-card" data-ft-sharing-bind-address-card="1">
                <div className="ft-sharing-hint">{t(locale, 'oauth.sharing.bindAddressHint')}</div>
                <label className="ft-sharing-field">
                  <span>{t(locale, 'oauth.sharing.addressLabel')}</span>
                  <input
                    type="text"
                    className="ft-sharing-input"
                    data-ft-sharing-payout-address="1"
                    value={address}
                    placeholder={t(locale, 'oauth.sharing.addressPlaceholder')}
                    onChange={(e) => setAddress(e.target.value)}
                    aria-invalid={address.trim() !== '' && !addressValid}
                  />
                </label>
                {address.trim() !== '' && !addressValid && (
                  <div className="ft-sharing-field-error" data-ft-sharing-address-error="1">{t(locale, 'oauth.sharing.addressInvalid')}</div>
                )}
                {renderVerificationFields()}
                <div className="ft-sharing-address-actions">
                  <button
                    type="button"
                    className="ft-oauth-btn ft-oauth-btn-primary"
                    data-ft-sharing-bind-address-submit="1"
                    disabled={bindSubmitDisabled}
                    onClick={() => { void handleSaveAddress() }}
                  >
                    {addressBusy
                      ? t(locale, 'oauth.sharing.processing')
                      : !emailBound
                        ? t(locale, 'oauth.sharing.addressAndEmailBindSubmit')
                        : t(locale, 'oauth.sharing.bindAddressSubmit')}
                  </button>
                </div>
              </div>
            ) : editingAddress ? (
              <div className="ft-sharing-bound-card" data-ft-sharing-edit-address-card="1">
                <div className="ft-sharing-hint">{t(locale, 'oauth.sharing.editAddressHint')}</div>
                <label className="ft-sharing-field">
                  <span>{t(locale, 'oauth.sharing.addressLabel')}</span>
                  <input
                    type="text"
                    className="ft-sharing-input"
                    data-ft-sharing-payout-address="1"
                    value={address}
                    placeholder={t(locale, 'oauth.sharing.addressPlaceholder')}
                    onChange={(e) => setAddress(e.target.value)}
                    aria-invalid={address.trim() !== '' && !addressValid}
                  />
                </label>
                {address.trim() !== '' && !addressValid && (
                  <div className="ft-sharing-field-error" data-ft-sharing-address-error="1">{t(locale, 'oauth.sharing.addressInvalid')}</div>
                )}
                {renderVerificationFields()}
                <div className="ft-sharing-address-actions">
                  <button
                    type="button"
                    className="ft-oauth-btn ft-oauth-btn-primary"
                    data-ft-sharing-bind-address-submit="1"
                    disabled={bindSubmitDisabled}
                    onClick={() => { void handleSaveAddress() }}
                  >
                    {addressBusy ? t(locale, 'oauth.sharing.processing') : t(locale, 'oauth.sharing.saveAddress')}
                  </button>
                  <button
                    type="button"
                    className="ft-oauth-btn ft-oauth-btn-ghost"
                    data-ft-sharing-cancel-edit-address="1"
                    disabled={addressBusy}
                    onClick={() => {
                      setEditingAddress(false)
                      setAddress('')
                      setEmailInput('')
                      setOtpCode('')
                      setCodeCooldown(0)
                      setErrorText(null)
                      setSuccessText(null)
                    }}
                  >
                    {t(locale, 'oauth.sharing.cancelAddressEdit')}
                  </button>
                </div>
              </div>
            ) : (
              <>
                <div className="ft-sharing-bound-card" data-ft-sharing-bound-address-card="1">
                  <div className="ft-sharing-hint">{t(locale, 'oauth.sharing.boundAddressLabel')}</div>
                  <div className="ft-sharing-bound-row">
                    <code
                      className="ft-sharing-bound-value"
                      data-ft-sharing-bound-address-value="1"
                      title={boundAddress}
                    >
                      {truncateHexId(boundAddress)}
                    </code>
                    <div className="ft-sharing-bound-actions">
                      <button
                        type="button"
                        className="ft-oauth-btn ft-oauth-btn-ghost"
                        data-ft-sharing-bound-address-copy="1"
                        onClick={() => { void handleCopy('bound-payout-address', boundAddress) }}
                      >
                        {copiedId === 'bound-payout-address'
                          ? t(locale, 'oauth.sharing.payoutCopied')
                          : t(locale, 'oauth.sharing.payoutCopy')}
                      </button>
                      <button
                        type="button"
                        className="ft-oauth-btn ft-oauth-btn-ghost"
                        data-ft-sharing-edit-address="1"
                        onClick={() => {
                          setEditingAddress(true)
                          setAddress(boundAddress)
                          setEmailInput('')
                          setOtpCode('')
                          setCodeCooldown(0)
                          setErrorText(null)
                          setSuccessText(null)
                        }}
                      >
                        {t(locale, 'oauth.sharing.editAddress')}
                      </button>
                    </div>
                  </div>
                </div>
                <label className="ft-sharing-field">
                  <span>{t(locale, 'oauth.sharing.amountLabel')}</span>
                  <span className="ft-sharing-amount-row">
                    <input
                      type="text"
                      inputMode="decimal"
                      className="ft-sharing-input"
                      data-ft-sharing-payout-amount="1"
                      value={withdrawAmount}
                      placeholder={t(locale, 'oauth.sharing.amountPlaceholder')}
                      onChange={(e) => setWithdrawAmount(e.target.value)}
                    />
                    <button
                      type="button"
                      className="ft-oauth-btn ft-oauth-btn-ghost"
                      data-ft-sharing-payout-max="1"
                      onClick={() => setWithdrawAmount(unitsToInputUsd(availableUnits))}
                    >
                      {t(locale, 'oauth.sharing.maxAmount')}
                    </button>
                  </span>
                </label>
                {withdrawAmountError && <div className="ft-sharing-field-error" data-ft-sharing-payout-amount-error="1">{withdrawAmountError}</div>}
                <button
                  type="button"
                  className="ft-oauth-btn ft-oauth-btn-primary ft-sharing-submit"
                  data-ft-sharing-payout-submit="1"
                  disabled={!withdrawReady || busy}
                  onClick={() => { void handleWithdraw() }}
                >
                  {busy ? t(locale, 'oauth.sharing.processing') : t(locale, 'oauth.sharing.withdrawSubmit')}
                </button>
              </>
            )}
            <div className="ft-sharing-history" data-ft-sharing-payout-history="1">
              <div className="ft-sharing-history-title">{t(locale, 'oauth.sharing.payoutHistory')}</div>
              {payouts.length === 0 ? (
                <div className="ft-sharing-history-empty">{t(locale, 'oauth.sharing.payoutHistoryEmpty')}</div>
              ) : payouts.map((payout, idx) => {
                const key = payout.id || String(idx)
                const statusBucket = classifyPayoutStatus(payout.status)
                const failureNotice = formatPayoutFailureNotice(payout.status, payout.failureReason, locale)
                const addressCopyId = `payout-addr-${key}`
                const txCopyId = `payout-tx-${key}`
                const canExploreTx = isValidPayoutTxHash(payout.txHash)
                return (
                  <div key={key} className="ft-sharing-history-row" data-ft-sharing-payout-row={key}>
                    <div className="ft-sharing-history-row-main">
                      <span className="ft-sharing-history-amount">{historyAmountText(payout.netUsd.trim() || payout.grossUsd)}</span>
                      <span
                        className={`ft-sharing-history-status ft-sharing-history-status--${statusBucket}`}
                        data-ft-sharing-payout-status={statusBucket}
                      >
                        {formatPayoutStatus(payout.status, locale)}
                      </span>
                      <span className="ft-sharing-history-time" title={payout.createdAt}>{formatHistoryTimestamp(payout.createdAt, locale)}</span>
                    </div>
                    {payout.destinationAddress && (
                      <div className="ft-sharing-history-row-sub">
                        <span className="ft-sharing-history-id" title={payout.destinationAddress}>
                          {truncateHexId(payout.destinationAddress)}
                        </span>
                        <button
                          type="button"
                          className="ft-oauth-btn ft-oauth-btn-ghost"
                          data-ft-sharing-payout-copy-address={key}
                          onClick={() => { void handleCopy(addressCopyId, payout.destinationAddress) }}
                        >
                          {copiedId === addressCopyId
                            ? t(locale, 'oauth.sharing.payoutCopied')
                            : t(locale, 'oauth.sharing.payoutCopy')}
                        </button>
                      </div>
                    )}
                    {payout.txHash && (
                      <div className="ft-sharing-history-row-sub">
                        <span className="ft-sharing-history-id" title={payout.txHash}>
                          {truncateHexId(payout.txHash)}
                        </span>
                        <button
                          type="button"
                          className="ft-oauth-btn ft-oauth-btn-ghost"
                          data-ft-sharing-payout-copy-tx={key}
                          onClick={() => { void handleCopy(txCopyId, payout.txHash) }}
                        >
                          {copiedId === txCopyId
                            ? t(locale, 'oauth.sharing.payoutCopied')
                            : t(locale, 'oauth.sharing.payoutCopy')}
                        </button>
                        {canExploreTx && (
                          <button
                            type="button"
                            className="ft-oauth-btn ft-oauth-btn-ghost"
                            data-ft-sharing-payout-explorer={key}
                            onClick={() => {
                              const hash = String(payout.txHash ?? '').trim()
                              if (!isValidPayoutTxHash(hash)) return
                              void window.api?.modelAuthOAuthOpenExternal?.(`https://bscscan.com/tx/${encodeURIComponent(hash)}`)
                            }}
                          >
                            {t(locale, 'oauth.sharing.payoutViewExplorer')}
                          </button>
                        )}
                      </div>
                    )}
                    {failureNotice && (
                      <div className="ft-sharing-history-failure" data-ft-sharing-payout-failure="1">
                        {failureNotice}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </div>
        ) : tab === 'transfer' ? (
          <div className="ft-sharing-pane" data-ft-sharing-pane="transfer">
            <div className="ft-sharing-warning" role="alert" data-ft-sharing-transfer-warning="1">
              {t(locale, 'oauth.sharing.transferWarning')}
            </div>
            <label className="ft-sharing-field">
              <span>{t(locale, 'oauth.sharing.amountLabel')}</span>
              <span className="ft-sharing-amount-row">
                <input
                  type="text"
                  inputMode="decimal"
                  className="ft-sharing-input"
                  data-ft-sharing-transfer-amount="1"
                  value={transferAmount}
                  placeholder={t(locale, 'oauth.sharing.amountPlaceholder')}
                  onChange={(e) => setTransferAmount(e.target.value)}
                />
                <button
                  type="button"
                  className="ft-oauth-btn ft-oauth-btn-ghost"
                  data-ft-sharing-transfer-max="1"
                  onClick={() => setTransferAmount(unitsToInputUsd(availableUnits))}
                >
                  {t(locale, 'oauth.sharing.maxAmount')}
                </button>
              </span>
            </label>
            {transferAmountError && <div className="ft-sharing-field-error" data-ft-sharing-transfer-amount-error="1">{transferAmountError}</div>}
            <label className="ft-sharing-confirm">
              <input
                type="checkbox"
                data-ft-sharing-transfer-confirm="1"
                checked={transferConfirmed}
                onChange={(e) => setTransferConfirmed(e.target.checked)}
              />
              <span>{t(locale, 'oauth.sharing.transferConfirm')}</span>
            </label>
            <button
              type="button"
              className="ft-oauth-btn ft-oauth-btn-primary ft-sharing-submit"
              data-ft-sharing-transfer-submit="1"
              disabled={!transferReady || busy}
              onClick={() => { void handleTransfer() }}
            >
              {busy ? t(locale, 'oauth.sharing.processing') : t(locale, 'oauth.sharing.transferSubmit')}
            </button>
            <div className="ft-sharing-history" data-ft-sharing-transfer-history="1">
              <div className="ft-sharing-history-title">{t(locale, 'oauth.sharing.transferHistory')}</div>
              {transfers.length === 0 ? (
                <div className="ft-sharing-history-empty">{t(locale, 'oauth.sharing.transferHistoryEmpty')}</div>
              ) : transfers.map((transfer, idx) => (
                <div key={transfer.id || idx} className="ft-sharing-history-row">
                  <span>{historyAmountText(transfer.amountUsd, transfer.amountUnits)}</span>
                  <span title={transfer.createdAt}>{formatHistoryTimestamp(transfer.createdAt, locale)}</span>
                </div>
              ))}
            </div>
          </div>
        ) : (
          <div className="ft-sharing-pane" data-ft-sharing-pane="giftCards">
            {createdCard && createdCard.code && createdGiftCardPreview && (
              <div
                className="ft-sharing-giftcard-created"
                data-ft-sharing-giftcard-created="1"
                role="status"
                ref={createdCardRef}
              >
                <div className="ft-sharing-giftcard-created-head">
                  <div className="ft-sharing-giftcard-created-title">
                    {t(locale, 'oauth.sharing.giftCardCreatedTitle')}
                  </div>
                  <span className="ft-sharing-giftcard-amount" data-ft-sharing-giftcard-created-amount="1">
                    {historyAmountText(createdCard.amountUsd, createdCard.amountUnits)}
                  </span>
                </div>
                <div className="ft-sharing-giftcard-created-hint">
                  {t(locale, 'oauth.sharing.giftCardCreatedHint')}
                </div>
                <div className="ft-sharing-giftcard-created-row">
                  <code className="ft-sharing-giftcard-code" data-ft-sharing-giftcard-created-code="1">
                    {createdCard.code}
                  </code>
                  <button
                    type="button"
                    className="ft-oauth-btn ft-oauth-btn-ghost"
                    data-ft-sharing-giftcard-copy="created"
                    ref={createdCopyBtnRef}
                    onClick={() => { void handleCopy('created', createdCard.code) }}
                  >
                    {copiedId === 'created'
                      ? t(locale, 'oauth.sharing.giftCardCopied')
                      : t(locale, 'oauth.sharing.giftCardCopy')}
                  </button>
                </div>
                <canvas
                  ref={createdCanvasRef}
                  className="ft-sharing-giftcard-canvas"
                  data-ft-sharing-giftcard-created-canvas="1"
                  width={1200}
                  height={756}
                />
                <div className="ft-sharing-giftcard-face-picker" data-ft-sharing-giftcard-created-faces="1">
                  {GIFT_CARD_FACES.map((face) => (
                    <button
                      key={face.id}
                      type="button"
                      className="ft-sharing-giftcard-face-swatch"
                      data-ft-sharing-giftcard-created-face={face.id}
                      aria-pressed={selectedFaceId === face.id}
                      aria-label={t(locale, face.labelKey)}
                      title={t(locale, face.labelKey)}
                      style={{ background: giftCardFaceGradient(face) }}
                      onClick={() => setSelectedFaceId(face.id)}
                    />
                  ))}
                </div>
                <div className="ft-sharing-giftcard-actions">
                  <button
                    type="button"
                    className="ft-oauth-btn ft-oauth-btn-ghost"
                    data-ft-sharing-giftcard-download="created"
                    onClick={() => { void handleDownloadGiftCardPng(createdCanvasRef.current, createdGiftCardPreview, selectedFaceId) }}
                  >
                    {t(locale, 'oauth.sharing.giftCardDownloadPng')}
                  </button>
                  <button
                    type="button"
                    className="ft-oauth-btn ft-oauth-btn-ghost"
                    data-ft-sharing-giftcard-share-image="created"
                    onClick={() => { void handleShareOrCopyGiftCardImage(createdCanvasRef.current, createdGiftCardPreview, selectedFaceId) }}
                  >
                    {t(locale, 'oauth.sharing.giftCardShareImage')}
                  </button>
                  <button
                    type="button"
                    className="ft-oauth-btn ft-oauth-btn-ghost"
                    data-ft-sharing-giftcard-copy-link="created"
                    onClick={() => { void handleCopyGiftCardRedeemLink(createdGiftCardPreview) }}
                  >
                    {t(locale, 'oauth.sharing.giftCardCopyRedeemLink')}
                  </button>
                  <button
                    type="button"
                    className="ft-oauth-btn ft-oauth-btn-ghost"
                    data-ft-sharing-giftcard-preview="created"
                    onClick={() => openGiftCardPreview(createdGiftCardPreview)}
                  >
                    {t(locale, 'oauth.sharing.giftCardLargePreview')}
                  </button>
                </div>
                {imageActionNotice && !previewCard && (
                  <div className="ft-sharing-giftcard-notice" data-ft-sharing-giftcard-created-notice="1" role="status">
                    {imageActionNotice}
                  </div>
                )}
              </div>
            )}

            <div className="ft-sharing-hint" data-ft-sharing-giftcard-hint="1">
              {t(locale, 'oauth.sharing.giftCardsHint')}
            </div>
            <div className="ft-sharing-hint" data-ft-sharing-giftcard-min="1">
              {t(locale, 'oauth.sharing.giftCardMinAmount', {
                amount: formatUsdFromUnits(minGiftCardUnits),
              })}
            </div>
            <div className="ft-sharing-giftcard-count" data-ft-sharing-giftcard-active-count="1">
              {t(locale, 'oauth.sharing.giftCardsActiveCount', {
                count: String(activeGiftCardCount),
                max: String(maxActiveGiftCards),
              })}
            </div>
            <label className="ft-sharing-field">
              <span>{t(locale, 'oauth.sharing.giftCardAmountLabel')}</span>
              <span className="ft-sharing-amount-row">
                <input
                  type="text"
                  inputMode="decimal"
                  className="ft-sharing-input"
                  data-ft-sharing-giftcard-amount="1"
                  value={giftCardAmount}
                  placeholder={t(locale, 'oauth.sharing.amountPlaceholder')}
                  onChange={(e) => setGiftCardAmount(e.target.value)}
                />
                <button
                  type="button"
                  className="ft-oauth-btn ft-oauth-btn-ghost"
                  data-ft-sharing-giftcard-max="1"
                  onClick={() => setGiftCardAmount(unitsToInputUsd(availableUnits))}
                >
                  {t(locale, 'oauth.sharing.maxAmount')}
                </button>
              </span>
            </label>
            {giftCardAmountError && (
              <div className="ft-sharing-field-error" data-ft-sharing-giftcard-amount-error="1">
                {giftCardAmountError}
              </div>
            )}
            <label className="ft-sharing-field">
              <span>{t(locale, 'oauth.sharing.giftCardNoteLabel')}</span>
              <input
                type="text"
                className="ft-sharing-input"
                data-ft-sharing-giftcard-note="1"
                maxLength={120}
                value={giftCardNote}
                placeholder={t(locale, 'oauth.sharing.giftCardNotePlaceholder')}
                onChange={(e) => setGiftCardNote(e.target.value)}
              />
            </label>
            <div className="ft-sharing-giftcard-face-picker" data-ft-sharing-giftcard-face-picker="1">
              <span className="ft-sharing-giftcard-face-picker-label">
                {t(locale, 'oauth.sharing.giftCardFacePickerLabel')}
              </span>
              <div className="ft-sharing-giftcard-face-grid" role="group" aria-label={t(locale, 'oauth.sharing.giftCardFacePickerLabel')}>
                {GIFT_CARD_FACES.map((face) => (
                  <button
                    key={face.id}
                    type="button"
                    className="ft-sharing-giftcard-face-option"
                    data-ft-sharing-giftcard-face={face.id}
                    aria-pressed={selectedFaceId === face.id}
                    aria-label={t(locale, face.labelKey)}
                    title={t(locale, face.labelKey)}
                    onClick={() => setSelectedFaceId(face.id)}
                  >
                    <span
                      className="ft-sharing-giftcard-face-thumb-frame"
                      data-ft-sharing-giftcard-face-thumb-frame={face.id}
                      style={{ background: giftCardFaceGradient(face) }}
                    >
                      <canvas
                        ref={(node) => { faceThumbCanvasRefs.current[face.id] = node }}
                        className="ft-sharing-giftcard-face-thumb-canvas"
                        data-ft-sharing-giftcard-face-thumb={face.id}
                        width={GIFT_CARD_WIDTH}
                        height={GIFT_CARD_HEIGHT}
                        aria-hidden="true"
                      />
                    </span>
                    <span className="ft-sharing-giftcard-face-option-label">
                      {t(locale, face.labelKey)}
                    </span>
                  </button>
                ))}
              </div>
            </div>
            <div className="ft-sharing-giftcard-draft-preview" data-ft-sharing-giftcard-draft-preview="1">
              <span className="ft-sharing-giftcard-draft-preview-label">
                {t(locale, 'oauth.sharing.giftCardDraftPreviewLabel')}
              </span>
              <canvas
                ref={draftCanvasRef}
                className="ft-sharing-giftcard-canvas ft-sharing-giftcard-draft-canvas"
                data-ft-sharing-giftcard-draft-canvas="1"
                width={GIFT_CARD_WIDTH}
                height={GIFT_CARD_HEIGHT}
              />
            </div>
            {giftCardLimitReached && (
              <div className="ft-sharing-field-error" data-ft-sharing-giftcard-limit="1">
                {t(locale, 'oauth.sharing.giftCardLimitReached', { max: String(maxActiveGiftCards) })}
              </div>
            )}
            <button
              type="button"
              className="ft-oauth-btn ft-oauth-btn-primary ft-sharing-submit"
              data-ft-sharing-giftcard-submit="1"
              disabled={!giftCardReady || giftCardBusy}
              onClick={() => { void handleCreateGiftCard() }}
            >
              {giftCardBusy ? t(locale, 'oauth.sharing.giftCardCreating') : t(locale, 'oauth.sharing.giftCardSubmit')}
            </button>

            <div className="ft-sharing-history" data-ft-sharing-giftcard-list="1">
              <div className="ft-sharing-history-title">{t(locale, 'oauth.sharing.giftCardListTitle')}</div>
              {giftCards.length === 0 ? (
                <div className="ft-sharing-history-empty">{t(locale, 'oauth.sharing.giftCardListEmpty')}</div>
              ) : giftCards.map((card) => {
                const statusKey =
                  card.status === 'redeemed'
                    ? 'oauth.sharing.giftCardStatusRedeemed'
                    : card.status === 'voided'
                      ? 'oauth.sharing.giftCardStatusVoided'
                      : 'oauth.sharing.giftCardStatusActive'
                const showFullCode = card.status === 'active' && !!card.code
                const confirming = confirmDeleteId === card.id
                return (
                  <div key={card.id} className="ft-sharing-giftcard-row" data-ft-sharing-giftcard-row={card.id}>
                    <div className="ft-sharing-giftcard-row-main">
                      <code className="ft-sharing-giftcard-code" data-ft-sharing-giftcard-code={card.id}>
                        {showFullCode ? card.code : card.codePrefix}
                      </code>
                      <span className="ft-sharing-giftcard-amount">
                        {historyAmountText(card.amountUsd, card.amountUnits)}
                      </span>
                      <span className={`ft-sharing-giftcard-status ft-sharing-giftcard-status--${card.status}`} data-ft-sharing-giftcard-status={card.status}>
                        {t(locale, statusKey)}
                      </span>
                    </div>
                    {card.note && <div className="ft-sharing-giftcard-note">{card.note}</div>}
                    <div className="ft-sharing-giftcard-row-meta">
                      <span title={card.createdAt}>{formatHistoryTimestamp(card.createdAt, locale)}</span>
                      {showFullCode && (
                        <button
                          type="button"
                          className="ft-oauth-btn ft-oauth-btn-ghost"
                          data-ft-sharing-giftcard-copy={card.id}
                          onClick={() => { void handleCopy(card.id, card.code) }}
                        >
                          {copiedId === card.id
                            ? t(locale, 'oauth.sharing.giftCardCopied')
                            : t(locale, 'oauth.sharing.giftCardCopy')}
                        </button>
                      )}
                      {showFullCode && (
                        <button
                          type="button"
                          className="ft-oauth-btn ft-oauth-btn-ghost"
                          data-ft-sharing-giftcard-image={card.id}
                          onClick={() => openGiftCardPreview({
                            id: card.id,
                            code: card.code ?? '',
                            amountText: historyAmountText(card.amountUsd, card.amountUnits),
                            note: card.note ?? undefined,
                          })}
                        >
                          {t(locale, 'oauth.sharing.giftCardCardImage')}
                        </button>
                      )}
                      {card.status === 'active' && !confirming && (
                        <button
                          type="button"
                          className="ft-oauth-btn ft-oauth-btn-ghost"
                          data-ft-sharing-giftcard-delete={card.id}
                          onClick={() => setConfirmDeleteId(card.id)}
                        >
                          {t(locale, 'oauth.sharing.giftCardDelete')}
                        </button>
                      )}
                    </div>
                    {card.status === 'active' && confirming && (
                      <div className="ft-sharing-giftcard-confirm">
                        <span data-ft-sharing-giftcard-delete-prompt={card.id}>
                          {t(locale, 'oauth.sharing.giftCardDeleteConfirmPrompt', {
                            amount: historyAmountText(card.amountUsd, card.amountUnits),
                          })}
                        </span>
                        <button
                          type="button"
                          className="ft-oauth-btn ft-oauth-btn-primary"
                          data-ft-sharing-giftcard-delete-confirm={card.id}
                          disabled={deletingGiftCardId === card.id}
                          onClick={() => { void handleDeleteGiftCard(card) }}
                        >
                          {deletingGiftCardId === card.id
                            ? t(locale, 'oauth.sharing.giftCardDeleting')
                            : t(locale, 'oauth.sharing.giftCardDeleteConfirm')}
                        </button>
                        <button
                          type="button"
                          className="ft-oauth-btn ft-oauth-btn-ghost"
                          data-ft-sharing-giftcard-delete-cancel={card.id}
                          onClick={() => setConfirmDeleteId(null)}
                        >
                          {t(locale, 'oauth.sharing.giftCardDeleteCancel')}
                        </button>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </div>
        )}
      </div>
    </Modal>
    <Modal
      open={Boolean(previewCard)}
      onCancel={() => { setPreviewCard(null); setImageActionNotice(null) }}
      centered
      footer={null}
      title={t(locale, 'oauth.sharing.giftCardPreviewTitle')}
      className="ft-sharing-modal ft-sharing-giftcard-preview-modal"
      destroyOnHidden
    >
      {previewCard && (
        <div className="ft-sharing-modal-body ft-sharing-giftcard-preview" data-ft-sharing-giftcard-preview-modal="1">
          <canvas
            ref={previewCanvasRef}
            className="ft-sharing-giftcard-canvas ft-sharing-giftcard-preview-canvas"
            data-ft-sharing-giftcard-preview-canvas="1"
            width={1200}
            height={756}
          />
          <div className="ft-sharing-giftcard-face-picker" data-ft-sharing-giftcard-modal-faces="1">
            {GIFT_CARD_FACES.map((face) => (
              <button
                key={face.id}
                type="button"
                className="ft-sharing-giftcard-face-swatch"
                data-ft-sharing-giftcard-modal-face={face.id}
                aria-pressed={selectedFaceId === face.id}
                aria-label={t(locale, face.labelKey)}
                title={t(locale, face.labelKey)}
                style={{ background: giftCardFaceGradient(face) }}
                onClick={() => setSelectedFaceId(face.id)}
              />
            ))}
          </div>
          <div className="ft-sharing-giftcard-toggles">
            <label className="ft-sharing-confirm">
              <input
                type="checkbox"
                data-ft-sharing-giftcard-hide-amount="1"
                checked={previewHideAmount}
                onChange={(e) => setPreviewHideAmount(e.target.checked)}
              />
              <span>{t(locale, 'oauth.sharing.giftCardHideAmount')}</span>
            </label>
            <label className="ft-sharing-confirm">
              <input
                type="checkbox"
                data-ft-sharing-giftcard-mask-code="1"
                checked={previewMaskCode}
                onChange={(e) => setPreviewMaskCode(e.target.checked)}
              />
              <span>{t(locale, 'oauth.sharing.giftCardMaskCode')}</span>
            </label>
          </div>
          <div className="ft-sharing-giftcard-actions">
            <button
              type="button"
              className="ft-oauth-btn ft-oauth-btn-primary"
              data-ft-sharing-giftcard-modal-download="1"
              onClick={() => {
                void handleDownloadGiftCardPng(previewCanvasRef.current, previewCard, selectedFaceId, {
                  hideAmount: previewHideAmount,
                  maskCode: previewMaskCode,
                })
              }}
            >
              {t(locale, 'oauth.sharing.giftCardDownloadPng')}
            </button>
            <button
              type="button"
              className="ft-oauth-btn ft-oauth-btn-ghost"
              data-ft-sharing-giftcard-modal-share-image="1"
              onClick={() => {
                void handleShareOrCopyGiftCardImage(previewCanvasRef.current, previewCard, selectedFaceId, {
                  hideAmount: previewHideAmount,
                  maskCode: previewMaskCode,
                })
              }}
            >
              {t(locale, 'oauth.sharing.giftCardShareImage')}
            </button>
            <button
              type="button"
              className="ft-oauth-btn ft-oauth-btn-ghost"
              data-ft-sharing-giftcard-modal-copy-text="1"
              onClick={() => { void handleCopyGiftCardShareText(previewCard, previewHideAmount) }}
            >
              {t(locale, 'oauth.sharing.giftCardCopyShareText')}
            </button>
            <button
              type="button"
              className="ft-oauth-btn ft-oauth-btn-ghost"
              data-ft-sharing-giftcard-modal-copy-link="1"
              onClick={() => { void handleCopyGiftCardRedeemLink(previewCard) }}
            >
              {t(locale, 'oauth.sharing.giftCardCopyRedeemLink')}
            </button>
          </div>
          {imageActionNotice && (
            <div className="ft-sharing-giftcard-notice" data-ft-sharing-giftcard-modal-notice="1" role="status">
              {imageActionNotice}
            </div>
          )}
        </div>
      )}
    </Modal>
    </>
  )
}
