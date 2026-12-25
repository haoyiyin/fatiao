/**
 * #252 — Column 2: the context-switched 224px sidebar.
 *
 * ONE column, ONE mode: the active bot's header (name + channel badge), a search
 * field scoped to this bot, and this bot's sessions. There is no groups mode —
 * #276 removed group chat.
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
  useMemo,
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
  WechatOutlined,
  QqOutlined,
  SendOutlined,
  MessageOutlined,
  CloudUploadOutlined,
} from '@ant-design/icons'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { DEFAULT_BOT_ID, mainChatId, newSessionId } from '../state/mainChat'
import { groupByProject } from '../state/sidebarRows'
import { expandGroupsForSearch, normalizeProjectPathKey } from '../state/sidebarRows'
import type { ProjectGroup } from '../state/sidebarRows'
import type { SidebarSession } from '../state/sidebarRows'
import { subscribeLocales, t } from '../i18n/i18n'
import { isComposerFocusSuppressed, requestComposerFocus, setComposerFocusSuppressed } from '../chat/composerFocus'
import {
  DELETE_IMPACT_KEYS,
  canDeleteBot,
  mainChatAfterBotDelete,
  nextBotAfterDelete,
} from '../bots/botConfigModel'
import { HostSlotOutlet } from '../slots/SlotHost'
import type { MainView } from './mainView'
import { BotAvatar } from '../bots/BotAvatar'

const { Text } = Typography
import { acceptRenameTitle, buildTitleUiEventPayload } from './sessionRename'
import SearchPanel from '../search/SearchPanel'
import { sessionTitleMatches, isSearchableQuery } from '../search/searchModel'
import { requestMessageJump } from '../chat/messageJump'
import { adoptEntryToOpen, type AdoptIndexEntry } from '../state/sessionAdopt'
import WorkshopUploadButton, { type WorkshopUploadButtonProps } from '../skills/WorkshopUploadButton'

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
  /** Full bot list — the last-remaining-bot delete rule needs its length. */
  bots?: readonly BotRecord[]
  onOpenBotConfig: () => void
  /**
   * #271 — the brand row's 3-dot menu deletes a bot from HERE now (the bottom-right
   * pencil is gone). Same host call + same landing as `BotConfigView`, so the shell
   * hands over the one callback that leaves a deleted bot's context behind.
   * Optional: a sidebar rendered without it still compiles and still opens settings.
   */
  onBotDeleted?: (nextSessionId: string, nextBotId?: string) => void
  /** #285 — click avatar to generate prompt for this bot. */
  onGenerateAvatar?: (botId: string) => void
}

export default function LeftSidebar({
  mainView,
  onMainViewChange,
  pluginPageId,
  onOpenSearchArtifact,
  bot,
  bots = [],
  onOpenBotConfig,
  onBotDeleted,
  onGenerateAvatar,
}: LeftSidebarProps): JSX.Element {
  const { message, modal } = App.useApp()
  const { store, dispatch, proactiveUnread, markProactiveRead } = useSession()
  const { settings } = useSettings()
  const { locale } = settings
  const botId = store.activeBotId ?? DEFAULT_BOT_ID

  // ── Channel badge (this bot's external binding, #251) ──
  const [channelBadge, setChannelBadge] = useState<{
    channel: string
    label: string
    connected: boolean
  } | null>(null)
  useEffect(() => {
    let alive = true
    let seq = 0
    const loadBadge = (): void => {
      const mine = ++seq
      void window.api.channels
        .statusForBot(botId)
        .then((raw) => {
          if (!alive || mine !== seq) return
          const ok = raw && typeof raw === 'object' && (raw as { ok?: unknown }).ok === true
          const value = (raw as {
            value?: {
              bound?: boolean
              channel?: string
              connected?: boolean
              label?: { zh?: string; en?: string }
              accounts?: Array<Record<string, unknown>>
            }
          })?.value
          if (!ok || !value?.bound) {
            setChannelBadge(null)
            return
          }
          // A bound shell with no credentials/account yet (user just clicked
          // "Bind") must not paint the sidebar as a configured channel.
          if (
            value.connected !== true &&
            Array.isArray(value.accounts) &&
            value.accounts.length > 0
          ) {
            const configured = value.accounts.some((rawAccount) => {
              if (!rawAccount || typeof rawAccount !== 'object') return false
              const acc = rawAccount as Record<string, unknown>
              if (acc.connected === true) return true
              if (acc.hasToken === true || acc.hasSecret === true || acc.hasAccount === true) return true
              for (const field of ['appIdHint', 'tokenHint', 'username', 'maskedAccount', 'phone']) {
                const v = acc[field]
                if (typeof v === 'string' && v.trim() !== '') return true
              }
              const appId = typeof acc.appId === 'string' ? acc.appId.trim() : ''
              return appId !== '' && !/^[*•·]+$/.test(appId)
            })
            if (!configured) {
              setChannelBadge(null)
              return
            }
          }
          const channel = typeof value.channel === 'string' ? value.channel : ''
          const name =
            ((locale === 'zh' || locale === 'zh-hant') ? value.label?.zh : value.label?.en) ??
            value.label?.en ??
            channel
          setChannelBadge({ channel, label: name, connected: value.connected === true })
        })
        .catch(() => {
          if (alive && mine === seq) setChannelBadge(null)
        })
    }
    setChannelBadge(null)
    loadBadge()
    const unsub = window.api.channels.onChanged?.(() => {
      loadBadge()
    })
    return () => {
      alive = false
      seq++
      if (typeof unsub === 'function') unsub()
    }
  }, [botId, locale])

  // #281 — group sessions by project folder. The grouped result includes mainChat,
  // project groups sorted by label+path, and a Default group last.
  const groupedResult = useMemo(() => groupByProject(store.sessions.map(s => ({
    ...s,
    title: resolveSessionTitle(s.title, locale),
  })), {
    activeSessionId: store.activeSessionId,
    botId,
    locale,
  }), [store.sessions, store.activeSessionId, botId, locale])
  const { groups, defaultGroup } = groupedResult
  const [searchQuery, setSearchQuery] = useState('')
  // #281 — persist expandedGroups in localStorage so collapsing/re-opening sidebar preserves state.
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => {
    try {
      const saved = localStorage.getItem('fatiao.sidebarExpandedGroups.v1')
      if (saved) {
        const arr = JSON.parse(saved) as string[]
        return new Set(arr)
      }
    } catch {
      // safe ignore
    }
    return new Set()
  })
  useEffect(() => {
    try {
      localStorage.setItem('fatiao.sidebarExpandedGroups.v1', JSON.stringify([...expandedGroups]))
    } catch {
      // localStorage may be unavailable
    }
  }, [expandedGroups])
  // Project rename/remove operations
  const [projectRenamePath, setProjectRenamePath] = useState<string | null>(null)
  // #281 — guard against duplicate IPC on Enter+Blur or Escape+Blur; cancelled ref tracks Escape cancel to block blur submit after cancel
  const projectRenameSubmitted = useRef(false)
  const projectRenameCancelled = useRef(false)
  const searchActive = isSearchableQuery(searchQuery)
  // #281 — when searchActive, auto-expand groups containing matching sessions.
  const filteredGroups = searchActive
    ? (groups as ProjectGroup[])
        .map((g: ProjectGroup) => ({ ...g, sessions: g.sessions.filter((s) => sessionTitleMatches(s.title, searchQuery)) }))
        .filter((g: ProjectGroup) => g.sessions.length > 0)
    : groups
  const filteredDefaultGroup = searchActive
    ? { ...defaultGroup, sessions: defaultGroup.sessions.filter((s) => sessionTitleMatches(s.title, searchQuery)) }
    : defaultGroup
  // Auto-expand matching groups during search
  useEffect(() => {
    if (!searchActive) return
    const matchedGroups = new Set<string>()
    for (const g of groups) {
      if (g.sessions.some((s) => sessionTitleMatches(s.title, searchQuery))) {
        matchedGroups.add(g.projectPath)
      }
    }
    // Lane U1 — the Default group is a static, always-expanded section label, so
    // there is no `''` key to auto-expand any more; only named project folders are
    // collapsible state.
    setExpandedGroups(prev => expandGroupsForSearch(prev, matchedGroups))
  }, [searchActive, searchQuery, groups])
  // Flatten for search: all sessions from groups + defaultGroup
  const allSessions = [...(groups as ProjectGroup[]).flatMap((g: ProjectGroup) => g.sessions), ...defaultGroup.sessions]
  const filteredSessions = searchActive
    ? allSessions.filter((s) => sessionTitleMatches(s.title, searchQuery))
    : allSessions
  const closeSearch = (): void => {
    setSearchQuery('')
  }

  /**
   * A search hit can name a session that is no longer in `store.sessions`
   * (deleted in main, evicted by the storage cap, or never adopted in this
   * renderer). Reconcile from the host index and open it when it still exists;
   * otherwise give concise feedback instead of a silent dead click.
   */
  const handleSearchSessionSelect = async (sessionId: string, messageId?: string): Promise<void> => {
    const target = store.sessions.find((s) => s.id === sessionId)
    let targetBotId = target?.botId ?? DEFAULT_BOT_ID
    if (!target) {
      let entry: AdoptIndexEntry | undefined
      try {
        const raw = (await window.api.sessionListIndex()) as unknown
        const envelope = raw as { ok?: boolean; value?: { entries?: unknown[] } } | null
        const rawEntries =
          envelope && envelope.ok !== false && Array.isArray(envelope.value?.entries)
            ? envelope.value.entries
            : Array.isArray(raw)
              ? raw
              : []
        entry = rawEntries.find(
          (candidate): candidate is AdoptIndexEntry =>
            !!candidate &&
            typeof candidate === 'object' &&
            (candidate as AdoptIndexEntry).sessionId === sessionId &&
            (candidate as AdoptIndexEntry).draft !== true,
        )
      } catch {
        entry = undefined
      }
      if (!entry) {
        message.warning(t(locale, 'search.empty'))
        closeSearch()
        return
      }
      const opened = adoptEntryToOpen(entry)
      const entryBotId =
        typeof (entry as AdoptIndexEntry & { botId?: unknown }).botId === 'string'
          ? (entry as AdoptIndexEntry & { botId: string }).botId
          : undefined
      if (entryBotId) targetBotId = entryBotId
      dispatch({
        type: 'session/open',
        sessionId,
        title: opened.title,
        messages: [],
        artifacts: [],
        activate: false,
        ...(entryBotId ? { botId: entryBotId } : {}),
        ...(opened.createdAt !== undefined ? { createdAt: opened.createdAt } : {}),
        ...(opened.projectPath !== undefined ? { projectPath: opened.projectPath } : {}),
        ...(typeof entry.firstMessageAt === 'number' ? { firstMessageAt: entry.firstMessageAt } : {}),
      })
      if (typeof entry.relativeDir === 'string' && entry.relativeDir) {
        const parts = entry.relativeDir.split('/')
        const folderName = parts[parts.length - 1] ?? entry.folderName ?? ''
        const createdDate =
          typeof entry.createdDate === 'string' ? entry.createdDate : (parts[0] ?? '')
        if (folderName) {
          dispatch({
            type: 'session/setDir',
            sessionId,
            sessionDir: entry.relativeDir,
            createdDate,
            folderName,
          })
        }
      }
    }
    if (targetBotId !== (store.activeBotId ?? DEFAULT_BOT_ID)) {
      dispatch({ type: 'session/setActiveBot', botId: targetBotId })
    }
    dispatch({ type: 'session/select', sessionId })
    if (messageId !== undefined) requestMessageJump(sessionId, messageId)
    onMainViewChange('chat')
    closeSearch()
  }

  // One Tab stop per list, Arrow keys inside (see sidebarRowTabIndex above).
  const [rovingRowId, setRovingRowId] = useState<string | null>(null)
  const rovingId = rovingRowId ?? filteredSessions.find((s) => s.id === store.activeSessionId)?.id ?? filteredSessions[0]?.id ?? null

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

  // #281 — project group operations
  const toggleGroupExpand = (projectPath: string) => {
    const next = new Set(expandedGroups)
    if (next.has(projectPath)) {
      next.delete(projectPath)
    } else {
      next.add(projectPath)
    }
    setExpandedGroups(next)
  }

  const startProjectRename = (projectPath: string, currentLabel: string) => {
    projectRenameSubmitted.current = false
    projectRenameCancelled.current = false
    setProjectRenamePath(projectPath)
    setRenameDraft(currentLabel)
  }

  const cancelProjectRename = () => {
    projectRenameCancelled.current = true
    projectRenameSubmitted.current = false
    setProjectRenamePath(null)
  }

  const commitProjectRename = async (projectPath: string, raw: string) => {
    setProjectRenamePath(null)
    projectRenameCancelled.current = false
    const name = acceptRenameTitle(raw)
    if (name == null) return
    try {
      const res = await window.api.sessionRenameProject({ projectPath, name }) as { ok?: boolean; value?: { path?: string; sessionIds?: string[] }; fatiaoCode?: string; message?: string }
      if (!res?.ok) {
        const code = res.fatiaoCode ?? res.message
        message.error(t(locale, code === 'E_PROJECT_RUNNING' ? 'nav.projectRunning' : 'nav.projectOperationFailed'))
        return
      }
      const newPath = res.value?.path ?? null
      const sessionIds = res.value?.sessionIds ?? []
      const oldKey = normalizeProjectPathKey(projectPath)
      // Migrate the normalized expandedGroups key from old path to new path.
      if (newPath && projectRenamePath === projectPath && expandedGroups.has(oldKey)) {
        const newKey = normalizeProjectPathKey(newPath)
        setExpandedGroups(prev => {
          const next = new Set(prev)
          next.delete(oldKey)
          next.add(newKey)
          return next
        })
      }
      // The backend returns disk-backed ids; also include in-memory draft sessions
      // whose normalized project path matches, so no ghost group survives a rename.
      const affected = new Set(sessionIds)
      for (const s of store.sessions) {
        if (s.projectPath && normalizeProjectPathKey(s.projectPath) === oldKey) affected.add(s.id)
      }
      for (const sid of affected) {
        dispatch({ type: 'session/setProjectPath', sessionId: sid, projectPath: newPath })
      }
    } catch {
      message.error(t(locale, 'nav.projectOperationFailed'))
    }
  }

  const requestProjectRemove = async (projectPath: string) => {
    modal.confirm({
      title: t(locale, 'nav.projectRemoveConfirm'),
      okText: t(locale, 'common.delete'),
      okButtonProps: { danger: true },
      cancelText: t(locale, 'common.cancel'),
      onOk: async () => {
        try {
          const res = await window.api.sessionRemoveProject({ projectPath }) as { ok?: boolean; value?: { removed?: true; sessionIds?: string[] }; fatiaoCode?: string; message?: string }
          if (!res?.ok || !res?.value?.removed) {
            const code = res.fatiaoCode ?? res.message
            message.error(t(locale, code === 'E_PROJECT_RUNNING' ? 'nav.projectRunning' : 'nav.projectOperationFailed'))
            return
          }
          const sessionIds = res.value?.sessionIds ?? []
          for (const sid of sessionIds) {
            dispatch({ type: 'session/setProjectPath', sessionId: sid, projectPath: null })
          }
          // Remove from expandedGroups (keys are normalized).
          const key = normalizeProjectPathKey(projectPath)
          setExpandedGroups(prev => {
            if (!prev.has(key)) return prev
            const next = new Set(prev)
            next.delete(key)
            return next
          })
        } catch {
          message.error(t(locale, 'nav.projectOperationFailed'))
        }
      },
    })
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
    // Move across ALL visible session rows in the sidebar list container, not only siblings of current element
    const listContainer = e.currentTarget.closest('.ft-sidebar-list')
    if (!listContainer) return
    const allRows = Array.from(listContainer.querySelectorAll<HTMLElement>('[data-session-id]'))
    const currentIndex = allRows.findIndex(row => row.getAttribute('data-session-id') === id)
    const nextIndex = currentIndex + step
    if (nextIndex < 0 || nextIndex >= allRows.length) return
    const nextRow = allRows[nextIndex]
    setRovingRowId(nextRow.getAttribute('data-session-id') ?? null)
    nextRow.focus()
  }

  /**
   * #271 — the bot's 3-dot menu (right of its name, bot mode only).
   *
   * The bottom-right pencil is gone: `编辑` here is the ONLY bot-settings door in this
   * column, and `删除` is the same destructive action `BotConfigView` offers, built the
   * same way — `canDeleteBot` decides whether it can fire at all (only the last
   * remaining bot is locked), `DELETE_IMPACT_KEYS` spells out the cascade, and the confirm is the
   * THEMED `App.useApp()` `modal`, never the static `Modal.confirm` (which renders
   * outside this `<App>`'s ConfigProvider and paints a light panel on a dark app).
   */
  const activeBotId = bot?.id ?? botId
  const botDeleteAllowed = canDeleteBot(activeBotId, bots)

  const requestBotDelete = useCallback(() => {
    if (!canDeleteBot(activeBotId, bots)) return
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
        const nextBotId = nextBotAfterDelete(activeBotId, bots)
        onBotDeleted?.(mainChatAfterBotDelete(activeBotId, bots), nextBotId || undefined)
      },
    })
  }, [activeBotId, bots, locale, message, modal, onBotDeleted])

  const [publishModalOpen, setPublishModalOpen] = useState(false)
  const [publishFixedSlug, setPublishFixedSlug] = useState<string | undefined>(undefined)

  const handlePublishBot = (botId: string) => {
    setPublishFixedSlug(botId)
    setPublishModalOpen(true)
  }

  const botMenuItems: MenuProps['items'] = [
    {
      key: 'edit',
      icon: <EditOutlined />,
      label: t(locale, 'common.edit'),
    },
    {
      key: 'publish',
      icon: <CloudUploadOutlined />,
      label: t(locale, 'bot.menu.publish'),
    },
    {
      key: 'delete',
      icon: <DeleteOutlined />,
      danger: true,
      // The last remaining bot cannot be deleted, so the item stays on the menu
      // but cannot fire — the label says why, exactly like the disabled
      // danger-zone button in BotConfigView.
      disabled: !botDeleteAllowed,
      label: botDeleteAllowed
        ? t(locale, 'common.delete')
        : t(locale, 'bot.delete.lastLocked'),
    },
  ]

  // Project group menu items: New session (first), Edit name, Remove project
  const projectGroupMenuItems = (): MenuProps['items'] => [
    {
      key: 'new-session',
      icon: <PlusOutlined />,
      label: t(locale, 'nav.newSession'),
    },
    {
      key: 'edit',
      icon: <EditOutlined />,
      label: t(locale, 'nav.projectEdit'),
    },
    {
      key: 'remove',
      icon: <DeleteOutlined />,
      danger: true,
      label: t(locale, 'nav.projectRemove'),
    },
  ]

  return (
    <div className="ft-sidebar">
      <div className="ft-sidebar-brand">
        {/* #264 — the app's mark, not the bot's avatar: the avatar is now a chosen
            monochrome glyph and two presets on one screen read as two products.
            #285 — clickable avatar triggers generation prompt for this bot. */}
        <button
          type="button"
          className="ft-sidebar-avatar-btn"
          title={t(locale, 'bot.avatar.clickToGenerate')}
          aria-label={t(locale, 'bot.avatar.clickToGenerate')}
          onMouseDown={preventSidebarFocus}
          onClick={() => onGenerateAvatar?.(botId)}
        >
          <BotAvatar bot={{ id: botId, name: bot?.name ?? t(locale, 'nav.mainChat'), avatar: bot?.avatar }} size={24} />
        </button>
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
            {bot?.name ?? t(locale, 'nav.mainChat')}
          </Text>
          <Text type="secondary" ellipsis className="ft-sidebar-bot-badge">
            {channelBadge ? (
              <>
                {channelBadge.channel === 'wechat' ? (
                  <WechatOutlined />
                ) : channelBadge.channel === 'qq' ? (
                  <QqOutlined />
                ) : channelBadge.channel === 'telegram' ? (
                  <SendOutlined />
                ) : (
                  <MessageOutlined />
                )}{' '}
                {channelBadge.label}
                <span
                  aria-hidden="true"
                  className={`ft-sidebar-channel-dot${channelBadge.connected ? ' is-connected' : ''}`}
                />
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
        {/* #271 — the bot's 3-dot menu lives HERE, right of its name. It replaces
            the bottom-right pencil: one bot, one menu, both actions in it. */}
        <Dropdown
          trigger={['click']}
          placement="bottomRight"
          menu={{
            items: botMenuItems,
            onClick: ({ key, domEvent }) => {
              domEvent.stopPropagation()
              if (key === 'edit') onOpenBotConfig()
              else if (key === 'publish') handlePublishBot(activeBotId)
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
      </div>

      <div className="ft-sidebar-nav">
        <SearchPanel
          query={searchQuery}
          onQueryChange={setSearchQuery}
          activeSessionId={store.activeSessionId}
          onSelectSession={(sessionId) => {
            void handleSearchSessionSelect(sessionId)
          }}
          onSelectMessage={(sessionId, messageId) => {
            void handleSearchSessionSelect(sessionId, messageId)
          }}
          onSelectArtifact={(q) => {
            onOpenSearchArtifact?.(q)
            closeSearch()
          }}
          onClose={closeSearch}
        />
      </div>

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
          <>
            {/* Project groups */}
            {(filteredGroups as ProjectGroup[]).map((group: ProjectGroup) => {
              const groupPath = group.rawProjectPath ?? group.projectPath
              const isExpanded = expandedGroups.has(group.projectPath)
              return (
                <div key={group.projectPath} className="ft-project-group">
                  {/* Group header: expand/collapse control + label + menu */}
                  <div
                    className="ft-group-row"
                    role="button"
                    tabIndex={0}
                    aria-expanded={isExpanded}
                    onMouseDown={preventSidebarFocus}
                    onClick={(e) => {
                      e.stopPropagation()
                      toggleGroupExpand(group.projectPath)
                    }}
                    onKeyDown={(e) => {
                      if (e.target !== e.currentTarget) return
                      if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
                        e.preventDefault()
                        e.stopPropagation()
                        toggleGroupExpand(group.projectPath)
                      }
                    }}
                  >
                    <span style={{ transform: isExpanded ? 'rotate(90deg)' : 'rotate(0deg)', transition: 'transform var(--ft-ease)', display: 'inline-block', fontSize: 10 }}>▶</span>
                    {projectRenamePath === groupPath ? (
                      <Input
                        size="small"
                        autoFocus
                        value={renameDraft}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        onPressEnter={() => {
                          if (!projectRenameSubmitted.current) {
                            projectRenameSubmitted.current = true
                            commitProjectRename(groupPath, renameDraft)
                          }
                        }}
                        onBlur={() => {
                          if (!projectRenameSubmitted.current && !projectRenameCancelled.current) {
                            commitProjectRename(groupPath, renameDraft)
                          }
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') {
                            e.preventDefault()
                            projectRenameCancelled.current = true
                            cancelProjectRename()
                          }
                          e.stopPropagation()
                        }}
                        onClick={(e) => e.stopPropagation()}
                        aria-label={t(locale, 'nav.projectRenameTitle')}
                        placeholder={t(locale, 'nav.projectRenamePlaceholder')}
                        data-ft-project-rename-input
                      />
                    ) : (
                      <Text ellipsis className="ft-group-label" title={group.label}>{group.label}</Text>
                    )}
                    <Dropdown
                      trigger={['click']}
                      placement="bottomRight"
                      menu={{
                        items: projectGroupMenuItems(),
                        onClick: ({ key, domEvent }) => {
                          domEvent.stopPropagation()
                          if (key === 'new-session') {
                            onMainViewChange('chat')
                            const sid = newSessionId()
                            dispatch({ type: 'session/create', sessionId: sid, botId })
                            dispatch({ type: 'session/setProjectPath', sessionId: sid, projectPath: group.rawProjectPath ?? group.projectPath })
                            focusComposerSoon()
                            return
                          }
                          if (key === 'edit') startProjectRename(group.rawProjectPath ?? group.projectPath, group.label)
                          else if (key === 'remove') requestProjectRemove(group.rawProjectPath ?? group.projectPath)
                        },
                      }}
                    >
                      <Button
                        type="text"
                        size="small"
                        className="ft-group-menu-btn"
                        icon={<MoreOutlined />}
                        title={t(locale, 'common.more')}
                        aria-label={t(locale, 'common.more')}
                        onMouseDown={(e) => e.stopPropagation()}
                        onClick={(e) => e.stopPropagation()}
                      />
                    </Dropdown>
                  </div>
                  {/* Session rows */}
                  {isExpanded && (
                    <div className="ft-group-children">
                      {group.sessions.map((s: SidebarSession) => {
                        const isActive = s.id === store.activeSessionId
                        const isRunning = !!s.running
                        return (
                          <div
                            key={s.id}
                            className={`ft-session-item${isActive ? ' active' : ''}${isRunning ? ' running' : ''}`}
                            data-session-id={s.id}
                            role="button"
                            tabIndex={sidebarRowTabIndex(rovingId === s.id)}
                            aria-current={sidebarAriaCurrent(isActive)}
                            onMouseDown={preventSidebarFocus}
                            onFocus={() => { setKeyboardRowId(s.id); setRovingRowId(s.id) }}
                            onBlur={(e) => handleRowBlur(s.id, e)}
                            onKeyDown={(e) => onSessionRowKeyDown(e, s.id)}
                            onClick={(e) => {
                              e.stopPropagation()
                              dispatch({ type: 'session/select', sessionId: s.id })
                              onMainViewChange('chat')
                              setDeleteConfirmId((current) => nextDeleteConfirmId(current, { type: 'select', sessionId: s.id }))
                              if (renamingId === s.id) return
                              if (projectRenamePath === groupPath) return
                              if (!isComposerFocusSuppressed()) requestComposerFocus()
                            }}
                            onDoubleClick={() => startRename(s.id, resolveSessionTitle(s.title, locale))}
                          >
                            {renamingId === s.id ? (
                              <Input
                                size="small"
                                autoFocus
                                value={renameDraft}
                                onChange={(e) => setRenameDraft(e.target.value)}
                                aria-label={t(locale, 'nav.session.rename')}
                                onPressEnter={(e) => {
                                  // IME: the Enter that confirms a CJK candidate reports keyCode 229 — never commit on it.
                                  if (e.nativeEvent?.isComposing || (e as { keyCode?: number }).keyCode === 229) return
                                  commitRename(s.id, renameDraft)
                                }}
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
                              <Text ellipsis className="ft-session-title" title={resolveSessionTitle(s.title, locale)}>
                                {resolveSessionTitle(s.title, locale)}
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
                                  tabIndex={sidebarDeleteTabIndex(keyboardRowId === s.id)}
                                  onMouseDown={(e) => {
                                    e.stopPropagation()
                                    preventSidebarFocus(e)
                                  }}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                  }}
                                />
                              </Popconfirm>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              )
            })}
            {/* Default group always last; hide if empty after search.
                Lane U1 — the Default header is a STATIC section label: it is always
                expanded, carries no chevron, and is not a button (nothing to toggle). */}
            {filteredDefaultGroup.sessions.length > 0 && (
              <div className="ft-project-group">
                <div className="ft-group-row ft-group-row--static" data-ft-default-group-header="1">
                  <Text ellipsis className="ft-group-label ft-group-label--default" type="secondary">{t(locale, 'nav.projectDefault')}</Text>
                </div>
                <div className="ft-group-children">
                  {filteredDefaultGroup.sessions.map((s: SidebarSession) => {
                    const isActive = s.id === store.activeSessionId
                    const isRunning = !!s.running
                    return (
                      <div
                        key={s.id}
                        className={`ft-session-item${isActive ? ' active' : ''}${isRunning ? ' running' : ''}`}
                        data-session-id={s.id}
                        role="button"
                        tabIndex={sidebarRowTabIndex(rovingId === s.id)}
                        aria-current={sidebarAriaCurrent(isActive)}
                        onMouseDown={preventSidebarFocus}
                        onFocus={() => { setKeyboardRowId(s.id); setRovingRowId(s.id) }}
                        onBlur={(e) => handleRowBlur(s.id, e)}
                        onKeyDown={(e) => onSessionRowKeyDown(e, s.id)}
                        onClick={(e) => {
                          e.stopPropagation()
                          dispatch({ type: 'session/select', sessionId: s.id })
                          onMainViewChange('chat')
                          setDeleteConfirmId((current) => nextDeleteConfirmId(current, { type: 'select', sessionId: s.id }))
                          if (renamingId === s.id) return
                          if (!isComposerFocusSuppressed()) requestComposerFocus()
                        }}
                        onDoubleClick={() => startRename(s.id, resolveSessionTitle(s.title, locale))}
                      >
                        {renamingId === s.id ? (
                          <Input
                            size="small"
                            autoFocus
                            value={renameDraft}
                            onChange={(e) => setRenameDraft(e.target.value)}
                            aria-label={t(locale, 'nav.session.rename')}
                            onPressEnter={(e) => {
                              // IME: the Enter that confirms a CJK candidate reports keyCode 229 — never commit on it.
                              if (e.nativeEvent?.isComposing || (e as { keyCode?: number }).keyCode === 229) return
                              commitRename(s.id, renameDraft)
                            }}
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
                          <Text ellipsis className="ft-session-title" title={resolveSessionTitle(s.title, locale)}>
                            {resolveSessionTitle(s.title, locale)}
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
                              tabIndex={sidebarDeleteTabIndex(keyboardRowId === s.id)}
                              onMouseDown={(e) => {
                                e.stopPropagation()
                                preventSidebarFocus(e)
                              }}
                              onClick={(e) => {
                                e.stopPropagation()
                              }}
                            />
                          </Popconfirm>
                        )}
                      </div>
                    )
                  })}
                </div>
              </div>
            )}
          </>
        )}
      </div>

      <div className="ft-sidebar-footer">
        <div className="ft-footer-action-scroll">
          <HostSlotOutlet name="sidebar.footer.action" />
        </div>
        {/* #271 — the bottom-right pencil is GONE: 机器人设置 and 删除机器人 are the
            brand row's 3-dot menu now (one bot, one menu). The window Settings page
            stays on the rail, so this column still owns no app-global entry point. */}
      </div>
      {publishModalOpen && (
        <WorkshopUploadButton
          kind="bot"
          items={[
            {
              slug: activeBotId,
              name: bot?.name ?? t(locale, 'nav.mainChat'),
              description: bot?.soul ?? '',
            },
          ]}
          open={publishModalOpen}
          onClose={() => setPublishModalOpen(false)}
          fixedSlug={publishFixedSlug}
          hideTrigger
          onNeedAgreement={(url) => void window.api.workshopOpenExternal({ url })}
        />
      )}
    </div>
  )
}
