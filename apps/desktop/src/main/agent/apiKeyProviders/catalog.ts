/**
 * Host-owned API-key provider catalog (#119).
 *
 * The 13 bundled API-key provider packs (`resources/plugins/provider-*`) retire
 * into host-owned catalog data. Every preset is copied verbatim from the pack's
 * `plugin.json` / `provider.json` / `options.json` so model ids, wire APIs,
 * per-model api overrides (e.g. xAI Grok 4.5 → openai-responses), context
 * windows and display names survive the retirement byte-for-byte.
 *
 * Pure data + helpers: no electron, no fs — safe in main, worker and selfchecks.
 */

export const API_KEY_PROVIDER_PREFIX = 'apikey_'
export const LEGACY_PROVIDER_PACK_PREFIX = 'plugin_provider-'

export function apiKeyProviderId(slug: string): string {
  return `${API_KEY_PROVIDER_PREFIX}${slug}`
}

export function legacyPluginProviderId(slug: string): string {
  return `${LEGACY_PROVIDER_PACK_PREFIX}${slug}`
}

export const API_KEY_PROVIDER_SLUGS = [
  'anthropic',
  'openai',
  'google',
  'deepseek',
  'moonshot',
  'minimax',
  'qwen',
  'zai',
  'xai',
  'mistral',
  'groq',
  'openrouter',
  'azure',
] as const

export type ApiKeyProviderSlug = (typeof API_KEY_PROVIDER_SLUGS)[number]

export interface ApiKeyProviderModel {
  id: string
  name: string
  reasoning?: boolean
  api?: string
  contextWindow?: number
  maxTokens?: number
}

export interface ApiKeyProviderPreset {
  slug: ApiKeyProviderSlug
  providerId: string
  name: string
  nameZh: string
  api: string
  baseUrl: string
  authHeader?: boolean
  requiresEndpoint: boolean
  hostDefault?: string
  hostChoices?: string[]
  models: ApiKeyProviderModel[]
}

export const BUILTIN_API_KEY_PROVIDERS: readonly ApiKeyProviderPreset[] = [
  {
    slug: 'anthropic',
    providerId: 'apikey_anthropic',
    requiresEndpoint: false,
    name: "Anthropic",
    nameZh: "Anthropic",
    api: 'anthropic-messages',
    baseUrl: "https://api.anthropic.com",
    authHeader: false,
    models: [
    { id: "claude-sonnet-5", name: "Claude Sonnet 5", reasoning: true, contextWindow: 1000000, maxTokens: 128000 },
    { id: "claude-opus-4-8", name: "Claude Opus 4.8", reasoning: true, contextWindow: 1000000, maxTokens: 128000 },
    { id: "claude-opus-4-7", name: "Claude Opus 4.7", reasoning: true, contextWindow: 1000000, maxTokens: 128000 },
    { id: "claude-opus-4-6", name: "Claude Opus 4.6", reasoning: true, contextWindow: 1000000, maxTokens: 128000 },
    { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", reasoning: true, contextWindow: 1000000, maxTokens: 128000 },
    { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5 (latest)", reasoning: true, contextWindow: 1000000, maxTokens: 64000 },
    { id: "claude-opus-4-5", name: "Claude Opus 4.5 (latest)", reasoning: true, contextWindow: 200000, maxTokens: 64000 },
    { id: "claude-haiku-4-5", name: "Claude Haiku 4.5 (latest)", reasoning: true, contextWindow: 200000, maxTokens: 64000 },
    { id: "claude-fable-5", name: "Claude Fable 5", reasoning: true, contextWindow: 1000000, maxTokens: 128000 },
    ],
  },
  {
    slug: 'openai',
    providerId: 'apikey_openai',
    requiresEndpoint: false,
    name: "OpenAI",
    nameZh: "OpenAI",
    api: 'openai-responses',
    baseUrl: "https://api.openai.com/v1",
    authHeader: false,
    models: [
    { id: "gpt-5.1", name: "GPT-5.1", reasoning: true, contextWindow: 400000, maxTokens: 128000 },
    { id: "gpt-5.1-codex", name: "GPT-5.1 Codex", reasoning: true, contextWindow: 400000, maxTokens: 128000 },
    { id: "gpt-5-codex", name: "GPT-5-Codex", reasoning: true, contextWindow: 400000, maxTokens: 128000 },
    { id: "gpt-5", name: "GPT-5", reasoning: true, contextWindow: 400000, maxTokens: 128000 },
    { id: "gpt-5-mini", name: "GPT-5 Mini", reasoning: true, contextWindow: 400000, maxTokens: 128000 },
    { id: "gpt-5-nano", name: "GPT-5 Nano", reasoning: true, contextWindow: 400000, maxTokens: 128000 },
    { id: "gpt-5-pro", name: "GPT-5 Pro", reasoning: true, contextWindow: 400000, maxTokens: 128000 },
    { id: "gpt-5.2", name: "GPT-5.2", reasoning: true, contextWindow: 400000, maxTokens: 128000 },
    { id: "gpt-5.2-codex", name: "GPT-5.2 Codex", reasoning: true, contextWindow: 400000, maxTokens: 128000 },
    { id: "gpt-4.1", name: "GPT-4.1", reasoning: false, contextWindow: 1047576, maxTokens: 32768 },
    { id: "gpt-4.1-mini", name: "GPT-4.1 mini", reasoning: false, contextWindow: 1047576, maxTokens: 32768 },
    { id: "gpt-4o", name: "GPT-4o", reasoning: false, contextWindow: 128000, maxTokens: 16384 },
    { id: "gpt-4o-mini", name: "GPT-4o mini", reasoning: false, contextWindow: 128000, maxTokens: 16384 },
    { id: "o3", name: "o3", reasoning: true, contextWindow: 200000, maxTokens: 100000 },
    { id: "o4-mini", name: "o4-mini", reasoning: true, contextWindow: 200000, maxTokens: 100000 },
    ],
  },
  {
    slug: 'google',
    providerId: 'apikey_google',
    requiresEndpoint: false,
    name: "Google Gemini",
    nameZh: "Google Gemini",
    api: 'google-generative-ai',
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    authHeader: false,
    models: [
    { id: "gemini-3.5-flash", name: "Gemini 3.5 Flash", reasoning: true, contextWindow: 1048576, maxTokens: 65536 },
    { id: "gemini-3.1-pro-preview", name: "Gemini 3.1 Pro Preview", reasoning: true, contextWindow: 1048576, maxTokens: 65536 },
    { id: "gemini-3.1-flash-lite", name: "Gemini 3.1 Flash Lite", reasoning: true, contextWindow: 1048576, maxTokens: 65536 },
    { id: "gemini-3-pro-preview", name: "Gemini 3 Pro Preview", reasoning: true, contextWindow: 1048576, maxTokens: 65536 },
    { id: "gemini-3-flash-preview", name: "Gemini 3 Flash Preview", reasoning: true, contextWindow: 1048576, maxTokens: 65536 },
    { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", reasoning: true, contextWindow: 1048576, maxTokens: 65536 },
    { id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", reasoning: true, contextWindow: 1048576, maxTokens: 65536 },
    { id: "gemini-2.5-flash-lite", name: "Gemini 2.5 Flash-Lite", reasoning: true, contextWindow: 1048576, maxTokens: 65536 },
    { id: "gemini-flash-latest", name: "Gemini Flash Latest", reasoning: true, contextWindow: 1048576, maxTokens: 65536 },
    { id: "gemini-flash-lite-latest", name: "Gemini Flash-Lite Latest", reasoning: true, contextWindow: 1048576, maxTokens: 65536 },
    ],
  },
  {
    slug: 'deepseek',
    providerId: 'apikey_deepseek',
    requiresEndpoint: false,
    name: "DeepSeek",
    nameZh: "DeepSeek",
    api: 'openai-completions',
    baseUrl: "https://api.deepseek.com",
    authHeader: false,
    models: [
    { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", reasoning: true, contextWindow: 1000000, maxTokens: 384000 },
    { id: "deepseek-v4-flash", name: "DeepSeek V4 Flash", reasoning: true, contextWindow: 1000000, maxTokens: 384000 },
    ],
  },
  {
    slug: 'moonshot',
    providerId: 'apikey_moonshot',
    requiresEndpoint: false,
    name: "Moonshot AI",
    nameZh: "Moonshot AI",
    api: 'openai-completions',
    baseUrl: "https://api.moonshot.ai/v1",
    models: [
    { id: "kimi-k3", name: "Kimi K3", reasoning: true, contextWindow: 1048576, maxTokens: 131072 },
    { id: "kimi-k2.7-code", name: "Kimi K2.7 Code", reasoning: true, contextWindow: 262144, maxTokens: 262144 },
    { id: "kimi-k2.7-code-highspeed", name: "Kimi K2.7 Code HighSpeed", reasoning: true, contextWindow: 262144, maxTokens: 262144 },
    { id: "kimi-k2.6", name: "Kimi K2.6", reasoning: true, contextWindow: 262144, maxTokens: 262144 },
    { id: "kimi-k2.5", name: "Kimi K2.5", reasoning: true, contextWindow: 262144, maxTokens: 262144 },
    { id: "kimi-k2-thinking", name: "Kimi K2 Thinking", reasoning: true, contextWindow: 262144, maxTokens: 262144 },
    { id: "kimi-k2-thinking-turbo", name: "Kimi K2 Thinking Turbo", reasoning: true, contextWindow: 262144, maxTokens: 262144 },
    { id: "kimi-k2-turbo-preview", name: "Kimi K2 Turbo", reasoning: false, contextWindow: 262144, maxTokens: 262144 },
    ],
  },
  {
    slug: 'minimax',
    providerId: 'apikey_minimax',
    requiresEndpoint: false,
    name: "MiniMax",
    nameZh: "MiniMax",
    api: 'anthropic-messages',
    baseUrl: "https://api.minimax.io/anthropic",
    authHeader: false,
    models: [
    { id: "MiniMax-M3", name: "MiniMax-M3", reasoning: true, contextWindow: 1000000, maxTokens: 128000 },
    { id: "MiniMax-M2.7", name: "MiniMax-M2.7", reasoning: true, contextWindow: 204800, maxTokens: 131072 },
    { id: "MiniMax-M2.7-highspeed", name: "MiniMax-M2.7-highspeed", reasoning: true, contextWindow: 204800, maxTokens: 131072 },
    ],
  },
  {
    slug: 'qwen',
    providerId: 'apikey_qwen',
    requiresEndpoint: false,
    name: "Qwen (DashScope)",
    nameZh: "通义千问",
    api: 'openai-completions',
    baseUrl: "https://{{config.host}}/compatible-mode/v1",
    authHeader: false,
    hostDefault: "dashscope-intl.aliyuncs.com",
    hostChoices: ["dashscope-intl.aliyuncs.com", "dashscope.aliyuncs.com"],
    models: [
    { id: "qwen3-max", name: "Qwen3 Max", reasoning: false, contextWindow: 262144, maxTokens: 32768 },
    { id: "qwen3-max-thinking", name: "Qwen3 Max Thinking", reasoning: true, contextWindow: 262144, maxTokens: 32768 },
    { id: "qwen3-coder-plus", name: "Qwen3 Coder Plus", reasoning: false, contextWindow: 1000000, maxTokens: 65536 },
    { id: "qwen3-coder-flash", name: "Qwen3 Coder Flash", reasoning: false, contextWindow: 1000000, maxTokens: 65536 },
    { id: "qwen3.5-plus-20260420", name: "Qwen3.5 Plus 2026-04-20", reasoning: true, contextWindow: 1000000, maxTokens: 65536 },
    { id: "qwen3.6-plus", name: "Qwen3.6 Plus", reasoning: true, contextWindow: 1000000, maxTokens: 65536 },
    ],
  },
  {
    slug: 'zai',
    providerId: 'apikey_zai',
    requiresEndpoint: false,
    name: "Z.ai (GLM)",
    nameZh: "Z.ai（智谱 GLM）",
    api: 'openai-completions',
    baseUrl: "https://api.z.ai/api/coding/paas/v4",
    authHeader: false,
    models: [
    { id: "glm-5.2", name: "GLM-5.2", reasoning: true, contextWindow: 1000000, maxTokens: 131072 },
    { id: "glm-5.1", name: "GLM-5.1", reasoning: true, contextWindow: 200000, maxTokens: 131072 },
    { id: "glm-5-turbo", name: "GLM-5-Turbo", reasoning: true, contextWindow: 200000, maxTokens: 131072 },
    { id: "glm-5v-turbo", name: "GLM-5V-Turbo", reasoning: true, contextWindow: 200000, maxTokens: 131072 },
    { id: "glm-4.7", name: "GLM-4.7", reasoning: true, contextWindow: 204800, maxTokens: 131072 },
    { id: "glm-4.5-air", name: "GLM-4.5-Air", reasoning: true, contextWindow: 131072, maxTokens: 98304 },
    ],
  },
  {
    slug: 'xai',
    providerId: 'apikey_xai',
    requiresEndpoint: false,
    name: "xAI",
    nameZh: "xAI",
    api: 'openai-completions',
    baseUrl: "https://api.x.ai/v1",
    models: [
    { id: "grok-4.5", name: "Grok 4.5", reasoning: true, api: "openai-responses", contextWindow: 500000, maxTokens: 500000 },
    { id: "grok-4.3", name: "Grok 4.3", reasoning: true, api: "openai-completions", contextWindow: 1000000, maxTokens: 30000 },
    { id: "grok-build-0.1", name: "Grok Build 0.1", reasoning: true, api: "openai-completions", contextWindow: 256000, maxTokens: 256000 },
    ],
  },
  {
    slug: 'mistral',
    providerId: 'apikey_mistral',
    requiresEndpoint: false,
    name: "Mistral AI",
    nameZh: "Mistral AI",
    api: 'mistral-conversations',
    baseUrl: "https://api.mistral.ai",
    authHeader: false,
    models: [
    { id: "mistral-large-latest", name: "Mistral Large (latest)", reasoning: false, contextWindow: 262144, maxTokens: 262144 },
    { id: "mistral-medium-latest", name: "Mistral Medium (latest)", reasoning: true, contextWindow: 262144, maxTokens: 262144 },
    { id: "mistral-medium-3.5", name: "Mistral Medium 3.5", reasoning: true, contextWindow: 262144, maxTokens: 262144 },
    { id: "mistral-small-latest", name: "Mistral Small (latest)", reasoning: true, contextWindow: 256000, maxTokens: 256000 },
    { id: "magistral-medium-latest", name: "Magistral Medium (latest)", reasoning: true, contextWindow: 128000, maxTokens: 16384 },
    { id: "magistral-small", name: "Magistral Small", reasoning: true, contextWindow: 128000, maxTokens: 128000 },
    { id: "devstral-latest", name: "Devstral 2", reasoning: false, contextWindow: 262144, maxTokens: 262144 },
    { id: "codestral-latest", name: "Codestral (latest)", reasoning: false, contextWindow: 256000, maxTokens: 4096 },
    { id: "pixtral-large-latest", name: "Pixtral Large (latest)", reasoning: false, contextWindow: 128000, maxTokens: 128000 },
    { id: "open-mistral-nemo", name: "Open Mistral Nemo", reasoning: false, contextWindow: 128000, maxTokens: 128000 },
    ],
  },
  {
    slug: 'groq',
    providerId: 'apikey_groq',
    requiresEndpoint: false,
    name: "Groq",
    nameZh: "Groq",
    api: 'openai-completions',
    baseUrl: "https://api.groq.com/openai/v1",
    models: [
    { id: "openai/gpt-oss-120b", name: "GPT OSS 120B", reasoning: true, contextWindow: 131072, maxTokens: 65536 },
    { id: "openai/gpt-oss-20b", name: "GPT OSS 20B", reasoning: true, contextWindow: 131072, maxTokens: 65536 },
    { id: "openai/gpt-oss-safeguard-20b", name: "Safety GPT OSS 20B", reasoning: true, contextWindow: 131072, maxTokens: 65536 },
    { id: "qwen/qwen3-32b", name: "Qwen3-32B", reasoning: true, contextWindow: 131072, maxTokens: 40960 },
    { id: "meta-llama/llama-4-scout-17b-16e-instruct", name: "Llama 4 Scout 17B 16E", reasoning: false, contextWindow: 131072, maxTokens: 8192 },
    { id: "llama-3.3-70b-versatile", name: "Llama 3.3 70B", reasoning: false, contextWindow: 131072, maxTokens: 32768 },
    { id: "llama-3.1-8b-instant", name: "Llama 3.1 8B", reasoning: false, contextWindow: 131072, maxTokens: 131072 },
    ],
  },
  {
    slug: 'openrouter',
    providerId: 'apikey_openrouter',
    requiresEndpoint: false,
    name: "OpenRouter",
    nameZh: "OpenRouter",
    api: 'openai-completions',
    baseUrl: "https://openrouter.ai/api/v1",
    models: [
    { id: "auto", name: "Auto", reasoning: true, contextWindow: 2000000, maxTokens: 30000 },
    { id: "anthropic/claude-sonnet-5", name: "Claude Sonnet 5", reasoning: true, contextWindow: 1000000, maxTokens: 128000 },
    { id: "anthropic/claude-opus-4.8", name: "Claude Opus 4.8", reasoning: true, contextWindow: 1000000, maxTokens: 128000 },
    { id: "openai/gpt-5.1", name: "GPT-5.1", reasoning: true, contextWindow: 400000, maxTokens: 128000 },
    { id: "openai/gpt-5.2", name: "GPT-5.2", reasoning: true, contextWindow: 400000, maxTokens: 128000 },
    { id: "openai/gpt-5.2-codex", name: "GPT-5.2-Codex", reasoning: true, contextWindow: 400000, maxTokens: 128000 },
    { id: "google/gemini-3.1-pro-preview", name: "Gemini 3.1 Pro Preview", reasoning: true, contextWindow: 1048576, maxTokens: 65536 },
    { id: "google/gemini-3-flash-preview", name: "Gemini 3 Flash Preview", reasoning: true, contextWindow: 1048576, maxTokens: 65535 },
    { id: "deepseek/deepseek-v4-pro", name: "DeepSeek V4 Pro", reasoning: true, contextWindow: 1048576, maxTokens: 384000 },
    { id: "moonshotai/kimi-k3", name: "Kimi K3", reasoning: true, contextWindow: 1048576, maxTokens: 131072 },
    { id: "moonshotai/kimi-k2.7-code", name: "Kimi K2.7 Code", reasoning: true, contextWindow: 262144, maxTokens: 262144 },
    { id: "qwen/qwen3.7-max", name: "Qwen3.7 Max", reasoning: true, contextWindow: 1000000, maxTokens: 65536 },
    { id: "qwen/qwen3-max", name: "Qwen3 Max", reasoning: false, contextWindow: 262144, maxTokens: 32768 },
    { id: "x-ai/grok-4.5", name: "Grok 4.5", reasoning: true, contextWindow: 500000, maxTokens: 4096 },
    { id: "z-ai/glm-5.2", name: "GLM 5.2", reasoning: true, contextWindow: 1048576, maxTokens: 131072 },
    { id: "meta-llama/llama-4-maverick", name: "Llama 4 Maverick", reasoning: false, contextWindow: 1048576, maxTokens: 16384 },
    ],
  },
  {
    slug: 'azure',
    providerId: 'apikey_azure',
    name: "Azure OpenAI",
    nameZh: "Azure OpenAI",
    api: 'azure-openai-responses',
    baseUrl: "{{config.endpoint}}",
    authHeader: false,
    requiresEndpoint: true,
    models: [
    { id: "gpt-5.1", name: "GPT-5.1", reasoning: true, contextWindow: 400000, maxTokens: 128000 },
    { id: "gpt-5.1-codex", name: "GPT-5.1 Codex", reasoning: true, contextWindow: 400000, maxTokens: 128000 },
    { id: "gpt-5", name: "GPT-5", reasoning: true, contextWindow: 400000, maxTokens: 128000 },
    { id: "gpt-5-mini", name: "GPT-5 Mini", reasoning: true, contextWindow: 400000, maxTokens: 128000 },
    { id: "gpt-4.1", name: "GPT-4.1", reasoning: false, contextWindow: 1047576, maxTokens: 32768 },
    { id: "gpt-4o", name: "GPT-4o", reasoning: false, contextWindow: 128000, maxTokens: 16384 },
    { id: "gpt-4o-mini", name: "GPT-4o mini", reasoning: false, contextWindow: 128000, maxTokens: 16384 },
    ],
  },
]

const PROVIDER_BY_SLUG = new Map<string, ApiKeyProviderPreset>(
  BUILTIN_API_KEY_PROVIDERS.map((p) => [p.slug, p]),
)

export function getApiKeyProviderPreset(slugOrId: string): ApiKeyProviderPreset | undefined {
  if (typeof slugOrId !== 'string' || slugOrId.length === 0) return undefined
  if (PROVIDER_BY_SLUG.has(slugOrId)) return PROVIDER_BY_SLUG.get(slugOrId)
  if (slugOrId.startsWith(API_KEY_PROVIDER_PREFIX)) {
    return PROVIDER_BY_SLUG.get(slugOrId.slice(API_KEY_PROVIDER_PREFIX.length))
  }
  if (slugOrId.startsWith(LEGACY_PROVIDER_PACK_PREFIX)) {
    return PROVIDER_BY_SLUG.get(slugOrId.slice(LEGACY_PROVIDER_PACK_PREFIX.length))
  }
  return undefined
}

export function isApiKeyProviderId(providerId: string): boolean {
  if (typeof providerId !== 'string' || !providerId.startsWith(API_KEY_PROVIDER_PREFIX)) return false
  return PROVIDER_BY_SLUG.has(providerId.slice(API_KEY_PROVIDER_PREFIX.length))
}

export function normalizeLegacyApiKeyProviderId(providerId: string): string {
  if (typeof providerId !== 'string' || !providerId.startsWith(LEGACY_PROVIDER_PACK_PREFIX)) {
    return providerId
  }
  const slug = providerId.slice(LEGACY_PROVIDER_PACK_PREFIX.length)
  if (!PROVIDER_BY_SLUG.has(slug)) return providerId
  return apiKeyProviderId(slug)
}
