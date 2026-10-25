import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App as AntdApp, ConfigProvider, theme as antdTheme } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import enUS from 'antd/locale/en_US'
import arEG from 'antd/locale/ar_EG'
import { isRtlLocale } from './i18n/i18n'
import App from './App'
import GlobalErrorBoundary from './layout/GlobalErrorBoundary'
import { SettingsProvider, useSettings } from './state/SettingsContext'
import { installInputModalityTracking } from './chat/inputModality'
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
  const { settings, theme } = useSettings()

  const algorithm = theme === 'dark' ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm
  const antdLocale =
    settings.locale === 'zh' ? zhCN
    : settings.locale.split('-')[0].toLowerCase() === 'ar' ? arEG
    : enUS
  const token = theme === 'dark' ? darkTokens : lightTokens

  const components = {
    Button: theme === 'dark'
      ? {
          primaryColor: '#0a0a0a',
          algorithm: true as const
        }
      : {
          primaryColor: '#fafafa',
          algorithm: true as const
        },
    Layout: theme === 'dark'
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
    Input: theme === 'dark'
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
      contentBg: theme === 'dark' ? '#1a1a1a' : '#ffffff',
      headerBg: theme === 'dark' ? '#1a1a1a' : '#ffffff',
      footerBg: theme === 'dark' ? '#1a1a1a' : '#ffffff'
    },
    Drawer: {
      colorBgElevated: theme === 'dark' ? '#171717' : '#ffffff'
    },
    Dropdown: {
      colorBgElevated: theme === 'dark' ? '#1a1a1a' : '#ffffff'
    },
    Select: {
      colorBgElevated: theme === 'dark' ? '#1a1a1a' : '#ffffff'
    },
    Popover: {
      colorBgElevated: theme === 'dark' ? '#1a1a1a' : '#ffffff'
    },
    Tooltip: {
      colorBgSpotlight: theme === 'dark' ? '#262626' : '#171717'
    },
    Message: {
      contentBg: theme === 'dark' ? '#1a1a1a' : '#ffffff'
    },
    Notification: {
      colorBgElevated: theme === 'dark' ? '#1a1a1a' : '#ffffff'
    }
  }

  // GlobalErrorBoundary 放在 ConfigProvider 之内、App 之外：
  // - 需要 antd token/主题渲染 Result/Button（放在 ConfigProvider 之外会用默认主题也能渲染，但有主题更好）
  // - 同时仍兜住 App 内所有 provider（SessionProvider/SlotHost/AppShell）的渲染崩溃
  return (
    <ConfigProvider direction={isRtlLocale(settings.locale) ? 'rtl' : 'ltr'} locale={antdLocale} theme={{ algorithm, token, components }}>
      <AntdApp>
        <GlobalErrorBoundary>
          <App />
        </GlobalErrorBoundary>
      </AntdApp>
    </ConfigProvider>
  )
}

// QA-174 §1：键盘焦点环只在键盘导航后出现。必须在 createRoot 之前安装 ——
// 挂载/切会话的程序化 focus() 不该画出环（那时默认模态是 pointer）。
installInputModalityTracking()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <SettingsProvider>
      <ThemedApp />
    </SettingsProvider>
  </StrictMode>
)
