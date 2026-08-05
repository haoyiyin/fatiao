import { useState, useCallback, useEffect, useRef, type KeyboardEvent } from 'react'
import { Input, Button, Select } from 'antd'
import type { TextAreaRef } from 'antd/es/input/TextArea'
import { SendOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t, type MessageKey } from '../i18n/i18n'
import { useChatModelOptions, parseModelValue, modelValueFromOverride } from '../hooks/useChatModelOptions'
import type { ModelOverride } from '../types/session'

const { TextArea } = Input

const CHIP_KEYS = ['hero.chips.1', 'hero.chips.2', 'hero.chips.3', 'hero.chips.4']

interface NewTaskPageProps {
  onSubmit: (text: string, opts?: { modelOverride?: ModelOverride | null }) => void
}

export default function NewTaskPage({ onSubmit }: NewTaskPageProps): JSX.Element {
  const { settings } = useSettings()
  const { locale, lastChatModel } = settings
  const [text, setText] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [modelVal, setModelVal] = useState<string | undefined>(() =>
    modelValueFromOverride(lastChatModel ?? null),
  )
  const submittingRef = useRef(false)
  const textAreaRef = useRef<TextAreaRef>(null)
  const { options, loading: modelsLoading } = useChatModelOptions()

  const focusInput = useCallback(() => {
    const r = textAreaRef.current
    if (!r) return
    if (typeof r.focus === 'function') r.focus()
    else r.resizableTextArea?.textArea?.focus()
  }, [])

  // Mount + after sidebar blur: one rAF + one delayed reclaim (no spam timers).
  useEffect(() => {
    const raf = window.requestAnimationFrame(focusInput)
    const t = window.setTimeout(focusInput, 50)
    return () => {
      window.cancelAnimationFrame(raf)
      window.clearTimeout(t)
    }
  }, [focusInput])

  // After options load: keep last model if still listed; else fall back to 默认
  useEffect(() => {
    if (modelsLoading) return
    const preferred = modelValueFromOverride(lastChatModel ?? null)
    if (!preferred) return
    if (options.some((o) => o.value === preferred)) {
      setModelVal((cur) => cur ?? preferred)
    } else if (modelVal === preferred) {
      setModelVal(undefined)
    }
  }, [modelsLoading, options, lastChatModel, modelVal])

  const trimmed = text.trim()

  const send = useCallback(() => {
    if (submittingRef.current) return
    const currentTrimmed = text.trim()
    if (!currentTrimmed) return
    submittingRef.current = true
    setSubmitting(true)
    try {
      const mo = parseModelValue(modelVal ?? '')
      onSubmit(currentTrimmed, { modelOverride: mo })
      setText('')
    } finally {
      queueMicrotask(() => {
        submittingRef.current = false
        setSubmitting(false)
      })
    }
  }, [text, modelVal, onSubmit])

  const onKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.nativeEvent.isComposing || e.keyCode === 229) return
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
            variant="borderless"
          />
          <Select
            className="ft-composer-model"
            size="small"
            value={modelVal}
            onChange={setModelVal}
            options={[
              { label: t(locale, 'composer.model.default'), value: '' },
              ...options.map((o) => ({ label: o.label, value: o.value })),
            ]}
            placeholder={t(locale, 'composer.model.default')}
            loading={modelsLoading}
            popupMatchSelectWidth={false}
            variant="borderless"
            popupClassName="ft-composer-model-dropdown"
          />
          <Button
            type="primary"
            icon={<SendOutlined />}
            disabled={!trimmed || submitting}
            onClick={send}
            title={t(locale, 'composer.send')}
            aria-label={t(locale, 'composer.send')}
          />
        </div>
      </div>
    </div>
  )
}
