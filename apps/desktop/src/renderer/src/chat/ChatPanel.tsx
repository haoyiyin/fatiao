import { Button } from 'antd'
import { MenuFoldOutlined } from '@ant-design/icons'
import NewTaskPage from './NewTaskPage'
import MessageList from './MessageList'
import ChatComposer from './ChatComposer'
import TodoPanel from './TodoPanel'
import SubagentPanel from './SubagentPanel'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import type { ModelOverride, QueuedMessage, Attachment, SessionPermissionMode, KBTextSegment } from '../types/session'
import type { TodoSnapshot } from './TodoPanel'
import type { SubagentSnapshot } from './SubagentPanel'
import AskUserCard, { type AskUserPrompt } from './AskUserModal'
import { PluginAskHost } from './AskUserModal'
import { HostSlotOutlet } from '../slots/SlotHost'

interface ChatPanelProps {
  onSend: (
    text: string,
    opts?: {
      modelOverride?: ModelOverride | null
      permissionMode?: SessionPermissionMode
      attachments?: Attachment[]
    },
  ) => void | boolean | Promise<void | boolean>
  onStop: () => void
  running: boolean
  showResults?: boolean
  onShowResults?: () => void
  todoSnapshot?: TodoSnapshot | null
  subagentSnapshot?: SubagentSnapshot | null
  /** Active-session queue (renderer-side). Phase C QueueStrip consumes these. */
  messageQueue?: QueuedMessage[]
  updateQueuedMessage?: (id: string, text: string) => boolean
  cancelQueuedMessage?: (id: string) => void
  askUserPrompt?: AskUserPrompt | null
  onAskUserAnswer?: (requestId: string, value: string | boolean | null) => void
  onEditSave?: (
  sessionId: string,
  messageId: string,
  content: string,
  kbIds?: string[],
  kbSegments?: KBTextSegment[],
  knowledgeBases?: { id: string; name: string }[],
) => void
}

export default function ChatPanel({
  onSend,
  onStop,
  running,
  showResults,
  onShowResults,
  todoSnapshot,
  subagentSnapshot,
  messageQueue,
  updateQueuedMessage,
  cancelQueuedMessage,
  askUserPrompt,
  onAskUserAnswer,
  onEditSave,
}: ChatPanelProps): JSX.Element {
  const { store } = useSession()
  const { settings } = useSettings()
  const { locale } = settings

  if (!store.activeSessionId) {
    return (
      <div className="ft-chat">
        <NewTaskPage onSubmit={onSend} />
      </div>
    )
  }

  return (
    <div className="ft-chat">
      <div className="ft-chat-header">
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flex: 1, minWidth: 0 }}>
          <HostSlotOutlet name="conversation.session.header" />
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          {showResults && onShowResults && (
            <Button
              size="small"
              icon={<MenuFoldOutlined />}
              onClick={onShowResults}
              title={t(locale, 'output.showResults')}
              aria-label={t(locale, 'output.showResults')}
            />
          )}
        </div>
      </div>
      <MessageList onSend={(text) => onSend(text)} onEditSave={onEditSave} running={running} />
      {askUserPrompt && onAskUserAnswer ? (
        <AskUserCard prompt={askUserPrompt} locale={locale} onAnswer={onAskUserAnswer} />
      ) : null}
      <PluginAskHost locale={locale} />
      <TodoPanel snapshot={todoSnapshot ?? null} sessionId={store.activeSessionId} />
      <SubagentPanel snapshot={subagentSnapshot ?? null} sessionId={store.activeSessionId} />
      <ChatComposer
        onSend={onSend}
        onStop={onStop}
        running={running}
        messageQueue={messageQueue ?? []}
        onQueueUpdate={updateQueuedMessage}
        onQueueCancel={cancelQueuedMessage}
      />
    </div>
  )
}
