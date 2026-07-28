import type { Message } from '../types/session'

function roleClass(role: Message['role']): string {
  const base = 'ft-bubble'
  switch (role) {
    case 'user': return `${base} ft-bubble-user`
    case 'assistant': return `${base} ft-bubble-assistant`
    case 'system': return `${base} ft-bubble-system`
    case 'tool-call':
    case 'tool-result': return `${base} ft-bubble-tool`
  }
}

export default function MessageBubble({ message }: { message: Message }): JSX.Element {
  return <div className={roleClass(message.role)}>{message.content}</div>
}
