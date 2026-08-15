import { useState, useCallback, useEffect, useRef, type KeyboardEvent } from 'react'
import { Input, Button, Select, Dropdown, Tag, App } from 'antd'
import type { TextAreaRef } from 'antd/es/input/TextArea'
import {
  SendOutlined,
  BorderOutlined,
  PaperClipOutlined,
  CloseOutlined,
} from '@ant-design/icons'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { t, type AppLocale } from '../i18n/i18n'
import {
  useChatModelOptions,
  modelValueFromOverride,
  parseModelValue,
} from '../hooks/useChatModelOptions'
import type { ModelOverride, QueuedMessage, Attachment, SessionPermissionMode } from '../types/session'
import type { PermissionConfig } from '@fatiao/shared'
import {
  FOCUS_COMPOSER_EVENT,
  FILL_COMPOSER_EVENT,
  scheduleComposerFocus,
} from './composerFocus'
import { useConfirmFullPermission } from './permissionConfirm'
import QueueStrip from './QueueStrip'
import { openSettingsModelPage } from '../layout/settingsNav'

const { TextArea } = Input

const DEFAULT_PERMISSION: PermissionConfig = { approval: 'ask' }

function toPermissionConfig(pm: SessionPermissionMode | undefined | null): PermissionConfig {
  if (pm == null) return DEFAULT_PERMISSION
  if (typeof pm === 'string') {
    return pm === 'full' ? { approval: 'never' } : { approval: 'ask' }
  }
  return pm
}

export function PermissionControls({
  value,
  locale,
  onChange,
}: {
  value: SessionPermissionMode | undefined | null
  locale: AppLocale
  onChange: (cfg: PermissionConfig) => void
}): JSX.Element {
  const cfg = toPermissionConfig(value)
  const confirmFull = useConfirmFullPermission()

  const handleApproval = (approval: PermissionConfig['approval']) => {
    if (approval === 'never' && cfg.approval !== 'never') {
      // 完全授权 = 大锤：先风险确认弹窗，取消则保持原档。
      confirmFull(locale, () => onChange({ ...cfg, approval }))
      return
    }
    onChange({ ...cfg, approval })
  }

  return (
    <Select
      className="ft-composer-permission"
      size="small"
      variant="borderless"
      popupMatchSelectWidth={false}
      style={{ maxWidth: 96, flexShrink: 0 }}
      value={cfg.approval}
      onChange={handleApproval}
      options={[
        { value: 'ask', label: t(locale, 'approval.modeDefault') },
        { value: 'never', label: t(locale, 'approval.modeFull') },
      ]}
      title={t(locale, 'chat.permissionMode')}
      aria-label={t(locale, 'chat.permissionMode')}
    />
  )
}

interface ChatComposerProps {
  /** Returns false when queue full — composer keeps text. */
  onSend: (
    text: string,
    opts?: { modelOverride?: ModelOverride | null },
    attachments?: Attachment[],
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
  const [pendingAttachments, setPendingAttachments] = useState<Attachment[]>([])
  const textAreaRef = useRef<TextAreaRef>(null)
  const { options, loading: modelsLoading } = useChatModelOptions()
  const [kbOptions, setKbOptions] = useState<{ id: string; name: string }[]>([])

  const loadKbs = useCallback(async () => {
    const res = (await window.api.kbList()) as { ok?: boolean; value?: { id: string; name: string }[] }
    setKbOptions(Array.isArray(res?.value) ? res.value : [])
  }, [])

  useEffect(() => {
    void loadKbs()
  }, [loadKbs])

  const activeSession = store.sessions.find((s) => s.id === store.activeSessionId)
  const kbIds = activeSession?.knowledgeBaseIds ?? []
  const selectedKbs = kbIds.map((id) => ({ id, name: kbOptions.find((k) => k.id === id)?.name ?? id }))
  const removeKb = (id: string) => {
    if (!store.activeSessionId) return
    dispatch({
      type: 'session/setKnowledgeBaseIds',
      sessionId: store.activeSessionId,
      knowledgeBaseIds: kbIds.filter((k) => k !== id),
    })
  }
  const modelOverride = activeSession?.modelOverride ?? null
  const modelValue = modelValueFromOverride(modelOverride)

  // Live display: never show deleted ghost; prefer last used / sole option.
  let displayModelValue = modelValue
  if (!(displayModelValue && options.some((o) => o.value === displayModelValue))) {
    const preferred = modelValueFromOverride(lastChatModel ?? null)
    if (preferred && options.some((o) => o.value === preferred)) {
      displayModelValue = preferred
    } else if (options.length >= 1) {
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

  // Consume session-scoped draft attachments handed off from NewTaskPage.
  useEffect(() => {
    const s = store.sessions.find((x) => x.id === store.activeSessionId)
    const draft = s?.draftAttachments
    if (draft && draft.length > 0 && store.activeSessionId) {
      setPendingAttachments((prev) => [...prev, ...draft])
      dispatch({ type: 'session/setDraftAttachments', sessionId: store.activeSessionId, draftAttachments: [] })
    }
  }, [store.activeSessionId, store.sessions, dispatch])

  // Send needs a model still present in options (or sole fallback).
  const overrideStillValid =
    !!modelValue && options.some((o) => o.value === modelValue)
  const canResolveModel =
    overrideStillValid ||
    (!!displayModelValue && options.some((o) => o.value === displayModelValue)) ||
    options.length >= 1
  const sendDisabled = (text.trim().length === 0 && pendingAttachments.length === 0) || !canResolveModel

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

  const handleUpload = useCallback(async () => {
    if (!store.activeSessionId) {
      msg.warning(t(locale, 'composer.needTask'))
      return
    }
    type UploadResult = {
      ok: boolean
      value?: { name: string; relPath: string; size: number }[]
      message?: string
    }
    const r = (await window.api.uploadFiles({ sessionId: store.activeSessionId })) as UploadResult
    if (!r.ok) {
      msg.error(r.message ?? t(locale, 'chat.failed'))
      return
    }
    if (!r.value?.length) return
    setPendingAttachments((prev) => [
      ...prev,
      ...r.value!.map((f) => ({ id: crypto.randomUUID(), ...f })),
    ])
  }, [store.activeSessionId, locale, msg])

  const send = useCallback(() => {
    const trimmed = text.trim()
    const atts = pendingAttachments
    if ((!trimmed && atts.length === 0) || !store.activeSessionId) return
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
      } else if (options.length >= 1) {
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
    void Promise.resolve(onSend(trimmed, { modelOverride: mo }, atts)).then((ok) => {
      if (ok === false) {
        setText(trimmed)
        msg.warning(t(locale, 'queue.full'))
      } else {
        setPendingAttachments((prev) => prev.filter((p) => !atts.some((s) => s.id === p.id)))
      }
    })
  }, [text, store.activeSessionId, onSend, locale, modelOverride, options, dispatch, lastChatModel, msg, pendingAttachments])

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
                onClick={handleUpload}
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
                  selectedKeys: activeSession?.knowledgeBaseIds ?? [],
                  onSelect: ({ selectedKeys }) => {
                    if (!store.activeSessionId) return
                    dispatch({
                      type: 'session/setKnowledgeBaseIds',
                      sessionId: store.activeSessionId,
                      knowledgeBaseIds: selectedKeys,
                    })
                  },
                  onDeselect: ({ selectedKeys }) => {
                    if (!store.activeSessionId) return
                    dispatch({
                      type: 'session/setKnowledgeBaseIds',
                      sessionId: store.activeSessionId,
                      knowledgeBaseIds: selectedKeys,
                    })
                  },
                }}
              >
                <Button
                  type="text"
                  className="ft-composer-send"
                  disabled={!store.activeSessionId}
                  title={t(locale, 'composer.kbButton')}
                  aria-label={t(locale, 'composer.kbButton')}
                >
                  <span className="ft-at-glyph">@</span>
                </Button>
              </Dropdown>
            </div>
            <PermissionControls
              value={activeSession?.permissionMode}
              locale={locale}
              onChange={(cfg) => {
                if (!store.activeSessionId) return
                dispatch({
                  type: 'session/setPermissionMode',
                  sessionId: store.activeSessionId,
                  permissionMode: cfg,
                })
                setLastPermissionMode(cfg)
              }}
            />
          </div>
          {selectedKbs.length > 0 && (
            <div className="ft-composer-kb-chips">
              {selectedKbs.map((kb) => (
                <Tag
                  key={kb.id}
                  closable
                  onClose={(e) => {
                    e.preventDefault()
                    removeKb(kb.id)
                  }}
                >
                  {kb.name}
                </Tag>
              ))}
            </div>
          )}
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
