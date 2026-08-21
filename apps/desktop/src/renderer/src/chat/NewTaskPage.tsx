import { useState, useCallback, useEffect, useMemo, useRef } from 'react'
import { Button, Select, Dropdown, App } from 'antd'
import { SendOutlined, PaperClipOutlined, CloseOutlined } from '@ant-design/icons'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { t, type MessageKey } from '../i18n/i18n'
import { useChatModelOptions, parseModelValue, modelValueFromOverride } from '../hooks/useChatModelOptions'
import type { ModelOverride, SessionPermissionMode, Attachment, KBTextSegment } from '../types/session'
import {
  FOCUS_COMPOSER_EVENT,
  FILL_COMPOSER_EVENT,
  scheduleComposerFocus,
  requestComposerFill,
} from './composerFocus'
import { shuffleSuggestionKeys } from './suggestionChips'
import { openSettingsModelPage } from '../layout/settingsNav'
import { PermissionControls } from './ChatComposer'
import KbChipInput, { type KbChipInputHandle } from './KbChipInput'
import { HostSlotOutlet, useSlotHasOccupant } from '../slots/SlotHost'
import { warmupOnce } from './composerWarmup'

interface NewTaskPageProps {
  onSubmit: (
    text: string,
    opts?: {
      modelOverride?: ModelOverride | null
      permissionMode?: SessionPermissionMode
      attachments?: Attachment[]
      knowledgeBaseIds?: string[]
      knowledgeBases?: { id: string; name: string }[]
      kbSegments?: KBTextSegment[]
    },
  ) => void | boolean | Promise<void | boolean>
}

export default function NewTaskPage({ onSubmit }: NewTaskPageProps): JSX.Element {
  const { settings, setLastPermissionMode } = useSettings()
  const { locale, lastChatModel, lastPermissionMode } = settings
  const textRef = useRef('')
  const [hasText, setHasText] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [permissionMode, setPermissionMode] = useState<SessionPermissionMode>(
    lastPermissionMode ?? { approval: 'ask' },
  )
  const [modelVal, setModelVal] = useState<string | undefined>(() =>
    modelValueFromOverride(lastChatModel ?? null),
  )
  const submittingRef = useRef(false)
  const chipInputRef = useRef<KbChipInputHandle>(null)
  const { options } = useChatModelOptions()
  const { store, dispatch } = useSession()
  const { message: msg } = App.useApp()
  const [pendingAttachments, setPendingAttachments] = useState<Attachment[]>([])
  const [kbIds, setKbIds] = useState<string[]>([])
  const [kbOptions, setKbOptions] = useState<{ id: string; name: string; ingested: boolean }[]>([])

  const handleTextChange = useCallback((v: string) => {
    textRef.current = v
    setHasText(v.trim().length > 0)
  }, [store.activeSessionId, dispatch])

  const focusChipInput = useCallback(() => chipInputRef.current?.focus() ?? false, [])

  const handleKbIdsChange = useCallback((ids: string[]) => setKbIds(ids), [])

  const applyKbKeys = useCallback(
    (next: string[]) => {
      const prev = new Set(kbIds)
      const nextSet = new Set(next)
      for (const id of next) {
        if (!prev.has(id)) {
          const kb = kbOptions.find((k) => k.id === id)
          if (kb) chipInputRef.current?.insertChip(kb)
        }
      }
      for (const id of kbIds) {
        if (!nextSet.has(id)) chipInputRef.current?.removeChip(id)
      }
    },
    [kbIds, kbOptions],
  )

  const loadKbs = useCallback(async () => {
    const res = (await window.api.kbList()) as {
      ok?: boolean
      value?: { id: string; name: string; files?: { status?: string }[] }[]
    }
    const kbs = Array.isArray(res?.value) ? res.value : []
    const ingestedIds = new Set(
      kbs
        .filter((kb) => {
          const files = kb.files ?? []
          return files.some((f) => f.status === 'done')
        })
        .map((kb) => kb.id),
    )
    // A KB is usable once at least one file is indexed; a sibling still uploading does not disable it.
    setKbOptions(
      kbs.map((kb) => ({
        id: kb.id,
        name: kb.name,
        ingested: ingestedIds.has(kb.id),
      })),
    )
    // Prune chips already in the input for KBs that just entered upload/empty state.
    setKbIds((prev) => (prev.some((id) => !ingestedIds.has(id)) ? prev.filter((id) => ingestedIds.has(id)) : prev))
  }, [])

  useEffect(() => {
    void loadKbs()
  }, [loadKbs])

  // KB upload progress (any phase) → refresh so disabled state stays current.
  useEffect(() => {
    const off = window.api.onKbProgress(() => {
      void loadKbs()
    })
    return off
  }, [loadKbs])

  // Mount + explicit requestComposerFocus (new task when already on hero).
  useEffect(() => {
    let stop = scheduleComposerFocus(focusChipInput)
    const onReq = () => {
      stop()
      stop = scheduleComposerFocus(focusChipInput)
    }
    window.addEventListener(FOCUS_COMPOSER_EVENT, onReq)
    return () => {
      stop()
      window.removeEventListener(FOCUS_COMPOSER_EVENT, onReq)
    }
  }, [focusChipInput])

  useEffect(() => {
    const onFill = (e: Event) => {
      const detail = (e as CustomEvent<{ text: string }>).detail
      if (detail?.text) {
        chipInputRef.current?.setText(detail.text)
        scheduleComposerFocus(focusChipInput)
      }
    }
    window.addEventListener(FILL_COMPOSER_EVENT, onFill)
    return () => window.removeEventListener(FILL_COMPOSER_EVENT, onFill)
  }, [focusChipInput])

  // Warmup the agent sandbox as soon as a session exists so the pool is ready
  // before the first Send. Silent, throttled, fire-and-forget — never blocks mount.
  useEffect(() => {
    if (!store.activeSessionId) return
    // Match the run's warmup identity (KB ids + model) so a KB session's pooled
    // worker is reused instead of disposed + cold-spawned. Best-effort: fired
    // once per sessionId, so the first warmup with the mount-time selection wins.
    const mo = modelVal ? parseModelValue(modelVal) : null
    warmupOnce(store.activeSessionId, {
      knowledgeBaseIds: kbIds.filter((id) => kbOptions.find((k) => k.id === id)?.ingested),
      modelOverride: mo ?? undefined,
    })
  }, [store.activeSessionId, modelVal, kbIds, kbOptions])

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
      value?: { name: string; relPath: string; size: number; artifactId?: string }[]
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
      requestComposerFill(textRef.current)
    } else {
      setPendingAttachments((prev) => [...prev, ...files])
    }
  }, [store.activeSessionId, dispatch, permissionMode, kbIds, locale, msg])

  const send = useCallback(async () => {
    if (submittingRef.current) return
    const currentTrimmed = textRef.current.trim()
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
      const ok = await onSubmit(currentTrimmed, {
        modelOverride: mo,
        permissionMode,
        attachments: pendingAttachments,
        knowledgeBaseIds: kbIds.filter((id) => kbOptions.find((k) => k.id === id)?.ingested),
        knowledgeBases: kbOptions.filter((k) => kbIds.includes(k.id) && k.ingested),
        kbSegments: chipInputRef.current?.getSegments(),
      })
      chipInputRef.current?.clear()
      if (ok) setKbIds([])
    } finally {
      queueMicrotask(() => {
        submittingRef.current = false
        setSubmitting(false)
      })
    }
  }, [modelVal, onSubmit, options, permissionMode, pendingAttachments, kbIds, kbOptions])

  const handleChipSend = useCallback(async (chipText: string) => {
    if (submittingRef.current) return
    const trimmed = chipText.trim()
    if (!trimmed && pendingAttachments.length === 0) return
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
      const ok = await onSubmit(trimmed, {
        modelOverride: mo,
        permissionMode,
        attachments: pendingAttachments,
        knowledgeBaseIds: kbIds.filter((id) => kbOptions.find((k) => k.id === id)?.ingested),
        knowledgeBases: kbOptions.filter((k) => kbIds.includes(k.id) && k.ingested),
        kbSegments: chipInputRef.current?.getSegments(),
      })
      chipInputRef.current?.clear()
      if (ok) setKbIds([])
    } finally {
      queueMicrotask(() => {
        submittingRef.current = false
        setSubmitting(false)
      })
    }
  }, [modelVal, onSubmit, options, permissionMode, pendingAttachments, kbIds, kbOptions])

  // Send disabled: empty text + no attachments, submitting, or no model options.
  const sendDisabled = (!hasText && pendingAttachments.length === 0) || submitting || options.length === 0

  // open-webui: shuffle suggestion order each mount
  const chipKeys = useMemo(() => shuffleSuggestionKeys(), [])
  const modelTaken = useSlotHasOccupant('conversation.input.model')

  const card = (
        <div className="ft-composer-card">
        <div className="ft-composer-left-rail">
            <div className="ft-composer-left-rail-slot">
              <HostSlotOutlet name="conversation.input.left" />
            </div>
            <div className="ft-composer-left-rail-bottom">
              <div className="ft-composer-left-rail-actions">
                <Button type="text" className="ft-composer-send" icon={<PaperClipOutlined />} onClick={handleAttach} title={t(locale, 'composer.upload')} aria-label={t(locale, 'composer.upload')} />
                <Dropdown trigger={['click']} onOpenChange={(open) => { if (open) void loadKbs() }} menu={{ items: kbOptions.map((kb) => ({ key: kb.id, label: kb.name, disabled: !kb.ingested })), selectable: true, multiple: true, selectedKeys: kbIds, onSelect: ({ selectedKeys }) => applyKbKeys(selectedKeys), onDeselect: ({ selectedKeys }) => applyKbKeys(selectedKeys), }}><Button type="text" className="ft-composer-send" title={t(locale, 'composer.kbButton')} aria-label={t(locale, 'composer.kbButton')}><span className="ft-at-glyph">@</span></Button></Dropdown>
              </div>
              <PermissionControls value={permissionMode} locale={locale} onChange={(cfg) => { setPermissionMode(cfg); setLastPermissionMode(cfg) }} />
            </div>
        </div>
        <div className="ft-composer-main">
          <div className="ft-composer-input-wrap">
            <KbChipInput
              ref={chipInputRef}
              kbIds={kbIds}
              kbOptions={kbOptions}
              placeholder={t(locale, 'composer.placeholder')}
              onTextChange={handleTextChange}
              onKbIdsChange={handleKbIdsChange}
              onSubmitKey={send}
            />
          </div>
        <div className="ft-composer-model-row">
        <div className="ft-composer-bottom-right">
          {modelTaken ? (
            <HostSlotOutlet name="conversation.input.model" />
          ) : (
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
          )}
          <HostSlotOutlet name="conversation.input.right" />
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
      </div>
  )

  return (
    <div className="ft-new-task">
      <div className="ft-hero">
        <h2 className="ft-hero-title">{t(locale, 'hero.noSelection.title')}</h2>
        <p className="ft-hero-sub">{t(locale, 'hero.noSelection.sub')}</p>
        <div className="ft-hero-chips">
          {chipKeys.map((key) => {
            const label = t(locale, key as MessageKey)
            return (
              <button
                key={key}
                type="button"
                className="ft-chip"
                onClick={() => void handleChipSend(label)}
              >
                {label}
              </button>
            )
          })}
        </div>
      </div>
      <div className="ft-composer">
        {pendingAttachments.length > 0 && (
          <div
            className="ft-composer-attachments"
            style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 6 }}
          >
            {pendingAttachments.map((a) => {
              const canPreview = !!a.artifactId
              return (
                <span
                  key={a.id}
                  title={canPreview ? `${a.name} — ${t(locale, 'attachment.openPreview')}` : a.name}
                  role={canPreview ? 'button' : undefined}
                  tabIndex={canPreview ? 0 : undefined}
                  onClick={
                    canPreview
                      ? () => {
                          const cur = store.activeSessionId
                          if (cur) dispatch({ type: 'ui/selectArtifact', sessionId: cur, artifactId: a.artifactId as string })
                        }
                      : undefined
                  }
                  onKeyDown={
                    canPreview
                      ? (e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            const cur = store.activeSessionId
                            if (cur) dispatch({ type: 'ui/selectArtifact', sessionId: cur, artifactId: a.artifactId as string })
                          }
                        }
                      : undefined
                  }
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    padding: '2px 8px',
                    borderRadius: 4,
                    background: 'rgba(0,0,0,0.04)',
                    fontSize: 12,
                    cursor: canPreview ? 'pointer' : undefined,
                  }}
                  className={canPreview ? 'ft-composer-attachment-clickable' : undefined}
                >
                  {a.name}
                  <button
                    type="button"
                    aria-label={t(locale, 'composer.removeAttachment')}
                    onClick={(e) => {
                      e.stopPropagation()
                      setPendingAttachments((prev) => prev.filter((x) => x.id !== a.id))
                    }}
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
              )
            })}
          </div>
        )}
        <HostSlotOutlet name="conversation.input.dock" />
        <HostSlotOutlet name="conversation.input.plan" />
        <div style={{ position: 'relative' }}>
          <div
            style={{
              position: 'absolute',
              inset: 0,
              zIndex: 2,
              pointerEvents: 'none',
              display: 'flex',
              alignItems: 'flex-start',
              justifyContent: 'flex-end',
              padding: 4,
            }}
          >
            <div style={{ pointerEvents: 'auto' }}>
              <HostSlotOutlet name="conversation.input.overlay" />
            </div>
          </div>
          <HostSlotOutlet name="conversation.composer.bar" />
          <HostSlotOutlet
            name="conversation.composer"
            owner={{ children: card }}
            opts={{ fallback: card, overlay: true }}
          />
        </div>
        <HostSlotOutlet name="conversation.composer.dock" />
      </div>
    </div>
  )
}
