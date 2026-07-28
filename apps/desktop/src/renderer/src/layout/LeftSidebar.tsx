import { useState } from 'react'
import { Button, Typography } from 'antd'
import {
  PlusOutlined,
  MessageOutlined,
  DeleteOutlined,
  ThunderboltOutlined,
  SettingOutlined
} from '@ant-design/icons'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import SettingsDrawer from './SettingsDrawer'

const { Text, Title } = Typography

interface LeftSidebarProps {
  collapsed: boolean
  mainView: 'chat' | 'automation'
  onMainViewChange: (v: 'chat' | 'automation') => void
}

export default function LeftSidebar({ collapsed, mainView, onMainViewChange }: LeftSidebarProps): JSX.Element {
  const { store, dispatch } = useSession()
  const { settings } = useSettings()
  const { locale } = settings
  const [settingsOpen, setSettingsOpen] = useState(false)

  const sessions = [...store.sessions].sort((a, b) => b.updatedAt - a.updatedAt)

  const handleNewTask = () => {
    dispatch({ type: 'session/clearActive' })
    onMainViewChange('chat')
  }

  if (collapsed) {
    return (
      <>
        <div className="ft-sidebar-collapsed">
          <MessageOutlined className="ft-collapsed-brand" />
          <div style={{ marginTop: 8 }}>
            <Button
              type="text"
              icon={<PlusOutlined />}
              onClick={handleNewTask}
            />
          </div>
          <div style={{ marginTop: 4 }}>
            <Button
              type="text"
              icon={<ThunderboltOutlined />}
              onClick={() => onMainViewChange('automation')}
              style={mainView === 'automation' ? { color: 'var(--ft-accent)' } : undefined}
            />
          </div>
        </div>
        <Button
          type="text"
          icon={<SettingOutlined />}
          onClick={() => setSettingsOpen(true)}
          style={{ display: 'block', margin: '0 auto' }}
          title={t(locale, 'nav.settings')}
        />
        <SettingsDrawer open={settingsOpen} onClose={() => setSettingsOpen(false)} />
      </>
    )
  }

  return (
    <>
      <div className="ft-sidebar">
        <div className="ft-sidebar-brand">
          <Title level={4} className="ft-sidebar-brand-title">
            发条
          </Title>
        </div>
        <div className="ft-sidebar-new">
          <Button
            type="primary"
            icon={<PlusOutlined />}
            block
            onClick={handleNewTask}
          >
            {t(locale, 'nav.newTask')}
          </Button>
        </div>
        <div className="ft-sidebar-section">{t(locale, 'nav.automation')}</div>
        <div className="ft-sidebar-nav">
          <div
            className={`ft-nav-item${mainView === 'automation' ? ' active' : ''}`}
            onClick={() => onMainViewChange('automation')}
          >
            <ThunderboltOutlined className="ft-nav-icon" />
            <Text>{t(locale, 'nav.automation')}</Text>
          </div>
        </div>
        <div className="ft-sidebar-section">{t(locale, 'nav.history')}</div>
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
              return (
                <div
                  key={s.id}
                  className={`ft-session-item${isActive ? ' active' : ''}`}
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
                          dispatch({ type: 'session/delete', sessionId: s.id })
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
