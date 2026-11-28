/**
 * #252 / #253 — Group chat stage.
 *
 * A group is NOT a bot: it is a membership list, and every message is still one
 * bot running in its OWN context (`main/bots/groups.ts`). So the type here is
 * `GroupMessage` (sender = user | a bot), not `Message`, and the @ picker is
 * scoped to THIS group's members — addressing a bot the group does not contain is
 * not a thing the host can route.
 *
 * Routing is visible, never implicit: the composer carries a `mention / auto`
 * chip that writes `groups:update` immediately. `mention` is the default because
 * it is the silent-safe mode (a message only reaches the bots the user named).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { App, Button, Input, Popconfirm, Spin, Typography } from 'antd'
import { ArrowLeftOutlined, MenuFoldOutlined, MenuUnfoldOutlined } from '@ant-design/icons'
import { t } from '../i18n/i18n'
import { BotAvatar } from './BotAvatar'
import { A2aTraceRow } from './A2aTraceRow'
import { BotMentionPopover } from './BotMentionPopover'
import { mentionCandidates, mentionMove, mentionToken, withMention, type MentionBot } from './mentions'

const { Text } = Typography

function valueOf<T>(raw: unknown): T | null {
  if (raw && typeof raw === 'object' && (raw as { ok?: unknown }).ok === true) {
    return ((raw as { value?: T }).value ?? null) as T | null
  }
  return null
}
function messageOf(raw: unknown): string {
  if (raw && typeof raw === 'object') {
    const m = (raw as { message?: unknown }).message
    if (typeof m === 'string' && m) return m
  }
  return ''
}

export function GroupChatView({
  group,
  bots,
  locale,
  onGroupChanged,
  onBack,
}: {
  group: GroupRecord
  bots: readonly BotRecord[]
  locale: string
  /** Registry-level change (rename / membership / disband) — the caller re-lists. */
  onGroupChanged: () => void
  onBack: () => void
}): JSX.Element {
  const { message } = App.useApp()
  const [messages, setMessages] = useState<GroupMessage[]>([])
  const [loading, setLoading] = useState(true)
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [mentionIndex, setMentionIndex] = useState(0)
  const [showMembers, setShowMembers] = useState(false)
  const [renameDraft, setRenameDraft] = useState(group.name)
  const [busy, setBusy] = useState(false)
  const listRef = useRef<HTMLDivElement | null>(null)

  const members = useMemo(
    () => group.memberBotIds.map((id) => bots.find((b) => b.id === id)).filter((b): b is BotRecord => b !== undefined),
    [bots, group.memberBotIds],
  )
  const botName = useCallback(
    (botId: string): string => bots.find((b) => b.id === botId)?.name ?? botId,
    [bots],
  )

  const loadMessages = useCallback(() => {
    setLoading(true)
    void window.api.groups
      .messages(group.id)
      .then((res) => {
        const value = valueOf<GroupMessage[]>(res)
        setMessages(Array.isArray(value) ? value : [])
      })
      .catch(() => setMessages([]))
      .finally(() => setLoading(false))
  }, [group.id])
  useEffect(loadMessages, [loadMessages])
  useEffect(() => {
    setRenameDraft(group.name)
  }, [group.name])
  // Newest last — pin the list to the bottom after every render that adds a row.
  useEffect(() => {
    const el = listRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [messages.length])

  const token = mentionToken(draft)
  const candidates = useMemo<MentionBot[]>(
    () => (token ? mentionCandidates({ bots, groupMemberBotIds: group.memberBotIds }, token.query) : []),
    [bots, group.memberBotIds, token?.query, token === null],
  )

  const pickMention = (bot: MentionBot): void => {
    setDraft((cur) => withMention(cur, bot.name))
    setMentionIndex(0)
  }

  const send = async (): Promise<void> => {
    const text = draft.trim()
    if (!text || sending) return
    setSending(true)
    try {
      const res = await window.api.groups.send(group.id, text)
      if (!(res as { ok?: boolean })?.ok) {
        message.error(messageOf(res) || t(locale, 'groups.sendFailed'))
        return
      }
      setDraft('')
      loadMessages()
      onGroupChanged()
    } catch (err) {
      message.error(err instanceof Error ? err.message : t(locale, 'groups.sendFailed'))
    } finally {
      setSending(false)
    }
  }

  const setRouting = async (mode: GroupRoutingMode): Promise<void> => {
    setBusy(true)
    try {
      await window.api.groups.update(group.id, { routingMode: mode })
      onGroupChanged()
    } finally {
      setBusy(false)
    }
  }

  const rename = async (): Promise<void> => {
    const next = renameDraft.trim()
    if (!next || next === group.name) return
    setBusy(true)
    try {
      await window.api.groups.update(group.id, { name: next })
      onGroupChanged()
    } finally {
      setBusy(false)
    }
  }

  const toggleMember = async (botId: string): Promise<void> => {
    setBusy(true)
    try {
      const isMember = group.memberBotIds.includes(botId)
      const res = isMember
        ? await window.api.groups.removeMember(group.id, botId)
        : await window.api.groups.addMember(group.id, botId)
      if (!(res as { ok?: boolean })?.ok) {
        message.error(messageOf(res) || t(locale, 'groups.membersFailed'))
        return
      }
      onGroupChanged()
    } finally {
      setBusy(false)
    }
  }

  const disband = async (): Promise<void> => {
    setBusy(true)
    try {
      await window.api.groups.delete(group.id)
      onGroupChanged()
      onBack()
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="ft-groupchat">
      <div className="ft-groupchat-head">
        <Button
          type="text"
          size="small"
          icon={<ArrowLeftOutlined />}
          aria-label={t(locale, 'groups.back')}
          title={t(locale, 'groups.back')}
          onClick={onBack}
        />
        <button
          type="button"
          className="ft-groupchat-title"
          onClick={() => setShowMembers((v) => !v)}
          aria-expanded={showMembers}
          title={t(locale, 'groups.manage')}
        >
          <span className="ft-groupchat-name">{group.name}</span>
          <span className="ft-groupchat-stack" aria-hidden="true">
            {members.slice(0, 4).map((bot) => (
              <BotAvatar key={bot.id} bot={bot} size={20} />
            ))}
          </span>
        </button>
        <Button
          type="text"
          size="small"
          icon={showMembers ? <MenuFoldOutlined /> : <MenuUnfoldOutlined />}
          aria-label={t(locale, 'groups.rightPane')}
          title={t(locale, 'groups.rightPane')}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => setShowMembers((v) => !v)}
        />
      </div>

      <div className="ft-groupchat-body">
        <div className="ft-groupchat-messages" ref={listRef}>
          {loading ? <Spin size="small" /> : null}
          {!loading && messages.length === 0 ? (
            <div className="ft-empty-line">{t(locale, 'groups.emptyChat')}</div>
          ) : null}
          {messages.map((msg) => {
            const isUser = msg.senderType === 'user'
            const senderBot = msg.senderBotId ? bots.find((b) => b.id === msg.senderBotId) : undefined
            return (
              <div key={msg.id} className={`ft-group-msg${isUser ? ' user' : ''}`}>
                <div className="ft-group-msg-head">
                  {isUser ? (
                    <span className="ft-group-msg-avatar ft-group-msg-avatar--user">
                      {t(locale, 'groups.sender.user')}
                    </span>
                  ) : (
                    <BotAvatar bot={senderBot} size={20} />
                  )}
                  <span className="ft-group-msg-name">
                    {isUser ? t(locale, 'groups.sender.user') : senderBot?.name ?? msg.senderBotId ?? ''}
                  </span>
                </div>
                {/* Compact A2A row sits ABOVE the reply it explains. */}
                <A2aTraceRow traces={msg.a2aTraces} locale={locale} botName={botName} />
                <div className="ft-group-msg-text">{msg.text}</div>
              </div>
            )
          })}
        </div>

        {showMembers ? (
          <aside className="ft-groupchat-members" aria-label={t(locale, 'groups.members')}>
            <Text strong>{t(locale, 'groups.members')}</Text>
            <Input
              value={renameDraft}
              maxLength={64}
              onChange={(e) => setRenameDraft(e.target.value)}
              onBlur={() => void rename()}
              onPressEnter={() => void rename()}
              aria-label={t(locale, 'groups.rename')}
            />
            <ul className="ft-group-member-list">
              {bots.map((bot) => {
                const isMember = group.memberBotIds.includes(bot.id)
                return (
                  <li key={bot.id}>
                    <button
                      type="button"
                      className={`ft-group-member${isMember ? ' active' : ''}`}
                      aria-pressed={isMember}
                      disabled={busy}
                      onClick={() => void toggleMember(bot.id)}
                    >
                      <BotAvatar bot={bot} size={20} />
                      <span>{bot.name}</span>
                    </button>
                  </li>
                )
              })}
            </ul>
            <Popconfirm
              title={t(locale, 'groups.disbandConfirm')}
              okText={t(locale, 'groups.disband')}
              cancelText={t(locale, 'common.cancel')}
              okButtonProps={{ danger: true }}
              onConfirm={() => void disband()}
            >
              <Button type="text" danger size="small">
                {t(locale, 'groups.disband')}
              </Button>
            </Popconfirm>
          </aside>
        ) : null}
      </div>

      <div className="ft-groupchat-composer">
        <div className="ft-groupchat-routing">
          <button
            type="button"
            className={`ft-group-routing-chip${group.routingMode === 'mention' ? ' active' : ''}`}
            disabled={busy}
            aria-pressed={group.routingMode === 'mention'}
            onClick={() => void setRouting(group.routingMode === 'mention' ? 'auto' : 'mention')}
            title={group.routingMode === 'mention' ? t(locale, 'groups.mode.mention') : t(locale, 'groups.mode.auto')}
          >
            {group.routingMode === 'mention' ? t(locale, 'groups.mode.mention') : t(locale, 'groups.mode.auto')}
          </button>
        </div>
        <div className="ft-groupchat-input">
          <Input.TextArea
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value)
              setMentionIndex(0)
            }}
            autoSize={{ minRows: 1, maxRows: 6 }}
            placeholder={t(locale, 'groups.composerPlaceholder')}
            onKeyDown={(e) => {
              if (candidates.length > 0) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault()
                  setMentionIndex((i) => mentionMove(i, 1, candidates.length))
                  return
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault()
                  setMentionIndex((i) => mentionMove(i, -1, candidates.length))
                  return
                }
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  pickMention(candidates[mentionIndex] ?? candidates[0])
                  return
                }
                if (e.key === 'Escape') {
                  e.preventDefault()
                  setDraft((cur) => cur.replace(/@([^\s@]*)$/, ''))
                  return
                }
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                void send()
              }
            }}
          />
          <BotMentionPopover
            candidates={candidates}
            activeIndex={mentionIndex}
            locale={locale}
            onPick={pickMention}
          />
        </div>
        <Button type="text" loading={sending} disabled={!draft.trim()} onClick={() => void send()}>
          {t(locale, 'composer.send')}
        </Button>
      </div>
    </div>
  )
}

export default GroupChatView
