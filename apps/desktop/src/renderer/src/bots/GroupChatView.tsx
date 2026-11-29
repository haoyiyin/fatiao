/**
 * #252 / #253 — Group chat stage. #256 — unified participants.
 *
 * A group is NOT a bot: it is a membership list, and every message is still one
 * agent running in its OWN context (`main/bots/groups.ts`). So the type here is
 * `GroupMessage` (sender = user | a bot | an external CLI), not `Message`, and the
 * @ picker is scoped to THIS group's members — addressing a participant the group
 * does not contain is not a thing the host can route.
 *
 * #256 makes three security-relevant facts visible instead of implied:
 *
 *   · a CLI member runs a real subprocess in a git WORKTREE, and its permission
 *     mode (`readonly` / `edit`) is a boundary, not a preference — so the row, the
 *     message header and the add form all print it;
 *   · a dirty / unmerged worktree is PRESERVED, never deleted (it may be the only
 *     copy of the user's work) — so removal reports the path it kept;
 *   · the human seat cannot be removed from their own group.
 *
 * Routing is visible, never implicit: the composer carries a `mention / auto`
 * chip that writes `groups:update` immediately. `mention` is the default because
 * it is the silent-safe mode (a message only reaches the members the user named).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { App, Button, Input, Popconfirm, Select, Spin, Tag, Typography } from 'antd'
import { ArrowLeftOutlined, MenuFoldOutlined, MenuUnfoldOutlined } from '@ant-design/icons'
import { t } from '../i18n/i18n'
import { BotAvatar } from './BotAvatar'
import { A2aTraceRow } from './A2aTraceRow'
import { BotMentionPopover } from './BotMentionPopover'
import {
  hasUserMention,
  mentionCandidates,
  mentionMove,
  mentionToken,
  splitMentionSegments,
  withMention,
  type MentionBot,
} from './mentions'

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
/**
 * `group.participants`, or the legacy `memberBotIds` view of it. Records written
 * before #256 have no participants array; they must still render and still route.
 */
export function groupParticipantsOf(group: {
  participants?: readonly GroupParticipant[]
  memberBotIds?: readonly string[]
}): GroupParticipant[] {
  if (Array.isArray(group.participants) && group.participants.length > 0) return [...group.participants]
  return (group.memberBotIds ?? []).map((idP) => ({ id: idP, kind: 'bot', displayName: idP }))
}

/**
 * May the panel offer "remove" for this participant?
 *
 * NEVER for the local human seat: a user who removes themselves from their own
 * group loses the transcript's owner, and the host would have to invent one back.
 */
export function removableParticipant(
  participants: readonly GroupParticipant[],
  participantId: string,
  selfUserId = 'user:local',
): boolean {
  const target = participants.find((p) => p.id === participantId)
  if (target?.kind !== 'user') return true
  return participantId !== selfUserId && participantId !== 'user:local'
}

/** Drivers the add-CLI form offers. Mirrors `CliDriverKind` minus `custom`. */
const CLI_DRIVERS: readonly CliDriverKind[] = ['claude-code', 'codex', 'pi']

/** Probe auth status → i18n key (the badge wording, shared with the modal). */
function authKey(status: CliProbeResult['authStatus'] | undefined): string {
  if (status === 'authenticated') return 'groups.cli.auth.ok'
  if (status === 'unauthenticated') return 'groups.cli.auth.missing'
  return 'groups.cli.auth.unknown'
}

export interface GroupChatViewProps {
  group: GroupRecord
  bots: readonly BotRecord[]
  locale: string
  /** Registry-level change (rename / membership / disband) — the caller re-lists. */
  onGroupChanged: () => void
  onBack: () => void
  /** #256 — a reply here handed the turn back to the human and this group is unfocused. */
  onUserMentioned?: (groupId: string) => void
}

export function GroupChatView(props: GroupChatViewProps): JSX.Element {
  return <GroupChatStage {...props} />
}

/** Newest progress rows kept on screen for a live turn (the host bounds its own). */
const CLI_PROGRESS_MAX_ROWS = 40
const CLI_PROGRESS_MAX_LIVE = 200

/**
 * Collapsible CLI progress list. Collapsed by default: a coding agent emits many
 * `tool` events per turn, and the transcript is about the ANSWER, not the log.
 */
export function CliProgressBlock({
  events,
  locale,
  open,
  onToggle,
}: {
  events: readonly CliProgressEvent[]
  locale: string
  open: boolean
  onToggle: () => void
}): JSX.Element | null {
  if (!Array.isArray(events) || events.length === 0) return null
  const rows = events.slice(-CLI_PROGRESS_MAX_ROWS)
  const last = rows[rows.length - 1] as CliProgressEvent
  const more = events.length - rows.length
  return (
    <div className="ft-cli-progress" data-cli-progress="true">
      <button type="button" className="ft-cli-progress-toggle" aria-expanded={open} onClick={onToggle}>
        <span className="ft-cli-progress-count">{t(locale, 'groups.cli.progress', { n: events.length })}</span>
        <span className="ft-cli-progress-last">{last.summary}</span>
      </button>
      {open ? (
        <ol className="ft-cli-progress-list">
          {more > 0 ? (
            <li className="ft-cli-progress-more">{t(locale, 'groups.cli.progressMore', { n: more })}</li>
          ) : null}
          {rows.map((event, i) => (
            <li key={`${event.timestamp}-${i}`} className={`ft-cli-progress-row kind-${event.kind}`}>
              <span className="ft-cli-progress-kind">{t(locale, `groups.cli.progress.${event.kind}`)}</span>
              <span className="ft-cli-progress-summary">{event.summary}</span>
            </li>
          ))}
        </ol>
      ) : null}
    </div>
  )
}

/* ─────────────────────────── render ─────────────────────────── */

function SenderBadge({
  msg,
  cli,
  locale,
}: {
  msg: GroupMessage
  cli?: CliParticipantMeta
  locale: string
}): JSX.Element | null {
  if (msg.senderKind === 'user' || msg.senderType === 'user') {
    return <span className="ft-group-kind-badge ft-group-kind-badge--user">{t(locale, 'groups.kind.user')}</span>
  }
  if (msg.senderKind === 'cli' || msg.senderType === 'cli') {
    return (
      <>
        <span className="ft-group-kind-badge ft-group-kind-badge--cli">{`CLI · ${cli?.driver ?? 'custom'}`}</span>
        {cli ? <span className="ft-group-cli-path">{cli.worktreePath || cli.workdir}</span> : null}
        {cli ? (
          <span className="ft-group-perm-badge" data-permission-mode={cli.permissionMode}>
            {t(
              locale,
              cli.permissionMode === 'edit' ? 'groups.cli.permission.edit' : 'groups.cli.permission.readonly',
            )}
          </span>
        ) : null}
      </>
    )
  }
  return <span className="ft-group-kind-badge ft-group-kind-badge--bot">{t(locale, 'groups.kind.bot')}</span>
}

/** Was this driver found on PATH by the last probe? (the add form's Save gate) */
export function cliDriverAvailable(drivers: readonly CliProbeResult[], driver: CliDriverKind): boolean {
  return drivers.find((d) => d.driver === driver)?.available === true
}

/**
 * #259 — a CLI sender has no BotRecord, so the generic avatar fell through to a
 * missing-bot `?`. A monogram (participant initial, else driver initial) is the
 * correct badge: it identifies the agent without pretending to be a registered bot.
 */
export function cliMonogram(driver: CliDriverKind | undefined, displayName?: string): string {
  const name = typeof displayName === 'string' ? displayName.trim() : ''
  const ch = Array.from(name)[0] ?? Array.from(driver ?? 'custom')[0] ?? 'C'
  return ch.toUpperCase()
}

function GroupChatStage({
  group,
  bots,
  locale,
  onGroupChanged,
  onBack,
  onUserMentioned,
}: GroupChatViewProps): JSX.Element {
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
  /** Live CLI progress per CLI participant for the turn in flight. */
  const [liveProgress, setLiveProgress] = useState<Record<string, CliProgressEvent[]>>({})
  /** Which progress blocks are expanded; collapsed by default (they are noise). */
  const [openProgress, setOpenProgress] = useState<Record<string, boolean>>({})
  /** Worktree the host REFUSED to delete, and why — shown until the user dismisses it. */
  const [preserved, setPreserved] = useState<TeardownWorktreeResult[]>([])
  /** Add-CLI form. */
  const [cliDrivers, setCliDrivers] = useState<CliProbeResult[]>([])
  const [cliProbing, setCliProbing] = useState(false)
  const [cliFormOpen, setCliFormOpen] = useState(false)
  const [cliDriver, setCliDriver] = useState<CliDriverKind>('claude-code')
  const [cliWorkdir, setCliWorkdir] = useState('')
  const [cliDisplayName, setCliDisplayName] = useState('')
  const [cliPermission, setCliPermission] = useState<CliPermissionMode>('readonly')

  const members = useMemo(
    () => group.memberBotIds.map((id) => bots.find((b) => b.id === id)).filter((b): b is BotRecord => b !== undefined),
    [bots, group.memberBotIds],
  )
  const botName = useCallback(
    (botId: string): string => bots.find((b) => b.id === botId)?.name ?? botId,
    [bots],
  )
  const participants = useMemo(() => groupParticipantsOf(group), [group])
  const cliParticipants = useMemo(
    () => participants.filter((p) => p.kind === 'cli' && p.cli !== undefined),
    [participants],
  )
  const nameOf = useCallback(
    (participantId: string): string =>
      participants.find((p) => p.id === participantId)?.displayName ?? botName(participantId),
    [participants, botName],
  )
  const cliMetaOf = useCallback(
    (senderId: string): CliParticipantMeta | undefined =>
      participants.find((p) => p.id === senderId)?.cli,
    [participants],
  )

  /** Display name for a `senderId` that is not one of the panel's bots (a CLI). */
  const displayNameOf = useCallback(
    (senderId: string): string | undefined => participants.find((p) => p.id === senderId)?.displayName,
    [participants],
  )
  const participantCli = useCallback(
    (senderId: string): CliParticipantMeta | undefined => participants.find((p) => p.id === senderId)?.cli,
    [participants],
  )
  const toggleProgress = useCallback((key: string): void => {
    setOpenProgress((cur) => ({ ...cur, [key]: !cur[key] }))
  }, [])
  /**
   * #256 — a reply that hands the turn back (`yieldedToUser`) or @names the human is
   * an ASK. Announce it once per transcript length, not per render; the badge owner
   * (AppShell) decides whether this group is the one on screen.
   */
  const askKey = useMemo(
    () =>
      messages
        .filter((m) => m.senderKind !== 'user' && m.senderType !== 'user')
        .filter((m) => hasUserMention(m))
        .map((m) => m.id)
        .join('|'),
    [messages],
  )
  useEffect(() => {
    if (askKey === '') return
    onUserMentioned?.(group.id)
  }, [askKey, group.id, onUserMentioned])

  // #256 — live CLI progress. The stream is decoration: a hostile/choppy event is
  // dropped, and losing the stream never fails the turn (the persisted row has it).
  useEffect(() => {
    setLiveProgress({})
    let off: (() => void) | undefined
    try {
      off = window.api.groups.onCliProgress((payload) => {
        if (!payload || payload.groupId !== group.id) return
        const summary = typeof payload.event?.summary === 'string' ? payload.event.summary : ''
        if (!summary) return
        const key = payload.participantId
        setLiveProgress((cur) => {
          const next = [...(cur[key] ?? []), payload.event]
          // Bounded: a chatty agent must not grow the renderer's memory unbounded.
          return { ...cur, [key]: next.slice(-CLI_PROGRESS_MAX_LIVE) }
        })
      })
    } catch {
      off = undefined
    }
    return () => off?.()
  }, [group.id])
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
    () =>
      token
        ? mentionCandidates(
            {
              bots,
              groupParticipants: participants.map((p) => ({
                id: p.id,
                name: p.displayName,
                kind: p.kind,
                ...(p.cli ? { driver: p.cli.driver } : {}),
              })),
            },
            token.query,
          )
        : [],
    [bots, participants, token?.query, token === null],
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
      setLiveProgress({})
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

  const removeCliMember = async (participantId: string): Promise<void> => {
    setBusy(true)
    try {
      const res = await window.api.groups.removeParticipant(group.id, participantId)
      const value = valueOf<{ group: GroupRecord; preservedWorktree?: TeardownWorktreeResult }>(res)
      if (value?.preservedWorktree?.preserved) {
        // Say it, do not log it: the files may be the user's only copy of that work.
        setPreserved((cur) => [...cur, value.preservedWorktree as TeardownWorktreeResult])
      } else {
        message.success(t(locale, 'groups.cli.removed'))
      }
      onGroupChanged()
    } catch (err) {
      message.error(err instanceof Error ? err.message : t(locale, 'groups.membersFailed'))
    } finally {
      setBusy(false)
    }
  }

  const resetCli = async (participantId: string): Promise<void> => {
    setBusy(true)
    try {
      const res = await window.api.groups.resetCliSession(group.id, participantId)
      if (!(res as { ok?: boolean })?.ok) {
        message.error(messageOf(res) || t(locale, 'groups.cli.resetFailed'))
        return
      }
      message.success(t(locale, 'groups.cli.resetDone'))
      onGroupChanged()
    } catch (err) {
      message.error(err instanceof Error ? err.message : t(locale, 'groups.cli.resetFailed'))
    } finally {
      setBusy(false)
    }
  }

  const probe = async (): Promise<void> => {
    setCliProbing(true)
    try {
      const res = await window.api.groups.probeCli()
      const found = valueOf<CliProbeResult[]>(res) ?? []
      setCliDrivers(found)
      const first = found.find((d) => d.available)
      if (first) setCliDriver(first.driver)
    } catch {
      setCliDrivers([])
    } finally {
      setCliProbing(false)
    }
  }

  const addCli = async (): Promise<void> => {
    const workdir = cliWorkdir.trim()
    if (!workdir) return
    setBusy(true)
    try {
      const res = await window.api.groups.addCliMember({
        groupId: group.id,
        driver: cliDriver,
        workdir,
        ...(cliDisplayName.trim() ? { displayName: cliDisplayName.trim() } : {}),
        permissionMode: cliPermission,
      })
      if (!(res as { ok?: boolean })?.ok) {
        message.error(messageOf(res) || t(locale, 'groups.membersFailed'))
        return
      }
      setCliWorkdir('')
      setCliDisplayName('')
      setCliPermission('readonly')
      setCliFormOpen(false)
      onGroupChanged()
    } catch (err) {
      message.error(err instanceof Error ? err.message : t(locale, 'groups.membersFailed'))
    } finally {
      setBusy(false)
    }
  }

  const cancelCli = async (participantId: string): Promise<void> => {
    try {
      await window.api.groups.cancelCliTurn(participantId)
      setLiveProgress((cur) => ({ ...cur, [participantId]: [] }))
    } catch (err) {
      message.error(err instanceof Error ? err.message : t(locale, 'groups.sendFailed'))
    }
  }

  const disband = async (): Promise<void> => {
    setBusy(true)
    try {
      // #256: a group can own git worktrees now, so "delete" must be a teardown
      // that REPORTS what it kept rather than a blind record removal.
      const res = await window.api.groups.deleteWithCleanup(group.id)
      const value = valueOf<{ removed: boolean; preservedWorktrees: TeardownWorktreeResult[] }>(res)
      const kept = (value?.preservedWorktrees ?? []).filter((w) => w.preserved)
      if (kept.length > 0) setPreserved((cur) => [...cur, ...kept])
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
      {/* A worktree that survived teardown is a promise kept: the path stays on
          screen until the user dismisses it (deleting it could destroy their work). */}
      {preserved.length > 0 ? (
        <div className="ft-preserved-banner" role="alert" data-banner="preserved-worktree">
          <div className="ft-preserved-title">{t(locale, 'groups.cli.preserved.title', { n: preserved.length })}</div>
          <ul className="ft-preserved-list">
            {preserved.map((kept) => (
              <li key={kept.path}>
                <code className="ft-preserved-path">{kept.path}</code>
                <span className="ft-preserved-reason">
                  {t(locale, `groups.cli.preserved.${kept.reason ?? 'error'}`, {})}
                </span>
              </li>
            ))}
          </ul>
          <Button type="text" size="small" onClick={() => setPreserved([])}>
            {t(locale, 'common.close')}
          </Button>
        </div>
      ) : null}

      <div className="ft-groupchat-body">
        <div className="ft-groupchat-messages" ref={listRef}>
          {loading ? <Spin size="small" /> : null}
          {!loading && messages.length === 0 ? (
            <div className="ft-empty-line">{t(locale, 'groups.emptyChat')}</div>
          ) : null}
          {messages.map((msg) => {
            const isUser = msg.senderType === 'user'
            const isCli = msg.senderKind === 'cli' || msg.senderType === 'cli'
            const senderBot = msg.senderBotId ? bots.find((b) => b.id === msg.senderBotId) : undefined
            const senderCli = msg.cliMeta ?? (msg.senderKind === 'cli' ? participantCli(msg.senderId) : undefined)
            return (
              <div key={msg.id} className={`ft-group-msg${isUser ? ' user' : ''}`}>
                <div className="ft-group-msg-head">
                  {isUser ? (
                    <span className="ft-group-msg-avatar ft-group-msg-avatar--user">
                      {t(locale, 'groups.sender.user')}
                    </span>
                  ) : isCli ? (
                    <span
                      className="ft-group-msg-avatar ft-group-msg-avatar--cli"
                      data-cli-driver={senderCli?.driver ?? 'custom'}
                      aria-hidden="true"
                    >
                      {cliMonogram(senderCli?.driver, displayNameOf(msg.senderId))}
                    </span>
                  ) : (
                    <BotAvatar bot={senderBot} size={20} />
                  )}
                  <span className="ft-group-msg-name">
                    {isUser
                      ? t(locale, 'groups.sender.user')
                      : senderBot?.name ?? displayNameOf(msg.senderId) ?? msg.senderBotId ?? msg.senderId ?? ''}
                  </span>
                  <SenderBadge msg={msg} cli={senderCli} locale={locale} />
                </div>
                {/* Compact A2A row sits ABOVE the reply it explains. */}
                <A2aTraceRow traces={msg.a2aTraces} locale={locale} botName={botName} />
                {msg.cliProgress && msg.cliProgress.length > 0 ? (
                  <CliProgressBlock
                    events={msg.cliProgress}
                    locale={locale}
                    open={openProgress[msg.id] === true}
                    onToggle={() => toggleProgress(msg.id)}
                  />
                ) : null}
                <div className="ft-group-msg-text">
                  {splitMentionSegments(msg.text, msg.mentions).map((seg, i) =>
                    seg.mention ? (
                      <span
                        key={`${msg.id}:m:${i}`}
                        className={`ft-mention-pill ft-mention-pill--${seg.mention.kind}`}
                        data-mention-id={seg.mention.id}
                      >
                        {seg.text}
                      </span>
                    ) : (
                      <span key={`${msg.id}:t:${i}`}>{seg.text}</span>
                    ),
                  )}
                </div>
              </div>
            )
          })}

          {/* In flight: a CLI turn streams progress but has no transcript row yet, so
              the running turn gets its own block — collapsible, and stoppable. */}
          {sending
            ? cliParticipants
                .filter((p) => (liveProgress[p.id] ?? []).length > 0)
                .map((p) => (
                  <div key={`live-${p.id}`} className="ft-group-msg cli-live" data-live-participant={p.id}>
                    <div className="ft-group-msg-head">
                      <span className="ft-group-kind-badge ft-group-kind-badge--cli">
                        {`CLI · ${p.cli?.driver ?? 'custom'}`}
                      </span>
                      <span className="ft-group-msg-name">{p.displayName}</span>
                      <Button type="text" size="small" danger onClick={() => void cancelCli(p.id)}>
                        {t(locale, 'groups.cli.stop')}
                      </Button>
                    </div>
                    <CliProgressBlock
                      events={liveProgress[p.id] ?? []}
                      locale={locale}
                      open={openProgress[p.id] === true}
                      onToggle={() => toggleProgress(p.id)}
                    />
                  </div>
                ))
            : null}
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

            {/* The human seat: always present, never removable. */}
            <div className="ft-group-member active ft-member-you" data-participant-kind="user">
              <span className="ft-group-kind-badge ft-group-kind-badge--user">{t(locale, 'groups.kind.user')}</span>
              <span>{t(locale, 'groups.sender.user')}</span>
            </div>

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

            {cliParticipants.length > 0 ? (
              <div className="ft-group-cli-list" data-cli-members="true">
                {cliParticipants.map((participant) => {
                  const cli = participant.cli as CliParticipantMeta
                  const canRemove = removableParticipant(participants, participant.id)
                  return (
                    <div className="ft-group-cli-member" key={participant.id} data-participant-id={participant.id}>
                      <div className="ft-group-cli-member-head">
                        <span className="ft-group-kind-badge ft-group-kind-badge--cli">{cli.driver}</span>
                        <span className="ft-group-cli-member-name">{participant.displayName}</span>
                        {/* The permission mode IS the boundary: `edit` may write to the repo. */}
                        <span className="ft-group-perm-badge" data-permission-mode={cli.permissionMode}>
                          {t(
                            locale,
                            cli.permissionMode === 'edit'
                              ? 'groups.cli.permission.edit'
                              : 'groups.cli.permission.readonly',
                          )}
                        </span>
                      </div>
                      <div className="ft-group-cli-member-path" title={cli.worktreePath ?? cli.workdir}>
                        {cli.worktreePath ?? cli.workdir}
                      </div>
                      {cli.branch ? <div className="ft-group-cli-member-branch">{cli.branch}</div> : null}
                      {cli.isolationNotice ? (
                        <div className="ft-group-cli-member-notice">{cli.isolationNotice}</div>
                      ) : null}
                      <div className="ft-group-cli-member-actions">
                        <Button
                          type="text"
                          size="small"
                          disabled={busy}
                          onClick={() => void resetCli(participant.id)}
                        >
                          {t(locale, 'groups.cli.resetSession')}
                        </Button>
                        {canRemove ? (
                          <Button
                            type="text"
                            size="small"
                            danger
                            disabled={busy}
                            onClick={() => void removeCliMember(participant.id)}
                          >
                            {t(locale, 'common.remove')}
                          </Button>
                        ) : null}
                      </div>
                    </div>
                  )
                })}
              </div>
            ) : null}
            {/* #256 — add an external CLI agent to an EXISTING group. Output stays dark;
                only the turn's reply and its progress stream are shown. */}
            <div className="ft-group-cli-add" data-cli-add="true">
              <button
                type="button"
                className="ft-group-cli-add-toggle"
                aria-expanded={cliFormOpen}
                onClick={() => {
                  const next = !cliFormOpen
                  setCliFormOpen(next)
                  if (next && cliDrivers.length === 0) void probe()
                }}
              >
                {t(locale, 'groups.cli.add')}
              </button>
              {cliFormOpen ? (
                <div className="ft-group-cli-add-form">
                  <Select<CliDriverKind>
                    value={cliDriver}
                    loading={cliProbing}
                    onChange={setCliDriver}
                    options={CLI_DRIVERS.map((driver) => {
                      const found = cliDrivers.find((d) => d.driver === driver)
                      const available = found?.available === true
                      // Show availability, never hide an unavailable driver: "codex is
                      // not installed" is the answer to "why can't I pick codex?".
                      const suffix = available
                        ? [found?.version, t(locale, authKey(found?.authStatus ?? 'unknown'))].filter(Boolean).join(' · ')
                        : t(locale, 'groups.cli.unavailable')
                      return { value: driver, label: suffix ? `${driver} · ${suffix}` : driver, disabled: !available }
                    })}
                  />
                  <Input
                    value={cliWorkdir}
                    onChange={(e) => setCliWorkdir(e.target.value)}
                    placeholder={t(locale, 'groups.cli.workdir')}
                    aria-label={t(locale, 'groups.cli.workdir')}
                  />
                  <Input
                    value={cliDisplayName}
                    maxLength={32}
                    onChange={(e) => setCliDisplayName(e.target.value)}
                    placeholder={t(locale, 'groups.cli.displayName')}
                    aria-label={t(locale, 'groups.cli.displayName')}
                  />
                  <Select<CliPermissionMode>
                    value={cliPermission}
                    onChange={setCliPermission}
                    options={[
                      { value: 'readonly', label: t(locale, 'groups.cli.permission.readonly') },
                      { value: 'edit', label: t(locale, 'groups.cli.permission.edit') },
                    ]}
                  />
                  <Button
                    type="text"
                    size="small"
                    disabled={busy || cliProbing || !cliWorkdir.trim()}
                    onClick={() => void addCli()}
                  >
                    {t(locale, 'groups.cli.addConfirm')}
                  </Button>
                </div>
              ) : null}
            </div>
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
