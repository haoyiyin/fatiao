import { useEffect, useRef } from 'react'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import MessageBubble from './MessageBubble'

export default function MessageList(): JSX.Element {
  const { store } = useSession()
  const { settings } = useSettings()
  const { locale } = settings
  const active = store.sessions.find((s) => s.id === store.activeSessionId) ?? null
  const bottomRef = useRef<HTMLDivElement>(null)

  // Ephemeral pending indicator: show spinner when agent is running
  // and no assistant reply has appeared after the last user message.
  const visible = active
    ? active.messages.filter(
        (m) => m.role === 'user' || m.role === 'assistant' || m.role === 'system',
      )
    : []
  const showPending = ((): boolean => {
    if (!active?.running) return false
    if (visible.length === 0) return true
    // find last user message index
    let lastUserIdx = -1
    for (let i = visible.length - 1; i >= 0; i--) {
      if (visible[i].role === 'user') {
        lastUserIdx = i
        break
      }
    }
    if (lastUserIdx === -1) {
      // no user message yet — show if no assistant anywhere
      return !visible.some((m) => m.role === 'assistant')
    }
    return !visible.slice(lastUserIdx + 1).some((m) => m.role === 'assistant')
  })()

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [active?.messages.length, active?.running])

  // No active session → hero.  No messages + not running → hero.
  // But if running with no messages yet → show pending spinner (below).
  if (!active || (active.messages.length === 0 && !active.running)) {
    return (
      <div className="ft-chat-messages">
        <div className="ft-hero">
          <h2 className="ft-hero-title">{t(locale, 'hero.emptyTask.title')}</h2>
          <p className="ft-hero-sub">{t(locale, 'hero.emptyTask.sub')}</p>
        </div>
      </div>
    )
  }

  // Hide internal tool-call / tool-result; chat shows user + AI + system only.
  // Desktop tools run via workflow runner → workflow log; chat shows no tool bubbles.

  return (
    <div className="ft-chat-messages">
      {visible.map((m) => (
        <MessageBubble key={m.id} message={m} />
      ))}
      {showPending && (
        <div
          className="ft-bubble-wrap ft-bubble-wrap-assistant"
          aria-live="polite"
          aria-label={t(locale, 'chat.pending')}
        >
          <div className="ft-bubble-name">{t(locale, 'chat.name.assistant')}</div>
          <div className="ft-bubble ft-bubble-assistant ft-bubble-pending">
            <span className="ft-run-spinner" aria-hidden />
          </div>
        </div>
      )}
      <div ref={bottomRef} />
    </div>
  )
}
