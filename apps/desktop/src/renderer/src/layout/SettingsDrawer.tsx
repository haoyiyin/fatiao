import { Drawer, Radio, Segmented } from 'antd'
import { BgColorsOutlined, GlobalOutlined } from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import type { AppLocale } from '../i18n/i18n'
import type { ThemeMode } from '../types/settings'

interface SettingsDrawerProps {
  open: boolean
  onClose: () => void
}

export default function SettingsDrawer({ open, onClose }: SettingsDrawerProps): JSX.Element {
  const { settings, setTheme, setLocale } = useSettings()
  const { locale } = settings

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={t(locale, 'settings.title')}
      width={320}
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
    </Drawer>
  )
}
