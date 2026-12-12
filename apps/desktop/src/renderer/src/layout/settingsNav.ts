/** Open Settings → Model tab (composer “add custom model” jump). */
export const OPEN_SETTINGS_MODEL_EVENT = 'fatiao:open-settings-model'

export type SettingsTabKey = 'general' | 'model' | 'memory' | 'evolution' | 'about'

/** Detail carried on the model-page jump: which OAuth provider to pre-select. */
export interface OpenSettingsModelDetail {
  oauthProviderId?: string
}

/** Fire event; AppShell owns settings tab state (no pending consume race). */
export function openSettingsModelPage(): void {
  window.dispatchEvent(new Event(OPEN_SETTINGS_MODEL_EVENT))
}

/**
 * Open Settings ▸ Model and pre-open the Login card on a provider. The Steam
 * bonus banner uses this to land directly on FatiaoAI's bind form.
 */
export function openSettingsModelForOAuthLogin(providerId = 'fatiaoai-oauth'): void {
  window.dispatchEvent(
    new CustomEvent<OpenSettingsModelDetail>(OPEN_SETTINGS_MODEL_EVENT, {
      detail: { oauthProviderId: providerId },
    }),
  )
}

/** Open Plugins panel with a plugin config page selected (composer “add custom model” jump). */
export const OPEN_PLUGIN_CONFIG_EVENT = 'fatiao:open-plugin-config'

/** Open the generic plugin page (left-nav detail page) — a plugin calls this from
 *  its own UI when it has no access to the sidebar's onMainViewChange owner prop
 *  (e.g. its 设置 ▸ 插件 pointer card). */
export const OPEN_PLUGIN_PAGE_EVENT = 'fatiao:open-plugin-page'

export function openPluginPage(pluginId: string): void {
  window.dispatchEvent(new CustomEvent(OPEN_PLUGIN_PAGE_EVENT, { detail: { pluginId } }))
}

export function openPluginConfigPage(pluginId: string): void {
  window.dispatchEvent(new CustomEvent(OPEN_PLUGIN_CONFIG_EVENT, { detail: { pluginId } }))
}
