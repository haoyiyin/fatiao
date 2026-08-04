import { useState, useCallback, useEffect, useRef, type KeyboardEvent } from 'react'
import { Input, Button, Select } from 'antd'
import type { TextAreaRef } from 'antd/es/input/TextArea'
import { SendOutlined, BorderOutlined } from '@ant-design/icons'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import { useChatModelOptions, modelValueFromOverride } from '../hooks/useChatModelOptions'
import type { ModelOverride } from '../types/session'

const { TextArea } = Input

interface ChatComposerProps {
  onSend: (text: string) => void
  onStop?: () => void
  disabled: boolean
}

export default function ChatComposer({
  onSend,
  onStop,
  disabled: running
}: ChatComposerProps): JSX.Element {
  const { store, dispatch } = useSession()
  const { settings } = useSettings()
  const { locale } = settings
  const [text, setText] = useState('')
  const textAreaRef = useRef<TextAreaRef>(null)
  const { options, loading: modelsLoading } = useChatModelOptions()

  const activeSession = store.sessions.find((s) => s.id === store.activeSessionId)
  const modelOverride = activeSession?.modelOverride ?? null
  const agentStatus = activeSession?.agentStatus ?? null

  const handleModelChange = useCallback(
    (val: string | undefined) => {
      if (!store.activeSessionId) return
      let mo: ModelOverride | null = null
      if (val) {
        const idx = val.indexOf('::')
        if (idx !== -1) {
          mo = { providerId: val.slice(0, idx), modelId: val.slice(idx + 2) }
        }
      }
      dispatch({ type: 'session/setModelOverride', sessionId: store.activeSessionId, modelOverride: mo })
    },
    [store.activeSessionId, dispatch]
  )

  const focusInput = useCallback(() => {
    // antd TextArea: prefer API focus(); fallback to native textarea
    const r = textAreaRef.current
    if (!r) return
    if (typeof r.focus === 'function') {
      r.focus()
      return
    }
    r.resizableTextArea?.textArea?.focus()
  }, [])

  useEffect(() => {
    if (store.activeSessionId) focusInput()
  }, [store.activeSessionId, focusInput])

  // Re-focus when run ends so "stuck then unlock" returns caret to input
  useEffect(() => {
    if (!running) focusInput()
  }, [running, focusInput])

  const sendDisabled = text.trim().length === 0 || running

  const send = useCallback(() => {
    const trimmed = text.trim()
    if (!trimmed || !store.activeSessionId || running) return
    onSend(trimmed)
    setText('')
  }, [text, store.activeSessionId, onSend, running])

  const onKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault()
        if (!running) send()
      }
    },
    [send, running]
  )

  const placeholder = running
    ? t(locale, 'composer.running')
    : t(locale, 'composer.placeholder')

  // One-line process chrome only: thinking label or tool name (no thought body / args).
  let statusLabel: string | null = null
  if (running) {
    if (agentStatus?.kind === 'tool') {
      statusLabel = t(locale, 'chat.toolCall', { name: agentStatus.name })
    } else {
      statusLabel = t(locale, 'chat.agentStatus.thinking')
    }
  }

  // Hold last label for ~250ms after clear so opacity fade-out has content
  const [displayLabel, setDisplayLabel] = useState<string | null>(null)
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    if (statusLabel) {
      if (hideTimerRef.current != null) {
        clearTimeout(hideTimerRef.current)
        hideTimerRef.current = null
      }
      setDisplayLabel(statusLabel)
      return
    }
    // statusLabel is null — keep current text and schedule clear after transition
    if (displayLabel) {
      hideTimerRef.current = setTimeout(() => {
        setDisplayLabel(null)
        hideTimerRef.current = null
      }, 250)
    }
    return () => {
      if (hideTimerRef.current != null) {
        clearTimeout(hideTimerRef.current)
        hideTimerRef.current = null
      }
    }
  }, [statusLabel]) // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="ft-composer">
      <div
        className={[
          'ft-composer-status',
          displayLabel ? 'ft-composer-status--active' : '',
          statusLabel ? 'ft-composer-status--visible' : '',
        ].filter(Boolean).join(' ')}
        aria-live="polite"
      >
        {displayLabel}
      </div>
      <div className="ft-composer-card">
        <TextArea
          ref={textAreaRef}
          className="ft-composer-input"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={placeholder}
          autoSize={{ minRows: 1, maxRows: 6 }}
          // Keep editable while agent runs — only send is blocked (stop button).
          // disabled={running} was freezing the box when running flag stuck true.
          disabled={false}
          variant="borderless"
        />
        <Select
          className="ft-composer-model"
          size="small"
          value={modelValueFromOverride(modelOverride)}
          onChange={handleModelChange}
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
        {running ? (
          <Button
            type="primary"
            danger
            icon={<BorderOutlined />}
            onClick={() => onStop?.()}
            title={t(locale, 'chat.stop')}
            aria-label={t(locale, 'chat.stop')}
          />
        ) : (
          <Button
            type="primary"
            icon={<SendOutlined />}
            disabled={sendDisabled}
            onClick={send}
            title={t(locale, 'composer.send')}
            aria-label={t(locale, 'composer.send')}
          />
        )}
      </div>
    </div>
  )
}
