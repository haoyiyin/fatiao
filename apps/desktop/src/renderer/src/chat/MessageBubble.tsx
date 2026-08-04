import { Component, type ErrorInfo, type ReactNode } from 'react'
import type { Message } from '../types/session'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import { Markdown } from './Markdown'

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

/** Keep chat usable if react-markdown throws on odd input. */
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

export default function MessageBubble({ message }: { message: Message }): JSX.Element {
  const { settings } = useSettings()
  const { locale } = settings
  const isUser = message.role === 'user'
  const isAssistant = message.role === 'assistant'

  if (isUser || isAssistant) {
    const name = isUser
      ? t(locale, 'chat.name.user')
      : t(locale, 'chat.name.assistant')
    const body = typeof message.content === 'string' ? message.content : String(message.content ?? '')
    return (
      <div className={`ft-bubble-wrap${isUser ? ' ft-bubble-wrap-user' : ' ft-bubble-wrap-assistant'}`}>
        <div className="ft-bubble-name">{name}</div>
        <div className={roleClass(message.role)}>
          <MdSafe text={body} />
        </div>
        {isAssistant && message.durationMs != null && (
          <div className="ft-bubble-meta">{formatDuration(message.durationMs)}</div>
        )}
      </div>
    )
  }

  return <div className={roleClass(message.role)}>{message.content}</div>
}
