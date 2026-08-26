import { useState, useCallback, useEffect, useSyncExternalStore } from 'react'
import { Button, List, Empty, Typography, App, Switch, Segmented, Tooltip, Tag } from 'antd'
import { DeleteOutlined, PlusOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import PluginConfigPage from './PluginConfigPage'
import WorkshopList from '../skills/WorkshopList'
import WorkshopUploadButton from '../skills/WorkshopUploadButton'
import { notifyPluginUiReload } from '../slots/pluginUiLoader'
import { subscribePluginCrashes, getPluginCrashSnapshot } from '../slots/pluginCrashRegistry'

const { Text } = Typography

type PluginsTab = 'installed' | 'workshop'

interface PluginRow {
  pluginId: string
  slug: string
  name: string
  nameEn?: string
  description?: string
  descriptionEn?: string
  version?: string
  enabled: boolean
  toolsCount: number
  toolNames: string[]
  kind?: 'user' | 'factory'
  loadError?: string
}

const api = (): Window['api'] => (window as unknown as Window).api

export default function PluginsPanel({
  onCreate,
  initialSelectedId,
}: {
  onCreate: () => void
  initialSelectedId?: string
}): JSX.Element {
  const { modal, message: msg } = App.useApp()
  const { settings } = useSettings()
  const { locale } = settings
  const crashSnapshot = useSyncExternalStore(subscribePluginCrashes, getPluginCrashSnapshot)
  const [plugins, setPlugins] = useState<PluginRow[]>([])
  const [loading, setLoading] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [activeTab, setActiveTab] = useState<PluginsTab>('installed')
  const [toggling, setToggling] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [workshopRefreshKey, setWorkshopRefreshKey] = useState(0)

  // Apply the parent's jump target once per mount (parent remounts via key).
  useEffect(() => {
    if (initialSelectedId) setSelectedId(initialSelectedId)
  }, [initialSelectedId])
  const [workshopAgreement, setWorkshopAgreement] = useState<{ needed: boolean; url?: string }>({ needed: false })

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const res = (await api().pluginsList()) as {
        ok: boolean
        value?: PluginRow[]
        message?: string
      }
      if (!res?.ok || !Array.isArray(res.value)) {
        setLoadFailed(true)
        msg.error(res?.message || t(locale, 'plugins.loadError'))
        return
      }
      setLoadFailed(false)
      setPlugins(res.value)
    } catch {
      setLoadFailed(true)
      msg.error(t(locale, 'plugins.loadError'))
    } finally {
      setLoading(false)
    }
  }, [locale, msg])

  useEffect(() => {
    void refresh()
    const apiFn = api()
    const unsub =
      typeof apiFn.onPluginsChanged === 'function' ? apiFn.onPluginsChanged(() => void refresh()) : undefined
    return () => {
      unsub?.()
    }
  }, [refresh])

  const handleToggle = useCallback(
    async (row: PluginRow, enabled: boolean) => {
      const run = async (): Promise<void> => {
        setToggling(row.pluginId)
        try {
          const res = (await api().pluginsSetEnabled({
            pluginId: row.pluginId,
            enabled,
          })) as {
            ok: boolean
            value?: PluginRow
            message?: string
          }
          if (res?.ok && res.value) {
            setPlugins((prev) =>
              prev.map((p) => (p.pluginId === row.pluginId ? { ...p, ...res.value! } : p)),
            )
            notifyPluginUiReload()
            return
          }
          msg.error(res?.message || t(locale, 'plugins.toggleError'))
        } catch {
          msg.error(t(locale, 'plugins.toggleError'))
        } finally {
          setToggling(null)
        }
      }
      if (row.kind !== 'factory' && enabled) {
        modal.confirm({
          title: t(locale, 'plugins.paneStealConfirm'),
          content: row.name,
          okText: t(locale, 'common.ok'),
          cancelText: t(locale, 'common.cancel'),
          onOk: () => run(),
        })
        return
      }
      await run()
    },
    [locale, msg, modal],
  )

  const handleUninstall = useCallback(
    (row: PluginRow) => {
      modal.confirm({
        title: t(locale, 'plugins.uninstallConfirm'),
        content: row.name,
        okText: t(locale, 'plugins.uninstall'),
        okType: 'danger',
        cancelText: t(locale, 'common.cancel'),
        onOk: async () => {
          try {
            const res = (await api().pluginsRemove({ pluginId: row.pluginId })) as {
              ok: boolean
              value?: { removed: boolean; message?: string }
              message?: string
            }
            if (res?.ok && res.value?.removed === true) {
              msg.success(t(locale, 'plugins.uninstallSuccess'))
              notifyPluginUiReload()
              await refresh()
              return
            }
            msg.error(res?.message || res?.value?.message || t(locale, 'plugins.uninstallError'))
          } catch {
            msg.error(t(locale, 'plugins.uninstallError'))
          }
        },
      })
    },
    [locale, refresh, modal, msg],
  )

  const handleFactoryRemove = useCallback(
    (row: PluginRow) => {
      modal.confirm({
        title: t(locale, 'plugins.removeFactory'),
        content: t(locale, 'plugins.removeFactoryConfirm'),
        okText: t(locale, 'plugins.removeFactory'),
        okType: 'danger',
        cancelText: t(locale, 'common.cancel'),
        onOk: async () => {
          try {
            const res = (await api().pluginsRemove({ pluginId: row.pluginId })) as {
              ok: boolean
              value?: { removed: boolean; message?: string }
              message?: string
            }
            if (res?.ok && res.value?.removed === true) {
              msg.success(t(locale, 'plugins.uninstallSuccess'))
              notifyPluginUiReload()
              await refresh()
              return
            }
            msg.error(res?.message || res?.value?.message || t(locale, 'plugins.uninstallError'))
          } catch {
            msg.error(t(locale, 'plugins.uninstallError'))
          }
        },
      })
    },
    [locale, refresh, modal, msg],
  )

  if (selectedId) {
    return <PluginConfigPage pluginId={selectedId} onBack={() => setSelectedId(null)} />
  }

  return (
    <div className="ft-auto-panel ft-skills-panel">
      <div className="ft-skills-header">
        <Segmented
          size="small"
          value={activeTab}
          onChange={(v) => setActiveTab(v as PluginsTab)}
          options={[
            { label: t(locale, 'plugins.title'), value: 'installed' },
            { label: t(locale, 'workshop.tab'), value: 'workshop' },
          ]}
        />
        <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {activeTab === 'workshop' ? (
            <WorkshopUploadButton
              kind="plugin"
              items={plugins}
              onUploaded={() => setWorkshopRefreshKey((k) => k + 1)}
              onNeedAgreement={(url) => setWorkshopAgreement({ needed: true, url })}
            />
          ) : (
            <Button
              type="text"
              size="small"
              icon={<PlusOutlined />}
              onClick={onCreate}
              title={t(locale, 'plugins.create')}
              aria-label={t(locale, 'plugins.create')}
            />
          )}
        </span>
      </div>

      <div className="ft-skills-body">
        {activeTab === 'workshop' ? (
          <WorkshopList
            kind="plugin"
            refreshKey={workshopRefreshKey}
            agreementNeeded={workshopAgreement.needed}
            agreementUrl={workshopAgreement.url}
            onAgreementHandled={() => setWorkshopAgreement({ needed: false })}
            onInstalled={refresh}
          />
        ) : loadFailed && plugins.length === 0 && !loading ? (
          <Empty description={t(locale, 'plugins.loadError')} style={{ marginTop: 40 }} />
        ) : plugins.length === 0 && !loading ? (
          <Empty
            description={
              <>
                <div>{t(locale, 'plugins.empty')}</div>
                <div>{t(locale, 'plugins.emptyHint')}</div>
              </>
            }
            style={{ marginTop: 40 }}
          />
        ) : (
          <List
            loading={loading}
            dataSource={plugins}
            renderItem={(row) => (
              <List.Item
                style={{ cursor: 'pointer' }}
                onClick={() => setSelectedId(row.pluginId)}
                actions={[
                  crashSnapshot.get(row.slug) ? (
                    <Tooltip key="crash" title={crashSnapshot.get(row.slug)}>
                      <Tag color="warning">{t(locale, 'plugins.uiError')}</Tag>
                    </Tooltip>
                  ) : null,
                  row.loadError ? (
                    <Tooltip key="toggle" title={row.loadError}>
                      <Tag color="error">{t(locale, 'plugins.manifestInvalid')}</Tag>
                    </Tooltip>
                  ) : (
                    <span key="toggle" onClick={(e) => e.stopPropagation()}>
                      <Switch
                        size="small"
                        checked={row.enabled}
                        loading={toggling === row.pluginId}
                        aria-label={`${t(locale, 'plugins.toggle')} ${row.name}`}
                        title={t(locale, 'plugins.toggle')}
                        onChange={(on) => void handleToggle(row, on)}
                      />
                    </span>
                  ),
                  row.kind === 'factory' ? (
                    <Button
                      key="remove-factory"
                      type="text"
                      size="small"
                      danger
                      icon={<DeleteOutlined />}
                      aria-label={`${t(locale, 'plugins.removeFactory')} ${row.name}`}
                      title={t(locale, 'plugins.removeFactory')}
                      onClick={(e) => {
                        e.stopPropagation()
                        handleFactoryRemove(row)
                      }}
                    />
                  ) : (
                    <Button
                      key="uninstall"
                      type="text"
                      size="small"
                      danger
                      icon={<DeleteOutlined />}
                      aria-label={`${t(locale, 'plugins.uninstall')} ${row.name}`}
                      title={t(locale, 'plugins.uninstall')}
                      onClick={(e) => {
                        e.stopPropagation()
                        handleUninstall(row)
                      }}
                    />
                  )
                ]}
              >
                <List.Item.Meta
                  title={
                    <Text strong style={{ opacity: row.enabled ? 1 : 0.55 }}>
                      {locale === 'en' ? row.nameEn ?? row.name : row.name}
                    </Text>
                  }
                  description={
                    <span
                      className="ft-skill-desc"
                      title={locale === 'en' ? row.descriptionEn ?? row.description ?? row.slug : row.description ?? row.descriptionEn ?? row.slug}
                      style={{ opacity: row.enabled ? 1 : 0.55 }}
                    >
                      {locale === 'en' ? row.descriptionEn ?? row.description ?? row.slug : row.description ?? row.descriptionEn ?? row.slug}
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
