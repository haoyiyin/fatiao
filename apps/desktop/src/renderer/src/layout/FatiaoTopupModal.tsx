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
  formatFeePercent,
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
  // Late async answers must not overwrite a newer phase or a closed modal.
  const openRef = useRef(open)
  const notifiedOrderRef = useRef<string | null>(null)

  useEffect(() => {
    openRef.current = open
    if (!open) return
    let cancelled = false
    setCatalog(null)
    setPhase('loading')
    setActivePackId(null)
    setActiveOrderId(null)
    setCreditedUsd(null)
    setErrorText(null)
    notifiedOrderRef.current = null

    const loadPacks = window.api?.steamMicrotxnPacks
    if (typeof loadPacks !== 'function') {
      setPhase('error')
      setErrorText(t(locale, 'oauth.fatiao.topup.error.generic'))
      return
    }
    void Promise.resolve(loadPacks())
      .then((raw) => {
        if (cancelled) return
        const next = normalizePacksCatalog(raw)
        if (!next) {
          setPhase('error')
          setErrorText(t(locale, 'oauth.fatiao.topup.loadError'))
          return
        }
        setCatalog(next)
        setPhase('idle')
      })
      .catch(() => {
        if (cancelled) return
        setPhase('error')
        setErrorText(t(locale, 'oauth.fatiao.topup.loadError'))
      })
    return () => {
      cancelled = true
    }
  }, [open, locale])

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
      setPhase('succeeded')
      setCreditedUsd(amount ?? fallbackAmount)
      setActiveOrderId(orderId)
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
          setPhase('error')
          setErrorText(errorTextFor(event.code ?? event.message ?? ''))
        }
        return
      }
      if (event.orderId) setActiveOrderId(event.orderId)
      switch (event.status) {
        case 'succeeded':
          markSucceeded(event.orderId ?? activeOrderId, event.creditedUsd, fallbackAmount)
          break
        case 'cancelled':
          setPhase('cancelled')
          setActiveOrderId(null)
          break
        case 'awaiting_overlay':
          setPhase('awaiting_overlay')
          break
        case 'finalizing':
          setPhase('finalizing')
          break
        case 'initiating':
          setPhase('initiating')
          break
        case 'loading':
          setPhase('loading')
          break
        case 'error':
          setPhase('error')
          setErrorText(errorTextFor(event.code ?? event.message ?? ''))
          break
        default:
          setPhase(event.status)
          break
      }
    },
    [activeOrderId, errorTextFor, markSucceeded],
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
      setActivePackId(pack.packId)
      setActiveOrderId(null)
      setCreditedUsd(null)
      setErrorText(null)
      setPhase('initiating')
      const start = window.api?.steamMicrotxnStart
      if (typeof start !== 'function') {
        setPhase('error')
        setErrorText(t(locale, 'oauth.fatiao.topup.error.generic'))
        return
      }
      try {
        const raw = await start({
          packId: pack.packId,
          language: steamLanguageFromLocale(locale),
        })
        if (!openRef.current) return
        const result = projectStartResult(raw)
        if (!result.ok) {
          setPhase('error')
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
        if (!result.status && result.orderId) setPhase('awaiting_overlay')
      } catch (error) {
        if (!openRef.current) return
        setPhase('error')
        setErrorText(errorTextFor(error instanceof Error ? error.message : String(error)))
      }
    },
    [applyStatus, errorTextFor, locale],
  )

  const cancelOrder = useCallback(
    async (orderId: string | null) => {
      const cancel = window.api?.steamMicrotxnCancel
      if (typeof cancel === 'function') {
        try {
          await cancel(orderId ?? undefined)
        } catch {
          /* a cancel is best-effort: the host expires the order anyway */
        }
      }
      setPhase('cancelled')
      setActiveOrderId(null)
    },
    [],
  )

  const handleCancel = useCallback(() => {
    void cancelOrder(activeOrderId)
  }, [activeOrderId, cancelOrder])

  const handleFinalize = useCallback(async () => {
    if (!activeOrderId) return
    setPhase('finalizing')
    setErrorText(null)
    const finalize = window.api?.steamMicrotxnFinalize
    if (typeof finalize !== 'function') {
      setPhase('error')
      setErrorText(t(locale, 'oauth.fatiao.topup.error.generic'))
      return
    }
    try {
      const raw = await finalize(activeOrderId)
      if (!openRef.current) return
      const result = projectStartResult(raw)
      if (!result.ok) {
        setPhase('error')
        setErrorText(errorTextFor(result.message))
        return
      }
      if (result.status === 'succeeded' || result.creditedUsd) {
        markSucceeded(result.orderId ?? activeOrderId, result.creditedUsd, activePack?.creditUsd ?? null)
        return
      }
      if (result.status === 'cancelled') {
        setPhase('cancelled')
        setActiveOrderId(null)
        return
      }
      if (result.status === 'error') {
        setPhase('error')
        setErrorText(errorTextFor(result.message))
        return
      }
      // Still not settled: keep the manual check available.
      setPhase('awaiting_overlay')
    } catch (error) {
      if (!openRef.current) return
      setPhase('error')
      setErrorText(errorTextFor(error instanceof Error ? error.message : String(error)))
    }
  }, [activeOrderId, activePack?.creditUsd, errorTextFor, locale, markSucceeded])

  const handleClose = useCallback(() => {
    if (phase === 'awaiting_overlay' || phase === 'initiating') {
      const cancel = window.api?.steamMicrotxnCancel
      if (typeof cancel === 'function') {
        try {
          void cancel(activeOrderId ?? undefined)
        } catch {
          /* best-effort */
        }
      }
    }
    onClose()
  }, [activeOrderId, onClose, phase])

  const balanceDisplay = balanceView
    ? formatUsdAmount(balanceView.availableUsd)
    : t(locale, 'oauth.quota.unavailable')
  const feePercent = formatFeePercent(catalog?.platformFeeBps ?? 0)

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
              // only a grossed-up pack shows the charge and the fee subtitle.
              const feeMarkup = hasPackFeeMarkup(pack)
              return (
                <button
                  key={pack.packId}
                  type="button"
                  className={`ft-topup-pack${activePackId === pack.packId ? ' ft-topup-pack--active' : ''}`}
                  data-ft-topup-pack={pack.packId}
                  disabled={!packsEnabled || busy}
                  onClick={() => { void handleSelectPack(pack) }}
                >
                  <span className="ft-topup-pack-credit" data-ft-topup-pack-credit={pack.packId}>{pack.creditUsd}</span>
                  {feeMarkup && (
                    <span className="ft-topup-pack-charge" data-ft-topup-pack-charge={pack.packId}>{pack.chargeUsd}</span>
                  )}
                  {feeMarkup && (
                    <span className="ft-topup-pack-fee" data-ft-topup-pack-fee={pack.packId}>
                      {t(locale, 'oauth.fatiao.topup.feeNote', { percent: feePercent })}
                    </span>
                  )}
                  {pack.description && <span className="ft-topup-pack-desc">{pack.description}</span>}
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
              onClick={() => { void window.api?.modelAuthOAuthOpenExternal?.(buildFatiaoWebUrl('/models', locale)) }}
            >
              {t(locale, 'oauth.fatiao.links.viewPricing')} →
            </button>
            <button
              type="button"
              className="ft-fatiao-web-link"
              data-ft-topup-billing-link="1"
              onClick={() => { void window.api?.modelAuthOAuthOpenExternal?.(buildFatiaoWebUrl('/docs', locale, 'billing')) }}
            >
              {t(locale, 'oauth.fatiao.links.billingGuide')} →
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

        {phase === 'error' && errorText && (
          <div className="ft-topup-status ft-topup-status--error" data-ft-topup-status="error" aria-live="polite">
            <span className="ft-topup-status-text" data-ft-topup-error="1">{errorText}</span>
          </div>
        )}
      </div>
    </Modal>
  )
}

export default FatiaoTopupModal
