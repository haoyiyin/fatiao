import { useEffect, useRef } from 'react'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import MessageBubble from './MessageBubble'
import logo from '../assets/logo.png'

export default function MessageList(): JSX.Element {
  const { store } = useSession()
  const { settings } = useSettings()
  const { locale } = settings
  const active = store.sessions.find((s) => s.id === store.activeSessionId) ?? null
  const listRef = useRef<HTMLDivElement>(null)

  const visible = active
    ? active.messages.filter(
        (m) => m.role === 'user' || m.role === 'assistant' || m.role === 'system',
      )
    : []

  // Ephemeral pending: agent running and no assistant reply after last user message.
  const showPending = ((): boolean => {
    if (!active?.running) return false
    if (visible.length === 0) return true
    let lastUserIdx = -1
    for (let i = visible.length - 1; i >= 0; i--) {
      if (visible[i].role === 'user') {
        lastUserIdx = i
        break
      }
    }
    if (lastUserIdx === -1) {
      return !visible.some((m) => m.role === 'assistant')
    }
    return !visible.slice(lastUserIdx + 1).some((m) => m.role === 'assistant')
  })()

  const lastContentLen = visible[visible.length - 1]?.content?.length ?? 0

  // Pin bottom after send / status height change / stream. Use container scrollTop
  // (not scrollIntoView) so layout shrink from composer status does not clip half a bubble.
  useEffect(() => {
    const el = listRef.current
    if (!el) return
    let cancelled = false
    const pin = () => {
      if (cancelled || !listRef.current) return
      listRef.current.scrollTop = listRef.current.scrollHeight
    }
    pin()
    const id = window.requestAnimationFrame(() => {
      pin()
      window.requestAnimationFrame(pin)
    })
    const t = window.setTimeout(pin, 80)
    return () => {
      cancelled = true
      window.cancelAnimationFrame(id)
      window.clearTimeout(t)
    }
  }, [active?.messages.length, active?.running, showPending, lastContentLen])

  // No active session → hero.  No messages + not running → hero.
  if (!active || (active.messages.length === 0 && !active.running)) {
    return (
      <div className="ft-chat-messages" ref={listRef}>
        <div className="ft-hero">
          <h2 className="ft-hero-title">{t(locale, 'hero.emptyTask.title')}</h2>
          <p className="ft-hero-sub">{t(locale, 'hero.emptyTask.sub')}</p>
        </div>
      </div>
    )
  }

  return (
    <div className="ft-chat-messages" ref={listRef}>
      {visible.map((m) => (
        <MessageBubble key={m.id} message={m} />
      ))}
      {showPending && (
        <div
          className="ft-bubble-wrap ft-bubble-wrap-assistant"
          aria-live="polite"
          aria-label={t(locale, 'chat.pending')}
        >
          <div className="ft-assistant-row">
            <img
              src={logo}
              alt=""
              className="ft-assistant-avatar"
              width={28}
              height={28}
              draggable={false}
            />
            <div className="ft-assistant-col">
              <div className="ft-bubble-name">{t(locale, 'chat.name.assistant')}</div>
              <div className="ft-bubble-pending">
                <span className="ft-run-spinner" aria-hidden />
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
