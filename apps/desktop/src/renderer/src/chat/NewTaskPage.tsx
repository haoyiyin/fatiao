import { useState, useCallback, useEffect, useRef, type KeyboardEvent } from 'react'
import { Button, Select, App } from 'antd'
import { SendOutlined, PaperClipOutlined, PlusOutlined } from '@ant-design/icons'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import { useChatModelOptions, parseModelValue, modelValueFromOverride } from '../hooks/useChatModelOptions'
import { ContextUsageBar } from './ContextUsageBar'
import { ComposerSeatMenu } from './ComposerSeatMenu'
import type { ModelOverride, Attachment, SessionPermissionMode } from '../types/session'
import {
  FILL_COMPOSER_EVENT,
  clearComposerFocusRequest,
  requestComposerFocus,
  scheduleComposerFocus,
} from './composerFocus'
import { composerRegister, composerApplySetDraft, composerApplyPushAttachment } from './composerBridge'
import { dropRemovedStaged } from './dropStagedUpload'
import { isSendableText } from './sendableText'
import { isAttachInFlight, withAttachLock, DRAFT_ATTACH_KEY } from './attachSingleFlight'
import { PermissionControls, ProjectSelect, ATTACHMENT_MAX, MAX_MESSAGE_CHARS, resolveEffectiveComposerModel } from './ChatComposer'
import { BotMentionPopover } from '../bots/BotMentionPopover'
import {
  dedupeMentions,
  mentionCandidates,
  mentionMove,
  mentionToken,
  stripMentionTrigger,
  type BotMentionToken,
  type MentionBot,
} from '../bots/mentions'
import { isMainChat } from '../state/mainChat'
import { HeroHeatmap } from './HeroHeatmap'
import VaultPromptCard from './VaultPromptCard'
import RefChipInput, { type RefChipInputHandle } from './KbChipInput'
import { HostSlotOutlet, useSlotHasOccupant } from '../slots/SlotHost'
import { warmupOnce } from './composerWarmup'
import {
  withAddModelRow,
  isAddModelValue,
  parseOAuthLoginModelProvider,
} from './composerModelOptions'
import { ModelPicker } from './ModelPicker'
import { ThinkingLevelPicker } from './ThinkingLevelPicker'
import { uploadErrorText, localizeUploadWarnings, uploadWarningSeparator, UPLOAD_TOAST_DURATION_S } from './toast'
import { openSettingsModelPage, openSettingsModelForOAuthLogin } from '../layout/settingsNav'
import { loadHeroDraft, saveHeroDraft } from '../state/storage'
import { AskUserDockCard } from './AskUserDockCard'
import { TodoDockCard } from './TodoDockCard'
import { SubagentDockCard } from './SubagentDockCard'

/**
 * Session id reserved for the unsent draft the hero page is working on. Lives at
 * module scope so unmounting the page (view switch) does not orphan the staged
 * uploads: a remount reuses the id instead of creating a second session for what
 * the user sees as one draft (issue #6).
 */
let pendingDraftSid: string | null = null

/**
 * host-qa-1023 §2 — the hero page's unsent draft, persisted across a restart.
 * The hero renders only when there is no session row (ChatPanel renders this page
 * while activeSessionId === null), so nothing in the session store can carry the
 * text: toPersistedStore() drops rows without disk identity and inventing a row
 * for a never-sent draft resurrects the ghost sessions the codebase removed.
 * The carrier therefore lives in state/storage.ts:
 *   loadHeroDraft() / saveHeroDraft() over STORAGE_KEY_HERO_DRAFT,
 *   'fatiao.newtask.draft.v1' — ONE key, ONE writer, cleared when a send consumes
 *   the draft. (It replaces the page-local QA11 F1c key 'fatiao.draft.v1', which
 *   loadHeroDraft() still reads once and retires so an in-flight draft survives
 *   the upgrade — there is never a second live key.)
 *
 * Write cadence: trailing debounce with a hard max wait, same as the session-store
 * persist (§1). A plain debounce re-armed on every keystroke never fires while the
 * user keeps typing; the max wait bounds how much typing a kill -9 can cost.
 * Duplicated here on purpose (tiny, two constants) instead of importing the
 * SessionContext helper — that file belongs to another lane this round.
 */
const HERO_DRAFT_DEBOUNCE_MS = 400
const HERO_DRAFT_MAX_WAIT_MS = 5000

interface NewTaskPageProps {
  onSubmit: (
    text: string,
    opts?: {
      modelOverride?: ModelOverride | null
      skipGlobalLastModel?: boolean
      permissionMode?: SessionPermissionMode
      attachments?: Attachment[]
      projectPath?: string | null
      mentions?: BotMentionToken[]
    },
  ) => void | boolean | Promise<void | boolean>
  /** Active bot's configured default model (bots.json → bot.defaultModel). */
  botDefaultModel?: ModelOverride | null
  /**
   * #252/#267 — other bots in this install, exactly the list `ChatComposer` gets
   * from `ChatPanel`. The hero owns its own composer, so it needs its own copy:
   * the `@` trigger only renders when there is someone to mention (the picker
   * would otherwise open empty). Same snapshot semantics — the parent recomputes
   * it from the live `bots:changed` list, so no local subscription is needed.
   */
  peerBots?: readonly BotRecord[]
}

export default function NewTaskPage({ onSubmit, peerBots, botDefaultModel = null }: NewTaskPageProps): JSX.Element {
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
    modelValueFromOverride(botDefaultModel ?? lastChatModel ?? null),
  )
  // True only after the user manually picks a model in this draft; reset when
  // the active bot or its configured default changes so the picker follows it.
  const [modelTouched, setModelTouched] = useState(false)
  const botDefaultModelVal = modelValueFromOverride(botDefaultModel ?? null)
  const submittingRef = useRef(false)
  const chipInputRef = useRef<RefChipInputHandle>(null)
  // #272 — the `@` mention picker (`null` = closed, else the `@query` the list filters
  // by; see ChatComposer). The hero page has the same `@` trigger as the chat composer,
  // so it needs the same list + keys; without this state the button used to seed an `@`
  // into the draft and pop nothing up.
  const [mentionPicker, setMentionPicker] = useState<string | null>(null)
  const [mentionIndex, setMentionIndex] = useState(0)
  // Read by the stable `handleTextChange`; the peer list refreshes from `bots:changed`.
  const peerBotsRef = useRef<readonly BotRecord[]>(peerBots ?? [])
  peerBotsRef.current = peerBots ?? []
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
  const { options, loginPromptOptions, refreshFatiaoAi } = useChatModelOptions()
  const { store, dispatch } = useSession()
  const { setLastPermissionMode } = useSettings()
  const { message: msg } = App.useApp()
  const [pendingAttachments, setPendingAttachments] = useState<Attachment[]>([])
  const [pendingMentions, setPendingMentions] = useState<BotMentionToken[]>([])
  const mentionsRef = useRef<BotMentionToken[]>([])
  mentionsRef.current = pendingMentions

  // ── Hero draft carrier: trailing debounce + max wait (§2) ─────────────────────
  // `pending` holds the newest text; the save at fire time writes THAT, never the
  // value captured when the timer was armed. `lastSaveAt` bounds the wait.
  const heroDraftPendingRef = useRef<string | null>(null)
  const heroDraftTimerRef = useRef<number | null>(null)
  const heroDraftLastSaveAtRef = useRef<number>(Date.now())
  const mountedRef = useRef(true)
  const heroDraftClearedRef = useRef(false)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const flushHeroDraft = useCallback(() => {
    if (heroDraftClearedRef.current) return
    if (heroDraftTimerRef.current != null) {
      window.clearTimeout(heroDraftTimerRef.current)
      heroDraftTimerRef.current = null
    }
    const pending = heroDraftPendingRef.current
    if (pending === null) return
    heroDraftPendingRef.current = null
    saveHeroDraft(pending)
    heroDraftLastSaveAtRef.current = Date.now()
  }, [])

  const scheduleHeroDraft = useCallback(
    (v: string) => {
      heroDraftPendingRef.current = v
      // A send clears the ref so a racing unmount cannot rewrite the consumed draft.
      // If the page stays mounted and the user types again, a real non-empty draft
      // must resume persisting instead of being dropped for the rest of the mount.
      // Self-contained (no external imports) so the extracted-body selfchecks can evaluate it.
      if (v.replace(/[\s\u200B-\u200D\uFEFF]/g, '').length > 0) heroDraftClearedRef.current = false
      // §1 cadence: the debounce below is re-armed by every keystroke, so a stream
      // that never pauses would never fire. Past the max wait, land the write now.
      if (Date.now() - heroDraftLastSaveAtRef.current >= HERO_DRAFT_MAX_WAIT_MS) {
        flushHeroDraft()
        return
      }
      if (heroDraftTimerRef.current != null) window.clearTimeout(heroDraftTimerRef.current)
      heroDraftTimerRef.current = window.setTimeout(() => {
        heroDraftTimerRef.current = null
        flushHeroDraft()
      }, HERO_DRAFT_DEBOUNCE_MS)
    },
    [flushHeroDraft],
  )


  /** Send path: the draft is consumed, so the key must be gone (removeItem, never ''). */
  const clearHeroDraft = useCallback(() => {
    heroDraftClearedRef.current = true
    if (heroDraftTimerRef.current != null) {
      window.clearTimeout(heroDraftTimerRef.current)
      heroDraftTimerRef.current = null
    }
    heroDraftPendingRef.current = null
    saveHeroDraft('')
    heroDraftLastSaveAtRef.current = Date.now()
  }, [])

  // Leaving the page (view switch) must not swallow the last <400 ms of typing.
  useEffect(() => () => flushHeroDraft(), [flushHeroDraft])

  const handleTextChange = useCallback((v: string) => {
    textRef.current = v
    setHasText(isSendableText(v))
    // #272 — the trailing `@query` (if any) is what opens the mention picker; any other
    // keystroke closes it, including one that follows the `@` button.
    const peers = peerBotsRef.current
    const token = peers.length > 0 ? mentionToken(v) : null
    setMentionPicker(token ? token.query : null)
    setMentionIndex(0)
    // host-qa-1023 §2: persist the hero draft on change through the storage helper
    // (debounced + max wait, see scheduleHeroDraft). Empty/whitespace text makes
    // saveHeroDraft() removeItem, so a cleared or sent draft leaves NO key behind.
    scheduleHeroDraft(v)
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
  }, [store, dispatch, scheduleHeroDraft])

  // §2 — restore the hero draft on mount (the page has no session row, so this key
  // is the only carrier across a restart). The chip input may still be mounting on
  // the first frame, so retry briefly until the editable exists. Never overwrites
  // text the user already typed.
  useEffect(() => {
    let timer: number | null = null
    let attempts = 0
    let done = false
    const restore = () => {
      timer = null
      if (done) return
      const saved = loadHeroDraft()
      if (!saved || !isSendableText(saved)) { done = true; return }
      if (isSendableText(textRef.current)) { done = true; return } // user already typing — do not clobber
      const chipInput = chipInputRef.current
      if (!chipInput) {
        if (attempts++ < 10) timer = window.setTimeout(restore, 200)
        return
      }
      chipInput.setText(saved)
      textRef.current = saved
      setHasText(true)
      done = true
    }
    restore()
    return () => {
      done = true
      if (timer != null) window.clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // ── Plugin composer bridge (capability-gated: composer) ──
  // NewTaskPage renders the conversation.input.left seat too (it is now in the card's
  // bottom toolbar row, not the deleted left rail), so it must subscribe to the same
  // setDraft push as ChatComposer — otherwise a plugin writing the draft lands nowhere
  // while this page shows.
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

  /**
   * #272 — the `@` toolbar trigger TOGGLES the mention picker instead of seeding the
   * draft with `@` (the #267 behaviour wrote a character the user never typed, so
   * cancelling left a stray `@` behind). Open ⇒ every peer bot (`query: ''`), closed ⇒
   * the draft is byte-identical to what it was before the click. Only `pickMention`
   * inserts text (`withMention`).
   */
  const handleMentionOpenChange = useCallback((nextOpen: boolean) => {
    setMentionPicker(nextOpen ? '' : null)
    setMentionIndex(0)
    if (nextOpen) chipInputRef.current?.focus()
  }, [])

  const pickMention = useCallback((bot: MentionBot) => {
    const input = chipInputRef.current
    const prevAtts = input?.getAttachments() ?? pendingAttachments
    const prevMentions = input?.getMentions() ?? mentionsRef.current
    const stripped = stripMentionTrigger(textRef.current)
    if (stripped !== textRef.current) {
      input?.setText(stripped)
      textRef.current = stripped
      for (const a of prevAtts) { try { input?.insertAttachment(a) } catch {} }
      for (const m of prevMentions) { try { input?.insertMention(m) } catch {} }
    }
    input?.insertMention({ botId: bot.id, name: bot.name })
    setMentionPicker(null)
    setMentionIndex(0)
    input?.focus()
  }, [pendingAttachments])

  const handleMentionsChange = useCallback((mentions: BotMentionToken[]) => {
    setPendingMentions(mentions)
    mentionsRef.current = mentions
  }, [])

  const mentionList = mentionCandidates(
    { bots: peerBots ?? [], activeBotId: store.activeBotId },
    mentionPicker ?? '',
  )
  // #272 — the popover is shown from THIS state, never from the candidate list alone
  // (an empty query matches every peer bot ⇒ an untriggered floating bot list).
  const mentionOpen = mentionPicker !== null && mentionList.length > 0

  /**
   * Capture phase on the composer frame: while the picker is open it OWNS ↑/↓/Enter/Esc,
   * exactly like ChatComposer's, so Enter picks a bot instead of sending a half-typed
   * mention and Esc closes the list without touching the draft.
   */
  const handleMentionKeys = useCallback(
    (e: KeyboardEvent<HTMLDivElement>): void => {
      if (!mentionOpen) return
      // Guard against CJK IME composition (Enter/Arrow hijacks candidate selection)
      if (e.nativeEvent.isComposing || e.keyCode === 229) return
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        e.stopPropagation()
        setMentionIndex((i) => mentionMove(i, e.key === 'ArrowDown' ? 1 : -1, mentionList.length))
        return
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault()
        e.stopPropagation()
        pickMention(mentionList[mentionIndex] ?? mentionList[0])
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setMentionPicker(null)
      }
    },
    [mentionOpen, mentionList, mentionIndex, pickMention],
  )

  useEffect(() => {
    // An explicit gesture (a static suggestion chip click → requestComposerFill) is
    // the ONLY thing that may move the hero caret. No auto-focus on render, on run
    // end, or on a store dispatch.
    let stop: (() => void) | null = null
    const onFill = (e: Event) => {
      const detail = (e as CustomEvent<{ text: string }>).detail
      if (detail?.text) {
        clearComposerFocusRequest()
        chipInputRef.current?.setText(detail.text)
        stop?.()
        stop = scheduleComposerFocus(focusChipInput)
      }
    }
    window.addEventListener(FILL_COMPOSER_EVENT, onFill)
    return () => {
      window.removeEventListener(FILL_COMPOSER_EVENT, onFill)
      stop?.()
    }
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

  // Switching bots (or the bot's configured default) drops a stale manual pick
  // so the draft follows the new bot's default.
  useEffect(() => {
    setModelTouched(false)
  }, [store.activeBotId, botDefaultModelVal])

  const defaultEffectiveModel = resolveEffectiveComposerModel({
    botDefaultModel,
    lastChatModel: lastChatModel ?? null,
    options,
  })
  const resolvedDefaultModelVal = defaultEffectiveModel.value

  // Keep the draft picker synced to bot default → lastChatModel → option[0]
  // while the user has not manually chosen a model.
  useEffect(() => {
    if (modelTouched) {
      if (modelVal && !options.some((o) => o.value === modelVal)) {
        setModelVal(resolvedDefaultModelVal)
        setModelTouched(false)
      }
      return
    }
    if (resolvedDefaultModelVal !== modelVal) setModelVal(resolvedDefaultModelVal)
  }, [modelTouched, modelVal, options, resolvedDefaultModelVal])

  const effectiveComposerModel = resolveEffectiveComposerModel({
    sessionModelOverride:
      modelTouched && modelVal && options.some((o) => o.value === modelVal)
        ? parseModelValue(modelVal)
        : null,
    botDefaultModel,
    lastChatModel: lastChatModel ?? null,
    options,
  })
  const resolved = effectiveComposerModel.value
  const resolvedFromBotDefault = effectiveComposerModel.source === 'bot-default'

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
      if (!mountedRef.current) return
      const mo = resolved ? parseModelValue(resolved) : null
      // A bot-default run keeps the new session override null so editing the
      // bot's defaultModel later still drives this chat.
      dispatch({
        type: 'session/create',
        sessionId: sid,
        modelOverride: resolvedFromBotDefault ? null : mo,
        botId: store.activeBotId ?? undefined,
      })
      dispatch({ type: 'session/setProjectPath', sessionId: sid, projectPath })
      dispatch({ type: 'session/setPermissionMode', sessionId: sid, permissionMode })
      dispatch({ type: 'session/setDraftAttachments', sessionId: sid, draftAttachments: files, draftText: textRef.current, draftMentions: mentionsRef.current })
      // The draft has moved into the new session row: clear the hero carrier AND
      // the live text ref so the page's unmount flushHeroDraft() cannot resurrect it.
      clearHeroDraft()
      textRef.current = ''
      pendingDraftSid = null
      // Explicit user gesture (📎 → upload resolved → session/create switches the
      // view to ChatComposer). The request is stamped + dispatched here and consumed
      // ONCE by the composer that mounts; nothing focus-related runs on render.
      requestComposerFocus()
    } else {
      setPendingAttachments((prev) => [...prev, ...files])
      for (const a of files) { try { chipInputRef.current?.insertAttachment(a) } catch {} }
    }
  }, [store.activeSessionId, store.activeBotId, dispatch, locale, msg, pendingAttachments, projectPath, resolved, resolvedFromBotDefault, permissionMode, clearHeroDraft])

  // #21: one picker at a time on this page — the draft's session id is created
  // inside the inner body, so the page is the lock key. Main survives the race
  // (it resolves the destination after the picker); this stops a second click
  // from stacking another native dialog on top of the first.
  const handleAttach = useCallback(async () => {
    if (isAttachInFlight(DRAFT_ATTACH_KEY)) return
    await withAttachLock(DRAFT_ATTACH_KEY, handleAttachUnlocked)
  }, [handleAttachUnlocked])

  const send = useCallback(async () => {
    if (submittingRef.current) return
    const currentTrimmed = textRef.current.trim()
    const domAtts0 = chipInputRef.current?.getAttachments()
    const atts0: Attachment[] = domAtts0 !== undefined ? domAtts0 : pendingAttachments
    const domMentions0 = chipInputRef.current?.getMentions()
    const mentions0: BotMentionToken[] = dedupeMentions(domMentions0 !== undefined ? domMentions0 : pendingMentions)
    if (!isSendableText(textRef.current) && atts0.length === 0 && mentions0.length === 0) return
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
    const curMentions = mentions0
    submittingRef.current = true
    setSubmitting(true)
    try {
      const mo = resolved ? parseModelValue(resolved) : null
      // Clear + mark BEFORE awaiting: onSubmit creates the session and this
      // page unmounts at once; flushHeroDraft() on unmount must not write the
      // sent text back, and a late finish must not wipe a newer draft.
      clearHeroDraft()
      const ok = await onSubmit(currentTrimmed, {
        modelOverride: mo,
        ...(resolvedFromBotDefault ? { skipGlobalLastModel: true } : {}),
        permissionMode,
        attachments: atts,
        projectPath,
        ...(mentions0.length > 0 ? { mentions: mentions0 } : {}),
      })
      clearingForSendRef.current = true
      chipInputRef.current?.clear()
      clearingForSendRef.current = false
      if (ok !== false) {
        setPendingAttachments([])
        setPendingMentions([])
        mentionsRef.current = []
      } else {
        heroDraftClearedRef.current = false
        // Rollback on failure: restore text/attachments/mentions + error feedback
        chipInputRef.current?.setText(currentTrimmed)
        setPendingAttachments(atts)
        for (const a of atts) { try { chipInputRef.current?.insertAttachment(a) } catch {} }
        setPendingMentions(curMentions)
        mentionsRef.current = curMentions
        // #318 — mention chips are DOM state just like attachments: `clear()`
        // wiped them above, so restoring only the React list left `@bot`
        // silently missing from the retry-able draft.
        for (const m of curMentions) { try { chipInputRef.current?.insertMention(m) } catch {} }
        msg.error(t(locale, 'composer.sendRejected'))
      }
    } catch (err) {
      heroDraftClearedRef.current = false
      // Rollback on error: restore text/attachments/mentions + error feedback
      chipInputRef.current?.setText(currentTrimmed)
      setPendingAttachments(atts)
      for (const a of atts) { try { chipInputRef.current?.insertAttachment(a) } catch {} }
      setPendingMentions(curMentions)
      mentionsRef.current = curMentions
      for (const m of curMentions) { try { chipInputRef.current?.insertMention(m) } catch {} }
      msg.error(t(locale, 'composer.sendRejected'))
    } finally {
      queueMicrotask(() => {
        submittingRef.current = false
        setSubmitting(false)
      })
    }
  }, [resolved, resolvedFromBotDefault, onSubmit, projectPath, pendingAttachments, pendingMentions, locale, msg, clearHeroDraft, permissionMode])

  // Send disabled: empty text + no attachments + no mentions, submitting, or no model options.
  const sendDisabled = (!hasText && pendingAttachments.length === 0 && pendingMentions.length === 0) || submitting || options.length === 0

  const modelTaken = useSlotHasOccupant('conversation.input.model')

  const card = (
    <div className="ft-composer-card">
      <div className="ft-composer-input-wrap">
        <RefChipInput
          ref={chipInputRef}
          placeholder={t(locale, 'composer.placeholder')}
          onTextChange={handleTextChange}
          onAttachmentsChange={handleAttachmentsChange}
          onMentionsChange={handleMentionsChange}
          onSubmitKey={send}
        />
      </div>
      {/* ONE bottom toolbar row, card width: plus → attach → `@` | model → the right
          strip → send. #272 moved PermissionControls OFF this row: it sits on the meta
          line under the card (`.ft-composer-outside-left`), directly right of Select
          Project when that picker is shown and leftmost when it is not. The left group
          never carries a picker. No plugin glyph in the row: the toolbar seat
          (`conversation.input.left`) lives in the `+` panel (round-2 decisions #2/#3). */}
      <div className="ft-composer-toolbar">
        <div className="ft-composer-toolbar-left">
          {/* `+`: ComposerSeatMenu owns the PlusOutlined trigger and its popover. */}
          <ComposerSeatMenu locale={locale} sessionId={store.activeSessionId} />
          <Button
            type="text"
            className="ft-composer-toolbar-btn ft-composer-upload-corner"
            icon={<PaperClipOutlined />}
            onClick={handleAttach}
            title={t(locale, 'composer.upload')}
            aria-label={t(locale, 'composer.upload')}
          />
          {/* #272 — `@` trigger: same 28px icon-button geometry as its siblings,
              directly right of Attachment. It TOGGLES the picker and never writes into
              the draft. Hidden when there is no peer bot to mention. */}
          {(peerBots?.length ?? 0) > 0 && (
            <BotMentionPopover
              open={mentionOpen}
              onOpenChange={handleMentionOpenChange}
              candidates={mentionList}
              activeIndex={mentionIndex}
              locale={locale}
              onPick={pickMention}
            >
              <Button
                type="text"
                className="ft-composer-toolbar-btn ft-composer-mention"
                title={t(locale, 'mention.title')}
                aria-label={t(locale, 'mention.title')}
                aria-expanded={mentionOpen}
                aria-haspopup="listbox"
              >
                <span className="ft-composer-mention-glyph" aria-hidden="true">@</span>
              </Button>
            </BotMentionPopover>
          )}
        </div>
        <div className="ft-composer-toolbar-right">
          {modelTaken ? (
            <HostSlotOutlet name="conversation.input.model" />
          ) : (
            <ModelPicker
              className="ft-composer-model"
              locale={locale}
              value={resolved}
              onOpen={refreshFatiaoAi}
              onChange={(val) => {
                if (isAddModelValue(val)) {
                  openSettingsModelPage()
                  return
                }
                const loginProviderId = parseOAuthLoginModelProvider(val)
                if (loginProviderId) {
                  openSettingsModelForOAuthLogin(loginProviderId)
                  return
                }
                setModelVal(val)
                setModelTouched(true)
              }}
              options={withAddModelRow(
                [
                  ...options.map((o) => ({
                    label: o.label,
                    value: o.value,
                    badge: o.badge,
                    providerId: o.providerId,
                  })),
                  ...loginPromptOptions.map((o) => ({
                    label: o.label,
                    value: o.value,
                    badge: o.badge,
                    providerId: o.providerId,
                  })),
                ],
                t(locale, 'composer.model.addCustom'),
              )}
              placeholder={
                options.length === 0
                  ? t(locale, 'composer.model.noneConfigured')
                  : t(locale, 'composer.model.placeholder')
              }
              listLabel={t(locale, 'composer.model.placeholder')}
              // Same pinned search field as ChatComposer: filter the model list by
              // name, provider or model id while typing.
              searchPlaceholder={t(locale, 'composer.model.searchPlaceholder')}
              noMatchText={t(locale, 'composer.model.noMatch')}
              clearSearchLabel={t(locale, 'common.close')}
            />
          )}
          <ThinkingLevelPicker locale={locale} />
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

  // The line UNDER the card: project folder + run-permission on the left, context gauge
  // on the right. #272 — PermissionControls lives HERE: second from the left, directly
  // right of Select Project in a regular session, and leftmost on the main chat, where
  // the project picker is not rendered at all (#267 #18 — the main chat carries no
  // project folder).
  const outside = (
    <div className="ft-composer-outside">
      <div className="ft-composer-outside-left">
        {!isMainChat(store.activeSessionId) && (
          <ProjectSelect value={projectPath} locale={locale} onChange={setProjectPath} />
        )}
        <PermissionControls
          value={permissionMode}
          locale={locale}
          onChange={(cfg) => {
            setPermissionMode(cfg)
            setLastPermissionMode(cfg)
          }}
        />
      </div>
      <div className="ft-composer-outside-right">
        <ContextUsageBar
          usage={store.sessions.find((s) => s.id === store.activeSessionId)?.contextUsage ?? null}
          selectedWindow={options.find((o) => o.value === resolved)?.contextWindow}
          locale={locale}
        />
      </div>
    </div>
  )

  // The frame wrapper carries the card plus the outside line (position: relative).
  // #272 — the mention keys are captured here so ↑/↓/Enter/Esc drive the picker from
  // the input AND from the `@` trigger, exactly like ChatComposer's root handler.
  const framed = (
    <div className="ft-composer-frame" onKeyDownCapture={handleMentionKeys}>
      {card}
      {outside}
    </div>
  )

  return (
    <div className="ft-new-task">
      <div className="ft-hero">
        {/* #267 #18 — no hero tagline (title/subtitle) on ANY bot: the first screen is
            the heatmap + the composer. hero.noSelection.* stays in the packs for
            parity but nothing on this page reads it. */}
        {/* Same heatmap the Activity page renders (one component, three mounts). The
            size/dim wrapper lives in HeroHeatmap so the two hero mounts cannot drift;
            it stays inert here — the click-through lives on the Activity page's copy.
            #209: it belongs INSIDE `.ft-hero`, right after the subtitle (DOM order is
            the layout truth — MessageList's empty hero mounts it the same way), not
            after the composer block. */}
        <HeroHeatmap locale={locale} />
      </div>
      <div className="ft-composer">
        <VaultPromptCard sessionId={store.activeSessionId} locale={locale} />
        <div className="ft-input-dock-scroll">
          <HostSlotOutlet
            name="conversation.input.dock"
            owner={{
            sessionId: store.activeSessionId,
            locale,
            }}
          />
          <AskUserDockCard sessionId={store.activeSessionId} locale={locale} />
          <TodoDockCard sessionId={store.activeSessionId} locale={locale} />
          <SubagentDockCard sessionId={store.activeSessionId} locale={locale} />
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
            owner={{ children: framed }}
            opts={{ fallback: framed, overlay: true }}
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
