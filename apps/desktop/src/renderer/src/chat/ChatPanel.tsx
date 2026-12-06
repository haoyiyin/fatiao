import { Button } from 'antd'
import { MenuFoldOutlined } from '@ant-design/icons'
import NewTaskPage from './NewTaskPage'
import MessageList from './MessageList'
import ChatComposer from './ChatComposer'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import type { ModelOverride, QueuedMessage, Attachment, KBTextSegment, SessionPermissionMode } from '../types/session'
import type { BotMentionToken } from '../bots/mentions'
import { PluginAskHost } from './AskUserModal'
import { HostSlotOutlet } from '../slots/SlotHost'

interface ChatPanelProps {
  onSend: (
    text: string,
    opts?: {
      modelOverride?: ModelOverride | null
      permissionMode?: SessionPermissionMode
      attachments?: Attachment[]
      projectPath?: string | null
      mentions?: BotMentionToken[]
    },
  ) => void | boolean | Promise<void | boolean>
  onStop: () => void
  running: boolean
  showResults?: boolean
  onShowResults?: () => void
  /** Active-session queue (renderer-side). Phase C QueueStrip consumes these. */
  messageQueue?: QueuedMessage[]
  updateQueuedMessage?: (id: string, text: string) => boolean | Promise<boolean>
  cancelQueuedMessage?: (id: string) => void
  /** Promote a queued message and steer now (busy session only). */
  onQueueSendNow?: (id: string) => Promise<boolean>
  /** Snapshot: whether this session's queue is busy. */
  queueBusy?: boolean
  /** #252 — other bots available for an @ mention in this session. */
  peerBots?: readonly BotRecord[]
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
  messageQueue,
  updateQueuedMessage,
  cancelQueuedMessage,
  onQueueSendNow,
  queueBusy,
  peerBots,
  onEditSave,
}: ChatPanelProps): JSX.Element {
  const { store } = useSession()
  const { settings } = useSettings()
  const { locale } = settings

  if (!store.activeSessionId) {
    return (
      <div className="ft-chat">
        <NewTaskPage onSubmit={onSend} peerBots={peerBots} />
      </div>
    )
  }

  return (
    <div className="ft-chat">
      <div className="ft-chat-header">
        {/* Horizontal cap: several packs append header buttons. */}
        <div className="ft-slot-scroll-x" style={{ flex: 1 }}>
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
      <PluginAskHost locale={locale} />
      <ChatComposer
        key={store.activeSessionId ?? 'none'}
        onSend={onSend}
        onStop={onStop}
        running={running}
        messageQueue={messageQueue ?? []}
        onQueueUpdate={updateQueuedMessage}
        onQueueCancel={cancelQueuedMessage}
        onQueueSendNow={onQueueSendNow}
        queueBusy={queueBusy}
        peerBots={peerBots}
      />
    </div>
  )
}
