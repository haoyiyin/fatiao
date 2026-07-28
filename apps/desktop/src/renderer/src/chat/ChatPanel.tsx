import { Tag, Button } from 'antd'
import MessageList from './MessageList'
import ChatComposer from './ChatComposer'
import { useAgentBridge } from '../hooks/useAgentBridge'

const headerStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  padding: '4px 12px',
  borderBottom: '1px solid #f0f0f0',
  minHeight: 32
}

const panelStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  height: '100%'
}

export default function ChatPanel(): JSX.Element {
  const { onSend, onStop, running } = useAgentBridge()

  return (
    <div style={panelStyle}>
      <div style={headerStyle}>
        <div>
          {running && <Tag color="processing">运行中</Tag>}
        </div>
        <div>
          {running && (
            <Button size="small" danger onClick={onStop}>
              停止
            </Button>
          )}
        </div>
      </div>
      <MessageList />
      <ChatComposer onSend={onSend} disabled={running} />
    </div>
  )
}
