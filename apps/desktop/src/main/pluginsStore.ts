import { join, resolve, relative, isAbsolute } from 'path'
import {
  existsSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  mkdirSync,
  lstatSync,
} from 'fs'

// ── Types ──

export type PluginTool = {
  name: string
  description: string
  kind: 'http' | 'text'
}

export type PluginOptionType = 'string' | 'password' | 'number' | 'boolean'

export type PluginOption = {
  key: string
  label: string
  type: PluginOptionType
  description?: string
  required?: boolean
  default?: string | number | boolean
}

export type PluginConfig = Record<string, string | number | boolean>

export type PluginRow = {
  pluginId: string // plugin:<slug>
  slug: string
  name: string
  description?: string
  version?: string
  enabled: boolean
  toolsCount: number
  toolNames: string[] // plugin.<slug>.<tool>
}

export type PluginDetail = PluginRow & {
  options: PluginOption[]
  config: PluginConfig
}

// ── Paths ──

export function pluginsRoot(dataRoot: string): string {
  return resolve(join(dataRoot, 'agent', 'plugins'))
}

function disabledPath(dataRoot: string): string {
  return join(pluginsRoot(dataRoot), 'disabled.json')
}

// ── Path jail ──

function assertInside(absPath: string, root: string): string {
  const abs = resolve(absPath)
  const rootAbs = resolve(root)
  if (abs === rootAbs) return abs
  const rel = relative(rootAbs, abs)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('Path escape')
  }
  return abs
}

function resolveUnder(root: string, ...parts: string[]): string {
  const abs = assertInside(resolve(root, ...parts), root)
  if (existsSync(abs) && lstatSync(abs).isSymbolicLink()) {
    throw new Error('Path escape')
  }
  return abs
}

// copied from skillsStore; do not import skillsStore (SoR split + selfcheck import chain)
export function isSafeSlug(s: string): boolean {
  return /^[a-z0-9]+(-[a-z0-9]+)*$/.test(s)
}

// ── Disabled plugins (SoR: agent/plugins/disabled.json) ──

function readDisabled(dataRoot: string): Set<string> {
  const p = disabledPath(dataRoot)
  if (!existsSync(p)) return new Set()
  try {
    const raw = JSON.parse(readFileSync(p, 'utf-8')) as unknown
    if (!Array.isArray(raw)) return new Set()
    return new Set(
      raw.filter((x): x is string => typeof x === 'string' && isSafeSlug(x)),
    )
  } catch {
    return new Set()
  }
}

function writeDisabled(dataRoot: string, set: Set<string>): void {
  const root = pluginsRoot(dataRoot)
  mkdirSync(root, { recursive: true })
  writeFileSync(disabledPath(dataRoot), JSON.stringify([...set].sort(), null, 2), 'utf-8')
}

// ── YAML frontmatter (single-line keys only) ──

export function parsePluginFrontmatter(content: string): {
  name?: string
  description?: string
  version?: string
} {
  const lines = content.split('\n')
  if (lines[0]?.trim() !== '---') return {}
  let end = 1
  while (end < lines.length && lines[end].trim() !== '---') end++
  if (end >= lines.length) return {}

  let name: string | undefined
  let description: string | undefined
  let version: string | undefined
  for (let i = 1; i < end; i++) {
    const line = lines[i].trim()
    const nm = line.match(/^name:\s*(.+)$/)
    if (nm) {
      name = nm[1].trim().replace(/^["']|["']$/g, '')
      continue
    }
    const dm = line.match(/^description:\s*(.+)$/)
    if (dm) {
      description = dm[1].trim().replace(/^["']|["']$/g, '')
      continue
    }
    const vm = line.match(/^version:\s*(.+)$/)
    if (vm) {
      version = vm[1].trim().replace(/^["']|["']$/g, '')
      continue
    }
  }
  return { name: name || undefined, description, version }
}

// ── Tools ──

const ALLOWED_PARAM_TYPES = new Set(['string', 'number', 'integer', 'boolean'])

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

/** Author + list: tool must be host-runnable, not just named. */
export function toolLooksRunnable(tool: unknown): { ok: boolean; message?: string } {
  if (!tool || typeof tool !== 'object') return { ok: false, message: 'invalid tool' }
  const t = tool as Record<string, unknown>
  if (typeof t.name !== 'string' || !isSafeSlug(t.name)) {
    return { ok: false, message: 'tool name must be a safe slug' }
  }
  if (typeof t.description !== 'string' || t.description.trim().length === 0) {
    return { ok: false, message: 'tool description is required' }
  }
  if (t.kind !== 'http' && t.kind !== 'text') {
    return { ok: false, message: 'tool kind must be http or text' }
  }
  if (t.parameters !== undefined && !validParamSchema(t.parameters)) {
    return {
      ok: false,
      message:
        'tool parameters must be a flat JSON Schema object ({type:"object",properties:{name:{type:"string"}}})',
    }
  }
  if (t.kind === 'http') {
    const nested = (t.http && typeof t.http === 'object' ? t.http : {}) as Record<string, unknown>
    const url = t.url ?? nested.url
    const body = t.body ?? nested.body
    const method = t.method ?? nested.method ?? 'GET'
    if (typeof url !== 'string' || url.length === 0) {
      return { ok: false, message: 'http url is required' }
    }
    if (method !== 'GET' && method !== 'POST') {
      return { ok: false, message: 'http method must be GET or POST' }
    }
    if (body !== undefined && typeof body !== 'string') {
      return { ok: false, message: 'http body must be a string (JSON template, not a description)' }
    }
  } else {
    const template = typeof t.template === 'string' ? t.template : typeof t.text === 'string' ? t.text : null
    if (template === null) return { ok: false, message: 'text template is required' }
  }
  return { ok: true }
}

function readToolNames(pluginDir: string): string[] {
  const p = join(pluginDir, 'tools.json')
  if (!existsSync(p)) return []
  try {
    const raw = JSON.parse(readFileSync(p, 'utf-8')) as { tools?: unknown }
    if (!Array.isArray(raw.tools)) return []
    const names: string[] = []
    for (const t of raw.tools) {
      const v = toolLooksRunnable(t)
      if (!v.ok) continue
      names.push((t as { name: string }).name)
    }
    return names
  } catch {
    return []
  }
}

export function validateToolsJson(tools: unknown): {
  ok: boolean
  message?: string
} {
  if (!Array.isArray(tools)) return { ok: false, message: 'tools must be an array' }
  if (tools.length > 16) return { ok: false, message: 'too many tools (max 16)' }
  for (const t of tools) {
    const v = toolLooksRunnable(t)
    if (!v.ok) return { ok: false, message: v.message }
  }
  return { ok: true }
}

const OPTION_TYPES = new Set<PluginOptionType>(['string', 'password', 'number', 'boolean'])

export function validateOptionsJson(options: unknown): {
  ok: boolean
  message?: string
  options?: PluginOption[]
} {
  if (options === undefined) return { ok: true, options: [] }
  if (!Array.isArray(options)) return { ok: false, message: 'options must be an array' }
  if (options.length > 16) return { ok: false, message: 'too many options (max 16)' }
  const out: PluginOption[] = []
  const seen = new Set<string>()
  for (const raw of options) {
    if (!raw || typeof raw !== 'object') return { ok: false, message: 'invalid option' }
    const o = raw as Record<string, unknown>
    if (typeof o.key !== 'string' || !isSafeSlug(o.key)) {
      return { ok: false, message: 'option key must be a safe slug' }
    }
    if (seen.has(o.key)) return { ok: false, message: `duplicate option key: ${o.key}` }
    seen.add(o.key)
    if (typeof o.label !== 'string' || o.label.trim().length === 0) {
      return { ok: false, message: 'option label is required' }
    }
    if (typeof o.type !== 'string' || !OPTION_TYPES.has(o.type as PluginOptionType)) {
      return { ok: false, message: 'option type must be string, password, number, or boolean' }
    }
    const type = o.type as PluginOptionType
    if (o.description !== undefined && typeof o.description !== 'string') {
      return { ok: false, message: 'option description must be a string' }
    }
    if (o.required !== undefined && typeof o.required !== 'boolean') {
      return { ok: false, message: 'option required must be a boolean' }
    }
    if (o.default !== undefined) {
      if (type === 'number' && (typeof o.default !== 'number' || !Number.isFinite(o.default))) {
        return { ok: false, message: 'option default must be a finite number' }
      }
      if (type === 'boolean' && typeof o.default !== 'boolean') {
        return { ok: false, message: 'option default must be a boolean' }
      }
      if ((type === 'string' || type === 'password') && typeof o.default !== 'string') {
        return { ok: false, message: 'option default must be a string' }
      }
    }
    const item: PluginOption = {
      key: o.key,
      label: o.label.trim(),
      type,
    }
    if (typeof o.description === 'string') item.description = o.description
    if (typeof o.required === 'boolean') item.required = o.required
    if (o.default !== undefined) item.default = o.default as string | number | boolean
    out.push(item)
  }
  return { ok: true, options: out }
}

export function readPluginOptions(pluginDir: string): PluginOption[] {
  const p = join(pluginDir, 'options.json')
  if (!existsSync(p)) return []
  try {
    const raw = JSON.parse(readFileSync(p, 'utf-8')) as { options?: unknown }
    const v = validateOptionsJson(raw.options)
    return v.ok && v.options ? v.options : []
  } catch {
    return []
  }
}

export function readPluginConfig(pluginDir: string): PluginConfig {
  const p = join(pluginDir, 'config.json')
  if (!existsSync(p)) return {}
  try {
    const raw = JSON.parse(readFileSync(p, 'utf-8')) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out: PluginConfig = {}
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (!isSafeSlug(k)) continue
      if (typeof v === 'string' || typeof v === 'boolean') out[k] = v
      else if (typeof v === 'number' && Number.isFinite(v)) out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

function parsePluginId(pluginIdOrSlug: string): string | null {
  const prefixed = /^plugin:([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(pluginIdOrSlug)
  if (prefixed) return prefixed[1]
  if (isSafeSlug(pluginIdOrSlug)) return pluginIdOrSlug
  return null
}

function resolvePluginDir(dataRoot: string, slug: string): string | null {
  const root = pluginsRoot(dataRoot)
  if (!existsSync(root)) return null
  try {
    const pluginDir = resolveUnder(root, slug)
    if (!existsSync(pluginDir)) return null
    return pluginDir
  } catch {
    return null
  }
}

function filterConfig(options: PluginOption[], config: PluginConfig): PluginConfig {
  const allowed = new Set(options.map((o) => o.key))
  const out: PluginConfig = {}
  for (const [k, v] of Object.entries(config)) {
    if (allowed.has(k)) out[k] = v
  }
  return out
}

// ── Rows ──

function readPluginRow(
  pluginDir: string,
  slug: string,
  disabled: Set<string>,
): PluginRow | null {
  const pluginMd = join(pluginDir, 'PLUGIN.md')
  if (!existsSync(pluginMd)) return null
  const raw = readFileSync(pluginMd, 'utf-8')
  const fm = parsePluginFrontmatter(raw)
  if (!fm.name) return null
  const toolNames = readToolNames(pluginDir)
  return {
    pluginId: `plugin:${slug}`,
    slug,
    name: fm.name,
    description: fm.description,
    version: fm.version,
    enabled: !disabled.has(slug),
    toolsCount: toolNames.length,
    toolNames: toolNames.map((t) => `plugin.${slug}.${t}`),
  }
}

// ── API ──

export function listPlugins(dataRoot: string): PluginRow[] {
  const root = pluginsRoot(dataRoot)
  if (!existsSync(root)) return []
  const disabled = readDisabled(dataRoot)
  const rows: PluginRow[] = []
  for (const ent of readdirSync(root, { withFileTypes: true })) {
    if (!ent.isDirectory() || !isSafeSlug(ent.name)) continue
    let pluginDir: string
    try {
      pluginDir = resolveUnder(root, ent.name)
    } catch {
      continue
    }
    const row = readPluginRow(pluginDir, ent.name, disabled)
    if (row) rows.push(row)
  }
  return rows
}

export function getPlugin(dataRoot: string, pluginIdOrSlug: string): PluginRow | null {
  const slug = parsePluginId(pluginIdOrSlug)
  if (!slug) return null
  const pluginDir = resolvePluginDir(dataRoot, slug)
  if (!pluginDir) return null
  return readPluginRow(pluginDir, slug, readDisabled(dataRoot))
}

export function getPluginDetail(dataRoot: string, pluginIdOrSlug: string): PluginDetail | null {
  const slug = parsePluginId(pluginIdOrSlug)
  if (!slug) return null
  const pluginDir = resolvePluginDir(dataRoot, slug)
  if (!pluginDir) return null
  const row = readPluginRow(pluginDir, slug, readDisabled(dataRoot))
  if (!row) return null
  const options = readPluginOptions(pluginDir)
  return {
    ...row,
    options,
    config: filterConfig(options, readPluginConfig(pluginDir)),
  }
}

export function authorPlugin(
  dataRoot: string,
  input: {
    slug: string
    name: string
    description: string
    version?: string
    body?: string
    tools: PluginTool[]
    options?: PluginOption[]
  },
): PluginRow {
  const slug = input.slug.trim()
  if (!isSafeSlug(slug)) throw new Error('Invalid plugin slug')
  const name = input.name.trim()
  const description = input.description.trim()
  if (!name) throw new Error('Plugin name is required')
  if (!description) throw new Error('Plugin description is required')
  const v = validateToolsJson(input.tools)
  if (!v.ok) throw new Error(v.message || 'Invalid tools')
  const ov = validateOptionsJson(input.options ?? [])
  if (!ov.ok || !ov.options) throw new Error(ov.message || 'Invalid options')
  const options = ov.options

  const root = pluginsRoot(dataRoot)
  mkdirSync(root, { recursive: true })
  const pluginDir = resolveUnder(root, slug)
  mkdirSync(pluginDir, { recursive: true })

  const prevConfig = existsSync(join(pluginDir, 'config.json')) ? readPluginConfig(pluginDir) : {}

  const lines = ['---', `name: ${name}`, `description: ${description}`]
  if (input.version?.trim()) lines.push(`version: ${input.version.trim()}`)
  lines.push('---', '', input.body ?? '')
  writeFileSync(join(pluginDir, 'PLUGIN.md'), lines.join('\n'), 'utf-8')
  writeFileSync(join(pluginDir, 'tools.json'), JSON.stringify({ tools: input.tools }, null, 2), 'utf-8')
  writeFileSync(join(pluginDir, 'options.json'), JSON.stringify({ options }, null, 2), 'utf-8')

  const nextConfig: PluginConfig = {}
  for (const opt of options) {
    if (prevConfig[opt.key] !== undefined) {
      nextConfig[opt.key] = prevConfig[opt.key]
      continue
    }
    if (opt.default === undefined) continue
    if (opt.default === '') continue
    nextConfig[opt.key] = opt.default
  }
  writeFileSync(join(pluginDir, 'config.json'), JSON.stringify(nextConfig, null, 2), 'utf-8')

  return readPluginRow(pluginDir, slug, readDisabled(dataRoot))!
}

export function setPluginConfig(
  dataRoot: string,
  pluginIdOrSlug: string,
  config: PluginConfig,
): PluginDetail {
  const slug = parsePluginId(pluginIdOrSlug)
  if (!slug) throw new Error('Invalid plugin id')
  const pluginDir = resolvePluginDir(dataRoot, slug)
  if (!pluginDir) throw new Error('Plugin not found')
  const row = readPluginRow(pluginDir, slug, readDisabled(dataRoot))
  if (!row) throw new Error('Plugin not found')
  const options = readPluginOptions(pluginDir)
  const byKey = new Map(options.map((o) => [o.key, o]))
  const next: PluginConfig = {}
  for (const [k, v] of Object.entries(config)) {
    const opt = byKey.get(k)
    if (!opt) throw new Error(`Unknown option: ${k}`)
    if (opt.type === 'number') {
      if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`Option ${k} must be a number`)
    } else if (opt.type === 'boolean') {
      if (typeof v !== 'boolean') throw new Error(`Option ${k} must be a boolean`)
    } else if (typeof v !== 'string') {
      throw new Error(`Option ${k} must be a string`)
    }
    next[k] = v
  }
  for (const opt of options) {
    const val = next[opt.key]
    if (opt.required && (val === undefined || val === '')) {
      throw new Error(`Option ${opt.key} is required`)
    }
  }
  writeFileSync(join(pluginDir, 'config.json'), JSON.stringify(next, null, 2), 'utf-8')
  return {
    ...row,
    options,
    config: next,
  }
}

export function setPluginEnabled(
  dataRoot: string,
  pluginIdOrSlug: string,
  enabled: boolean,
): PluginRow {
  const row = getPlugin(dataRoot, pluginIdOrSlug)
  if (!row) throw new Error('Plugin not found')
  const disabled = readDisabled(dataRoot)
  if (enabled) disabled.delete(row.slug)
  else disabled.add(row.slug)
  writeDisabled(dataRoot, disabled)
  return getPlugin(dataRoot, row.slug)!
}

export function removePlugin(dataRoot: string, pluginIdOrSlug: string): void {
  let slug: string
  const prefixed = /^plugin:([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(pluginIdOrSlug)
  if (prefixed) slug = prefixed[1]
  else if (isSafeSlug(pluginIdOrSlug)) slug = pluginIdOrSlug
  else throw new Error('Invalid plugin id')

  const root = pluginsRoot(dataRoot)
  if (!existsSync(root)) return
  const pluginDir = resolveUnder(root, slug)
  if (!existsSync(pluginDir)) return
  rmSync(pluginDir, { recursive: true, force: true })

  const disabled = readDisabled(dataRoot)
  if (disabled.delete(slug)) writeDisabled(dataRoot, disabled)
}

export function listEnabledPluginMetas(dataRoot: string): PluginRow[] {
  return listPlugins(dataRoot).filter((r) => r.enabled)
}
