import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App as AntdApp, ConfigProvider, theme as antdTheme } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import enUS from 'antd/locale/en_US'
import arEG from 'antd/locale/ar_EG'
import { isRtlLocale, normalizeLocale } from './i18n/i18n'
import App from './App'
import GlobalErrorBoundary from './layout/GlobalErrorBoundary'
import { SettingsProvider, useSettings } from './state/SettingsContext'
import { installInputModalityTracking } from './chat/inputModality'
import './App.css'

// Precompute theme configs at module level to avoid new object references on every render.
const darkThemeConfig = {
  algorithm: antdTheme.darkAlgorithm,
  token: {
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
    // 扁平化（§3）：圆角收敛到 8/10/6/4，控件高度 32/28，正文 13px。
    borderRadius: 8,
    borderRadiusLG: 10,
    borderRadiusSM: 6,
    borderRadiusXS: 4,
    controlHeight: 32,
    controlHeightSM: 28,
    fontSize: 13,
    fontFamily: `system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif`
  },
  components: {
    Button: {
      primaryColor: '#0a0a0a',
      borderRadius: 8,
      borderRadiusSM: 6,
      defaultShadow: 'none',
      primaryShadow: 'none',
      algorithm: true as const
    },
    Layout: {
      bodyBg: '#0d0d0d',
      siderBg: '#171717',
      headerBg: '#171717'
    },
    Input: {
      colorBgContainer: '#1a1a1a',
      activeBorderColor: '#60a5fa',
      hoverBorderColor: 'rgba(255,255,255,0.18)'
    },
    Modal: {
      boxShadow: 'none',
      borderRadiusLG: 12,
      contentBg: '#1a1a1a',
      headerBg: '#1a1a1a',
      footerBg: '#1a1a1a'
    },
    Card: {
      borderRadiusLG: 12
    },
    Drawer: {
      colorBgElevated: '#171717'
    },
    Dropdown: {
      colorBgElevated: '#1a1a1a',
      boxShadow: 'none',
      boxShadowSecondary: 'none',
      paddingBlock: 4
    },
    Select: {
      colorBgElevated: '#1a1a1a',
      boxShadow: 'none',
      boxShadowSecondary: 'none',
      optionHeight: 32,
      optionPadding: '6px 10px',
      optionSelectedBg: '#262626',
      optionActiveBg: '#1f1f1f'
    },
    Popover: {
      colorBgElevated: '#1a1a1a',
      boxShadow: 'none',
      boxShadowSecondary: 'none'
    },
    Tooltip: {
      colorBgSpotlight: '#262626',
      boxShadow: 'none',
      boxShadowSecondary: 'none'
    },
    Menu: {
      itemBorderRadius: 6,
      itemMarginInline: 0,
      itemHeight: 32
    },
    Segmented: {
      borderRadius: 8
    },
    Tabs: {
      cardBorderRadius: 8
    } as Record<string, unknown>,
    Message: {
      contentBg: '#1a1a1a'
    },
    Notification: {
      colorBgElevated: '#1a1a1a'
    }
  }
}

const lightThemeConfig = {
  algorithm: antdTheme.defaultAlgorithm,
  token: {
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
    // 扁平化（§3）：深/浅两套数值必须一致，只换配色不换几何。
    borderRadius: 8,
    borderRadiusLG: 10,
    borderRadiusSM: 6,
    borderRadiusXS: 4,
    controlHeight: 32,
    controlHeightSM: 28,
    fontSize: 13,
    fontFamily: `system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif`
  },
  components: {
    Button: {
      primaryColor: '#fafafa',
      borderRadius: 8,
      borderRadiusSM: 6,
      defaultShadow: 'none',
      primaryShadow: 'none',
      algorithm: true as const
    },
    Layout: {
      bodyBg: '#fafafa',
      siderBg: '#ffffff',
      headerBg: '#ffffff'
    },
    Input: {
      colorBgContainer: '#ffffff',
      activeBorderColor: '#3b82f6',
      hoverBorderColor: 'rgba(0,0,0,0.18)'
    },
    Modal: {
      boxShadow: 'none',
      borderRadiusLG: 12,
      contentBg: '#ffffff',
      headerBg: '#ffffff',
      footerBg: '#ffffff'
    },
    Card: {
      borderRadiusLG: 12
    },
    Drawer: {
      colorBgElevated: '#ffffff'
    },
    Dropdown: {
      colorBgElevated: '#ffffff',
      boxShadow: 'none',
      boxShadowSecondary: 'none',
      paddingBlock: 4
    },
    Select: {
      colorBgElevated: '#ffffff',
      boxShadow: 'none',
      boxShadowSecondary: 'none',
      optionHeight: 32,
      optionPadding: '6px 10px',
      optionSelectedBg: '#f0f0f0',
      optionActiveBg: '#f5f5f5'
    },
    Popover: {
      colorBgElevated: '#ffffff',
      boxShadow: 'none',
      boxShadowSecondary: 'none'
    },
    Tooltip: {
      colorBgSpotlight: '#171717',
      boxShadow: 'none',
      boxShadowSecondary: 'none'
    },
    Menu: {
      itemBorderRadius: 6,
      itemMarginInline: 0,
      itemHeight: 32
    },
    Segmented: {
      borderRadius: 8
    },
    Tabs: {
      cardBorderRadius: 8
    } as Record<string, unknown>,
    Message: {
      contentBg: '#ffffff'
    },
    Notification: {
      colorBgElevated: '#ffffff'
    }
  }
}

function ThemedApp() {
  const { settings, theme } = useSettings()
  const normalizedLocale = normalizeLocale(settings.locale)

  const antdLocale =
    normalizedLocale === 'zh' || normalizedLocale === 'zh-hant' ? zhCN
    : normalizedLocale.split('-')[0].toLowerCase() === 'ar' ? arEG
    : enUS

  return (
    <ConfigProvider direction={isRtlLocale(normalizedLocale) ? 'rtl' : 'ltr'} locale={antdLocale} theme={theme === 'dark' ? darkThemeConfig : lightThemeConfig}>
      <AntdApp>
        <App />
      </AntdApp>
    </ConfigProvider>
  )
}

// QA-174 §1：键盘焦点环只在键盘导航后出现。必须在 createRoot 之前安装 ——
// 挂载/切会话的程序化 focus() 不该画出环（那时默认模态是 pointer）。
installInputModalityTracking()

// Unhandled promise rejections must not silently corrupt state: log them and
// keep the UI alive (the error boundary only catches render/lifecycle errors).
if (typeof window !== 'undefined') {
  window.addEventListener('unhandledrejection', (event) => {
    console.error('[unhandledrejection]', event.reason)
  })
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <GlobalErrorBoundary>
      <SettingsProvider>
        <ThemedApp />
      </SettingsProvider>
    </GlobalErrorBoundary>
  </StrictMode>
)
