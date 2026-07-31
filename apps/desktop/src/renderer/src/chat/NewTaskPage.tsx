import { useState, useCallback, useEffect, useRef, type KeyboardEvent } from 'react'
import { Input, Button } from 'antd'
import { SendOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t, type MessageKey } from '../i18n/i18n'

const { TextArea } = Input

const CHIP_KEYS = ['hero.chips.1', 'hero.chips.2', 'hero.chips.3', 'hero.chips.4']

interface NewTaskPageProps {
  onSubmit: (text: string) => void
  disabled?: boolean
}

export default function NewTaskPage({ onSubmit, disabled = false }: NewTaskPageProps): JSX.Element {
  const { settings } = useSettings()
  const { locale } = settings
  const [text, setText] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const submittingRef = useRef(false)
  const textAreaRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    textAreaRef.current?.focus()
  }, [])

  const trimmed = text.trim()

  const send = useCallback(() => {
    if (submittingRef.current) return
    const currentTrimmed = text.trim()
    if (!currentTrimmed || disabled) return
    submittingRef.current = true
    setSubmitting(true)
    try {
      onSubmit(currentTrimmed)
      setText('')
    } finally {
      queueMicrotask(() => {
        submittingRef.current = false
        setSubmitting(false)
      })
    }
  }, [text, disabled, onSubmit])

  const onKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault()
        send()
      }
    },
    [send]
  )

  return (
    <div className="ft-new-task">
      <div className="ft-hero">
        <h2 className="ft-hero-title">{t(locale, 'hero.noSelection.title')}</h2>
        <p className="ft-hero-sub">{t(locale, 'hero.noSelection.sub')}</p>
        <div className="ft-hero-chips">
          {CHIP_KEYS.map((key) => {
            const label = t(locale, key as MessageKey)
            return (
              <button key={key} className="ft-chip" onClick={() => setText(label)}>
                {label}
              </button>
            )
          })}
        </div>
      </div>
      <div className="ft-composer">
        <div className="ft-composer-card">
          <TextArea
            ref={textAreaRef}
            className="ft-composer-input"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder={t(locale, 'composer.placeholder')}
            autoSize={{ minRows: 1, maxRows: 6 }}
            // Keep typing available; send button still respects disabled/submitting.
            disabled={false}
            variant="borderless"
          />
          <Button
            type="primary"
            icon={<SendOutlined />}
            disabled={!trimmed || disabled || submitting}
            onClick={send}
            title={t(locale, 'composer.send')}
            aria-label={t(locale, 'composer.send')}
          />
        </div>
      </div>
    </div>
  )
}
