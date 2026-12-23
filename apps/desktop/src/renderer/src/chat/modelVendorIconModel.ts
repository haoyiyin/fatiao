/**
 * chat/modelVendorIconModel.ts — pure vendor resolver for composer model glyphs.
 *
 * Kept free of React and DOM imports so `node --import tsx` selfchecks can import
 * it directly. The renderer-only SVG registry lives in `ModelVendorIcon.tsx`; the
 * distinct filename stem keeps the pair safe on case-insensitive filesystems.
 */

export const KNOWN_MODEL_VENDORS = Object.freeze([
  'openai',
  'anthropic',
  'google',
  'deepseek',
  'moonshot',
  'minimax',
  'xai',
  'upstage',
  'qwen',
  'zai',
  'meta',
  'mistral',
  'xiaomi',
  'bytedance',
  'amazon',
  'github',
  'nous',
  'nvidia',
  'microsoft',
  'ant',
  'fatiaoai',
  'openrouter',
  'groq',
  'fireworks',
  'together',
  'cerebras',
  'cloudflare',
  'vercel',
  'huggingface',
  'omp',
] as const)

export type ModelVendorId = (typeof KNOWN_MODEL_VENDORS)[number]
export type ModelVendorResult = ModelVendorId | 'unknown'

export type ModelVendorInput = {
  providerId?: string
  value?: string
  label?: string
}

const OAUTH_LOGIN_MARKER = '__fatiao_oauth_login__:'

const DIRECT_PROVIDERS: Readonly<Record<string, ModelVendorId>> = {
  openai: 'openai',
  'openai-codex': 'openai',
  'chatgpt-api': 'openai',
  anthropic: 'anthropic',
  google: 'google',
  'google-antigravity-acp': 'google',
  deepseek: 'deepseek',
  'deepseek-oauth': 'deepseek',
  'kimi-oauth': 'moonshot',
  'kimi-coding': 'moonshot',
  moonshotai: 'moonshot',
  'moonshotai-cn': 'moonshot',
  minimax: 'minimax',
  'minimax-cn': 'minimax',
  'minimax-oauth': 'minimax',
  xai: 'xai',
  'grok-oauth': 'xai',
  upstage: 'upstage',
  'qwen-token-plan': 'qwen',
  'qwen-token-plan-cn': 'qwen',
  'qwen-token-plan-individual': 'qwen',
  alibaba: 'qwen',
  dashscope: 'qwen',
  zai: 'zai',
  'zai-coding-cn': 'zai',
  zhipu: 'zai',
  bigmodel: 'zai',
  meta: 'meta',
  mistral: 'mistral',
  xiaomi: 'xiaomi',
  'xiaomi-token-plan-ams': 'xiaomi',
  'xiaomi-token-plan-cn': 'xiaomi',
  'xiaomi-token-plan-sgp': 'xiaomi',
  'ant-ling': 'ant',
  'doubao-web': 'bytedance',
  doubao: 'bytedance',
  bytedance: 'bytedance',
  volcengine: 'bytedance',
}

const GATEWAY_FALLBACKS: Readonly<Record<string, ModelVendorId>> = {
  'fatiaoai-oauth': 'fatiaoai',
  'plugin_fatiao-ai': 'fatiaoai',
  'github-copilot': 'github',
  'amazon-bedrock': 'amazon',
  'google-vertex': 'google',
  azure: 'microsoft',
  openrouter: 'openrouter',
  'nous-portal': 'nous',
  'omp-pass': 'omp',
  groq: 'groq',
  fireworks: 'fireworks',
  together: 'together',
  cerebras: 'cerebras',
  'cloudflare-ai-gateway': 'cloudflare',
  'cloudflare-workers-ai': 'cloudflare',
  'vercel-ai-gateway': 'vercel',
  huggingface: 'huggingface',
  nvidia: 'nvidia',
}

const MODEL_FAMILY_RULES: ReadonlyArray<[RegExp, ModelVendorId]> = [
  [/claude/, 'anthropic'],
  [/gpt|chatgpt|codex/, 'openai'],
  [/(?:^|[^a-z0-9])o[134](?:$|[^a-z0-9])/, 'openai'],
  [/gemini|gemma|palm|learnlm/, 'google'],
  [/deepseek/, 'deepseek'],
  [/kimi|moonshot/, 'moonshot'],
  [/minimax|abab/, 'minimax'],
  [/grok/, 'xai'],
  [/solar/, 'upstage'],
  [/qwen|qwq/, 'qwen'],
  [/glm|chatglm/, 'zai'],
  [/llama/, 'meta'],
  [/mistral|mixtral|codestral|devstral|pixtral|ministral|magistral/, 'mistral'],
  [/mimo/, 'xiaomi'],
  [/doubao|seed-/, 'bytedance'],
  [/amazon\.|nova-|nova |titan/, 'amazon'],
  [/hermes/, 'nous'],
  [/nemotron/, 'nvidia'],
  [/phi-|phi |mai-/, 'microsoft'],
  [/ling-|ring-|ant-ling/, 'ant'],
]

function normalizeProvider(raw: string | undefined): string {
  return (raw ?? '').trim().toLowerCase()
}

function stripOAuthLoginMarker(raw: string): string {
  if (!raw.startsWith(OAUTH_LOGIN_MARKER)) return raw
  let rest = raw.slice(OAUTH_LOGIN_MARKER.length)
  while (rest.startsWith(':')) rest = rest.slice(1)
  return rest
}

function trailingLabelModel(label: string | undefined): string {
  const trimmed = (label ?? '').trim()
  if (!trimmed) return ''
  let cut = -1
  for (const sep of [' / ', ' · ']) {
    const idx = trimmed.lastIndexOf(sep)
    if (idx >= 0) cut = Math.max(cut, idx + sep.length)
  }
  return (cut >= 0 ? trimmed.slice(cut) : trimmed).trim().toLowerCase()
}

function directVendor(provider: string): ModelVendorId | null {
  if (!provider) return null
  if (provider.startsWith('qwen-')) return 'qwen'
  if (provider.startsWith('xiaomi-')) return 'xiaomi'
  return DIRECT_PROVIDERS[provider] ?? null
}

function inferVendorFromModel(model: string): ModelVendorId | null {
  if (!model) return null
  for (const [pattern, vendor] of MODEL_FAMILY_RULES) {
    if (pattern.test(model)) return vendor
  }
  return null
}

export function resolveModelVendor(input?: ModelVendorInput | null): ModelVendorResult {
  if (!input) return 'unknown'

  const rawValue = stripOAuthLoginMarker(input.value ?? '').trim()
  const sep = rawValue.indexOf('::')
  const valueProvider = sep >= 0 ? rawValue.slice(0, sep) : ''
  const modelFromValue = sep >= 0 ? rawValue.slice(sep + 2) : rawValue

  const explicitProvider = normalizeProvider(input.providerId)
  const providerId = explicitProvider || normalizeProvider(valueProvider)
  const modelId = modelFromValue.trim().toLowerCase()
  const labelModel = trailingLabelModel(input.label)

  const direct = directVendor(providerId)
  if (direct !== null) return direct

  const fromModel = inferVendorFromModel(modelId) ?? inferVendorFromModel(labelModel)
  if (fromModel !== null) return fromModel

  const fallback = GATEWAY_FALLBACKS[providerId]
  if (fallback !== undefined) return fallback

  return 'unknown'
}
