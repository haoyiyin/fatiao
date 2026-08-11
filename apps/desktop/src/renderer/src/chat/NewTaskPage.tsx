import { useState, useCallback, useEffect, useMemo, useRef, type KeyboardEvent } from 'react'
import { Input, Button, Select } from 'antd'
import type { TextAreaRef } from 'antd/es/input/TextArea'
import { SendOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t, type MessageKey } from '../i18n/i18n'
import { useChatModelOptions, parseModelValue, modelValueFromOverride } from '../hooks/useChatModelOptions'
import type { ModelOverride } from '../types/session'
import {
  FOCUS_COMPOSER_EVENT,
  scheduleComposerFocus,
} from './composerFocus'
import { shuffleSuggestionKeys } from './suggestionChips'
import { openSettingsModelPage } from '../layout/settingsNav'
import { useConfirmFullPermission } from './permissionConfirm'

const { TextArea } = Input

interface NewTaskPageProps {
  onSubmit: (text: string, opts?: { modelOverride?: ModelOverride | null; permissionMode?: 'default' | 'full' }) => void
}

export default function NewTaskPage({ onSubmit }: NewTaskPageProps): JSX.Element {
  const { settings, setLastPermissionMode } = useSettings()
  const { locale, lastChatModel, lastPermissionMode } = settings
  const [text, setText] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [permissionMode, setPermissionMode] = useState<'default' | 'full'>(
    lastPermissionMode ?? 'default',
  )
  const [modelVal, setModelVal] = useState<string | undefined>(() =>
    modelValueFromOverride(lastChatModel ?? null),
  )
  const submittingRef = useRef(false)
  const textAreaRef = useRef<TextAreaRef>(null)
  const { options } = useChatModelOptions()
  const confirmFullPermission = useConfirmFullPermission()

  // Mount + explicit requestComposerFocus (new task when already on hero).
  useEffect(() => {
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
  }, [])

  // After options load: prefer lastChatModel, else auto-select single option.
  useEffect(() => {
    const preferred = modelValueFromOverride(lastChatModel ?? null)
    if (preferred && options.some((o) => o.value === preferred)) {
      setModelVal((cur) => cur ?? preferred)
    } else if (options.length === 1) {
      setModelVal(options[0].value)
    } else if (modelVal && !options.some((o) => o.value === modelVal)) {
      // Current modelVal no longer in options — clear it.
      setModelVal(undefined)
    }
  }, [options, lastChatModel, modelVal])

  const trimmed = text.trim()

  const send = useCallback(() => {
    if (submittingRef.current) return
    const currentTrimmed = text.trim()
    if (!currentTrimmed) return
    submittingRef.current = true
    setSubmitting(true)
    try {
      const mo = modelVal
        ? parseModelValue(modelVal)
        : options.length === 1
          ? { providerId: options[0].providerId, modelId: options[0].modelId }
          : null
      onSubmit(currentTrimmed, { modelOverride: mo, permissionMode })
      setText('')
    } finally {
      queueMicrotask(() => {
        submittingRef.current = false
        setSubmitting(false)
      })
    }
  }, [text, modelVal, onSubmit, options, permissionMode])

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

  // Send disabled: empty text, or need model but none resolved.
  const needModel = options.length !== 1 && !modelVal
  const sendDisabled = !trimmed || submitting || needModel || options.length === 0

  // open-webui: shuffle suggestion order each mount
  const chipKeys = useMemo(() => shuffleSuggestionKeys(), [])

  return (
    <div className="ft-new-task">
      <div className="ft-hero">
        <h2 className="ft-hero-title">{t(locale, 'hero.noSelection.title')}</h2>
        <p className="ft-hero-sub">{t(locale, 'hero.noSelection.sub')}</p>
        <div className="ft-hero-chips">
          {chipKeys.map((key) => {
            const label = t(locale, key as MessageKey)
            return (
              <button key={key} type="button" className="ft-chip" onClick={() => setText(label)}>
                {label}
              </button>
            )
          })}
        </div>
      </div>
      <div className="ft-composer">
        <div className="ft-composer-card">
          <div className="ft-composer-input-wrap">
            <Select
              className="ft-composer-permission"
              size="small"
              variant="borderless"
              popupMatchSelectWidth={false}
              style={{ maxWidth: 110, flexShrink: 0 }}
              value={permissionMode}
              onChange={(val) => {
                if (val === 'full') {
                  confirmFullPermission(locale, () => {
                    setPermissionMode('full')
                    setLastPermissionMode('full')
                  })
                } else {
                  setPermissionMode('default')
                  setLastPermissionMode('default')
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
            value={modelVal}
            onChange={(val) => {
              if (val === '__add_custom_model__') {
                openSettingsModelPage()
                return
              }
              setModelVal(val)
            }}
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
            // Never loading spinner here — antd Select loading steals caret from TextArea
            // for the duration of modelAuth IPC (felt as "input locked for a while").
            loading={false}
            tabIndex={-1}
            popupMatchSelectWidth={false}
            variant="borderless"
            popupClassName="ft-composer-model-dropdown"
          />
          <Button
            type="text"
            className="ft-composer-send"
            icon={<SendOutlined />}
            disabled={sendDisabled}
            onClick={send}
            title={t(locale, 'composer.send')}
            aria-label={t(locale, 'composer.send')}
          />
        </div>
      </div>
    </div>
  )
}
