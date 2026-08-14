import type { AppLocale } from '../i18n/i18n'

export type ThemeMode = 'light' | 'dark'

export interface LastChatModel {
  providerId: string
  modelId: string
}

export interface AppSettings {
  version: 1
  theme: ThemeMode
  locale: AppLocale
  agentSandbox?: boolean
  agentMemory?: boolean
  agentSelfImprove?: boolean
  /** Last model used in chat (per-task override memory for NewTask default). */
  lastChatModel?: LastChatModel | null
  /** Last permission mode selected; used as default for new sessions. */
  lastPermissionMode?: 'default' | 'full' | null
}

export const defaultSettings: AppSettings = {
  version: 1,
  theme: 'dark',
  locale: 'zh',
  agentSandbox: false,
  agentMemory: true,
  agentSelfImprove: true,
  lastChatModel: null,
  lastPermissionMode: null,
}
