import { useCallback, useEffect, useState } from 'react'
import { Segmented } from 'antd'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import SkillsPanel from '../skills/SkillsPanel'
import PluginsPanel from '../plugins/PluginsPanel'
import WorkshopList from '../skills/WorkshopList'
import WorkshopUploadButton from '../skills/WorkshopUploadButton'

export type MarketTab = 'skills' | 'plugins' | 'bots'

interface BotItem {
  id: string
  name: string
  soul?: string
}

/** Exactly the row shape `WorkshopUploadButton` renders in its item picker. */
interface PublishableItem {
  slug: string
  name: string
  nameEn?: string
  description?: string
  descriptionEn?: string
}

const api = (): Window['api'] => (window as unknown as Window).api

/**
 * #U3 — the Market page owns ONE upload slot.
 *
 * The Steam Workshop shelf is reachable from three tabs (Skills / Plugins / Bots),
 * so the publish button must sit in ONE place: the far right of the single top
 * `.ft-skills-header.ft-market-tabs` row, right across from the `Skills | Plugins |
 * Bots` switch. The Bots tab always did that; the Skills and Plugins tabs used to
 * mount `<SkillsPanel catalog view="workshop">` / `<PluginsPanel catalog
 * view="workshop">`, whose own `.ft-skills-header` collapsed to a second bar with
 * the upload button as its only flex child — far LEFT of a second row.
 *
 * Those two panels now take `hideWorkshopHeader` + `externalWorkshopRefreshKey` +
 * `externalAgreement` so this page can hoist the button and the agreement banner
 * into its own header, and the shelf still refreshes/notifies through the panel.
 */
export default function MarketPage({
  bots,
  onRefresh,
  onInstall,
}: {
  bots: BotItem[]
  onRefresh: () => void
  onInstall?: (botId: string) => void
}): JSX.Element {
  const { settings } = useSettings()
  const { locale } = settings
  const [tab, setTab] = useState<MarketTab>('skills')
  const [refreshKey, setRefreshKey] = useState(0)
  const [agreementNeeded, setAgreementNeeded] = useState(false)
  const [agreementUrl, setAgreementUrl] = useState('')
  // Publishable rows for the upload picker: the SAME local rows the panel below
  // lists, fetched with the SAME call each panel makes in catalog mode
  // (`skillsList({ catalog: true })`, `pluginsList({})`), so a skill/plugin you
  // can see here is exactly one you can publish — never a second fetch shape.
  const [skillItems, setSkillItems] = useState<PublishableItem[]>([])
  const [pluginItems, setPluginItems] = useState<PublishableItem[]>([])

  useEffect(() => {
    if (tab === 'bots') return
    let cancelled = false
    void (async () => {
      try {
        if (tab === 'skills') {
          const res = (await api().skillsList({ catalog: true })) as {
            ok: boolean
            value?: { slug: string; name: string; description?: string }[]
          }
          if (cancelled || !res?.ok || !Array.isArray(res.value)) return
          setSkillItems(
            res.value.map((row) => ({
              slug: row.slug,
              name: row.name,
              description: row.description,
            })),
          )
        } else {
          const res = (await api().pluginsList({})) as {
            ok: boolean
            value?: {
              slug: string
              name: string
              nameEn?: string
              description?: string
              descriptionEn?: string
            }[]
          }
          if (cancelled || !res?.ok || !Array.isArray(res.value)) return
          setPluginItems(
            res.value.map((row) => ({
              slug: row.slug,
              name: row.name,
              nameEn: row.nameEn,
              description: row.description,
              descriptionEn: row.descriptionEn,
            })),
          )
        }
      } catch {
        // The panel below owns the error toast; the picker just stays empty.
      }
    })()
    return () => {
      cancelled = true
    }
  }, [tab, refreshKey])

  const handleUploaded = useCallback(() => {
    setRefreshKey((k) => k + 1)
    onRefresh?.()
  }, [onRefresh])

  const handleNeedAgreement = useCallback((url: string) => {
    setAgreementUrl(url)
    setAgreementNeeded(true)
  }, [])

  return (
    <div className="ft-auto-panel ft-market">
      <div className="ft-skills-header ft-market-tabs">
        <Segmented
          size="small"
          value={tab}
          onChange={(v) => {
            setTab(v as MarketTab)
            // #U3 — an agreement banner armed on one tab belongs to that tab only:
            // it must never leak onto the tab the user switched to.
            setAgreementNeeded(false)
            setAgreementUrl('')
          }}
          options={[
            { label: t(locale, 'marketplace.tab.skills'), value: 'skills' },
            { label: t(locale, 'marketplace.tab.plugins'), value: 'plugins' },
            { label: t(locale, 'marketplace.tab.bots'), value: 'bots' },
          ]}
        />
        {tab === 'skills' ? (
          <WorkshopUploadButton
            kind="skill"
            items={skillItems}
            onUploaded={handleUploaded}
            onNeedAgreement={handleNeedAgreement}
          />
        ) : tab === 'plugins' ? (
          <WorkshopUploadButton
            kind="plugin"
            items={pluginItems}
            onUploaded={handleUploaded}
            onNeedAgreement={handleNeedAgreement}
          />
        ) : (
          <WorkshopUploadButton
            kind="bot"
            items={bots.map((b) => ({ slug: b.id, name: b.name, description: b.soul ?? '' }))}
            onUploaded={handleUploaded}
            onNeedAgreement={handleNeedAgreement}
          />
        )}
      </div>
      <div className="ft-market-body">
        {tab === 'skills' ? (
          <SkillsPanel
            catalog
            view="workshop"
            onCreate={() => {}}
            hideWorkshopHeader
            externalWorkshopRefreshKey={refreshKey}
            externalAgreement={{ needed: agreementNeeded, url: agreementUrl }}
            onExternalAgreementHandled={() => setAgreementNeeded(false)}
          />
        ) : tab === 'plugins' ? (
          <PluginsPanel
            catalog
            view="workshop"
            onCreate={() => {}}
            hideWorkshopHeader
            externalWorkshopRefreshKey={refreshKey}
            externalAgreement={{ needed: agreementNeeded, url: agreementUrl }}
            onExternalAgreementHandled={() => setAgreementNeeded(false)}
          />
        ) : (
          <div className="ft-workshop-container">
            <WorkshopList kind="bot" refreshKey={refreshKey} agreementNeeded={agreementNeeded} agreementUrl={agreementUrl} onAgreementHandled={() => setAgreementNeeded(false)} onInstalled={(slug) => { if (slug && onInstall) onInstall(slug); else onRefresh() }} />
          </div>
        )}
      </div>
    </div>
  )
}
