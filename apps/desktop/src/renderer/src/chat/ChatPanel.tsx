import { Tag, Button } from 'antd'
import NewTaskPage from './NewTaskPage'
import MessageList from './MessageList'
import ChatComposer from './ChatComposer'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'

interface ChatPanelProps {
  onSend: (text: string) => void
  onStop: () => void
  running: boolean
  showResults?: boolean
  onShowResults?: () => void
}

export default function ChatPanel({ onSend, onStop, running, showResults, onShowResults }: ChatPanelProps): JSX.Element {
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
        <div>
          {running && <Tag color="processing">运行中</Tag>}
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          {showResults && onShowResults && (
            <Button size="small" onClick={onShowResults}>
              {t(locale, 'output.showResults')}
            </Button>
          )}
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
