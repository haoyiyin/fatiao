import { useState } from 'react'
import { Button, Typography } from 'antd'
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
    // Drop focus from this nav button so remounted NewTaskPage textarea can take caret.
    // Otherwise: no blinking caret, keys go nowhere, paste still works until focus settles.
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur()
    }
    dispatch({ type: 'session/clearActive' })
    onMainViewChange('chat')
  }

  if (collapsed) {
    return (
      <>
        <div className="ft-sidebar-collapsed">
          <Button
            size="small"
            type="text"
            icon={<MenuUnfoldOutlined />}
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
              onClick={handleNewTask}
              title={t(locale, 'nav.newTask')}
              aria-label={t(locale, 'nav.newTask')}
            />
          </div>
          <div style={{ marginTop: 4 }}>
            <Button
              type="text"
              icon={<ApartmentOutlined />}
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
            onClick={onToggleCollapse}
            title={t(locale, 'nav.sider.collapse')}
            aria-label={t(locale, 'nav.sider.collapse')}
            className="ft-sider-collapse-btn"
          />
        </div>
        <div className="ft-sidebar-nav">
          <div
            className={`ft-nav-item${mainView === 'chat' && !store.activeSessionId ? ' active' : ''}`}
            onClick={handleNewTask}
          >
            <PlusOutlined className="ft-nav-icon" />
            <Text>{t(locale, 'nav.newTask')}</Text>
          </div>
          <div
            className={`ft-nav-item${mainView === 'workflows' ? ' active' : ''}`}
            onClick={() => onMainViewChange('workflows')}
          >
            <ApartmentOutlined className="ft-nav-icon" />
            <Text>{t(locale, 'nav.workflows')}</Text>
          </div>
          <div
            className={`ft-nav-item${mainView === 'skills' ? ' active' : ''}`}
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
                  onClick={() => {
                    dispatch({ type: 'session/select', sessionId: s.id })
                    onMainViewChange('chat')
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
                      onClick={(e) => {
                        e.stopPropagation()
                        if (window.confirm(t(locale, 'common.deleteConfirm'))) {
                          void (async () => {
                            try {
                              await window.api.sessionDeleteDir({ sessionId: s.id })
                            } catch {
                              // best-effort, ignore failure
                            }
                            dispatch({ type: 'session/delete', sessionId: s.id })
                          })()
                        }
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
