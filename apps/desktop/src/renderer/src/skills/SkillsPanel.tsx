import { useState, useCallback, useEffect, useMemo } from 'react'
import { Button, List, Empty, Typography, App, Segmented, Switch, Space, Tag } from 'antd'
import { DeleteOutlined, PlusOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t, type MessageKey } from '../i18n/i18n'
import WorkshopList from './WorkshopList'
import WorkshopUploadButton from './WorkshopUploadButton'

const { Text } = Typography

/** Tab order — mirrors main UI_CATEGORIES (no default/system). */
const UI_CATEGORIES = ['work', 'creative', 'research', 'custom'] as const

type UiCategory = (typeof UI_CATEGORIES)[number]

type SkillsView = 'skills' | 'workshop'

interface SkillRow {
  skillId: string
  slug: string
  name: string
  description?: string
  category: string
  source: 'factory' | 'custom'
  enabled: boolean
}

const api = (): Window['api'] => (window as unknown as Window).api

function catKey(id: UiCategory): MessageKey {
  return `skills.cat.${id}` as MessageKey
}

export default function SkillsPanel({ onCreate }: { onCreate: () => void }): JSX.Element {
  const { modal, message: msg } = App.useApp()
  const { settings } = useSettings()
  const { locale } = settings
  const [skills, setSkills] = useState<SkillRow[]>([])
  const [loading, setLoading] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [view, setView] = useState<SkillsView>('skills')
  const [activeCategory, setActiveCategory] = useState<UiCategory>('work')
  const [toggling, setToggling] = useState<string | null>(null)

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
  }, [locale, msg])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const filtered = useMemo(
    () => skills.filter((s) => s.category === activeCategory),
    [skills, activeCategory],
  )

  const categoryOptions = useMemo(
    () =>
      UI_CATEGORIES.map((id) => ({
        label: t(locale, catKey(id)),
        value: id,
      })),
    [locale],
  )

  const handleToggle = useCallback(
    async (row: SkillRow, enabled: boolean) => {
      setToggling(row.skillId)
      try {
        const res = (await api().skillsSetEnabled({
          skillId: row.skillId,
          enabled,
        })) as {
          ok: boolean
          value?: { ok: boolean; message?: string; row?: SkillRow }
          message?: string
        }
        if (res?.ok && res.value?.ok && res.value.row) {
          setSkills((prev) =>
            prev.map((s) => (s.skillId === row.skillId ? { ...s, ...res.value!.row! } : s)),
          )
          return
        }
        msg.error(res?.message || res?.value?.message || t(locale, 'skills.toggleError'))
      } catch {
        msg.error(t(locale, 'skills.toggleError'))
      } finally {
        setToggling(null)
      }
    },
    [locale, msg],
  )

  const handleUninstall = useCallback(
    (row: SkillRow) => {
      if (row.source === 'factory') return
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
    [locale, refresh, modal, msg],
  )

  return (
    <div className="ft-auto-panel ft-skills-panel">
      <div className="ft-skills-header">
        <Segmented
          size="small"
          value={view}
          onChange={(v) => setView(v as SkillsView)}
          options={[
            { label: t(locale, 'skills.title'), value: 'skills' },
            { label: t(locale, 'workshop.tab'), value: 'workshop' },
          ]}
        />
        <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {view === 'skills' ? (
            <>
              <Segmented
                size="small"
                value={activeCategory}
                onChange={(v) => setActiveCategory(v as UiCategory)}
                options={categoryOptions}
              />
              <Button
                type="text"
                size="small"
                icon={<PlusOutlined />}
                onClick={onCreate}
                title={t(locale, 'skills.create')}
                aria-label={t(locale, 'skills.create')}
              />
            </>
          ) : (
            <WorkshopUploadButton kind="skill" items={skills} />
          )}
        </span>
      </div>

      <div className="ft-skills-body">
        {view === 'workshop' ? (
          <WorkshopList kind="skill" onInstalled={refresh} />
        ) : loadFailed && skills.length === 0 && !loading ? (
          <Empty description={t(locale, 'skills.loadError')} style={{ marginTop: 40 }} />
        ) : filtered.length === 0 && !loading ? (
          <Empty
            description={
              skills.length === 0
                ? t(locale, 'skills.empty')
                : t(locale, 'skills.emptyCategory')
            }
            style={{ marginTop: 40 }}
          />
        ) : (
          <List
            loading={loading}
            dataSource={filtered}
            renderItem={(row) => (
              <List.Item
                actions={[
                  row.source === 'factory' ? (
                    <Switch
                      key="toggle"
                      size="small"
                      checked={row.enabled}
                      loading={toggling === row.skillId}
                      aria-label={`${t(locale, 'skills.toggle')} ${row.name}`}
                      title={t(locale, 'skills.toggle')}
                      onChange={(on) => void handleToggle(row, on)}
                    />
                  ) : (
                    <Button
                      key="uninstall"
                      type="text"
                      size="small"
                      danger
                      icon={<DeleteOutlined />}
                      aria-label={`${t(locale, 'skills.uninstall')} ${row.name}`}
                      title={t(locale, 'skills.uninstall')}
                      onClick={() => handleUninstall(row)}
                    />
                  ),
                ]}
              >
                <List.Item.Meta
                  title={
                    <Space size={8}>
                      <Text strong style={{ opacity: row.enabled ? 1 : 0.55 }}>
                        {row.name}
                      </Text>
                      {row.source === 'factory' ? (
                        <Tag style={{ marginInlineEnd: 0 }}>{t(locale, 'skills.factory')}</Tag>
                      ) : null}
                    </Space>
                  }
                  description={
                    <span
                      className="ft-skill-desc"
                      title={row.description || row.slug}
                      style={{ opacity: row.enabled ? 1 : 0.55 }}
                    >
                      {row.description || row.slug}
                    </span>
                  }
                />
              </List.Item>
            )}
          />
        )}
      </div>
    </div>
  )
}
