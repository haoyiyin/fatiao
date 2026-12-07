import { useState } from 'react'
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
  description?: string
}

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

  return (
    <div className="ft-auto-panel ft-market">
      <div className="ft-skills-header ft-market-tabs">
        <Segmented
          size="small"
          value={tab}
          onChange={(v) => setTab(v as MarketTab)}
          options={[
            { label: t(locale, 'marketplace.tab.skills'), value: 'skills' },
            { label: t(locale, 'marketplace.tab.plugins'), value: 'plugins' },
            { label: t(locale, 'marketplace.tab.bots'), value: 'bots' },
          ]}
        />
        {tab === 'bots' && (
          <WorkshopUploadButton
            kind="bot"
            items={bots.map((b) => ({ slug: b.id, name: b.name, description: b.description }))}
            onUploaded={() => { setRefreshKey((k) => k + 1); onRefresh?.() }}
            onNeedAgreement={(url) => { setAgreementUrl(url); setAgreementNeeded(true) }}
          />
        )}
      </div>
      <div className="ft-market-body">
        {tab === 'skills' ? (
          <SkillsPanel catalog view="workshop" onCreate={() => {}} />
        ) : tab === 'plugins' ? (
          <PluginsPanel catalog view="workshop" onCreate={() => {}} />
        ) : (
          <div className="ft-workshop-container">
            <WorkshopList kind="bot" refreshKey={refreshKey} agreementNeeded={agreementNeeded} agreementUrl={agreementUrl} onAgreementHandled={() => setAgreementNeeded(false)} onInstalled={(slug) => { if (slug && onInstall) onInstall(slug); else onRefresh() }} />
          </div>
        )}
      </div>
    </div>
  )
}
