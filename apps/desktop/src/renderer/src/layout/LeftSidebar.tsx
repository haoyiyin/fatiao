import { type MouseEvent as ReactMouseEvent, useEffect, useState } from 'react'
import { Button, App, Typography, Spin } from 'antd'
import { isBackgroundSessionId, MAX_BACKGROUND_SESSIONS } from '../state/sessionCap'
import {
  PlusOutlined,
  MessageOutlined,
  DeleteOutlined,
  SettingOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  BookOutlined,
  ClockCircleOutlined,
  ApiOutlined,
} from '@ant-design/icons'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import { requestComposerFocus } from '../chat/composerFocus'
import { isHistoryRow } from '../state/sessionAdopt'
import logo from '../assets/logo.png'
import { HostSlotOutlet } from '../slots/SlotHost'

const { Text } = Typography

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
  const { modal, message } = App.useApp()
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

  const handleDeleteSession = (sessionId: string) => {
    const target = store.sessions.find((s) => s.id === sessionId)
    if (target?.running) {
      message.error(t(locale, 'nav.err.running'))
      return
    }
    const userSessions = store.sessions.filter((s) => !isBackgroundSessionId(s.id))
    const goesToHero =
      userSessions.length <= 1 ||
      (store.activeSessionId === sessionId && userSessions.length === 1)
    modal.confirm({
      title: t(locale, 'common.deleteConfirm'),
      okText: t(locale, 'common.delete'),
      cancelText: t(locale, 'common.cancel'),
      okButtonProps: { danger: true },
      // In-page modal keeps Electron window focus (unlike window.confirm OS dialog).
      centered: true,
      onOk: async () => {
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
      },
    })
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
              icon={<BookOutlined />}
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
            <BookOutlined className="ft-nav-icon" />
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
                    requestComposerFocus()
                    window.setTimeout(() => requestComposerFocus(), 50)
                  }}
                >
                  <MessageOutlined className="ft-session-icon" />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <Text ellipsis className="ft-session-title">
                      {s.title}
                    </Text>
                    <Text type="secondary" className="ft-session-meta">
                      {new Date(s.updatedAt).toLocaleString(locale ?? 'zh-CN')}
                    </Text>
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
                        handleDeleteSession(s.id)
                      }}
                      style={{ marginLeft: 4 }}
                    />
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
