import { type MouseEvent as ReactMouseEvent } from 'react'
import { Button, App, Typography } from 'antd'
import {
  PlusOutlined,
  MessageOutlined,
  DeleteOutlined,
  SettingOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  BookOutlined,
  ClockCircleOutlined,
  ReadOutlined,
  ApiOutlined,
} from '@ant-design/icons'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import { requestComposerFocus } from '../chat/composerFocus'
import logo from '../assets/logo.png'
import { HostSlotOutlet } from '../slots/SlotHost'

const { Text } = Typography

interface LeftSidebarProps {
  collapsed: boolean
  mainView: 'chat' | 'skills' | 'plugins' | 'automation' | 'settings' | 'knowledge'
  onMainViewChange: (v: 'chat' | 'skills' | 'plugins' | 'automation' | 'settings' | 'knowledge') => void
  onToggleCollapse: () => void
}

export default function LeftSidebar({ collapsed, mainView, onMainViewChange, onToggleCollapse }: LeftSidebarProps): JSX.Element {
  const { modal } = App.useApp()
  const { store, dispatch } = useSession()
  const { settings } = useSettings()
  const { locale } = settings

  // Automation history sessions live under 自动化→历史, not task list
  const sessions = store.sessions
    .filter((s) => !s.id.startsWith('auto_sess_'))
    .sort((a, b) => b.updatedAt - a.updatedAt)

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
    const userSessions = store.sessions.filter((s) => !s.id.startsWith('auto_sess_'))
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
        try {
          await window.api.sessionDeleteDir({ sessionId })
        } catch {
          // best-effort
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
    return (
      <>
        <div className="ft-sidebar-collapsed">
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
          <img
            src={logo}
            alt=""
            className="ft-sidebar-logo ft-sidebar-logo-collapsed"
          />
          <div style={{ marginTop: 8 }}>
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
              icon={<ReadOutlined />}
              onMouseDown={preventSidebarFocus}
              onClick={() => onMainViewChange('knowledge')}
              style={mainView === 'knowledge' ? { color: 'var(--ft-accent)' } : undefined}
              title={t(locale, 'nav.knowledge')}
              aria-label={t(locale, 'nav.knowledge')}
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
          <div style={{ marginTop: 4 }}>
            <Button
              type="text"
              icon={<ClockCircleOutlined />}
              onMouseDown={preventSidebarFocus}
              onClick={() => onMainViewChange('automation')}
              style={mainView === 'automation' ? { color: 'var(--ft-accent)' } : undefined}
              title={t(locale, 'nav.automation')}
              aria-label={t(locale, 'nav.automation')}
            />
          </div>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4 }}>
          <HostSlotOutlet name="sidebar.footer.action" />
          <Button
            type="text"
            icon={<SettingOutlined />}
            onMouseDown={preventSidebarFocus}
            onClick={() => onMainViewChange('settings')}
            style={{ display: 'block', margin: '0 auto', color: mainView === 'settings' ? 'var(--ft-accent)' : undefined }}
            title={t(locale, 'nav.settings')}
            aria-label={t(locale, 'nav.settings')}
          />
        </div>
      </>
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
            className={`ft-nav-item${mainView === 'knowledge' ? ' active' : ''}`}
            onMouseDown={preventSidebarFocus}
            onClick={() => onMainViewChange('knowledge')}
          >
            <ReadOutlined className="ft-nav-icon" />
            <Text>{t(locale, 'nav.knowledge')}</Text>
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
          <div
            className={`ft-nav-item${mainView === 'automation' ? ' active' : ''}`}
            onMouseDown={preventSidebarFocus}
            onClick={() => onMainViewChange('automation')}
          >
            <ClockCircleOutlined className="ft-nav-icon" />
            <Text>{t(locale, 'nav.automation')}</Text>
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
                      {new Date(s.updatedAt).toLocaleString('zh-CN')}
                    </Text>
                  </div>
                  {isActive && (
                    <Button
                      type="text"
                      size="small"
                      icon={<DeleteOutlined />}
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
          <HostSlotOutlet name="sidebar.footer.action" />
          <Button
            icon={<SettingOutlined />}
            block
            onMouseDown={preventSidebarFocus}
            onClick={() => onMainViewChange('settings')}
            style={mainView === 'settings' ? { color: 'var(--ft-accent)' } : undefined}
          >
            {t(locale, 'nav.settings')}
          </Button>
        </div>
      </div>
    </>
  )
}
