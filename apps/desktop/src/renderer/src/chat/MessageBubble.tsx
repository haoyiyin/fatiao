import type { Message } from '../types/session'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'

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

export default function MessageBubble({ message }: { message: Message }): JSX.Element {
  const { settings } = useSettings()
  const { locale } = settings
  const isUser = message.role === 'user'
  const isAssistant = message.role === 'assistant'

  if (isUser || isAssistant) {
    const name = isUser
      ? t(locale, 'chat.name.user')
      : t(locale, 'chat.name.assistant')
    return (
      <div className={`ft-bubble-wrap${isUser ? ' ft-bubble-wrap-user' : ' ft-bubble-wrap-assistant'}`}>
        <div className="ft-bubble-name">{name}</div>
        <div className={roleClass(message.role)}>{message.content}</div>
      </div>
    )
  }

  return <div className={roleClass(message.role)}>{message.content}</div>
}
