import {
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
import { CopyOutlined, EditOutlined, PaperClipOutlined } from '@ant-design/icons'
import ArtifactChatCard from './ArtifactChatCard'
import type { Artifact, Message, Session, KBTextSegment, RefSegment } from '../types/session'
import { buildAttachmentPlan, shouldRenderAttachmentsOnly, type AttachmentPlanItem } from './attachmentCards'
import { annotationItems, knowledgeAnnotationIds, type AnnotationMentionItem } from './messageAnnotations'
import { evidenceTarget, isProactiveMessage, proactiveMeta } from './proactiveMessage'
import { useSettings } from '../state/SettingsContext'
import { useSession } from '../state/SessionContext'
import { t } from '../i18n/i18n'
import { UPLOAD_TOAST_DURATION_S } from './toast'
import { Markdown } from './Markdown'
import RefChipInput, { type RefChipInputHandle } from './KbChipInput'
import logo from '../assets/logo.png'
import { HostSlotOutlet } from '../slots/SlotHost'
import { ToolCallRow } from './StreamRows'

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


/** Compact thinking pane: real-time text + stick bottom + edge fade. */
function ThinkingScroll({
  text,
  animate,
  collapsed
}: {
  text: string
  animate: boolean
  collapsed?: boolean
}): ReactNode {
  void animate
  const ref = useRef<HTMLDivElement>(null)
  const stickRef = useRef(true)
  const fadeRafRef = useRef(0)
  const [fadeTop, setFadeTop] = useState(false)
  const [fadeBottom, setFadeBottom] = useState(false)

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
      stickRef.current = scrollTop + clientHeight >= scrollHeight - 24
      scheduleFade()
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleFade) : null
    ro?.observe(el)
    const body = el.firstElementChild
    if (body) ro?.observe(body)
    applyFade()
    return () => {
      el.removeEventListener('scroll', onScroll)
      ro?.disconnect()
      if (fadeRafRef.current) window.cancelAnimationFrame(fadeRafRef.current)
    }
  }, [])

  useEffect(() => {
    if (collapsed) return
    const el = ref.current
    if (!el) return
    if (stickRef.current) el.scrollTop = el.scrollHeight
    scheduleFade()
  }, [text, collapsed])

  const cls =
    'ft-assistant-thinking-scroll' +
    (fadeTop ? ' ft-think-fade-top' : '') +
    (fadeBottom ? ' ft-think-fade-bottom' : '')

  return (
    <div ref={ref} className={cls} style={collapsed ? { display: 'none' } : undefined}>
      <div className="ft-assistant-thinking-body">{text}</div>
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

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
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
            onOpen={() => onOpenCard(item.artifact.id)}
          />
        ) : (
          <div key={item.attachment.id} className="ft-attachment-card">
            <PaperClipOutlined />
            <span className="ft-attachment-name" title={item.attachment.name}>
              {item.attachment.name}
            </span>
            <span className="ft-attachment-size">{formatBytes(item.attachment.size)}</span>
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

/**
 * #165 主动消息卡片：气泡上方的 `t(locale,'proactive.cardLabel')` 小标签 + 可点证据。
 *
 * 只在 `message.proactive === true` 时渲染（judge 判「值得打扰」的那条）。样式全部
 * 走现有变量（`--ft-accent` / `--ft-border` / `--ft-text-secondary` / `--ft-radius-*`），
 * 不新建 css；证据 kind 不能跳的（run / kb / plugin）渲染成纯文本标签，**不做假按钮**。
 */
function ProactiveCardHeader({ message }: { message: Message }): JSX.Element | null {
  const { settings } = useSettings()
  const { dispatch } = useSession()
  const { locale } = settings
  if (!isProactiveMessage(message)) return null
  const meta = proactiveMeta(message)
  const pill = {
    display: 'inline-block',
    padding: '0 6px',
    fontSize: 11,
    lineHeight: '18px',
    borderRadius: 'var(--ft-radius-sm, 4px)',
    border: '1px solid var(--ft-border-strong, rgba(127,127,127,0.35))',
    color: 'var(--ft-text-secondary)',
  } as const
  return (
    <div className="ft-proactive-card-header" style={{ marginBottom: 6, display: 'flex', flexDirection: 'column', gap: 4 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <span style={pill} data-testid="proactive-card-label">
          {t(locale, 'proactive.cardLabel')}
        </span>
        {meta.title ? (
          <span style={{ fontSize: 12, color: 'var(--ft-text-secondary)' }}>{meta.title}</span>
        ) : null}
      </div>
      {meta.evidence.length > 0 ? (
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', fontSize: 11 }}>
          {meta.evidence.map((e) => {
            const target = evidenceTarget(e)
            if (!target.clickable) {
              return (
                <span key={`${e.kind}:${e.id}`} style={{ ...pill, cursor: 'default' }}>
                  {e.label}
                </span>
              )
            }
            return (
              <button
                key={`${e.kind}:${e.id}`}
                type="button"
                className="ft-proactive-evidence"
                style={{ ...pill, cursor: 'pointer', background: 'transparent', font: 'inherit' }}
                onClick={() => {
                  if (target.action === 'open-session') {
                    dispatch({ type: 'session/select', sessionId: target.sessionId })
                    return
                  }
                  if (target.action === 'open-artifact') {
                    // 产物挂在**它自己的会话**上，不一定挂在主 chat：先问主进程要
                    // sessionId（与 AppShell#openArtifact 同一条路），拿到才切过去。
                    // 查不到就什么都不做 —— 不猜一个会话，免得把用户送到错的上下文。
                    void (async () => {
                      try {
                        const res = (await window.api.artifactGet({ id: target.artifactId })) as {
                          ok?: boolean
                          value?: { sessionId?: unknown }
                        } | null
                        const owner = res?.ok === true && typeof res.value?.sessionId === 'string' ? res.value.sessionId : ''
                        if (!owner) return
                        dispatch({ type: 'session/select', sessionId: owner })
                        dispatch({ type: 'ui/selectArtifact', sessionId: owner, artifactId: target.artifactId })
                      } catch (err) {
                        console.warn('[proactive] artifact evidence lookup failed', err)
                      }
                    })()
                  }
                }}
              >
                {e.label}
              </button>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}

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
  showAvatar?: boolean
  /**
   * Optional retry affordance for a terminal-failure system row: the label to
   * render and the callback that re-sends the last user message. MessageList
   * withholds it while a run is in flight (and when there is nothing to resend),
   * so the button can never submit a second goal into the same session.
   */
  retry?: { label: string; onRetry: () => void }
}

export function editWidthAtLeastBody(bodyWidth: number): number {
  return Math.max(320, bodyWidth)
}

export default function MessageBubble({ message, onEditSave, canEdit, isLastAssistant, sessionId, nestedTools, showAvatar = true, retry }: MessageBubbleProps): JSX.Element {
  const { settings } = useSettings()
  const { store, dispatch } = useSession()
  const { message: msg } = App.useApp()
  const { locale } = settings
  const isUser = message.role === 'user'
  const isAssistant = message.role === 'assistant'
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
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

  const toggleThinking = (): void => {
    if (!store.activeSessionId) return
    dispatch({
      type: 'message/update',
      sessionId: store.activeSessionId,
      messageId: message.id,
      thinkingCollapsed: !thinkingCollapsed
    })
  }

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
      isAssistant && hasThinking ? (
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
            <span className="ft-assistant-thinking-chevron">
              {thinkingCollapsed ? '▸' : '▾'}
            </span>
            <span>{t(locale, 'chat.thinking.label')}</span>
          </button>
          <ThinkingScroll text={thinkingRaw} animate={false} collapsed={thinkingCollapsed} />
        </div>
      ) : null

    const metaBlock =
      isAssistant && message.durationMs != null ? (
        <div className="ft-bubble-meta">{formatDuration(message.durationMs)}</div>
      ) : null

    if (isAssistant) {
      return (
        <div
          className="ft-bubble-wrap ft-bubble-wrap-assistant"
          onMouseEnter={() => setHovered(true)}
          onMouseLeave={() => setHovered(false)}
        >
          <div className="ft-assistant-row">
            {showAvatar && (
              <img
                src={logo}
                alt=""
                className="ft-assistant-avatar"
                width={28}
                height={28}
                draggable={false}
              />
            )}
            <div className="ft-assistant-col">
              {/* Grouped rows (same run / consecutive assistants) show neither avatar nor name. */}
              {showAvatar && <div className="ft-bubble-name">{name}</div>}
              {/* #165 主动消息：值得打扰的那一条，气泡上方带一张卡片头（标签 + 可点证据）。 */}
              <ProactiveCardHeader message={message} />
              {thinkingBlock}
              {nestedTools && nestedTools.length > 0 && (
                <div className="ft-nested-tools">
                  {nestedTools.map((tm) => (
                    <ToolCallRow key={tm.id} message={tm} />
                  ))}
                </div>
              )}
              {bodyBlock}
              <AnnotationMentionRow items={annotationMentions} />
              {metaBlock}
              {/* Horizontal cap: one line of pack actions per message. */}
              <div className="ft-slot-scroll-x" style={{ marginTop: 4, gap: 4 }}>
                <HostSlotOutlet name="conversation.chat.assistant-actions" owner={{ isLast: isLastAssistant, sessionId }} />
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
            return <AttachmentPlanGroup plan={attachPlan} label={label} onOpenCard={openCard} />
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

  return <div className={roleClass(message.role)}>{message.content}</div>
}
