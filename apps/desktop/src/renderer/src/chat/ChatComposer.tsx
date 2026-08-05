import { useState, useCallback, useEffect, useRef, type KeyboardEvent } from 'react'
import { Input, Button, Select, message } from 'antd'
import type { TextAreaRef } from 'antd/es/input/TextArea'
import { SendOutlined, BorderOutlined } from '@ant-design/icons'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import { useChatModelOptions, modelValueFromOverride } from '../hooks/useChatModelOptions'
import type { ModelOverride, QueuedMessage } from '../types/session'
import {
  FOCUS_COMPOSER_EVENT,
  scheduleComposerFocus,
} from './composerFocus'
import QueueStrip from './QueueStrip'

const { TextArea } = Input

interface ChatComposerProps {
  /** Returns false when queue full — composer keeps text. */
  onSend: (text: string) => void | boolean | Promise<void | boolean>
  onStop?: () => void
  /** Agent busy — show Stop only. Never locks the TextArea. */
  running?: boolean
  messageQueue?: QueuedMessage[]
  onQueueUpdate?: (id: string, text: string) => boolean
  onQueueCancel?: (id: string) => void
}

export default function ChatComposer({
  onSend,
  onStop,
  running = false,
  messageQueue,
  onQueueUpdate,
  onQueueCancel,
}: ChatComposerProps): JSX.Element {
  const { store, dispatch } = useSession()
  const { settings } = useSettings()
  const { locale } = settings
  const [text, setText] = useState('')
  const textAreaRef = useRef<TextAreaRef>(null)
  const { options } = useChatModelOptions()

  const activeSession = store.sessions.find((s) => s.id === store.activeSessionId)
  const modelOverride = activeSession?.modelOverride ?? null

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

  useEffect(() => {
    if (!store.activeSessionId) return
    let stop = scheduleComposerFocus(textAreaRef)
    const onReq = () => {
      stop()
      stop = scheduleComposerFocus(textAreaRef)
    }
    window.addEventListener(FOCUS_COMPOSER_EVENT, onReq)
    return () => {
      stop()
      window.removeEventListener(FOCUS_COMPOSER_EVENT, onReq)
    }
  }, [store.activeSessionId])

  // Re-focus when run ends so caret returns after Stop/done.
  useEffect(() => {
    if (!running) scheduleComposerFocus(textAreaRef, { attempts: 4, gapMs: 30 })
  }, [running])

  const sendDisabled = text.trim().length === 0

  const send = useCallback(() => {
    const trimmed = text.trim()
    if (!trimmed || !store.activeSessionId) return
    // Clear immediately — onSend may await full agentRun; don't leave draft until done.
    // Queue full returns false → restore draft + toast.
    setText('')
    void Promise.resolve(onSend(trimmed)).then((ok) => {
      if (ok === false) {
        setText(trimmed)
        message.warning(t(locale, 'queue.full'))
      }
    })
  }, [text, store.activeSessionId, onSend, locale])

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
    <div className="ft-composer">
      {messageQueue && messageQueue.length > 0 && onQueueUpdate && onQueueCancel && (
        <QueueStrip
          items={messageQueue}
          locale={locale}
          onUpdate={onQueueUpdate}
          onCancel={onQueueCancel}
        />
      )}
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
          value={modelValueFromOverride(modelOverride)}
          onChange={handleModelChange}
          options={[
            { label: t(locale, 'composer.model.default'), value: '' },
            ...options.map((o) => ({ label: o.label, value: o.value })),
          ]}
          placeholder={t(locale, 'composer.model.default')}
          // Never loading spinner — steals caret from TextArea during modelAuth IPC.
          loading={false}
          tabIndex={-1}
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
