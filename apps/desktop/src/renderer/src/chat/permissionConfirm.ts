import { App } from 'antd'
import { t, type AppLocale } from '../i18n/i18n'

/**
 * Full-access (完全授权) is a big hammer: Stage-2/3 tools (mouse/key/mutators/mail)
 * will run without per-call approval. Always confirm before enabling.
 *
 * Uses App.useApp() modal — static Modal.confirm ignores ConfigProvider theme
 * (renders white in dark mode). onOk fires only if user accepts.
 */
export function useConfirmFullPermission(): (locale: AppLocale, onOk: () => void) => void {
  const { modal } = App.useApp()
  return (locale, onOk) => {
    modal.confirm({
      title: t(locale, 'chat.permissionFullConfirmTitle'),
      content: t(locale, 'chat.permissionFullConfirmDesc'),
      okText: t(locale, 'chat.permissionFullConfirmOk'),
      cancelText: t(locale, 'common.cancel'),
      okButtonProps: { danger: true },
      centered: true,
      onOk,
    })
  }
}
