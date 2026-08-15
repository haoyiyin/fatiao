import { useState, useCallback, useEffect } from 'react'
import { Button, Input, List, Empty, Typography, App, Space, Tag, Collapse } from 'antd'
import { PlusOutlined, DeleteOutlined, UploadOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t, type MessageKey } from '../i18n/i18n'

const { Text } = Typography

type KBFileStatus = 'pending' | 'done' | 'error'
type KbServiceState = 'idle' | 'booting' | 'ready' | 'failed'

interface KBFile {
  id: string
  name: string
  ext: string
  size: number
  status: KBFileStatus
  error?: string
  chunks?: number
  ingestedAt?: string
}

interface KB {
  id: string
  name: string
  createdAt: string
  files: KBFile[]
}

interface KbStatus {
  state: KbServiceState
  modelsReady?: boolean
  error?: string
}

type ApiResult<T> = { ok: true; value: T } | { ok: false; message: string; fatiaoCode?: string }

const api = (): Window['api'] => (window as unknown as Window).api

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

const fileStatusColor: Record<KBFileStatus, string> = {
  pending: 'default',
  done: 'success',
  error: 'error',
}

export default function KnowledgePanel(): JSX.Element {
  const { modal, message: msg } = App.useApp()
  const { settings } = useSettings()
  const { locale } = settings
  const [kbs, setKbs] = useState<KB[]>([])
  const [loading, setLoading] = useState(false)
  const [createName, setCreateName] = useState('')
  const [service, setService] = useState<KbStatus | null>(null)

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

  const refreshStatus = useCallback(async () => {
    try {
      const res = (await api().kbStatus()) as ApiResult<KbStatus>
      if (res?.ok && res.value) {
        setService({ state: res.value.state, modelsReady: res.value.modelsReady, error: res.value.error })
      }
    } catch {
      // best-effort
    }
  }, [])

  useEffect(() => {
    void refresh()
    void refreshStatus()
  }, [refresh, refreshStatus])

  useEffect(() => {
    const off = api().onKbProgress(() => {
      void refresh()
      void refreshStatus()
    })
    return off
  }, [refresh, refreshStatus])

  useEffect(() => {
    const hasPending = kbs.some((kb) => kb.files.some((f) => f.status === 'pending'))
    if (!hasPending) return
    const id = setInterval(() => {
      void refresh()
      void refreshStatus()
    }, 2000)
    return () => clearInterval(id)
  }, [kbs, refresh, refreshStatus])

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

  const handleUpload = async (kb: KB) => {
    try {
      const r = (await api().kbAddFiles(kb.id)) as ApiResult<unknown>
      if (r && r.ok === false) {
        msg.error(r.message || t(locale, 'kb.uploadFailed'))
      }
    } catch {
      msg.error(t(locale, 'kb.uploadFailed'))
    }
  }

  const handleDelete = (kb: KB) => {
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

  const handleRemoveFile = (kb: KB, f: KBFile) => {
    modal.confirm({
      title: t(locale, 'kb.deleteFileConfirmTitle'),
      content: t(locale, 'kb.deleteFileConfirmBody', { name: f.name }),
      okText: t(locale, 'common.delete'),
      cancelText: t(locale, 'common.cancel'),
      okButtonProps: { danger: true },
      centered: true,
      onOk: async () => {
        try {
          const res = (await api().kbRemoveFile(kb.id, f.id)) as ApiResult<unknown>
          if (res?.ok) {
            msg.success(t(locale, 'automation.deleteSuccess'))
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

  const serviceKey = service
    ? (`kb.service${service.state[0].toUpperCase()}${service.state.slice(1)}` as MessageKey)
    : null

  const serviceStatus = (() => {
    if (!service) return null
    if (service.state === 'ready' && service.modelsReady === true) {
      return { color: 'success' as const, key: 'kb.serviceReady' as MessageKey }
    }
    if ((service.state === 'ready' && service.modelsReady !== true) || service.state === 'booting') {
      return { color: 'processing' as const, key: 'kb.serviceLoading' as MessageKey }
    }
    if (service.state === 'failed') {
      return { color: 'error' as const, key: serviceKey! }
    }
    return { color: 'default' as const, key: serviceKey! }
  })()

  return (
    <div className="ft-auto-panel ft-skills-panel">
      <div className="ft-skills-header">
        <Space size={8}>
          <Text strong style={{ fontSize: 14, color: 'var(--ft-text-title)' }}>
            {t(locale, 'kb.title')}
          </Text>
          {serviceStatus ? (
            <Tag color={serviceStatus.color}>
              {t(locale, 'kb.serviceStatus')}: {t(locale, serviceStatus.key)}
            </Tag>
          ) : null}
        </Space>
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
        {!loading && kbs.length === 0 ? (
          <Empty description={t(locale, 'kb.empty')} style={{ marginTop: 40 }} />
        ) : (
          <List
            loading={loading}
            dataSource={kbs}
            renderItem={(kb) => (
              <List.Item
                style={{ display: 'block', paddingInline: 0 }}
                actions={[
                  <Button
                    key="upload"
                    type="primary"
                    size="small"
                    icon={<UploadOutlined />}
                    onClick={() => void handleUpload(kb)}
                    title={t(locale, 'kb.upload')}
                    aria-label={t(locale, 'kb.upload')}
                  />,
                  <Button
                    key="delete"
                    type="text"
                    size="small"
                    danger
                    icon={<DeleteOutlined />}
                    aria-label={`${t(locale, 'common.delete')} ${kb.name}`}
                    title={t(locale, 'common.delete')}
                    onClick={() => handleDelete(kb)}
                  />,
                ]}
              >
                <List.Item.Meta
                  title={<Text strong>{kb.name}</Text>}
                  description={
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      {t(locale, 'kb.files')}: {kb.files.length}
                    </Text>
                  }
                />
                <Text type="secondary" style={{ fontSize: 12 }}>
                  {t(locale, 'kb.uploadHint')}
                </Text>
                {kb.files.length === 0 ? (
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    {t(locale, 'kb.noFiles')}
                  </Text>
                ) : (
                  <Collapse
                    ghost
                    size="small"
                    items={[
                      {
                        key: 'files',
                        label: t(locale, 'kb.files'),
                        children: (
                          <List
                            size="small"
                            dataSource={kb.files}
                            renderItem={(f) => (
                              <List.Item>
                                <Space size={8} style={{ width: '100%', flexWrap: 'wrap' }}>
                                  <Text ellipsis style={{ maxWidth: 320 }}>
                                    {f.name}
                                  </Text>
                                  <Text type="secondary" style={{ fontSize: 12 }}>
                                    .{f.ext} · {formatSize(f.size)}
                                  </Text>
                                  {f.status === 'pending' ? (
                                    <Tag color="processing">{t(locale, 'kb.uploading')}</Tag>
                                  ) : (
                                    <Tag color={fileStatusColor[f.status]}>
                                      {t(
                                        locale,
                                        `kb.status${f.status[0].toUpperCase()}${f.status.slice(1)}` as MessageKey,
                                      )}
                                    </Tag>
                                  )}
                                  {f.status === 'done' && f.chunks != null ? (
                                    <Text type="secondary" style={{ fontSize: 12 }}>
                                      {f.chunks} chunks
                                    </Text>
                                  ) : null}
                                  {f.status === 'error' && f.error ? (
                                    <Text type="danger" style={{ fontSize: 12 }}>
                                      {f.error}
                                    </Text>
                                  ) : null}
                                  <Button
                                    type="text"
                                    size="small"
                                    danger
                                    icon={<DeleteOutlined />}
                                    title={t(locale, 'kb.deleteFile')}
                                    aria-label={t(locale, 'kb.deleteFile')}
                                    onClick={() => void handleRemoveFile(kb, f)}
                                    style={{ marginLeft: 'auto' }}
                                  />
                                </Space>
                              </List.Item>
                            )}
                          />
                        ),
                      },
                    ]}
                  />
                )}
              </List.Item>
            )}
          />
        )}
      </div>
    </div>
  )
}
