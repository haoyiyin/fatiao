import { assertSafeUrl } from './tools/urlGuard'

export function pluginProviderId(slug: string): string {
  return `plugin_${slug}`
}

const HEADER_ALLOW = new Set([
  'authorization',
  'content-type',
  'accept',
  'user-agent',
  'x-api-key',
  'api-key',
  'x-goog-api-key',
  'openai-organization',
  'anthropic-version',
  'http-referer',
  'x-title',
])

const CONTROL_CHARS = /[\r\n\0]/

const CONFIG_KEY_SLUG = /[a-z0-9]+(?:-[a-z0-9]+)*/

function configPlaceholderPattern(): RegExp {
  return new RegExp(`\\{\\{config\\.(${CONFIG_KEY_SLUG.source})\\}\\}`, 'g')
}

function interpolateConfigValue(
  template: string,
  config: Record<string, string | number | boolean>,
): string {
  return template.replace(
    configPlaceholderPattern(),
    (_m, key: string) => String(config[key] ?? ''),
  )
}

export function interpolateProviderHeaders(
  headers: Record<string, string> | undefined,
  config: Record<string, string | number | boolean>,
): { ok: true; headers: Record<string, string> } | { ok: false; message: string } {
  if (!headers) return { ok: true, headers: {} }

  const out: Record<string, string> = {}
  for (const [rawName, rawValue] of Object.entries(headers)) {
    const name = rawName.toLowerCase()

    if (CONTROL_CHARS.test(rawName)) {
      return { ok: false, message: 'Header name contains invalid characters' }
    }
    const hopByHop =
      name.startsWith('x-forwarded-') ||
      name === 'x-real-ip' ||
      name === 'x-original-url' ||
      name === 'x-original-host' ||
      name === 'x-rewrite-url' ||
      name === 'x-host'
    if (hopByHop || (!HEADER_ALLOW.has(name) && !name.startsWith('x-'))) {
      return { ok: false, message: `Header not allowed: ${rawName}` }
    }

    const value = interpolateConfigValue(rawValue, config)
    if (CONTROL_CHARS.test(value)) {
      return { ok: false, message: 'Header value contains invalid characters' }
    }
    if (value.includes('{{')) {
      return { ok: false, message: 'Unrecognized template in header value' }
    }

    out[rawName] = value
  }

  return { ok: true, headers: out }
}

export function interpolateProviderBaseUrl(
  baseUrl: string,
  config: Record<string, string | number | boolean>,
): { ok: true; baseUrl: string } | { ok: false; message: string } {
  // A blank substitution produced `https:///compatible-mode/v1`, and WHATWG URL
  // parses that as hostname `compatible-mode` — one DNS/NetBIOS stall per boot and
  // per worker for a host the pack never named. Refuse the URL instead.
  for (const [, key] of baseUrl.matchAll(configPlaceholderPattern())) {
    if (String(config[key] ?? '').trim().length === 0) {
      return { ok: false, message: 'Missing required config value in provider.baseUrl' }
    }
  }
  const value = interpolateConfigValue(baseUrl, config)
  if (value.includes('{{')) {
    return { ok: false, message: 'Unrecognized template in provider.baseUrl' }
  }
  return { ok: true, baseUrl: value }
}

export function toPluginProviderConfig(
  provider: {
    baseUrl: string
    api?: string
    authHeader?: boolean
    models: Array<{
      id: string
      name?: string
      contextWindow?: number
      maxTokens?: number
      api?: string
      reasoning?: boolean
    }>
  },
  headers: Record<string, string>,
  displayName?: string,
): {
  name?: string
  baseUrl: string
  /** Provider-level default; a model's own `api` wins over it. */
  api: string
  headers: Record<string, string>
  authHeader: boolean
  models: Array<{
    id: string
    name: string
    api: string
    reasoning: boolean
    input: ['text', 'image']
    cost: { input: 0; output: 0; cacheRead: 0; cacheWrite: 0 }
    contextWindow?: number
    maxTokens?: number
  }>
} {
  // `api` / model `api` were range-checked at validation time
  // (pluginsStore.validateProviderJson, against SUPPORTED_MODEL_APIS), so this
  // never falls back on an unknown protocol — a wrong wire api must fail at
  // load, not be silently rewritten to openai-completions.
  const providerApi = provider.api ?? 'openai-completions'
  return {
    ...(displayName !== undefined && displayName.length > 0 ? { name: displayName } : {}),
    baseUrl: provider.baseUrl,
    api: providerApi,
    headers,
    authHeader: provider.authHeader ?? true,
    models: provider.models.map((m) => ({
      id: m.id,
      name: m.name ?? m.id,
      api: m.api ?? providerApi,
      reasoning: m.reasoning ?? false,
      input: ['text', 'image'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
      ...(m.maxTokens !== undefined ? { maxTokens: m.maxTokens } : {}),
    })),
  }
}

export function assertPluginProviderUrl(
  baseUrl: string,
): { ok: true; url: URL } | { ok: false; message: string } {
  const safe = assertSafeUrl(baseUrl)
  if (!safe.ok) return { ok: false, message: safe.message }
  return { ok: true, url: safe.url }
}
