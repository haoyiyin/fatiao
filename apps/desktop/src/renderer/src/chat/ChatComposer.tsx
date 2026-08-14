import { useState, useCallback, useEffect, useRef, type KeyboardEvent } from 'react'
import { Input, Button, Select, App } from 'antd'
import type { TextAreaRef } from 'antd/es/input/TextArea'
import { SendOutlined, BorderOutlined } from '@ant-design/icons'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import {
  useChatModelOptions,
  modelValueFromOverride,
  parseModelValue,
} from '../hooks/useChatModelOptions'
import type { ModelOverride, QueuedMessage } from '../types/session'
import {
  FOCUS_COMPOSER_EVENT,
  FILL_COMPOSER_EVENT,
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
  const { locale, lastChatModel } = settings
  const { message: msg } = App.useApp()
  const [text, setText] = useState('')
  const textAreaRef = useRef<TextAreaRef>(null)
  const { options, loading: modelsLoading } = useChatModelOptions()
  const confirmFullPermission = useConfirmFullPermission()
  const [kbOptions, setKbOptions] = useState<{ id: string; name: string }[]>([])

  const loadKbs = useCallback(async () => {
    const res = (await window.api.kbList()) as { ok?: boolean; value?: { id: string; name: string }[] }
    setKbOptions(Array.isArray(res?.value) ? res.value : [])
  }, [])

  useEffect(() => {
    void loadKbs()
  }, [loadKbs])

  const activeSession = store.sessions.find((s) => s.id === store.activeSessionId)
  const modelOverride = activeSession?.modelOverride ?? null
  const modelValue = modelValueFromOverride(modelOverride)

  // Live display: never show deleted ghost; prefer last used / sole option.
  let displayModelValue = modelValue
  if (!(displayModelValue && options.some((o) => o.value === displayModelValue))) {
    const preferred = modelValueFromOverride(lastChatModel ?? null)
    if (preferred && options.some((o) => o.value === preferred)) {
      displayModelValue = preferred
    } else if (options.length === 1) {
      displayModelValue = options[0].value
    } else {
      displayModelValue = undefined
    }
  }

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

  // Static suggestion chip → fill input only (no auto-send).
  useEffect(() => {
    const onFill = (e: Event) => {
      const detail = (e as CustomEvent<{ text: string }>).detail
      if (detail?.text) {
        setText(detail.text)
        scheduleComposerFocus(textAreaRef)
      }
    }
    window.addEventListener(FILL_COMPOSER_EVENT, onFill)
    return () => window.removeEventListener(FILL_COMPOSER_EVENT, onFill)
  }, [])

  // Send needs a model still present in options (or sole fallback).
  const overrideStillValid =
    !!modelValue && options.some((o) => o.value === modelValue)
  const canResolveModel =
    overrideStillValid ||
    (!!displayModelValue && options.some((o) => o.value === displayModelValue)) ||
    options.length === 1
  const sendDisabled = text.trim().length === 0 || !canResolveModel

  // Drop deleted/stale session model; fall back to last used or sole option.
  useEffect(() => {
    if (!store.activeSessionId || modelsLoading) return
    const curVal = modelValueFromOverride(modelOverride)
    if (curVal && options.some((o) => o.value === curVal)) return

    const preferred = modelValueFromOverride(lastChatModel ?? null)
    let next: ModelOverride | null = null
    if (preferred && options.some((o) => o.value === preferred)) {
      next = parseModelValue(preferred)
    } else if (options.length === 1) {
      const o = options[0]
      next = { providerId: o.providerId, modelId: o.modelId }
    }
    const nextVal = modelValueFromOverride(next)
    if (curVal === nextVal) return
    dispatch({
      type: 'session/setModelOverride',
      sessionId: store.activeSessionId,
      modelOverride: next,
    })
  }, [options, modelsLoading, modelOverride, store.activeSessionId, dispatch, lastChatModel])

  const send = useCallback(() => {
    const trimmed = text.trim()
    if (!trimmed || !store.activeSessionId) return
    // Prefer session override; else single option. Pass opts so agentRun does not race dispatch.
    let mo: ModelOverride | null = modelOverride
    const moVal = modelValueFromOverride(mo)
    if (mo && (!moVal || !options.some((o) => o.value === moVal))) {
      mo = null
    }
    if (!mo) {
      const preferred = modelValueFromOverride(lastChatModel ?? null)
      if (preferred && options.some((o) => o.value === preferred)) {
        mo = parseModelValue(preferred)
      } else if (options.length === 1) {
        const o = options[0]
        mo = { providerId: o.providerId, modelId: o.modelId }
      }
      if (mo) {
        dispatch({
          type: 'session/setModelOverride',
          sessionId: store.activeSessionId,
          modelOverride: mo,
        })
      }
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
  }, [text, store.activeSessionId, onSend, locale, modelOverride, options, dispatch, lastChatModel, msg])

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
            className="ft-composer-kb"
            size="small"
            mode="multiple"
            allowClear
            variant="borderless"
            popupMatchSelectWidth={false}
            style={{ maxWidth: 220, flexShrink: 0 }}
            disabled={!store.activeSessionId}
            value={activeSession?.knowledgeBaseIds ?? []}
            placeholder={t(locale, 'composer.kbPlaceholder')}
            onChange={(ids: string[]) => {
              if (!store.activeSessionId) return
              dispatch({
                type: 'session/setKnowledgeBaseIds',
                sessionId: store.activeSessionId,
                knowledgeBaseIds: ids ?? [],
              })
            }}
            onFocus={() => void loadKbs()}
            options={kbOptions.map((kb) => ({ label: kb.name, value: kb.id }))}
            notFoundContent={kbOptions.length === 0 ? t(locale, 'composer.kbEmpty') : undefined}
            title={t(locale, 'composer.kbLabel')}
            aria-label={t(locale, 'composer.kbLabel')}
            tabIndex={-1}
          />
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
          value={displayModelValue}
          onChange={handleModelChange}
          options={[
            ...options.map((o) => ({ label: o.label, value: o.value })),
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
