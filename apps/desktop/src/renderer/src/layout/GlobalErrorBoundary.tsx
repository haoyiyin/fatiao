import { Component, type ErrorInfo, type ReactNode } from 'react'
import { Button, Result, Typography } from 'antd'
import { getCurrentLocale, t } from '../i18n/i18n'

interface Props {
  children: ReactNode
}

interface State {
  error: Error | null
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
      const locale = getCurrentLocale()
      const title = t(locale, 'global.errorTitle')
      const reloadText = t(locale, 'global.errorReload')
      return (
        <Result
          status="error"
          title={title}
          subTitle={
            <Typography.Text type="secondary" ellipsis>
              {error.message || String(error)}
            </Typography.Text>
          }
          extra={
            <Button type="primary" onClick={() => location.reload()}>
              {reloadText}
            </Button>
          }
        />
      )
    }
    return this.props.children
  }
}
