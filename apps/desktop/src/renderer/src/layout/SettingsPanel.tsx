import { Segmented, Radio, Switch, Alert } from 'antd'
import { useState } from 'react'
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
import { t } from '../i18n/i18n'
import type { AppLocale } from '../i18n/i18n'
import type { ThemeMode } from '../types/settings'
import ModelAuthSection from './ModelAuthSection'
import MemorySection from './MemorySection'
import EvolutionSection from './EvolutionSection'
import AboutSection from './AboutSection'
import type { SettingsTabKey } from './settingsNav'

interface SettingsPanelProps {
  tab: SettingsTabKey
  onTabChange: (tab: SettingsTabKey) => void
}

export default function SettingsPanel({ tab, onTabChange }: SettingsPanelProps): JSX.Element {
  const { settings, sandboxAvailable, setTheme, setLocale, setAgentSandbox } = useSettings()
  const { locale } = settings
  const [noticeDismissed, setNoticeDismissed] = useState(
    () => localStorage.getItem('fatiao.permissionNoticeDismissed') === '1'
  )

  return (
    <div className="ft-settings-panel" style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      {settings.migrationNotice === 'permissionRelaxed' && !noticeDismissed && (
        <Alert
          type="info"
          showIcon
          closable
          message={t(locale, 'settings.permissionRelaxedNotice')}
          onClose={() => {
            localStorage.setItem('fatiao.permissionNoticeDismissed', '1')
            setNoticeDismissed(true)
          }}
          style={{ margin: '12px 16px 0' }}
        />
      )}
      <div style={{ padding: '12px 16px 0', display: 'flex', alignItems: 'center' }}>
        <Segmented
          value={tab}
          onChange={(val) => onTabChange(val as SettingsTabKey)}
          options={[
            { label: t(locale, 'settings.tabGeneral'), value: 'general', icon: <SettingOutlined /> },
            { label: t(locale, 'settings.tabModel'), value: 'model', icon: <CloudOutlined /> },
            { label: t(locale, 'settings.tabMemory'), value: 'memory', icon: <DatabaseOutlined /> },
            { label: t(locale, 'settings.tabEvolution'), value: 'evolution', icon: <ExperimentOutlined /> },
            { label: t(locale, 'settings.tabAbout'), value: 'about', icon: <InfoCircleOutlined /> }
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
              <Radio.Group
                value={settings.locale}
                onChange={(e) => setLocale(e.target.value as AppLocale)}
                optionType="button"
                buttonStyle="solid"
              >
                <Radio.Button value="zh">{t(locale, 'settings.langZh')}</Radio.Button>
                <Radio.Button value="en">{t(locale, 'settings.langEn')}</Radio.Button>
              </Radio.Group>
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
          <ModelAuthSection locale={locale} />
        ) : tab === 'memory' ? (
          <MemorySection />
        ) : tab === 'evolution' ? (
          <EvolutionSection />
        ) : (
          <AboutSection />
        )}
      </div>
    </div>
  )
}
