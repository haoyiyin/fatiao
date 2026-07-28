import { createContext, useContext, useState, useEffect, useCallback, type ReactNode } from 'react'
import type { AppSettings, ThemeMode } from '../types/settings'
import type { AppLocale } from '../i18n/i18n'
import { loadSettings, saveSettings } from './storage'

interface SettingsContextValue {
  settings: AppSettings
  setTheme: (theme: ThemeMode) => void
  setLocale: (locale: AppLocale) => void
}

const SettingsContext = createContext<SettingsContextValue | null>(null)

export function SettingsProvider({ children }: { children: ReactNode }) {
  const [settings, setSettings] = useState<AppSettings>(() => loadSettings())

  // Sync data-theme attribute on documentElement
  useEffect(() => {
    document.documentElement.dataset.theme = settings.theme
  }, [settings.theme])

  const setTheme = useCallback((theme: ThemeMode) => {
    setSettings((prev) => {
      const next = { ...prev, theme }
      saveSettings(next)
      return next
    })
  }, [])

  const setLocale = useCallback((locale: AppLocale) => {
    setSettings((prev) => {
      const next = { ...prev, locale }
      saveSettings(next)
      return next
    })
  }, [])

  return (
    <SettingsContext.Provider value={{ settings, setTheme, setLocale }}>
      {children}
    </SettingsContext.Provider>
  )
}

export function useSettings(): SettingsContextValue {
  const ctx = useContext(SettingsContext)
  if (!ctx) throw new Error('useSettings must be used within SettingsProvider')
  return ctx
}
