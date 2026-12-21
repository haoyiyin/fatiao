/**
 * FatiaoAI Steam top-up modal.
 *
 * A controlled antd `<Modal>` (never `Modal.confirm/info/...`) so it inherits the
 * ConfigProvider theme; Escape and the backdrop are owned by antd, which is why this
 * file registers NO `document` keydown listener (`layout/overlayEscape.selfcheck.mjs`
 * counts renderer-wide Escape owners).
 *
 * The pack grid and every state transition are driven by the `steamMicrotxn*` IPC
 * family. The host keeps the authoritative order; this component only reflects the
 * phase the host reports, either as the `steamMicrotxnStart` return value or as a
 * live `onSteamMicrotxnStatus` event.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Modal } from 'antd'
import { t } from '../i18n/i18n'
import { formatUsdAmount, buildFatiaoWebUrl, type FatiaoBalanceView } from './quotaRingModel'
import {
  hasPackFeeMarkup,
  normalizePacksCatalog,
  parseSteamTopupErrorCode,
  steamLanguageFromLocale,
  STEAM_TOPUP_PHASES,
  type SteamTopupPackId,
  type SteamTopupPackView,
  type SteamTopupPacksCatalog,
  type SteamTopupPhase,
} from './fatiaoTopupModalModel'

export interface FatiaoTopupModalProps {
  open: boolean
  locale: string
  balanceView: FatiaoBalanceView | null
  onClose: () => void
  onCompleted: () => void
}

interface StatusEventView {
  status: SteamTopupPhase | null
  orderId: string | null
  creditedUsd: string | null
  code: string | null
  message: string | null
}

interface MicrotxnResultView {
  ok: boolean
  status: SteamTopupPhase | null
  orderId: string | null
  creditedUsd: string | null
  message: string
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function isPhase(value: unknown): value is SteamTopupPhase {
  return typeof value === 'string' && (STEAM_TOPUP_PHASES as readonly string[]).includes(value)
}

function readText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text ? text : null
}

function readUsd(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return formatUsdAmount(value)
  const text = readText(value)
  if (!text) return null
  if (/^\$/.test(text)) return text
  const n = Number(text)
  return Number.isFinite(n) ? formatUsdAmount(n) : null
}

function displayUsd(value: unknown, fallback = '$0.00'): string {
  if (typeof value === 'number' && Number.isFinite(value)) return formatUsdAmount(value)
  const text = readText(value)
  if (!text) return fallback
  const n = Number(text.replace(/^\$/, ''))
  if (Number.isFinite(n)) return formatUsdAmount(n)
  return fallback
}

const GIFT_CARD_ERROR_CODES = [
  'E_INVALID_GIFT_CARD_CODE',
  'E_GIFT_CARD_NOT_FOUND',
  'E_GIFT_CARD_VOIDED',
  'E_GIFT_CARD_ALREADY_REDEEMED',
  'E_ACCOUNT_SUSPENDED',
  'E_RATE_LIMITED',
] as const

export function parseGiftCardErrorCode(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string' || !raw) return null
  for (const code of GIFT_CARD_ERROR_CODES) {
    if (raw.includes(code)) return code
  }
  return null
}

/** The host may wrap a status in `{ ok, value: {...} }` or send it bare. */
function projectStatusEvent(raw: unknown): StatusEventView {
  const outer = asRecord(raw)
  const inner = asRecord(outer?.value)
  const pick = (key: string): unknown => inner?.[key] ?? outer?.[key]
  return {
    status: isPhase(pick('status')) ? (pick('status') as SteamTopupPhase) : isPhase(pick('phase')) ? (pick('phase') as SteamTopupPhase) : null,
    orderId: readText(pick('orderId') ?? pick('order_id')),
    creditedUsd: readUsd(pick('creditedUsd') ?? pick('credited_usd')),
    code: readText(pick('code')),
    message: readText(pick('message')),
  }
}

function projectStartResult(raw: unknown): MicrotxnResultView {
  const outer = asRecord(raw)
  const inner = asRecord(outer?.value)
  const pick = (key: string): unknown => inner?.[key] ?? outer?.[key]
  const status = pick('status')
  return {
    ok: outer?.ok !== false,
    status: isPhase(status) ? status : null,
    orderId: readText(pick('orderId') ?? pick('order_id')),
    creditedUsd: readUsd(pick('creditedUsd') ?? pick('credited_usd')),
    message: readText(pick('message')) ?? readText(pick('code')) ?? '',
  }
}

export function FatiaoTopupModal({
  open,
  locale,
  balanceView,
  onClose,
  onCompleted,
}: FatiaoTopupModalProps): JSX.Element | null {
  const [catalog, setCatalog] = useState<SteamTopupPacksCatalog | null>(null)
  const [phase, setPhase] = useState<SteamTopupPhase>('idle')
  const [activePackId, setActivePackId] = useState<SteamTopupPackId | null>(null)
  const [activeOrderId, setActiveOrderId] = useState<string | null>(null)
  const [creditedUsd, setCreditedUsd] = useState<string | null>(null)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [giftCardCode, setGiftCardCode] = useState('')
  const [giftCardBusy, setGiftCardBusy] = useState(false)
  const [giftCardStatus, setGiftCardStatus] = useState<{ kind: 'succeeded' | 'error'; text: string } | null>(null)
  // Late async answers must not overwrite a newer phase or a closed modal.
  const openRef = useRef(open)
  const phaseRef = useRef<SteamTopupPhase>(phase)
  const attemptSeqRef = useRef(0)
  const notifiedOrderRef = useRef<string | null>(null)
  const activeOrderIdRef = useRef<string | null>(null)
  const selectInFlightRef = useRef(false)
  const setPhaseTracked = useCallback((next: SteamTopupPhase) => {
    phaseRef.current = next
    setPhase(next)
  }, [])
  const setActiveOrderIdTracked = useCallback((next: string | null) => {
    activeOrderIdRef.current = next
    setActiveOrderId(next)
  }, [])

  const loadPacks = useCallback(async () => {
    const attempt = ++attemptSeqRef.current
    setCatalog(null)
    setPhaseTracked('loading')
    setActivePackId(null)
    setActiveOrderIdTracked(null)
    setCreditedUsd(null)
    setErrorText(null)
    notifiedOrderRef.current = null

    const fetchPacks = window.api?.steamMicrotxnPacks
    if (typeof fetchPacks !== 'function') {
      if (!openRef.current || attempt !== attemptSeqRef.current) return
      setPhaseTracked('error')
      setErrorText(t(locale, 'oauth.fatiao.topup.error.generic'))
      return
    }
    try {
      const raw = await fetchPacks()
      if (!openRef.current || attempt !== attemptSeqRef.current) return
      const next = normalizePacksCatalog(raw)
      if (!next) {
        setPhaseTracked('error')
        setErrorText(t(locale, 'oauth.fatiao.topup.loadError'))
        return
      }
      setCatalog(next)
      setPhaseTracked('idle')
    } catch {
      if (!openRef.current || attempt !== attemptSeqRef.current) return
      setPhaseTracked('error')
      setErrorText(t(locale, 'oauth.fatiao.topup.loadError'))
    }
  }, [locale, setActiveOrderIdTracked, setPhaseTracked])

  useEffect(() => {
    openRef.current = open
    attemptSeqRef.current += 1
    if (!open) return
    void loadPacks()
    return () => {
      openRef.current = false
    }
  }, [open, loadPacks])

  useEffect(() => {
    setGiftCardCode('')
    setGiftCardBusy(false)
    setGiftCardStatus(null)
  }, [open])

  // Closing / unmounting while an order is still live must release the host's
  // 5-minute lockout. `succeeded` and `cancelled` are the only terminal states.
  useEffect(() => () => {
    const orderId = activeOrderIdRef.current
    const currentPhase = phaseRef.current
    if (!orderId || currentPhase === 'succeeded' || currentPhase === 'cancelled') return
    const cancel = window.api?.steamMicrotxnCancel
    if (typeof cancel !== 'function') return
    try {
      void cancel(orderId)
    } catch {
      /* best-effort: the host expires the order anyway */
    }
  }, [])

  const errorTextFor = useCallback(
    (raw: string): string => {
      const code = parseSteamTopupErrorCode(raw)
      if (code) return t(locale, `oauth.fatiao.topup.error.${code}`)
      const trimmed = raw.replace(/^Error:\s*/i, '').trim()
      return trimmed || t(locale, 'oauth.fatiao.topup.error.generic')
    },
    [locale],
  )

  const markSucceeded = useCallback(
    (orderId: string | null, amount: string | null, fallbackAmount: string | null) => {
      setPhaseTracked('succeeded')
      setCreditedUsd(amount ?? fallbackAmount)
      setActiveOrderIdTracked(orderId)
      const key = orderId ?? 'unknown'
      if (notifiedOrderRef.current !== key) {
        notifiedOrderRef.current = key
        onCompleted()
      }
    },
    [onCompleted],
  )

  const applyStatus = useCallback(
    (event: StatusEventView, fallbackAmount: string | null) => {
      if (!event.status) {
        if (event.code || event.message) {
          setPhaseTracked('error')
          setErrorText(errorTextFor(event.code ?? event.message ?? ''))
        }
        return
      }
      if (event.orderId) setActiveOrderIdTracked(event.orderId)
      switch (event.status) {
        case 'succeeded':
          markSucceeded(event.orderId ?? activeOrderId, event.creditedUsd, fallbackAmount)
          break
        case 'cancelled':
          setPhaseTracked('cancelled')
          setActiveOrderIdTracked(null)
          break
        case 'awaiting_overlay':
          setPhaseTracked('awaiting_overlay')
          break
        case 'finalizing':
          setPhaseTracked('finalizing')
          break
        case 'initiating':
          setPhaseTracked('initiating')
          break
        case 'loading':
          setPhaseTracked('loading')
          break
        case 'error':
          setPhaseTracked('error')
          setErrorText(errorTextFor(event.code ?? event.message ?? ''))
          break
        default:
          setPhaseTracked(event.status)
          break
      }
    },
    [activeOrderId, errorTextFor, markSucceeded, setActiveOrderIdTracked],
  )

  useEffect(() => {
    if (!open) return
    const subscribe = window.api?.onSteamMicrotxnStatus
    if (typeof subscribe !== 'function') return
    const unsubscribe = subscribe((raw) => {
      if (!openRef.current) return
      applyStatus(projectStatusEvent(raw), null)
    })
    return () => {
      if (typeof unsubscribe === 'function') unsubscribe()
    }
  }, [open, applyStatus])

  const activePack = catalog?.packs.find((pack) => pack.packId === activePackId) ?? null
  const busy = phase === 'initiating' || phase === 'awaiting_overlay' || phase === 'finalizing'
  const packsEnabled = Boolean(catalog?.enabled)

  const handleSelectPack = useCallback(
    async (pack: SteamTopupPackView) => {
      // Synchronous guard: a rapid double-click can fire twice before React
      // commits `disabled={busy}`, which would start two host orders.
      if (selectInFlightRef.current) return
      selectInFlightRef.current = true
      try {
        const attempt = ++attemptSeqRef.current
        setActivePackId(pack.packId)
        setActiveOrderIdTracked(null)
        setCreditedUsd(null)
        setErrorText(null)
        setPhaseTracked('initiating')
        const start = window.api?.steamMicrotxnStart
        if (typeof start !== 'function') {
          setPhaseTracked('error')
          setErrorText(t(locale, 'oauth.fatiao.topup.error.generic'))
          return
        }
        try {
          const raw = await start({
            packId: pack.packId,
            language: steamLanguageFromLocale(locale),
          })
          if (!openRef.current || attempt !== attemptSeqRef.current) return
          const result = projectStartResult(raw)
          if (!result.ok) {
            setPhaseTracked('error')
            setErrorText(errorTextFor(result.message))
            return
          }
          applyStatus(
            {
              status: result.status,
              orderId: result.orderId,
              creditedUsd: result.creditedUsd,
              code: null,
              message: result.message || null,
            },
            pack.creditUsd,
          )
          if (!result.status && result.orderId) setPhaseTracked('awaiting_overlay')
        } catch (error) {
          if (!openRef.current || attempt !== attemptSeqRef.current) return
          setPhaseTracked('error')
          setErrorText(errorTextFor(error instanceof Error ? error.message : String(error)))
        }
      } finally {
        selectInFlightRef.current = false
      }
    },
    [applyStatus, errorTextFor, locale, setActiveOrderIdTracked, setPhaseTracked],
  )

  const cancelOrder = useCallback(
    async (orderId: string | null) => {
      const attempt = ++attemptSeqRef.current
      const cancel = window.api?.steamMicrotxnCancel
      if (typeof cancel === 'function') {
        try {
          await cancel(orderId ?? undefined)
        } catch {
          /* a cancel is best-effort: the host expires the order anyway */
        }
      }
      if (!openRef.current || attempt !== attemptSeqRef.current) return
      if (phaseRef.current === 'succeeded') return
      setPhaseTracked('cancelled')
      setActiveOrderIdTracked(null)
    },
    [setActiveOrderIdTracked, setPhaseTracked],
  )

  const handleCancel = useCallback(() => {
    void cancelOrder(activeOrderId)
  }, [activeOrderId, cancelOrder])

  const handleFinalize = useCallback(async () => {
    if (!activeOrderId) return
    const attempt = attemptSeqRef.current
    setPhaseTracked('finalizing')
    setErrorText(null)
    const failNonTerminal = (rawMessage: string): void => {
      // The host order is still live (and holds the 5-minute lockout), so keep
      // Cancel + Verify on screen and show the failure as a banner instead of
      // dropping into the terminal `error` phase that removes both buttons.
      setErrorText(errorTextFor(rawMessage))
      if (activeOrderIdRef.current) {
        setPhaseTracked('awaiting_overlay')
      } else {
        setPhaseTracked('error')
      }
    }
    const finalize = window.api?.steamMicrotxnFinalize
    if (typeof finalize !== 'function') {
      failNonTerminal(t(locale, 'oauth.fatiao.topup.error.generic'))
      return
    }
    try {
      const raw = await finalize(activeOrderId)
      if (!openRef.current || attempt !== attemptSeqRef.current) return
      const result = projectStartResult(raw)
      if (!result.ok) {
        failNonTerminal(result.message)
        return
      }
      if (result.status === 'succeeded' || result.creditedUsd) {
        markSucceeded(result.orderId ?? activeOrderId, result.creditedUsd, activePack?.creditUsd ?? null)
        return
      }
      if (result.status === 'cancelled') {
        setPhaseTracked('cancelled')
        setActiveOrderIdTracked(null)
        return
      }
      if (result.status === 'error') {
        failNonTerminal(result.message)
        return
      }
      // Still not settled: keep the manual check available.
      setPhaseTracked('awaiting_overlay')
    } catch (error) {
      if (!openRef.current || attempt !== attemptSeqRef.current) return
      failNonTerminal(error instanceof Error ? error.message : String(error))
    }
  }, [activeOrderId, activePack?.creditUsd, errorTextFor, locale, markSucceeded, setActiveOrderIdTracked, setPhaseTracked])

  const handleClose = useCallback(() => {
    const orderId = activeOrderIdRef.current
    const currentPhase = phaseRef.current
    if (orderId && currentPhase !== 'succeeded' && currentPhase !== 'cancelled') {
      const cancel = window.api?.steamMicrotxnCancel
      if (typeof cancel === 'function') {
        try {
          void cancel(orderId)
        } catch {
          /* best-effort */
        }
      }
      activeOrderIdRef.current = null
    }
    onClose()
  }, [onClose])

  const giftCardErrorMessage = useCallback(
    (raw: unknown): string => {
      const outer = asRecord(raw)
      const inner = asRecord(outer?.value)
      const codeText = readText(outer?.fatiaoCode) ?? readText(inner?.fatiaoCode)
      const messageText =
        readText(outer?.message) ?? readText(inner?.message) ?? readText(outer?.error) ?? readText(inner?.error)
      const code = (codeText && (GIFT_CARD_ERROR_CODES as readonly string[]).includes(codeText) ? codeText : null)
        ?? parseGiftCardErrorCode(codeText ?? '')
        ?? parseGiftCardErrorCode(messageText ?? '')
      if (code) return t(locale, `oauth.fatiao.topup.giftCard.error.${code}`)
      return t(locale, 'oauth.fatiao.topup.giftCard.error.generic')
    },
    [locale],
  )

  const handleRedeemGiftCard = useCallback(async () => {
    const code = giftCardCode.trim()
    if (!code || giftCardBusy) return
    setGiftCardBusy(true)
    setGiftCardStatus(null)
    const redeem = window.api?.modelAuthFatiaoAiRedeemGiftCard
    if (typeof redeem !== 'function') {
      if (openRef.current) {
        setGiftCardBusy(false)
        setGiftCardStatus({ kind: 'error', text: t(locale, 'oauth.fatiao.topup.giftCard.error.generic') })
      }
      return
    }
    try {
      const raw = await redeem({ code })
      if (!openRef.current) return
      const outer = asRecord(raw)
      if (outer?.ok === false) {
        setGiftCardStatus({ kind: 'error', text: giftCardErrorMessage(raw) })
        return
      }
      const value = asRecord(outer?.value) ?? asRecord(raw)
      const redemption = asRecord(value?.redemption) ?? asRecord(value?.redemptionInfo)
      const balance = asRecord(value?.balance) ?? asRecord(value?.wallet)
      const amount = displayUsd(
        redemption?.amountUsd ?? redemption?.amount_usd ?? value?.amountUsd ?? value?.amount_usd,
      )
      const newBalance = displayUsd(
        balance?.availableUsd ?? balance?.available_usd ?? value?.balanceUsd ?? value?.balance_usd,
        '-',
      )
      setGiftCardCode('')
      setGiftCardStatus({
        kind: 'succeeded',
        text: t(locale, 'oauth.fatiao.topup.giftCard.succeeded', { amount, balance: newBalance }),
      })
      onCompleted()
    } catch (error) {
      if (!openRef.current) return
      const message = error instanceof Error ? error.message : String(error)
      const code = parseGiftCardErrorCode(message)
      setGiftCardStatus({
        kind: 'error',
        text: code ? t(locale, `oauth.fatiao.topup.giftCard.error.${code}`) : t(locale, 'oauth.fatiao.topup.giftCard.error.generic'),
      })
    } finally {
      if (openRef.current) setGiftCardBusy(false)
    }
  }, [giftCardBusy, giftCardCode, giftCardErrorMessage, locale, onCompleted])

  const balanceDisplay = balanceView
    ? formatUsdAmount(balanceView.availableUsd)
    : t(locale, 'oauth.quota.unavailable')

  return (
    <Modal
      open={open}
      title={t(locale, 'oauth.fatiao.topup.title')}
      footer={null}
      centered
      destroyOnClose
      onCancel={handleClose}
      width={520}
    >
      <div className="ft-topup-body" data-ft-topup-body="1">
        <div className="ft-topup-head">
          <div className="ft-topup-balance" data-ft-topup-balance="1">
            <span className="ft-topup-balance-label">{t(locale, 'oauth.fatiao.topup.balance')}</span>
            <span className="ft-topup-balance-amount" data-ft-topup-balance-amount="1">{balanceDisplay}</span>
          </div>
          {catalog?.sandbox && (
            <span className="ft-topup-sandbox" data-ft-topup-sandbox="1">{t(locale, 'oauth.fatiao.topup.sandbox')}</span>
          )}
        </div>

        {balanceView?.bonusStatus === 'stage1_granted' && (
          <div className="ft-topup-stage1" data-ft-topup-stage1="1">
            {t(locale, 'oauth.fatiao.topup.stage1Hint', { amount: formatUsdAmount(balanceView.pendingUsd) })}
          </div>
        )}

        {catalog && !catalog.enabled && (
          <div className="ft-topup-notice" data-ft-topup-disabled="1">{t(locale, 'oauth.fatiao.topup.disabled')}</div>
        )}

        {phase === 'loading' && (
          <div className="ft-topup-loading" data-ft-topup-loading="1">{t(locale, 'oauth.fatiao.topup.loading')}</div>
        )}

        {catalog && catalog.packs.length > 0 && (
          <div className="ft-topup-grid" data-ft-topup-grid="1">
            {catalog.packs.map((pack) => {
              // 1:1 face-value packs (`chargeCents === creditCents`) show one price;
              // only a grossed-up pack shows the pay price, credited amount and fee note.
              const feeMarkup = hasPackFeeMarkup(pack)
              return (
                <button
                  key={pack.packId}
                  type="button"
                  className={`ft-topup-pack${feeMarkup ? ' ft-topup-pack--markup' : ''}${activePackId === pack.packId ? ' ft-topup-pack--active' : ''}`}
                  data-ft-topup-pack={pack.packId}
                  disabled={!packsEnabled || busy}
                  onClick={() => { void handleSelectPack(pack) }}
                >
                  {feeMarkup && (
                    <span className="ft-topup-pack-charge" data-ft-topup-pack-charge={pack.packId}>
                      {t(locale, 'oauth.fatiao.topup.payAmount', { amount: pack.chargeUsd })}
                    </span>
                  )}
                  {feeMarkup && (
                    <span className="ft-topup-pack-credit" data-ft-topup-pack-credit={pack.packId}>
                      {t(locale, 'oauth.fatiao.topup.creditAmount', { amount: pack.creditUsd })}
                    </span>
                  )}
                  {feeMarkup && (
                    <span className="ft-topup-pack-fee" data-ft-topup-pack-fee={pack.packId}>
                      {t(locale, 'oauth.fatiao.topup.feeNote')}
                    </span>
                  )}
                  {!feeMarkup && (
                    <span className="ft-topup-pack-credit" data-ft-topup-pack-credit={pack.packId}>{pack.creditUsd}</span>
                  )}
                  {!feeMarkup && pack.description && <span className="ft-topup-pack-desc">{pack.description}</span>}
                </button>
              )
            })}
          </div>
        )}

        {catalog && catalog.packs.length > 0 && (
          <div className="ft-topup-web-links" data-ft-topup-web-links="1">
            <button
              type="button"
              className="ft-fatiao-web-link"
              data-ft-topup-pricing-link="1"
              onClick={() => { void window.api?.modelAuthOAuthOpenExternal?.(buildFatiaoWebUrl('/price', locale)) }}
            >
              {t(locale, 'oauth.fatiao.links.viewPricing')} <span className="ft-dir-arrow" aria-hidden="true">→</span>
            </button>
            <button
              type="button"
              className="ft-fatiao-web-link"
              data-ft-topup-billing-link="1"
              onClick={() => { void window.api?.modelAuthOAuthOpenExternal?.(buildFatiaoWebUrl('/docs', locale, 'billing')) }}
            >
              {t(locale, 'oauth.fatiao.links.billingGuide')} <span className="ft-dir-arrow" aria-hidden="true">→</span>
            </button>
          </div>
        )}

        {(phase === 'initiating' || phase === 'finalizing') && (
          <div className="ft-topup-status" data-ft-topup-status={phase} aria-live="polite">
            <span className="ft-topup-status-text">
              {phase === 'initiating'
                ? t(locale, 'oauth.fatiao.topup.initiating')
                : t(locale, 'oauth.fatiao.topup.finalizing')}
            </span>
          </div>
        )}

        {phase === 'awaiting_overlay' && (
          <div className="ft-topup-status" data-ft-topup-status="awaiting_overlay" aria-live="polite">
            <span className="ft-topup-status-text">{t(locale, 'oauth.fatiao.topup.awaitingOverlay')}</span>
            <div className="ft-topup-status-actions">
              <button type="button" className="ft-oauth-btn" data-ft-topup-cancel="1" onClick={handleCancel}>
                {t(locale, 'oauth.fatiao.topup.cancel')}
              </button>
              {activeOrderId && (
                <button type="button" className="ft-oauth-btn ft-oauth-btn-primary" data-ft-topup-finalize="1" onClick={() => { void handleFinalize() }}>
                  {t(locale, 'oauth.fatiao.topup.finalize')}
                </button>
              )}
            </div>
          </div>
        )}

        {phase === 'succeeded' && (
          <div className="ft-topup-status ft-topup-status--ok" data-ft-topup-status="succeeded" aria-live="polite">
            <span className="ft-topup-status-text" data-ft-topup-credited="1">
              {t(locale, 'oauth.fatiao.topup.succeeded', { amount: creditedUsd ?? activePack?.creditUsd ?? '$0.00' })}
            </span>
            <div className="ft-topup-status-actions">
              <button type="button" className="ft-oauth-btn" data-ft-topup-close="1" onClick={handleClose}>
                {t(locale, 'oauth.fatiao.topup.close')}
              </button>
            </div>
          </div>
        )}

        {phase === 'cancelled' && (
          <div className="ft-topup-status" data-ft-topup-status="cancelled" aria-live="polite">
            <span className="ft-topup-status-text">{t(locale, 'oauth.fatiao.topup.cancelled')}</span>
          </div>
        )}

        {errorText && (phase === 'error' || phase === 'awaiting_overlay') && (
          <div
            className="ft-topup-status ft-topup-status--error"
            data-ft-topup-status={phase === 'error' ? 'error' : undefined}
            aria-live="polite"
          >
            <span className="ft-topup-status-text" data-ft-topup-error="1">{errorText}</span>
            {phase === 'error' && !catalog && (
              <div className="ft-topup-status-actions">
                <button
                  type="button"
                  className="ft-oauth-btn"
                  data-ft-topup-retry="1"
                  onClick={() => { void loadPacks() }}
                >
                  {t(locale, 'output.workspace.retry')}
                </button>
              </div>
            )}
          </div>
        )}

        <div className="ft-topup-giftcard" data-ft-topup-giftcard="1">
          <div className="ft-topup-giftcard-title">{t(locale, 'oauth.fatiao.topup.giftCard.title')}</div>
          <div className="ft-topup-giftcard-desc">{t(locale, 'oauth.fatiao.topup.giftCard.description')}</div>
          <label className="ft-topup-giftcard-field">
            <span>{t(locale, 'oauth.fatiao.topup.giftCard.codeLabel')}</span>
            <span className="ft-topup-giftcard-row">
              <input
                type="text"
                className="ft-topup-giftcard-input"
                data-ft-topup-giftcard-code="1"
                value={giftCardCode}
                placeholder="FTGC-XXXX-XXXX-XXXX-XXXX"
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => setGiftCardCode(e.target.value)}
              />
              <button
                type="button"
                className="ft-oauth-btn ft-oauth-btn-primary"
                data-ft-topup-giftcard-submit="1"
                disabled={!giftCardCode.trim() || giftCardBusy}
                onClick={() => { void handleRedeemGiftCard() }}
              >
                {giftCardBusy
                  ? t(locale, 'oauth.fatiao.topup.giftCard.redeeming')
                  : t(locale, 'oauth.fatiao.topup.giftCard.submit')}
              </button>
            </span>
          </label>
          {giftCardStatus && (
            <div
              className={`ft-topup-giftcard-status ft-topup-giftcard-status--${giftCardStatus.kind}`}
              data-ft-topup-giftcard-status={giftCardStatus.kind}
              role={giftCardStatus.kind === 'error' ? 'alert' : 'status'}
              aria-live="polite"
            >
              {giftCardStatus.text}
            </div>
          )}
        </div>
      </div>
    </Modal>
  )
}

export default FatiaoTopupModal
