import { Button } from 'antd'
import { PartitionOutlined } from '@ant-design/icons'
import NewTaskPage from './NewTaskPage'
import MessageList from './MessageList'
import ChatComposer from './ChatComposer'
import TodoPanel from './TodoPanel'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import type { ModelOverride } from '../types/session'
import type { TodoSnapshot } from './TodoPanel'

interface ChatPanelProps {
  onSend: (text: string, opts?: { modelOverride?: ModelOverride | null }) => void
  onStop: () => void
  running: boolean
  showResults?: boolean
  onShowResults?: () => void
  todoSnapshot?: TodoSnapshot | null
}

export default function ChatPanel({ onSend, onStop, running, showResults, onShowResults, todoSnapshot }: ChatPanelProps): JSX.Element {
  const { store } = useSession()
  const { settings } = useSettings()
  const { locale } = settings

  if (!store.activeSessionId) {
    return (
      <div className="ft-chat">
        <NewTaskPage onSubmit={onSend} disabled={running} />
      </div>
    )
  }

  return (
    <div className="ft-chat">
      <div className="ft-chat-header">
        <div />
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          {showResults && onShowResults && (
            <Button
              size="small"
              icon={<PartitionOutlined />}
              onClick={onShowResults}
              title={t(locale, 'output.showResults')}
              aria-label={t(locale, 'output.showResults')}
            />
          )}
        </div>
      </div>
      <MessageList />
      <TodoPanel snapshot={todoSnapshot ?? null} sessionId={store.activeSessionId} />
      <ChatComposer onSend={onSend} onStop={onStop} disabled={running} />
    </div>
  )
}
