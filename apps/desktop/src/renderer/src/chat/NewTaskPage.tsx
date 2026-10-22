import { useState, useCallback, useEffect, useRef } from 'react'
import { Button, Select, App } from 'antd'
import { SendOutlined, PaperClipOutlined } from '@ant-design/icons'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import { useChatModelOptions, parseModelValue, modelValueFromOverride } from '../hooks/useChatModelOptions'
import { ContextUsageRing } from './ContextUsageRing'
import type { ModelOverride, Attachment, SessionPermissionMode } from '../types/session'
import {
  FILL_COMPOSER_EVENT,
  scheduleComposerFocus,
  requestComposerFocus,
} from './composerFocus'
import { composerRegister, composerApplySetDraft, composerApplyPushAttachment } from './composerBridge'
import { dropRemovedStaged } from './dropStagedUpload'
import { isSendableText } from './sendableText'
import { isAttachInFlight, withAttachLock, DRAFT_ATTACH_KEY } from './attachSingleFlight'
import { PermissionControls, ProjectSelect, ATTACHMENT_MAX, MAX_MESSAGE_CHARS } from './ChatComposer'
import RefChipInput, { type RefChipInputHandle } from './KbChipInput'
import { HostSlotOutlet, useSlotHasOccupant } from '../slots/SlotHost'
import { warmupOnce } from './composerWarmup'
import { withAddModelRow, isAddModelValue } from './composerModelOptions'
import { uploadErrorText, localizeUploadWarnings, uploadWarningSeparator, UPLOAD_TOAST_DURATION_S } from './toast'
import { openSettingsModelPage } from '../layout/settingsNav'
import { TaskHeatmap } from './TaskHeatmap'
import { planHeroDrop } from './heroDrop'

/**
 * Session id reserved for the unsent draft the hero page is working on. Lives at
 * module scope so unmounting the page (view switch) does not orphan the staged
 * uploads: a remount reuses the id instead of creating a second session for what
 * the user sees as one draft (issue #6).
 */
let pendingDraftSid: string | null = null

/** QA11 F1c — the hero page's unsent draft, persisted across a restart.
 *  The hero page has no session row to carry text, so this dedicated key is its
 *  restore carrier (written on text change, restored on mount, cleared on send). */
const HERO_DRAFT_KEY = 'fatiao.draft.v1'

interface NewTaskPageProps {
  onSubmit: (
    text: string,
    opts?: {
      modelOverride?: ModelOverride | null
      permissionMode?: SessionPermissionMode
      attachments?: Attachment[]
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
    lastPermissionMode ?? { approvals: 'skip' },
  )
  const [modelVal, setModelVal] = useState<string | undefined>(() =>
    modelValueFromOverride(lastChatModel ?? null),
  )
  const submittingRef = useRef(false)
  const chipInputRef = useRef<RefChipInputHandle>(null)
  // Drag affordance mirroring ChatComposer's: the drop target has to show that a
  // drop will land here, otherwise the hero looks inert while the pointer is over it.
  const [draggingFiles, setDraggingFiles] = useState(false)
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

  const handleTextChange = useCallback((v: string) => {
    textRef.current = v
    setHasText(isSendableText(v))
    // QA11 F1c hero-page draft: this page renders when there is NO active session
    // (ChatPanel.tsx renders NewTaskPage only while activeSessionId === null), so the
    // store path (a per-session draftText row, persisted by storage.ts) has nothing to
    // key on — "type a draft on the hero, restart" lost the text (acceptance probe).
    // A dedicated localStorage key carries exactly that one unsent draft across a
    // restart. Written synchronously (the payload is one short string; the
    // beforeunload handler does not run for a hard kill) and ONLY from this page:
    // the session composer's own store draft (ChatComposer/persistDraft) is the
    // carrier once a session exists, and this key is cleared on send so a sent
    // draft can never resurrect on the hero.
    try {
      if (isSendableText(v)) localStorage.setItem(HERO_DRAFT_KEY, v)
      else localStorage.removeItem(HERO_DRAFT_KEY)
    } catch { /* quota/denied — draft restore is best-effort, never block typing */ }
    // The store-path hand-off (below) is unchanged: it still writes the row draft
    // when a session already exists to carry it (attach flow / session view switch).
    const sid = store.activeSessionId ?? pendingDraftSid
    if (!sid) return
    const row = store.sessions.find((x) => x.id === sid)
    if (!row || (row.draftText ?? '') === v) return
    // draftAttachments is REQUIRED on this action and the reducer assigns it
    // unconditionally (SessionContext.tsx:912) — echo the snapshot, never wipe it.
    dispatch({
      type: 'session/setDraftAttachments',
      sessionId: sid,
      draftAttachments: row.draftAttachments ?? [],
      draftText: v,
    })
  }, [store, dispatch])

  // QA11 F1c — restore the hero draft on mount (the page has no session row, so
  // this localStorage key is the only carrier across a restart). Runs once; the
  // chip input may still be mounting on the first frame, so it retries via the
  // ref until the editable exists. Never overwrites text the user already typed.
  useEffect(() => {
    const restore = () => {
      let saved: string | null = null
      try { saved = localStorage.getItem(HERO_DRAFT_KEY) } catch { saved = null }
      if (!saved || !isSendableText(saved)) return
      if (isSendableText(textRef.current)) return // user already typing — do not clobber
      const chipInput = chipInputRef.current
      if (!chipInput) return false
      chipInput.setText(saved)
      textRef.current = saved
      setHasText(true)
      return true
    }
    if (restore()) return
    const t = window.setTimeout(restore, 400)
    return () => window.clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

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
    // Match the run's warmup identity (model) so the pooled worker is reused
    // instead of disposed + cold-spawned. Best-effort: fired once per sessionId.
    const mo = modelVal ? parseModelValue(modelVal) : null
    warmupOnce(store.activeSessionId, {
      modelOverride: mo ?? undefined,
    })
  }, [store.activeSessionId, modelVal])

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

  const handleAttachUnlocked = useCallback(async () => {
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
    const upload = window.api.uploadFiles as (p: { sessionId: string; locale?: string }) => Promise<{
      ok: boolean
      value?: { name: string; relPath: string; size: number; artifactId?: string }[]
      warnings?: (string | { message?: string; fatiaoCode?: string; vars?: Record<string, string | number> })[]
      message?: string
      fatiaoCode?: string
      vars?: Record<string, string | number>
    }>
    const r = await upload({ sessionId: sid, locale })
    if (!r.ok) {
      msg.error(uploadErrorText(locale, r), UPLOAD_TOAST_DURATION_S)
      return
    }
    if (r.warnings?.length)
      msg.warning(
        localizeUploadWarnings(r.warnings, locale).join(uploadWarningSeparator(locale)),
        UPLOAD_TOAST_DURATION_S,
      )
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
      pendingDraftSid = null
      requestComposerFocus()
    } else {
      setPendingAttachments((prev) => [...prev, ...files])
      for (const a of files) { try { chipInputRef.current?.insertAttachment(a) } catch {} }
    }
  }, [store.activeSessionId, dispatch, locale, msg, pendingAttachments])

  // #21: one picker at a time on this page — the draft's session id is created
  // inside the inner body, so the page is the lock key. Main survives the race
  // (it resolves the destination after the picker); this stops a second click
  // from stacking another native dialog on top of the first.
  const handleAttach = useCallback(async () => {
    if (isAttachInFlight(DRAFT_ATTACH_KEY)) return
    await withAttachLock(DRAFT_ATTACH_KEY, handleAttachUnlocked)
  }, [handleAttachUnlocked])

  /**
   * Stage dropped bytes through the SAME path the paperclip uses.
   *
   * Measured defect (ARM-A6-01): the hero card had no drag handlers at all, so a
   * file dropped on the New Task screen did nothing and reported nothing — the
   * session composer had them, this page never did. The staging machinery was
   * already here (`handleAttachUnlocked` reserves a draft session id and uploads
   * into `sessions/.staging/<id>/uploads/`), so a drop only has to resolve the
   * draft id the same way and hand the bytes to `session:ingestFiles`, which is
   * the dialog-free twin of the picker's `session:uploadFiles`. Reports reuse
   * `uploadErrorText` / `localizeUploadWarnings` so a drop warning is localized
   * exactly like a picker warning instead of a second, untranslated channel.
   */
  const handleDropFiles = useCallback(async (fileList: ArrayLike<File> | null | undefined) => {
    const currentCount = chipInputRef.current?.getAttachments()?.length ?? pendingAttachments.length
    const plan = planHeroDrop(fileList, currentCount, ATTACHMENT_MAX)
    if (!plan.accepted.length && !plan.oversize.length && !plan.overLimit) return
    for (const file of plan.oversize) {
      msg.warning(uploadErrorText(locale, {
        fatiaoCode: 'E_UPLOAD_OVERSIZE',
        vars: { name: file.name, limit: '50MB' },
      }), UPLOAD_TOAST_DURATION_S)
    }
    if (plan.overLimit) msg.warning(t(locale, 'composer.attachLimit'))
    if (!plan.accepted.length) return
    // Same one-at-a-time rule as the picker: a second drop must not race the first
    // upload's staging-dir sweep (issue #21).
    if (isAttachInFlight(DRAFT_ATTACH_KEY)) return
    await withAttachLock(DRAFT_ATTACH_KEY, async () => {
      const existingSid = store.activeSessionId
      let sid = existingSid ?? pendingDraftSid
      if (!sid) {
        sid = crypto.randomUUID()
        pendingDraftSid = sid
      }
      try {
        const files = await Promise.all(plan.accepted.map(async (file) => ({
          name: file.name,
          bytes: new Uint8Array(await file.arrayBuffer()),
        })))
        const result = (await window.api.sessionIngestFiles({ sessionId: sid, files })) as {
          ok: boolean
          value?: { name: string; relPath: string; size: number; artifactId?: string }[]
          warnings?: (string | { message?: string; fatiaoCode?: string; vars?: Record<string, string | number> })[]
          message?: string
          fatiaoCode?: string
          vars?: Record<string, string | number>
        }
        if (!result.ok) {
          msg.error(uploadErrorText(locale, result), UPLOAD_TOAST_DURATION_S)
          return
        }
        if (result.warnings?.length)
          msg.warning(
            localizeUploadWarnings(result.warnings, locale).join(uploadWarningSeparator(locale)),
            UPLOAD_TOAST_DURATION_S,
          )
        const staged = (result.value ?? []).map((f) => ({ id: crypto.randomUUID(), ...f })) as Attachment[]
        if (!staged.length) return
        if (!existingSid) {
          // Same atomic hand-off as the picker: create the draft session now that
          // the bytes are staged, and pass text + chips over in one dispatch so
          // the composer never paints an empty hand-off state.
          dispatch({ type: 'session/create', sessionId: sid, modelOverride: null })
          dispatch({ type: 'session/setProjectPath', sessionId: sid, projectPath })
          dispatch({ type: 'session/setDraftAttachments', sessionId: sid, draftAttachments: staged, draftText: textRef.current })
          pendingDraftSid = null
          requestComposerFocus()
        } else {
          setPendingAttachments((prev) => [...prev, ...staged])
          for (const a of staged) { try { chipInputRef.current?.insertAttachment(a) } catch {} }
        }
      } catch (error) {
        msg.error(error instanceof Error ? error.message : t(locale, 'chat.failed'), UPLOAD_TOAST_DURATION_S)
      }
    })
  }, [store.activeSessionId, dispatch, locale, msg, pendingAttachments, projectPath])

  const send = useCallback(async () => {
    if (submittingRef.current) return
    const currentTrimmed = textRef.current.trim()
    const domAtts0 = chipInputRef.current?.getAttachments()
    const atts0: Attachment[] = domAtts0 !== undefined ? domAtts0 : pendingAttachments
    if (!isSendableText(textRef.current) && atts0.length === 0) return
    // WIN-C3-01: the hero composer had no length gate (ChatComposer.send has one),
    // so a 100,001-char paste was submitted, the box was cleared, and the run then
    // failed in-chat — the text survived only in a bubble the user could not edit.
    // Same limit, same key, same toast, and the text stays in the box.
    if (textRef.current.length > MAX_MESSAGE_CHARS) {
      msg.warning(t(locale, 'composer.tooLong'))
      return
    }
    if (atts0.length > ATTACHMENT_MAX) {
      msg.warning(t(locale, 'composer.attachLimit'))
      return
    }
    const atts = atts0
    if (atts.length > 0) setPendingAttachments([])
    // QA11 F1c: drop the hero restart carrier the moment the send is admitted —
    // onSubmit resolves only at turn end, so clearing after the await would
    // resurrect the draft if the app is killed mid-turn.
    try { localStorage.removeItem(HERO_DRAFT_KEY) } catch { /* best-effort */ }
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
        projectPath,
      })
      clearingForSendRef.current = true
      chipInputRef.current?.clear()
      clearingForSendRef.current = false
      if (ok) setPendingAttachments([])
    } catch {
      /* send already left the box; no restore, no toast */
    } finally {
      queueMicrotask(() => {
        submittingRef.current = false
        setSubmitting(false)
      })
    }
  }, [modelVal, onSubmit, options, projectPath, pendingAttachments, locale, msg])

  // Send disabled: empty text + no attachments, submitting, or no model options.
  const sendDisabled = (!hasText && pendingAttachments.length === 0) || submitting || options.length === 0

  const modelTaken = useSlotHasOccupant('conversation.input.model')

  const card = (
        <div
          className={`ft-composer-card${draggingFiles ? ' ft-composer-dragging' : ''}`}
          // ARM-A6-01: the hero card had NO drag handlers, so a drop on the New Task
          // screen was a silent no-op while the same file dropped one screen later
          // on the session composer worked. Same four handlers, same visual cue
          // (outline) as ChatComposer so the two composers behave identically.
          style={draggingFiles ? { outline: '2px dashed currentColor', outlineOffset: -4 } : undefined}
          onDragEnter={(e) => { e.preventDefault(); if (e.dataTransfer.types.includes('Files')) setDraggingFiles(true) }}
          onDragOver={(e) => { e.preventDefault(); if (e.dataTransfer.types.includes('Files')) { e.dataTransfer.dropEffect = 'copy'; setDraggingFiles(true) } }}
          onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDraggingFiles(false) }}
          onDrop={(e) => { e.preventDefault(); setDraggingFiles(false); void handleDropFiles(e.dataTransfer.files) }}
        >
        <div className="ft-composer-top">
        <div className="ft-composer-left-rail">
            <div className="ft-composer-left-rail-slot">
              <HostSlotOutlet
                name="conversation.input.left"
                owner={{ sessionId: store.activeSessionId, locale }}
              />
            </div>
        </div>
        <div className="ft-composer-main">
          <div className="ft-composer-input-wrap">
            <RefChipInput
              ref={chipInputRef}
              placeholder={t(locale, 'composer.placeholder')}
              onTextChange={handleTextChange}
              onAttachmentsChange={handleAttachmentsChange}
              onSubmitKey={send}
            />
            <Button type="text" className="ft-composer-send ft-composer-upload-corner" icon={<PaperClipOutlined />} onClick={handleAttach} title={t(locale, 'composer.upload')} aria-label={t(locale, 'composer.upload')} />
          </div>
        </div>
        </div>
        <div className="ft-composer-model-row">
        <div className="ft-composer-bottom-left">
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
              if (isAddModelValue(val)) {
                openSettingsModelPage()
                return
              }
              setModelVal(val)
            }}
            options={withAddModelRow(
              options.map((o) => ({ label: o.label, value: o.value })),
              t(locale, 'settings.model.add.mode.builtin'),
            )}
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
          <div className="ft-slot-scroll-x" style={{ maxWidth: 240 }}>
            <HostSlotOutlet name="conversation.input.right" />
          </div>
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

  return (
    <div className="ft-new-task">
      <div className="ft-hero">
        <h2 className="ft-hero-title">{t(locale, 'hero.noSelection.title')}</h2>
        <p className="ft-hero-sub">{t(locale, 'hero.noSelection.sub')}</p>
        {/* hero.chips.* keys are retained in the locale packs for parity; the
            chip row itself was removed (it crowded the hero above the heatmap). */}
        <TaskHeatmap locale={locale} />
      </div>
      <div className="ft-composer">

        <div className="ft-input-dock-scroll">
          <HostSlotOutlet
            name="conversation.input.dock"
            owner={{
            sessionId: store.activeSessionId,
            locale,
            }}
          />
        </div>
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
          <div className="ft-slot-scroll-x">
          <HostSlotOutlet name="conversation.composer.bar" />
        </div>
          <HostSlotOutlet
            name="conversation.composer"
            owner={{ children: card }}
            opts={{ fallback: card, overlay: true }}
          />
        </div>
        <div className="ft-composer-dock-scroll">
          <HostSlotOutlet
            name="conversation.composer.dock"
            owner={{
            sessionId: store.activeSessionId,
            locale,
            }}
          />
        </div>
      </div>
    </div>
  )
}
