import { type MouseEvent as ReactMouseEvent, useEffect, useRef, useState } from 'react'
import { Button, App, Input, Popconfirm, Typography, Spin } from 'antd'
import { isBackgroundSessionId, MAX_BACKGROUND_SESSIONS } from '../state/sessionCap'
import {
  PlusOutlined,
  MessageOutlined,
  DeleteOutlined,
  BorderOutlined,
  SettingOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  ThunderboltOutlined,
  ClockCircleOutlined,
  ApiOutlined,
} from '@ant-design/icons'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import { isComposerFocusSuppressed, requestComposerFocus, setComposerFocusSuppressed } from '../chat/composerFocus'
import { isHistoryRow } from '../state/sessionAdopt'
import logo from '../assets/logo.png'
import { HostSlotOutlet } from '../slots/SlotHost'

const { Text } = Typography

import { acceptRenameTitle, buildTitleUiEventPayload } from './sessionRename'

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

interface LeftSidebarProps {
  collapsed: boolean
  mainView: 'chat' | 'skills' | 'plugins' | 'automation' | 'settings' | 'knowledge' | 'plugin'
  /** Which plugin page is on screen (several packs register one) — nav items use
   *  it to highlight only themselves. */
  pluginPageId?: string
  onMainViewChange: (v: 'chat' | 'skills' | 'plugins' | 'automation' | 'settings' | 'knowledge' | 'plugin') => void
  onToggleCollapse: () => void
}

export default function LeftSidebar({ collapsed, mainView, onMainViewChange, onToggleCollapse, pluginPageId }: LeftSidebarProps): JSX.Element {
  const { message } = App.useApp()
  const { store, dispatch } = useSession()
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
  // Automation history sessions live under automation→history, not task list.
  // Never-sent drafts (no disk identity, no messages) are not history either:
  // attaching a file must not add a "新建任务" row. Automation plugin runs
  // (plugin_sess_*) DO show, but only the newest MAX_BACKGROUND_SESSIONS so the
  // list stays bounded; disk keeps every run.
  const ordered = store.sessions
    .filter((s) => !s.id.startsWith('auto_sess_') && isHistoryRow(s))
    .sort((a, b) => b.updatedAt - a.updatedAt)
  const backgroundRows = ordered.filter((s) => isBackgroundSessionId(s.id)).slice(0, MAX_BACKGROUND_SESSIONS)
  const sessions = [...ordered.filter((s) => !isBackgroundSessionId(s.id)), ...backgroundRows].sort(
    (a, b) => b.updatedAt - a.updatedAt,
  )

  const handleNewTask = () => {
    // Nav click leaves activeElement on the sidebar control. Blur + explicit
    // composer request so TextArea gets a live caret (paste-only = focus not on textarea).
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur()
    }
    dispatch({ type: 'session/clearActive' })
    onMainViewChange('chat')
    // Already on hero: NewTaskPage does not remount — must re-request focus.
    requestComposerFocus()
    window.setTimeout(() => requestComposerFocus(), 0)
    window.setTimeout(() => requestComposerFocus(), 50)
    window.setTimeout(() => requestComposerFocus(), 150)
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

  /**
   * Host QA 1023 §4 — row-level Stop.
   *
   * While a session runs, its row used to swap the delete Popconfirm for the
   * spinner, so the row had NO control at all and the only way to kill a
   * runaway run was the composer's Stop — which is not even on screen once the
   * user is browsing history. This issues the SAME stop action the composer's
   * Stop issues: `window.api.agentCancel` → `agent:cancel` → `cancelAgentRun`
   * (abort the run, hold the queue). No new IPC and no second cancel path.
   *
   * Nothing is cleared optimistically here on purpose. Main maps the aborted
   * controller to a `cancelled` terminal event, and the bridge's terminal
   * handler is what writes `running:false` for this session (`syncSessionBusy`,
   * per-session — so it works for a background row too) and appends the
   * localized `chat.cancelled` notice. That is exactly the path the composer's
   * Stop relies on; clearing the flag here would also hide the composer's own
   * Stop button before main had actually stopped, i.e. it would remove the
   * user's second attempt at exactly the moment the first might not have landed.
   *
   * The row is a click-to-select surface, so the click must not bubble: stopping
   * a run should not also switch the active session out from under the user.
   */
  const handleStopSession = (e: ReactMouseEvent, sessionId: string): void => {
    e.stopPropagation()
    void window.api
      .agentCancel({ sessionId })
      .catch((err: unknown) => console.warn('[sidebar] stop session failed', sessionId, err))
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
      <div className="ft-sidebar ft-sidebar--collapsed">
        <div className="ft-sidebar-collapsed">
          <div className="ft-sidebar-collapsed-brand">
            {window.api.platform !== 'darwin' ? collapsedUnfoldBtn : null}
          </div>
          {window.api.platform === 'darwin' ? collapsedUnfoldBtn : null}
          <div style={{ marginTop: 16 }}>
            <Button
              type="text"
              icon={<PlusOutlined />}
              onMouseDown={preventSidebarFocus}
              onClick={handleNewTask}
              title={t(locale, 'nav.newTask')}
              aria-label={t(locale, 'nav.newTask')}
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
            onClick={() => onMainViewChange('settings')}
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
      <div className="ft-sidebar">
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
            className={`ft-nav-item${mainView === 'chat' && !store.activeSessionId ? ' active' : ''}`}
            onMouseDown={preventSidebarFocus}
            onClick={handleNewTask}
          >
            <PlusOutlined className="ft-nav-icon" />
            <Text>{t(locale, 'nav.newTask')}</Text>
          </div>
          <div
            className={`ft-nav-item${mainView === 'plugins' ? ' active' : ''}`}
            onMouseDown={preventSidebarFocus}
            onClick={() => onMainViewChange('plugins')}
          >
            <ApiOutlined className="ft-nav-icon" />
            <Text>{t(locale, 'nav.plugins')}</Text>
          </div>
          <div
            className={`ft-nav-item${mainView === 'skills' ? ' active' : ''}`}
            onMouseDown={preventSidebarFocus}
            onClick={() => onMainViewChange('skills')}
          >
            <ThunderboltOutlined className="ft-nav-icon" />
            <Text>{t(locale, 'nav.skills')}</Text>
          </div>
          <div className="ft-nav-items-scroll">
            <HostSlotOutlet name="shell.nav.item" owner={{ onMainViewChange, mainView, collapsed, preventSidebarFocus, pluginPageId }} />
          </div>
        </div>
        <div className="ft-sidebar-list">
          {sessions.length === 0 ? (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                padding: '16px 8px'
              }}
            >
              <Text type="secondary" style={{ fontSize: 13 }}>{t(locale, 'nav.emptyTasks')}</Text>
            </div>
          ) : (
            sessions.map((s) => {
              const isActive = s.id === store.activeSessionId
              const isRunning = !!s.running
              return (
                <div
                  key={s.id}
                  className={`ft-session-item${isActive ? ' active' : ''}${isRunning ? ' running' : ''}`}
                  onMouseDown={preventSidebarFocus}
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
                  <MessageOutlined className="ft-session-icon" />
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
                    <Text type="secondary" className="ft-session-meta">
                      {new Date(s.updatedAt).toLocaleString(locale ?? 'zh-CN')}
                    </Text>
                  </div>
                  {/* Host QA 1023 §4: the spinner, the stop control and the
                      delete control are THREE INDEPENDENT children now. The old
                      `isRunning ? spinner : delete` swap meant a running row
                      exposed no button at all (h07 probe: no <button> child), so
                      a user browsing history had to hunt for the composer to
                      kill a runaway run, and could not even delete the row.
                      The spinner stays unconditional-when-running: it is the
                      only "this row is live" signal. Delete keeps its guard —
                      it still refuses while running (nav.err.running /
                      E_SESSION_RUNNING) rather than being hidden. */}
                  {isRunning ? (
                    <span
                      className="ft-session-spinner"
                      role="status"
                      aria-label={t(locale, 'chat.running')}
                      title={t(locale, 'chat.running')}
                    >
                      <Spin size="small" />
                    </span>
                  ) : null}
                  {isRunning ? (
                    <Button
                      type="text"
                      size="small"
                      className="ft-session-stop"
                      icon={<BorderOutlined />}
                      aria-label={t(locale, 'chat.stop')}
                      title={t(locale, 'chat.stop')}
                      onMouseDown={(e) => {
                        e.stopPropagation()
                        preventSidebarFocus(e)
                      }}
                      onClick={(e) => handleStopSession(e, s.id)}
                      style={{ marginLeft: 4 }}
                    />
                  ) : null}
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
            onClick={() => onMainViewChange('settings')}
            style={mainView === 'settings' ? { color: 'var(--ft-accent)' } : undefined}
            title={t(locale, 'nav.settings')}
            aria-label={t(locale, 'nav.settings')}
          />
        </div>
      </div>
    </>
  )
}
