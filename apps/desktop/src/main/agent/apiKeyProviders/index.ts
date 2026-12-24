/**
 * Host-owned API-key provider catalog + store (#119).
 */
export {
  API_KEY_PROVIDER_PREFIX,
  LEGACY_PROVIDER_PACK_PREFIX,
  API_KEY_PROVIDER_SLUGS,
  BUILTIN_API_KEY_PROVIDERS,
  apiKeyProviderId,
  legacyPluginProviderId,
  isApiKeyProviderId,
  getApiKeyProviderPreset,
  normalizeLegacyApiKeyProviderId,
  type ApiKeyProviderSlug,
  type ApiKeyProviderModel,
  type ApiKeyProviderPreset,
} from './catalog'

export {
  MAX_API_KEY_PROVIDER_KEY_CHARS,
  ApiKeyProviderConfigSchema,
  ApiKeyProviderSettingsSchema,
  type ApiKeyProviderConfig,
  type ApiKeyProviderSettings,
  type ApiKeyProviderRow,
  type ApiKeyProviderRuntimeConfig,
  type Result,
  resolveApiKeyProviderSecret,
  resolveApiKeyProviderBaseUrl,
  migrateLegacyApiKeyProviders,
  listApiKeyProviderRows,
  saveApiKeyProviderConfig,
  clearApiKeyProviderKey,
  buildApiKeyProviderRuntimeConfigs,
} from './store'
