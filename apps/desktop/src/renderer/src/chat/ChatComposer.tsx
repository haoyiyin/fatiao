import { useState, useCallback, useEffect, useRef, type KeyboardEvent } from 'react'
import { Input, Button, Space } from 'antd'
import { useSession } from '../state/SessionContext'

const { TextArea } = Input

interface ChatComposerProps {
  onSend: (text: string) => void
  disabled: boolean
}

export default function ChatComposer({ onSend, disabled: running }: ChatComposerProps): JSX.Element {
  const { store } = useSession()
  const [text, setText] = useState('')
  const textAreaRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    // focus composer when user switches to a session
    if (store.activeSessionId) {
      textAreaRef.current?.focus()
    }
  }, [store.activeSessionId])

  const noSession = !store.activeSessionId
  const sendDisabled = noSession || text.trim().length === 0 || running

  const send = useCallback(() => {
    const trimmed = text.trim()
    if (!trimmed || !store.activeSessionId) return
    onSend(trimmed)
    setText('')
  }, [text, store.activeSessionId, onSend])

  const onKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault()
        send()
      }
    },
    [send]
  )

  const placeholder = noSession
    ? '请先新建或选择会话'
    : running
      ? '执行中…'
      : '输入消息…'

  return (
    <Space.Compact style={{ padding: '8px 12px', borderTop: '1px solid #f0f0f0' }}>
      <TextArea
        ref={textAreaRef}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder={placeholder}
        autoSize={{ minRows: 1, maxRows: 6 }}
        disabled={noSession || running}
      />
      <Button type="primary" disabled={sendDisabled} onClick={send}>
        发送
      </Button>
    </Space.Compact>
  )
}
