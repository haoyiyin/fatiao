import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App as AntdApp, ConfigProvider, theme } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import enUS from 'antd/locale/en_US'
import App from './App'
import { SettingsProvider, useSettings } from './state/SettingsContext'
import './App.css'

const darkTokens: Record<string, string | number> = {
  colorPrimary: '#e5e5e5',
  colorInfo: '#60a5fa',
  colorBgBase: '#0d0d0d',
  colorBgContainer: '#171717',
  colorBgElevated: '#1a1a1a',
  colorBorder: 'rgba(255,255,255,0.08)',
  colorBorderSecondary: 'rgba(255,255,255,0.06)',
  colorText: 'rgba(255,255,255,0.92)',
  colorTextSecondary: 'rgba(255,255,255,0.55)',
  boxShadow: 'none',
  boxShadowSecondary: 'none',
  boxShadowTertiary: 'none',
  boxShadowCard: 'none',
  boxShadowPopoverArrow: 'none',
  boxShadowDrawerUp: 'none',
  boxShadowDrawerDown: 'none',
  boxShadowDrawerLeft: 'none',
  boxShadowDrawerRight: 'none',
  boxShadowTabsOverflowLeft: 'none',
  boxShadowTabsOverflowRight: 'none',
  boxShadowTabsOverflowTop: 'none',
  boxShadowTabsOverflowBottom: 'none',
  borderRadius: 10,
  borderRadiusLG: 16,
  controlHeight: 36,
  fontFamily: `system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif`
}

const lightTokens: Record<string, string | number> = {
  colorPrimary: '#171717',
  colorInfo: '#3b82f6',
  colorBgBase: '#fafafa',
  colorBgContainer: '#ffffff',
  colorBgElevated: '#ffffff',
  colorBorder: 'rgba(0,0,0,0.08)',
  colorBorderSecondary: 'rgba(0,0,0,0.06)',
  colorText: 'rgba(0,0,0,0.88)',
  colorTextSecondary: 'rgba(0,0,0,0.55)',
  boxShadow: 'none',
  boxShadowSecondary: 'none',
  boxShadowTertiary: 'none',
  boxShadowCard: 'none',
  boxShadowPopoverArrow: 'none',
  boxShadowDrawerUp: 'none',
  boxShadowDrawerDown: 'none',
  boxShadowDrawerLeft: 'none',
  boxShadowDrawerRight: 'none',
  boxShadowTabsOverflowLeft: 'none',
  boxShadowTabsOverflowRight: 'none',
  boxShadowTabsOverflowTop: 'none',
  boxShadowTabsOverflowBottom: 'none',
  borderRadius: 10,
  borderRadiusLG: 16,
  controlHeight: 36,
  fontFamily: `system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif`
}

function ThemedApp() {
  const { settings } = useSettings()

  const algorithm = settings.theme === 'dark' ? theme.darkAlgorithm : theme.defaultAlgorithm
  const antdLocale = settings.locale === 'zh' ? zhCN : enUS
  const token = settings.theme === 'dark' ? darkTokens : lightTokens

  const components = {
    Button: settings.theme === 'dark'
      ? {
          primaryColor: '#0a0a0a',
          algorithm: true as const
        }
      : {
          primaryColor: '#fafafa',
          algorithm: true as const
        },
    Layout: settings.theme === 'dark'
      ? {
          bodyBg: '#0d0d0d',
          siderBg: '#171717',
          headerBg: '#171717'
        }
      : {
          bodyBg: '#fafafa',
          siderBg: '#ffffff',
          headerBg: '#ffffff'
        },
    Input: settings.theme === 'dark'
      ? {
          colorBgContainer: '#1a1a1a',
          activeBorderColor: '#60a5fa',
          hoverBorderColor: 'rgba(255,255,255,0.18)'
        }
      : {
          colorBgContainer: '#ffffff',
          activeBorderColor: '#3b82f6',
          hoverBorderColor: 'rgba(0,0,0,0.18)'
        },
    Modal: {
      boxShadow: 'none',
      contentBg: settings.theme === 'dark' ? '#1a1a1a' : '#ffffff',
      headerBg: settings.theme === 'dark' ? '#1a1a1a' : '#ffffff',
      footerBg: settings.theme === 'dark' ? '#1a1a1a' : '#ffffff'
    },
    Drawer: {
      colorBgElevated: settings.theme === 'dark' ? '#171717' : '#ffffff'
    },
    Dropdown: {
      colorBgElevated: settings.theme === 'dark' ? '#1a1a1a' : '#ffffff'
    },
    Select: {
      colorBgElevated: settings.theme === 'dark' ? '#1a1a1a' : '#ffffff'
    },
    Popover: {
      colorBgElevated: settings.theme === 'dark' ? '#1a1a1a' : '#ffffff'
    },
    Tooltip: {
      colorBgSpotlight: settings.theme === 'dark' ? '#262626' : '#171717'
    },
    Message: {
      contentBg: settings.theme === 'dark' ? '#1a1a1a' : '#ffffff'
    },
    Notification: {
      colorBgElevated: settings.theme === 'dark' ? '#1a1a1a' : '#ffffff'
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
