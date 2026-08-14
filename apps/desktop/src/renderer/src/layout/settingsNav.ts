/** Open Settings → Model tab (composer “add custom model” jump). */
export const OPEN_SETTINGS_MODEL_EVENT = 'fatiao:open-settings-model'

export type SettingsTabKey = 'general' | 'model' | 'memory' | 'evolution' | 'about'

/** Fire event; AppShell owns settings tab state (no pending consume race). */
export function openSettingsModelPage(): void {
  window.dispatchEvent(new Event(OPEN_SETTINGS_MODEL_EVENT))
}
