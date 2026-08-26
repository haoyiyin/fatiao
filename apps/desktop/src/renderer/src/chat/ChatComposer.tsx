import { useState, useCallback, useEffect, useRef, type KeyboardEvent } from 'react'
import { Button, Select, App } from 'antd'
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
import { getKbIds, type ModelOverride, QueuedMessage, Attachment, SessionPermissionMode, KBTextSegment } from '../types/session'
import type { PermissionConfig } from '@fatiao/shared'
import {
  FOCUS_COMPOSER_EVENT,
  scheduleComposerFocus,
} from './composerFocus'
import {
  composerReportDraft,
  composerRegister,
  composerApplySetDraft,
  composerApplyPushAttachment,
} from './composerBridge'
import { useConfirmFullPermission } from './permissionConfirm'
import QueueStrip from './QueueStrip'
import { openPluginConfigPage } from '../layout/settingsNav'
import RefChipInput, { type RefChipInputHandle } from './KbChipInput'
import { HostSlotOutlet, useSlotHasOccupant } from '../slots/SlotHost'
import { warmupOnce } from './composerWarmup'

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
    opts?: {
      modelOverride?: ModelOverride | null
      knowledgeBases?: { id: string; name: string }[]
      kbSegments?: KBTextSegment[]
      mounts?: Record<string, unknown>
    },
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
  // Fresh snapshot of store read by stable callbacks (loadKbs) so they don't
  // need to depend on the whole store object (which changes on every streaming
  // update). Updated each render below.
  const storeRef = useRef(store)
  storeRef.current = store
  const { settings, setLastPermissionMode } = useSettings()
  const { locale, lastChatModel } = settings
  const { message: msg } = App.useApp()
  const textRef = useRef('')
  const [hasText, setHasText] = useState(false)
  const [pendingAttachments, setPendingAttachments] = useState<Attachment[]>([])
  const chipInputRef = useRef<RefChipInputHandle>(null)
  const { options, loading: modelsLoading } = useChatModelOptions()
  const [kbOptions, setKbOptions] = useState<{ id: string; name: string; ingested: boolean }[]>([])
  const [kbFactoryOn, setKbFactoryOn] = useState(true)
  const [modelsFactoryOn, setModelsFactoryOn] = useState(false)
  const [modelsFactorySlug, setModelsFactorySlug] = useState<string | null>(null)

  const handleTextChange = useCallback((v: string) => {
    textRef.current = v
    setHasText(v.trim().length > 0)
    composerReportDraft(v)
  }, [store.activeSessionId, dispatch])

  const focusChipInput = useCallback(() => chipInputRef.current?.focus() ?? false, [])

  const loadKbs = useCallback(async () => {
    // Read the current session snapshot from the ref so this callback can stay
    // stable (deps [dispatch]) and not re-fire on every store change mid-stream.
    const { activeSessionId, sessions } = storeRef.current
    const res = (await window.api.kbList()) as {
      ok?: boolean
      fatiaoCode?: string
      value?: { id: string; name: string; files?: { status?: string }[] }[]
    }
    if (res?.fatiaoCode === 'E_PLUGIN_DISABLED') {
      setKbFactoryOn(false)
      setKbOptions([])
      const sid = activeSessionId
      const leftover = getKbIds(sessions.find((s) => s.id === sid))
      for (const id of leftover) chipInputRef.current?.removeChip(id)
      if (sid && leftover.length > 0) {
        dispatch({
          type: 'session/setMounts',
          sessionId: sid,
          mounts: { kb: [] },
        })
      }
      return
    }
    if (res?.ok === false) return
    setKbFactoryOn(true)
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
    const activeKbIds = getKbIds(sessions.find((s) => s.id === activeSessionId))
    const pruned = activeKbIds.filter((id) => ingestedIds.has(id))
    if (pruned.length !== activeKbIds.length) {
      dispatch({
        type: 'session/setMounts',
        sessionId: activeSessionId!,
        mounts: { kb: pruned },
      })
    }
  }, [dispatch])

  useEffect(() => {
    void loadKbs()
  }, [loadKbs])

  // ── Plugin composer bridge (capability-gated: composer) ──
  useEffect(() => {
    const offBridge = composerRegister({
      setDraft: (text: string) => {
        textRef.current = text
        chipInputRef.current?.setText(text)
        handleTextChange(text)
      },
      pushAttachment: (a: Attachment) => {
        setPendingAttachments((prev) => [...prev, { ...a, id: a.id ?? crypto.randomUUID() }])
      },
    })
    const offSet = window.api.onPluginComposerSetDraft((text) => composerApplySetDraft(text))
    const offPush = window.api.onPluginComposerPushAttachment((a) =>
      composerApplyPushAttachment(a as Attachment),
    )
    return () => {
      offBridge()
      offSet()
      offPush()
    }
  }, [handleTextChange])

  useEffect(() => {
    const off =
      typeof window.api.onPluginsChanged === 'function'
        ? window.api.onPluginsChanged(() => {
            void loadKbs()
          })
        : undefined
    return () => {
      off?.()
    }
  }, [loadKbs])

  // KB upload progress (any phase) → refresh so disabled state stays current.
  useEffect(() => {
    const off = window.api.onKbProgress(() => {
      void loadKbs()
    })
    return off
  }, [loadKbs])

  // "Add custom model" option is gated by an enabled pack that declares the
  // 'model' runtime port (not by a hardcoded slug). Off until a load confirms.
  const loadModelsFactory = useCallback(async () => {
    try {
      const res = (await window.api.pluginsList()) as {
        ok?: boolean
        value?: { slug?: string; enabled?: boolean; capabilities?: Record<string, boolean> }[]
      }
      if (res?.ok === false) return
      const rows = Array.isArray(res?.value) ? res.value : []
      const modelRow = rows.find((r) => r.enabled && (r.capabilities?.model === true)) ?? null
      setModelsFactoryOn(modelRow !== null)
      setModelsFactorySlug(modelRow?.slug ?? null)
    } catch {
      // keep conservative default (off) until a load succeeds
    }
  }, [])

  useEffect(() => {
    void loadModelsFactory()
    const off =
      typeof window.api.onPluginsChanged === 'function'
        ? window.api.onPluginsChanged(() => void loadModelsFactory())
        : undefined
    return () => {
      off?.()
    }
  }, [loadModelsFactory])

  const activeSession = store.sessions.find((s) => s.id === store.activeSessionId)
  const kbIds = getKbIds(activeSession)

  const handleKbIdsChange = useCallback(
    (ids: string[]) => {
      if (!store.activeSessionId) return
      dispatch({
        type: 'session/setMounts',
        sessionId: store.activeSessionId,
        mounts: { kb: ids },
      })
    },
    [store.activeSessionId, dispatch],
  )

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
        if (modelsFactorySlug) openPluginConfigPage('plugin:' + modelsFactorySlug)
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
  }, [store.activeSessionId, focusChipInput])

  // Re-focus when run ends so caret returns after Stop/done.
  useEffect(() => {
    if (!running) return scheduleComposerFocus(focusChipInput, { attempts: 4, gapMs: 30 })
  }, [running, focusChipInput])

  // Legacy suggestion chip fill (kept for other fillers). New hero chips auto-send via onSend.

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
  const sendDisabled = (!hasText && pendingAttachments.length === 0) || !canResolveModel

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
      value?: { name: string; relPath: string; size: number; artifactId?: string }[]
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
    const trimmed = textRef.current.trim()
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
    // Snapshot chips/segments BEFORE clear — setText('') used to keep chips
    // and getSegments() after that lost the typed text (only chips remained).
    const sentKbs = kbFactoryOn
      ? kbOptions.filter((k) => kbIds.includes(k.id) && k.ingested)
      : []
    const sentIds = kbFactoryOn
      ? kbIds.filter((id) => kbOptions.find((k) => k.id === id)?.ingested)
      : []
    const segs = kbFactoryOn ? chipInputRef.current?.getSegments() : undefined
    chipInputRef.current?.clear()
    void Promise.resolve(
      onSend(
        trimmed,
        { modelOverride: mo, knowledgeBases: sentKbs, kbSegments: segs, mounts: { kb: sentIds } },
        atts,
      ),
    ).then((ok) => {
      if (ok === false) {
        chipInputRef.current?.setText(trimmed)
        for (const kb of sentKbs) chipInputRef.current?.insertChip(kb)
        msg.warning(t(locale, 'queue.full'))
      } else {
        if (kbIds.length > 0) {
          dispatch({
            type: 'session/setMounts',
            sessionId: store.activeSessionId!,
            mounts: { kb: [] },
          })
        }
        setPendingAttachments((prev) => prev.filter((p) => !atts.some((s) => s.id === p.id)))
      }
    })
  }, [store.activeSessionId, onSend, locale, modelOverride, options, dispatch, lastChatModel, msg, pendingAttachments, kbIds, kbOptions, kbFactoryOn])

  const modelTaken = useSlotHasOccupant('conversation.input.model')

  // Warmup the agent sandbox on focus or first printable key while empty.
  // Silent, throttled once-per-sessionId, fire-and-forget.
  const warmup = useCallback(() => {
    if (!store.activeSessionId) return
    // Match the run's warmup identity so a KB session's pooled worker is reused
    // instead of disposed + cold-spawned. Filter to ingested KBs (same set the
    // run actually sends).
    warmupOnce(store.activeSessionId, {
      mounts: kbFactoryOn
        ? { kb: kbIds.filter((id) => kbOptions.find((k) => k.id === id)?.ingested) }
        : {},
      modelOverride: modelOverride ?? undefined,
    })
  }, [store.activeSessionId, modelOverride, kbIds, kbOptions, kbFactoryOn])

  const handleComposerKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      if (textRef.current) return
      if (e.key.length !== 1 || e.ctrlKey || e.metaKey || e.altKey) return
      warmup()
    },
    [warmup],
  )

  const card = (
      <div className="ft-composer-card">
        <div className="ft-composer-left-rail">
            <div className="ft-composer-left-rail-slot">
              <HostSlotOutlet
                name="conversation.input.left"
                owner={{ sessionId: store.activeSessionId, kbIds, kbOptions, applyKbKeys, loadKbs, disabled: !kbFactoryOn, locale }}
              />
            </div>
            <div className="ft-composer-left-rail-bottom">
              <div className="ft-composer-left-rail-actions">
                <Button
                  type="text"
                  className="ft-composer-send"
                  icon={<PaperClipOutlined />}
                  onClick={handleUpload}
                  title={t(locale, 'composer.upload')}
                  aria-label={t(locale, 'composer.upload')}
                />
              </div>
              <PermissionControls
                value={activeSession?.permissionMode}
                locale={locale}
                onChange={(cfg) => {
                  if (!store.activeSessionId) return
                  dispatch({ type: 'session/setPermissionMode', sessionId: store.activeSessionId, permissionMode: cfg })
                  setLastPermissionMode(cfg)
                }}
              />
            </div>
        </div>
        <div className="ft-composer-main">
        <div className="ft-composer-input-wrap">
          <RefChipInput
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
          value={displayModelValue}
          onChange={handleModelChange}
          options={[
            ...options.map((o) => ({ label: o.label, value: o.value })),
            ...(modelsFactoryOn
              ? [{
                  label: t(locale, 'composer.model.addCustom'),
                  value: '__add_custom_model__',
                }]
              : []),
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
        )}
          <HostSlotOutlet name="conversation.input.right" />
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
        </div>
      </div>
  )

  return (
    <div className="ft-composer" onFocus={warmup} onKeyDown={handleComposerKeyDown}>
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
                        const sid = store.activeSessionId
                        if (sid) dispatch({ type: 'ui/selectArtifact', sessionId: sid, artifactId: a.artifactId as string })
                      }
                    : undefined
                }
                onKeyDown={
                  canPreview
                    ? (e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          const sid = store.activeSessionId
                          if (sid) dispatch({ type: 'ui/selectArtifact', sessionId: sid, artifactId: a.artifactId as string })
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
      <HostSlotOutlet name="conversation.input.dock" owner={{ sessionId: store.activeSessionId }} />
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
  )
}
