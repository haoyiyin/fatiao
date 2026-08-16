import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { FatiaoErrorCode } from '@fatiao/shared'
import {
  listEnabledPluginMetas,
  pluginsRoot,
  isSafeSlug,
  readPluginConfig,
  validParamSchema,
  type PluginConfig,
} from './pluginsStore'
import { assertSafeUrl, assertResolvedIp } from './tools/urlGuard'

// ── Types ──

export type PluginToolDef = {
  name: string
  description: string
  parameters: Record<string, unknown>
}

type PluginToolSpec = {
  name: string
  description: string
  parameters: Record<string, unknown>
  kind: 'http' | 'text'
  http?: {
    method: 'GET' | 'POST'
    url: string
    headers?: Record<string, string>
    body?: string
    timeoutMs: number
  }
  text?: string
}

export type PluginToolResult =
  | { ok: true; value: unknown }
  | { ok: false; message: string; fatiaoCode?: string }

// ── Name helpers ──

const RESERVED_PLUGIN_TOOL_NAMES = new Set([
  'plugin.list',
  'plugin.author',
  'plugin.setEnabled',
  'plugin.remove',
])

const PLUGIN_TOOL_NAME_RE = /^plugin\.[a-z0-9]+(?:-[a-z0-9]+)*\.[a-z0-9]+(?:-[a-z0-9]+)*$/

export function isPluginInstanceName(name: string): boolean {
  return PLUGIN_TOOL_NAME_RE.test(name) && !RESERVED_PLUGIN_TOOL_NAMES.has(name)
}

function slugAndToolFromName(name: string): { slug: string; tool: string } | null {
  const m = /^plugin\.([a-z0-9]+(?:-[a-z0-9]+)*)\.([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(name)
  if (!m) return null
  return { slug: m[1], tool: m[2] }
}

// ── tools.json validation (host-interpreted runtime; author-time minimal check stays in pluginsStore) ──

export function validatePluginToolSpec(tool: unknown): {
  ok: boolean
  message?: string
  tool?: PluginToolSpec
} {
  if (!tool || typeof tool !== 'object') return { ok: false, message: 'invalid tool' }
  const t = tool as Record<string, unknown>
  if (typeof t.name !== 'string' || !isSafeSlug(t.name)) {
    return { ok: false, message: 'tool name must be a safe slug' }
  }
  if (typeof t.description !== 'string' || t.description.trim().length === 0) {
    return { ok: false, message: 'tool description is required' }
  }
  const parameters = t.parameters ?? { type: 'object', properties: {} }
  if (!validParamSchema(parameters)) {
    return { ok: false, message: 'tool parameters must be a flat JSON Schema object (string|number|integer|boolean)' }
  }
  if (t.kind !== 'http' && t.kind !== 'text') {
    return { ok: false, message: 'tool kind must be http or text' }
  }

  if (t.kind === 'http') {
    const nested = (t.http && typeof t.http === 'object' ? t.http : {}) as Record<string, unknown>
    const method = t.method ?? nested.method ?? 'GET'
    const url = t.url ?? nested.url
    const headers = t.headers ?? nested.headers
    const body = t.body ?? nested.body
    const timeoutMs = t.timeoutMs ?? nested.timeoutMs
    if (method !== 'GET' && method !== 'POST') return { ok: false, message: 'http method must be GET or POST' }
    if (typeof url !== 'string' || url.length === 0) return { ok: false, message: 'http url is required' }
    if (headers !== undefined) {
      if (!headers || typeof headers !== 'object' || Array.isArray(headers)) {
        return { ok: false, message: 'http headers must be a string→string object' }
      }
      for (const v of Object.values(headers as Record<string, unknown>)) {
        if (typeof v !== 'string') return { ok: false, message: 'http headers must be a string→string object' }
      }
    }
    if (body !== undefined && typeof body !== 'string') return { ok: false, message: 'http body must be a string' }
    if (body !== undefined && method !== 'POST') return { ok: false, message: 'http body is only allowed for POST' }
    if (timeoutMs !== undefined) {
      if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs)) {
        return { ok: false, message: 'http timeoutMs must be a number' }
      }
      if (timeoutMs < 1000 || timeoutMs > 30000) {
        return { ok: false, message: 'http timeoutMs must be 1000–30000' }
      }
    }
    return {
      ok: true,
      tool: {
        name: t.name,
        description: t.description,
        parameters,
        kind: 'http',
        http: {
          method,
          url: url as string,
          headers: (headers as Record<string, string> | undefined) ?? undefined,
          body: body as string | undefined,
          timeoutMs: (timeoutMs as number | undefined) ?? 15000,
        },
      },
    }
  }

  const template = typeof t.template === 'string' ? t.template : typeof t.text === 'string' ? t.text : null
  if (template === null) return { ok: false, message: 'text template is required' }
  return {
    ok: true,
    tool: {
      name: t.name,
      description: t.description,
      parameters,
      kind: 'text',
      text: template,
    },
  }
}

// ── Load ──

function readPluginToolSpecs(dataRoot: string, slug: string): PluginToolSpec[] {
  const path = join(pluginsRoot(dataRoot), slug, 'tools.json')
  if (!existsSync(path)) return []
  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as { tools?: unknown }
    if (!Array.isArray(raw.tools)) return []
    const out: PluginToolSpec[] = []
    for (const t of raw.tools) {
      const v = validatePluginToolSpec(t)
      if (!v.ok || !v.tool) {
        console.warn(`[pluginRuntime] skip bad tool in ${slug}/tools.json: ${v.message}`)
        continue
      }
      out.push(v.tool)
    }
    return out
  } catch {
    return []
  }
}

export function listEnabledPluginToolDefs(dataRoot: string): PluginToolDef[] {
  const out: PluginToolDef[] = []
  for (const row of listEnabledPluginMetas(dataRoot)) {
    for (const spec of readPluginToolSpecs(dataRoot, row.slug)) {
      out.push({
        name: `plugin.${row.slug}.${spec.name}`,
        description: spec.description,
        parameters: spec.parameters,
      })
    }
  }
  return out
}

export function getPluginToolDef(dataRoot: string, name: string): PluginToolDef | null {
  const parsed = slugAndToolFromName(name)
  if (!parsed) return null
  if (!listEnabledPluginMetas(dataRoot).some((r) => r.slug === parsed.slug)) return null
  const spec = readPluginToolSpecs(dataRoot, parsed.slug).find((s) => s.name === parsed.tool)
  if (!spec) return null
  return {
    name: `plugin.${parsed.slug}.${spec.name}`,
    description: spec.description,
    parameters: spec.parameters,
  }
}

export function getPluginToolSchema(dataRoot: string, name: string): Record<string, unknown> | null {
  return getPluginToolDef(dataRoot, name)?.parameters ?? null
}

// ── Interpolation (no eval) ──

function interpolate(
  template: string,
  args: Record<string, unknown>,
  config: PluginConfig,
): string {
  return template.replace(
    /\{\{(?:config\.([a-z0-9]+(?:-[a-z0-9]+)*)|input\.([a-z0-9]+(?:-[a-z0-9]+)*)|([a-z0-9-]+))\}\}/g,
    (_m, cfgKey: string | undefined, inputKey: string | undefined, argKey: string | undefined) => {
      if (cfgKey) return String(config[cfgKey] ?? '')
      const key = inputKey ?? argKey
      return String(args[key!] ?? '')
    },
  )
}

function interpolateHeaders(
  headers: Record<string, string> | undefined,
  args: Record<string, unknown>,
  config: PluginConfig,
): Record<string, string> | undefined {
  if (!headers) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) out[k] = interpolate(v, args, config)
  return out
}

// ── HTTP (thin manual-redirect fetch; no cookie jar, no browser fallback) ──

const MAX_REDIRECTS = 10
const MAX_BYTES = 2 * 1024 * 1024

async function httpInvoke(
  spec: NonNullable<PluginToolSpec['http']>,
  args: Record<string, unknown>,
  config: PluginConfig,
): Promise<PluginToolResult> {
  const urlRaw = interpolate(spec.url, args, config)
  let current: URL

  const firstSafe = assertSafeUrl(urlRaw)
  if (!firstSafe.ok) return firstSafe
  current = firstSafe.url

  for (let redirects = 0; ; redirects++) {
    if (redirects > MAX_REDIRECTS) {
      return { ok: false, message: 'Too many redirects', fatiaoCode: FatiaoErrorCode.FETCH_NETWORK }
    }

    const resolved = await assertResolvedIp(current.hostname)
    if (!resolved.ok) return resolved

    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(new Error('Request timed out')), spec.timeoutMs)

    let resp: Response
    try {
      resp = await fetch(current.href, {
        method: spec.method,
        redirect: 'manual',
        signal: controller.signal,
        headers: interpolateHeaders(spec.headers, args, config),
        body: spec.method === 'POST' && spec.body !== undefined ? interpolate(spec.body, args, config) : undefined,
      })
    } catch (err: unknown) {
      clearTimeout(timeout)
      const msg = err instanceof Error ? err.message : String(err)
      return {
        ok: false,
        message: msg,
        fatiaoCode: controller.signal.aborted ? FatiaoErrorCode.FETCH_TIMEOUT : FatiaoErrorCode.FETCH_NETWORK,
      }
    }
    clearTimeout(timeout)

    const location = resp.headers.get('location')
    if (
      location &&
      (resp.status === 301 || resp.status === 302 || resp.status === 303 ||
        resp.status === 307 || resp.status === 308)
    ) {
      let nextUrl: URL
      try {
        nextUrl = new URL(location, current)
      } catch {
        return { ok: false, message: `Invalid redirect location: ${location}`, fatiaoCode: FatiaoErrorCode.FETCH_BAD_URL }
      }
      const safe = assertSafeUrl(nextUrl.href)
      if (!safe.ok) return safe
      current = safe.url
      continue
    }

    const contentType = resp.headers.get('content-type') ?? 'unknown'

    const reader = resp.body?.getReader()
    if (!reader) {
      return {
        ok: true,
        value: { status: resp.status, contentType, bodyText: '' },
      }
    }

    const chunks: Buffer[] = []
    let total = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.length
        if (total > MAX_BYTES) {
          await reader.cancel().catch(() => {})
          return {
            ok: false,
            message: `Response body exceeds ${MAX_BYTES} bytes`,
            fatiaoCode: FatiaoErrorCode.FETCH_TOO_LARGE,
          }
        }
        chunks.push(Buffer.from(value))
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        ok: false,
        message: msg,
        fatiaoCode: controller.signal.aborted ? FatiaoErrorCode.FETCH_TIMEOUT : FatiaoErrorCode.FETCH_NETWORK,
      }
    }

    const bodyText = Buffer.concat(chunks).toString('utf-8').slice(0, MAX_BYTES)
    return {
      ok: true,
      value: { status: resp.status, contentType, bodyText },
    }
  }
}

// ── Invoke ──

export async function invokePluginTool(
  dataRoot: string,
  name: string,
  args: unknown,
): Promise<PluginToolResult> {
  const parsed = slugAndToolFromName(name)
  if (!parsed) return { ok: false, message: `Invalid plugin tool name: ${name}` }

  const meta = listEnabledPluginMetas(dataRoot).find((r) => r.slug === parsed.slug)
  if (!meta) return { ok: false, message: `Plugin not found or disabled: ${parsed.slug}` }

  const spec = readPluginToolSpecs(dataRoot, parsed.slug).find((s) => s.name === parsed.tool)
  if (!spec) return { ok: false, message: `Plugin tool not found: ${name}` }

  const argObj = args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {}
  const pluginDir = join(pluginsRoot(dataRoot), parsed.slug)
  const config = readPluginConfig(pluginDir)

  if (spec.kind === 'text') {
    return { ok: true, value: { text: interpolate(spec.text!, argObj, config) } }
  }

  return httpInvoke(spec.http!, argObj, config)
}
