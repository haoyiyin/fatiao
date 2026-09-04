import {
  Component,
  useEffect,
  useRef,
  useState,
  type ErrorInfo,
  type FocusEvent,
  type ReactNode
} from 'react'
import { App, Button } from 'antd'
import { CopyOutlined, EditOutlined, PaperClipOutlined } from '@ant-design/icons'
import type { Message, Session, KBTextSegment, RefSegment } from '../types/session'
import { useSettings } from '../state/SettingsContext'
import { useSession } from '../state/SessionContext'
import { t } from '../i18n/i18n'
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
}: {
  segments: RefSegment[]
  names: Map<string, string>
  className: string
}): JSX.Element {
  return (
    <div className={className}>
      {segments.map((seg, i) => {
        // Normalize legacy persisted `kb` segments to the generic `ref` shape.
        const s = seg as { t: string; id?: string; v?: string }
        if (s.t === 'ref' || s.t === 'kb') {
          const id = s.id ?? ''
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
}

export default function MessageBubble({ message, onEditSave, canEdit, isLastAssistant, sessionId, nestedTools, showAvatar = true }: MessageBubbleProps): JSX.Element {
  const { settings } = useSettings()
  const { store, dispatch } = useSession()
  const { message: msg } = App.useApp()
  const { locale } = settings
  const isUser = message.role === 'user'
  const isAssistant = message.role === 'assistant'
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [editingKbIds, setEditingKbIds] = useState<string[]>([])
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const actionsRef = useRef<HTMLDivElement>(null)
  const editChipRef = useRef<RefChipInputHandle>(null)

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

  const startEdit = (): void => {
    setDraft(body)
    setEditingKbIds((message.knowledgeBases ?? []).map((kb) => kb.id))
    setEditing(true)
  }

  const cancelEdit = (): void => {
    setEditing(false)
    setDraft('')
    setEditingKbIds([])
  }

  const confirmEdit = async (): Promise<void> => {
    const editText = editChipRef.current?.getText() ?? draft
    const trimmed = editText.trim()
    if (!trimmed) {
      msg.error(t(locale, 'chat.editEmpty'))
      return
    }
    const kbIds = editChipRef.current?.getKbIds() ?? editingKbIds
    const kbSegments = editChipRef.current?.getSegments()
    const names = new Map((message.knowledgeBases ?? []).map((kb) => [kb.id, kb.name]))
    const knowledgeBases = kbIds.map((id) => ({ id, name: names.get(id) ?? id }))
    try {
      await onEditSave?.(message.id, trimmed, kbIds, kbSegments, knowledgeBases)
    } catch {
      msg.error(t(locale, 'chat.err.E_SESSION_RUNNING'))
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
    const bodyBlock =
      hasContent ? (
        isUser ? (
          kbSegments && kbSegments.length > 0 ? (
            <UserRefSegments segments={kbSegments} names={kbNames} className={roleClass(message.role)} />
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
              {thinkingBlock}
              {nestedTools && nestedTools.length > 0 && (
                <div className="ft-nested-tools">
                  {nestedTools.map((tm) => (
                    <ToolCallRow key={tm.id} message={tm} />
                  ))}
                </div>
              )}
              {bodyBlock}
              {metaBlock}
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4 }}>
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
        <div className="ft-bubble-name">{name}</div>
        {editing ? (
          <div className="ft-bubble-edit">
            <RefChipInput
              ref={editChipRef}
              initialText={body}
              initialSegments={message.kbSegments}
              kbIds={editingKbIds}
              kbOptions={message.knowledgeBases ?? []}
              placeholder={body}
              onSubmitKey={() => void confirmEdit()}
              onEscapeKey={cancelEdit}
              onKbIdsChange={setEditingKbIds}
            />
            <div className="ft-bubble-edit-actions">
              <Button size="small" type="primary" onClick={() => void confirmEdit()}>
                {t(locale, 'chat.editAndRerun')}
              </Button>
            </div>
            {message.attachments?.length ? (
              <div className="ft-attachment-card-group" aria-label={t(locale, 'attachment.label')}>
                {message.attachments.map((a) => {
                  const canPreview = !!a.artifactId
                  return (
                    <div
                      key={a.id}
                      className={`ft-attachment-card${canPreview ? ' ft-attachment-card-clickable' : ''}`}
                      role={canPreview ? 'button' : undefined}
                      tabIndex={canPreview ? 0 : undefined}
                      title={canPreview ? `${a.name} — ${t(locale, 'attachment.openPreview')}` : a.name}
                      aria-label={canPreview ? `${a.name} — ${t(locale, 'attachment.openPreview')}` : a.name}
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
                    >
                      <PaperClipOutlined />
                      <span className="ft-attachment-name" title={a.name}>
                        {a.name}
                      </span>
                      <span className="ft-attachment-size">{formatBytes(a.size)}</span>
                    </div>
                  )
                })}
              </div>
            ) : null}
          </div>
        ) : (
          <>
            {bodyBlock}
            {!kbSegments?.length && message.knowledgeBases?.length ? (
              <div className="ft-bubble-ref-chips" aria-label={t(locale, 'composer.kbLabel')}>
                {message.knowledgeBases.map((kb) => (
                  <span key={kb.id} className="ft-composer-ref-chip">
                    {kb.name}
                  </span>
                ))}
              </div>
            ) : null}
            {message.attachments?.length ? (
              <div className="ft-attachment-card-group" aria-label={t(locale, 'attachment.label')}>
                {message.attachments.map((a) => {
                  const canPreview = !!a.artifactId
                  return (
                    <div
                      key={a.id}
                      className={`ft-attachment-card${canPreview ? ' ft-attachment-card-clickable' : ''}`}
                      role={canPreview ? 'button' : undefined}
                      tabIndex={canPreview ? 0 : undefined}
                      title={canPreview ? `${a.name} — ${t(locale, 'attachment.openPreview')}` : a.name}
                      aria-label={canPreview ? `${a.name} — ${t(locale, 'attachment.openPreview')}` : a.name}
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
                    >
                      <PaperClipOutlined />
                      <span className="ft-attachment-name" title={a.name}>
                        {a.name}
                      </span>
                      <span className="ft-attachment-size">{formatBytes(a.size)}</span>
                    </div>
                  )
                })}
              </div>
            ) : null}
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
      </div>
    )
  }

  return <div className={roleClass(message.role)}>{message.content}</div>
}
