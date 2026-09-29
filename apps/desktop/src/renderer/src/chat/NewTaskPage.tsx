import { useState, useCallback, useEffect, useMemo, useRef } from 'react'
import { Button, Select, App } from 'antd'
import { SendOutlined, PaperClipOutlined } from '@ant-design/icons'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { t, type MessageKey } from '../i18n/i18n'
import { useChatModelOptions, parseModelValue, modelValueFromOverride } from '../hooks/useChatModelOptions'
import { ContextUsageRing } from './ContextUsageRing'
import type { ModelOverride, Attachment, KBTextSegment, SessionPermissionMode } from '../types/session'
import {
  FILL_COMPOSER_EVENT,
  scheduleComposerFocus,
  requestComposerFocus,
} from './composerFocus'
import { composerRegister, composerApplySetDraft, composerApplyPushAttachment } from './composerBridge'
import { dropRemovedStaged } from './dropStagedUpload'
import { shuffleSuggestionKeys } from './suggestionChips'
import { PermissionControls, ProjectSelect, ATTACHMENT_MAX } from './ChatComposer'
import RefChipInput, { type RefChipInputHandle } from './KbChipInput'
import { HostSlotOutlet, useSlotHasOccupant } from '../slots/SlotHost'
import { warmupOnce } from './composerWarmup'

/**
 * Session id reserved for the unsent draft the hero page is working on. Lives at
 * module scope so unmounting the page (view switch) does not orphan the staged
 * uploads: a remount reuses the id instead of creating a second session for what
 * the user sees as one draft (issue #6).
 */
let pendingDraftSid: string | null = null

interface NewTaskPageProps {
  onSubmit: (
    text: string,
    opts?: {
      modelOverride?: ModelOverride | null
      permissionMode?: SessionPermissionMode
      attachments?: Attachment[]
      knowledgeBases?: { id: string; name: string }[]
      kbSegments?: KBTextSegment[]
      mounts?: Record<string, unknown>
      projectPath?: string | null
    },
  ) => void | boolean | Promise<void | boolean>
}

export default function NewTaskPage({ onSubmit }: NewTaskPageProps): JSX.Element {
  const { settings } = useSettings()
  const { locale, lastChatModel, lastPermissionMode } = settings
  const textRef = useRef('')
  const [hasText, setHasText] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [projectPath, setProjectPath] = useState<string | null>(null)
  const [permissionMode, setPermissionMode] = useState<SessionPermissionMode>(
    lastPermissionMode ?? { approvals: 'auto' },
  )
  const [modelVal, setModelVal] = useState<string | undefined>(() =>
    modelValueFromOverride(lastChatModel ?? null),
  )
  const submittingRef = useRef(false)
  const chipInputRef = useRef<RefChipInputHandle>(null)
  // `clear()` (called on send) also fires onAttachmentsChange([]): dropping the
  // staged copies then would delete files the message is about to need, because
  // the first send of a fresh session has no index entry yet (ensureDir runs
  // afterwards). Suppress drops for that synchronous window.
  const clearingForSendRef = useRef(false)
  // Session id reserved for an unsent draft: session/create is deliberately NOT
  // dispatched until the upload resolves (dispatching it up front switched the
  // view to ChatComposer and blanked the composer for the whole file-dialog +
  // upload window). Keeps repeat attaches on the same draft in one staging dir.
  //
  // Module scope, NOT a per-mount ref: this page unmounts whenever the user
  // switches views mid-draft, and a ref would hand the next attach a fresh id —
  // one visible draft then became two session folders (issue #6: the second 📎
  // after a page switch created a second, identically-titled session).
  // (draft sid state lives in `pendingDraftSid` at module scope)
  const { options } = useChatModelOptions()
  const { store, dispatch } = useSession()
  const { setLastPermissionMode } = useSettings()
  const { message: msg } = App.useApp()
  const [pendingAttachments, setPendingAttachments] = useState<Attachment[]>([])
  const [kbIds, setKbIds] = useState<string[]>([])
  const [kbOptions, setKbOptions] = useState<{ id: string; name: string; ingested: boolean }[]>([])
  const [kbFactoryOn, setKbFactoryOn] = useState(true)

  const handleTextChange = useCallback((v: string) => {
    textRef.current = v
    setHasText(v.trim().length > 0)
  }, [store.activeSessionId, dispatch])

  // ── Plugin composer bridge (capability-gated: composer) ──
  // NewTaskPage renders the conversation.input.left seat too (no active session
  // yet), so it must subscribe to the same setDraft push as ChatComposer —
  // otherwise a plugin writing the draft lands nowhere while this page shows.
  useEffect(() => {
    const offBridge = composerRegister({
      setDraft: (text: string) => {
        textRef.current = text
        chipInputRef.current?.setText(text)
        handleTextChange(text)
      },
      pushAttachment: (a: Attachment) => {
        const withId = { ...a, id: a.id ?? crypto.randomUUID() } as Attachment
        setPendingAttachments((prev) => [...prev, withId])
        try { chipInputRef.current?.insertAttachment(withId) } catch {}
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

  const focusChipInput = useCallback(() => chipInputRef.current?.focus() ?? false, [])

  const handleKbIdsChange = useCallback((ids: string[]) => setKbIds(ids), [])

  const applyKbKeys = useCallback(
    (next: string[]) => {
      setKbIds(next)
    },
    [],
  )

  const loadKbs = useCallback(async () => {
    const res = (await window.api.kbList()) as {
      ok?: boolean
      fatiaoCode?: string
      value?: { id: string; name: string; files?: { status?: string }[] }[]
    }
    if (res?.fatiaoCode === 'E_PLUGIN_DISABLED') {
      setKbFactoryOn(false)
      setKbOptions([])
      setKbIds([])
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
    setKbIds((prev) => (prev.some((id) => !ingestedIds.has(id)) ? prev.filter((id) => ingestedIds.has(id)) : prev))
  }, [])

  useEffect(() => {
    void loadKbs()
  }, [loadKbs])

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
      mounts: kbFactoryOn
        ? { kb: kbIds.filter((id) => kbOptions.find((k) => k.id === id)?.ingested) }
        : {},
      modelOverride: mo ?? undefined,
    })
  }, [store.activeSessionId, modelVal, kbIds, kbOptions, kbFactoryOn])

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

  const handleAttachmentsChange = useCallback((atts: Attachment[]) => {
    // Deleting a chip drops its staged copy too (main refuses once the session
    // has a folder) — otherwise re-attaching the same name became `name_1.ext`.
    // Suppressed while send() clears the box (see clearingForSendRef).
    if (!clearingForSendRef.current) {
      dropRemovedStaged(store.activeSessionId ?? pendingDraftSid, pendingAttachments, atts)
    }
    setPendingAttachments(atts)
  }, [store.activeSessionId, pendingAttachments])

  const handleAttach = useCallback(async () => {
    // NOTE: no session/create dispatch here — see pendingDraftSidRef. The session
    // is created (and the draft handed over) only once the upload resolves, so
    // the text the user typed stays on screen while the file picker is open.
    const existingSid = store.activeSessionId
    let sid = existingSid ?? pendingDraftSid
    if (!sid) {
      sid = crypto.randomUUID()
      pendingDraftSid = sid
      // No ensureSessionDir here on purpose: an unsent draft must not create a
      // session folder (or a history row). Uploads stage under
      // sessions/.staging/<id>/uploads/ and the first send moves them in.
    }
    const currentCount = chipInputRef.current?.getAttachments()?.length ?? pendingAttachments.length
    const remaining = ATTACHMENT_MAX - currentCount
    if (remaining <= 0) {
      msg.warning(t(locale, 'composer.attachLimit'))
      return
    }
    // Sweep draft copies no live chip references BEFORE the picker scans the
    // directory (see ChatComposer) — the picker renames on collision.
    await window.api
      .pruneStagedUploads({
        sessionId: sid,
        keep: chipInputRef.current?.getAttachments()?.map((a) => a.relPath) ?? [],
      })
      .catch(() => {})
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
    let rawFiles = r.value
    if (rawFiles.length > remaining) {
      rawFiles = rawFiles.slice(0, remaining)
      msg.warning(t(locale, 'composer.attachTruncated', { n: rawFiles.length }))
    }
    const files = rawFiles.map((f) => ({ id: crypto.randomUUID(), ...f }))
    if (!existingSid) {
      // First attach of this unsent draft → create the session NOW that the
      // upload resolved, and hand the draft over atomically (text + files) so the
      // composer never renders an empty hand-off state.
      dispatch({ type: 'session/create', sessionId: sid, modelOverride: null })
      dispatch({ type: 'session/setProjectPath', sessionId: sid, projectPath })
      dispatch({ type: 'session/setDraftAttachments', sessionId: sid, draftAttachments: files, draftText: textRef.current })
      dispatch({
        type: 'session/setMounts',
        sessionId: sid,
        mounts: { ...(store.sessions.find((s) => s.id === sid)?.mounts ?? {}), kb: kbFactoryOn ? kbIds : [] },
      })
      pendingDraftSid = null
      requestComposerFocus()
    } else {
      setPendingAttachments((prev) => [...prev, ...files])
      for (const a of files) { try { chipInputRef.current?.insertAttachment(a) } catch {} }
    }
  }, [store.activeSessionId, dispatch, kbIds, kbFactoryOn, locale, msg, pendingAttachments])

  const send = useCallback(async () => {
    if (submittingRef.current) return
    const currentTrimmed = textRef.current.trim()
    const domAtts0 = chipInputRef.current?.getAttachments()
    const atts0: Attachment[] = domAtts0 !== undefined ? domAtts0 : pendingAttachments
    if (!currentTrimmed && atts0.length === 0) return
    if (atts0.length > ATTACHMENT_MAX) {
      msg.warning(t(locale, 'composer.attachLimit'))
      return
    }
    const atts = atts0
    const rawSegs0 = kbFactoryOn ? chipInputRef.current?.getSegments() : undefined
    const kbSegments0 = rawSegs0?.filter((seg) => {
      if (seg.t === 'text') return true
      const k = (seg as { kind?: string }).kind
      return k === 'kb' || k === undefined
    })
    const sentIds = kbFactoryOn
      ? kbIds.filter((id) => kbOptions.find((k) => k.id === id)?.ingested)
      : []
    if (atts.length > 0) setPendingAttachments([])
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
        attachments: atts,
        knowledgeBases: kbFactoryOn
          ? kbOptions.filter((k) => kbIds.includes(k.id) && k.ingested)
          : [],
        kbSegments: kbSegments0,
        mounts: { kb: sentIds },
        projectPath,
      })
      clearingForSendRef.current = true
      chipInputRef.current?.clear()
      clearingForSendRef.current = false
      if (ok) { setKbIds([]); setPendingAttachments([]) }
    } catch {
      /* send already left the box; no restore, no toast */
    } finally {
      queueMicrotask(() => {
        submittingRef.current = false
        setSubmitting(false)
      })
    }
  }, [modelVal, onSubmit, options, projectPath, pendingAttachments, kbIds, kbOptions, kbFactoryOn, locale, msg])

  const handleChipSend = useCallback(async (chipText: string) => {
    if (submittingRef.current) return
    const trimmed = chipText.trim()
    const domAtts0 = chipInputRef.current?.getAttachments()
    const atts0: Attachment[] = domAtts0 !== undefined ? domAtts0 : pendingAttachments
    if (!trimmed && atts0.length === 0) return
    if (atts0.length > ATTACHMENT_MAX) {
      msg.warning(t(locale, 'composer.attachLimit'))
      return
    }
    const atts = atts0
    const rawSegs1 = kbFactoryOn ? chipInputRef.current?.getSegments() : undefined
    const kbSegments1 = rawSegs1?.filter((seg) => {
      if (seg.t === 'text') return true
      const k = (seg as { kind?: string }).kind
      return k === 'kb' || k === undefined
    })
    const sentIds = kbFactoryOn
      ? kbIds.filter((id) => kbOptions.find((k) => k.id === id)?.ingested)
      : []
    if (atts.length > 0) setPendingAttachments([])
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
        attachments: atts,
        knowledgeBases: kbFactoryOn
          ? kbOptions.filter((k) => kbIds.includes(k.id) && k.ingested)
          : [],
        kbSegments: kbSegments1,
        mounts: { kb: sentIds },
        projectPath,
      })
      clearingForSendRef.current = true
      chipInputRef.current?.clear()
      clearingForSendRef.current = false
      if (ok) { setKbIds([]); setPendingAttachments([]) }
    } catch {
      /* send already left the box; no restore, no toast */
    } finally {
      queueMicrotask(() => {
        submittingRef.current = false
        setSubmitting(false)
      })
    }
  }, [modelVal, onSubmit, options, projectPath, pendingAttachments, kbIds, kbOptions, kbFactoryOn, locale, msg])

  // Send disabled: empty text + no attachments, submitting, or no model options.
  const sendDisabled = (!hasText && pendingAttachments.length === 0) || submitting || options.length === 0

  // open-webui: shuffle suggestion order each mount
  const chipKeys = useMemo(() => shuffleSuggestionKeys(), [])
  const modelTaken = useSlotHasOccupant('conversation.input.model')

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
              <div className="ft-composer-left-rail-controls">
                <PermissionControls
                  value={permissionMode}
                  locale={locale}
                  onChange={(cfg) => {
                    setPermissionMode(cfg)
                    setLastPermissionMode(cfg)
                  }}
                />
                <ProjectSelect value={projectPath} locale={locale} onChange={setProjectPath} />
              </div>
            </div>
        </div>
        <div className="ft-composer-main">
          <div className="ft-composer-input-wrap">
            <RefChipInput
              ref={chipInputRef}
              kbIds={kbIds}
              kbOptions={kbOptions}
              showKbChips={false}
              placeholder={t(locale, 'composer.placeholder')}
              onTextChange={handleTextChange}
              onKbIdsChange={handleKbIdsChange}
              onAttachmentsChange={handleAttachmentsChange}
              onSubmitKey={send}
            />
            <Button type="text" className="ft-composer-send ft-composer-upload-corner" icon={<PaperClipOutlined />} onClick={handleAttach} title={t(locale, 'composer.upload')} aria-label={t(locale, 'composer.upload')} />
          </div>
        <div className="ft-composer-model-row">
        <div className="ft-composer-bottom-right">
          <ContextUsageRing
            usage={store.sessions.find((s) => s.id === store.activeSessionId)?.contextUsage ?? null}
            selectedWindow={options.find((o) => o.value === resolved)?.contextWindow}
            locale={locale}
          />
          {modelTaken ? (
            <HostSlotOutlet name="conversation.input.model" />
          ) : (
          <Select
            className="ft-composer-model"
            size="small"
            value={resolved}
            onChange={(val) => {
              setModelVal(val)
            }}
            options={[
              ...options.map((o) => ({ label: o.label, value: o.value })),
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

        <HostSlotOutlet
          name="conversation.input.dock"
          owner={{
            sessionId: store.activeSessionId,
            kbIds,
            kbOptions,
            onKbIdsChange: handleKbIdsChange,
            disabled: !kbFactoryOn,
            locale,
          }}
        />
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
        <HostSlotOutlet
          name="conversation.composer.dock"
          owner={{
            sessionId: store.activeSessionId,
            kbIds,
            kbOptions,
            onKbIdsChange: handleKbIdsChange,
            disabled: !kbFactoryOn,
            locale,
          }}
        />
      </div>
    </div>
  )
}
