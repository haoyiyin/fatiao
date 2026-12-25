import { useCallback, useEffect, useState } from 'react'
import { Button } from 'antd'
import { MenuFoldOutlined } from '@ant-design/icons'
import NewTaskPage from './NewTaskPage'
import MessageList from './MessageList'
import ChatComposer from './ChatComposer'
import { useSession } from '../state/SessionContext'
import { DEFAULT_BOT_ID } from '../state/mainChat'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import type { ModelOverride, QueuedMessage, Attachment, KBTextSegment, SessionPermissionMode } from '../types/session'
import type { BotMentionToken } from '../bots/mentions'
import { PluginAskHost } from './AskUserModal'
import ApprovalCard from './ApprovalCard'
import { HostSlotOutlet } from '../slots/SlotHost'
import { isBalanceErrorRow, isFatiaoProviderId } from './errorRetry'

interface ChatPanelProps {
  onSend: (
    text: string,
    opts?: {
      modelOverride?: ModelOverride | null
      skipGlobalLastModel?: boolean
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
  /** Full bot registry for resolving A2A trace/tool display names and avatars. */
  bots?: readonly BotRecord[]
  /**
   * Chat-area balance reminder → Settings ▸ Model ▸ FatiaoAI ▸ top-up modal.
   * The panel never opens the modal itself: the top-up UI lives in the OAuth
   * section, and duplicating it here shipped two competing Steam flows.
   */
  onOpenFatiaoTopup?: () => void
  onEditSave?: (
  sessionId: string,
  messageId: string,
  content: string,
  kbIds?: string[],
  kbSegments?: KBTextSegment[],
  knowledgeBases?: { id: string; name: string }[],
) => void
  pendingApprovals?: ApprovalRequestView[]
  onRespondApproval?: (requestId: string, choice: ApprovalChoice, reason?: string) => Promise<unknown> | void
}

/** Fallback provider chain when neither a session override nor a bot default applies. */
function fallbackSessionProviderId(
  modelOverride: ModelOverride | null | undefined,
  lastChatModel: ModelOverride | null | undefined,
  defaultProvider: string | null,
): string | null {
  return modelOverride?.providerId ?? lastChatModel?.providerId ?? defaultProvider
}

/** `modelAuth:status` is a Result envelope; tolerate a bare payload too. */
function readDefaultProvider(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object') return null
  const outer = raw as { value?: { defaultProvider?: unknown }; defaultProvider?: unknown }
  const payload = outer.value ?? outer
  const provider = payload?.defaultProvider
  return typeof provider === 'string' && provider ? provider : null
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
  bots,
  onOpenFatiaoTopup,
  onEditSave,
  pendingApprovals = [],
  onRespondApproval = async () => undefined,
}: ChatPanelProps): JSX.Element {
  const { store } = useSession()
  const { settings } = useSettings()
  const { locale, lastChatModel } = settings

  const activeSession = store.sessions.find((s) => s.id === store.activeSessionId) ?? null
  const activeSessionId = activeSession?.id ?? null
  const activeBotId = activeSession?.botId ?? store.activeBotId ?? DEFAULT_BOT_ID
  const activeBot = bots?.find((b) => b.id === activeBotId) ?? null
  const botDefaultModel = activeBot?.defaultModel ?? null

  // Fallback for a session whose `modelOverride` is still null: the configured
  // default provider. Fetched once; `lastChatModel` covers an explicit pick.
  const [defaultProvider, setDefaultProvider] = useState<string | null>(null)
  const [dismissedBalanceId, setDismissedBalanceId] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    const readStatus = window.api?.modelAuthStatus
    if (typeof readStatus !== 'function') return
    void readStatus()
      .then((raw) => {
        if (!cancelled) setDefaultProvider(readDefaultProvider(raw))
      })
      .catch(() => {
        if (!cancelled) setDefaultProvider(null)
      })
    return () => {
      cancelled = true
    }
  }, [])

  // A different session must not inherit the previous session's dismissed error id.
  useEffect(() => {
    setDismissedBalanceId(null)
  }, [activeSessionId])

  const lastMessage =
    activeSession && activeSession.messages.length > 0
      ? activeSession.messages[activeSession.messages.length - 1]
      : null
  const balanceErrorId =
    lastMessage && lastMessage.role === 'system' && isBalanceErrorRow(lastMessage.content, locale, t)
      ? lastMessage.id
      : null
  const sessionProviderId =
    activeSession?.modelOverride?.providerId ??
    botDefaultModel?.providerId ??
    fallbackSessionProviderId(activeSession?.modelOverride, lastChatModel, defaultProvider)
  const fatiaoActive = isFatiaoProviderId(sessionProviderId)
  const showBalanceBanner =
    fatiaoActive &&
    Boolean(onOpenFatiaoTopup) &&
    !!balanceErrorId &&
    !running &&
    dismissedBalanceId !== balanceErrorId

  /**
   * One reminder, one destination. Acting on the reminder (inline row button or
   * the bar) spends it for this exact message id and delegates the navigation to
   * the shell — the panel owns no top-up UI of its own.
   */
  const openTopup = useCallback((): void => {
    setDismissedBalanceId(balanceErrorId)
    onOpenFatiaoTopup?.()
  }, [balanceErrorId, onOpenFatiaoTopup])

  if (!store.activeSessionId) {
    return (
      <div className="ft-chat">
        <NewTaskPage onSubmit={onSend} peerBots={peerBots} botDefaultModel={botDefaultModel} />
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
      <MessageList
        onSend={(text) => onSend(text)}
        onEditSave={onEditSave}
        running={running}
        fatiaoActive={fatiaoActive}
        bots={bots}
        onOpenFatiaoTopup={onOpenFatiaoTopup ? openTopup : undefined}
      />
      <PluginAskHost locale={locale} />
      <ApprovalCard requests={pendingApprovals} onRespond={onRespondApproval} locale={locale} />
      {showBalanceBanner && (
        <div className="ft-chat-balance-banner" data-ft-chat-balance-banner="1" role="status">
          <span className="ft-chat-balance-banner-text">
            {t(locale, 'chat.fatiao.balanceBannerTitle')}
          </span>
          <div className="ft-chat-balance-banner-actions">
            <Button
              size="small"
              type="primary"
              data-ft-chat-balance-banner-btn="1"
              onClick={openTopup}
            >
              {t(locale, 'chat.fatiao.topupAction')}
            </Button>
            <button
              type="button"
              className="ft-chat-balance-banner-dismiss"
              data-ft-chat-balance-banner-dismiss="1"
              aria-label={t(locale, 'chat.fatiao.balanceBannerDismiss')}
              title={t(locale, 'chat.fatiao.balanceBannerDismiss')}
              onClick={() => setDismissedBalanceId(balanceErrorId)}
            >
              ×
            </button>
          </div>
        </div>
      )}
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
        botDefaultModel={botDefaultModel}
        peerBots={peerBots}
      />
    </div>
  )
}
