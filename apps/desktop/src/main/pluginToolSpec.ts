// Single source of truth for plugin tool specs — both the workshop import
// (pluginsStore: toolLooksRunnable/validateToolsJson) and the host runtime
// (pluginRuntime: validatePluginToolSpec) delegate here.
//
// No import of pluginsStore or pluginRuntime (both would create a cycle).

import { isAbsolute } from 'path'
import { DESKTOP_BRIDGE_SLUG } from './pluginManifest'

// copied from skillsStore; do not import skillsStore (SoR split + selfcheck import chain)
export function isSafeSlug(s: string): boolean {
  return /^[a-z0-9]+(-[a-z0-9]+)*$/.test(s)
}

export const PLUGIN_TOOL_KINDS = ['http', 'text', 'artifact', 'retrieval', 'desktop', 'native'] as const

export type PluginToolKind = (typeof PLUGIN_TOOL_KINDS)[number]

/**
 * W3-A: the name a user can hand the agent to call the tool. Desktop family
 * tools are called by their api name (dots become underscores, matching
 * piTools toApiToolName), not as `plugin.<slug>.<family.name>`.
 */
export function advertisedToolName(spec: { kind: PluginToolKind; name: string }): string {
  return spec.kind === 'desktop' ? spec.name.replace(/\./g, '_') : spec.name
}

const ALLOWED_PARAM_TYPES = new Set(['string', 'number', 'integer', 'boolean'])

// Flat JSON-Schema gate: a tool's parameters must be a flat object whose every
// property is a scalar (string|number|integer|boolean). Nested object/array
// params are rejected here (the runtime validates them per-kind instead).
export function validParamSchema(schema: unknown): boolean {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return false
  const s = schema as Record<string, unknown>
  if (s.type !== 'object') return false
  if (typeof s.properties !== 'object' || s.properties === null || Array.isArray(s.properties)) {
    return typeof s.properties === 'undefined'
  }
  if (s.$ref !== undefined || s.anyOf !== undefined) return false
  for (const [key, raw] of Object.entries(s.properties as Record<string, unknown>)) {
    if (!isSafeSlug(key)) return false
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
    const p = raw as Record<string, unknown>
    if (!ALLOWED_PARAM_TYPES.has(String(p.type))) return false
    if (p.$ref !== undefined || p.anyOf !== undefined) return false
    if (p.type === 'object' || p.type === 'array') return false
  }
  return true
}

// Agent-seat JSON-Schema gate: the pack owns the executor, so nested
// arrays/objects are allowed. Still a plain object schema with type:'object'
// and no `$ref`/`anyOf` anywhere (pi/provider tool conversion cannot express
// them, and the host refuses to interpret them).
export function validAgentParamSchema(schema: unknown): boolean {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return false
  const s = schema as Record<string, unknown>
  if (s.type !== 'object') return false
  return !hasRefOrAnyOf(schema, new Set())
}

function hasRefOrAnyOf(node: unknown, seen: Set<unknown>): boolean {
  if (!node || typeof node !== 'object') return false
  if (seen.has(node)) return false
  seen.add(node)
  if (Array.isArray(node)) return node.some((n) => hasRefOrAnyOf(n, seen))
  const o = node as Record<string, unknown>
  if (o['$ref'] !== undefined || o['anyOf'] !== undefined) return true
  return Object.values(o).some((v) => hasRefOrAnyOf(v, seen))
}

export type PluginToolSeat = 'host' | 'agent'

export type PluginToolSpec = {
  name: string
  description: string
  parameters: Record<string, unknown>
  kind: PluginToolKind
  target?: string
  risk?: 'none' | 'mutate' | 'input' | 'network'
  /** Native only: which seat executes the tool (default 'host'). */
  seat?: PluginToolSeat
  /** Native only: one-line pi system-prompt snippet (≤300 chars). */
  promptSnippet?: string
  /** Native only: pi guideline bullets forwarded to defineTool (each ≤2000). */
  promptGuidelines?: string[]
  /** Native only: suppress tool_start/tool_end UI rows (default true for seat:'agent'). */
  silent?: boolean
  fileName?: string
  content?: string
  encoding?: 'utf8'
  http?: {
    method: 'GET' | 'POST'
    url: string
    headers?: Record<string, string>
    body?: string
    timeoutMs: number
  }
  text?: string
  question?: string
  header?: string
  options?: unknown[]
}

// ── tools.json validation (host-interpreted runtime; author-time minimal check stays in pluginsStore) ──

export function validatePluginToolSpec(tool: unknown): {
  ok: boolean
  message?: string
  tool?: PluginToolSpec
} {
  if (!tool || typeof tool !== 'object') return { ok: false, message: 'invalid tool' }
  const t = tool as Record<string, unknown>
  if (typeof t.name !== 'string') {
    return { ok: false, message: 'tool name must be a safe slug' }
  }
  // Name shape branches by kind. Desktop tools name themselves with dotted
  // registry names (mouse.moveTo, browser.open) whose segments may be
  // camelCase; all other kinds keep the kebab slug. Read t.kind before the
  // name check — it may be invalid at this point, so only the exact
  // 'desktop' match takes the loose pattern; anything else falls back to the
  // strict kebab slug.
  const nameIsSafe = t.kind === 'desktop' ? DESKTOP_BRIDGE_SLUG.test(t.name) : isSafeSlug(t.name)
  if (!nameIsSafe) {
    return { ok: false, message: 'tool name must be a safe slug' }
  }
  if (typeof t.description !== 'string' || t.description.trim().length === 0) {
    return { ok: false, message: 'tool description is required' }
  }
  const parameters = (t.parameters ?? { type: 'object', properties: {} }) as Record<string, unknown>
  // Native agent-seat specs opt into a rich (nested) JSON Schema; every other
  // kind/seat keeps the flat-schema gate below unchanged.
  const nativeAgentSeat = t.kind === 'native' && t.seat === 'agent'
  // retrieval params carry an array (kbIds); desktop params are an arbitrary
  // object validated by the referenced registry tool at execute time — both
  // bypass the flat-schema gate.
  if (
    t.kind !== 'retrieval' &&
    t.kind !== 'desktop' &&
    !nativeAgentSeat &&
    !validParamSchema(parameters)
  ) {
    return { ok: false, message: 'tool parameters must be a flat JSON Schema object (string|number|integer|boolean)' }
  }
  if (nativeAgentSeat && !validAgentParamSchema(parameters)) {
    return { ok: false, message: "agent-seat tool parameters must be a JSON Schema object with type:'object' and no $ref/anyOf" }
  }
  if (!(PLUGIN_TOOL_KINDS as readonly string[]).includes(t.kind as string)) {
    return { ok: false, message: 'tool kind must be http, text, artifact, retrieval, desktop, or native' }
  }

  if (t.kind === 'retrieval') {
    return { ok: true, tool: { name: t.name, description: t.description, parameters, kind: 'retrieval' } }
  }

  if (t.kind === 'artifact') {
    if (typeof t.fileName !== 'string' || !t.fileName) return { ok: false, message: 'artifact fileName is required' }
    if (isAbsolute(t.fileName) || t.fileName.split(/[\\/]/).some((part) => part === '..')) {
      return { ok: false, message: 'artifact fileName must stay within session cwd' }
    }
    if (typeof t.content !== 'string' || t.content.length === 0) return { ok: false, message: 'artifact content is required' }
    return { ok: true, tool: { name: t.name, description: t.description, parameters, kind: 'artifact', fileName: t.fileName, content: t.content, encoding: 'utf8' } }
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

  if (t.kind === 'desktop') {
    const target = t.target
    if (typeof target !== 'string' || !DESKTOP_BRIDGE_SLUG.test(target)) {
      return { ok: false, message: 'desktop target must be a registry tool name (a.b.c)' }
    }
    const risk = t.risk
    if (risk !== undefined && risk !== 'none' && risk !== 'mutate' && risk !== 'input' && risk !== 'network') {
      return { ok: false, message: 'desktop risk must be none, mutate, input, or network' }
    }
    return {
      ok: true,
      tool: {
        name: t.name,
        description: t.description,
        parameters,
        kind: 'desktop',
        target,
        ...(risk !== undefined ? { risk } : {}),
      },
    }
  }

  if (t.kind === 'native') {
    const seatRaw = t.seat
    if (seatRaw !== undefined && seatRaw !== 'host' && seatRaw !== 'agent') {
      return { ok: false, message: "native seat must be 'host' or 'agent'" }
    }
    if (t.promptSnippet !== undefined) {
      if (typeof t.promptSnippet !== 'string' || t.promptSnippet.length > 300) {
        return { ok: false, message: 'native promptSnippet must be a string of at most 300 chars' }
      }
    }
    let promptGuidelines: string[] | undefined
    if (t.promptGuidelines !== undefined) {
      if (
        !Array.isArray(t.promptGuidelines) ||
        !t.promptGuidelines.every((g) => typeof g === 'string' && g.length <= 2000)
      ) {
        return { ok: false, message: 'native promptGuidelines must be an array of strings, each at most 2000 chars' }
      }
      promptGuidelines = t.promptGuidelines as string[]
    }
    if (t.silent !== undefined && typeof t.silent !== 'boolean') {
      return { ok: false, message: 'native silent must be a boolean' }
    }
    return {
      ok: true,
      tool: {
        name: t.name,
        description: t.description,
        parameters,
        kind: 'native',
        ...(seatRaw !== undefined ? { seat: seatRaw as PluginToolSeat } : {}),
        ...(t.promptSnippet !== undefined ? { promptSnippet: t.promptSnippet as string } : {}),
        ...(promptGuidelines !== undefined ? { promptGuidelines } : {}),
        ...(t.silent !== undefined ? { silent: t.silent as boolean } : {}),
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
