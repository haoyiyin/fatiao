import type { AppLocale } from '../i18n/i18n'
import type { SessionPermissionMode } from './session'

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
  lastPermissionMode?: SessionPermissionMode | null
  /** One-shot in-memory migration notice from main settings store. */
  migrationNotice?: string | null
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
