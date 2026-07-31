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

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [active?.messages.length])

  if (!active || active.messages.length === 0) {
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
  // Tool outcomes still land in right-panel artifacts via useAgentBridge.
  const visible = active.messages.filter(
    (m) => m.role === 'user' || m.role === 'assistant' || m.role === 'system',
  )

  return (
    <div className="ft-chat-messages">
      {visible.map((m) => (
        <MessageBubble key={m.id} message={m} />
      ))}
      <div ref={bottomRef} />
    </div>
  )
}
