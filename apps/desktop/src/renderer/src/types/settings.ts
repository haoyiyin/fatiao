import type { AppLocale } from '../i18n/i18n'

export type ThemeMode = 'light' | 'dark'

export interface AppSettings {
  version: 1
  theme: ThemeMode
  locale: AppLocale
  agentSandbox?: boolean
  agentMemory?: boolean
  workflowRunMode?: 'dry' | 'real'
}

export const defaultSettings: AppSettings = {
  version: 1,
  theme: 'dark',
  locale: 'zh',
  agentSandbox: false,
  agentMemory: true,
  workflowRunMode: 'dry'
}
