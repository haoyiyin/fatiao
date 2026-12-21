import { useEffect, useState } from 'react'
import { Button, Input } from 'antd'
import { SafetyCertificateOutlined } from '@ant-design/icons'
import type { ApprovalChoice, ApprovalRequestView } from '../../../main/agent/types'
import { t } from '../i18n/i18n'

interface ApprovalCardProps {
  requests: ApprovalRequestView[]
  onRespond: (requestId: string, choice: ApprovalChoice, reason?: string) => Promise<unknown> | void
  locale: string
}

export default function ApprovalCard({ requests, onRespond, locale }: ApprovalCardProps): JSX.Element | null {
  const req = requests[0]
  const [now, setNow] = useState(() => Date.now())
  const [denyReason, setDenyReason] = useState('')
  const [submittingId, setSubmittingId] = useState<string | null>(null)

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])

  useEffect(() => {
    setDenyReason('')
  }, [req?.requestId])

  if (!req) return null

  const submitting = submittingId === req.requestId
  const remainingSeconds = Math.max(0, Math.ceil((req.expiresAt - now) / 1000))

  const respond = async (choice: ApprovalChoice, reason?: string): Promise<void> => {
    if (submitting) return
    setSubmittingId(req.requestId)
    try {
      await onRespond(req.requestId, choice, reason)
    } finally {
      setSubmittingId((cur) => (cur === req.requestId ? null : cur))
    }
  }

  return (
    <div className="ft-approval-card" data-ft-approval-card="1" role="alertdialog" aria-live="assertive">
      <div className="ft-approval-header">
        <SafetyCertificateOutlined className="ft-approval-header-icon" />
        <span className="ft-approval-header-title">{t(locale, 'approval.card.title')}</span>
        {requests.length > 1 && (
          <span className="ft-approval-queue-badge">{`1 / ${requests.length}`}</span>
        )}
        <span className="ft-approval-countdown">
          {t(locale, 'approval.card.expiresIn', { seconds: remainingSeconds })}
        </span>
      </div>

      {req.guardianVerdict === 'deny' && (
        <div className="ft-approval-banner ft-approval-banner--danger">
          <div>{t(locale, 'approval.card.guardianDenied')}</div>
          {req.guardianReason && <div>{req.guardianReason}</div>}
        </div>
      )}

      {req.oneShotReason && (
        <div className="ft-approval-banner ft-approval-banner--warn">
          <div>{t(locale, 'approval.card.oneShotNote')}</div>
          <div>{req.oneShotReason}</div>
        </div>
      )}

      <div className="ft-approval-body">
        <div className="ft-approval-meta">
          <span className="ft-approval-tool">{req.toolName}</span>
          {req.title && <span className="ft-approval-title">{req.title}</span>}
        </div>
        {req.description && <div className="ft-approval-desc">{req.description}</div>}
        {(req.command || req.target) && (
          <pre className="ft-approval-code">{req.command ?? req.target}</pre>
        )}
      </div>

      <Input
        className="ft-approval-reason-input"
        value={denyReason}
        onChange={(e) => setDenyReason(e.target.value)}
        placeholder={t(locale, 'approval.card.denyReasonPlaceholder')}
        maxLength={500}
        disabled={submitting}
      />

      <div className="ft-approval-actions">
        <Button type="primary" disabled={submitting} onClick={() => void respond('once')}>
          {t(locale, 'approval.card.allowOnce')}
        </Button>
        {req.allowSession && (
          <Button disabled={submitting} onClick={() => void respond('session')}>
            {t(locale, 'approval.card.allowSession')}
          </Button>
        )}
        {req.allowPermanent && (
          <Button disabled={submitting} onClick={() => void respond('always')}>
            {t(locale, 'approval.card.allowAlways')}
          </Button>
        )}
        <Button danger disabled={submitting} onClick={() => void respond('deny', denyReason)}>
          {t(locale, 'approval.card.deny')}
        </Button>
      </div>
    </div>
  )
}
