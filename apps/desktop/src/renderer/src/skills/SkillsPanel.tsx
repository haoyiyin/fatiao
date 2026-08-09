import { useState, useCallback, useEffect } from 'react'
import { Button, List, Empty, Typography, App } from 'antd'
import { DeleteOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'

const { Text } = Typography

interface SkillRow {
  skillId: string
  slug: string
  name: string
  description?: string
}

const api = (): Window['api'] => (window as unknown as Window).api

export default function SkillsPanel(): JSX.Element {
  const { modal, message: msg } = App.useApp()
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
        msg.error(res?.message || t(locale, 'skills.loadError'))
        return
      }
      setLoadFailed(false)
      setSkills(res.value)
    } catch {
      setLoadFailed(true)
      msg.error(t(locale, 'skills.loadError'))
    } finally {
      setLoading(false)
    }
  }, [locale])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const handleUninstall = useCallback(
    (row: SkillRow) => {
      modal.confirm({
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
              msg.success(t(locale, 'skills.uninstallSuccess'))
              await refresh()
              return
            }
            msg.error(
              res?.message || res?.value?.message || t(locale, 'skills.uninstallError'),
            )
          } catch {
            msg.error(t(locale, 'skills.uninstallError'))
          }
        },
      })
    },
    [locale, refresh],
  )

  return (
    <div className="ft-auto-panel">
      <div className="ft-auto-header">
        <Text strong style={{ fontSize: 14, color: 'var(--ft-text-title)' }}>
          {t(locale, 'skills.title')}
        </Text>
      </div>

      {loadFailed && skills.length === 0 && !loading ? (
        <Empty description={t(locale, 'skills.loadError')} style={{ marginTop: 40 }} />
      ) : skills.length === 0 && !loading ? (
        <Empty description={t(locale, 'skills.empty')} style={{ marginTop: 40 }} />
      ) : (
        <List
          loading={loading}
          dataSource={skills}
          renderItem={(row) => (
            <List.Item
              actions={[
                <Button
                  key="uninstall"
                  type="text"
                  size="small"
                  danger
                  icon={<DeleteOutlined />}
                  aria-label={`${t(locale, 'skills.uninstall')} ${row.name}`}
                  title={t(locale, 'skills.uninstall')}
                  onClick={() => handleUninstall(row)}
                />,
              ]}
            >
              <List.Item.Meta
                title={<Text strong>{row.name}</Text>}
                description={
                  <span className="ft-skill-desc" title={row.description || row.slug}>
                    {row.description || row.slug}
                  </span>
                }
              />
            </List.Item>
          )}
        />
      )}

    </div>
  )
}
