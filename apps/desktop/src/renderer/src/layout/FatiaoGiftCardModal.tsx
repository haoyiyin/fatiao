/**
 * FatiaoAI gift-card redemption modal.
 *
 * A controlled antd `<Modal>` (never `Modal.confirm/info/...`) so it inherits the
 * ConfigProvider theme and Escape/backdrop dismissal stay owned by antd. This file
 * registers NO `document` keydown listener (`layout/overlayEscape.selfcheck.mjs`
 * counts renderer-wide Escape owners).
 *
 * Redemption calls `modelAuthFatiaoAiRedeemGiftCard` and only ever surfaces the
 * localized `oauth.fatiao.topup.giftCard.error.*` mapping — raw `E_*` host codes
 * are never printed to the user.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Modal } from 'antd'
import { t } from '../i18n/i18n'
import { formatUsdAmount } from './quotaRingModel'

export interface FatiaoGiftCardModalProps {
  open: boolean
  locale: string
  onClose: () => void
  onCompleted: () => void
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function readText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text ? text : null
}

function displayUsd(value: unknown, fallback = '$0.00'): string {
  if (typeof value === 'number' && Number.isFinite(value)) return formatUsdAmount(value)
  const text = readText(value)
  if (!text) return fallback
  const n = Number(text.replace(/^\$/, ''))
  if (Number.isFinite(n)) return formatUsdAmount(n)
  return fallback
}

export const GIFT_CARD_ERROR_CODES = [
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

export function FatiaoGiftCardModal({
  open,
  locale,
  onClose,
  onCompleted,
}: FatiaoGiftCardModalProps): JSX.Element | null {
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<{ kind: 'succeeded' | 'error'; text: string } | null>(null)
  const openRef = useRef(open)

  useEffect(() => {
    openRef.current = open
    if (!open) return
    setCode('')
    setBusy(false)
    setStatus(null)
    return () => {
      openRef.current = false
    }
  }, [open])

  const giftCardErrorMessage = useCallback(
    (raw: unknown): string => {
      const outer = asRecord(raw)
      const inner = asRecord(outer?.value)
      const codeText = readText(outer?.fatiaoCode) ?? readText(inner?.fatiaoCode)
      const messageText =
        readText(outer?.message) ?? readText(inner?.message) ?? readText(outer?.error) ?? readText(inner?.error)
      const mapped = (codeText && (GIFT_CARD_ERROR_CODES as readonly string[]).includes(codeText) ? codeText : null)
        ?? parseGiftCardErrorCode(codeText ?? '')
        ?? parseGiftCardErrorCode(messageText ?? '')
      if (mapped) return t(locale, `oauth.fatiao.topup.giftCard.error.${mapped}`)
      return t(locale, 'oauth.fatiao.topup.giftCard.error.generic')
    },
    [locale],
  )

  const handleRedeem = useCallback(async () => {
    const trimmed = code.trim()
    if (!trimmed || busy) return
    setBusy(true)
    setStatus(null)
    const redeem = window.api?.modelAuthFatiaoAiRedeemGiftCard
    if (typeof redeem !== 'function') {
      if (openRef.current) {
        setBusy(false)
        setStatus({ kind: 'error', text: t(locale, 'oauth.fatiao.topup.giftCard.error.generic') })
      }
      return
    }
    try {
      const raw = await redeem({ code: trimmed })
      if (!openRef.current) return
      const outer = asRecord(raw)
      if (outer?.ok === false) {
        setStatus({ kind: 'error', text: giftCardErrorMessage(raw) })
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
      setCode('')
      setStatus({
        kind: 'succeeded',
        text: t(locale, 'oauth.fatiao.topup.giftCard.succeeded', { amount, balance: newBalance }),
      })
      onCompleted()
    } catch (error) {
      if (!openRef.current) return
      const message = error instanceof Error ? error.message : String(error)
      const mapped = parseGiftCardErrorCode(message)
      setStatus({
        kind: 'error',
        text: mapped
          ? t(locale, `oauth.fatiao.topup.giftCard.error.${mapped}`)
          : t(locale, 'oauth.fatiao.topup.giftCard.error.generic'),
      })
    } finally {
      if (openRef.current) setBusy(false)
    }
  }, [busy, code, giftCardErrorMessage, locale, onCompleted])

  return (
    <Modal
      open={open}
      onCancel={onClose}
      centered
      footer={null}
      title={t(locale, 'oauth.fatiao.topup.giftCard.title')}
      data-ft-giftcard-modal="1"
      destroyOnHidden
      className="ft-giftcard-modal"
      width={520}
    >
      <div className="ft-giftcard-body" data-ft-giftcard-body="1">
        <div className="ft-giftcard-desc">{t(locale, 'oauth.fatiao.topup.giftCard.description')}</div>
        <label className="ft-giftcard-field">
          <span>{t(locale, 'oauth.fatiao.topup.giftCard.codeLabel')}</span>
          <span className="ft-giftcard-row">
            <input
              type="text"
              className="ft-giftcard-input"
              data-ft-giftcard-code="1"
              value={code}
              placeholder="FTGC-XXXX-XXXX-XXXX-XXXX"
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => setCode(e.target.value)}
            />
            <button
              type="button"
              className="ft-oauth-btn ft-oauth-btn-primary"
              data-ft-giftcard-submit="1"
              disabled={!code.trim() || busy}
              onClick={() => { void handleRedeem() }}
            >
              {busy
                ? t(locale, 'oauth.fatiao.topup.giftCard.redeeming')
                : t(locale, 'oauth.fatiao.topup.giftCard.submit')}
            </button>
          </span>
        </label>
        {status && (
          <div
            className={`ft-giftcard-status ft-giftcard-status--${status.kind}`}
            data-ft-giftcard-status="1"
            data-ft-giftcard-status-kind={status.kind}
            role={status.kind === 'error' ? 'alert' : 'status'}
            aria-live="polite"
          >
            {status.text}
          </div>
        )}
      </div>
    </Modal>
  )
}

export default FatiaoGiftCardModal
