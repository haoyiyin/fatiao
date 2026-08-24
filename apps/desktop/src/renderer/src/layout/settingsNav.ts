/** Open Settings → Model tab (composer “add custom model” jump). */
export const OPEN_SETTINGS_MODEL_EVENT = 'fatiao:open-settings-model'

export type SettingsTabKey = 'general' | 'model' | 'memory' | 'evolution' | 'about'

/** Fire event; AppShell owns settings tab state (no pending consume race). */
export function openSettingsModelPage(): void {
  window.dispatchEvent(new Event(OPEN_SETTINGS_MODEL_EVENT))
}

/** Open Plugins panel with a plugin config page selected (composer “add custom model” jump). */
export const OPEN_PLUGIN_CONFIG_EVENT = 'fatiao:open-plugin-config'

export function openPluginConfigPage(pluginId: string): void {
  window.dispatchEvent(new CustomEvent(OPEN_PLUGIN_CONFIG_EVENT, { detail: { pluginId } }))
}
