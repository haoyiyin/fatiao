import { useState, useCallback, useEffect, useRef, type KeyboardEvent } from 'react'
import { Button, Select, App, Tooltip } from 'antd'
import {
  SendOutlined,
  BorderOutlined,
  PaperClipOutlined,
  SafetyCertificateOutlined,
  PlusOutlined,
  ThunderboltOutlined,
  FolderOutlined,
} from '@ant-design/icons'
import { useSession } from '../state/SessionContext'
import { isProjectSelectionLocked, projectSelectValue } from '../state/sessionAdopt'
import { isMainChat } from '../state/mainChat'
import { useSettings } from '../state/SettingsContext'
import { t, type AppLocale } from '../i18n/i18n'
import {
  useChatModelOptions,
  modelValueFromOverride,
  parseModelValue,
} from '../hooks/useChatModelOptions'
import type { PermissionConfig } from '@fatiao/shared'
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
import { type ModelOverride, QueuedMessage, Attachment, type SessionPermissionMode } from '../types/session'
import {
  FILL_COMPOSER_EVENT,
  FOCUS_COMPOSER_EVENT,
  clearComposerFocusRequest,
  composerFocusRequestedRecently,
  scheduleComposerFocus,
  shouldApplyComposerFill,
} from './composerFocus'
import {
  composerReportDraft,
  composerRegister,
  composerApplySetDraft,
  composerApplyPushAttachment,
} from './composerBridge'
import { dropRemovedStaged } from './dropStagedUpload'
import { isSendableText } from './sendableText'
import { isAttachInFlight, withAttachLock } from './attachSingleFlight'
import QueueStrip from './QueueStrip'
import VaultPromptCard from './VaultPromptCard'
import { AskUserDockCard } from './AskUserDockCard'
import { TodoDockCard } from './TodoDockCard'
import { SubagentDockCard } from './SubagentDockCard'
import { ComposerSeatMenu } from './ComposerSeatMenu'
import { ContextUsageBar } from './ContextUsageBar'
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
import {
  uploadErrorText,
  localizeUploadWarnings,
  uploadWarningSeparator,
  UPLOAD_TOAST_DURATION_S,
} from './toast'
import { openSettingsModelPage, openSettingsModelForOAuthLogin } from '../layout/settingsNav'
import { collectDroppedFiles, type DroppedFile } from './composerDrop'
import { pastedFileList } from './composerPasteFiles'
import { dropCarriedDraft, clearAdoptedDraft } from '../state/storage'
import { draftClearedAfterSend, type ClearedDraft } from '../state/draftClear'

export const ATTACHMENT_MAX = 10
export const MAX_MESSAGE_CHARS = 100_000

/** Unsent composer body, per session. Survives ChatComposer remount on session switch. */
type ComposerStash = { text: string; attachments: Attachment[]; mentions?: BotMentionToken[] }
const composerStash = new Map<string, ComposerStash>()

export type EffectiveComposerModelSource = 'session' | 'bot-default' | 'last-chat' | 'fallback'

export interface EffectiveComposerModelResult {
  model: ModelOverride | null
  value: string | undefined
  source: EffectiveComposerModelSource | null
}

/**
 * Composer model precedence: explicit per-session override → bot.defaultModel →
 * global lastChatModel → first available option → null. Only candidates still
 * present in `options` are accepted; a deleted/unavailable model falls through
 * to the next tier instead of displaying a ghost.
 */
export function resolveEffectiveComposerModel(input: {
  sessionModelOverride?: ModelOverride | null
  botDefaultModel?: ModelOverride | null
  lastChatModel?: ModelOverride | null
  options: ReadonlyArray<{ value: string; providerId: string; modelId: string }>
}): EffectiveComposerModelResult {
  const options = Array.isArray(input.options) ? input.options : []
  const match = (candidate: ModelOverride | null | undefined) => {
    const candidateValue = modelValueFromOverride(candidate ?? null)
    if (!candidateValue) return null
    return options.find((o) => o.value === candidateValue) ?? null
  }
  const pick = (
    opt: { value: string; providerId: string; modelId: string },
    source: EffectiveComposerModelSource,
  ): EffectiveComposerModelResult => ({
    model: { providerId: opt.providerId, modelId: opt.modelId },
    value: opt.value,
    source,
  })
  const sessionOpt = match(input.sessionModelOverride)
  if (sessionOpt) return pick(sessionOpt, 'session')
  const botOpt = match(input.botDefaultModel)
  if (botOpt) return pick(botOpt, 'bot-default')
  const lastOpt = match(input.lastChatModel)
  if (lastOpt) return pick(lastOpt, 'last-chat')
  const fallbackOpt = options[0]
  if (fallbackOpt) return pick(fallbackOpt, 'fallback')
  return { model: null, value: undefined, source: null }
}

/**
 * #272 — the `@` mention picker's open state: `null` = closed, a string = the trailing
 * `@query` the list is filtered by (the `@` toolbar trigger opens with `''`, i.e. every
 * peer bot). Only the QUERY is state: whether the draft's trailing token or the button
 * produced it changes nothing downstream, because every close path (pick / Esc /
 * a keystroke that is not a mention) and every open path re-derives from the text.
 */

function toPermissionConfig(pm: SessionPermissionMode | undefined | null): PermissionConfig {
  if (pm == null) return { approvals: 'auto' }
  if (typeof pm === 'string') return pm === 'full' ? { approvals: 'skip' } : { approvals: 'auto' }
  return pm.approvals === 'skip' ? { approvals: 'skip' } : { approvals: 'auto' }
}

/**
 * Run permission picker — #272 moved it OUT of the card's toolbar row and onto the
 * meta line UNDER the card (`.ft-composer-outside-left`, shield icon + label + caret),
 * directly to the right of Select Project when that picker is shown, and leftmost on
 * the main chat where it is hidden.
 *   自动 (default) — the auto-approval reviewer gates tool calls;
 *   跳过           — the reviewer is bypassed entirely (explained inline + toast).
 * The mode an unset session starts in is auto (smart-gate auto approval).
 * No confirm dialog: each option carries its own one-line explanation, and
 * switching to skip fires a message.warning toast (a toast is not a popup).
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
  const { message } = App.useApp()
  const cfg = toPermissionConfig(value)

  const handle = (approvals: PermissionConfig['approvals']): void => {
    if (approvals === 'skip' && cfg.approvals !== 'skip') {
      message.warning(t(locale, 'chat.permissionSkipDangerNote'))
    }
    onChange({ approvals })
  }

  const descOf = (v: string): string =>
    v === 'auto' ? t(locale, 'chat.permissionAutoDesc') : t(locale, 'chat.permissionSkipDesc')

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
      // Every dropdown row carries a leading icon (user requirement): the same
      // monochrome glyph family as the trigger shield, in a fixed 16px slot so both
      // labels line up even though skip uses a bolt. Rows stay TWO-line here:
      // label 13px over an 11px explanation. No apostrophes / quotes in this comment:
      // source gates scan the opening tag brace-and-quote aware.
      optionRender={(option) => {
        const value = String(option.data.value)
        return (
          <span className="ft-composer-option">
            <span className="ft-composer-option-icon" aria-hidden="true">
              {value === 'skip' ? <ThunderboltOutlined /> : <SafetyCertificateOutlined />}
            </span>
            <span className="ft-composer-option-text">
              <span className="ft-composer-option-label">{option.label}</span>
              <span className="ft-composer-option-desc">{descOf(value)}</span>
            </span>
          </span>
        )
      }}
      // Flat popup panel (radius 8px rows, no shadow, see App.css). The model picker
      // has the twin class ft-composer-model-dropdown.
      popupClassName="ft-composer-permission-dropdown"
      title={t(locale, 'chat.permissionMode')}
      aria-label={t(locale, 'chat.permissionMode')}
      // Shield icon, written with an explicit closing tag on purpose: source gates
      // slice a JSX tag at its FIRST `/>`, and a self-closing icon would cut the tag
      // short and hide the props after it.
      prefix={<SafetyCertificateOutlined></SafetyCertificateOutlined>}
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
  // Every row is two lines (label + one-line explanation): a bare "无" / "选择文件夹…"
  // told the user nothing about what either option actually does. The bound folder's
  // hint is its FULL path — it used to live in the box tooltip, where it only showed
  // after the basename had already been ellipsized.
  const options = [
    {
      value: '',
      label: t(locale, 'chat.projectNone'),
      desc: t(locale, 'chat.projectNoneHint'),
    },
    ...(path ? [{ value: path, label: basename, desc: path }] : []),
    {
      value: PICK_PROJECT,
      label: t(locale, 'chat.projectPick'),
      desc: t(locale, 'chat.projectPickHint'),
    },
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
      // The visible label is the folder's basename (App.css caps the closed box), so the
      // tooltip still carries the full path for anything that got ellipsized — the
      // dropdown row shows it too, but the closed box has to stay readable.
      title={path ? `${t(locale, 'chat.project')}: ${path}` : t(locale, 'chat.project')}
      aria-label={path ? `${t(locale, 'chat.project')}: ${path}` : t(locale, 'chat.project')}
      optionRender={(option) => (
        <div>
          <div>{option.data.label}</div>
          <div className="ft-composer-project-desc">{option.data.desc}</div>
        </div>
      )}
      // Folder icon, explicit closing tag (see PermissionControls below).
      prefix={<FolderOutlined></FolderOutlined>}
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
      skipGlobalLastModel?: boolean
      permissionMode?: SessionPermissionMode
      projectPath?: string | null
      mentions?: BotMentionToken[]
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
  /** Active bot's configured default model (bots.json → bot.defaultModel). */
  botDefaultModel?: ModelOverride | null
  /**
   * #252 — other bots in this install. Non-empty ⇒ typing `@` opens the mention
   * picker. Typing a mention is the ONLY way to delegate: the host parses
   * `@<bot id|name>` out of the text in `agentIpc` (`singleChatDelegation`), runs
   * that bot in ITS own context, and hands its reply back as host-annotated
   * context. Nothing here creates a second chat.
   */
  peerBots?: readonly BotRecord[]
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
  botDefaultModel = null,
  peerBots,
}: ChatComposerProps): JSX.Element {
  const { store, dispatch } = useSession()
  // Fresh snapshot of store read by stable callbacks (stashNow) so they don't
  // need to depend on the whole store object (which changes on every streaming
  // update). Updated each render below.
  const storeRef = useRef(store)
  storeRef.current = store
  // `dispatch` is a brand-new function on every SessionProvider render (see the
  // restoredSidRef comment below), so the stable draft callbacks read it through a
  // ref instead of depending on it — depending on it directly would rebuild
  // handleTextChange on every keystroke and re-register the composer bridge.
  const dispatchRef = useRef(dispatch)
  dispatchRef.current = dispatch
  const { settings } = useSettings()
  const { locale, lastChatModel } = settings
  const { setLastPermissionMode } = useSettings()
  const { message: msg } = App.useApp()
  const textRef = useRef('')
  // #318 — the session a send/rollback belongs to. React state (`store`) is a
  // render snapshot; a failing send resolves later, after the user may have
  // switched sessions, so the rollback must compare against the LIVE id (and
  // stash back to the sent one) instead of writing into the newly selected row.
  const activeSessionIdRef = useRef<string | null>(store.activeSessionId)
  activeSessionIdRef.current = store.activeSessionId
  // Read by `handleTextChange` (a stable useCallback); a ref keeps the identity
  // stable while the bot list refreshes from `bots:changed`.
  const peerBotsRef = useRef<readonly BotRecord[]>(peerBots ?? [])
  peerBotsRef.current = peerBots ?? []
  const [hasText, setHasText] = useState(false)
  // #272 — the mention picker (`null` = closed, else the `@query` the list filters by).
  // The draft itself stays in `textRef` (no per-keystroke state); only the picker's query
  // is mirrored here. The popover renders ONLY while this is non-null, so an idle composer
  // can never grow a floating bot list above it (the old code passed the unfiltered
  // candidate list to the popover unconditionally, and an empty query matches every peer
  // bot).
  const [mentionPicker, setMentionPicker] = useState<string | null>(null)
  const [mentionIndex, setMentionIndex] = useState(0)
  const [pendingAttachments, setPendingAttachments] = useState<Attachment[]>([])
  const [pendingMentions, setPendingMentions] = useState<BotMentionToken[]>([])
  const [draggingFiles, setDraggingFiles] = useState(false)
  const attachmentsRef = useRef<Attachment[]>([])
  const mentionsRef = useRef<BotMentionToken[]>([])
  // `clear()` (called on send) also fires onAttachmentsChange([]): dropping the
  // staged copies then would delete files the message is about to need, because
  // the first send of a fresh session has no index entry yet (ensureDir runs
  // afterwards). Suppress drops for that synchronous window.
  const clearingForSendRef = useRef(false)
  const editRevisionRef = useRef(0)
  // A12 (QA-1028 #1): the revision `persistDraft` last wrote the store draft for.
  // An empty composer is the SAME state as "the user just deleted everything", so
  // emptiness alone may not re-apply a draft; only one newer than the last edit may.
  const draftWriteRevRef = useRef<{ sid: string; rev: number } | null>(null)
  const submittedRef = useRef<{ sessionId: string; text: string; revision: number; attachmentIds: Set<string> } | null>(null)
  // QA-1027 L2a: `submittedRef` is cleared when the run ends, so it cannot guard
  // the post-run/unmount write-back — this record lives until the revision moves
  // (i.e. the user typed something new) or a rollback consumes it.
  const sentDraftRef = useRef<{ sessionId: string; text: string; revision: number } | null>(null)
  // QA-1029b wave3 F: the EXPLICIT send-clear, recorded so no later write-back can
  // undo it. `sentDraftRef` below only matches the non-empty sent text, so the empty
  // write `chipInput.clear()` produces (and any write-back still carrying the
  // pre-clear snapshot) took the normal branch and the reload came back with the
  // text that had just been sent (3/3 on macOS, main chat + `+` placeholder).
  const clearedDraftRef = useRef<ClearedDraft | null>(null)
  attachmentsRef.current = pendingAttachments
  const chipInputRef = useRef<RefChipInputHandle>(null)
  mentionsRef.current = pendingMentions
  // #186-4 M2: while an IME composition owns the editable DOM, a draft that lands
  // from the store must not be pushed back in (setText -> rebuildDom would wipe the
  // composed character). The chip input is the only thing that knows, so it reports.
  const chipComposingRef = useRef(false)
  const handleChipComposingChange = useCallback((v: boolean) => {
    chipComposingRef.current = v
  }, [])
  const { options, loginPromptOptions, loading: modelsLoading, refreshFatiaoAi } = useChatModelOptions()

  // A11 (QA11 F1): composerStash above is an in-memory Map — it survives a session
  // switch but dies with the renderer process, so an unsent draft vanished on
  // restart (evidence: localStorage carried no draftText key at all). The store is
  // the persistence carrier: storage.ts writes Session.draftText, and the existing
  // 400 ms debounce + visibility/beforeunload flush already rate-limit the
  // localStorage write, so dispatching immediately per change is cheap (plain
  // reducer update) and means a kill right after typing still flushes.
  // `atts` overrides the attachments snapshot (send: the just-sent chips leave the
  // draft). Idempotent by design: when the store already matches, nothing is
  // dispatched — otherwise the dispatch → re-render → effect-cleanup → stashNow
  // cycle would re-dispatch forever.
  const persistDraft = useCallback((text: string, atts?: Attachment[], sidArg?: string, mentions?: BotMentionToken[]) => {
    // QA-1027 L2a: `sid` is the session the TEXT belongs to, never "whatever is
    // selected right now". The draft-restore effect's cleanup runs after a switch
    // has already changed the active id, so reading it live here wrote the
    // previous session's text into the newly selected row (RACEVICTIM4).
    const sid = sidArg ?? storeRef.current.activeSessionId
    if (!sid) return
    const row = storeRef.current.sessions.find((x) => x.id === sid)
    if (!row) return
    const curAtts = row.draftAttachments
    const curMentions = row.draftMentions ?? []
    // draftAttachments is a REQUIRED field on this action and the reducer assigns it
    // unconditionally (SessionContext.tsx:912 — only draftText is guarded by
    // !== undefined), so a text-only write must echo the store snapshot: passing []
    // would wipe a New Task hand-off that the composer has not consumed yet (issue #6).
    const nextAtts = atts ?? curAtts ?? []
    const isExplicitClear = text === '' && atts !== undefined && atts.length === 0 && mentions === undefined
    const nextMentions = mentions !== undefined ? mentions : isExplicitClear ? [] : mentionsRef.current
    const attsChanged = atts !== undefined && atts !== curAtts
    const mentionsChanged =
      nextMentions.length !== curMentions.length ||
      nextMentions.some((m, i) => m.botId !== curMentions[i]?.botId || m.name !== curMentions[i]?.name)
    if (!mentionsChanged) {
      if (!attsChanged && (row.draftText ?? '') === text) return
    }
    dispatchRef.current({
      type: 'session/setDraftAttachments',
      sessionId: sid,
      draftAttachments: nextAtts,
      draftText: text,
      draftMentions: nextMentions,
    })
    draftWriteRevRef.current = { sid, rev: editRevisionRef.current }
  }, [])

  const stashNow = useCallback((text: string, atts: Attachment[], sidArg?: string) => {
    const sid = sidArg ?? storeRef.current.activeSessionId
    if (!sid) return
    // QA-1027 L2a: a submitted message is never a draft. `send()` clears the box
    // before the run starts, but this write-back still fires afterwards (run
    // completion / session switch) with the pre-clear snapshot, so the just-sent
    // text landed back in the store — reopening the session prefilled it and the
    // next Enter sent it twice. `echoOfJustSent` in the restore effect only
    // covers the same-tick restore, not this path. Keyed on
    // (session, text, revision): once the user types again the revision moves on
    // and a real draft is written as usual; both rollback branches clear the
    // record first, so `ok === false` / catch can still restore the text.
    const sent = sentDraftRef.current
    if (sent && sent.sessionId === sid && sent.text === text && sent.revision === editRevisionRef.current) {
      composerStash.delete(sid)
      persistDraft('', undefined, sid)
      return
    }
    // QA-1029b wave3 F: narrow, ADDITIONAL guard for the empty-write path (the
    // `sentDraftRef` match above needs the exact non-empty sent text, which an empty
    // write never matches). After `send()`'s explicit clear, any write-back for the
    // same (session, revision) that is empty or still carries the text that was just
    // sent must not re-create a draft: that is exactly what put the already-sent
    // message back in the composer after a reload. Same semantics otherwise — once
    // the user types, the revision moves and a real draft is written as usual; both
    // rollback branches clear the record first, so they can still restore the text.
    if (
      draftClearedAfterSend(clearedDraftRef.current, sent && sent.sessionId === sid ? sent.text : undefined, {
        sessionId: sid,
        revision: editRevisionRef.current,
        text,
      })
    ) {
      composerStash.delete(sid)
      persistDraft('', undefined, sid)
      return
    }
    const curMentions = mentionsRef.current
    if (isSendableText(text) || atts.length || curMentions.length) {
      composerStash.set(sid, { text, attachments: atts, mentions: curMentions })
    } else {
      composerStash.delete(sid)
    }
    // Same sites (keystroke / unmount / session switch cleanup) also flush the
    // persisted mirror, so a kill immediately after typing still persists.
    persistDraft(text, undefined, sid)
  }, [persistDraft])

  /** #318 — a failed send whose session is no longer active: keep the draft on
   * the session that sent it (memory stash + persisted mirror), never on the
   * newly selected composer. Extracted so `send()` keeps one rollback shape. */
  const stashFailedSendDraft = useCallback(
    (sid: string, text: string, atts: Attachment[], mentions: BotMentionToken[]) => {
      if (isSendableText(text) || atts.length || mentions.length) {
        composerStash.set(sid, { text, attachments: atts, mentions })
      }
      persistDraft(text, atts, sid, mentions)
    },
    [persistDraft],
  )

  const handleTextChange = useCallback((v: string) => {
    editRevisionRef.current += 1
    // QA-1029b wave3 F: no need to clear `clearedDraftRef` here — the record is keyed
    // on the submitted revision, so a new revision makes it inert by construction.
    textRef.current = v
    setHasText(isSendableText(v))
    const peers = peerBotsRef.current
    const token = peers.length > 0 ? mentionToken(v) : null
    // Typing is authoritative: a `@query` token opens the filtered list, anything else
    // closes it (that is also what shuts a button-opened picker on the next keystroke).
    setMentionPicker(token ? token.query : null)
    setMentionIndex(0)
    composerReportDraft(v)
    stashNow(v, attachmentsRef.current)
  }, [stashNow])

  /** Insert `@Name ` in place of the half-typed token (or append it when none is open)
   *  and close the picker. `setText` round-trips through `onTextChange`, so the closed
   *  state is re-derived from the text itself by the same rule that opened it. */
  const pickMention = useCallback((bot: MentionBot) => {
    const input = chipInputRef.current
    const prevAtts = input?.getAttachments() ?? attachmentsRef.current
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
  }, [])

  const mentionList = mentionCandidates(
    { bots: peerBots ?? [], activeBotId: store.activeBotId },
    mentionPicker ?? '',
  )
  // #272 — the popover is rendered from THIS, never from the candidate list alone: an
  // empty query matches every peer bot, so gating on `mentionList` showed the full bot
  // list above an idle composer.
  const mentionOpen = mentionPicker !== null && mentionList.length > 0

  /**
   * Capture phase: while the popover is open it OWNS ↑/↓/Enter/Esc, so Enter picks
   * a bot instead of sending a half-typed mention. Capture (not bubble) because
   * the chip input submits on its own keydown.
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
        // Closing the picker keeps the text: the `@` is the user's keystroke, and a
        // button-opened picker never wrote anything into the draft in the first place.
        setMentionPicker(null)
      }
    },
    [mentionOpen, mentionList, mentionIndex, pickMention],
  )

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

  const handleMentionsChange = useCallback((mentions: BotMentionToken[]) => {
    setPendingMentions(mentions)
    mentionsRef.current = mentions
    stashNow(textRef.current, attachmentsRef.current)
  }, [stashNow])

  const focusChipInput = useCallback(() => chipInputRef.current?.focus() ?? false, [])

  const handleMentionOpenChange = useCallback((nextOpen: boolean) => {
    setMentionPicker(nextOpen ? '' : null)
    setMentionIndex(0)
    if (nextOpen) chipInputRef.current?.focus()
  }, [])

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
  const modelOverride = activeSession?.modelOverride ?? null
  const modelValue = modelValueFromOverride(modelOverride)

  // Live display: session override → bot default → global last used → option[0].
  // Never show a deleted ghost.
  const effectiveComposerModel = resolveEffectiveComposerModel({
    sessionModelOverride: modelOverride,
    botDefaultModel: botDefaultModel ?? null,
    lastChatModel: lastChatModel ?? null,
    options,
  })
  const displayModelValue = effectiveComposerModel.value

  const handleModelChange = useCallback(
    (val: string | undefined) => {
      if (isAddModelValue(val)) {
        openSettingsModelPage()
        return
      }
      const loginProviderId = parseOAuthLoginModelProvider(val)
      if (loginProviderId) {
        openSettingsModelForOAuthLogin(loginProviderId)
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
      void window.api?.sessionSetModelOverride?.({ sessionId: store.activeSessionId, modelOverride: mo })
    },
    [store.activeSessionId, dispatch]
  )

  useEffect(() => {
    if (!store.activeSessionId || !modelOverride) return
    if (!modelOverride.providerId || !modelOverride.modelId) return
    void window.api?.sessionSetModelOverride?.({ sessionId: store.activeSessionId, modelOverride })
  }, [store.activeSessionId, modelOverride])

  useEffect(() => {
    if (!store.activeSessionId) return
    // QA-1026 §1 — focus only from an explicit user gesture (session switch / fill /
    // new chat). Arming the retry loop unconditionally on mount meant every render
    // path and every store dispatch that remounted this composer grabbed the caret
    // and (via placeCaretEnd) collapsed whatever the user had selected. A request
    // that was fired while this composer was unmounted is still honoured once, via
    // the pending-request stamp in composerFocus.ts.
    let stop: (() => void) | null = null
    const arm = () => {
      stop?.()
      stop = scheduleComposerFocus(focusChipInput)
    }
    // Only an explicit request arms the loop. A request fired while this composer was
    // still unmounting (session switch remounts it via key={activeSessionId}) is
    // honoured ONCE through the stamp, which is consumed here so a later unrelated
    // mount cannot replay it.
    if (composerFocusRequestedRecently()) {
      clearComposerFocusRequest()
      arm()
    }
    window.addEventListener(FOCUS_COMPOSER_EVENT, arm)
    return () => {
      stop?.()
      window.removeEventListener(FOCUS_COMPOSER_EVENT, arm)
    }
  }, [store.activeSessionId, focusChipInput])

  /**
   * Composer fill (#210): the `+` buttons (plugins / skills / library) switch to the main
   * chat and fire FILL_COMPOSER_EVENT on the 0/50/150 ms ladder because this composer only
   * mounts after the view switch. `shouldApplyComposerFill` is what keeps the three shots
   * from duplicating the template — the text is applied at most once.
   *
   * The fill counts as the session's restored text: stamping `restoredSidRef` with the
   * current session makes the once-per-session stash restore below a no-op, so a fill that
   * lands while this composer is still mounting cannot be overwritten by the old draft.
   */
  useEffect(() => {
    let stop: (() => void) | null = null
    const onFill = (e: Event) => {
      const detail = (e as CustomEvent<{ text?: unknown }>).detail
      const text = typeof detail?.text === 'string' ? detail.text : ''
      if (!shouldApplyComposerFill(textRef.current, text)) return
      restoredSidRef.current = store.activeSessionId ?? null
      chipInputRef.current?.setText(text)
      textRef.current = text
      handleTextChange(text)
      clearComposerFocusRequest()
      stop?.()
      stop = scheduleComposerFocus(focusChipInput)
    }
    window.addEventListener(FILL_COMPOSER_EVENT, onFill)
    return () => {
      window.removeEventListener(FILL_COMPOSER_EVENT, onFill)
      stop?.()
    }
  }, [focusChipInput, handleTextChange, store.activeSessionId])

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
        setHasText(isSendableText(stash.text))
        if (stash.attachments.length) {
          setPendingAttachments(stash.attachments)
          for (const a of stash.attachments) { try { chipInputRef.current?.insertAttachment(a) } catch {} }
        }
        if (stash.mentions && stash.mentions.length) {
          setPendingMentions(stash.mentions)
          for (const m of stash.mentions) { try { chipInputRef.current?.insertMention(m) } catch {} }
        }
      }
    }
    // Consume the New Task page hand-off draft — deliberately OUTSIDE the
    // once-per-session guard: handleAttach dispatches session/create first (that
    // is what mounts this composer) and writes the draft only after the upload
    // resolves, so a once-per-session restore always misses it.
    // A11: this same block is now ALSO the plain-restart restore path — a draft
    // read back from localStorage arrives as `draftText` with no live in-memory
    // stash, and the `!isSendableText(textRef.current)` guard below is what keeps
    // the stash path and this one from applying the text twice.
    const draftSession = store.sessions.find((x) => x.id === sid)
    const draft = draftSession?.draftAttachments
    const draftText = draftSession?.draftText ?? ''
    // Only consume the hand-off when the chip input is actually mounted: clearing
    // a draft we could not insert loses the files silently (issue #6 - the first
    // attach after a broadcast-created stub looked like it never attached). The
    // effect re-runs on the next store dispatch, so a null ref just retries.
    const chipInput = chipInputRef.current
    if (chipInput && ((draft && draft.length > 0) || draftText)) {
      // Busy-send echo (QA-1023 MAC-A4-02): send() clears the box and dispatches
      // draftText='', but this effect can still run against the pre-clear store
      // snapshot in the same tick and rebuild the DOM with the text that was just
      // submitted — so the composer looks un-sent and the next Enter enqueues a
      // duplicate. Ignore a draft that is byte-identical to the message we just
      // sent, as long as the user has not typed since (revision unchanged).
      const sent = submittedRef.current
      const echoOfJustSent =
        !!sent &&
        sent.sessionId === sid &&
        draftText === sent.text &&
        editRevisionRef.current === sent.revision
      // #186-4 M2: the store echoes the draft back one keystroke late. A draft that
      // already equals what the composer holds is an ECHO, not a restore — applying
      // it rebuilt the DOM and wiped the character the IME had just composed. Same
      // for a draft that lands while the IME owns the box. Kept as a nested gate (not
      // more conjuncts on the line above) so composerDraftRestore.selfcheck's pinned
      // "applied only into an empty composer" condition stays literal.
      const echoOfCurrent = draftText === textRef.current
      // A12 (QA-1028 #1): "the composer is empty" is NOT "restore my draft" — deleting
      // the LAST character produces the identical empty box, so a draft an older
      // keystroke wrote (the store echoes one edit late) got pushed back in and the
      // character the user had just deleted reappeared ("the last char is stuck").
      // Only a draft NEWER than the last user edit is a restore candidate; everything
      // this composer already wrote is an echo.
      const draftWrite = draftWriteRevRef.current
      const draftIsNewerThanEdit =
        !draftWrite || draftWrite.sid !== sid || draftWrite.rev < editRevisionRef.current
      // Text FIRST: setText -> rebuildDom would wipe chips inserted before it.
      if (draftText && !echoOfJustSent && !isSendableText(textRef.current)) {
        if (draftIsNewerThanEdit) {
          if (!echoOfCurrent && !chipComposingRef.current) {
            chipInput.setText(draftText)
            textRef.current = draftText
            setHasText(isSendableText(draftText))
          }
        }
      }
      // Skip attachments the composer already holds: persistDraft echoes the store
      // snapshot, so a live chip reappears here as "draft" on later runs and
      // re-inserting it would duplicate the chip.
      const missing = (draft ?? []).filter((a) => !attachmentsRef.current.some((cur) => cur.id === a.id))
      if (missing.length > 0) {
        setPendingAttachments((prev) => [...prev, ...missing])
        for (const a of missing) { try { chipInput.insertAttachment(a) } catch {} }
      }
      // Clear ONLY the attachments hand-off; `draftText` is echoed back unchanged
      // (it is passed through, never ''). A11: the store draft is the persistence
      // carrier for the composer text now, and the old `draftText: ''` here deleted
      // it at consumption time — so the text that had just been restored was dropped
      // again and the NEXT restart lost it (the exact reported defect).
      // The dispatch stays gated on there being attachments: an unconditional
      // dispatch would re-run this effect (fresh `dispatch` identity) forever.
      if (draft && draft.length > 0) {
        dispatch({ type: 'session/setDraftAttachments', sessionId: sid, draftAttachments: [], draftText })
      }
    }
    return () => {
      // QA-1027 L2a: cleanse against the session this effect was rendered FOR, not
      // against whatever is active when React runs the cleanup.
      stashNow(textRef.current, attachmentsRef.current, sid)
    }
  }, [store.activeSessionId, draftAttachCount, draftTextLength, dispatch, stashNow])

  // Send needs a model still present in options (or sole fallback).
  const overrideStillValid =
    !!modelValue && options.some((o) => o.value === modelValue)
  const canResolveModel =
    overrideStillValid ||
    (!!displayModelValue && options.some((o) => o.value === displayModelValue)) ||
    options.length >= 1
  const sendDisabled = (!hasText && pendingAttachments.length === 0 && pendingMentions.length === 0) || !canResolveModel

  // Drop deleted/stale session model; fall back to bot default, last used or
  // sole option. A bot-default resolution stays unpinned (override null) so
  // editing bot.defaultModel in Bot Settings keeps driving the bot's main chat.
  useEffect(() => {
    if (!store.activeSessionId || modelsLoading) return
    const curVal = modelValueFromOverride(modelOverride)
    if (curVal && options.some((o) => o.value === curVal)) return

    const resolved = resolveEffectiveComposerModel({
      botDefaultModel: botDefaultModel ?? null,
      lastChatModel: lastChatModel ?? null,
      options,
    })
    let next: ModelOverride | null = null
    if (resolved.source === 'bot-default') {
      next = null
    } else if (resolved.source === 'last-chat') {
      next = resolved.model
    } else if (resolved.source === 'fallback' && options.length === 1) {
      next = resolved.model
    }
    const nextVal = modelValueFromOverride(next)
    if (curVal === nextVal) return
    dispatch({
      type: 'session/setModelOverride',
      sessionId: store.activeSessionId,
      modelOverride: next,
    })
  }, [options, modelsLoading, modelOverride, store.activeSessionId, dispatch, lastChatModel, botDefaultModel])

  const handleUploadUnlocked = useCallback(async () => {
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
      // Coded warning envelopes (see main/session/uploadErrorText.ts) so an en/ja/ar
      // UI localizes them; the artifact importer's plain-text reasons pass through.
      warnings?: (string | { message?: string; fatiaoCode?: string; vars?: Record<string, string | number> })[]
      message?: string
      fatiaoCode?: string
      vars?: Record<string, string | number>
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
    const upload = window.api.uploadFiles as (p: { sessionId: string | null; locale?: string }) => Promise<UploadResult>
    const r = await upload({ sessionId: store.activeSessionId, locale })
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
    let files = r.value!
    if (files.length > remaining) {
      files = files.slice(0, remaining)
      msg.warning(t(locale, 'composer.attachTruncated', { n: files.length }))
    }
    const atts = files.map((f) => ({ id: crypto.randomUUID(), ...f }) as Attachment)
    setPendingAttachments((prev) => [...prev, ...atts])
    for (const a of atts) { try { chipInputRef.current?.insertAttachment(a) } catch {} }
  }, [store.activeSessionId, locale, msg, pendingAttachments])

  // #21: a second paperclip click while the first picker is still open opened a
  // second native dialog and raced the first upload's materialisation. Main now
  // survives that race (it resolves the destination after the picker); this keeps
  // the double dialog from happening at all. No session yet → let the inner body
  // raise its usual "select a task first" warning.
  const handleUpload = useCallback(async () => {
    const sid = store.activeSessionId
    if (!sid) return handleUploadUnlocked()
    if (isAttachInFlight(sid)) return
    await withAttachLock(sid, handleUploadUnlocked)
  }, [store.activeSessionId, handleUploadUnlocked])

  const send = useCallback(() => {
    const sentSid = store.activeSessionId
    const originalDraft = textRef.current
    const trimmed = originalDraft.trim()
    // single source of truth: DOM chips — user × on chip must exclude it even if state still holds it
    // undefined = input not mounted yet → fallback to state; [] = mounted but empty/deleted → respect it
    const domAtts = chipInputRef.current?.getAttachments()
    const atts: Attachment[] = domAtts !== undefined ? domAtts : pendingAttachments
    const domMentions = chipInputRef.current?.getMentions()
    const mentions: BotMentionToken[] = dedupeMentions(domMentions !== undefined ? domMentions : pendingMentions)
    if ((!isSendableText(textRef.current) && atts.length === 0 && mentions.length === 0) || !store.activeSessionId) return
    if (textRef.current.length > MAX_MESSAGE_CHARS) {
      msg.warning(t(locale, 'composer.tooLong'))
      return
    }
    if (atts.length > ATTACHMENT_MAX) {
      msg.warning(t(locale, 'composer.attachLimit'))
      return
    }
    // Session override → bot default → global last used → first option.
    // Pass opts so agentRun does not race dispatch.
    const sendResolved = resolveEffectiveComposerModel({
      sessionModelOverride: modelOverride,
      botDefaultModel: botDefaultModel ?? null,
      lastChatModel: lastChatModel ?? null,
      options,
    })
    const mo: ModelOverride | null = sendResolved.model
    if (!mo) return
    // A bot-default model is NOT pinned into the session override: leaving it
    // null lets Bot Settings defaultModel changes flow through. An explicit
    // user pick in the picker (handleModelChange) still dispatches an override.
    // Sending on a bot default must also not overwrite global lastChatModel.
    if (sendResolved.source === 'last-chat' || sendResolved.source === 'fallback') {
      dispatch({
        type: 'session/setModelOverride',
        sessionId: store.activeSessionId,
        modelOverride: mo,
      })
    }
    clearingForSendRef.current = true
    chipInputRef.current?.clear()
    clearingForSendRef.current = false
    const submittedRevision = editRevisionRef.current
    submittedRef.current = { sessionId: store.activeSessionId, text: trimmed, revision: submittedRevision, attachmentIds: new Set(atts.map((a) => a.id)) }
    sentDraftRef.current = { sessionId: store.activeSessionId, text: trimmed, revision: submittedRevision }
    // Optimistic: onSend Promise resolves only after full agent run (minutes) — clear chips now, rollback on queue-full
    // 乐观清空附件：onSend 直到整轮 run 结束才 resolve，不能等 then 再清，否则 chip 长时间挂着
    if (atts.length > 0) setPendingAttachments((prev) => prev.filter((p) => !atts.some((s) => s.id === p.id)))
    if (mentions.length > 0) {
      setPendingMentions([])
      mentionsRef.current = []
    }
    if (store.activeSessionId) {
      composerStash.delete(store.activeSessionId)
      // QA-1027 L2a: the send consumed this session's draft AND the adopted boot
      // draft, so no carried copy of either may come back on the next read.
      dropCarriedDraft(store.activeSessionId)
      clearAdoptedDraft()
      // A11: the persisted mirror has to die with the stash, or the sent draft
      // resurrects in the composer on the next restart. chipInput.clear() above
      // already fired onTextChange(''); this is the deterministic store-side clear
      // (attachment-only sends included) and it also drops the sent chips.
      persistDraft('', [], undefined, [])
      // QA-1029b wave3 F: make the clear UN-ORDERABLE. `chipInput.clear()`'s
      // onTextChange('') only cleared while the text still matched `sentDraftRef`;
      // every later write-back for this (session, revision) — the pre-clear snapshot
      // still held by a cleanup/attachments callback — put the sent message back, so
      // a `Page.reload` refilled the composer with text that had already been sent.
      // Recorded AFTER the clear so it carries the post-clear revision.
      clearedDraftRef.current = { sessionId: store.activeSessionId, revision: submittedRevision }
    }
    void Promise.resolve(
      onSend(
        trimmed,
        {
          modelOverride: mo,
          ...(sendResolved.source === 'bot-default' ? { skipGlobalLastModel: true } : {}),
          permissionMode: { approvals: permissionModeRef.current.approvals },
          // 主 chat 不绑定项目：选择器整块不渲染，这里也必须回 null，
          // 否则历史里残留的 projectPath 会继续被 ensureDir 绑上。
          projectPath: isMainChat(store.activeSessionId) ? null : activeSession?.projectPath ?? null,
          ...(mentions.length > 0 ? { mentions } : {}),
        },
        atts,
      ),
    ).then((ok) => {
      if (ok !== false) return
      // Rollback: the text goes back into the box, so the sent-echo guard must let
      // the write-through below be a real draft again.
      sentDraftRef.current = null
      // QA-1029b wave3 F: same for the send-clear record — the clear is being undone.
      clearedDraftRef.current = null
      // #318 — never write a failed send into a DIFFERENT session's composer.
      // Stash it back to the session that sent it; that row rehydrates on return.
      if (activeSessionIdRef.current !== sentSid) {
        if (sentSid) stashFailedSendDraft(sentSid, originalDraft, atts, mentions)
        return
      }
      // Restore only if user has not started a newer draft since submit.
      if (textRef.current || editRevisionRef.current !== submittedRevision) return
      chipInputRef.current?.setText(originalDraft)
      persistDraft(originalDraft, atts, undefined, mentions)
      setPendingAttachments(atts)
      for (const a of atts) { try { chipInputRef.current?.insertAttachment(a) } catch {} }
      setPendingMentions(mentions)
      mentionsRef.current = mentions
      for (const m of mentions) { try { chipInputRef.current?.insertMention(m) } catch {} }
      msg.error(t(locale, 'composer.sendRejected'))
    }).catch(() => {
      sentDraftRef.current = null
      // QA-1029b wave3 F: same for the send-clear record — the clear is being undone.
      clearedDraftRef.current = null
      // #318 — same cross-session guard as the rejected branch.
      if (activeSessionIdRef.current !== sentSid) {
        if (sentSid) stashFailedSendDraft(sentSid, originalDraft, atts, mentions)
        return
      }
      if (textRef.current || editRevisionRef.current !== submittedRevision) return
      chipInputRef.current?.setText(originalDraft)
      persistDraft(originalDraft, atts, undefined, mentions)
      setPendingAttachments(atts)
      for (const a of atts) { try { chipInputRef.current?.insertAttachment(a) } catch {} }
      setPendingMentions(mentions)
      mentionsRef.current = mentions
      for (const m of mentions) { try { chipInputRef.current?.insertMention(m) } catch {} }
      msg.error(t(locale, 'composer.sendRejected'))
    })
  }, [store.activeSessionId, onSend, locale, modelOverride, options, dispatch, lastChatModel, botDefaultModel, msg, pendingAttachments, activeSession, persistDraft, stashFailedSendDraft])

  useEffect(() => {
    if (!running) submittedRef.current = null
  }, [running])

  const handleStop = useCallback(() => {
    const submitted = submittedRef.current
    const sid = store.activeSessionId
    if (submitted && sid === submitted.sessionId) {
      let text = textRef.current
      if (editRevisionRef.current === submitted.revision && text === '') {
        // No new draft was typed after send; sent text is already cleared from the live input.
      } else if (editRevisionRef.current === submitted.revision) {
        text = ''
        textRef.current = ''
        chipInputRef.current?.setText('')
        setHasText(false)
      }
      const current = chipInputRef.current?.getAttachments() ?? attachmentsRef.current
      const remaining = current.filter((a) => !submitted.attachmentIds.has(a.id))
      const curMentions = mentionsRef.current
      for (const a of current) {
        if (submitted.attachmentIds.has(a.id)) chipInputRef.current?.removeAttachment(a.id)
      }
      attachmentsRef.current = remaining
      setPendingAttachments(remaining)
      if (isSendableText(text) || remaining.length || curMentions.length) composerStash.set(sid, { text, attachments: remaining, mentions: curMentions })
      else composerStash.delete(sid)
      persistDraft(text, remaining, sid, curMentions)
    }
    submittedRef.current = null
    onStop?.()
  }, [store.activeSessionId, onStop, persistDraft])

  const modelTaken = useSlotHasOccupant('conversation.input.model')

  // ONE upload path for files that arrive by gesture (drop or clipboard paste).
  // Both call sites go through here so the two cannot drift apart: same attach
  // lock, same ATTACHMENT_MAX cap, same oversize/count warnings, same ingest IPC,
  // same chips. `source` would only pick the toast wording — no paste-specific key
  // exists (i18n.ts belongs to another lane), so the wording is shared.
  const attachFiles = useCallback(async (incoming: ArrayLike<DroppedFile>) => {
    const sid = store.activeSessionId
    if (!sid) {
      msg.warning(t(locale, 'composer.needTask'))
      return
    }
    if (isAttachInFlight(sid)) {
      msg.warning(t(locale, 'composer.attachLimit'))
      return
    }
    await withAttachLock(sid, async () => {
      // Prune INSIDE the lock: outside it, a second drop/paste could sweep the
      // first batch's just-ingested staged files before its chips landed.
      await window.api
        .pruneStagedUploads({
          sessionId: sid,
          keep: chipInputRef.current?.getAttachments()?.map((a) => a.relPath) ?? [],
        })
        .catch(() => {})
      const currentCount = chipInputRef.current?.getAttachments()?.length ?? attachmentsRef.current.length
      const remaining = Math.max(0, ATTACHMENT_MAX - currentCount)
      const dropped = collectDroppedFiles({ files: incoming }, remaining)
      if (dropped.rejectedOversize.length) {
        for (const file of dropped.rejectedOversize) {
          msg.warning(uploadErrorText(locale, {
            fatiaoCode: 'E_UPLOAD_OVERSIZE',
            vars: { name: file.name, limit: '50MB' },
          }), UPLOAD_TOAST_DURATION_S)
        }
      }
      if (dropped.rejectedCount || (remaining === 0 && incoming.length)) {
        msg.warning(t(locale, 'composer.attachLimit'))
      }
      if (!dropped.accepted.length) return
      try {
        const files = await Promise.all(dropped.accepted.map(async (file) => ({
          name: file.name,
          bytes: new Uint8Array(await file.arrayBuffer()),
        })))
        const result = await window.api.sessionIngestFiles({ sessionId: sid, files }) as {
          ok: boolean; value?: { name: string; relPath: string; size: number; artifactId?: string }[]
          warnings?: (string | { message?: string; fatiaoCode?: string; vars?: Record<string, string | number> })[]
          message?: string; fatiaoCode?: string; vars?: Record<string, string | number>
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
        const atts = (result.value ?? []).map((file) => ({ id: crypto.randomUUID(), ...file }) as Attachment)
        if (atts.length) {
          // Switched sessions mid-upload: this composer is keyed by session,
          // so chipInputRef now belongs to ANOTHER session. Stash into the
          // ORIGINAL session's draft instead of dropping or mis-filing.
          if (activeSessionIdRef.current !== sid) {
            const prev = composerStash.get(sid)
            const nextAtts = [...(prev?.attachments ?? []), ...atts]
            composerStash.set(sid, { text: prev?.text ?? '', attachments: nextAtts, mentions: prev?.mentions })
            persistDraft(prev?.text ?? '', nextAtts, sid, prev?.mentions ?? [])
          } else {
            setPendingAttachments((prev) => [...prev, ...atts])
            for (const attachment of atts) { try { chipInputRef.current?.insertAttachment(attachment) } catch {} }
          }
        }
      } catch (error) {
        msg.error(error instanceof Error ? error.message : t(locale, 'chat.failed'), UPLOAD_TOAST_DURATION_S)
      }
    })
  }, [store.activeSessionId, locale, msg])

  const handleDrop = useCallback(async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    setDraggingFiles(false)
    await attachFiles(e.dataTransfer.files)
  }, [attachFiles])

  // QA-1029b lane D / QA-1029c: a clipboard payload lands on the same upload path as a
  // drop — images (bitmaps) and copied files alike. Named non-images keep their name;
  // only the cap/oversize guards in `attachFiles` decide what is really accepted.
  const handlePasteFiles = useCallback((files: File[]) => {
    const pasted = pastedFileList(files)
    if (!pasted.length) return
    void attachFiles(pasted)
  }, [attachFiles])

  // Warmup the agent sandbox on focus or first printable key while empty.
  // Silent, throttled once-per-sessionId, fire-and-forget.
  const warmup = useCallback(() => {
    if (!store.activeSessionId) return
    warmupOnce(store.activeSessionId, {
      modelOverride: modelOverride ?? undefined,
    })
  }, [store.activeSessionId, modelOverride])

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
      <div className="ft-composer-input-wrap">
        <RefChipInput
          ref={chipInputRef}
          placeholder={t(locale, 'composer.placeholder')}
          onTextChange={handleTextChange}
          onComposingChange={handleChipComposingChange}
          onAttachmentsChange={handleAttachmentsChange}
          onMentionsChange={handleMentionsChange}
          onSubmitKey={send}
          onPasteFiles={handlePasteFiles}
        />
      </div>
      {/* ONE bottom toolbar row, card width: plus → attach → `@` (regular session and
          main chat alike — the left group carries NO picker). #272 moved
          PermissionControls off this row entirely: it belongs on the meta line under the
          card, next to Select Project. `@` is the last left-group button, immediately
          right of Attachment, and TOGGLES the bot mention picker (it never seeds the
          draft). No plugin glyph sits in the row itself: the toolbar seat
          (`conversation.input.left`) is only reachable through the `+` panel
          (round-2 decisions #2/#3). */}
      <div className="ft-composer-toolbar">
        <div className="ft-composer-toolbar-left">
          {/* `+`: ComposerSeatMenu owns the PlusOutlined trigger and its popover. */}
          <ComposerSeatMenu locale={locale} sessionId={store.activeSessionId} />
          <Button
            type="text"
            className="ft-composer-toolbar-btn ft-composer-upload-corner"
            icon={<PaperClipOutlined />}
            onClick={handleUpload}
            title={t(locale, 'composer.upload')}
            aria-label={t(locale, 'composer.upload')}
          />
          {/* #272 — `@` trigger: same 28px icon-button geometry as its siblings,
              directly right of Attachment, and it TOGGLES the picker below/above the
              input without writing into the draft. Only shown when there is a peer bot
              to mention (otherwise the picker would always be empty). */}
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
              value={displayModelValue}
              onChange={handleModelChange}
              onOpen={refreshFatiaoAi}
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
              // Pinned search field at the top of the dropdown: with several OAuth
              // providers signed in the list is dozens of rows long, so it filters by
              // model name, provider or model id as the user types.
              searchPlaceholder={t(locale, 'composer.model.searchPlaceholder')}
              noMatchText={t(locale, 'composer.model.noMatch')}
              clearSearchLabel={t(locale, 'common.close')}
            />
          )}
          <ThinkingLevelPicker locale={locale} />
          <div className="ft-slot-scroll-x" style={{ maxWidth: 240 }}>
            <HostSlotOutlet name="conversation.input.right" />
          </div>
          {running ? (
            <Button
              type="text"
              className="ft-composer-send"
              icon={<BorderOutlined />}
              onClick={handleStop}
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

  // The line UNDER the card: project folder + run-permission on the left, context gauge
  // on the right. #272 — PermissionControls lives HERE (second from the left, right of
  // Select Project) so the card's toolbar only carries the input actions (+ / attach /
  // `@`). 主 chat 是常驻主线程，不挂项目文件夹：选择器整块不渲染（spec 后续决定），
  // so permission is simply the leftmost control there.
  const outside = (
    <div className="ft-composer-outside">
      <div className="ft-composer-outside-left">
        {!isMainChat(store.activeSessionId) && (
          <ProjectSelect
            value={activeSession?.projectPath}
            locale={locale}
            disabled={isProjectSelectionLocked(activeSession)}
            onChange={(projectPath) => {
              if (!store.activeSessionId) return
              dispatch({ type: 'session/setProjectPath', sessionId: store.activeSessionId, projectPath })
            }}
          />
        )}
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
      </div>
      <div className="ft-composer-outside-right">
        <ContextUsageBar
          usage={activeSession?.contextUsage ?? null}
          selectedWindow={options.find((o) => o.value === displayModelValue)?.contextWindow}
          locale={locale}
        />
      </div>
    </div>
  )

  // The frame wrapper carries the card plus the outside line (position: relative so the
  // seat popover / future overlay anchors can hang off it).
  const framed = (
    <div className="ft-composer-frame">
      {card}
      {outside}
    </div>
  )

  return (
    <div
      className={`ft-composer${draggingFiles ? ' ft-composer-dragging' : ''}`}
      style={draggingFiles ? { outline: '2px dashed currentColor', outlineOffset: -4 } : undefined}
      onFocus={warmup}
      onKeyDownCapture={handleMentionKeys}
      onKeyDown={handleComposerKeyDown}
      onDragEnter={(e) => { e.preventDefault(); if (e.dataTransfer.types.includes('Files')) setDraggingFiles(true) }}
      onDragOver={(e) => { e.preventDefault(); if (e.dataTransfer.types.includes('Files')) { e.dataTransfer.dropEffect = 'copy'; setDraggingFiles(true) } }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDraggingFiles(false) }}
      onDrop={(e) => { void handleDrop(e) }}
    >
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
  )
}
