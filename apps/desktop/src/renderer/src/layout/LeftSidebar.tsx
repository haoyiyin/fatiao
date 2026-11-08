import {
  type FocusEvent as ReactFocusEvent,
  type MouseEvent as ReactMouseEvent,
  useEffect,
  useRef,
  useState,
} from 'react'
import { Button, App, Input, Popconfirm, Typography, Spin } from 'antd'
import { isBackgroundSessionId } from '../state/sessionCap'
import {
  PlusOutlined,
  MessageOutlined,
  LineChartOutlined,
  DeleteOutlined,
  SettingOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  ThunderboltOutlined,
  ClockCircleOutlined,
  ApiOutlined,
  BulbOutlined,
  FolderOpenOutlined,
  SearchOutlined,
} from '@ant-design/icons'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { MAIN_CHAT_ID, newSessionId } from '../state/mainChat'
import { buildSidebarRows } from '../state/sidebarRows'
import { subscribeLocales, t } from '../i18n/i18n'
import { isComposerFocusSuppressed, requestComposerFocus, setComposerFocusSuppressed } from '../chat/composerFocus'
import logo from '../assets/logo.png'
import { HostSlotOutlet } from '../slots/SlotHost'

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
 * QA-1026 §6 — the ONE pending-row label rule, extracted as a pure function so
 * `state/sessionTitleLocale.selfcheck.mjs` can drive it in plain node.
 *
 * A session that has never been sent carries `title: ''` (see
 * `makeSession()` in state/SessionContext.tsx): the label is resolved HERE, at
 * render time, where the plugin locale packs' `hostLocales` overlays are
 * guaranteed to be registered. Baking the string at session-create time froze
 * the zh/en base value (`New chat`) into the row for ja/ko/ru/ar/vi/es/zh-hant.
 * A real (persisted / renamed / first-message) title always wins verbatim.
 */
export function resolveSessionTitle(title: string | null | undefined, locale: string): string {
  const raw = typeof title === 'string' ? title : ''
  return raw.length > 0 ? raw : t(locale, 'nav.newSession')
}

/**
 * D2 (sidebar unreachable by keyboard) — the ONE key→activation mapping.
 *
 * Kept inline in this file because the lane may only touch three files (a fourth
 * module would be needed otherwise): `sidebarKeyboard.selfcheck.mjs` extracts this
 * block, imports it for real under tsx, and drives it with plain event objects — so
 * a behaviour mutation in the mapping goes red, not just a source-text drift.
 * Space is `' '`; `'Spacebar'` is the legacy spelling older engines/tests send.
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

/**
 * Arrow-key step inside the session list: -1 up, +1 down, 0 = not a list-navigation key.
 * Kept pure so the selfcheck can drive it without a DOM.
 */
export function sidebarRowMove(key: string): -1 | 0 | 1 {
  if (key === 'ArrowDown') return 1
  if (key === 'ArrowUp') return -1
  return 0
}

/** aria-current value: `'true'` on the ONE active row, absent (`undefined`) otherwise. */
export function sidebarAriaCurrent(active: boolean): 'true' | undefined {
  return active ? 'true' : undefined
}

/**
 * tabindex of a session row's Delete button.
 *
 * `-1` unless that row currently holds focus: CSS `opacity: 0` / `pointer-events: none`
 * hides the pixels but does NOT remove the button from the Tab order (measured: 21
 * invisible Deletes before the composer). Once the row is focused the CSS
 * `:focus-within` rule reveals it and this returns 0, so Tab from the row reaches it.
 */
export function sidebarDeleteTabIndex(rowFocused: boolean): 0 | -1 {
  return rowFocused ? 0 : -1
}

/**
 * The slice of a React keyboard event this lane needs. Structural on purpose: it
 * lets the selfcheck pass a plain object instead of mounting React, and React's
 * `KeyboardEvent<HTMLDivElement>` is assignable to it (target/currentTarget/preventDefault).
 */
export interface SidebarRowKeyEvent {
  key: string
  target: object | null
  currentTarget: { click: () => void }
  preventDefault: () => void
}

/**
 * Shared key handler for nav rows and session rows.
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
 * The slice of a DOM node this lane needs to upgrade a plugin-drawn nav row. Structural
 * on purpose: `sidebarKeyboard.selfcheck.mjs` drives the REAL function with a plain stub,
 * so the wiring is asserted behaviourally, not by grepping for attribute names.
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
 * contract as the host rows in this file.
 *
 * Packs are out of this lane's file set, and two of the nine destinations (Automation,
 * Knowledge Base) are bare `<div className="ft-nav-item" onClick>` with no role and no
 * tabindex; without this the measured `navFocusable === navTotal` can never hold (it was
 * 1 of 9). A row that ALREADY declares a role (every host row above, plus the
 * Agents/tavern packs) is only kept in sync for `aria-current` and returns false, so it
 * is never wired twice (two keydown listeners would activate twice on one keypress).
 *
 * The caller attaches the key handler when this returns true. Returns nothing else and
 * never styles anything: role/tabindex/aria-current only.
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
  collapsed: boolean
  mainView: 'chat' | 'activity' | 'ideas' | 'skills' | 'plugins' | 'automation' | 'settings' | 'knowledge' | 'plugin' | 'library'
  /** Which plugin page is on screen (several packs register one) — nav items use
   *  it to highlight only themselves. */
  pluginPageId?: string
  onMainViewChange: (v: 'chat' | 'activity' | 'ideas' | 'skills' | 'plugins' | 'automation' | 'settings' | 'knowledge' | 'plugin' | 'library') => void
  /** The gear is a *close* affordance once Settings is already open — the remembered
   *  view it must return to lives in AppShell, so the sidebar can only ask it to close. */
  onCloseSettings?: () => void
  onToggleCollapse: () => void
  /** issue #233: an artifact search hit opens the Library seeded with the query. */
  onOpenSearchArtifact?: (query: string) => void
}

export default function LeftSidebar({ collapsed, mainView, onMainViewChange, onCloseSettings, onToggleCollapse, pluginPageId, onOpenSearchArtifact }: LeftSidebarProps): JSX.Element {
  const { message } = App.useApp()
  const { store, dispatch, proactiveUnread, markProactiveRead } = useSession()
  const { settings } = useSettings()
  const { locale } = settings

  // Steam account badge (sidebar footer). The host decides entitlement — paid
  // accounts only — so the renderer just stays silent when nothing comes back.
  const [steamAccount, setSteamAccount] = useState<{
    steamId64: string
    name?: string
    avatarDataUrl?: string
  } | null>(null)
  useEffect(() => {
    let alive = true
    void window.api
      .steamProfile()
      .then((res) => {
        const r = res as {
          ok?: boolean
          value?: { entitled?: boolean; steamId64?: string; name?: string; avatarDataUrl?: string }
        }
        const v = r?.ok ? r.value : undefined
        if (alive && v?.entitled && v.steamId64) {
          setSteamAccount({ steamId64: v.steamId64, name: v.name, avatarDataUrl: v.avatarDataUrl })
        }
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [])

  const steamBadge = steamAccount ? (
    <div className="ft-steam-account" title={steamAccount.name ?? 'Steam'}>
      {steamAccount.avatarDataUrl ? (
        <img
          className="ft-steam-avatar"
          src={steamAccount.avatarDataUrl}
          alt={steamAccount.name ?? 'Steam'}
        />
      ) : (
        <span className="ft-steam-avatar ft-steam-avatar--empty" />
      )}
      {steamAccount.name ? (
        <Text ellipsis className="ft-steam-name">
          {steamAccount.name}
        </Text>
      ) : null}
    </div>
  ) : null
  // 侧栏会话列表的筛选/排序全部交给纯函数 state/sidebarRows（spec §3 A6）：主 chat 单独
  // 返回、不进列表；auto_sess_* 与未发送草稿不进列表；plugin_sess_* 截断后排在最后。
  // 可见集合与原内联实现一致，只是行内渲染仍拿 Session。
  const { rows: sidebarRows } = buildSidebarRows(store.sessions, { activeSessionId: store.activeSessionId })
  // QA-1026 §6: pending rows have no title of their own, so the label is resolved
  // per render (never stored). The row element below still renders the raw
  // `{s.title}` of this projection — no JS truncation, the CSS ellipsis is the cap.
  const sessions = sidebarRows.map((s) => ({ ...s, title: resolveSessionTitle(s.title, locale) }))
  // issue #233: sidebar search. The icon opens an input; while a query is present
  // the visible session rows are ALSO filtered by title (local substring matcher),
  // and the panel lists host hits (sessions / messages / artifacts) live.
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const searchActive = searchOpen && isSearchableQuery(searchQuery)
  const filteredSessions = searchActive
    ? sessions.filter((s) => sessionTitleMatches(s.title, searchQuery))
    : sessions
  const closeSearch = (): void => {
    setSearchOpen(false)
    setSearchQuery('')
  }
  // The ONE session row that is a Tab stop. Null means "follow the active session",
  // so the list always has exactly one entrance and the composer stays a few Tabs away.
  const [rovingRowId, setRovingRowId] = useState<string | null>(null)
  // D2b (regression from D2): giving EVERY row tabIndex={0} put one Tab stop per
  // session — measured 26 rows, composer at Tab stop #101. Roving tabindex restores
  // the standard list contract: one stop for the whole list, Arrow keys move inside.
  const rovingId = rovingRowId ?? sessions.find((s) => s.id === store.activeSessionId)?.id ?? sessions[0]?.id ?? null

  // …and because the locale packs register AFTER the first paint, repaint when an
  // overlay lands: otherwise a ja/ko/ru/ar/vi/es/zh-hant user keeps seeing the
  // English fallback until some unrelated state change happens to re-render.
  const [, setLocaleTick] = useState(0)
  useEffect(() => subscribeLocales(() => setLocaleTick((v) => v + 1)), [])

  /**
   * Composer 聚焦序列：点击后焦点会留在侧栏控件上，必须先 blur 再显式要求 composer
   * 拿光标（粘贴型 composer：focus 不在 textarea 上就没法直接贴）。
   * 原 `handleNewTask` 的序列，现在主 chat / 新建会话两条路径共用。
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

  /** 侧栏第一项「Fatiao」＝主 chat：选中那个固定会话，回到聊天面。 */
  const handleMainChat = () => {
    // 主 chat 行由开机状态保证存在（SessionContext.createInitialState），所以选中即可。
    dispatch({ type: 'session/select', sessionId: MAIN_CHAT_ID })
    onMainViewChange('chat')
    // #165：进来了，未读小圆点就该消失（消息本身已经在主 chat 里）。
    markProactiveRead()
    focusComposerSoon()
  }

  /**
   * 会话区右侧的 `+`（spec §0.3）：新建一个独立上下文的会话（等同 Muse 的 side chat），
   * 进库即选中 — 不再回到 hero，hero 那条路径交给「Fatiao」主 chat。
   */
  const handleNewSession = () => {
    onMainViewChange('chat')
    dispatch({ type: 'session/create', sessionId: newSessionId() })
    focusComposerSoon()
  }

  /**
   * mousedown default moves keyboard focus to the clicked control.
   * preventDefault stops that steal so composer can take caret after click.
   */
  const preventSidebarFocus = (e: ReactMouseEvent) => {
    if (e.button !== 0) return
    e.preventDefault()
  }

  // Inline rename (W1-A): double-click the row title → Input seeded with the
  // current title. Enter commits, blur commits, Escape cancels.
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null)
  // D2: which session row currently holds keyboard focus. The Delete button is out
  // of the tab order (tabIndex=-1) until its own row is focused, so Tab on a focused
  // row reaches Delete and then leaves the row — instead of walking 21 invisible
  // Delete buttons before the composer. CSS cannot change tabindex, hence the state.
  const [keyboardRowId, setKeyboardRowId] = useState<string | null>(null)
  const handleRowBlur = (sessionId: string, e: ReactFocusEvent<HTMLDivElement>) => {
    // Focus moving between children of the same row (title -> Delete) is not a blur.
    const next = e.relatedTarget
    if (next instanceof Node && e.currentTarget.contains(next)) return
    setKeyboardRowId((current) => (current === sessionId ? null : current))
  }

  // D2: two of the nine nav destinations (Automation, Knowledge Base) are drawn by
  // PLUGIN PACKS as a plain <div className="ft-nav-item"> with onClick only, and this
  // lane may not edit packs. Without help those two destinations stay unreachable by
  // keyboard (measured: navFocusable 1 of 9, the one hit being the Agents row). So the
  // host upgrades such rows IN PLACE — role, tabindex, aria-current from the pack's own
  // `active` class, and a keydown that CLICKS the row (the same route as its onClick,
  // not a copy). Rows that already declare role (every host row in this file, plus the
  // Agents/tavern packs) are skipped, so nothing is ever wired twice. The
  // MutationObserver covers the plugin UI loader, which registers after first paint.
  const sidebarRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const root = sidebarRef.current
    if (!root) return
    const upgradeRows = (): void => {
      root.querySelectorAll<HTMLElement>('.ft-nav-item').forEach((el) => {
        if (!upgradeSidebarPackNavRow(el)) return
        // Same handler the host rows use (Enter/Space -> preventDefault + click), so
        // the key mapping and the activation route exist exactly once in this file.
        el.addEventListener('keydown', (e) => {
          sidebarRowKeyDown({
            key: e.key,
            target: e.target,
            currentTarget: el, // click() -> the pack's own onClick, not a copy
            preventDefault: () => e.preventDefault(), // Space must not scroll the sidebar
          })
        })
      })
    }
    upgradeRows()
    const observer = new MutationObserver(upgradeRows)
    observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] })
    return () => observer.disconnect()
  }, [collapsed])
  useEffect(() => {
    setDeleteConfirmId((current) => nextDeleteConfirmId(current, { type: 'active-change', sessionId: store.activeSessionId }))
  }, [store.activeSessionId])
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
    // While the rename Input is open the composer focus machinery must stand
    // down: the dblclick's own clicks already started ChatComposer's focus
    // retry loop; without suppression it keeps ticking and steals focus back
    // after the Input mounts → onBlur → silent instant cancel (frame trace
    // 2026-10-12: input focus t+199ms, composer steal t+207ms, close t+222ms).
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
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur()
      }
      requestComposerFocus()
      window.setTimeout(() => requestComposerFocus(), 0)
      window.setTimeout(() => requestComposerFocus(), 50)
      window.setTimeout(() => requestComposerFocus(), 150)
    }
  }

  // D2: the main-chat nav row is "current" only when the chat view shows the fixed
  // main session — the same predicate the `active` class below uses.
  const mainChatActive = mainView === 'chat' && store.activeSessionId === MAIN_CHAT_ID

  if (collapsed) {
    const collapsedUnfoldBtn = (
      <Button
        size="small"
        type="text"
        icon={<MenuUnfoldOutlined />}
        onMouseDown={preventSidebarFocus}
        onClick={onToggleCollapse}
        title={t(locale, 'nav.sider.expand')}
        aria-label={t(locale, 'nav.sider.expand')}
        className="ft-sider-collapse-btn"
      />
    )
    return (
      <div ref={sidebarRef} className="ft-sidebar ft-sidebar--collapsed">
        <div className="ft-sidebar-collapsed">
          <div className="ft-sidebar-collapsed-brand">
            {window.api.platform !== 'darwin' ? collapsedUnfoldBtn : null}
          </div>
          {window.api.platform === 'darwin' ? collapsedUnfoldBtn : null}
          <div style={{ marginTop: 16 }}>
            {/* 收起态的主 chat 按钮（取代旧的「新建任务」+ 号）：与展开态顶部第一项同一条路径。 */}
            <Button
              type="text"
              icon={<MessageOutlined />}
              onMouseDown={preventSidebarFocus}
              onClick={handleMainChat}
              style={mainView === 'chat' && store.activeSessionId === MAIN_CHAT_ID ? { color: 'var(--ft-accent)' } : undefined}
              title={t(locale, 'nav.mainChat')}
              aria-label={t(locale, 'nav.mainChat')}
            />
          </div>
          <div style={{ marginTop: 4 }}>
            {/* 活动页（热力图 + 统计 + 动态时间线）。 */}
            <Button
              type="text"
              icon={<LineChartOutlined />}
              onMouseDown={preventSidebarFocus}
              onClick={() => onMainViewChange('activity')}
              style={mainView === 'activity' ? { color: 'var(--ft-accent)' } : undefined}
              title={t(locale, 'nav.activity')}
              aria-label={t(locale, 'nav.activity')}
            />
          </div>
          <div style={{ marginTop: 4 }}>
            {/* 灵感页（本轮只有占位）。 */}
            <Button
              type="text"
              icon={<BulbOutlined />}
              onMouseDown={preventSidebarFocus}
              onClick={() => onMainViewChange('ideas')}
              style={mainView === 'ideas' ? { color: 'var(--ft-accent)' } : undefined}
              title={t(locale, 'nav.ideas')}
              aria-label={t(locale, 'nav.ideas')}
            />
          </div>
          {/* 资源库（issue #192）：issue #212 起排在灵感之后、插件与技能之前。 */}
          <div style={{ marginTop: 4 }}>
            <Button
              type="text"
              icon={<FolderOpenOutlined />}
              onMouseDown={preventSidebarFocus}
              onClick={() => onMainViewChange('library')}
              style={mainView === 'library' ? { color: 'var(--ft-accent)' } : undefined}
              title={t(locale, 'nav.library')}
              aria-label={t(locale, 'nav.library')}
            />
          </div>
          <div style={{ marginTop: 4 }}>
            <Button
              type="text"
              icon={<ApiOutlined />}
              onMouseDown={preventSidebarFocus}
              onClick={() => onMainViewChange('plugins')}
              style={mainView === 'plugins' ? { color: 'var(--ft-accent)' } : undefined}
              title={t(locale, 'nav.plugins')}
              aria-label={t(locale, 'nav.plugins')}
            />
          </div>
          <div style={{ marginTop: 4 }}>
            <Button
              type="text"
              icon={<ThunderboltOutlined />}
              onMouseDown={preventSidebarFocus}
              onClick={() => onMainViewChange('skills')}
              style={mainView === 'skills' ? { color: 'var(--ft-accent)' } : undefined}
              title={t(locale, 'nav.skills')}
              aria-label={t(locale, 'nav.skills')}
            />
          </div>
          <div className="ft-nav-items-scroll">
            <HostSlotOutlet name="shell.nav.item" owner={{ onMainViewChange, mainView, collapsed, preventSidebarFocus, pluginPageId }} />
          </div>
        </div>
        <div className="ft-sidebar-footer">
          {steamBadge}
          <div className="ft-footer-action-scroll">
            <HostSlotOutlet name="sidebar.footer.action" />
          </div>
          <Button
            type="text"
            icon={<SettingOutlined />}
            className="ft-sidebar-settings-btn"
            onMouseDown={preventSidebarFocus}
            onClick={() => (mainView === 'settings' && onCloseSettings ? onCloseSettings() : onMainViewChange('settings'))}
            style={mainView === 'settings' ? { color: 'var(--ft-accent)' } : undefined}
            title={t(locale, 'nav.settings')}
            aria-label={t(locale, 'nav.settings')}
          />
        </div>
      </div>
    )
  }

  return (
    <>
      <div ref={sidebarRef} className="ft-sidebar">
        <div className="ft-sidebar-brand">
          <img
            src={logo}
            alt="fatiao"
            className="ft-sidebar-logo"
          />
          <Button
            size="small"
            type="text"
            icon={<MenuFoldOutlined />}
            onMouseDown={preventSidebarFocus}
            onClick={onToggleCollapse}
            title={t(locale, 'nav.sider.collapse')}
            aria-label={t(locale, 'nav.sider.collapse')}
            className="ft-sider-collapse-btn"
          />
        </div>
        <div className="ft-sidebar-nav">
          <div
            className={`ft-nav-item${mainChatActive ? ' active' : ''}`}
            role="button"
            tabIndex={0}
            aria-current={sidebarAriaCurrent(mainChatActive)}
            onMouseDown={preventSidebarFocus}
            onClick={handleMainChat}
            onKeyDown={sidebarRowKeyDown}
          >
            <MessageOutlined className="ft-nav-icon" />
            {/* 主 chat 就叫 Fatiao（zh/en 同写，产品决定 §0.1）：固定会话、上下文永久累加。 */}
            <Text>{t(locale, 'nav.mainChat')}</Text>
            {/* #165 主动消息：用户不在主 chat 时收到一条，就在这行点一个小圆点。
                只用现有样式变量（--ft-accent / --ft-radius-*），不新建 css；
                aria-label 用主 chat 的名字，屏幕阅读器不会读到一个无名小点。 */}
            {proactiveUnread && (
              <span
                data-testid="proactive-unread-dot"
                aria-label={t(locale, 'nav.mainChat')}
                title={t(locale, 'nav.mainChat')}
                style={{
                  marginLeft: 'auto',
                  width: 6,
                  height: 6,
                  flexShrink: 0,
                  borderRadius: '50%',
                  background: 'var(--ft-accent)',
                  boxShadow: '0 0 0 2px var(--ft-accent-muted)',
                }}
              />
            )}
          </div>
          <div
            className={`ft-nav-item${mainView === 'activity' ? ' active' : ''}`}
            role="button"
            tabIndex={0}
            aria-current={sidebarAriaCurrent(mainView === 'activity')}
            onMouseDown={preventSidebarFocus}
            onClick={() => onMainViewChange('activity')}
            onKeyDown={sidebarRowKeyDown}
          >
            <LineChartOutlined className="ft-nav-icon" />
            <Text>{t(locale, 'nav.activity')}</Text>
          </div>
          <div
            className={`ft-nav-item${mainView === 'ideas' ? ' active' : ''}`}
            role="button"
            tabIndex={0}
            aria-current={sidebarAriaCurrent(mainView === 'ideas')}
            onMouseDown={preventSidebarFocus}
            onClick={() => onMainViewChange('ideas')}
            onKeyDown={sidebarRowKeyDown}
          >
            <BulbOutlined className="ft-nav-icon" />
            <Text>{t(locale, 'nav.ideas')}</Text>
          </div>
          {/* 资源库（issue #192）：issue #212 起排在灵感之后、插件与技能之前。 */}
          <div
            className={`ft-nav-item${mainView === 'library' ? ' active' : ''}`}
            role="button"
            tabIndex={0}
            aria-current={sidebarAriaCurrent(mainView === 'library')}
            onMouseDown={preventSidebarFocus}
            onClick={() => onMainViewChange('library')}
            onKeyDown={sidebarRowKeyDown}
          >
            <FolderOpenOutlined className="ft-nav-icon" />
            <Text>{t(locale, 'nav.library')}</Text>
          </div>
          <div
            className={`ft-nav-item${mainView === 'plugins' ? ' active' : ''}`}
            role="button"
            tabIndex={0}
            aria-current={sidebarAriaCurrent(mainView === 'plugins')}
            onMouseDown={preventSidebarFocus}
            onClick={() => onMainViewChange('plugins')}
            onKeyDown={sidebarRowKeyDown}
          >
            <ApiOutlined className="ft-nav-icon" />
            <Text>{t(locale, 'nav.plugins')}</Text>
          </div>
          <div
            className={`ft-nav-item${mainView === 'skills' ? ' active' : ''}`}
            role="button"
            tabIndex={0}
            aria-current={sidebarAriaCurrent(mainView === 'skills')}
            onMouseDown={preventSidebarFocus}
            onClick={() => onMainViewChange('skills')}
            onKeyDown={sidebarRowKeyDown}
          >
            <ThunderboltOutlined className="ft-nav-icon" />
            <Text>{t(locale, 'nav.skills')}</Text>
          </div>
          <div className="ft-nav-items-scroll">
            <HostSlotOutlet name="shell.nav.item" owner={{ onMainViewChange, mainView, collapsed, preventSidebarFocus, pluginPageId }} />
          </div>
        </div>
        {/* 会话区标题行（spec §0.3 / §3 A7）：左「会话」，右侧一个 `+` = 新建独立上下文的会话。 */}
        <div
          className="ft-sidebar-list-header"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            padding: '8px 12px 2px',
          }}
        >
          <Text type="secondary" style={{ fontSize: 13 }}>
            {t(locale, 'nav.sessions')}
          </Text>
          <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
            {/* issue #233: icon-only search control with an accessible name — the
                input expands below it. Toggling off clears the query. */}
            <Button
              size="small"
              type="text"
              icon={<SearchOutlined />}
              className="ft-sidebar-search-btn"
              onMouseDown={preventSidebarFocus}
              onClick={() => (searchOpen ? closeSearch() : setSearchOpen(true))}
              style={searchOpen ? { color: 'var(--ft-accent)' } : undefined}
              title={t(locale, 'search.open')}
              aria-label={t(locale, 'search.open')}
              aria-expanded={searchOpen}
            />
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
        </div>
        {searchOpen ? (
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
        ) : null}
        <div className="ft-sidebar-list">
          {filteredSessions.length === 0 ? (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                padding: '16px 8px'
              }}
            >
              <Text type="secondary" style={{ fontSize: 13 }}>{t(locale, searchActive ? 'search.empty' : 'nav.emptyTasks')}</Text>
            </div>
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
                  onKeyDown={(e) => {
                    const step = sidebarRowMove(e.key)
                    if (step !== 0) {
                      // Move focus inside the list instead of letting the browser scroll it.
                      e.preventDefault()
                      const i = filteredSessions.findIndex((x) => x.id === s.id)
                      const next = filteredSessions[i + step]
                      if (next) {
                        setRovingRowId(next.id)
                        const el = e.currentTarget.parentElement?.querySelector<HTMLElement>(
                          `[data-session-id="${next.id}"]`,
                        )
                        el?.focus()
                      }
                      return
                    }
                    sidebarRowKeyDown(e)
                  }}
                  onClick={() => {
                    dispatch({ type: 'session/select', sessionId: s.id })
                    onMainViewChange('chat')
                    setDeleteConfirmId((current) => nextDeleteConfirmId(current, { type: 'select', sessionId: s.id }))
                    // Row state owns focus suppression; do not schedule a retry
                    // that can outlive this click and steal rename input focus.
                    if (renamingId === s.id) return
                    requestComposerFocus()
                    clearSessionFocusTimer()
                    sessionFocusTimer.current = window.setTimeout(() => {
                      sessionFocusTimer.current = null
                      if (!isComposerFocusSuppressed()) requestComposerFocus()
                    }, 50)
                  }}
                >
                  {/* Flat sweep (round 2, user item #11): the row is the title and nothing else.
                      No chat-bubble icon, no timestamp line — the session start time now lives
                      on the transcript's first line (chat/MessageList.tsx `ft-session-started-at`).
                      Rename Input / running spinner / delete Popconfirm are untouched. */}
                  <div style={{ flex: 1, minWidth: 0 }}>
                    {renamingId === s.id ? (
                      <Input
                        size="small"
                        autoFocus
                        value={renameDraft}
                        onMouseDown={(e) => e.stopPropagation()}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        onPressEnter={() => commitRename(s.id, renameDraft)}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') {
                            e.stopPropagation()
                            cancelRename()
                          }
                        }}
                        onBlur={() => commitRename(s.id, renameDraft)}
                      />
                    ) : (
                      // Session titles are user data, not UI chrome: under an RTL locale the row
                      // inherits direction:rtl and, with unicode-bidi:normal, a long LTR title
                      // ellipsizes at its left edge, so its first characters disappear (measured
                      // on ar: scrollWidth 153 > clientWidth 147 with computed direction:rtl,
                      // "Write a 600 word essay a" rendered as "...ite a 600 word essay a").
                      // dir="auto" lets each title pick its own base direction from its first
                      // strong character, so Arabic titles stay right-aligned and Latin titles
                      // keep their head and lose only the tail.
                      <Text
                        ellipsis
                        dir="auto"
                        className="ft-session-title"
                        title={t(locale, 'nav.session.rename')}
                        onDoubleClick={(e) => {
                          e.stopPropagation()
                          startRename(s.id, s.title)
                        }}
                      >
                        {s.title}
                      </Text>
                    )}
                  </div>
                  {isRunning ? (
                    <span
                      className="ft-session-spinner"
                      role="status"
                      aria-label={t(locale, 'chat.running')}
                      title={t(locale, 'chat.running')}
                    >
                      <Spin size="small" />
                    </span>
                  ) : (
                    <Popconfirm
                      open={deleteConfirmId === s.id}
                      onOpenChange={(open) => {
                        setDeleteConfirmId((current) => nextDeleteConfirmId(current, { type: open ? 'open' : 'close', sessionId: s.id }))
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
                        // D2: out of the tab order until its own row is hovered or
                        // focused (the CSS rule reveals it on :hover / :focus-within).
                        // CSS can hide the pixels but cannot remove a button from the
                        // Tab walk — that is what put 21 invisible Deletes before the
                        // composer.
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
        <div className="ft-sidebar-footer">
          {steamBadge}
          <div className="ft-footer-action-scroll">
            <HostSlotOutlet name="sidebar.footer.action" />
          </div>
          <Button
            type="text"
            icon={<SettingOutlined />}
            className="ft-sidebar-settings-btn"
            onMouseDown={preventSidebarFocus}
            onClick={() => (mainView === 'settings' && onCloseSettings ? onCloseSettings() : onMainViewChange('settings'))}
            style={mainView === 'settings' ? { color: 'var(--ft-accent)' } : undefined}
            title={t(locale, 'nav.settings')}
            aria-label={t(locale, 'nav.settings')}
          />
        </div>
      </div>
    </>
  )
}
