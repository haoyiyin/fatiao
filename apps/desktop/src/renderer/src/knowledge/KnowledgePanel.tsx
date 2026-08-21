import { useState, useCallback, useEffect, useRef, type MouseEvent } from 'react'
import { Button, Input, Empty, Typography, App, Space, Spin } from 'antd'
import { PlusOutlined, DeleteOutlined, EditOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import KnowledgeDetail from './KnowledgeDetail'
import type { ApiResult, KB } from './kbTypes'

const { Text } = Typography

const api = (): Window['api'] => (window as unknown as Window).api

export default function KnowledgePanel(): JSX.Element {
  const { modal, message: msg } = App.useApp()
  const { settings } = useSettings()
  const { locale } = settings
  const [kbs, setKbs] = useState<KB[]>([])
  const [loading, setLoading] = useState(false)
  const [createName, setCreateName] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const skipRenameBlur = useRef(false)

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const res = (await api().kbList()) as ApiResult<KB[]> | undefined
      if (!res) {
        msg.error(t(locale, 'skills.loadError'))
        return
      }
      if (!res.ok) {
        msg.error(res.message || t(locale, 'skills.loadError'))
        return
      }
      if (!Array.isArray(res.value)) {
        msg.error(t(locale, 'skills.loadError'))
        return
      }
      setKbs(res.value)
    } catch {
      msg.error(t(locale, 'skills.loadError'))
    } finally {
      setLoading(false)
    }
  }, [locale, msg])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => {
    const off = api().onKbProgress(() => {
      void refresh()
    })
    return off
  }, [refresh])

  useEffect(() => {
    const hasPending = kbs.some((kb) => kb.files.some((f) => f.status === 'pending'))
    if (!hasPending) return
    const id = setInterval(() => {
      void refresh()
    }, 2000)
    return () => clearInterval(id)
  }, [kbs, refresh])

  useEffect(() => {
    if (selectedId && !kbs.some((k) => k.id === selectedId)) {
      setSelectedId(null)
    }
  }, [kbs, selectedId])

  const handleCreate = async () => {
    const name = createName.trim()
    if (!name) {
      msg.warning(t(locale, 'kb.nameRequired'))
      return
    }
    try {
      const res = (await api().kbCreate(name)) as ApiResult<unknown>
      if (res?.ok) {
        setCreateName('')
        await refresh()
      } else {
        msg.error(res?.message || t(locale, 'skills.loadError'))
      }
    } catch {
      msg.error(t(locale, 'skills.loadError'))
    }
  }

  const startRename = (kb: KB, e: MouseEvent) => {
    e.stopPropagation()
    skipRenameBlur.current = false
    setRenamingId(kb.id)
    setRenameValue(kb.name)
  }

  const commitRename = async (kb: KB) => {
    const name = renameValue.trim()
    setRenamingId(null)
    if (!name || name === kb.name) return
    try {
      const res = (await api().kbRename(kb.id, name)) as ApiResult<unknown>
      if (res?.ok) {
        await refresh()
      } else {
        msg.error(res?.message || t(locale, 'skills.loadError'))
      }
    } catch {
      msg.error(t(locale, 'skills.loadError'))
    }
  }

  const handleDelete = (kb: KB, e: MouseEvent) => {
    e.stopPropagation()
    modal.confirm({
      title: t(locale, 'kb.deleteConfirmTitle'),
      content: t(locale, 'kb.deleteConfirmBody', { name: kb.name }),
      okText: t(locale, 'common.delete'),
      cancelText: t(locale, 'common.cancel'),
      okButtonProps: { danger: true },
      centered: true,
      onOk: async () => {
        try {
          const res = (await api().kbRemove(kb.id)) as ApiResult<unknown>
          if (res?.ok) {
            if (selectedId === kb.id) setSelectedId(null)
            await refresh()
          } else {
            msg.error(res?.message || t(locale, 'skills.loadError'))
          }
        } catch {
          msg.error(t(locale, 'skills.loadError'))
        }
      },
    })
  }

  const selected = selectedId ? kbs.find((k) => k.id === selectedId) : undefined
  if (selected) {
    return (
      <KnowledgeDetail
        key={selected.id}
        kb={selected}
        onBack={() => setSelectedId(null)}
        onRefresh={refresh}
      />
    )
  }

  return (
    <div className="ft-auto-panel ft-skills-panel">
      <div className="ft-skills-header">
        <Text strong style={{ fontSize: 14, color: 'var(--ft-text-title)' }}>
          {t(locale, 'kb.title')}
        </Text>
        <Space.Compact>
          <Input
            size="small"
            style={{ width: 220 }}
            placeholder={t(locale, 'kb.createPlaceholder')}
            value={createName}
            onChange={(e) => setCreateName(e.target.value)}
            onPressEnter={() => void handleCreate()}
          />
          <Button
            size="small"
            type="primary"
            icon={<PlusOutlined />}
            onClick={() => void handleCreate()}
            title={t(locale, 'kb.create')}
            aria-label={t(locale, 'kb.create')}
          />
        </Space.Compact>
      </div>

      <div className="ft-skills-body">
        {loading && kbs.length === 0 ? (
          <div style={{ display: 'flex', justifyContent: 'center', marginTop: 40 }}>
            <Spin />
          </div>
        ) : !loading && kbs.length === 0 ? (
          <Empty description={t(locale, 'kb.empty')} style={{ marginTop: 40 }} />
        ) : (
          <div className="ft-auto-list">
            {kbs.map((kb) => (
              <div
                key={kb.id}
                className="ft-auto-item"
                role="button"
                tabIndex={0}
                style={{ cursor: 'pointer' }}
                onClick={() => {
                  if (renamingId === kb.id) return
                  setSelectedId(kb.id)
                }}
                onKeyDown={(e) => {
                  if ((e.key === 'Enter' || e.key === ' ') && renamingId !== kb.id) {
                    e.preventDefault()
                    setSelectedId(kb.id)
                  }
                }}
              >
                <div className="ft-auto-item-body">
                  {renamingId === kb.id ? (
                    <Input
                      size="small"
                      autoFocus
                      value={renameValue}
                      placeholder={t(locale, 'kb.renamePlaceholder')}
                      onChange={(e) => setRenameValue(e.target.value)}
                      onClick={(e) => e.stopPropagation()}
                      onPressEnter={() => void commitRename(kb)}
                      onBlur={() => {
                        if (skipRenameBlur.current) {
                          skipRenameBlur.current = false
                          return
                        }
                        void commitRename(kb)
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                          e.stopPropagation()
                          skipRenameBlur.current = true
                          setRenamingId(null)
                        }
                      }}
                    />
                  ) : (
                    <div className="ft-auto-item-name">{kb.name}</div>
                  )}
                  <div className="ft-auto-item-meta">
                    {t(locale, 'kb.files')}: {kb.files.length}
                  </div>
                </div>
                <Space size={4} onClick={(e) => e.stopPropagation()}>
                  <Button
                    type="text"
                    size="small"
                    icon={<EditOutlined />}
                    title={t(locale, 'kb.rename')}
                    aria-label={t(locale, 'kb.rename')}
                    onClick={(e) => startRename(kb, e)}
                  />
                  <Button
                    type="text"
                    size="small"
                    danger
                    icon={<DeleteOutlined />}
                    title={t(locale, 'common.delete')}
                    aria-label={`${t(locale, 'common.delete')} ${kb.name}`}
                    onClick={(e) => handleDelete(kb, e)}
                  />
                </Space>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
