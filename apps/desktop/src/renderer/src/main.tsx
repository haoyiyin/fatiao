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
  // 扁平化（§3）：圆角收敛到 8/10/6/4，控件高度 32/28，正文 13px。
  borderRadius: 8,
  borderRadiusLG: 10,
  borderRadiusSM: 6,
  borderRadiusXS: 4,
  controlHeight: 32,
  controlHeightSM: 28,
  fontSize: 13,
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
  // 扁平化（§3）：深/浅两套数值必须一致，只换配色不换几何。
  borderRadius: 8,
  borderRadiusLG: 10,
  borderRadiusSM: 6,
  borderRadiusXS: 4,
  controlHeight: 32,
  controlHeightSM: 28,
  fontSize: 13,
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

  // §3 扁平化：浮层（下拉/浮层/菜单/弹窗）一律没有阴影，靠 App.css 里
  // 全局的 1px var(--ft-border-strong) 描边跟背景分开。这里只放几何与配色 token。
  const popupBg = theme === 'dark' ? '#1a1a1a' : '#ffffff'
  const components = {
    Button: theme === 'dark'
      ? {
          primaryColor: '#0a0a0a',
          borderRadius: 8,
          borderRadiusSM: 6,
          defaultShadow: 'none',
          primaryShadow: 'none',
          algorithm: true as const
        }
      : {
          primaryColor: '#fafafa',
          borderRadius: 8,
          borderRadiusSM: 6,
          defaultShadow: 'none',
          primaryShadow: 'none',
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
      borderRadiusLG: 12, // 弹窗圆角直接写死 12，别跟着全局 10 走
      contentBg: theme === 'dark' ? '#1a1a1a' : '#ffffff',
      headerBg: theme === 'dark' ? '#1a1a1a' : '#ffffff',
      footerBg: theme === 'dark' ? '#1a1a1a' : '#ffffff'
    },
    Card: {
      borderRadiusLG: 12
    },
    Drawer: {
      colorBgElevated: theme === 'dark' ? '#171717' : '#ffffff'
    },
    Dropdown: {
      colorBgElevated: popupBg,
      boxShadow: 'none',
      boxShadowSecondary: 'none',
      paddingBlock: 4
    },
    Select: {
      colorBgElevated: popupBg,
      boxShadow: 'none',
      boxShadowSecondary: 'none',
      optionHeight: 32,
      optionPadding: '6px 10px',
      optionSelectedBg: theme === 'dark' ? '#262626' : '#f0f0f0',
      optionActiveBg: theme === 'dark' ? '#1f1f1f' : '#f5f5f5'
    },
    Popover: {
      colorBgElevated: popupBg,
      boxShadow: 'none',
      boxShadowSecondary: 'none'
    },
    Tooltip: {
      colorBgSpotlight: theme === 'dark' ? '#262626' : '#171717',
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
      // 5.29.3 的 Tabs ComponentToken 里没有 cardBorderRadius
      // （node_modules/antd/es/tabs/style/index.d.ts），卡片页签圆角实际由
      // borderRadiusLG 派生；§3 写明要这个 token，所以照样传下去，多传一个
      // 未知 token 对 antd 无害，将来升级 antd 会直接生效。这里的断言只为绕开
      // 缺失的类型声明。
      cardBorderRadius: 8
    } as Record<string, unknown>,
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
