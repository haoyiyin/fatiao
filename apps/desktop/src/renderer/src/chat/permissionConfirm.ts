import { App } from 'antd'
import { t, type AppLocale } from '../i18n/i18n'

/**
 * 跳过 (skip / yolo) turns the auto-approval reviewer off: every tool call runs
 * unreviewed. That is a big hammer, so switching to it always asks first.
 *
 * Uses App.useApp() modal — static Modal.confirm ignores ConfigProvider theme
 * (renders white in dark mode). onOk fires only if the user accepts.
 */
export function useConfirmSkipPermission(): (locale: AppLocale, onOk: () => void) => void {
  const { modal } = App.useApp()
  return (locale, onOk) => {
    modal.confirm({
      title: t(locale, 'chat.permissionSkipConfirmTitle'),
      content: t(locale, 'chat.permissionSkipConfirmDesc'),
      okText: t(locale, 'chat.permissionSkipConfirmOk'),
      cancelText: t(locale, 'common.cancel'),
      okButtonProps: { danger: true },
      centered: true,
      onOk,
    })
  }
}
