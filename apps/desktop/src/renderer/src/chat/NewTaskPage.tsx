import { useState, useCallback, useEffect, useMemo, useRef, type KeyboardEvent } from 'react'
import { Input, Button, Select, Dropdown, Tag, App } from 'antd'
import type { TextAreaRef } from 'antd/es/input/TextArea'
import { SendOutlined, PaperClipOutlined, CloseOutlined } from '@ant-design/icons'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { t, type MessageKey } from '../i18n/i18n'
import { useChatModelOptions, parseModelValue, modelValueFromOverride } from '../hooks/useChatModelOptions'
import type { ModelOverride, SessionPermissionMode, Attachment } from '../types/session'
import {
  FOCUS_COMPOSER_EVENT,
  scheduleComposerFocus,
  requestComposerFill,
} from './composerFocus'
import { shuffleSuggestionKeys } from './suggestionChips'
import { openSettingsModelPage } from '../layout/settingsNav'
import { PermissionControls } from './ChatComposer'

const { TextArea } = Input

interface NewTaskPageProps {
  onSubmit: (
    text: string,
    opts?: {
      modelOverride?: ModelOverride | null
      permissionMode?: SessionPermissionMode
      attachments?: Attachment[]
      knowledgeBaseIds?: string[]
    },
  ) => void
}

export default function NewTaskPage({ onSubmit }: NewTaskPageProps): JSX.Element {
  const { settings, setLastPermissionMode } = useSettings()
  const { locale, lastChatModel, lastPermissionMode } = settings
  const [text, setText] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [permissionMode, setPermissionMode] = useState<SessionPermissionMode>(
    lastPermissionMode ?? { approval: 'ask' },
  )
  const [modelVal, setModelVal] = useState<string | undefined>(() =>
    modelValueFromOverride(lastChatModel ?? null),
  )
  const submittingRef = useRef(false)
  const textAreaRef = useRef<TextAreaRef>(null)
  const { options } = useChatModelOptions()
  const { store, dispatch } = useSession()
  const { message: msg } = App.useApp()
  const [pendingAttachments, setPendingAttachments] = useState<Attachment[]>([])
  const [kbIds, setKbIds] = useState<string[]>([])
  const [kbOptions, setKbOptions] = useState<{ id: string; name: string }[]>([])
  const selectedKbs = kbIds.map((id) => ({ id, name: kbOptions.find((k) => k.id === id)?.name ?? id }))

  const loadKbs = useCallback(async () => {
    const res = (await window.api.kbList()) as { ok?: boolean; value?: { id: string; name: string }[] }
    setKbOptions(Array.isArray(res?.value) ? res.value : [])
  }, [])

  useEffect(() => {
    void loadKbs()
  }, [loadKbs])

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
  const resolved =
    modelVal && options.some((o) => o.value === modelVal)
      ? modelVal
      : options.length >= 1
        ? options[0].value
        : undefined

  const handleAttach = useCallback(async () => {
    let sid = store.activeSessionId
    if (!sid) {
      sid = crypto.randomUUID()
      dispatch({ type: 'session/create', sessionId: sid, modelOverride: null })
      dispatch({ type: 'session/setPermissionMode', sessionId: sid, permissionMode })
      const dirRes = (await window.api.sessionEnsureDir({ sessionId: sid, firstMessage: '' })) as {
        ok?: boolean
        message?: string
      }
      if (!dirRes?.ok) {
        msg.error(dirRes?.message ?? t(locale, 'chat.failed'))
        return
      }
    }
    const r = (await window.api.uploadFiles({ sessionId: sid })) as {
      ok: boolean
      value?: { name: string; relPath: string; size: number }[]
      message?: string
    }
    if (!r.ok) {
      msg.error(r.message ?? t(locale, 'chat.failed'))
      return
    }
    if (!r.value?.length) return
    const files = r.value.map((f) => ({ id: crypto.randomUUID(), ...f }))
    if (store.activeSessionId !== sid) {
      // session created fresh above → hand off to ChatComposer
      dispatch({ type: 'session/setDraftAttachments', sessionId: sid, draftAttachments: files })
      dispatch({ type: 'session/setKnowledgeBaseIds', sessionId: sid, knowledgeBaseIds: kbIds })
      requestComposerFill(text)
    } else {
      setPendingAttachments((prev) => [...prev, ...files])
    }
  }, [store.activeSessionId, dispatch, permissionMode, kbIds, text, locale, msg])

  const send = useCallback(() => {
    if (submittingRef.current) return
    const currentTrimmed = text.trim()
    if (!currentTrimmed && pendingAttachments.length === 0) return
    submittingRef.current = true
    setSubmitting(true)
    try {
      const resolved =
        modelVal && options.some((o) => o.value === modelVal)
          ? modelVal
          : options.length >= 1
            ? options[0].value
            : undefined
      const mo = resolved ? parseModelValue(resolved) : null
      onSubmit(currentTrimmed, {
        modelOverride: mo,
        permissionMode,
        attachments: pendingAttachments,
        knowledgeBaseIds: kbIds,
      })
      setText('')
    } finally {
      queueMicrotask(() => {
        submittingRef.current = false
        setSubmitting(false)
      })
    }
  }, [text, modelVal, onSubmit, options, permissionMode, pendingAttachments, kbIds])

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

  // Send disabled: empty text + no attachments, submitting, or no model options.
  const sendDisabled = (!trimmed && pendingAttachments.length === 0) || submitting || options.length === 0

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
        {selectedKbs.length > 0 && (
          <div className="ft-composer-kb-chips" style={{ marginBottom: 6 }}>
            {selectedKbs.map((kb) => (
              <Tag
                key={kb.id}
                closable
                onClose={(e) => {
                  e.preventDefault()
                  setKbIds(kbIds.filter((k) => k !== kb.id))
                }}
              >
                {kb.name}
              </Tag>
            ))}
          </div>
        )}
        {pendingAttachments.length > 0 && (
          <div
            className="ft-composer-attachments"
            style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 6 }}
          >
            {pendingAttachments.map((a) => (
              <span
                key={a.id}
                title={a.name}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  padding: '2px 8px',
                  borderRadius: 4,
                  background: 'rgba(0,0,0,0.04)',
                  fontSize: 12,
                }}
              >
                {a.name}
                <button
                  type="button"
                  aria-label={t(locale, 'composer.removeAttachment')}
                  onClick={() => setPendingAttachments((prev) => prev.filter((x) => x.id !== a.id))}
                  style={{
                    border: 'none',
                    background: 'transparent',
                    cursor: 'pointer',
                    padding: 0,
                    display: 'inline-flex',
                  }}
                >
                  <CloseOutlined style={{ fontSize: 10 }} />
                </button>
              </span>
            ))}
          </div>
        )}
        <div className="ft-composer-card">
          <div className="ft-composer-input-wrap">
            <div className="ft-composer-left-col">
              <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                <Button
                  type="text"
                  className="ft-composer-send"
                  icon={<PaperClipOutlined />}
                  onClick={handleAttach}
                  title={t(locale, 'composer.upload')}
                  aria-label={t(locale, 'composer.upload')}
                />
                <Dropdown
                  trigger={['click']}
                  onOpenChange={(open) => {
                    if (open) void loadKbs()
                  }}
                  menu={{
                    items: kbOptions.map((kb) => ({ key: kb.id, label: kb.name })),
                    selectable: true,
                    multiple: true,
                    selectedKeys: kbIds,
                    onSelect: ({ selectedKeys }) => setKbIds(selectedKeys),
                    onDeselect: ({ selectedKeys }) => setKbIds(selectedKeys),
                  }}
                >
                  <Button
                    type="text"
                    className="ft-composer-send"
                    title={t(locale, 'composer.kbButton')}
                    aria-label={t(locale, 'composer.kbButton')}
                  >
                    <span className="ft-at-glyph">@</span>
                  </Button>
                </Dropdown>
              </div>
              <PermissionControls
                value={permissionMode}
                locale={locale}
                onChange={(cfg) => {
                  setPermissionMode(cfg)
                  setLastPermissionMode(cfg)
                }}
              />
            </div>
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
            value={resolved}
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
