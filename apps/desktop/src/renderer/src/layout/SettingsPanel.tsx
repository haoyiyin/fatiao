import { useEffect, useState } from 'react'
import { Segmented, Select, Switch } from 'antd'
import {
  SettingOutlined,
  CloudOutlined,
  DatabaseOutlined,
  InfoCircleOutlined,
  BgColorsOutlined,
  GlobalOutlined,
  SafetyCertificateOutlined,
  ExperimentOutlined
} from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t, listLocales, subscribeLocales, localeDisplayName } from '../i18n/i18n'
import type { AppLocale } from '../i18n/i18n'
import type { ThemeMode } from '../types/settings'
import ModelAuthSection from './ModelAuthSection'
import MemorySection from './MemorySection'
import EvolutionSection from './EvolutionSection'
import AboutSection from './AboutSection'
import type { SettingsTabKey } from './settingsNav'
import { HostSlotOutlet, useSlotEntries, useSlotHasOccupant } from '../slots/SlotHost'

interface SettingsPanelProps {
  tab: SettingsTabKey
  onTabChange: (tab: SettingsTabKey) => void
}

export default function SettingsPanel({ tab, onTabChange }: SettingsPanelProps): JSX.Element {
  const { settings, sandboxAvailable, setTheme, setLocale, setAgentSandbox } = useSettings()
  const { locale } = settings
  const [localeVersion, setLocaleVersion] = useState(0)
  useEffect(() => subscribeLocales(() => setLocaleVersion((v) => v + 1)), [])
  const modelTaken = useSlotHasOccupant('settings.model')
  const evolutionTaken = useSlotHasOccupant('shell.main.evolution')
  const tabEntries = useSlotEntries('settings.tab')
  const tabStr = tab as string
  const activePluginId = tabStr.startsWith('plugin:') ? tabStr.slice('plugin:'.length) : null
  const memoryOn = settings.agentMemory !== false
  const evolutionOn = settings.agentSelfImprove !== false

  useEffect(() => {
    if (tab === 'memory' && settings.agentMemory === false) onTabChange('general')
    if (tab === 'evolution' && settings.agentSelfImprove === false) onTabChange('general')
  }, [tab, settings.agentMemory, settings.agentSelfImprove, onTabChange])

  return (
    <div className="ft-settings-panel" style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <div style={{ padding: '12px 16px 0', display: 'flex', alignItems: 'center' }}>
        <Segmented
          value={tab}
          onChange={(val) => onTabChange(val as SettingsTabKey)}
          options={[
            { label: t(locale, 'settings.tabGeneral'), value: 'general', icon: <SettingOutlined /> },
            { label: t(locale, 'settings.tabModel'), value: 'model', icon: <CloudOutlined /> },
            ...(memoryOn
              ? [{ label: t(locale, 'settings.tabMemory'), value: 'memory' as const, icon: <DatabaseOutlined /> }]
              : []),
            ...(evolutionOn
              ? [{ label: t(locale, 'settings.tabEvolution'), value: 'evolution' as const, icon: <ExperimentOutlined /> }]
              : []),
            { label: t(locale, 'settings.tabAbout'), value: 'about', icon: <InfoCircleOutlined /> },
            ...tabEntries.map((entry) => ({
              label: <HostSlotOutlet name="settings.tab" opts={{ filterId: entry.id }} />,
              value: 'plugin:' + entry.id,
            })),
          ]}
        />
      </div>
      <div style={{ flex: 1, overflow: 'auto', minHeight: 0, padding: 16 }}>
        {tab === 'general' ? (
          <>
            <div style={{ marginBottom: 24 }}>
              <div style={{ marginBottom: 8, fontWeight: 500 }}>
                <BgColorsOutlined /> {t(locale, 'settings.theme')}
              </div>
              <Segmented
                value={settings.theme}
                onChange={(val) => setTheme(val as ThemeMode)}
                options={[
                  { label: t(locale, 'settings.themeDark'), value: 'dark' },
                  { label: t(locale, 'settings.themeLight'), value: 'light' }
                ]}
                block
              />
            </div>

            <div style={{ marginBottom: 24 }}>
              <div style={{ marginBottom: 8, fontWeight: 500 }}>
                <GlobalOutlined /> {t(locale, 'settings.language')}
              </div>
              <Select
                value={settings.locale}
                onChange={(v) => setLocale(v)}
                style={{ width: 200 }}
                options={listLocales().map((code) => ({
                  value: code,
                  label: localeDisplayName(code),
                }))}
              />
            </div>

            <div style={{ marginBottom: 24 }}>
              <div style={{ marginBottom: 8, fontWeight: 500 }}>
                <SafetyCertificateOutlined /> {t(locale, 'settings.sandbox')}
              </div>
              <div style={{ marginBottom: 8, fontSize: 13, color: 'var(--ft-text-secondary)' }}>
                {t(locale, 'settings.sandboxDesc')}
              </div>
              <Switch
                checked={settings.agentSandbox === true}
                onChange={setAgentSandbox}
                disabled={!sandboxAvailable}
              />
              {!sandboxAvailable && (
                <span style={{ marginLeft: 8, fontSize: 12, color: 'var(--ft-text-muted)' }}>
                  {t(locale, 'settings.sandboxUnavailable')}
                </span>
              )}
            </div>
          </>
        ) : tab === 'model' ? (
          <>
            <ModelAuthSection locale={locale} />
            {modelTaken ? <HostSlotOutlet name="settings.model" /> : null}
          </>
        ) : tab === 'memory' ? (
          <MemorySection />
        ) : tab === 'evolution' ? (
          evolutionTaken ? <HostSlotOutlet name="shell.main.evolution" /> : <EvolutionSection />
        ) : (
          activePluginId ? (
            <HostSlotOutlet name="settings.tab" opts={{ filterId: activePluginId }} />
          ) : (
            <AboutSection />
          )
        )}
      </div>
    </div>
  )
}
