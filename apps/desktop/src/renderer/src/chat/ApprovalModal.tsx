import { useEffect, useRef, useState } from 'react'
import { App, Button, Modal, Space, Tag, Typography } from 'antd'
import type { AppLocale, MessageKey } from '../i18n/i18n'
import { t } from '../i18n/i18n'

export type EscalationRequest = {
  requestedMode: 'read-only' | 'workspace-write' | 'danger-full-access'
  justification: string
  argsHash: string
}

export type ApprovalPrompt = {
  requestId: string
  sessionId: string
  runId: string
  createdAt: number
  expired?: boolean
  toolName: string
  args?: unknown
  risk?: string
  title?: string
  reason?: string
  escalation?: EscalationRequest
}

export type ApprovalResolveOpts =
  | { requestId: string; approved: boolean; escalation?: undefined }
  | { sessionId: string; runId: string; approved: boolean; all: true }
  | { requestId: string; approved: boolean; escalation: true }

// Mirrors APPROVAL_TTL_MS in apps/desktop/src/main/agent/approvalQueue.ts.
const APPROVAL_TTL_MS = 10 * 60 * 1000

type Props = {
  prompt: ApprovalPrompt | null
  locale: AppLocale
  onResolve: (opts: ApprovalResolveOpts) => void
}

function escalationModeKey(mode: EscalationRequest['requestedMode']): MessageKey {
  switch (mode) {
    case 'read-only':
      return 'approval.modeReadOnly'
    case 'workspace-write':
      return 'approval.modeWorkspaceWrite'
    case 'danger-full-access':
      return 'approval.modeDangerFullAccess'
  }
}

function riskColor(risk?: string): string | undefined {
  switch (risk) {
    case 'secret':
      return 'red'
    case 'mutate':
      return 'orange'
    case 'network':
      return 'blue'
    case 'input':
      return 'purple'
    default:
      return undefined
  }
}

function safeTruncatedArgs(args: unknown, maxLen = 800): string {
  if (args === undefined || args === null) return ''
  let s: string
  try {
    s = typeof args === 'string' ? args : JSON.stringify(args)
  } catch {
    s = String(args)
  }
  return s.length > maxLen ? s.slice(0, maxLen) + '…' : s
}

export default function ApprovalModal({ prompt, locale, onResolve }: Props): JSX.Element {
  const { message } = App.useApp()
  const [remainingMs, setRemainingMs] = useState(0)
  const notifiedRef = useRef<string | null>(null)

  useEffect(() => {
    if (!prompt || notifiedRef.current === prompt.requestId) return
    const deadline = prompt.createdAt + APPROVAL_TTL_MS
    const expire = () => {
      if (notifiedRef.current === prompt.requestId) return
      notifiedRef.current = prompt.requestId
      void message.error(t(locale, 'approval.expired'))
      onResolve({ requestId: prompt.requestId, approved: false })
    }
    const tick = () => {
      const rem = deadline - Date.now()
      setRemainingMs(rem > 0 ? rem : 0)
      if (rem <= 0) expire()
    }
    tick()
    if (prompt.expired) {
      expire()
      return
    }
    const timer = window.setInterval(tick, 1000)
    return () => window.clearInterval(timer)
  }, [prompt, locale, message, onResolve])

  if (!prompt) return <></>

  const isEscalation = prompt.reason === 'escalation'

  const handleApprove = () => {
    onResolve(
      isEscalation
        ? { requestId: prompt.requestId, approved: true, escalation: true }
        : { requestId: prompt.requestId, approved: true },
    )
  }

  const handleReject = () => {
    onResolve(
      isEscalation
        ? { requestId: prompt.requestId, approved: false, escalation: true }
        : { requestId: prompt.requestId, approved: false },
    )
  }

  const handleApproveAll = () => {
    onResolve({
      sessionId: prompt.sessionId,
      runId: prompt.runId,
      approved: true,
      all: true,
    })
  }

  const handleRejectAll = () => {
    onResolve({
      sessionId: prompt.sessionId,
      runId: prompt.runId,
      approved: false,
      all: true,
    })
  }

  const argsStr = safeTruncatedArgs(prompt.args)

  return (
    <Modal
      open
      title={isEscalation ? t(locale, 'approval.escalationTitle') : t(locale, 'approval.title')}
      onCancel={handleReject}
      destroyOnClose
      maskClosable={false}
      keyboard
      width={520}
      footer={
        <Space wrap>
          {!isEscalation && (
            <Button onClick={handleRejectAll}>{t(locale, 'approval.rejectAll')}</Button>
          )}
          <Button onClick={handleReject}>{t(locale, 'approval.reject')}</Button>
          <Button type="primary" onClick={handleApprove}>
            {t(locale, 'approval.approve')}
          </Button>
          {!isEscalation && (
            <Button type="primary" onClick={handleApproveAll}>
              {t(locale, 'approval.approveAll')}
            </Button>
          )}
        </Space>
      }
    >
      <Space direction="vertical" style={{ width: '100%' }} size="small">
        {prompt.title && (
          <Typography.Paragraph style={{ marginBottom: 0, whiteSpace: 'pre-wrap' }}>
            {prompt.title}
          </Typography.Paragraph>
        )}
        <div>
          <Typography.Text strong>{t(locale, 'approval.tool')}:</Typography.Text>{' '}
          <Typography.Text code>{prompt.toolName}</Typography.Text>
        </div>
        {isEscalation && prompt.escalation && (
          <div>
            <Typography.Text strong>{t(locale, 'approval.requestedMode')}:</Typography.Text>{' '}
            <Tag color="orange">{t(locale, escalationModeKey(prompt.escalation.requestedMode))}</Tag>
          </div>
        )}
        {isEscalation && prompt.escalation?.justification && (
          <div>
            <Typography.Text strong>{t(locale, 'approval.justification')}:</Typography.Text>
            <Typography.Paragraph
              type="secondary"
              style={{ marginBottom: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-all', maxHeight: 200, overflow: 'auto' }}
            >
              {prompt.escalation.justification}
            </Typography.Paragraph>
          </div>
        )}
        {prompt.risk && (
          <div>
            <Typography.Text strong>{t(locale, 'approval.risk')}:</Typography.Text>{' '}
            <Tag color={riskColor(prompt.risk)}>{prompt.risk}</Tag>
          </div>
        )}
        {argsStr && (
          <div>
            <Typography.Text strong>{t(locale, 'approval.args')}:</Typography.Text>
            <Typography.Paragraph
              type="secondary"
              style={{ marginBottom: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-all', maxHeight: 200, overflow: 'auto' }}
              ellipsis={{ rows: 6, expandable: true, symbol: '…' }}
            >
              {argsStr}
            </Typography.Paragraph>
          </div>
        )}
        <Typography.Text type="secondary">
          {t(locale, 'approval.expiresIn', { seconds: Math.max(1, Math.ceil(remainingMs / 1000)) })}
        </Typography.Text>
      </Space>
    </Modal>
  )
}
