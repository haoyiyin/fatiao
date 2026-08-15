import { createContext, useContext, useState, useEffect, useCallback, type ReactNode } from 'react'
import type { AppSettings, ThemeMode, LastChatModel } from '../types/settings'
import type { SessionPermissionMode } from '../types/session'
import type { AppLocale } from '../i18n/i18n'
import { loadSettings, saveSettings, migratePermissionMode } from './storage'

interface SettingsContextValue {
  settings: AppSettings
  sandboxAvailable: boolean
  setTheme: (theme: ThemeMode) => void
  setLocale: (locale: AppLocale) => void
  setAgentSandbox: (on: boolean) => void
  setAgentMemory: (on: boolean) => void
  setAgentSelfImprove: (on: boolean) => void
  setLastChatModel: (model: LastChatModel | null) => void
  setLastPermissionMode: (mode: SessionPermissionMode) => void
}

const SettingsContext = createContext<SettingsContextValue | null>(null)

export function SettingsProvider({ children }: { children: ReactNode }) {
  const [settings, setSettings] = useState<AppSettings>(() => {
    const loaded = loadSettings()
    if (loaded.lastPermissionMode == null) return loaded
    return { ...loaded, lastPermissionMode: migratePermissionMode(loaded.lastPermissionMode) }
  })
  const [sandboxAvailable, setSandboxAvailable] = useState(false)

  // Hydrate agentSandbox + sandboxAvailable from main on mount
  useEffect(() => {
    const hydrate = async () => {
      try {
        const result = (await window.api.settingsGet()) as {
          ok: boolean
          value?: {
            agentSandbox?: boolean
            agentMemory?: boolean
            agentSelfImprove?: boolean
            sandboxAvailable?: boolean
            migrationNotice?: string | null
          }
        }
        if (result?.ok && result.value) {
          const { agentSandbox, agentMemory, agentSelfImprove, sandboxAvailable: avail, migrationNotice } =
            result.value
          if (typeof avail === 'boolean') setSandboxAvailable(avail)
          setSettings((prev) => {
            const next = {
              ...prev,
              agentSandbox: typeof agentSandbox === 'boolean' ? agentSandbox : false,
              agentMemory: typeof agentMemory === 'boolean' ? agentMemory : true,
              agentSelfImprove: typeof agentSelfImprove === 'boolean' ? agentSelfImprove : true,
              migrationNotice: typeof migrationNotice === 'string' ? migrationNotice : null
            }
            saveSettings(next)
            return next
          })
        }
      } catch (err) {
        console.warn('Failed to hydrate settings from main', err)
      }
    }
    hydrate()
  }, [])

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

  const setAgentSandbox = useCallback(async (on: boolean) => {
    // Optimistic update
    setSettings((prev) => {
      const next = { ...prev, agentSandbox: on }
      saveSettings(next)
      return next
    })
    try {
      const result = (await window.api.settingsSet({ agentSandbox: on })) as {
        ok: boolean
        value?: { agentSandbox?: boolean; sandboxAvailable?: boolean }
      }
      if (!result?.ok) {
        // Re-hydrate from main on failure
        await rehydrate()
      }
    } catch (err) {
      console.warn('Failed to persist agentSandbox to main', err)
      await rehydrate()
    }

    async function rehydrate() {
      try {
        const result = (await window.api.settingsGet()) as {
          ok: boolean
          value?: {
            agentSandbox?: boolean
            agentMemory?: boolean
            agentSelfImprove?: boolean
            sandboxAvailable?: boolean
          }
        }
        if (result?.ok && result.value) {
          const { agentSandbox, agentMemory, agentSelfImprove, sandboxAvailable: avail } =
            result.value
          if (typeof avail === 'boolean') setSandboxAvailable(avail)
          setSettings((prev) => {
            const next = {
              ...prev,
              agentSandbox: typeof agentSandbox === 'boolean' ? agentSandbox : false,
              agentMemory: typeof agentMemory === 'boolean' ? agentMemory : true,
              agentSelfImprove: typeof agentSelfImprove === 'boolean' ? agentSelfImprove : true
            }
            saveSettings(next)
            return next
          })
        }
      } catch (e) {
        console.warn('Failed to rehydrate settings after setAgentSandbox failure', e)
      }
    }
  }, [])

  const setAgentMemory = useCallback(async (on: boolean) => {
    // Optimistic update
    setSettings((prev) => {
      const next = { ...prev, agentMemory: on }
      saveSettings(next)
      return next
    })
    try {
      const result = (await window.api.settingsSet({ agentMemory: on })) as {
        ok: boolean
        value?: { agentMemory?: boolean }
      }
      if (!result?.ok) {
        await rehydrate()
      }
    } catch (err) {
      console.warn('Failed to persist agentMemory to main', err)
      await rehydrate()
    }

    async function rehydrate() {
      try {
        const result = (await window.api.settingsGet()) as {
          ok: boolean
          value?: {
            agentSandbox?: boolean
            agentMemory?: boolean
            agentSelfImprove?: boolean
            sandboxAvailable?: boolean
          }
        }
        if (result?.ok && result.value) {
          const { agentSandbox, agentMemory, agentSelfImprove, sandboxAvailable: avail } =
            result.value
          if (typeof avail === 'boolean') setSandboxAvailable(avail)
          setSettings((prev) => {
            const next = {
              ...prev,
              agentSandbox: typeof agentSandbox === 'boolean' ? agentSandbox : false,
              agentMemory: typeof agentMemory === 'boolean' ? agentMemory : true,
              agentSelfImprove: typeof agentSelfImprove === 'boolean' ? agentSelfImprove : true
            }
            saveSettings(next)
            return next
          })
        }
      } catch (e) {
        console.warn('Failed to rehydrate settings after setAgentMemory failure', e)
      }
    }
  }, [])

  const setAgentSelfImprove = useCallback(async (on: boolean) => {
    // Optimistic update
    setSettings((prev) => {
      const next = { ...prev, agentSelfImprove: on }
      saveSettings(next)
      return next
    })
    try {
      const result = (await window.api.settingsSet({ agentSelfImprove: on })) as {
        ok: boolean
        value?: { agentSelfImprove?: boolean }
      }
      if (!result?.ok) {
        await rehydrate()
      }
    } catch (err) {
      console.warn('Failed to persist agentSelfImprove to main', err)
      await rehydrate()
    }

    async function rehydrate() {
      try {
        const result = (await window.api.settingsGet()) as {
          ok: boolean
          value?: {
            agentSandbox?: boolean
            agentMemory?: boolean
            agentSelfImprove?: boolean
            sandboxAvailable?: boolean
          }
        }
        if (result?.ok && result.value) {
          const { agentSandbox, agentMemory, agentSelfImprove, sandboxAvailable: avail } =
            result.value
          if (typeof avail === 'boolean') setSandboxAvailable(avail)
          setSettings((prev) => {
            const next = {
              ...prev,
              agentSandbox: typeof agentSandbox === 'boolean' ? agentSandbox : false,
              agentMemory: typeof agentMemory === 'boolean' ? agentMemory : true,
              agentSelfImprove: typeof agentSelfImprove === 'boolean' ? agentSelfImprove : true
            }
            saveSettings(next)
            return next
          })
        }
      } catch (e) {
        console.warn('Failed to rehydrate settings after setAgentSelfImprove failure', e)
      }
    }
  }, [])

  const setLastChatModel = useCallback((model: LastChatModel | null) => {
    setSettings((prev) => {
      const next = { ...prev, lastChatModel: model }
      saveSettings(next)
      return next
    })
  }, [])

  const setLastPermissionMode = useCallback((mode: SessionPermissionMode) => {
    setSettings((prev) => {
      const next = { ...prev, lastPermissionMode: mode }
      saveSettings(next)
      return next
    })
  }, [])

  return (
    <SettingsContext.Provider
      value={{
        settings,
        sandboxAvailable,
        setTheme,
        setLocale,
        setAgentSandbox,
        setAgentMemory,
        setAgentSelfImprove,
        setLastChatModel,
        setLastPermissionMode,
      }}
    >
      {children}
    </SettingsContext.Provider>
  )
}

export function useSettings(): SettingsContextValue {
  const ctx = useContext(SettingsContext)
  if (!ctx) throw new Error('useSettings must be used within SettingsProvider')
  return ctx
}
