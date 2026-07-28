import { useState } from 'react'
import { Button, Typography } from 'antd'
import { PlusOutlined, MessageOutlined, DeleteOutlined, CodeOutlined } from '@ant-design/icons'
import { useSession } from '../state/SessionContext'
import LegacyScriptsDrawer from '../legacy/LegacyScriptsDrawer'

const { Text, Title } = Typography

interface LeftSidebarProps {
  collapsed: boolean
}

export default function LeftSidebar({ collapsed }: LeftSidebarProps): JSX.Element {
  const { store, dispatch } = useSession()
  const [scriptsOpen, setScriptsOpen] = useState(false)

  const sessions = [...store.sessions].sort((a, b) => b.updatedAt - a.updatedAt)

  if (collapsed) {
    return (
      <>
        <div style={{ padding: '12px 0', textAlign: 'center' }}>
          <MessageOutlined style={{ fontSize: 20, color: '#1677ff' }} />
          <div style={{ marginTop: 8 }}>
            <Button
              type="text"
              icon={<PlusOutlined />}
              onClick={() => dispatch({ type: 'session/create' })}
            />
          </div>
        </div>
        <Button
          type="text"
          icon={<CodeOutlined />}
          onClick={() => setScriptsOpen(true)}
          style={{ display: 'block', margin: '0 auto' }}
          title="脚本"
        />
        <LegacyScriptsDrawer open={scriptsOpen} onClose={() => setScriptsOpen(false)} />
      </>
    )
  }

  return (
    <>
      <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
        <div style={{ padding: '12px 16px 4px' }}>
          <Title level={4} style={{ margin: 0 }}>
            发条
          </Title>
        </div>
        <div style={{ padding: '0 16px 12px' }}>
          <Button
            type="primary"
            icon={<PlusOutlined />}
            block
            onClick={() => dispatch({ type: 'session/create' })}
          >
            新建会话
          </Button>
        </div>
        <div style={{ padding: '8px 16px 0' }}>
          <Text type="secondary" style={{ fontSize: 12 }}>
            历史会话
          </Text>
        </div>
        <div style={{ flex: 1, overflow: 'auto', padding: '4px 8px' }}>
          {sessions.length === 0 ? (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                padding: '16px 8px'
              }}
            >
              <Text type="secondary" style={{ fontSize: 13 }}>暂无会话</Text>
            </div>
          ) : (
            sessions.map((s) => {
              const isActive = s.id === store.activeSessionId
              return (
                <div
                  key={s.id}
                  onClick={() => dispatch({ type: 'session/select', sessionId: s.id })}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    padding: '6px 8px 6px 12px',
                    borderRadius: 6,
                    cursor: 'pointer',
                    marginBottom: 2,
                    background: isActive ? '#e6f4ff' : 'transparent',
                    color: isActive ? '#1677ff' : undefined
                  }}
                >
                  <MessageOutlined style={{ marginRight: 8, fontSize: 12, flexShrink: 0 }} />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <Text
                      ellipsis
                      style={{
                        fontSize: 13,
                        fontWeight: isActive ? 500 : undefined,
                        display: 'block'
                      }}
                    >
                      {s.title}
                    </Text>
                    <Text
                      type="secondary"
                      style={{ fontSize: 11, display: 'block' }}
                    >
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
                        if (window.confirm('删除后不可恢复')) {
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
        <div style={{ padding: '4px 16px 12px', borderTop: '1px solid #f0f0f0' }}>
          <Button
            icon={<CodeOutlined />}
            block
            onClick={() => setScriptsOpen(true)}
          >
            脚本
          </Button>
        </div>
      </div>
      <LegacyScriptsDrawer open={scriptsOpen} onClose={() => setScriptsOpen(false)} />
    </>
  )
}
