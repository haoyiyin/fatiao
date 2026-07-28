import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App as AntdApp, ConfigProvider, theme } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import enUS from 'antd/locale/en_US'
import App from './App'
import { SettingsProvider, useSettings } from './state/SettingsContext'
import './App.css'

const darkTokens: Record<string, string | number> = {
  colorPrimary: '#5eeab4',
  colorInfo: '#5eeab4',
  colorBgBase: '#0d0d0d',
  colorBgContainer: '#141414',
  colorBgElevated: '#1a1a1a',
  colorBorder: 'rgba(255,255,255,0.08)',
  colorBorderSecondary: 'rgba(255,255,255,0.06)',
  colorText: 'rgba(255,255,255,0.92)',
  colorTextSecondary: 'rgba(255,255,255,0.55)',
  borderRadius: 10,
  borderRadiusLG: 16,
  controlHeight: 36,
  fontFamily: `system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif`
}

const lightTokens: Record<string, string | number> = {
  colorPrimary: '#10b981',
  colorInfo: '#10b981',
  colorBgBase: '#f5f5f5',
  colorBgContainer: '#ffffff',
  colorBgElevated: '#ffffff',
  colorBorder: 'rgba(0,0,0,0.08)',
  colorBorderSecondary: 'rgba(0,0,0,0.06)',
  colorText: 'rgba(0,0,0,0.88)',
  colorTextSecondary: 'rgba(0,0,0,0.55)',
  borderRadius: 10,
  borderRadiusLG: 16,
  controlHeight: 36,
  fontFamily: `system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif`
}

const baseComponents = {
  Button: {
    primaryColor: '#0a1f17',
    algorithm: true as const
  }
}

function ThemedApp() {
  const { settings } = useSettings()

  const algorithm = settings.theme === 'dark' ? theme.darkAlgorithm : theme.defaultAlgorithm
  const antdLocale = settings.locale === 'zh' ? zhCN : enUS
  const token = settings.theme === 'dark' ? darkTokens : lightTokens

  const components = {
    ...baseComponents,
    Layout: settings.theme === 'dark'
      ? {
          bodyBg: '#0d0d0d',
          siderBg: '#141414',
          headerBg: '#141414',
          triggerBg: '#1a1a1a',
          triggerColor: 'rgba(255,255,255,0.65)'
        }
      : {
          bodyBg: '#f4f5f7',
          siderBg: '#ffffff',
          headerBg: '#ffffff',
          triggerBg: '#f5f5f5',
          triggerColor: 'rgba(0,0,0,0.55)'
        },
    Input: settings.theme === 'dark'
      ? {
          colorBgContainer: '#1a1a1a',
          activeBorderColor: '#5eeab4',
          hoverBorderColor: 'rgba(94,234,180,0.45)'
        }
      : {
          colorBgContainer: '#f5f5f5',
          activeBorderColor: '#10b981',
          hoverBorderColor: 'rgba(16,185,129,0.45)'
        }
  }

  return (
    <ConfigProvider locale={antdLocale} theme={{ algorithm, token, components }}>
      <AntdApp>
        <App />
      </AntdApp>
    </ConfigProvider>
  )
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <SettingsProvider>
      <ThemedApp />
    </SettingsProvider>
  </StrictMode>
)
