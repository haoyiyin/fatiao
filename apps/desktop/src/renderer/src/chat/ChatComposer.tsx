import { useState, useCallback, useEffect, useMemo, useRef, type KeyboardEvent } from 'react'
import { Input, Button, Select, App } from 'antd'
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
import { openSettingsModelPage } from '../layout/settingsNav'
import { useConfirmFullPermission } from './permissionConfirm'

const { TextArea } = Input

interface ChatComposerProps {
  /** Returns false when queue full — composer keeps text. */
  onSend: (
    text: string,
    opts?: { modelOverride?: ModelOverride | null },
  ) => void | boolean | Promise<void | boolean>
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
  const { settings, setLastPermissionMode } = useSettings()
  const { locale } = settings
  const { message: msg } = App.useApp()
  const [text, setText] = useState('')
  const textAreaRef = useRef<TextAreaRef>(null)
  const { options } = useChatModelOptions()
  const confirmFullPermission = useConfirmFullPermission()

  const activeSession = store.sessions.find((s) => s.id === store.activeSessionId)
  const modelOverride = activeSession?.modelOverride ?? null
  const modelValue = modelValueFromOverride(modelOverride)

  const selectModelOptions = useMemo(() => {
    if (!modelValue || options.some((o) => o.value === modelValue)) return options
    const idx = modelValue.indexOf('::')
    const modelId = idx !== -1 ? modelValue.slice(idx + 2) : modelValue
    return [
      ...options,
      { label: `${modelId}（${t(locale, 'composer.model.deleted')}）`, value: modelValue, providerId: '', modelId: '' },
    ]
  }, [modelValue, options, locale])

  const handleModelChange = useCallback(
    (val: string | undefined) => {
      if (val === '__add_custom_model__') {
        openSettingsModelPage()
        return
      }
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

  const resolvedModel = modelOverride ?? (options.length === 1 ? options[0] : null)
  const sendDisabled = text.trim().length === 0 || resolvedModel === null

  // Preselect when only one model available and session has no override yet.
  useEffect(() => {
    if (!modelOverride && options.length === 1 && store.activeSessionId) {
      const o = options[0]
      dispatch({
        type: 'session/setModelOverride',
        sessionId: store.activeSessionId,
        modelOverride: { providerId: o.providerId, modelId: o.modelId },
      })
    }
  }, [options, modelOverride, store.activeSessionId, dispatch])

  const send = useCallback(() => {
    const trimmed = text.trim()
    if (!trimmed || !store.activeSessionId) return
    // Prefer session override; else single option. Pass opts so agentRun does not race dispatch.
    let mo: ModelOverride | null = modelOverride
    if (!mo && options.length === 1) {
      const o = options[0]
      mo = { providerId: o.providerId, modelId: o.modelId }
      dispatch({
        type: 'session/setModelOverride',
        sessionId: store.activeSessionId,
        modelOverride: mo,
      })
    }
    if (!mo) return
    // Clear immediately — onSend may await full agentRun; don't leave draft until done.
    // Queue full returns false → restore draft + toast.
    setText('')
    void Promise.resolve(onSend(trimmed, { modelOverride: mo })).then((ok) => {
      if (ok === false) {
        setText(trimmed)
        msg.warning(t(locale, 'queue.full'))
      }
    })
  }, [text, store.activeSessionId, onSend, locale, modelOverride, options, dispatch])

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
        <div className="ft-composer-input-wrap">
          <Select
            className="ft-composer-permission"
            size="small"
            variant="borderless"
            popupMatchSelectWidth={false}
            style={{ maxWidth: 110, flexShrink: 0 }}
            value={activeSession?.permissionMode ?? 'default'}
            onChange={(val) => {
              if (!store.activeSessionId) return
              const apply = (mode: 'default' | 'full') => {
                dispatch({
                  type: 'session/setPermissionMode',
                  sessionId: store.activeSessionId!,
                  permissionMode: mode,
                })
                setLastPermissionMode(mode)
              }
              if (val === 'full') {
                confirmFullPermission(locale, () => apply('full'))
              } else {
                apply('default')
              }
            }}
            options={[
              { value: 'default', label: t(locale, 'chat.permissionDefaultShort') },
              { value: 'full', label: t(locale, 'chat.permissionFullShort') },
            ]}
            optionRender={(option) =>
              option.value === 'full'
                ? t(locale, 'chat.permissionFull')
                : t(locale, 'chat.permissionDefault')
            }
            title={t(locale, 'chat.permissionMode')}
            aria-label={t(locale, 'chat.permissionMode')}
          />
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
        </div>
        <Select
          className="ft-composer-model"
          size="small"
          value={modelValue}
          onChange={handleModelChange}
          options={[
            ...selectModelOptions.map((o) => ({ label: o.label, value: o.value })),
            {
              label: t(locale, 'composer.model.addCustom'),
              value: '__add_custom_model__',
            },
          ]}
          placeholder={
            options.length === 0
              ? t(locale, 'composer.model.noneConfigured')
              : t(locale, 'composer.model.placeholder')
          }
          // Never loading spinner — steals caret from TextArea during modelAuth IPC.
          loading={false}
          tabIndex={-1}
          popupMatchSelectWidth={false}
          variant="borderless"
          popupClassName="ft-composer-model-dropdown"
        />
        {running ? (
          <Button
            type="text"
            className="ft-composer-send"
            icon={<BorderOutlined />}
            onClick={() => onStop?.()}
            title={t(locale, 'chat.stop')}
            aria-label={t(locale, 'chat.stop')}
          />
        ) : (
          <Button
            type="text"
            className="ft-composer-send"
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
