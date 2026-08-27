import { useEffect, useState } from 'react'
import {
  MinusOutlined,
  BorderOutlined,
  SwitcherOutlined,
  CloseOutlined,
} from '@ant-design/icons'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'

export default function TitleBar(): JSX.Element {
  const { settings } = useSettings()
  const [maximized, setMaximized] = useState(false)

  // Sync tray menu language on mount + each locale change.
  useEffect(() => {
    void window.api.traySetLocale(settings.locale)
  }, [settings.locale])

  // Reflect current maximized state on mount, keep it live via subscription.
  useEffect(() => {
    let alive = true
    void window.api.windowIsMaximized().then((r) => {
      if (alive && r.ok) setMaximized(!!r.maximized)
    })
    const unsub = window.api.onWindowMaximizedChanged(({ maximized: m }) => setMaximized(m))
    return () => {
      alive = false
      unsub()
    }
  }, [])

  const handleDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    // Double-clicking a control button shouldn't also toggle maximize.
    if ((e.target as HTMLElement).closest('button')) return
    if (window.api.platform !== 'darwin') void window.api.windowMaximizeToggle()
  }

  const maxLabel = maximized
    ? t(settings.locale, 'titlebar.restore')
    : t(settings.locale, 'titlebar.maximize')

  return (
    <div className="ft-titlebar" onDoubleClick={handleDoubleClick}>
      {/* macOS already has native traffic-light controls; left region is drag area. */}
      {window.api.platform !== 'darwin' && (
        <>
          <button
            type="button"
            className="ft-titlebar-btn"
            onClick={() => void window.api.windowMinimize()}
            title={t(settings.locale, 'titlebar.minimize')}
            aria-label={t(settings.locale, 'titlebar.minimize')}
          >
            <MinusOutlined />
          </button>
          <button
            type="button"
            className="ft-titlebar-btn"
            onClick={() => void window.api.windowMaximizeToggle()}
            title={maxLabel}
            aria-label={maxLabel}
          >
            {maximized ? <SwitcherOutlined /> : <BorderOutlined />}
          </button>
          <button
            type="button"
            className="ft-titlebar-btn ft-titlebar-close"
            onClick={() => void window.api.windowClose()}
            title={t(settings.locale, 'titlebar.close')}
            aria-label={t(settings.locale, 'titlebar.close')}
          >
            <CloseOutlined />
          </button>
        </>
      )}
    </div>
  )
}
