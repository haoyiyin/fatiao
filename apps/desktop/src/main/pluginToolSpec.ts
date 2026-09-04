// Single source of truth for plugin tool specs — both the workshop import
// (pluginsStore: toolLooksRunnable/validateToolsJson) and the host runtime
// (pluginRuntime: validatePluginToolSpec) delegate here.
//
// No import of pluginsStore or pluginRuntime (both would create a cycle).

import { isAbsolute } from 'path'
import { DESKTOP_BRIDGE_SLUG } from './pluginManifest'
import { ASK_HEADER_MAX, ASK_OPTIONS_MIN, ASK_OPTIONS_MAX } from './agent/askUserNormalize'

// copied from skillsStore; do not import skillsStore (SoR split + selfcheck import chain)
export function isSafeSlug(s: string): boolean {
  return /^[a-z0-9]+(-[a-z0-9]+)*$/.test(s)
}

export const PLUGIN_TOOL_KINDS = ['http', 'text', 'artifact', 'retrieval', 'memory', 'desktop', 'todo', 'ask', 'native'] as const

export type PluginToolKind = (typeof PLUGIN_TOOL_KINDS)[number]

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

export type PluginToolSpec = {
  name: string
  description: string
  parameters: Record<string, unknown>
  kind: PluginToolKind
  target?: string
  risk?: 'none' | 'mutate' | 'input' | 'network'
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
  // retrieval params carry an array (kbIds); desktop params are an arbitrary
  // object validated by the referenced registry tool at execute time — both
  // bypass the flat-schema gate.
  if (t.kind !== 'retrieval' && t.kind !== 'desktop' && t.kind !== 'ask' && !validParamSchema(parameters)) {
    return { ok: false, message: 'tool parameters must be a flat JSON Schema object (string|number|integer|boolean)' }
  }
  if (!(PLUGIN_TOOL_KINDS as readonly string[]).includes(t.kind as string)) {
    return { ok: false, message: 'tool kind must be http, text, artifact, retrieval, memory, desktop, todo, ask, or native' }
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

  if (t.kind === 'memory') {
    return { ok: true, tool: { name: t.name, description: t.description, parameters, kind: 'memory' } }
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

  if (t.kind === 'todo') {
    // Optional task-field keys mirror todoIpc AddSchema limits. `description`
    // is the (required) tool description, reused as the task description.
    const subject = t.subject
    if (subject !== undefined) {
      if (typeof subject !== 'string' || subject.trim().length === 0 || subject.length > 2000) {
        return { ok: false, message: 'todo subject must be a string 1–2000 chars' }
      }
    }
    if (t.description.length > 8000) {
      return { ok: false, message: 'todo description must be a string ≤8000 chars' }
    }
    const activeForm = t.activeForm
    if (activeForm !== undefined && (typeof activeForm !== 'string' || activeForm.length > 200)) {
      return { ok: false, message: 'todo activeForm must be a string ≤200 chars' }
    }
    const blockedBy = t.blockedBy
    if (blockedBy !== undefined) {
      if (!Array.isArray(blockedBy) || blockedBy.length > 256 || !blockedBy.every((n) => typeof n === 'number' && Number.isInteger(n))) {
        return { ok: false, message: 'todo blockedBy must be an array of integers (≤256)' }
      }
    }
    const owner = t.owner
    if (owner !== undefined && (typeof owner !== 'string' || owner.length > 200)) {
      return { ok: false, message: 'todo owner must be a string ≤200 chars' }
    }
    return { ok: true, tool: { name: t.name, description: t.description, parameters, kind: 'todo' } }
  }

  if (t.kind === 'ask') {
    // Whitelisted spec keys (reject anything else). question/header/options
    // mirror askUserTool QuestionSchema limits and are now OPTIONAL defaults —
    // a tool-call may override them dynamically via `parameters` (below).
    const ALLOWED = new Set(['name', 'description', 'kind', 'parameters', 'question', 'header', 'options'])
    for (const k of Object.keys(t)) {
      if (!ALLOWED.has(k)) return { ok: false, message: `ask tool has unknown key: ${k}` }
    }
    // Optional top-level defaults — validated only when present.
    const question = t.question
    if (question !== undefined) {
      if (typeof question !== 'string' || question.trim().length === 0) {
        return { ok: false, message: 'ask question must be a string min 1' }
      }
    }
    const header = t.header
    if (header !== undefined) {
      if (typeof header !== 'string' || header.trim().length === 0 || header.length > ASK_HEADER_MAX) {
        return { ok: false, message: `ask header must be a string 1–${ASK_HEADER_MAX} chars` }
      }
    }
    const options = t.options
    if (options !== undefined) {
      if (!Array.isArray(options) || options.length < ASK_OPTIONS_MIN || options.length > ASK_OPTIONS_MAX) {
        return { ok: false, message: `ask options must be ${ASK_OPTIONS_MIN}–${ASK_OPTIONS_MAX} items` }
      }
      for (const o of options) {
        if (!o || typeof o !== 'object' || Array.isArray(o)) return { ok: false, message: 'ask option must be an object' }
        const opt = o as Record<string, unknown>
        const label = opt.label
        const desc = opt.description
        if (typeof label !== 'string' || label.length < 1 || label.length > 60) {
          return { ok: false, message: 'ask option label must be a string 1–60 chars' }
        }
        if (typeof desc !== 'string' || desc.trim().length === 0) {
          return { ok: false, message: 'ask option description must be a string (min 1)' }
        }
      }
    }
    // Optional `parameters` is a nested JSON-schema declaring the DYNAMIC
    // fields the model may pass per call. Loose structural check only.
    const paramsSchema = t.parameters
    if (paramsSchema !== undefined) {
      if (!paramsSchema || typeof paramsSchema !== 'object' || Array.isArray(paramsSchema)) {
        return { ok: false, message: 'ask parameters must be an object schema' }
      }
      const ps = paramsSchema as Record<string, unknown>
      if (ps.type !== undefined && ps.type !== 'object') {
        return { ok: false, message: 'ask parameters must be a JSON Schema object' }
      }
      const psProps = ps.properties
      if (psProps !== undefined && psProps !== null) {
        if (typeof psProps !== 'object' || Array.isArray(psProps)) {
          return { ok: false, message: 'ask parameters.properties must be an object' }
        }
        const ALLOWED_PARAMS = new Set(['question', 'header', 'options'])
        for (const key of Object.keys(psProps as Record<string, unknown>)) {
          if (!ALLOWED_PARAMS.has(key)) {
            return { ok: false, message: `ask parameters has unknown property: ${key}` }
          }
        }
        const psPropsRec = psProps as Record<string, Record<string, unknown>>
        for (const key of Object.keys(psPropsRec)) {
          const prop = psPropsRec[key]
          if (!prop || typeof prop !== 'object' || Array.isArray(prop)) {
            return { ok: false, message: `ask parameters.${key} must be a JSON Schema object` }
          }
          if (key === 'question' || key === 'header') {
            if (prop.type !== undefined && prop.type !== 'string') {
              return { ok: false, message: `ask parameters.${key} must be {type:"string"}` }
            }
          }
          if (key === 'options') {
            if (prop.type !== undefined && prop.type !== 'array') {
              return { ok: false, message: 'ask parameters.options must be {type:"array"}' }
            }
            if (typeof prop.minItems === 'number' && prop.minItems < ASK_OPTIONS_MIN) {
              return { ok: false, message: `ask parameters.options.minItems must be ≥ ${ASK_OPTIONS_MIN}` }
            }
            if (typeof prop.maxItems === 'number' && prop.maxItems > ASK_OPTIONS_MAX) {
              return { ok: false, message: `ask parameters.options.maxItems must be ≤ ${ASK_OPTIONS_MAX}` }
            }
          }
        }
      }
    }
    return {
      ok: true,
      tool: {
        name: t.name,
        description: t.description,
        parameters,
        kind: 'ask',
        ...(question !== undefined ? { question } : {}),
        ...(header !== undefined ? { header } : {}),
        ...(options !== undefined ? { options } : {}),
      },
    }
  }

  if (t.kind === 'native') {
    return { ok: true, tool: { name: t.name, description: t.description, parameters, kind: 'native' } }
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
