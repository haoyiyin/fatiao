import { Button, Modal, Space, Tag, Typography } from 'antd'
import type { AppLocale } from '../i18n/i18n'
import { t } from '../i18n/i18n'

export type ApprovalPrompt = {
  requestId: string
  sessionId: string
  runId: string
  toolName: string
  args?: unknown
  risk?: string
  title?: string
}

type Props = {
  prompt: ApprovalPrompt | null
  locale: AppLocale
  onResolve: (
    opts:
      | { requestId: string; approved: boolean }
      | { sessionId: string; runId: string; approved: boolean; all: true },
  ) => void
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
  if (!prompt) return <></>

  const handleApprove = () => {
    onResolve({ requestId: prompt.requestId, approved: true })
  }

  const handleReject = () => {
    onResolve({ requestId: prompt.requestId, approved: false })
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
      title={t(locale, 'approval.title')}
      onCancel={handleReject}
      destroyOnClose
      maskClosable={false}
      keyboard
      width={520}
      footer={
        <Space wrap>
          <Button onClick={handleRejectAll}>{t(locale, 'approval.rejectAll')}</Button>
          <Button onClick={handleReject}>{t(locale, 'approval.reject')}</Button>
          <Button type="primary" onClick={handleApprove}>
            {t(locale, 'approval.approve')}
          </Button>
          <Button type="primary" onClick={handleApproveAll}>
            {t(locale, 'approval.approveAll')}
          </Button>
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
      </Space>
    </Modal>
  )
}
