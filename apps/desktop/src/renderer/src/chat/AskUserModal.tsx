import { useEffect, useState } from 'react'
import { Input, Modal, Radio, Space, Typography } from 'antd'
import type { AppLocale } from '../i18n/i18n'
import { t } from '../i18n/i18n'

export type AskUserPrompt = {
  requestId: string
  sessionId: string
  runId: string
  askKind: 'select' | 'input' | 'confirm'
  title: string
  options?: string[]
  placeholder?: string
  message?: string
}

type Props = {
  prompt: AskUserPrompt | null
  locale: AppLocale
  onAnswer: (requestId: string, value: string | boolean | null) => void
}

/**
 * HITL for pi ask_user_question (RPC select/input/confirm).
 * Cancel → null so main resolves undefined (questionnaire decline).
 */
export default function AskUserModal({ prompt, locale, onAnswer }: Props): JSX.Element {
  const [custom, setCustom] = useState('')
  const [picked, setPicked] = useState<string | undefined>(undefined)

  // reset local state when request changes
  const rid = prompt?.requestId
  useEffect(() => {
    setCustom('')
    setPicked(undefined)
  }, [rid])

  if (!prompt) return <></>

  const title =
    prompt.askKind === 'confirm'
      ? prompt.title
      : prompt.askKind === 'input'
        ? prompt.title
        : prompt.title

  const handleOk = () => {
    if (prompt.askKind === 'confirm') {
      onAnswer(prompt.requestId, true)
      return
    }
    if (prompt.askKind === 'input') {
      onAnswer(prompt.requestId, custom)
      return
    }
    // select: prefer radio pick; allow free text as custom answer when typed
    if (custom.trim()) {
      onAnswer(prompt.requestId, custom.trim())
      return
    }
    if (picked != null) {
      onAnswer(prompt.requestId, picked)
      return
    }
  }

  const handleCancel = () => {
    onAnswer(prompt.requestId, null)
  }

  const okDisabled =
    prompt.askKind === 'select'
      ? picked == null && custom.trim().length === 0
      : prompt.askKind === 'input'
        ? false
        : false

  return (
    <Modal
      open
      title={t(locale, 'askUser.title')}
      onOk={handleOk}
      onCancel={handleCancel}
      okText={t(locale, 'askUser.ok')}
      cancelText={t(locale, 'askUser.cancel')}
      okButtonProps={{ disabled: okDisabled }}
      destroyOnClose
      maskClosable={false}
      keyboard
      width={480}
    >
      <Typography.Paragraph style={{ marginBottom: 12, whiteSpace: 'pre-wrap' }}>
        {title}
      </Typography.Paragraph>
      {prompt.askKind === 'confirm' && prompt.message && (
        <Typography.Paragraph type="secondary" style={{ whiteSpace: 'pre-wrap' }}>
          {prompt.message}
        </Typography.Paragraph>
      )}
      {prompt.askKind === 'select' && (
        <Space direction="vertical" style={{ width: '100%' }} size="middle">
          <Radio.Group
            value={picked}
            onChange={(e) => {
              setPicked(e.target.value)
              setCustom('')
            }}
            style={{ width: '100%' }}
          >
            <Space direction="vertical" style={{ width: '100%' }}>
              {(prompt.options ?? []).map((opt) => (
                <Radio key={opt} value={opt} style={{ whiteSpace: 'pre-wrap' }}>
                  {opt}
                </Radio>
              ))}
            </Space>
          </Radio.Group>
          <Input.TextArea
            rows={2}
            placeholder={t(locale, 'askUser.typeSomething')}
            value={custom}
            onChange={(e) => {
              setCustom(e.target.value)
              if (e.target.value) setPicked(undefined)
            }}
          />
        </Space>
      )}
      {prompt.askKind === 'input' && (
        <Input.TextArea
          rows={3}
          placeholder={prompt.placeholder || t(locale, 'askUser.typeSomething')}
          value={custom}
          onChange={(e) => setCustom(e.target.value)}
          autoFocus
        />
      )}
      {prompt.askKind === 'confirm' && (
        <Typography.Text type="secondary">{t(locale, 'askUser.confirmHint')}</Typography.Text>
      )}
    </Modal>
  )
}
