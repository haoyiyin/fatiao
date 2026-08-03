import { useState, useCallback, useEffect } from 'react'
import { Button, List, Tag, Empty, Typography, Modal, message } from 'antd'
import { DeleteOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'

const { Text } = Typography

interface SkillRow {
  skillId: string
  slug: string
  scope: 'global' | 'project'
  projectName?: string
  name: string
  description?: string
}

const api = (): Window['api'] => (window as unknown as Window).api

function scopeBadge(
  scope: 'global' | 'project',
  locale: 'zh' | 'en',
): { color: string; text: string } {
  if (scope === 'global') return { color: 'blue', text: t(locale, 'skills.scope.global') }
  return { color: 'purple', text: t(locale, 'skills.scope.project') }
}

export default function SkillsPanel(): JSX.Element {
  const { settings } = useSettings()
  const { locale } = settings
  const [skills, setSkills] = useState<SkillRow[]>([])
  const [loading, setLoading] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const res = (await api().skillsList()) as {
        ok: boolean
        value?: SkillRow[]
        message?: string
      }
      if (!res?.ok || !Array.isArray(res.value)) {
        setLoadFailed(true)
        message.error(res?.message || t(locale, 'skills.loadError'))
        return
      }
      setLoadFailed(false)
      setSkills(res.value)
    } catch {
      setLoadFailed(true)
      message.error(t(locale, 'skills.loadError'))
    } finally {
      setLoading(false)
    }
  }, [locale])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const handleUninstall = useCallback(
    (row: SkillRow) => {
      Modal.confirm({
        title: t(locale, 'skills.uninstallConfirm'),
        content: row.name,
        okText: t(locale, 'skills.uninstall'),
        okType: 'danger',
        cancelText: t(locale, 'common.cancel'),
        onOk: async () => {
          try {
            const res = (await api().skillsRemove({ skillId: row.skillId })) as {
              ok: boolean
              value?: { removed: boolean; message?: string }
              message?: string
            }
            if (res?.ok && res.value?.removed === true) {
              message.success(t(locale, 'skills.uninstallSuccess'))
              await refresh()
              return
            }
            message.error(
              res?.message || res?.value?.message || t(locale, 'skills.uninstallError'),
            )
          } catch {
            message.error(t(locale, 'skills.uninstallError'))
          }
        },
      })
    },
    [locale, refresh],
  )

  const memoryOff = settings.agentMemory === false

  return (
    <div className="ft-auto-panel">
      <div className="ft-auto-header">
        <Text strong style={{ fontSize: 14, color: 'var(--ft-text-title)' }}>
          {t(locale, 'skills.title')}
        </Text>
        {memoryOff && (
          <Text type="secondary" style={{ display: 'block', fontSize: 12, marginTop: 4 }}>
            {t(locale, 'skills.memoryOffHint')}
          </Text>
        )}
      </div>

      {loadFailed && skills.length === 0 && !loading ? (
        <Empty description={t(locale, 'skills.loadError')} style={{ marginTop: 40 }} />
      ) : skills.length === 0 && !loading ? (
        <Empty description={t(locale, 'skills.empty')} style={{ marginTop: 40 }} />
      ) : (
        <List
          loading={loading}
          dataSource={skills}
          renderItem={(row) => {
            const badge = scopeBadge(row.scope, locale)
            return (
              <List.Item
                actions={[
                  <Button
                    key="uninstall"
                    size="small"
                    danger
                    icon={<DeleteOutlined />}
                    aria-label={`${t(locale, 'skills.uninstall')} ${row.name}`}
                    onClick={() => handleUninstall(row)}
                  >
                    {t(locale, 'skills.uninstall')}
                  </Button>,
                ]}
              >
                <List.Item.Meta
                  title={
                    <span>
                      <Tag color={badge.color}>{badge.text}</Tag>
                      {row.projectName && <Tag>{row.projectName}</Tag>}
                      <Text strong>{row.name}</Text>
                    </span>
                  }
                  description={row.description || row.slug}
                />
              </List.Item>
            )
          }}
        />
      )}
    </div>
  )
}
