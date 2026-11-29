import { useState } from 'react'
import { Segmented } from 'antd'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import SkillsPanel from '../skills/SkillsPanel'
import PluginsPanel from '../plugins/PluginsPanel'

export type MarketplaceTab = 'skills' | 'plugins'

/**
 * #265 — the global Plugins page is gone; the Marketplace replaces it.
 *
 * Rail order is Activity ▸ Library ▸ Marketplace, owned by the host. The two
 * tabs reuse `SkillsPanel` / `PluginsPanel` in their **catalog** mode
 * (`catalog` prop) — that mode is exactly today's global page: install and
 * uninstall from the shared catalog. A bot's own Skills / Plugins tab mounts the
 * same panels WITHOUT `catalog`, so it can only switch installed items on/off.
 *
 * `initialSelectedId` is the composer's "configure this pack" jump: it opens the
 * Plugins tab on that pack's config card, one mount, like the old page did.
 */
export default function MarketplacePage({
  initialTab,
  initialSelectedId,
  onCreatePlugin,
  onCreateSkill,
}: {
  initialTab?: MarketplaceTab
  initialSelectedId?: string
  onCreatePlugin: () => void
  onCreateSkill: () => void
}): JSX.Element {
  const { settings } = useSettings()
  const { locale } = settings
  const [tab, setTab] = useState<MarketplaceTab>(initialTab ?? 'skills')

  return (
    <div className="ft-auto-panel ft-marketplace">
      <div className="ft-skills-header ft-marketplace-kind">
        <Segmented
          size="small"
          value={tab}
          onChange={(v) => setTab(v as MarketplaceTab)}
          options={[
            { label: t(locale, 'marketplace.tab.skills'), value: 'skills' },
            { label: t(locale, 'marketplace.tab.plugins'), value: 'plugins' },
          ]}
        />
      </div>
      {tab === 'skills' ? (
        <SkillsPanel catalog onCreate={onCreateSkill} />
      ) : (
        <PluginsPanel
          catalog
          initialSelectedId={initialSelectedId}
          onCreate={onCreatePlugin}
        />
      )}
    </div>
  )
}
