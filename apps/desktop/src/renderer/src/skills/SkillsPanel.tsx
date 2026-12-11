import { useState, useCallback, useEffect, useRef } from 'react'
import { Button, List, Empty, Typography, App, Popconfirm, Segmented, Switch, Drawer, Spin } from 'antd'
import { DeleteOutlined, PlusOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import { Markdown } from '../chat/Markdown'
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
  /** #265 — present in the shared Marketplace catalog. */
  installed?: boolean
  /** #265 — installed from the catalog and still on here: toggle only brands, no delete. */
  marketplace?: boolean
}

// `skillsRead` is not in `env.d.ts`'s `Window['api']` yet (that file is outside this
// lane's file set) — spell it here so the panel keeps the preload contract in one place.
type SkillsApi = Window['api'] & {
  skillsRead: (args: { skillId: string; botId?: string }) => Promise<unknown>
}

/**
 * #250/#252 — skills are per bot. `botId` is threaded into EVERY `skills:*` call;
 * omitting it (the pre-#250 shape) means `default`, so the standalone page and the
 * Bot Config ▸ Skills tab differ only by this prop, never by a second fetch path.
 */
function withBot<T extends object>(args: T, botId?: string): T & { botId?: string } {
  return botId ? { ...args, botId } : args
}

const api = (): SkillsApi => (window as unknown as Window).api as SkillsApi

export default function SkillsPanel({
  onCreate,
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
  botId?: string
  /**
   * #265 — `catalog: true` is the Marketplace ▸ Skills tab: the workshop shelf
   * plus install/uninstall against the one shared catalog. A bot's own Skills tab
   * omits it: no workshop shelf there (installs happen in the Marketplace), and a
   * Marketplace-installed skill may only be switched on/off for that bot — its
   * delete belongs to the catalog.
   */
  catalog?: boolean
  /**
   * #271 — the Connectors page owns the shelf switch now that it splits into
   *  Manage / Market with two panels under each: it pins the view
   * (`skills` = Manage = the installed list, `workshop` = Market = the shelf) and
   * the panel's own `<Segmented>` stands down so one click never has two owners.
   * Omitted (a bot page, or any caller that still wants the local switch) keeps
   * the pre-#271 behaviour exactly.
   */
  view?: SkillsView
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
   * list (`view === 'skills'`) this panel must not paint a second header bar
   * whose only child is a duplicate `+`. Same suppression as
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
  const [skills, setSkills] = useState<SkillRow[]>([])
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  // Catalog mode opens on the workshop shelf; a bot page has no shelf tab at all.
  const [view, setView] = useState<SkillsView>(catalog ? 'workshop' : 'skills')
  // #271 — a pinned `view` prop wins: the Connectors page owns the shelf switch.
  useEffect(() => {
    if (viewProp) setView(viewProp)
  }, [viewProp])
  const [toggling, setToggling] = useState<string | null>(null)
  const [workshopRefreshKey, setWorkshopRefreshKey] = useState(0)
  const [workshopAgreement, setWorkshopAgreement] = useState<{ needed: boolean; url?: string }>({ needed: false })
  const [readRow, setReadRow] = useState<SkillRow | null>(null)
  const [readBody, setReadBody] = useState<{
    markdown: string
    truncated: boolean
  } | null>(null)
  const [reading, setReading] = useState(false)
  const [readFailed, setReadFailed] = useState(false)
  // Late responses for a row the user already clicked away from must not win.
  const readSeq = useRef(0)

  const openSkill = useCallback(async (row: SkillRow) => {
    const seq = ++readSeq.current
    setReadRow(row)
    setReadBody(null)
    setReadFailed(false)
    setReading(true)
    try {
      const res = (await api().skillsRead(withBot({ skillId: row.skillId }, botId))) as {
        ok: boolean
        value?: { markdown: string; truncated: boolean }
        message?: string
      }
      if (seq !== readSeq.current) return
      if (!res?.ok || typeof res.value?.markdown !== 'string') {
        setReadFailed(true)
        return
      }
      setReadBody({ markdown: res.value.markdown, truncated: res.value.truncated === true })
    } catch {
      if (seq === readSeq.current) setReadFailed(true)
    } finally {
      if (seq === readSeq.current) setReading(false)
    }
  }, [])

  const closeSkill = useCallback(() => {
    readSeq.current++
    setReadRow(null)
    setReadBody(null)
    setReadFailed(false)
    setReading(false)
  }, [])

  const { page, setPage, pageItems, filtered, total } = useListQuery(
    skills,
    query,
    (row) => [row.name, row.description],
  )

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const res = (await api().skillsList(catalog ? { catalog: true } : withBot({}, botId))) as {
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
        const res = (await api().skillsSetEnabled(withBot({
          skillId: row.skillId,
          enabled,
        }, botId))) as {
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
        const res = (await api().skillsRemove(withBot({ skillId: row.skillId }, botId))) as {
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

  // #U3 — only the pinned workshop view can be hoisted: the installed list still
  // owns its own header (that is where the create button lives).
  const suppressWorkshopHeader = hideWorkshopHeader === true && view === 'workshop'
  // #lane2 — and the Marketplace page hoists the `+` create button for the pinned
  // installed view, so that view's own header stands down there too.
  const suppressInstalledHeader = hideInstalledHeader === true && view === 'skills'
  // #U3 — the hoisting caller's banner wins; otherwise this panel's own state does.
  const agreement = externalAgreement?.needed ? externalAgreement : workshopAgreement
  const handleAgreementHandled = useCallback(() => {
    setWorkshopAgreement({ needed: false })
    onExternalAgreementHandled?.()
  }, [onExternalAgreementHandled])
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
                  value={view}
                  onChange={(v) => setView(v as SkillsView)}
                  options={[
                    { label: t(locale, 'marketplace.tab.skills'), value: 'skills' },
                    { label: t(locale, 'workshop.tab'), value: 'workshop' },
                  ]}
                />
              ) : null}
              <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                {catalog && view === 'skills' ? (
                  <Button
                    type="text"
                    size="small"
                    icon={<PlusOutlined />}
                    onClick={onCreate}
                    title={t(locale, 'skills.create')}
                    aria-label={t(locale, 'skills.create')}
                  />
                ) : catalog ? (
                  <WorkshopUploadButton
                    kind="skill"
                    items={skills}
                    onUploaded={() => setWorkshopRefreshKey((k) => k + 1)}
                    onNeedAgreement={(url) => setWorkshopAgreement({ needed: true, url })}
                  />
                ) : null}
              </span>
            </div>
          )}
        </>
      )}

      <div className="ft-skills-body">
        {catalog && view === 'workshop' ? (
          <WorkshopList
            kind="skill"
            refreshKey={shelfRefreshKey}
            agreementNeeded={agreement.needed}
            agreementUrl={agreement.url}
            onAgreementHandled={handleAgreementHandled}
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
                        // #265 — a catalog skill is uninstalled from the
                        // Marketplace; a bot page may only switch it off.
                        row.marketplace ? null : (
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
                          </Popconfirm>
                        ),
                      ]}
                    >
                      <List.Item.Meta
                        title={
                          <Text
                            strong
                            className="ft-skill-open"
                            role="button"
                            tabIndex={0}
                            title={row.name}
                            style={{
                              opacity: row.enabled ? 1 : 0.55,
                              cursor: 'pointer',
                            }}
                            onClick={() => void openSkill(row)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault()
                                void openSkill(row)
                              }
                            }}
                          >
                            {row.name}
                          </Text>
                        }
                        description={
                          <span
                            className="ft-skill-desc"
                            title={row.description || row.slug}
                            style={{ opacity: row.enabled ? 1 : 0.55, cursor: 'pointer' }}
                            onClick={() => void openSkill(row)}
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

      <Drawer
        open={readRow !== null}
        onClose={closeSkill}
        placement="right"
        width={560}
        // The skill name IS the title; `skills.readTitle` does not exist in i18n yet
        // (see the lane report's BLOCKER) so no invented key is used here.
        title={readRow?.name ?? ''}
        extra={
          <Button size="small" onClick={closeSkill}>
            {t(locale, 'common.close')}
          </Button>
        }
      >
        {reading ? (
          <div style={{ paddingTop: 24, textAlign: 'center' }}>
            <Spin />
          </div>
        ) : readFailed ? (
          <Empty description={t(locale, 'skills.loadError')} style={{ marginTop: 40 }} />
        ) : readBody ? (
          <>
            {readBody.truncated ? (
              <Text type="secondary" style={{ display: 'block', marginBottom: 12 }}>
                {t(locale, 'toolRow.truncated')}
              </Text>
            ) : null}
            <Markdown>{readBody.markdown}</Markdown>
          </>
        ) : (
          <Empty description={t(locale, 'common.noResults')} style={{ marginTop: 40 }} />
        )}
      </Drawer>
    </div>
  )
}
