import { useState, useCallback, useEffect } from 'react'
import { Button, List, Empty, Typography, Modal, App, Space, Switch, Input } from 'antd'
import { DeleteOutlined, EditOutlined, ReloadOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'

const { Text, Paragraph } = Typography
const { TextArea } = Input

type MemoryTarget = 'user' | 'memory' | 'failure'

interface MemoryEntry {
  target: MemoryTarget
  content: string
  preview: string
}

interface ListValue {
  entries: MemoryEntry[]
  counts: { user: number; memory: number; failure: number }
}

const api = (): Window['api'] => (window as unknown as Window).api

function entryKey(target: string, content: string): string {
  let h = 0
  for (let i = 0; i < content.length; i++) h = (Math.imul(31, h) + content.charCodeAt(i)) | 0
  return `${target}:${h}:${content.length}`
}

/** Drop trailing hermes ` <!-- created=... -->` for the edit box body. */
function bodyForEdit(raw: string): string {
  return raw.replace(/\s*<!--\s*created=[\s\S]*?-->\s*$/u, '').trimEnd()
}

const sectionConfigs: {
  target: MemoryTarget
  titleKey:
    | 'settings.memory.userSection'
    | 'settings.memory.globalSection'
    | 'settings.memory.failureSection'
}[] = [
  { target: 'user', titleKey: 'settings.memory.userSection' },
  { target: 'memory', titleKey: 'settings.memory.globalSection' },
  { target: 'failure', titleKey: 'settings.memory.failureSection' },
]

export default function MemorySection(): JSX.Element {
  const { modal, message: msg } = App.useApp()
  const { settings, setAgentMemory } = useSettings()
  const { locale } = settings
  const [listValue, setListValue] = useState<ListValue | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)

  const [editOpen, setEditOpen] = useState(false)
  const [editEntry, setEditEntry] = useState<MemoryEntry | null>(null)
  const [editText, setEditText] = useState('')
  const [saving, setSaving] = useState(false)

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const res = (await api().memoryList()) as {
        ok: boolean
        value?: ListValue
        message?: string
      }
      if (!res?.ok || !res.value) {
        setLoadFailed(true)
        msg.error(res?.message || t(locale, 'settings.memory.loadError'))
        return
      }
      setLoadFailed(false)
      setListValue(res.value)
    } catch {
      setLoadFailed(true)
      msg.error(t(locale, 'settings.memory.loadError'))
    } finally {
      setLoading(false)
    }
  }, [locale])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const openEdit = useCallback((entry: MemoryEntry) => {
    setEditEntry(entry)
    setEditText(bodyForEdit(entry.content))
    setEditOpen(true)
  }, [])

  const closeEdit = useCallback(() => {
    if (saving) return
    setEditOpen(false)
    setEditEntry(null)
    setEditText('')
  }, [saving])

  const handleSave = useCallback(async () => {
    if (!editEntry) return
    const next = editText.trim()
    if (!next) {
      msg.warning(t(locale, 'settings.memory.editEmpty'))
      return
    }
    setSaving(true)
    try {
      const res = (await api().memoryReplace({
        target: editEntry.target,
        content: editEntry.content,
        newText: next,
      })) as {
        ok: boolean
        value?: { replaced?: boolean }
        message?: string
      }
      if (res?.ok) {
        msg.success(t(locale, 'settings.memory.saveSuccess'))
        setEditOpen(false)
        setEditEntry(null)
        setEditText('')
        await refresh()
      } else {
        msg.error(res?.message || t(locale, 'settings.memory.saveError'))
      }
    } catch {
      msg.error(t(locale, 'settings.memory.saveError'))
    } finally {
      setSaving(false)
    }
  }, [editEntry, editText, locale, refresh])

  const handleDelete = useCallback(
    (entry: MemoryEntry) => {
      modal.confirm({
        title: t(locale, 'settings.memory.deleteConfirm'),
        content: entry.preview,
        okText: t(locale, 'common.delete'),
        okType: 'danger',
        cancelText: t(locale, 'common.cancel'),
        onOk: async () => {
          try {
            const res = (await api().memoryRemove({
              target: entry.target,
              content: entry.content,
            })) as {
              ok: boolean
              value?: { sqliteReconciled?: boolean }
              message?: string
            }
            if (res.ok) {
              msg.success(t(locale, 'settings.memory.deleteSuccess'))
              await refresh()
            } else {
              msg.error(res.message || t(locale, 'settings.memory.deleteError'))
            }
          } catch {
            msg.error(t(locale, 'settings.memory.deleteError'))
          }
        },
      })
    },
    [locale, refresh],
  )

  const entries = listValue?.entries ?? []
  const counts = listValue?.counts ?? { user: 0, memory: 0, failure: 0 }
  const totalCount = counts.user + counts.memory + counts.failure

  return (
    <div>
      <div style={{ marginBottom: 24 }}>
        <div style={{ marginBottom: 8, fontSize: 13, color: 'var(--ft-text-secondary)' }}>
          {t(locale, 'settings.memoryDesc')}
        </div>
        <Space>
          <Switch checked={settings.agentMemory !== false} onChange={setAgentMemory} />
          <Button
            size="small"
            icon={<ReloadOutlined />}
            loading={loading}
            onClick={() => void refresh()}
            title={t(locale, 'settings.memory.refresh')}
            aria-label={t(locale, 'settings.memory.refresh')}
          >
            {t(locale, 'settings.memory.refresh')}
          </Button>
        </Space>
      </div>

      {loadFailed && totalCount === 0 && !loading ? (
        <Empty description={t(locale, 'settings.memory.loadError')} />
      ) : totalCount === 0 && !loading ? (
        <Empty description={t(locale, 'settings.memory.empty')} />
      ) : (
        sectionConfigs.map(({ target, titleKey }) => {
          if (counts[target] === 0 && !loading) return null
          const sectionEntries = entries.filter((e) => e.target === target)
          return (
            <div key={target} style={{ marginBottom: 16 }}>
              <div style={{ marginBottom: 8, fontWeight: 500, fontSize: 13 }}>
                {t(locale, titleKey)}{' '}
                <Text type="secondary" style={{ fontSize: 12 }}>
                  {t(locale, 'settings.memory.count', { n: counts[target] })}
                </Text>
              </div>
              <List
                size="small"
                loading={loading}
                dataSource={sectionEntries}
                renderItem={(entry) => (
                  <List.Item
                    key={entryKey(entry.target, entry.content)}
                    actions={[
                      <Button
                        key="edit"
                        size="small"
                        type="text"
                        icon={<EditOutlined />}
                        onClick={() => openEdit(entry)}
                        title={t(locale, 'settings.memory.edit')}
                        aria-label={t(locale, 'settings.memory.edit')}
                      />,
                      <Button
                        key="delete"
                        size="small"
                        type="text"
                        danger
                        icon={<DeleteOutlined />}
                        onClick={() => handleDelete(entry)}
                        title={t(locale, 'common.delete')}
                        aria-label={t(locale, 'common.delete')}
                      />,
                    ]}
                  >
                    <Paragraph
                      style={{
                        whiteSpace: 'pre-wrap',
                        wordBreak: 'break-word',
                        marginBottom: 0,
                      }}
                      ellipsis={{ rows: 2, expandable: false }}
                    >
                      {entry.preview}
                    </Paragraph>
                  </List.Item>
                )}
              />
            </div>
          )
        })
      )}

      <Modal
        open={editOpen}
        title={t(locale, 'settings.memory.editTitle')}
        onCancel={closeEdit}
        onOk={() => void handleSave()}
        okText={t(locale, 'settings.memory.save')}
        cancelText={t(locale, 'common.cancel')}
        confirmLoading={saving}
        destroyOnClose
        width={560}
      >
        <TextArea
          value={editText}
          onChange={(e) => setEditText(e.target.value)}
          autoSize={{ minRows: 6, maxRows: 16 }}
          maxLength={64000}
          disabled={saving}
        />
      </Modal>
    </div>
  )
}
