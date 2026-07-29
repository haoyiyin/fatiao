import { Drawer, Radio, Segmented, Switch } from 'antd'
import { BgColorsOutlined, GlobalOutlined, SafetyCertificateOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import type { AppLocale } from '../i18n/i18n'
import type { ThemeMode } from '../types/settings'
import ModelAuthSection from './ModelAuthSection'

interface SettingsDrawerProps {
  open: boolean
  onClose: () => void
}

export default function SettingsDrawer({ open, onClose }: SettingsDrawerProps): JSX.Element {
  const { settings, sandboxAvailable, setTheme, setLocale, setAgentSandbox } = useSettings()
  const { locale } = settings

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={t(locale, 'settings.title')}
      width={380}
      destroyOnClose
    >
      <div style={{ marginBottom: 24 }}>
        <div style={{ marginBottom: 8, fontWeight: 500 }} title={t(locale, 'settings.theme')}>
          <BgColorsOutlined aria-label={t(locale, 'settings.theme')} />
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
        <div style={{ marginBottom: 8, fontWeight: 500 }} title={t(locale, 'settings.language')}>
          <GlobalOutlined aria-label={t(locale, 'settings.language')} />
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
        <div style={{ marginBottom: 8, fontWeight: 500 }} title={t(locale, 'settings.sandbox')}>
          <SafetyCertificateOutlined aria-label={t(locale, 'settings.sandbox')} />
        </div>
        <div style={{ marginBottom: 8, fontSize: 13, color: 'var(--fatiao-text-secondary, #888)' }}>
          {t(locale, 'settings.sandboxDesc')}
        </div>
        <Switch
          checked={settings.agentSandbox === true}
          onChange={setAgentSandbox}
          disabled={!sandboxAvailable}
        />
        {!sandboxAvailable && (
          <span style={{ marginLeft: 8, fontSize: 12, color: 'var(--fatiao-text-tertiary, #999)' }}>
            {t(locale, 'settings.sandboxUnavailable')}
          </span>
        )}
      </div>

      <ModelAuthSection locale={locale} />
    </Drawer>
  )
}
