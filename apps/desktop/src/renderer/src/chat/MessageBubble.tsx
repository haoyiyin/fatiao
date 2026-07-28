import type { Message } from '../types/session'

const baseBubble: React.CSSProperties = {
  maxWidth: '80%',
  padding: '8px 12px',
  borderRadius: 8,
  marginBottom: 8,
  wordBreak: 'break-word',
  lineHeight: 1.5
}

const userBubble: React.CSSProperties = {
  ...baseBubble,
  alignSelf: 'flex-end',
  background: '#1677ff',
  color: '#fff'
}

const assistantBubble: React.CSSProperties = {
  ...baseBubble,
  alignSelf: 'flex-start',
  background: '#f0f0f0',
  color: '#333'
}

const systemBubble: React.CSSProperties = {
  ...baseBubble,
  alignSelf: 'flex-start',
  background: '#fff',
  color: '#999',
  fontStyle: 'italic',
  fontSize: 12,
  padding: '4px 12px'
}

const toolBubble: React.CSSProperties = {
  ...baseBubble,
  alignSelf: 'flex-start',
  background: '#fafafa',
  color: '#555',
  fontFamily: 'monospace',
  fontSize: 12,
  border: '1px solid #eee'
}

function roleStyle(role: Message['role']): React.CSSProperties {
  switch (role) {
    case 'user': return userBubble
    case 'assistant': return assistantBubble
    case 'system': return systemBubble
    case 'tool-call':
    case 'tool-result': return toolBubble
  }
}

export default function MessageBubble({ message }: { message: Message }): JSX.Element {
  return <div style={roleStyle(message.role)}>{message.content}</div>
}
