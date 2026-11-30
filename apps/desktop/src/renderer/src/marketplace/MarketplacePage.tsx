import { useState } from 'react'
import { Segmented } from 'antd'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import SkillsPanel from '../skills/SkillsPanel'
import PluginsPanel from '../plugins/PluginsPanel'

/** Which kind the page opens on — `plugins` is the composer's "configure this pack" jump. */
export type MarketplaceTab = 'skills' | 'plugins'

/**
 * #271 — 管理 (what you already have) vs 市场 (where you get more).
 *
 * This is the axis the rail label now names: the rail entry stopped being a shop
 * ("插件市场") and became 连接器 / Connectors — the single place a bot's outside
 * world is wired up. A connector is either installed (管理) or browsable (市场),
 * and either kind is a skill or a plugin — so the page is 2 × 2, and every cell
 * reuses the ONE panel the bot page already mounts:
 *
 *   管理 ▸ 技能   SkillsPanel   view="skills"     the installed skills, toggle/delete
 *   管理 ▸ 插件   PluginsPanel  view="installed"  the installed packs, toggle/delete
 *   市场 ▸ 技能   SkillsPanel   view="workshop"   the Workshop shelf, install
 *   市场 ▸ 插件   PluginsPanel  view="workshop"   the Workshop shelf, install
 *
 * Both panels are always `catalog` here: this page is the ONE owner of install and
 * uninstall. A bot's own Skills / Plugins tab mounts the same panels WITHOUT
 * `catalog` and WITHOUT `view`, so it can only switch installed items on/off and
 * keeps its own local shelf toggle exactly as #265 left it.
 *
 * `initialSelectedId` is the composer's jump: it opens 管理 ▸ 插件 on that pack's
 * config card (one mount, keyed per cell, like the old single page did).
 */
export type MarketplaceSection = 'manage' | 'market'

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
  const [kind, setKind] = useState<MarketplaceTab>(initialTab ?? 'skills')
  // 管理 first: the page is 连接器, and what you already have wired up is the subject.
  // (A "configure this pack" jump is likewise something already installed.)
  const [section, setSection] = useState<MarketplaceSection>('manage')
  // Consumed once: leaving 管理 ▸ 插件 and coming back must not re-open the card.
  const [jumpId, setJumpId] = useState<string | undefined>(initialSelectedId)

  return (
    <div className="ft-auto-panel ft-marketplace">
      <div className="ft-skills-header ft-marketplace-kinds">
        <Segmented
          size="small"
          value={section}
          onChange={(v) => {
            setSection(v as MarketplaceSection)
            setJumpId(undefined)
          }}
          options={[
            { label: t(locale, 'marketplace.section.manage'), value: 'manage' },
            { label: t(locale, 'marketplace.section.market'), value: 'market' },
          ]}
        />
        <Segmented
          size="small"
          value={kind}
          onChange={(v) => {
            setKind(v as MarketplaceTab)
            setJumpId(undefined)
          }}
          options={[
            { label: t(locale, 'marketplace.tab.skills'), value: 'skills' },
            { label: t(locale, 'marketplace.tab.plugins'), value: 'plugins' },
          ]}
        />
      </div>
      <div className="ft-marketplace-body">
        {kind === 'skills' ? (
          <SkillsPanel
            catalog
            key={`skills-${section}`}
            view={section === 'manage' ? 'skills' : 'workshop'}
            onCreate={onCreateSkill}
          />
        ) : (
          <PluginsPanel
            catalog
            key={`plugins-${section}`}
            view={section === 'manage' ? 'installed' : 'workshop'}
            initialSelectedId={section === 'manage' ? jumpId : undefined}
            onCreate={onCreatePlugin}
          />
        )}
      </div>
    </div>
  )
}
