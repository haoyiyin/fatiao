import { useState, useCallback, useEffect, useRef, type KeyboardEvent } from 'react'
import { Button, Select, App, Tooltip } from 'antd'
import {
  SendOutlined,
  BorderOutlined,
  PaperClipOutlined,
} from '@ant-design/icons'
import { useSession } from '../state/SessionContext'
import { isProjectSelectionLocked, projectSelectValue } from '../state/sessionAdopt'
import { useSettings } from '../state/SettingsContext'
import { t, type AppLocale } from '../i18n/i18n'
import {
  useChatModelOptions,
  modelValueFromOverride,
  parseModelValue,
} from '../hooks/useChatModelOptions'
import type { PermissionConfig } from '@fatiao/shared'
import { getKbIds, type ModelOverride, QueuedMessage, Attachment, KBTextSegment, type SessionPermissionMode } from '../types/session'
import { useConfirmSkipPermission } from './permissionConfirm'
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
import { dropRemovedStaged } from './dropStagedUpload'
import QueueStrip from './QueueStrip'
import { ContextUsageRing } from './ContextUsageRing'
import RefChipInput, { type RefChipInputHandle } from './KbChipInput'
import { HostSlotOutlet, useSlotHasOccupant } from '../slots/SlotHost'
import { warmupOnce } from './composerWarmup'

export const ATTACHMENT_MAX = 10

/** Unsent composer body, per session. Survives ChatComposer remount on session switch. */
type ComposerStash = { text: string; attachments: Attachment[] }
const composerStash = new Map<string, ComposerStash>()

function toPermissionConfig(pm: SessionPermissionMode | undefined | null): PermissionConfig {
  if (pm == null) return { approvals: 'auto' }
  if (typeof pm === 'string') return pm === 'full' ? { approvals: 'skip' } : { approvals: 'auto' }
  return pm.approvals === 'skip' ? { approvals: 'skip' } : { approvals: 'auto' }
}

/**
 * Run permission picker (left rail, next to the project picker).
 *   auto (default) — the auto-approval reviewer gates tool calls;
 *   跳过            — the reviewer is bypassed entirely (confirmed first).
 */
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
  const confirmSkip = useConfirmSkipPermission()

  const handle = (approvals: PermissionConfig['approvals']): void => {
    if (approvals === 'skip' && cfg.approvals !== 'skip') {
      confirmSkip(locale, () => onChange({ approvals }))
      return
    }
    onChange({ approvals })
  }

  return (
    <Select
      className="ft-composer-permission"
      size="small"
      variant="borderless"
      popupMatchSelectWidth={false}
      value={cfg.approvals}
      onChange={handle}
      options={[
        { value: 'auto', label: t(locale, 'chat.permissionAuto') },
        { value: 'skip', label: t(locale, 'chat.permissionSkip') },
      ]}
      title={t(locale, 'chat.permissionMode')}
      aria-label={t(locale, 'chat.permissionMode')}
    />
  )
}

const PICK_PROJECT = '__pick_project_folder__'

export function ProjectSelect({
  value,
  locale,
  disabled = false,
  onChange,
}: {
  value?: string | null
  locale: AppLocale
  disabled?: boolean
  onChange: (path: string | null) => void
}): JSX.Element {
  const { message } = App.useApp()
  const path = projectSelectValue(value)
  const basename = path.split(/[\\/]/).filter(Boolean).at(-1) ?? path
  const options = [
    { value: '', label: t(locale, 'chat.projectNone') },
    ...(path ? [{ value: path, label: basename }] : []),
    { value: PICK_PROJECT, label: t(locale, 'chat.projectPick') },
  ]

  const handleChange = async (next: string) => {
    if (next !== PICK_PROJECT) {
      onChange(next || null)
      return
    }
    const result = await window.api.sessionPickDirectory() as { ok?: boolean; value?: string | null; message?: string }
    if (result?.ok && typeof result.value === 'string' && result.value) onChange(result.value)
    else if (result?.ok === false) message.error(result.message ?? t(locale, 'chat.failed'))
  }

  const select = (
    <Select
      className="ft-composer-project"
      size="small"
      variant="borderless"
      popupMatchSelectWidth={false}
      value={path}
      disabled={disabled}
      onChange={(next: string) => void handleChange(next)}
      options={options}
      // The visible label is the folder's basename (and the box caps its width),
      // so the tooltip carries the full path for anything that got ellipsized.
      title={path ? `${t(locale, 'chat.project')}: ${path}` : t(locale, 'chat.project')}
      aria-label={path ? `${t(locale, 'chat.project')}: ${path}` : t(locale, 'chat.project')}
      optionRender={(option) => option.data.value === PICK_PROJECT ? <span className="ft-composer-project-pick">{option.label}</span> : option.label}
    />
  )
  return disabled ? <Tooltip title={t(locale, 'chat.projectLocked')}><span style={{ display: 'inline-flex' }}>{select}</span></Tooltip> : select
}

interface ChatComposerProps {
  /** Returns false when queue full — composer keeps text. */
  onSend: (
    text: string,
    opts?: {
      modelOverride?: ModelOverride | null
      permissionMode?: SessionPermissionMode
      knowledgeBases?: { id: string; name: string }[]
      kbSegments?: KBTextSegment[]
      mounts?: Record<string, unknown>
      projectPath?: string | null
    },
    attachments?: Attachment[],
  ) => void | boolean | Promise<void | boolean>
  onStop?: () => void
  /** Agent busy — show Stop only. Never locks the TextArea. */
  running?: boolean
  messageQueue?: QueuedMessage[]
  onQueueUpdate?: (id: string, text: string) => boolean | Promise<boolean>
  onQueueCancel?: (id: string) => void
  /** Promote a queued message and steer now (busy session only). */
  onQueueSendNow?: (id: string) => Promise<boolean>
  /** Snapshot: whether this session's queue is busy. */
  queueBusy?: boolean
}

export default function ChatComposer({
  onSend,
  onStop,
  running = false,
  messageQueue,
  onQueueUpdate,
  onQueueCancel,
  onQueueSendNow,
  queueBusy,
}: ChatComposerProps): JSX.Element {
  const { store, dispatch } = useSession()
  // Fresh snapshot of store read by stable callbacks (loadKbs) so they don't
  // need to depend on the whole store object (which changes on every streaming
  // update). Updated each render below.
  const storeRef = useRef(store)
  storeRef.current = store
  const { settings } = useSettings()
  const { locale, lastChatModel } = settings
  const { setLastPermissionMode } = useSettings()
  const { message: msg } = App.useApp()
  const textRef = useRef('')
  const [hasText, setHasText] = useState(false)
  const [pendingAttachments, setPendingAttachments] = useState<Attachment[]>([])
  const attachmentsRef = useRef<Attachment[]>([])
  // `clear()` (called on send) also fires onAttachmentsChange([]): dropping the
  // staged copies then would delete files the message is about to need, because
  // the first send of a fresh session has no index entry yet (ensureDir runs
  // afterwards). Suppress drops for that synchronous window.
  const clearingForSendRef = useRef(false)
  attachmentsRef.current = pendingAttachments
  const chipInputRef = useRef<RefChipInputHandle>(null)
  const { options, loading: modelsLoading } = useChatModelOptions()
  const [kbOptions, setKbOptions] = useState<{ id: string; name: string; ingested: boolean }[]>([])
  const [kbFactoryOn, setKbFactoryOn] = useState(true)

  const stashNow = useCallback((text: string, atts: Attachment[]) => {
    const sid = storeRef.current.activeSessionId
    if (!sid) return
    if (text.trim() || atts.length) composerStash.set(sid, { text, attachments: atts })
    else composerStash.delete(sid)
  }, [])

  const handleTextChange = useCallback((v: string) => {
    textRef.current = v
    setHasText(v.trim().length > 0)
    composerReportDraft(v)
    stashNow(v, attachmentsRef.current)
  }, [stashNow])

  const handleAttachmentsChange = useCallback((atts: Attachment[]) => {
    // Removing a chip also drops its staged copy (main refuses once the session
    // has a folder, so already-sent files are never touched) — but NOT while
    // send() clears the box: those files are about to move into the session.
    if (!clearingForSendRef.current) {
      dropRemovedStaged(store.activeSessionId, attachmentsRef.current, atts)
    }
    setPendingAttachments(atts)
    attachmentsRef.current = atts
    stashNow(textRef.current, atts)
  }, [stashNow, store.activeSessionId])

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
        if (!a?.relPath) return
        const currentCount = chipInputRef.current?.getAttachments()?.length ?? pendingAttachments.length
        const remaining = ATTACHMENT_MAX - currentCount
        if (remaining <= 0) {
          msg.warning(t(locale, 'composer.attachLimit'))
          return
        }
        const withId = { ...a, id: a.id ?? crypto.randomUUID() } as Attachment
        setPendingAttachments((prev) => [...prev, withId])
        // chipInput may not be mounted yet (first frame); best-effort insert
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
  }, [handleTextChange, locale])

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

  const activeSession = store.sessions.find((s) => s.id === store.activeSessionId)
  const storedApprovals = toPermissionConfig(activeSession?.permissionMode).approvals
  const permissionModeRef = useRef({ sessionId: store.activeSessionId, approvals: storedApprovals })
  const lastStoredApprovalsRef = useRef(storedApprovals)
  if (permissionModeRef.current.sessionId !== store.activeSessionId) {
    permissionModeRef.current = { sessionId: store.activeSessionId, approvals: storedApprovals }
    lastStoredApprovalsRef.current = storedApprovals
  } else if (lastStoredApprovalsRef.current !== storedApprovals) {
    permissionModeRef.current = { sessionId: store.activeSessionId, approvals: storedApprovals }
    lastStoredApprovalsRef.current = storedApprovals
  }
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
      if (!store.activeSessionId) return
      dispatch({
        type: 'session/setMounts',
        sessionId: store.activeSessionId,
        mounts: { kb: next },
      })
    },
    [store.activeSessionId, dispatch],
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

  // ponytail: run-end auto-focus removed 2026-08-27 — it stole caret from model dropdown / text selection; re-add only as explicit user action if ever wanted.

  // Legacy suggestion chip fill (kept for other fillers). New hero chips auto-send via onSend.

  // Restore unsent text for THIS session; persist it on unmount so a switch does not leak.
  // Restore runs once per sessionId: `dispatch` is a fresh function on every SessionProvider
  // render (state/SessionContext.tsx), so this effect re-runs on every store dispatch —
  // re-applying the stash would rebuild the editable DOM and slam the caret to the end
  // mid-edit (setText -> rebuildDom -> placeCaretEnd).
  const restoredSidRef = useRef<string | null>(null)
  // Deps for the hand-off draft consumption below: NewTaskPage writes the draft
  // AFTER the file dialog + upload resolve, which is after this composer mounted
  // (session/create is what switched the view here), so we must react to the
  // draft appearing — not only on the first render of a sessionId.
  const activeDraftSession = store.sessions.find((x) => x.id === store.activeSessionId)
  const draftAttachCount = activeDraftSession?.draftAttachments?.length ?? 0
  const draftTextLength = (activeDraftSession?.draftText ?? '').length
  useEffect(() => {
    const sid = store.activeSessionId
    if (!sid) return
    const firstForSession = restoredSidRef.current !== sid
    restoredSidRef.current = sid
    if (firstForSession) {
      const stash = composerStash.get(sid)
      if (stash) {
        chipInputRef.current?.setText(stash.text)
        textRef.current = stash.text
        setHasText(stash.text.trim().length > 0)
        if (stash.attachments.length) {
          setPendingAttachments(stash.attachments)
          for (const a of stash.attachments) { try { chipInputRef.current?.insertAttachment(a) } catch {} }
        }
      }
    }
    // Consume the New Task page hand-off draft — deliberately OUTSIDE the
    // once-per-session guard: handleAttach dispatches session/create first (that
    // is what mounts this composer) and writes the draft only after the upload
    // resolves, so a once-per-session restore always misses it.
    const draftSession = store.sessions.find((x) => x.id === sid)
    const draft = draftSession?.draftAttachments
    const draftText = draftSession?.draftText ?? ''
    if ((draft && draft.length > 0) || draftText) {
      // Text FIRST: setText -> rebuildDom would wipe chips inserted before it.
      if (draftText && !textRef.current.trim()) {
        chipInputRef.current?.setText(draftText)
        textRef.current = draftText
        setHasText(draftText.trim().length > 0)
      }
      if (draft && draft.length > 0) {
        setPendingAttachments((prev) => [...prev, ...draft])
        for (const a of draft) { try { chipInputRef.current?.insertAttachment(a) } catch {} }
      }
      dispatch({ type: 'session/setDraftAttachments', sessionId: sid, draftAttachments: [], draftText: '' })
    }
    return () => {
      stashNow(textRef.current, attachmentsRef.current)
    }
  }, [store.activeSessionId, draftAttachCount, draftTextLength, dispatch, stashNow])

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
    const currentCount = chipInputRef.current?.getAttachments()?.length ?? pendingAttachments.length
    const remaining = ATTACHMENT_MAX - currentCount
    if (remaining <= 0) {
      msg.warning(t(locale, 'composer.attachLimit'))
      return
    }
    type UploadResult = {
      ok: boolean
      value?: { name: string; relPath: string; size: number; artifactId?: string }[]
      message?: string
    }
    // Sweep draft copies no live chip references BEFORE the picker scans the
    // directory: the picker renames on collision, so a stale copy makes the same
    // file attach as name / name_1 alternately. The sweep is event-independent —
    // it does not rely on a removal having reported itself.
    await window.api
      .pruneStagedUploads({
        sessionId: store.activeSessionId ?? '',
        keep: chipInputRef.current?.getAttachments()?.map((a) => a.relPath) ?? [],
      })
      .catch(() => {})
    const r = (await window.api.uploadFiles({ sessionId: store.activeSessionId })) as UploadResult
    if (!r.ok) {
      msg.error(r.message ?? t(locale, 'chat.failed'))
      return
    }
    if (!r.value?.length) return
    let files = r.value!
    if (files.length > remaining) {
      files = files.slice(0, remaining)
      msg.warning(t(locale, 'composer.attachTruncated', { n: files.length }))
    }
    const atts = files.map((f) => ({ id: crypto.randomUUID(), ...f }) as Attachment)
    setPendingAttachments((prev) => [...prev, ...atts])
    for (const a of atts) { try { chipInputRef.current?.insertAttachment(a) } catch {} }
  }, [store.activeSessionId, locale, msg, pendingAttachments])

  const send = useCallback(() => {
    const trimmed = textRef.current.trim()
    // single source of truth: DOM chips — user × on chip must exclude it even if state still holds it
    // undefined = input not mounted yet → fallback to state; [] = mounted but empty/deleted → respect it
    const domAtts = chipInputRef.current?.getAttachments()
    const atts: Attachment[] = domAtts !== undefined ? domAtts : pendingAttachments
    if ((!trimmed && atts.length === 0) || !store.activeSessionId) return
    if (atts.length > ATTACHMENT_MAX) {
      msg.warning(t(locale, 'composer.attachLimit'))
      return
    }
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
    const rawSegs = kbFactoryOn ? chipInputRef.current?.getSegments() : undefined
    // filter out attachment segs — only kb segs go to kbSegments, else MessageBubble shows bare ids
    const segs = rawSegs?.filter((seg) => {
      if (seg.t === 'text') return true
      const k = (seg as { kind?: string }).kind
      return k === 'kb' || k === undefined
    })
    clearingForSendRef.current = true
    chipInputRef.current?.clear()
    clearingForSendRef.current = false
    // Optimistic: onSend Promise resolves only after full agent run (minutes) — clear chips now, rollback on queue-full
    // 乐观清空附件：onSend 直到整轮 run 结束才 resolve，不能等 then 再清，否则 chip 长时间挂着
    if (atts.length > 0) setPendingAttachments((prev) => prev.filter((p) => !atts.some((s) => s.id === p.id)))
    if (store.activeSessionId) composerStash.delete(store.activeSessionId)
    void Promise.resolve(
      onSend(
        trimmed,
        { modelOverride: mo, permissionMode: { approvals: permissionModeRef.current.approvals }, knowledgeBases: sentKbs, kbSegments: segs, mounts: { kb: sentIds }, projectPath: activeSession?.projectPath ?? null },
        atts,
      ),
    ).then((ok) => {
      if (ok !== false && kbIds.length > 0 && store.activeSessionId) {
        dispatch({
          type: 'session/setMounts',
          sessionId: store.activeSessionId,
          mounts: { kb: [] },
        })
      }
    }).catch(() => { /* send already left the box; no restore, no toast */ })
  }, [store.activeSessionId, onSend, locale, modelOverride, options, dispatch, lastChatModel, msg, pendingAttachments, kbIds, kbOptions, kbFactoryOn, activeSession])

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
        <div className="ft-composer-top">
        <div className="ft-composer-left-rail">
            <div className="ft-composer-left-rail-slot">
              <HostSlotOutlet
                name="conversation.input.left"
                owner={{ sessionId: store.activeSessionId, kbIds, kbOptions, applyKbKeys, loadKbs, disabled: !kbFactoryOn, locale }}
              />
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
          <Button
            type="text"
            className="ft-composer-send ft-composer-upload-corner"
            icon={<PaperClipOutlined />}
            onClick={handleUpload}
            title={t(locale, 'composer.upload')}
            aria-label={t(locale, 'composer.upload')}
          />
        </div>
        </div>
        </div>
        <div className="ft-composer-model-row">
        <div className="ft-composer-bottom-left">
            <PermissionControls
              value={activeSession?.permissionMode}
              locale={locale}
              onChange={(cfg) => {
                if (!store.activeSessionId) return
                permissionModeRef.current = { sessionId: store.activeSessionId, approvals: cfg.approvals }
                lastStoredApprovalsRef.current = cfg.approvals
                dispatch({ type: 'session/setPermissionMode', sessionId: store.activeSessionId, permissionMode: cfg })
                setLastPermissionMode(cfg)
              }}
            />
            <ProjectSelect
              value={activeSession?.projectPath}
              locale={locale}
              disabled={isProjectSelectionLocked(activeSession)}
              onChange={(projectPath) => {
                if (!store.activeSessionId) return
                dispatch({ type: 'session/setProjectPath', sessionId: store.activeSessionId, projectPath })
              }}
            />
        </div>
        <div className="ft-composer-bottom-right">
        <ContextUsageRing
          usage={activeSession?.contextUsage ?? null}
          selectedWindow={options.find((o) => o.value === displayModelValue)?.contextWindow}
          locale={locale}
        />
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
          <div className="ft-slot-scroll-x" style={{ maxWidth: 240 }}>
            <HostSlotOutlet name="conversation.input.right" />
          </div>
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
  )

  return (
    <div className="ft-composer" onFocus={warmup} onKeyDown={handleComposerKeyDown}>
      {messageQueue && messageQueue.length > 0 && onQueueUpdate && onQueueCancel && (
        <QueueStrip
          items={messageQueue}
          locale={locale}
          onUpdate={onQueueUpdate}
          onCancel={onQueueCancel}
          onSendNow={onQueueSendNow}
          canSendNow={queueBusy}
        />
      )}
      <div className="ft-input-dock-scroll">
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
