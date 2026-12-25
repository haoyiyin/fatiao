import {
  memo,
  Component,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ErrorInfo,
  type FocusEvent,
  type MouseEvent,
  type ReactNode
} from 'react'
import { App, Button } from 'antd'
import { applyReactionChange, buildReactionUiPatch } from '@fatiao/shared'
import { CopyOutlined, EditOutlined, FileOutlined } from '@ant-design/icons'
import ArtifactChatCard from './ArtifactChatCard'
import type { Artifact, Message, Session, KBTextSegment, RefSegment } from '../types/session'
import { buildAttachmentPlan, shouldRenderAttachmentsOnly, type AttachmentPlanItem } from './attachmentCards'
import { formatArtifactBytes } from './cardMediaSize'
import { annotationItems, knowledgeAnnotationIds, type AnnotationMentionItem } from './messageAnnotations'
// #177：`ProactiveCardHeader` 已删，所以 `evidenceTarget` / `isProactiveMessage` /
// `proactiveMeta` 都不再被这个文件用到（proactiveMessage.ts 本体保留，纯映射
// 函数仍有自己的 selfcheck）。旧的 `proactive:true` 消息按普通回复渲染。
import { useSettings } from '../state/SettingsContext'
import { useSession } from '../state/SessionContext'
import { t } from '../i18n/i18n'
import { nextStickStateOnScroll, shouldDetachOnTouchMove, shouldDetachOnWheel, REATTACH_BOTTOM_PX } from './stickToBottom'
import { UPLOAD_TOAST_DURATION_S } from './toast'
import { Markdown } from './Markdown'
import RefChipInput, { type RefChipInputHandle } from './KbChipInput'
import { HostSlotOutlet } from '../slots/SlotHost'
import { ReactionBadges, ReactionPickerButton } from './ReactionBar'
import { ToolCallRow } from './StreamRows'
import A2aTraceRow from '../bots/A2aTraceRow'
import type { A2aTurnTrace } from '../bots/a2aTurnTraces'
import { formatThinkingDurationSeconds, isThinkingActiveReader, setThinkingActiveReader, clearThinkingActiveReader } from './thinkingDisplay'

/** Render user body with ref chips interleaved at their sent positions. */
function UserRefSegments({
  segments,
  names,
  className,
  hiddenRefIds,
}: {
  segments: RefSegment[]
  names: Map<string, string>
  className: string
  /** Ref ids already shown in the tail @-mention row (skip here to avoid double-show). */
  hiddenRefIds?: Set<string>
}): JSX.Element {
  return (
    <div className={className}>
      {segments.map((seg, i) => {
        // Normalize legacy persisted `kb` segments to the generic `ref` shape.
        const s = seg as { t: string; id?: string; v?: string }
        if (s.t === 'ref' || s.t === 'kb') {
          const id = s.id ?? ''
          // Already marked in the tail row — keep the body as readable text only.
          if (hiddenRefIds?.has(id)) return null
          return (
            <span key={i} className="ft-composer-ref-chip">
              {names.get(id) ?? id}
            </span>
          )
        }
        return (
          <span key={i} className="ft-bubble-ref-seg-text">
            {s.v ?? ''}
          </span>
        )
      })}
    </div>
  )
}

/** Neutral tag glyph for the tail annotation chips (theme-aware via currentColor). */
function AnnotationGlyph(): JSX.Element {
  return (
    <svg
      viewBox="0 0 16 16"
      width={11}
      height={11}
      aria-hidden="true"
      focusable="false"
      style={{ flexShrink: 0 }}
    >
      <path
        d="M2.2 2.2h5.1l6.5 6.5-5.1 5.1-6.5-6.5V2.2z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <circle cx="5.4" cy="5.4" r="1.15" fill="currentColor" />
    </svg>
  )
}

// Theme-aware pill styling (inline: the renderer stylesheet is shared with the
// composer and this row is deliberately self-contained).
const annotationRowStyle: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  gap: 4,
  marginTop: 6,
  alignItems: 'center',
}
const annotationChipStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 3,
  padding: '1px 8px 1px 7px',
  borderRadius: 999,
  background: 'var(--ft-accent-muted, rgba(128, 128, 128, 0.14))',
  color: 'var(--ft-text-secondary, rgba(128, 128, 128, 0.9))',
  fontSize: 11.5,
  lineHeight: '18px',
  whiteSpace: 'nowrap',
  userSelect: 'none',
}

/**
 * Tail annotation row: one chip per plugin-attached annotation item
 * (`prefix` + `label`). Generic on purpose — the host does not know what a
 * plugin's annotation means; KB @-mentions are just the first producer.
 */
function AnnotationMentionRow({ items }: { items: AnnotationMentionItem[] }): ReactNode {
  if (items.length === 0) return null
  return (
    <div className="ft-bubble-annotations" style={annotationRowStyle}>
      {items.map((item) => (
        <span
          key={item.key}
          className="ft-bubble-annotation"
          style={annotationChipStyle}
          title={`${item.plugin}: ${item.label}`}
        >
          <AnnotationGlyph />
          {item.prefix ? (
            <span aria-hidden="true" style={{ opacity: 0.65 }}>
              {item.prefix}
            </span>
          ) : null}
          <span>{item.label}</span>
        </span>
      ))}
    </div>
  )
}


/** Compact thinking pane: real-time text + stick bottom + edge fade + jump-to-latest button when detached. */
function ThinkingScroll({
  text,
  animate,
  collapsed,
  streaming = false,
  locale = 'zh',
  onUserDetachedChange
}: {
  text: string
  animate: boolean
  collapsed?: boolean
  streaming?: boolean
  locale?: string
  onUserDetachedChange?: (detached: boolean) => void
}): ReactNode {
  void animate
  const ref = useRef<HTMLDivElement>(null)
  const stickRef = useRef(true)
  const prevScrollTopRef = useRef(0)
  const programmaticRef = useRef(false)
  const fadeRafRef = useRef(0)
  const rAFScrollRef = useRef<number | null>(null)
  const [fadeTop, setFadeTop] = useState(false)
  const [fadeBottom, setFadeBottom] = useState(false)
  const [detached, setDetached] = useState(false)

  const applyFade = (): void => {
    const el = ref.current
    if (!el) return
    const { scrollTop, scrollHeight, clientHeight } = el
    const top = scrollTop > 1
    const bottom = scrollTop + clientHeight < scrollHeight - 1
    setFadeTop((p) => (p === top ? p : top))
    setFadeBottom((p) => (p === bottom ? p : bottom))
  }

  const scheduleFade = (): void => {
    if (fadeRafRef.current) return
    fadeRafRef.current = window.requestAnimationFrame(() => {
      fadeRafRef.current = 0
      applyFade()
    })
  }

  useEffect(() => {
    const el = ref.current
    if (!el) return

    const onScroll = (): void => {
      const { scrollTop, scrollHeight, clientHeight } = el
      const result = nextStickStateOnScroll({
        currentStick: stickRef.current,
        prevScrollTop: prevScrollTopRef.current,
        metrics: el,
        programmatic: programmaticRef.current
      })
      stickRef.current = result.stick
      setDetached(result.detached)
      prevScrollTopRef.current = scrollTop
      scheduleFade()
      onUserDetachedChange?.(result.detached)
    }

    const onWheel = (e: WheelEvent): void => {
      if (shouldDetachOnWheel(e.deltaY)) {
        stickRef.current = false
        setDetached(true)
        onUserDetachedChange?.(true)
        if (rAFScrollRef.current) {
          cancelAnimationFrame(rAFScrollRef.current)
          rAFScrollRef.current = null
        }
      }
    }

    let touchStartY = 0
    const onTouchStart = (e: TouchEvent): void => {
      if (!e.touches.length) return
      touchStartY = e.touches[0].clientY
    }
    const onTouchMove = (e: TouchEvent): void => {
      if (!e.touches.length) return
      const currentY = e.touches[0].clientY
      if (shouldDetachOnTouchMove(touchStartY, currentY)) {
        stickRef.current = false
        setDetached(true)
        onUserDetachedChange?.(true)
        if (rAFScrollRef.current) {
          cancelAnimationFrame(rAFScrollRef.current)
          rAFScrollRef.current = null
        }
      }
    }

    const onPointerDown = (e: PointerEvent): void => {
      // Clicking scrollbar track → detach immediately
      if (e.offsetX > el.clientWidth || e.offsetX < 0) {
        stickRef.current = false
        setDetached(true)
        onUserDetachedChange?.(true)
        if (rAFScrollRef.current) {
          cancelAnimationFrame(rAFScrollRef.current)
          rAFScrollRef.current = null
        }
      }
    }

    el.addEventListener('scroll', onScroll, { passive: true })
    el.addEventListener('wheel', onWheel, { passive: true })
    el.addEventListener('touchstart', onTouchStart, { passive: true })
    el.addEventListener('touchmove', onTouchMove, { passive: true })
    el.addEventListener('pointerdown', onPointerDown, { passive: true })
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleFade) : null
    ro?.observe(el)
    const body = el.firstElementChild
    if (body) ro?.observe(body)
    applyFade()
    return () => {
      el.removeEventListener('scroll', onScroll)
      el.removeEventListener('wheel', onWheel)
      el.removeEventListener('touchstart', onTouchStart)
      el.removeEventListener('touchmove', onTouchMove)
      el.removeEventListener('pointerdown', onPointerDown)
      ro?.disconnect()
      if (fadeRafRef.current) window.cancelAnimationFrame(fadeRafRef.current)
      if (rAFScrollRef.current) {
        cancelAnimationFrame(rAFScrollRef.current)
        rAFScrollRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    if (collapsed || !streaming) return
    const el = ref.current
    if (!el) return

    // Only schedule programmatic scroll if stick is true
    if (!stickRef.current) return

    // Coalesce via requestAnimationFrame
    if (rAFScrollRef.current) cancelAnimationFrame(rAFScrollRef.current)
    rAFScrollRef.current = window.requestAnimationFrame(() => {
      if (!stickRef.current || !ref.current) return
      programmaticRef.current = true
      el.scrollTop = el.scrollHeight
      prevScrollTopRef.current = el.scrollTop
      // Release programmatic flag on next microtask so browser's async scroll event is recognized
      window.requestAnimationFrame(() => { programmaticRef.current = false })
      rAFScrollRef.current = null
      scheduleFade()
    })
  }, [text, collapsed, streaming])

  if (!streaming) {
    if (collapsed) return null
    return (
      <div className="ft-assistant-thinking-full ft-assistant-thinking-expanded">
        <div className="ft-assistant-thinking-body">{text}</div>
      </div>
    )
  }

  const cls =
    'ft-assistant-thinking-scroll' +
    (fadeTop ? ' ft-think-fade-top' : '') +
    (fadeBottom ? ' ft-think-fade-bottom' : '')

  return (
    <div className="ft-assistant-thinking-scroll-wrap">
      <div ref={ref} className={cls} style={collapsed ? { display: 'none' } : undefined}>
        <div className="ft-assistant-thinking-body">{text}</div>
      </div>
      {/* Jump-to-latest button when detached from bottom */}
      {streaming && detached && !collapsed && (
        <div className="ft-thinking-jump-latest-wrap">
          <button
            className="ft-thinking-jump-latest"
            type="button"
            onClick={() => {
              const el = ref.current
              if (el) {
                stickRef.current = true
                setDetached(false)
                programmaticRef.current = true
                el.scrollTop = el.scrollHeight
                prevScrollTopRef.current = el.scrollTop
                window.requestAnimationFrame(() => { programmaticRef.current = false })
              }
            }}
            aria-label={t(locale, 'chat.jumpToLatest')}
            title={t(locale, 'chat.jumpToLatest')}
          >
            {t(locale, 'chat.jumpToLatest')}
          </button>
        </div>
      )}
    </div>
  )
}

function formatDuration(ms: number): string {
  const s = ms / 1000
  if (s < 60) {
    return (s < 10 ? s.toFixed(1) : Math.round(s).toString()) + 's'
  }
  const m = Math.floor(s / 60)
  const r = Math.round(s % 60)
  return `${m}m ${String(r).padStart(2, '0')}s`
}

function roleClass(role: Message['role']): string {
  const base = 'ft-bubble'
  switch (role) {
    case 'user':
      return `${base} ft-bubble-user`
    case 'assistant':
      return `${base} ft-bubble-assistant`
    case 'system':
      return `${base} ft-bubble-system`
    case 'tool-call':
    case 'tool-result':
      return `${base} ft-bubble-tool`
  }
}

class MdSafe extends Component<{ text: string }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }

  componentDidCatch(err: Error, info: ErrorInfo): void {
    console.error('[Markdown]', err, info.componentStack)
  }

  render(): ReactNode {
    if (this.state.failed) {
      return <div className="ft-md ft-md-plain">{this.props.text}</div>
    }
    return <Markdown>{this.props.text}</Markdown>
  }
}

/** Ordered attachment group: one row per attachment in original order.
 * Card when the artifact object is present, file row otherwise. Never drops. */
function AttachmentPlanGroup({ plan, label, onOpenCard }: { plan: AttachmentPlanItem<Artifact>[]; label: string; onOpenCard: (artifactId: string) => void }): ReactNode {
  if (plan.length === 0) return null
  return (
    <div className="ft-attachment-card-group" aria-label={label}>
      {plan.map((item) =>
        item.kind === 'card' ? (
          <ArtifactChatCard
            key={item.attachment.id}
            artifact={item.artifact}
            fileSize={item.attachment.size}
            fileName={item.attachment.name}
            onOpen={() => onOpenCard(item.artifact.id)}
          />
        ) : (
          <div key={item.attachment.id} className="ft-attachment-card">
            <FileOutlined className="ft-attachment-icon" aria-hidden="true" />
            <span className="ft-attachment-name" title={item.attachment.name}>
              {item.attachment.name}
            </span>
            <span className="ft-attachment-size">{formatArtifactBytes(item.attachment.size)}</span>
          </div>
        ),
      )}
    </div>
  )
}

function AssistantAnswer({ text, animate }: { text: string; animate: boolean }): ReactNode {
  // Real streaming: deltas land directly as markdown; no per-char typewriter.
  // The `animate` prop remains for API compatibility (history always renders full).
  void animate
  return (
    <div className="ft-assistant-response">
      <MdSafe text={text} />
    </div>
  )
}

// #177（用户决定）：主动消息（proactive）功能已删除。这里原有一个
// `ProactiveCardHeader`（标题 + 可点证据）渲染在气泡上方，随功能一起删掉 ——
// 历史里 `proactive: true` 的旧消息现在按**普通 assistant 回复**渲染（只有正文），
// 不会崩、也不会出现半截 UI。通知功能保留在别处：后台 run 结束的系统通知见
// main/notify/backgroundNotice.ts（与气泡无关）。

function isNewestAssistant(active: Session | null | undefined, messageId: string): boolean {
  if (!active) return false
  for (let i = active.messages.length - 1; i >= 0; i--) {
    const m = active.messages[i]
    if (m.role === 'assistant') return m.id === messageId
  }
  return false
}

interface MessageBubbleProps {
  message: Message
  onEditSave?: (
    messageId: string,
    content: string,
    kbIds?: string[],
    kbSegments?: KBTextSegment[],
    knowledgeBases?: { id: string; name: string }[],
  ) => void
  canEdit?: boolean
  isLastAssistant?: boolean
  sessionId?: string
  nestedTools?: Message[]
  /**
   * Optional retry affordance for a terminal-failure system row: the label to
   * render and the callback that re-sends the last user message. MessageList
   * withholds it while a run is in flight (and when there is nothing to resend),
   * so the button can never submit a second goal into the same session.
   */
  suppressOwnThinking?: boolean
  retry?: { label: string; onRetry: () => void }
  /**
   * Optional FatiaoAI balance affordance for the out-of-credits system row.
   * MessageList only supplies it when the active session runs on a FatiaoAI
   * provider, the last transcript row is the balance error, no run is in flight
   * and the panel can actually open the Steam top-up modal. Keeping it separate
   * from `retry` means the transient-failure row keeps its exact contract.
   */
  topupAction?: { label: string; onTopup: () => void }
  processRail?: ReactNode
  /** A2A collaboration/handoff hops matched to this assistant turn. */
  a2aTraces?: readonly A2aTurnTrace[]
  /** Bot registry for resolving display names and avatars. */
  bots?: readonly BotRecord[]
}

export function editWidthAtLeastBody(bodyWidth: number): number {
  return Math.max(320, bodyWidth)
}

function MessageBubble({ message, onEditSave, canEdit, isLastAssistant, sessionId, nestedTools, suppressOwnThinking, retry, topupAction, processRail, a2aTraces, bots }: MessageBubbleProps): JSX.Element {
  const { settings } = useSettings()
  const { store, dispatch } = useSession()
  const { message: msg } = App.useApp()
  const { locale } = settings
  const resolveBotName = (botId: string): string | undefined => {
    const clean = botId.startsWith('@') ? botId.slice(1) : botId
    const bot = bots?.find((b) => b.id === botId) ?? bots?.find((b) => b.id === clean)
    return bot?.name
  }
  const isUser = message.role === 'user'
  const isAssistant = message.role === 'assistant'
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const [reactionPickerOpen, setReactionPickerOpen] = useState(false)
  const actionsRef = useRef<HTMLDivElement>(null)
  const editChipRef = useRef<RefChipInputHandle>(null)
  const editContainerRef = useRef<HTMLDivElement>(null)
  const [editWidth, setEditWidth] = useState<number | undefined>(undefined)

  // Focus the edit input once it mounts (contentEditable has no autoFocus).
  useEffect(() => {
    if (editing) {
      const raf = requestAnimationFrame(() => {
        editChipRef.current?.focus()
      })
      return () => cancelAnimationFrame(raf)
    }
  }, [editing])

  // Run started (canEdit flips false) → leave edit mode; stale textarea must not survive.
  useEffect(() => {
    if (!canEdit && editing) {
      setEditing(false)
      setDraft('')
    }
  }, [canEdit, editing])

  const onActionFocus = (): void => setFocused(true)
  const onActionBlur = (e: FocusEvent<HTMLButtonElement>): void => {
    const next = e.relatedTarget as Node | null
    if (next && actionsRef.current?.contains(next)) return
    setFocused(false)
  }

  const thinkingRaw = typeof message.thinking === 'string' ? message.thinking : ''
  const hasThinking = thinkingRaw.length > 0
  const body =
    typeof message.content === 'string' ? message.content : String(message.content ?? '')
  const hasContent = body.length > 0

  const startEdit = (event: MouseEvent<HTMLButtonElement>): void => {
    const wrap = event.currentTarget.closest('.ft-bubble-wrap')
    const measuredWidth = wrap?.querySelector<HTMLElement>('.ft-bubble-user')?.getBoundingClientRect().width ?? 0
    setEditWidth(editWidthAtLeastBody(measuredWidth))
    setDraft(body)
    setEditing(true)
  }

  const cancelEdit = (): void => {
    setEditing(false)
    setDraft('')
  }

  useEffect(() => {
    if (!editing) return
    const onPointerDown = (event: PointerEvent): void => {
      if (!editContainerRef.current?.contains(event.target as Node)) cancelEdit()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [editing])

  const confirmEdit = async (): Promise<void> => {
    const editText = editChipRef.current?.getText() ?? draft
    const trimmed = editText.trim()
    if (!trimmed) {
      msg.error(t(locale, 'chat.editEmpty'), UPLOAD_TOAST_DURATION_S)
      editChipRef.current?.focus()
      return
    }
    // Read-only KB pass-through: the composer owns no KB (@) selector any more,
    // so editing the body must not drop this message's persisted @KB record.
    // Ids are read from the message itself — nothing new is produced here.
    const kbIds: string[] = []
    for (const kb of message.knowledgeBases ?? []) {
      if (kb?.id && !kbIds.includes(kb.id)) kbIds.push(kb.id)
    }
    for (const seg of message.kbSegments ?? []) {
      const s = seg as { t?: string; id?: string }
      if ((s.t === 'ref' || s.t === 'kb') && s.id && !kbIds.includes(s.id)) kbIds.push(s.id)
    }
    // Inline segments carry the PRE-EDIT body text (UserRefSegments wins over
    // `content` when present), so they may only be carried through when the body
    // did not change — otherwise the bubble would keep showing the old text.
    const kbSegments = trimmed === body.trim() ? message.kbSegments : undefined
    try {
      await onEditSave?.(message.id, trimmed, kbIds, kbSegments, message.knowledgeBases)
    } catch {
      msg.error(t(locale, 'chat.err.E_SESSION_RUNNING'), UPLOAD_TOAST_DURATION_S)
      cancelEdit()
      return
    }
    setEditing(false)
    setDraft('')
  }

  const copyContent = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(body)
      msg.success(t(locale, 'chat.copied'))
    } catch {
      // clipboard unavailable — stay silent
    }
  }

  const active = store.sessions.find((s) => s.id === store.activeSessionId) ?? null
  // Finished: terminal stamps durationMs. No runId = not a stream bubble.
  // thinkingCollapsed must NOT count — collapsing mid-stream must keep the bubble live.
  const finished =
    message.durationMs != null || !message.runId
  const candidate =
    isAssistant && !finished && isNewestAssistant(active, message.id)

  // Sticky live latch — busy sync can flicker running=false mid-stream and dump full text.
  // Remount (session switch) starts latch false → history shows full immediately.
  const liveLatchRef = useRef(false)
  if (finished) liveLatchRef.current = false
  else if (candidate && active?.running) liveLatchRef.current = true
  const liveStream = candidate && (liveLatchRef.current || !!active?.running)

  // Stored flag wins even while live — collapse must work mid-stream.
  // New live message with thinkingCollapsed undefined stays open.
  const thinkingCollapsed = message.thinkingCollapsed === true

  // Live ticking for elapsed time while streaming
  const thinkingStreaming = liveStream && !hasContent
  const [liveElapsedMs, setLiveElapsedMs] = useState(0)

  useEffect(() => {
    if (!thinkingStreaming || !hasThinking) {
      setLiveElapsedMs(0)
      return
    }
    const startTs = message.thinkingStartedAt ?? message.createdAt
    const interval = setInterval(() => {
      setLiveElapsedMs(Date.now() - startTs)
    }, 1000)
    return () => clearInterval(interval)
  }, [thinkingStreaming, hasThinking, message.thinkingStartedAt, message.createdAt])


  const targetSessionId = sessionId ?? store.activeSessionId
  const toggleThinking = (): void => {
    if (!targetSessionId) return
    dispatch({
      type: 'message/update',
      sessionId: targetSessionId,
      messageId: message.id,
      thinkingCollapsed: !thinkingCollapsed
    })
  }

  const handleUserReaction = (emoji: string): void => {
    if (!targetSessionId) return
    const next = applyReactionChange(message.reactions, 'user', emoji, Date.now(), { toggle: true })
    const uiPatch = buildReactionUiPatch(next, 'user')
    const nextEmoji = next?.user?.emoji ?? ''
    dispatch({
      type: 'message/update',
      sessionId: targetSessionId,
      messageId: message.id,
      reactions: next ?? null,
      reactionsPatch: uiPatch,
      silent: true,
    })
    try {
      const request = window.api.agentReactToMessage?.({
        sessionId: targetSessionId,
        messageId: message.id,
        ...(message.entryId ? { entryId: message.entryId } : {}),
        emoji: nextEmoji,
        messagePreview: body.slice(0, 300),
        alreadyPersisted: true,
        ...(active?.modelOverride ? { modelOverride: active.modelOverride } : {}),
        ...(active?.permissionMode && typeof active.permissionMode === 'object'
          ? { permissionMode: active.permissionMode }
          : {}),
        ...(active?.botId ? { botId: active.botId } : {}),
      })
      if (request && typeof request.catch === 'function') {
        void request.catch(() => {
          /* UI reaction state is already applied; a failed agent turn is silent */
        })
      }
    } catch {
      /* never let the IPC bridge break the bubble */
    }
  }

  // Cleanup active reader only on unmount (useAgentBridge clears it after turn finalization)
  useEffect(() => () => {
    clearThinkingActiveReader(message.id)
  }, [message.id])

  if (isUser || isAssistant) {
    const name = isUser
      ? t(locale, 'chat.name.user')
      : t(locale, 'chat.name.assistant')

    const kbNames = new Map((message.knowledgeBases ?? []).map((kb) => [kb.id, kb.name]))
    const kbSegments = message.kbSegments
    // Tail annotation row is the single obvious marker for everything a plugin
    // attached to this message (the host composer's @-KB selection is the first
    // producer; legacy rows fall back to their knowledgeBases field).
    const annotationMentions = annotationItems(message)
    const knowledgeRefIds = knowledgeAnnotationIds(annotationMentions)
    const bodyBlock =
      hasContent ? (
        isUser ? (
          kbSegments && kbSegments.length > 0 ? (
            <UserRefSegments
              segments={kbSegments}
              names={kbNames}
              className={roleClass(message.role)}
              hiddenRefIds={knowledgeRefIds}
            />
          ) : (
            <div className={roleClass(message.role)}>
              <MdSafe text={body} />
            </div>
          )
        ) : (
          <AssistantAnswer text={body} animate={false} />
        )
      ) : null

    const thinkingBlock =
      isAssistant && hasThinking && !suppressOwnThinking ? (
        <div
          className={`ft-assistant-thinking${thinkingCollapsed ? ' ft-assistant-thinking-collapsed' : ''}`}
        >
          <button
            className="ft-assistant-thinking-toggle"
            onClick={toggleThinking}
            aria-expanded={!thinkingCollapsed}
            aria-label={
              thinkingCollapsed
                ? t(locale, 'chat.thinking.expand')
                : t(locale, 'chat.thinking.collapse')
            }
            title={
              thinkingCollapsed
                ? t(locale, 'chat.thinking.expand')
                : t(locale, 'chat.thinking.collapse')
            }
          >
            {thinkingStreaming && <span className="ft-thinking-live-dot" aria-hidden="true" />}
            <span className="ft-assistant-thinking-chevron">
              {thinkingCollapsed ? '▸' : '▾'}
            </span>
            <span>
              {thinkingStreaming ? (
                t(locale, 'chat.thinking.active', { duration: formatThinkingDurationSeconds(liveElapsedMs) })
              ) : message.thinkingDurationMs != null ? (
                t(locale, 'chat.thinking.done', { duration: formatThinkingDurationSeconds(message.thinkingDurationMs) })
              ) : (
                t(locale, 'chat.thinking.label')
              )}
            </span>
          </button>
          <ThinkingScroll text={thinkingRaw} animate={false} collapsed={thinkingCollapsed} streaming={liveStream && !hasContent} locale={locale} onUserDetachedChange={(d) => setThinkingActiveReader(message.id, d)} />
        </div>
      ) : null

    // U5 — the bottom duration badge must never contradict the rail above it.
    // `processRail` already shows the turn/stage duration, so a `4.0s` (the final
    // text-streaming tail) or a `0.0s` (14ms cached reply) directly beneath the
    // answer is wrong. Plain assistant replies without a rail also suppress
    // sub-50ms values, which render as a meaningless `0.0s`.
    const metaBlock =
      isAssistant && message.durationMs != null && !processRail && message.durationMs >= 50 ? (
        <div className="ft-bubble-meta">{formatDuration(message.durationMs)}</div>
      ) : null

    if (isAssistant) {
      return (
        <div
          className="ft-bubble-wrap ft-bubble-wrap-assistant"
          data-message-id={message.id}
          {...(message.entryId ? { 'data-entry-id': message.entryId } : {})}
          onMouseEnter={() => setHovered(true)}
          onMouseLeave={() => setHovered(false)}
        >
          <div className="ft-assistant-row">
            <div className="ft-assistant-col">
              {/* Assistant logo and name hidden per issue #281 user confirmation. */}
              {processRail}
              {thinkingBlock}
              {nestedTools && nestedTools.length > 0 && (
                <div className="ft-nested-tools">
                  {nestedTools.map((tm) => (
                    <ToolCallRow key={tm.id} message={tm} resolveBotName={resolveBotName} />
                  ))}
                </div>
              )}
              {a2aTraces && a2aTraces.length > 0 && (
                <A2aTraceRow
                  traces={a2aTraces}
                  locale={locale}
                  bots={bots}
                  botName={resolveBotName}
                />
              )}
              {bodyBlock}
              <AnnotationMentionRow items={annotationMentions} />
              <ReactionBadges
                reactions={message.reactions}
                locale={locale}
                onToggleUserReaction={handleUserReaction}
              />
              {metaBlock}
              {/* Horizontal cap: one line of pack actions per message. */}
              <div className="ft-slot-scroll-x" style={{ marginTop: 4, gap: 4 }}>
                <HostSlotOutlet name="conversation.chat.assistant-actions" owner={{ isLast: isLastAssistant, sessionId }} />
                <div
                  ref={actionsRef}
                  className="ft-bubble-actions"
                  style={{
                    opacity: hovered || focused || reactionPickerOpen ? 1 : 0,
                    pointerEvents: hovered || focused || reactionPickerOpen ? 'auto' : 'none',
                    transition: 'opacity 0.12s ease',
                  }}
                >
                  <button
                    type="button"
                    className="ft-bubble-action"
                    onClick={() => void copyContent()}
                    onFocus={onActionFocus}
                    onBlur={onActionBlur}
                    title={t(locale, 'chat.copy')}
                    aria-label={t(locale, 'chat.copy')}
                  >
                    <CopyOutlined />
                  </button>
                  {hasContent && (
                    <ReactionPickerButton
                      activeEmoji={message.reactions?.user?.emoji}
                      locale={locale}
                      onSelect={handleUserReaction}
                      onOpenChange={setReactionPickerOpen}
                      onFocus={onActionFocus}
                      onBlur={onActionBlur}
                    />
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      )
    }

    return (
      <div
        className={`ft-bubble-wrap ft-bubble-wrap-user ft-bubble-group${message.steering ? ' ft-bubble-wrap-steering' : ''}`}
        data-message-id={message.id}
        {...(message.entryId ? { 'data-entry-id': message.entryId } : {})}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
      >
        {(() => {
          const atts = message.attachments ?? []
          const sess = store.sessions.find((s) => s.id === store.activeSessionId)
          const attachPlan = buildAttachmentPlan(atts, sess?.artifacts)
          const attachmentsOnly = shouldRenderAttachmentsOnly(message.role, hasContent, atts.length)
          const openCard = (artifactId: string): void => {
            const sid = store.activeSessionId
            if (sid) dispatch({ type: 'ui/selectArtifact', sessionId: sid, artifactId })
          }
          const label = t(locale, 'attachment.label')
          if (attachmentsOnly) {
            return (
              <>
                <AttachmentPlanGroup plan={attachPlan} label={label} onOpenCard={openCard} />
                <ReactionBadges reactions={message.reactions} locale={locale} />
              </>
            )
          }
          return (
            <>
              <div className="ft-bubble-name">{name}</div>
              {editing ? (
                <div ref={editContainerRef} className="ft-bubble-edit" style={editWidth ? { width: editWidth } : undefined}>
                  <RefChipInput
                    ref={editChipRef}
                    initialText={body}
                    placeholder={body}
                    onSubmitKey={() => void confirmEdit()}
                    onEscapeKey={() => cancelEdit()}
                  />
                  <div className="ft-bubble-edit-actions">
                    <Button size="small" type="primary" onClick={() => void confirmEdit()}>
                      {t(locale, 'chat.editAndRerun')}
                    </Button>
                  </div>
                  <AttachmentPlanGroup plan={attachPlan} label={label} onOpenCard={openCard} />
                </div>
              ) : (
                <>
                  {bodyBlock}
                  <AttachmentPlanGroup plan={attachPlan} label={label} onOpenCard={openCard} />
            <AnnotationMentionRow items={annotationMentions} />
            <ReactionBadges reactions={message.reactions} locale={locale} />
            <div
              ref={actionsRef}
              className="ft-bubble-actions"
              style={{
                opacity: hovered || focused ? 1 : 0,
                pointerEvents: hovered || focused ? 'auto' : 'none',
                transition: 'opacity 0.12s ease',
              }}
            >
              <button
                type="button"
                className="ft-bubble-action"
                onClick={() => void copyContent()}
                onFocus={onActionFocus}
                onBlur={onActionBlur}
                title={t(locale, 'chat.copy')}
                aria-label={t(locale, 'chat.copy')}
              >
                <CopyOutlined />
              </button>
              {canEdit && (
                <button
                  type="button"
                  className="ft-bubble-action"
                  onClick={startEdit}
                  onFocus={onActionFocus}
                  onBlur={onActionBlur}
                  title={t(locale, 'chat.edit')}
                  aria-label={t(locale, 'chat.edit')}
                >
                  <EditOutlined />
                </button>
              )}
            </div>
                </>
              )}
            </>
          )
        })()}
      </div>
    )
  }

  // A transient failure is the row the user is staring at when the run dies, so
  // that is where the retry belongs — no separate banner component. Only a
  // role:'system' row can carry it, and only when the caller supplied a target
  // (see MessageList: it withholds one while running or when the session has no
  // user message left to resend).
  //
  // The button sits inside the shared .ft-bubble-actions row so it lines up with
  // the copy / edit affordances, but deliberately does NOT carry .ft-bubble-action:
  // that class is the 28x28 icon-only box the copy pencil uses, and it would
  // squeeze a word label to nothing. A plain small antd Button keeps its own
  // padding.
  if (message.role === 'system' && retry) {
    return (
      <div className={roleClass(message.role)}>
        {message.content}
        <div className="ft-bubble-actions" style={{ marginTop: 6 }}>
          {/* .ft-bubble-system is italic 12px muted; a control inside it must not
              inherit that, or the label reads as part of the failure sentence. */}
          <Button size="small" style={{ fontStyle: 'normal' }} onClick={() => retry.onRetry()}>
            {retry.label}
          </Button>
        </div>
      </div>
    )
  }

  // FatiaoAI ran out of calling credit: the row that reports it is also the
  // shortest path to fixing it. Same layout as the retry row above (a small antd
  // Button inside .ft-bubble-actions, with the italic sentence left untouched) so
  // the two terminal-failure rows read as one family. The caller withholds this
  // action for every non-FatiaoAI provider.
  if (message.role === 'system' && topupAction) {
    return (
      <div className={roleClass(message.role)}>
        {message.content}
        <div className="ft-bubble-actions" style={{ marginTop: 6 }}>
          <Button
            size="small"
            type="primary"
            data-ft-chat-fatiao-topup="1"
            style={{ fontStyle: 'normal' }}
            onClick={() => topupAction.onTopup()}
          >
            {topupAction.label}
          </Button>
        </div>
      </div>
    )
  }

  return <div className={roleClass(message.role)}>{message.content}</div>
}

export default memo(MessageBubble)
