import { useState, useCallback, useEffect } from 'react'
import { Button, List, Empty, Typography, App, Popconfirm, Segmented, Switch } from 'antd'
import { DeleteOutlined, PlusOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import WorkshopList from './WorkshopList'
import WorkshopUploadButton from './WorkshopUploadButton'
import { ListSearch, ListPager, useListQuery } from './ListControls'

const { Text } = Typography

type SkillsView = 'skills' | 'workshop'

interface SkillRow {
  skillId: string
  slug: string
  name: string
  description?: string
  source: 'custom'
  enabled: boolean
}

const api = (): Window['api'] => (window as unknown as Window).api

export default function SkillsPanel({ onCreate }: { onCreate: () => void }): JSX.Element {
  const { message: msg } = App.useApp()
  const { settings } = useSettings()
  const { locale } = settings
  const [skills, setSkills] = useState<SkillRow[]>([])
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [view, setView] = useState<SkillsView>('skills')
  const [toggling, setToggling] = useState<string | null>(null)
  const [workshopRefreshKey, setWorkshopRefreshKey] = useState(0)
  const [workshopAgreement, setWorkshopAgreement] = useState<{ needed: boolean; url?: string }>({ needed: false })

  const { page, setPage, pageItems, filtered, total } = useListQuery(
    skills,
    query,
    (row) => [row.name, row.description],
  )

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
    async (row: SkillRow) => {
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
    [locale, refresh, msg],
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
            <Button
              type="text"
              size="small"
              icon={<PlusOutlined />}
              onClick={onCreate}
              title={t(locale, 'skills.create')}
              aria-label={t(locale, 'skills.create')}
            />
          ) : (
            <WorkshopUploadButton
              kind="skill"
              items={skills}
              onUploaded={() => setWorkshopRefreshKey((k) => k + 1)}
              onNeedAgreement={(url) => setWorkshopAgreement({ needed: true, url })}
            />
          )}
        </span>
      </div>

      <div className="ft-skills-body">
        {view === 'workshop' ? (
          <WorkshopList
            kind="skill"
            refreshKey={workshopRefreshKey}
            agreementNeeded={workshopAgreement.needed}
            agreementUrl={workshopAgreement.url}
            onAgreementHandled={() => setWorkshopAgreement({ needed: false })}
            onInstalled={refresh}
          />
        ) : loadFailed && skills.length === 0 && !loading ? (
          <Empty description={t(locale, 'skills.loadError')} style={{ marginTop: 40 }} />
        ) : skills.length === 0 && !loading ? (
          <Empty description={t(locale, 'skills.empty')} style={{ marginTop: 40 }} />
        ) : (
          <>
            <ListSearch value={query} onChange={setQuery} locale={locale} />
            {filtered.length === 0 && skills.length > 0 ? (
              <Empty description={t(locale, 'common.noResults')} style={{ marginTop: 40 }} />
            ) : (
              <>
                <List
                  loading={loading}
                  dataSource={pageItems}
                  renderItem={(row) => (
                    <List.Item
                      actions={[
                        <Switch
                          key="toggle"
                          size="small"
                          checked={row.enabled}
                          loading={toggling === row.skillId}
                          aria-label={`${t(locale, 'skills.toggle')} ${row.name}`}
                          title={t(locale, 'skills.toggle')}
                          onChange={(on) => void handleToggle(row, on)}
                        />,
                        <Popconfirm
                          key="uninstall"
                          title={t(locale, 'skills.uninstallConfirm')}
                          description={row.name}
                          okText={t(locale, 'skills.uninstall')}
                          cancelText={t(locale, 'common.cancel')}
                          okButtonProps={{ danger: true }}
                          onConfirm={() => void handleUninstall(row)}
                        >
                          <Button
                            type="text"
                            size="small"
                            danger
                            icon={<DeleteOutlined />}
                            aria-label={`${t(locale, 'skills.uninstall')} ${row.name}`}
                            title={t(locale, 'skills.uninstall')}
                          />
                        </Popconfirm>,
                      ]}
                    >
                      <List.Item.Meta
                        title={
                          <Text strong style={{ opacity: row.enabled ? 1 : 0.55 }}>
                            {row.name}
                          </Text>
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
                <ListPager total={total} page={page} onChange={setPage} />
              </>
            )}
          </>
        )}
      </div>
    </div>
  )
}
