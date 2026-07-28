import { useEffect, useRef } from 'react'
import { useSession } from '../state/SessionContext'
import MessageBubble from './MessageBubble'

const listStyle: React.CSSProperties = {
  flex: 1,
  overflowY: 'auto',
  padding: '12px',
  display: 'flex',
  flexDirection: 'column'
}

const hintStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  height: '100%',
  color: '#999',
  fontSize: 14
}

export default function MessageList(): JSX.Element {
  const { store } = useSession()
  const active = store.sessions.find((s) => s.id === store.activeSessionId) ?? null
  const bottomRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [active?.messages.length])

  if (!store.activeSessionId) {
    return (
      <div style={listStyle}>
        <div style={hintStyle}>请选择或新建会话开始对话</div>
      </div>
    )
  }

  if (!active || active.messages.length === 0) {
    return (
      <div style={listStyle}>
        <div style={hintStyle}>输入任务开始对话</div>
      </div>
    )
  }

  return (
    <div style={listStyle}>
      {active.messages.map((m) => (
        <MessageBubble key={m.id} message={m} />
      ))}
      <div ref={bottomRef} />
    </div>
  )
}
