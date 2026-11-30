/**
 * #252 — Column 2: the context-switched 224px sidebar.
 *
 * ONE column, TWO modes, switched by what the rail selected:
 *
 *   bot mode    → the active bot's header (name + channel badge), a search field
 *                 scoped to this bot, the pinned Main Chat row, the Bot Config
 *                 entry, and this bot's sessions.
 *   groups mode → `Groups (N)` + `+ Create Group`, a search field scoped to the
 *                 groups, and one row per group with a 2×2 member avatar grid.
 *
 * What is NOT here any more (it moved to the rail with #252): Activity, Library,
 * Plugins, Settings and the plugin `shell.nav.item` rows. What is gone for good:
 * the global `skills` destination — skills are per bot (Bot Config ▸ Skills), and
 * there is no "inherit global skills" toggle to re-add.
 *
 * The collapsed rail rendering is gone too: the sidebar is either 224px or
 * hidden, and the ONE collapse toggle lives on `BotRail` (the only control that
 * survives while this column is hidden).
 */
import {
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react'
import { Button, App, Dropdown, Input, Popconfirm, Typography, Spin } from 'antd'
import type { MenuProps } from 'antd'
import { isBackgroundSessionId } from '../state/sessionCap'
import {
  PlusOutlined,
  DeleteOutlined,
  EditOutlined,
  MoreOutlined,
  UsergroupAddOutlined,
  WechatOutlined,
} from '@ant-design/icons'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { DEFAULT_BOT_ID, mainChatId, newSessionId } from '../state/mainChat'
import { buildSidebarRows } from '../state/sidebarRows'
import logo from '../assets/logo.png'
import { subscribeLocales, t } from '../i18n/i18n'
import { isComposerFocusSuppressed, requestComposerFocus, setComposerFocusSuppressed } from '../chat/composerFocus'
import { BotAvatar } from '../bots/BotAvatar'
import {
  DELETE_IMPACT_KEYS,
  canDeleteBot,
  mainChatAfterBotDelete,
} from '../bots/botConfigModel'
import { HostSlotOutlet } from '../slots/SlotHost'
import { isGroupsView, type MainView } from './mainView'

const { Text } = Typography

import { acceptRenameTitle, buildTitleUiEventPayload } from './sessionRename'
import SearchPanel from '../search/SearchPanel'
import { sessionTitleMatches, isSearchableQuery } from '../search/searchModel'
import { requestMessageJump } from '../chat/messageJump'

type DeleteConfirmEvent =
  | { type: 'open'; sessionId: string }
  | { type: 'close'; sessionId: string }
  | { type: 'select'; sessionId: string }
  | { type: 'active-change'; sessionId: string | null }
  | { type: 'delete-start' }
  | { type: 'delete-finished' }

export function nextDeleteConfirmId(current: string | null, event: DeleteConfirmEvent): string | null {
  switch (event.type) {
    case 'open': return event.sessionId
    case 'close': return current === event.sessionId ? null : current
    case 'select': return null
    case 'active-change': return null
    case 'delete-start':
    case 'delete-finished': return null
  }
}

/**
 * The ONE pending-row label rule, extracted as a pure function so
 * `state/sessionTitleLocale.selfcheck.mjs` can drive it in plain node.
 *
 * A session that has never been sent carries `title: ''` (see `makeSession()`):
 * the label is resolved HERE, at render time, where the plugin locale packs'
 * `hostLocales` overlays are guaranteed to be registered. Baking the string at
 * session-create time froze the zh/en base value (`New chat`) into the row for
 * ja/ko/ru/ar/vi/es/zh-hant. A real (persisted / renamed / first-message) title
 * always wins verbatim.
 */
export function resolveSessionTitle(title: string | null | undefined, locale: string): string {
  const raw = typeof title === 'string' ? title : ''
  return raw.length > 0 ? raw : t(locale, 'nav.newSession')
}

/**
 * The ONE key→activation mapping for every sidebar row (and for the rail, which
 * imports these helpers so keyboard and mouse can never drift apart).
 *
 * Kept inline in this file because the lane may only touch a small file set: the
 * selfchecks extract this block, import it for real under tsx, and drive it with
 * plain event objects — so a behaviour mutation in the mapping goes red, not just
 * a source-text drift. Space is `' '`; `'Spacebar'` is the legacy spelling older
 * engines/tests send.
 */
export type SidebarRowActivation = 'activate' | 'none'

export function sidebarRowKeyAction(key: string): SidebarRowActivation {
  return key === 'Enter' || key === ' ' || key === 'Spacebar' ? 'activate' : 'none'
}

/**
 * Roving tabindex for the session list: exactly ONE row is a Tab stop, the rest are
 * `-1` and reached with Arrow keys. Measured before this rule (41 sessions): Tab
 * stopped on all 41 rows and the composer sat at stop #101, i.e. the list pushed the
 * primary input 82 presses away. One stop per list is the standard pattern and keeps
 * every row reachable.
 */
export function sidebarRowTabIndex(roving: boolean): 0 | -1 {
  return roving ? 0 : -1
}

/** Arrow-key step inside a list: -1 up, +1 down, 0 = not a list-navigation key. */
export function sidebarRowMove(key: string): -1 | 0 | 1 {
  if (key === 'ArrowDown') return 1
  if (key === 'ArrowUp') return -1
  return 0
}

/** aria-current value: `'true'` on the ONE active row, absent (`undefined`) otherwise. */
export function sidebarAriaCurrent(active: boolean): 'true' | undefined {
  return active ? 'true' : undefined
}

/** tabindex of a row's Delete button: out of the Tab walk until its own row holds focus. */
export function sidebarDeleteTabIndex(rowFocused: boolean): 0 | -1 {
  return rowFocused ? 0 : -1
}

/**
 * mousedown default moves keyboard focus to the clicked control. preventDefault
 * stops that steal so the composer can take the caret after a click. ONE copy —
 * `BotRail` imports it.
 */
export function preventSidebarFocus(e: ReactMouseEvent): void {
  if (e.button !== 0) return
  e.preventDefault()
}

/**
 * The slice of a React keyboard event the row handler needs. Structural on purpose: it
 * lets the selfcheck pass a plain object instead of mounting React.
 */
export interface SidebarRowKeyEvent {
  key: string
  target: object | null
  currentTarget: { click: () => void }
  preventDefault: () => void
}

/**
 * Shared key handler for nav rows and list rows.
 *
 * It deliberately does NOT carry a copy of the click logic: it dispatches a real
 * click on the row, which is the exact `onClick` route, so keyboard and mouse can
 * never drift apart. `preventDefault` on both Enter and Space is what keeps Space
 * from scrolling the sidebar list.
 */
export function sidebarRowKeyDown(e: SidebarRowKeyEvent): void {
  // Keys that bubbled up from a nested control (rename Input, Delete button) belong
  // to that control; activating the row as well would fire two routes at once.
  if (e.target !== e.currentTarget) return
  if (sidebarRowKeyAction(e.key) !== 'activate') return
  e.preventDefault()
  e.currentTarget.click()
}

/**
 * The slice of a DOM node the pack-row upgrade needs. Structural on purpose:
 * `sidebarKeyboard.selfcheck.mjs` drives the REAL function with a plain stub.
 */
export interface SidebarPackNavRowElement {
  classList: { contains: (token: string) => boolean }
  hasAttribute: (name: string) => boolean
  setAttribute: (name: string, value: string) => void
  removeAttribute: (name: string) => void
  tabIndex: number
}

/**
 * Pure decision for a plugin-drawn nav row: what to add, or null to leave it alone.
 * Split out of the DOM mutation so the rule is testable without a DOM.
 */
export function sidebarPackNavRowAttrs(input: { hasRole: boolean; active: boolean }): {
  role: 'button'
  tabIndex: 0
  ariaCurrent: 'true' | null
} | null {
  if (input.hasRole) return null
  return { role: 'button', tabIndex: 0, ariaCurrent: input.active ? 'true' : null }
}

/**
 * Bring a plugin-drawn nav row (`shell.nav.item` occupant) up to the same keyboard
 * contract as the host rows.
 *
 * Packs are outside this lane's file set, and two destinations (Automation,
 * Knowledge Base) are bare `<div className="ft-nav-item" onClick>` with no role and
 * no tabindex; without this the measured `navFocusable === navTotal` can never hold.
 * A row that ALREADY declares a role is only kept in sync for `aria-current` and
 * returns false, so it is never wired twice (two keydown listeners would activate
 * twice on one keypress). Returns nothing else and never styles anything.
 */
export function upgradeSidebarPackNavRow(el: SidebarPackNavRowElement): boolean {
  const plan = sidebarPackNavRowAttrs({
    hasRole: el.hasAttribute('role'),
    active: el.classList.contains('active'),
  })
  // aria-current follows the pack's own `active` class, exactly one destination.
  if (el.classList.contains('active')) el.setAttribute('aria-current', 'true')
  else el.removeAttribute('aria-current')
  if (!plan) return false
  el.setAttribute('role', plan.role)
  el.tabIndex = plan.tabIndex
  return true
}

/**
 * Which groups still owe the user a dot: a group whose record was touched after
 * the user last opened it. The host has no per-group unread counter yet (group
 * messages are appended without touching `updatedAt`), so this is a PROXY — it
 * goes bright on membership/rename too. Recorded in the lane report.
 */
export function groupUnreadIds(
  groups: readonly { id: string; updatedAt: number }[],
  seenAt: Readonly<Record<string, number>>,
): string[] {
  return groups.filter((g) => g.updatedAt > (seenAt[g.id] ?? 0)).map((g) => g.id)
}

/**
 * #256 — which groups still owe the human an answer. A mention in the group you are
 * LOOKING AT is already on screen, so it is not a badge: the focused group is
 * dropped here rather than at every call site.
 */
export function groupMentionIds(
  mentioned: ReadonlySet<string>,
  activeGroupId: string | null,
): Set<string> {
  const out = new Set<string>()
  for (const id of mentioned) if (id !== activeGroupId) out.add(id)
  return out
}

interface LeftSidebarProps {
  mainView: MainView
  pluginPageId?: string
  onMainViewChange: (v: MainView) => void
  /**
   * #263 — no longer read here: the bottom-right button is Bot Settings, and the
   * window's Settings page closes via Escape (`layout/settingsEscape.ts`). The prop
   * stays in the contract because `AppShell` still passes it.
   */
  onCloseSettings?: () => void
  /** issue #233: an artifact search hit opens the Library seeded with the query. */
  onOpenSearchArtifact?: (query: string) => void
  /** Active bot record (the `default` bot when the registry has not answered yet). */
  bot: BotRecord | null
  groups: readonly GroupRecord[]
  bots: readonly BotRecord[]
  activeGroupId: string | null
  unreadGroupIds: readonly string[]
  /** #256 — groups whose latest reply @-mentions the human (badge, not a dot). */
  mentionedGroupIds?: ReadonlySet<string>
  onOpenBotConfig: () => void
  /**
   * #271 — the brand row's 3-dot menu deletes a bot from HERE now (the bottom-right
   * pencil is gone). Same host call + same landing as `BotConfigView`, so the shell
   * hands over the one callback that leaves a deleted bot's context behind.
   * Optional: a sidebar rendered without it still compiles and still opens settings.
   */
  onBotDeleted?: (nextSessionId: string) => void
  onCreateGroup: () => void
  onSelectGroup: (groupId: string) => void
}

export default function LeftSidebar({
  mainView,
  onMainViewChange,
  pluginPageId,
  onOpenSearchArtifact,
  bot,
  groups,
  bots,
  activeGroupId,
  unreadGroupIds,
  mentionedGroupIds,
  onOpenBotConfig,
  onBotDeleted,
  onCreateGroup,
  onSelectGroup,
}: LeftSidebarProps): JSX.Element {
  const { message, modal } = App.useApp()
  const { store, dispatch, proactiveUnread, markProactiveRead } = useSession()
  const { settings } = useSettings()
  const { locale } = settings
  const groupsMode = isGroupsView(mainView)
  const botId = store.activeBotId ?? DEFAULT_BOT_ID

  // ── Channel badge (this bot's external binding, #251) ──
  const [channelLabel, setChannelLabel] = useState<string>('')
  useEffect(() => {
    let alive = true
    setChannelLabel('')
    void window.api.channels
      .statusForBot(botId)
      .then((raw) => {
        if (!alive) return
        const ok = raw && typeof raw === 'object' && (raw as { ok?: unknown }).ok === true
        const value = (raw as { value?: { bound?: boolean; channel?: string; label?: { zh?: string; en?: string } } })?.value
        if (!ok || !value?.bound) return
        const name =
          (locale === 'zh' ? value.label?.zh : value.label?.en) ?? value.label?.en ?? value.channel ?? ''
        setChannelLabel(name)
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [botId, locale])

  // 侧栏会话列表的筛选/排序全部交给纯函数 state/sidebarRows：主 chat 单独返回、
  // 不进列表；auto_sess_* 与未发送草稿不进列表；plugin_sess_* 截断后排在最后。
  const { rows: sidebarRows } = buildSidebarRows(store.sessions, {
    activeSessionId: store.activeSessionId,
    botId,
  })
  const sessions = sidebarRows.map((s) => ({ ...s, title: resolveSessionTitle(s.title, locale) }))
  const [searchQuery, setSearchQuery] = useState('')
  const searchActive = isSearchableQuery(searchQuery)
  const filteredSessions = searchActive
    ? sessions.filter((s) => sessionTitleMatches(s.title, searchQuery))
    : sessions
  const filteredGroups = searchActive
    ? groups.filter((g) => sessionTitleMatches(g.name, searchQuery))
    : groups
  const closeSearch = (): void => {
    setSearchQuery('')
  }

  // One Tab stop per list, Arrow keys inside (see sidebarRowTabIndex above).
  const [rovingRowId, setRovingRowId] = useState<string | null>(null)
  const rovingId = rovingRowId ?? sessions.find((s) => s.id === store.activeSessionId)?.id ?? sessions[0]?.id ?? null
  const [rovingGroupId, setRovingGroupId] = useState<string | null>(null)
  const rovingGroup = rovingGroupId ?? activeGroupId ?? filteredGroups[0]?.id ?? null

  // …and because the locale packs register AFTER the first paint, repaint when an
  // overlay lands: otherwise a ja/ko/ru/ar/vi/es/zh-hant user keeps seeing the
  // English fallback until some unrelated state change happens to re-render.
  const [, setLocaleTick] = useState(0)
  useEffect(() => subscribeLocales(() => setLocaleTick((v) => v + 1)), [])

  /**
   * Composer 聚焦序列：点击后焦点会留在侧栏控件上，必须先 blur 再显式要求 composer
   * 拿光标（粘贴型 composer：focus 不在 textarea 上就没法直接贴）。
   */
  const focusComposerSoon = () => {
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur()
    }
    requestComposerFocus()
    window.setTimeout(() => requestComposerFocus(), 0)
    window.setTimeout(() => requestComposerFocus(), 50)
    window.setTimeout(() => requestComposerFocus(), 150)
  }

  /** 侧栏第一行「Fatiao」＝这个 Bot 的主 chat：选中那个固定会话，回到聊天面。 */
  const handleMainChat = () => {
    dispatch({ type: 'session/select', sessionId: mainChatId(botId) })
    onMainViewChange('chat')
    // #165：进来了，未读小圆点就该消失（消息本身已经在主 chat 里）。
    markProactiveRead()
    focusComposerSoon()
  }

  /**
   * 会话区右侧的 `+`：新建一个独立上下文的会话（等同 Muse 的 side chat），进库即选中。
   * 会话行带上当前 Bot，`sidebarRows` 只显示这个 Bot 的行。
   */
  const handleNewSession = () => {
    onMainViewChange('chat')
    dispatch({ type: 'session/create', sessionId: newSessionId(), botId })
    focusComposerSoon()
  }

  // Inline rename (W1-A): double-click the row title → Input seeded with the
  // current title. Enter commits, blur commits, Escape cancels.
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null)
  // D2: which row currently holds keyboard focus. The Delete button is out of the
  // tab order (tabIndex=-1) until its own row is focused.
  const [keyboardRowId, setKeyboardRowId] = useState<string | null>(null)
  const handleRowBlur = (sessionId: string, e: ReactFocusEvent<HTMLDivElement>) => {
    const next = e.relatedTarget
    if (next instanceof Node && e.currentTarget.contains(next)) return
    setKeyboardRowId((current) => (current === sessionId ? null : current))
  }

  useEffect(() => {
    setDeleteConfirmId((current) => nextDeleteConfirmId(current, { type: 'active-change', sessionId: store.activeSessionId }))
  }, [store.activeSessionId, botId])
  const sessionFocusTimer = useRef<number | null>(null)

  const clearSessionFocusTimer = () => {
    if (sessionFocusTimer.current !== null) {
      window.clearTimeout(sessionFocusTimer.current)
      sessionFocusTimer.current = null
    }
  }

  useEffect(() => () => {
    clearSessionFocusTimer()
    setComposerFocusSuppressed(false)
  }, [])

  const startRename = (sessionId: string, currentTitle: string) => {
    clearSessionFocusTimer()
    // While the rename Input is open the composer focus machinery must stand down:
    // the dblclick's own clicks already started ChatComposer's focus retry loop;
    // without suppression it keeps ticking and steals focus back after the Input
    // mounts → onBlur → silent instant cancel.
    setComposerFocusSuppressed(true)
    setRenamingId(sessionId)
    setRenameDraft(currentTitle)
  }

  const cancelRename = () => {
    clearSessionFocusTimer()
    setComposerFocusSuppressed(false)
    setRenamingId(null)
  }

  const commitRename = (sessionId: string, raw: string) => {
    clearSessionFocusTimer()
    setComposerFocusSuppressed(false)
    setRenamingId(null)
    const title = acceptRenameTitle(raw)
    if (title == null) return // empty / whitespace-only → cancel, keep old title
    const current = store.sessions.find((s) => s.id === sessionId)?.title
    if (title === current) return
    dispatch({ type: 'session/rename', sessionId, title })
    void window.api
      .sessionAppendUiEvent(buildTitleUiEventPayload(sessionId, title))
      .then((r: unknown) => {
        const ok = (r as { ok?: boolean } | undefined)?.ok
        if (ok === false) {
          console.warn('[rename] title ui-event rejected', sessionId, (r as { message?: string }).message)
        }
      })
      .catch((err) => console.warn('[rename] title ui-event append failed', err))
    // The ui-event is display state; the index row is what survives a reload.
    void window.api
      .sessionSetTitle({ sessionId, title })
      .then((r: unknown) => {
        const ok = (r as { ok?: boolean } | undefined)?.ok
        if (ok === false) {
          console.warn('[rename] title not persisted', sessionId, (r as { message?: string }).message)
        }
      })
      .catch((err) => console.warn('[rename] title persist failed', err))
  }

  const handleDeleteSession = async (sessionId: string) => {
    setDeleteConfirmId((current) => nextDeleteConfirmId(current, { type: 'delete-start' }))
    const target = store.sessions.find((s) => s.id === sessionId)
    if (target?.running) {
      message.error(t(locale, 'nav.err.running'))
      return
    }
    const userSessions = store.sessions.filter((s) => !isBackgroundSessionId(s.id))
    const goesToHero =
      userSessions.length <= 1 ||
      (store.activeSessionId === sessionId && userSessions.length === 1)
    let raw: unknown
    try {
      raw = await window.api.sessionDeleteDir({
        sessionId,
        ...(target?.sessionDir ? { relativeDir: target.sessionDir } : {}),
      })
    } catch {
      message.error(t(locale, 'automation.deleteFail'))
      return
    }
    if (raw && typeof raw === 'object' && 'ok' in raw && (raw as { ok: boolean }).ok === false) {
      const m = (raw as { message?: string }).message ?? ''
      const fc = (raw as { fatiaoCode?: string }).fatiaoCode
      const code = fc ?? m
      message.error(t(locale, code === 'E_SESSION_RUNNING' ? 'nav.err.running' : 'automation.deleteFail'))
      return
    }
    dispatch({ type: 'session/delete', sessionId })
    if (goesToHero) {
      focusComposerSoon()
    }
  }

  // D2: the main-chat nav row is "current" only when the chat view shows THIS bot's
  // fixed main session — the same predicate the `active` class below uses.
  const mainChatActive = mainView === 'chat' && store.activeSessionId === mainChatId(botId)

  const onSessionRowKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>, id: string): void => {
    const step = sidebarRowMove(e.key)
    if (step === 0) {
      sidebarRowKeyDown(e)
      return
    }
    e.preventDefault()
    const list = filteredSessions
    const next = list[list.findIndex((x) => x.id === id) + step]
    if (!next) return
    setRovingRowId(next.id)
    e.currentTarget.parentElement?.querySelector<HTMLElement>(`[data-session-id="${next.id}"]`)?.focus()
  }

  /**
   * #271 — the bot's 3-dot menu (right of its name, bot mode only).
   *
   * The bottom-right pencil is gone: `编辑` here is the ONLY bot-settings door in this
   * column, and `删除` is the same destructive action `BotConfigView` offers, built the
   * same way — `canDeleteBot` decides whether it can fire at all (`default` is
   * immutable), `DELETE_IMPACT_KEYS` spells out the cascade, and the confirm is the
   * THEMED `App.useApp()` `modal`, never the static `Modal.confirm` (which renders
   * outside this `<App>`'s ConfigProvider and paints a light panel on a dark app).
   */
  const activeBotId = bot?.id ?? botId
  const botDeleteAllowed = canDeleteBot(activeBotId)

  const requestBotDelete = useCallback(() => {
    if (!canDeleteBot(activeBotId)) return
    modal.confirm({
      title: t(locale, 'bot.delete.confirm'),
      okText: t(locale, 'bot.delete.action'),
      okButtonProps: { danger: true },
      cancelText: t(locale, 'common.cancel'),
      content: (
        <div className="ft-bot-delete-impact">
          <p>{t(locale, 'bot.delete.warn')}</p>
          <ul>
            {DELETE_IMPACT_KEYS.map((key) => (
              <li key={key}>{t(locale, `bot.delete.impact.${key}`)}</li>
            ))}
          </ul>
        </div>
      ),
      onOk: async () => {
        const res = (await window.api.bots.delete(activeBotId)) as { ok?: boolean; message?: string }
        if (!res?.ok) {
          message.error(res?.message || t(locale, 'bot.delete.failed'))
          return
        }
        onBotDeleted?.(mainChatAfterBotDelete(activeBotId))
      },
    })
  }, [activeBotId, locale, message, modal, onBotDeleted])

  const botMenuItems: MenuProps['items'] = [
    {
      key: 'edit',
      icon: <EditOutlined />,
      label: t(locale, 'common.edit'),
    },
    {
      key: 'delete',
      icon: <DeleteOutlined />,
      danger: true,
      // `default` is immutable, so the item stays on the menu but cannot fire —
      // the label says why, exactly like the disabled danger-zone button in
      // BotConfigView.
      disabled: !botDeleteAllowed,
      label: botDeleteAllowed
        ? t(locale, 'common.delete')
        : t(locale, 'bot.delete.defaultLocked'),
    },
  ]

  return (
    <div className="ft-sidebar">
      <div className="ft-sidebar-brand">
        {/* #264 — the app's mark, not the bot's avatar: the avatar is now a chosen
            monochrome glyph and two presets on one screen read as two products. */}
        <img className="ft-sidebar-logo" src={logo} alt="" width={24} height={24} draggable={false} />
        {/* #263 — the inner 主对话 row is gone: the bot's NAME in the brand header is
            the way into its main chat (the rail's bot icon is the other one). The
            wrapper is a no-drag island, because the rest of the brand is window drag. */}
        <div
          className="ft-sidebar-bot-titles ft-sidebar-brand-entry"
          role="button"
          tabIndex={0}
          aria-label={t(locale, 'nav.mainChat')}
          title={t(locale, 'nav.mainChat')}
          aria-current={sidebarAriaCurrent(mainChatActive)}
          onMouseDown={preventSidebarFocus}
          onClick={handleMainChat}
          onKeyDown={sidebarRowKeyDown}
        >
          <Text strong ellipsis className="ft-sidebar-bot-name">
            {groupsMode ? t(locale, 'nav.groups') : bot?.name ?? t(locale, 'nav.mainChat')}
          </Text>
          <Text type="secondary" ellipsis className="ft-sidebar-bot-badge">
            {channelLabel ? (
              <>
                <WechatOutlined /> {channelLabel}
              </>
            ) : (
              t(locale, 'nav.botNoChannel')
            )}
          </Text>
          {proactiveUnread && (
            <span
              data-testid="proactive-unread-dot"
              aria-label={t(locale, 'nav.mainChat')}
              title={t(locale, 'nav.mainChat')}
              className="ft-nav-dot"
            />
          )}
        </div>
        {/* #271 — the bot's 3-dot menu lives HERE, right of its name, and only in bot
            mode (the groups hub has no bot to edit or delete). It replaces the
            bottom-right pencil: one bot, one menu, both actions in it. */}
        {groupsMode ? null : (
          <Dropdown
            trigger={['click']}
            placement="bottomRight"
            menu={{
              items: botMenuItems,
              onClick: ({ key, domEvent }) => {
                domEvent.stopPropagation()
                if (key === 'edit') onOpenBotConfig()
                else if (key === 'delete') requestBotDelete()
              },
            }}
          >
            <Button
              type="text"
              size="small"
              className="ft-sidebar-bot-menu-btn"
              icon={<MoreOutlined />}
              onMouseDown={preventSidebarFocus}
              // #271 — the affordance the old pencil had (accent while this bot's
              // config page is the subject) moves onto the trigger, so "you are here"
              // stays visible now that settings is one item behind a menu.
              style={mainView === 'botconfig' ? { color: 'var(--ft-accent)' } : undefined}
              title={t(locale, 'bot.menu')}
              aria-label={t(locale, 'bot.menu')}
              aria-haspopup="menu"
            />
          </Dropdown>
        )}
      </div>

      <div className="ft-sidebar-nav">
        <SearchPanel
          query={searchQuery}
          onQueryChange={setSearchQuery}
          activeSessionId={store.activeSessionId}
          onSelectSession={(sessionId) => {
            dispatch({ type: 'session/select', sessionId })
            onMainViewChange('chat')
            closeSearch()
          }}
          onSelectMessage={(sessionId, messageId) => {
            dispatch({ type: 'session/select', sessionId })
            requestMessageJump(sessionId, messageId)
            onMainViewChange('chat')
            closeSearch()
          }}
          onSelectArtifact={(q) => {
            onOpenSearchArtifact?.(q)
            closeSearch()
          }}
          onClose={closeSearch}
        />
        {groupsMode ? null : (
          <>
            {/* #263/#271 — no destination rows here any more: 主对话 is the brand header
                above, 机器人设置 + 删除机器人 the brand row's 3-dot menu, and everything
                app-global lives on the rail. The nav cluster is the search field's home. */}
          </>
        )}
      </div>

      {groupsMode ? (
        <>
          <div className="ft-sidebar-list-header">
            <Text type="secondary" style={{ fontSize: 13 }}>
              {t(locale, 'groups.title', { n: groups.length })}
            </Text>
            <Button
              size="small"
              type="text"
              icon={<UsergroupAddOutlined />}
              onMouseDown={preventSidebarFocus}
              onClick={onCreateGroup}
              title={t(locale, 'groups.create')}
              aria-label={t(locale, 'groups.create')}
            />
          </div>
          <div className="ft-sidebar-list">
            {filteredGroups.length === 0 ? (
              <div className="ft-empty-line">{t(locale, searchActive ? 'search.empty' : 'groups.empty')}</div>
            ) : (
              filteredGroups.map((group) => {
                const isActive = group.id === activeGroupId && mainView === 'group'
                const members = group.memberBotIds
                  .map((id) => bots.find((b) => b.id === id))
                  .filter((b): b is BotRecord => b !== undefined)
                return (
                  <div
                    key={group.id}
                    className={`ft-group-item${isActive ? ' active' : ''}`}
                    data-group-id={group.id}
                    role="button"
                    tabIndex={sidebarRowTabIndex(rovingGroup === group.id)}
                    aria-current={sidebarAriaCurrent(isActive)}
                    onMouseDown={preventSidebarFocus}
                    onFocus={() => setRovingGroupId(group.id)}
                    onClick={() => onSelectGroup(group.id)}
                    onKeyDown={(e) => {
                      const step = sidebarRowMove(e.key)
                      if (step !== 0) {
                        e.preventDefault()
                        const list = filteredGroups
                        const next = list[list.findIndex((x) => x.id === group.id) + step]
                        if (next) {
                          setRovingGroupId(next.id)
                          e.currentTarget.parentElement
                            ?.querySelector<HTMLElement>(`[data-group-id="${next.id}"]`)
                            ?.focus()
                        }
                        return
                      }
                      sidebarRowKeyDown(e)
                    }}
                  >
                    <span className="ft-group-grid" aria-hidden="true">
                      {members.slice(0, 4).map((member) => (
                        <BotAvatar key={member.id} bot={member} size={14} />
                      ))}
                    </span>
                    <span className="ft-group-copy">
                      <Text ellipsis className="ft-group-name">
                        {group.name}
                      </Text>
                      <Text type="secondary" ellipsis className="ft-group-members">
                        {members.map((m) => m.name).join(', ')}
                      </Text>
                    </span>
                    {mentionedGroupIds?.has(group.id) && activeGroupId !== group.id ? (
                      <span
                        className="ft-group-mention-badge"
                        aria-label={t(locale, 'groups.mentionBadge')}
                        title={t(locale, 'groups.mentionBadge')}
                      >
                        @
                      </span>
                    ) : null}
                    {unreadGroupIds.includes(group.id) ? <span className="ft-nav-dot" aria-hidden="true" /> : null}
                  </div>
                )
              })
            )}
          </div>
        </>
      ) : (
        <>
          <div className="ft-sidebar-list-header">
            <Text type="secondary" style={{ fontSize: 13 }}>
              {t(locale, 'nav.sessions')}
            </Text>
            <Button
              size="small"
              type="text"
              icon={<PlusOutlined />}
              onMouseDown={preventSidebarFocus}
              onClick={handleNewSession}
              title={t(locale, 'nav.newSession')}
              aria-label={t(locale, 'nav.newSession')}
            />
          </div>
          <div className="ft-sidebar-list">
            {filteredSessions.length === 0 ? (
              <div className="ft-empty-line">{t(locale, searchActive ? 'search.empty' : 'nav.emptyTasks')}</div>
            ) : (
              filteredSessions.map((s) => {
                const isActive = s.id === store.activeSessionId
                const isRunning = !!s.running
                return (
                  <div
                    key={s.id}
                    className={`ft-session-item${isActive ? ' active' : ''}${isRunning ? ' running' : ''}`}
                    data-session-id={s.id}
                    role="button"
                    // Roving: one Tab stop for the whole list (see rovingId above).
                    tabIndex={sidebarRowTabIndex(rovingId === s.id)}
                    aria-current={sidebarAriaCurrent(isActive)}
                    onMouseDown={preventSidebarFocus}
                    onFocus={() => { setKeyboardRowId(s.id); setRovingRowId(s.id) }}
                    onBlur={(e) => handleRowBlur(s.id, e)}
                    onKeyDown={(e) => onSessionRowKeyDown(e, s.id)}
                    onClick={() => {
                      dispatch({ type: 'session/select', sessionId: s.id })
                      onMainViewChange('chat')
                      setDeleteConfirmId((current) => nextDeleteConfirmId(current, { type: 'select', sessionId: s.id }))
                      if (renamingId === s.id) return
                      // While a rename Input is open the composer must not steal focus
                      // back (it would blur the Input → silent commit of the draft).
                      if (!isComposerFocusSuppressed()) requestComposerFocus()
                    }}
                    onDoubleClick={() => startRename(s.id, s.title)}
                  >
                    {renamingId === s.id ? (
                      <Input
                        size="small"
                        autoFocus
                        value={renameDraft}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        aria-label={t(locale, 'nav.session.rename')}
                        onPressEnter={() => commitRename(s.id, renameDraft)}
                        onBlur={() => commitRename(s.id, renameDraft)}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') {
                            e.preventDefault()
                            cancelRename()
                          }
                          e.stopPropagation()
                        }}
                        onClick={(e) => e.stopPropagation()}
                      />
                    ) : (
                      <Text ellipsis className="ft-session-title">
                        {s.title}
                      </Text>
                    )}
                    {isRunning ? (
                      <Spin size="small" className="ft-session-spinner" />
                    ) : (
                      <Popconfirm
                        open={deleteConfirmId === s.id}
                        onOpenChange={(open) => {
                          setDeleteConfirmId((current) =>
                            nextDeleteConfirmId(current, { type: open ? 'open' : 'close', sessionId: s.id }),
                          )
                        }}
                        title={t(locale, 'common.deleteConfirm')}
                        okText={t(locale, 'common.delete')}
                        cancelText={t(locale, 'common.cancel')}
                        okButtonProps={{ danger: true }}
                        onConfirm={() => void handleDeleteSession(s.id)}
                      >
                        <Button
                          type="text"
                          size="small"
                          className="ft-session-delete"
                          icon={<DeleteOutlined />}
                          aria-label={t(locale, 'common.delete')}
                          title={t(locale, 'common.delete')}
                          // D2: out of the tab order until its own row is focused.
                          tabIndex={sidebarDeleteTabIndex(keyboardRowId === s.id)}
                          onMouseDown={(e) => {
                            e.stopPropagation()
                            preventSidebarFocus(e)
                          }}
                          onClick={(e) => {
                            e.stopPropagation()
                          }}
                          style={{ marginLeft: 4 }}
                        />
                      </Popconfirm>
                    )}
                  </div>
                )
              })
            )}
          </div>
        </>
      )}

      <div className="ft-sidebar-footer">
        <div className="ft-footer-action-scroll">
          <HostSlotOutlet name="sidebar.footer.action" />
        </div>
        {/* #271 — the bottom-right pencil is GONE: 机器人设置 and 删除机器人 are the
            brand row's 3-dot menu now (one bot, one menu). The window Settings page
            stays on the rail, so this column still owns no app-global entry point. */}
      </div>
    </div>
  )
}
