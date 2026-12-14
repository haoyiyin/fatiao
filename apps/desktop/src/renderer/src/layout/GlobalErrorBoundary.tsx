import { Component, type ErrorInfo, type ReactNode } from 'react'
import { Button, Result, Typography } from 'antd'
import { getCurrentLocale, normalizeLocale, t } from '../i18n/i18n'

interface Props {
  children: ReactNode
}

interface State {
  error: Error | null
}

function resetCorruptedSettingsAndReload(): void {
  try {
    localStorage.removeItem('fatiao.settings.v1')
  } catch {
    // A storage failure must not block the reload escape hatch.
  }
  location.reload()
}

export default class GlobalErrorBoundary extends Component<Props, State> {
  override state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[GlobalBoundary]', error, info.componentStack)
  }

  override render(): ReactNode {
    const { error } = this.state
    if (error) {
      const locale = normalizeLocale(getCurrentLocale())
      const title = t(locale, 'global.errorTitle')
      const reloadText = t(locale, 'global.errorReload')
      const resetText = t(locale, 'global.errorResetSettings')
      return (
        <Result
          status="error"
          title={title}
          subTitle={
            <Typography.Text type="secondary" ellipsis>
              {error.message || String(error)}
            </Typography.Text>
          }
          extra={[
            <Button key="reload" type="primary" onClick={() => location.reload()}>
              {reloadText}
            </Button>,
            <Button key="reset" onClick={resetCorruptedSettingsAndReload} data-ft-global-reset-settings="1">
              {resetText}
            </Button>,
          ]}
        />
      )
    }
    return this.props.children
  }
}
