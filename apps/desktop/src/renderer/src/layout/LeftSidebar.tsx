import { useState, type MouseEvent as ReactMouseEvent } from 'react'
import { Button, Modal, Typography } from 'antd'
import {
  PlusOutlined,
  MessageOutlined,
  DeleteOutlined,
  ApartmentOutlined,
  SettingOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  BookOutlined
} from '@ant-design/icons'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import SettingsDrawer from './SettingsDrawer'
import { requestComposerFocus } from '../chat/composerFocus'
import logo from '../assets/logo.png'

const { Text } = Typography

interface LeftSidebarProps {
  collapsed: boolean
  mainView: 'chat' | 'workflows' | 'skills'
  onMainViewChange: (v: 'chat' | 'workflows' | 'skills') => void
  onToggleCollapse: () => void
}

export default function LeftSidebar({ collapsed, mainView, onMainViewChange, onToggleCollapse }: LeftSidebarProps): JSX.Element {
  const { store, dispatch } = useSession()
  const { settings } = useSettings()
  const { locale } = settings
  const [settingsOpen, setSettingsOpen] = useState(false)

  const sessions = [...store.sessions].sort((a, b) => b.updatedAt - a.updatedAt)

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
    const goesToHero =
      store.sessions.length <= 1 ||
      (store.activeSessionId === sessionId && store.sessions.length === 1)
    Modal.confirm({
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
              icon={<ApartmentOutlined />}
              onMouseDown={preventSidebarFocus}
              onClick={() => onMainViewChange('workflows')}
              style={mainView === 'workflows' ? { color: 'var(--ft-accent)' } : undefined}
              title={t(locale, 'nav.workflows')}
              aria-label={t(locale, 'nav.workflows')}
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
        </div>
        <Button
          type="text"
          icon={<SettingOutlined />}
          onMouseDown={preventSidebarFocus}
          onClick={() => setSettingsOpen(true)}
          style={{ display: 'block', margin: '0 auto' }}
          title={t(locale, 'nav.settings')}
          aria-label={t(locale, 'nav.settings')}
        />
        <SettingsDrawer open={settingsOpen} onClose={() => setSettingsOpen(false)} />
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
            className={`ft-nav-item${mainView === 'workflows' ? ' active' : ''}`}
            onMouseDown={preventSidebarFocus}
            onClick={() => onMainViewChange('workflows')}
          >
            <ApartmentOutlined className="ft-nav-icon" />
            <Text>{t(locale, 'nav.workflows')}</Text>
          </div>
          <div
            className={`ft-nav-item${mainView === 'skills' ? ' active' : ''}`}
            onMouseDown={preventSidebarFocus}
            onClick={() => onMainViewChange('skills')}
          >
            <BookOutlined className="ft-nav-icon" />
            <Text>{t(locale, 'nav.skills')}</Text>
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
          <Button
            icon={<SettingOutlined />}
            block
            onMouseDown={preventSidebarFocus}
            onClick={() => setSettingsOpen(true)}
          >
            {t(locale, 'nav.settings')}
          </Button>
        </div>
      </div>
      <SettingsDrawer open={settingsOpen} onClose={() => setSettingsOpen(false)} />
    </>
  )
}
