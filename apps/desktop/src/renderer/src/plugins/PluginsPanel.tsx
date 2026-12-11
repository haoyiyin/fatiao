import { useState, useCallback, useEffect, useSyncExternalStore } from 'react'
import { pickLocalizedText } from '../i18n/localizedText'
import {
  getPluginLocaleVersion,
  hydratePluginCopy,
  subscribePluginLocaleTables,
} from './pluginLocaleText'
import { Button, List, Empty, Typography, App, Popconfirm, Switch, Segmented, Tooltip, Tag } from 'antd'
import { DeleteOutlined, PlusOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import PluginConfigPage from './PluginConfigPage'
import WorkshopList from '../skills/WorkshopList'
import WorkshopUploadButton from '../skills/WorkshopUploadButton'
import { ListSearch, ListPager, useListQuery } from '../skills/ListControls'
import { pluginShownSearchFields } from './pluginSearch'
import { notifyPluginUiReload } from '../slots/pluginUiLoader'
import { subscribePluginCrashes, getPluginCrashSnapshot } from '../slots/pluginCrashRegistry'
import { runUninstall, type UninstallResult } from './pluginPane'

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
  /** #265 — `marketplace`: from the shared catalog, so a bot page may only toggle it. */
  source?: 'marketplace' | 'local'
}

const api = (): Window['api'] => (window as unknown as Window).api

export default function PluginsPanel({
  onCreate,
  initialSelectedId,
  botId,
  catalog = false,
  view: viewProp,
  hideWorkshopHeader = false,
  hideInstalledHeader = false,
  externalWorkshopRefreshKey,
  externalAgreement,
  onExternalAgreementHandled,
}: {
  onCreate: () => void
  initialSelectedId?: string
  /** #265 — whose on/off switches this page paints. Omitted ⇒ the pre-#265 shape. */
  botId?: string
  /**
   * #265 — `catalog: true` is the Marketplace ▸ Plugins tab: the workshop shelf
   * plus install/uninstall against the one shared catalog. A bot's Plugins tab
   * omits it: no shelf, no uninstall — the bot switches installed packs on/off
   * and the delete button belongs to the catalog.
   */
  catalog?: boolean
  /**
   * #271 — the Connectors page owns the shelf switch now that it splits into
   *  Manage / Market with two panels under each: it pins the view
   * (`installed` = Manage = the installed list, `workshop` = Market = the shelf)
   * and this panel's `<Segmented>` stands down so one click never has two owners.
   * Omitted (a bot page) keeps the pre-#271 behaviour exactly.
   */
  view?: PluginsTab
  /**
   * #U3 — the Market page hoists ONE upload button into its own top row (the
   * `.ft-skills-header.ft-market-tabs` strip shared with the Bots tab). A caller
   * that did that must not get a SECOND header bar here, so on the pinned
   * workshop view this panel paints no `.ft-skills-header` at all: no redundant
   * row, and no duplicate upload button on the left of it.
   * Omitted (every other caller) keeps the pre-#U3 header exactly.
   */
  hideWorkshopHeader?: boolean
  /**
   * #lane2 — the Connectors page hoists ONE `+` create button into its own
   * `.ft-skills-header.ft-marketplace-kinds` row, so on the pinned installed
   * list (`activeTab === 'installed'`) this panel must not paint a second
   * header bar whose only child is a duplicate `+`. Same suppression as
   * `hideWorkshopHeader`, different pinned view.
   * Omitted (every other caller) keeps the installed header exactly.
   */
  hideInstalledHeader?: boolean
  /** #U3 — the hoisting caller owns the refresh trigger; it adds to the local one. */
  externalWorkshopRefreshKey?: number
  /** #U3 — the hoisting caller owns the agreement banner (one banner per page). */
  externalAgreement?: { needed: boolean; url?: string }
  /** #U3 — tell the hoisting caller its banner was dismissed. */
  onExternalAgreementHandled?: () => void
}): JSX.Element {
  const { message: msg } = App.useApp()
  const { settings } = useSettings()
  const { locale } = settings
  const crashSnapshot = useSyncExternalStore(subscribePluginCrashes, getPluginCrashSnapshot)
  const [plugins, setPlugins] = useState<PluginRow[]>([])
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  // Catalog mode opens on the workshop shelf; a bot page has no shelf tab at all.
  const [activeTab, setActiveTab] = useState<PluginsTab>(catalog ? 'workshop' : 'installed')
  // #271 — a pinned `view` prop wins: the Connectors page owns the shelf switch.
  useEffect(() => {
    if (viewProp) setActiveTab(viewProp)
  }, [viewProp])
  const [toggling, setToggling] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [workshopRefreshKey, setWorkshopRefreshKey] = useState(0)

  // Pack-declared copy (ja/ko/ru/vi/ar/es/zh-hant …) arrives from the same
  // plugins:listLocales fetch the plugin UI loader already performs, which can
  // land after this panel mounted — subscribe so a late table re-renders the
  // rows instead of leaving them in the manifest's zh/en pair.
  useSyncExternalStore(subscribePluginLocaleTables, getPluginLocaleVersion)

  // Apply the parent's jump target once per mount (parent remounts via key).
  useEffect(() => {
    if (initialSelectedId) setSelectedId(initialSelectedId)
  }, [initialSelectedId])
  const [workshopAgreement, setWorkshopAgreement] = useState<{ needed: boolean; url?: string }>({ needed: false })

  const {
    page,
    setPage,
    pageItems,
    filtered,
    total,
  } = useListQuery(
    plugins,
    query,
    // Search matches either language, so a plugin is findable by its English
    // name even while the UI is Chinese (and the other way round) — AND by the
    // pack-localized name the row actually paints for the active locale
    // (QA-1101 B1: es rows read "Agentes", so typing Agentes must find them).
    (p) => [
      p.name,
      p.nameEn ?? '',
      p.description ?? '',
      p.descriptionEn ?? '',
      ...pluginShownSearchFields(p, locale),
    ],
  )

  // Rows rendered for this locale: a pack that translates its own name in
  // <pack>/locales.json (ja/ko/ru/vi/ar/es/zh-hant — e.g. agents ships
  // "nav.title": "エージェント" for ja) supplies both language slots here, so the
  // existing pickLocalizedText call below returns the pack string instead of the
  // manifest's English name. A pack with no table for this locale yields the row
  // untouched, i.e. exactly today's zh-vs-en behaviour. The search index reads
  // the raw pair AND the hydrated name/description (see ./pluginSearch), so a
  // plugin stays findable both by its English name and by the localized name
  // the row shows.
  const displayedRows = pageItems.map((row) => hydratePluginCopy(row, locale))

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const res = (await api().pluginsList(catalog || !botId ? {} : { botId })) as {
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
            ...(catalog ? {} : botId ? { botId } : {}),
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
      await run()
    },
    [locale, msg],
  )

  // The uninstall Popconfirm lives in a portal but still bubbles through the
  // React tree, so confirming it also fires the row's onClick and selects the
  // plugin being deleted. `clearSelection` (inside runUninstall's success path)
  // is what puts the user back on the list instead of a dead config page.
  const handleRemove = useCallback(
    async (row: PluginRow) => {
      await runUninstall(row.pluginId, {
        // pluginsRemove is declared Promise<unknown> in env.d.ts (not this lane's file).
        remove: (pluginId) =>
          api().pluginsRemove({ pluginId }) as unknown as Promise<UninstallResult>,
        clearSelection: () => setSelectedId(null),
        reloadUi: () => notifyPluginUiReload(),
        refresh,
        notify: { success: (m) => msg.success(m), error: (m) => msg.error(m) },
        copy: {
          success: t(locale, 'plugins.uninstallSuccess'),
          error: t(locale, 'plugins.uninstallError'),
        },
      })
    },
    [locale, refresh, msg],
  )

  if (selectedId) {
    return <PluginConfigPage pluginId={selectedId} onBack={() => setSelectedId(null)} />
  }

  // #U3 — only the pinned workshop view can be hoisted: the installed list still
  // owns its own header (that is where the create button lives).
  const suppressWorkshopHeader = hideWorkshopHeader === true && activeTab === 'workshop'
  // #lane2 — and the Marketplace page hoists the `+` create button for the pinned
  // installed view, so that view's own header stands down there too.
  const suppressInstalledHeader = hideInstalledHeader === true && activeTab === 'installed'
  // #U3 — the hoisting caller's banner wins; otherwise this panel's own state does.
  const agreement = externalAgreement?.needed ? externalAgreement : workshopAgreement
  const handleAgreementHandled = (): void => {
    setWorkshopAgreement({ needed: false })
    onExternalAgreementHandled?.()
  }
  // #U3 — an upload that goes through the hoisted button must still refresh the shelf.
  const shelfRefreshKey = workshopRefreshKey + (externalWorkshopRefreshKey ?? 0)

  return (
    <div className="ft-auto-panel ft-skills-panel">
      {suppressInstalledHeader ? null : (
        <>
          {suppressWorkshopHeader ? null : (
            <div className="ft-skills-header">
              {catalog && viewProp === undefined ? (
                <Segmented
                  size="small"
                  value={activeTab}
                  onChange={(v) => setActiveTab(v as PluginsTab)}
                  options={[
                    { label: t(locale, 'marketplace.tab.plugins'), value: 'installed' },
                    { label: t(locale, 'workshop.tab'), value: 'workshop' },
                  ]}
                />
              ) : null}
              <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                {catalog && activeTab === 'workshop' ? (
                  <WorkshopUploadButton
                    kind="plugin"
                    items={plugins}
                    onUploaded={() => setWorkshopRefreshKey((k) => k + 1)}
                    onNeedAgreement={(url) => setWorkshopAgreement({ needed: true, url })}
                  />
                ) : catalog ? (
                  <Button
                    type="text"
                    size="small"
                    icon={<PlusOutlined />}
                    onClick={onCreate}
                    title={t(locale, 'plugins.create')}
                    aria-label={t(locale, 'plugins.create')}
                  />
                ) : null}
              </span>
            </div>
          )}
        </>
      )}

      <div className="ft-skills-body">
        {catalog && activeTab === 'workshop' ? (
          <WorkshopList
            kind="plugin"
            refreshKey={shelfRefreshKey}
            agreementNeeded={agreement.needed}
            agreementUrl={agreement.url}
            onAgreementHandled={handleAgreementHandled}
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
          <>
            <ListSearch value={query} onChange={setQuery} locale={locale} />
            {filtered.length === 0 && plugins.length > 0 ? (
              <Empty description={t(locale, 'common.noResults')} style={{ marginTop: 40 }} />
            ) : (
              <>
                <List
                  loading={loading}
                  dataSource={displayedRows}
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
                              aria-label={`${t(locale, 'plugins.toggle')} ${pickLocalizedText(locale, row.name, row.nameEn) ?? row.slug}`}
                              title={t(locale, 'plugins.toggle')}
                              onChange={(on) => void handleToggle(row, on)}
                            />
                          </span>
                        ),
                        // #265 — a catalog pack is uninstalled from the Marketplace;
                        // a bot page may only switch it on/off.
                        row.source === 'marketplace' ? null : (
                          <Popconfirm
                            key="uninstall"
                            title={t(locale, 'plugins.uninstallConfirm')}
                            description={pickLocalizedText(locale, row.name, row.nameEn) ?? row.slug}
                            okText={t(locale, 'plugins.uninstall')}
                            cancelText={t(locale, 'common.cancel')}
                            okButtonProps={{ danger: true }}
                            onConfirm={() => void handleRemove(row)}
                          >
                            <Button
                              type="text"
                              size="small"
                              danger
                              icon={<DeleteOutlined />}
                              aria-label={`${t(locale, 'plugins.uninstall')} ${pickLocalizedText(locale, row.name, row.nameEn) ?? row.slug}`}
                              title={t(locale, 'plugins.uninstall')}
                              onClick={(e) => {
                                e.stopPropagation()
                              }}
                            />
                          </Popconfirm>
                        )
                      ]}
                    >
                      <List.Item.Meta
                        title={
                          <Text strong style={{ opacity: row.enabled ? 1 : 0.55 }}>
                            {pickLocalizedText(locale, row.name, row.nameEn)}
                          </Text>
                        }
                        description={
                          <span
                            className="ft-skill-desc"
                            title={pickLocalizedText(locale, row.description, row.descriptionEn) ?? row.slug}
                            style={{ opacity: row.enabled ? 1 : 0.55 }}
                          >
                            {pickLocalizedText(locale, row.description, row.descriptionEn) ?? row.slug}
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
