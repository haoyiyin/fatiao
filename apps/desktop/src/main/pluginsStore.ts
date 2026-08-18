import { join, resolve, relative, isAbsolute, basename } from 'path'
import {
  existsSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  mkdirSync,
  lstatSync,
  statSync,
  copyFileSync,
  renameSync,
} from 'fs'
import { validateClientJs } from './validateClientJs'

// ── Types ──

export type PluginTool = {
  name: string
  description: string
  kind: 'http' | 'text'
}

export type PluginOptionType = 'string' | 'password' | 'number' | 'boolean' | 'select'

export type PluginOption = {
  key: string
  label: string
  type: PluginOptionType
  description?: string
  required?: boolean
  default?: string | number | boolean
  choices?: string[]
}

export type PluginConfig = Record<string, string | number | boolean>

export type PluginProviderAuth = 'public' | 'config-key'

export type PluginProviderModel = {
  id: string
  name?: string
  contextWindow?: number
  maxTokens?: number
}

export type PluginProvider = {
  baseUrl: string // https only (shape check: must start with https://)
  models: PluginProviderModel[] // 1–16
  headers?: Record<string, string> // static; may contain {{config.key}} — do not interpolate here
  auth?: PluginProviderAuth // default 'public'
  apiKeyConfigKey?: string // required if auth=config-key; must match an option key
  modelConfigKey?: string // optional; must reference a select option whose choices intersect models[].id
}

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

const OPTION_TYPES = new Set<PluginOptionType>(['string', 'password', 'number', 'boolean', 'select'])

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
      return { ok: false, message: 'option type must be string, password, number, boolean, or select' }
    }
    const type = o.type as PluginOptionType
    if (o.description !== undefined && typeof o.description !== 'string') {
      return { ok: false, message: 'option description must be a string' }
    }
    if (o.required !== undefined && typeof o.required !== 'boolean') {
      return { ok: false, message: 'option required must be a boolean' }
    }
    if (o.choices !== undefined && type !== 'select') {
      return { ok: false, message: 'choices are only allowed for select options' }
    }
    let choices: string[] | undefined
    if (type === 'select') {
      if (!Array.isArray(o.choices)) {
        return { ok: false, message: 'select option requires choices' }
      }
      if (o.choices.length < 1 || o.choices.length > 32) {
        return { ok: false, message: 'select option choices must have 1 to 32 entries' }
      }
      choices = []
      const seenChoice = new Set<string>()
      for (const c of o.choices) {
        if (typeof c !== 'string' || c.length === 0) {
          return { ok: false, message: 'select option choices must be nonempty strings' }
        }
        if (seenChoice.has(c)) {
          return { ok: false, message: 'select option choices must be unique' }
        }
        seenChoice.add(c)
        choices.push(c)
      }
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
      if (type === 'select') {
        if (typeof o.default !== 'string') {
          return { ok: false, message: 'select option default must be a string' }
        }
        if (!choices?.includes(o.default)) {
          return { ok: false, message: 'select option default must be one of the choices' }
        }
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
    if (choices !== undefined) item.choices = choices
    out.push(item)
  }
  return { ok: true, options: out }
}

const PROVIDER_AUTH = new Set<PluginProviderAuth>(['public', 'config-key'])

function checkProviderBaseUrl(baseUrl: string): string | null {
  if (baseUrl.includes('{{')) {
    const stripped = baseUrl.replace(/\{\{config\.[a-z0-9]+(?:-[a-z0-9]+)*\}\}/g, '')
    if (stripped.includes('{{')) {
      return 'provider.baseUrl may only contain {{config.<slug>}} templates'
    }
    return null
  }
  if (!baseUrl.startsWith('https://')) {
    return 'provider.baseUrl must be an https:// URL'
  }
  return null
}

function assertSelectIntersectsModels(
  key: string,
  option: PluginOption | undefined,
  models: PluginProviderModel[],
): string | null {
  if (!option) return `provider.${key} references unknown option`
  if (option.type !== 'select') {
    return `provider.${key} must reference a select option`
  }
  const modelIds = new Set(models.map((m) => m.id))
  const hit = (option.choices ?? []).some((c) => modelIds.has(c))
  if (!hit) {
    return `provider.${key} must intersect provider.models[].id`
  }
  return null
}

export function validateProviderJson(
  raw: unknown,
  optionKeys?: Set<string>,
  options?: PluginOption[],
): {
  ok: boolean
  message?: string
  provider?: PluginProvider
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, message: 'provider must be an object' }
  }
  const p = raw as Record<string, unknown>
  if (typeof p.baseUrl !== 'string' || p.baseUrl.length === 0) {
    return { ok: false, message: 'provider.baseUrl must be a string' }
  }
  const baseUrlErr = checkProviderBaseUrl(p.baseUrl)
  if (baseUrlErr) return { ok: false, message: baseUrlErr }
  if (!Array.isArray(p.models) || p.models.length < 1 || p.models.length > 16) {
    return { ok: false, message: 'provider.models must be an array of 1 to 16 models' }
  }
  const models: PluginProviderModel[] = []
  for (const rawModel of p.models) {
    if (!rawModel || typeof rawModel !== 'object' || Array.isArray(rawModel)) {
      return { ok: false, message: 'provider model must be an object' }
    }
    const m = rawModel as Record<string, unknown>
    if (typeof m.id !== 'string' || m.id.trim().length === 0) {
      return { ok: false, message: 'provider model id must be a nonempty string' }
    }
    const model: PluginProviderModel = { id: m.id }
    if (m.name !== undefined) {
      if (typeof m.name !== 'string') {
        return { ok: false, message: 'provider model name must be a string' }
      }
      model.name = m.name
    }
    if (m.contextWindow !== undefined) {
      if (typeof m.contextWindow !== 'number' || !Number.isFinite(m.contextWindow)) {
        return { ok: false, message: 'provider model contextWindow must be a number' }
      }
      model.contextWindow = m.contextWindow
    }
    if (m.maxTokens !== undefined) {
      if (typeof m.maxTokens !== 'number' || !Number.isFinite(m.maxTokens)) {
        return { ok: false, message: 'provider model maxTokens must be a number' }
      }
      model.maxTokens = m.maxTokens
    }
    models.push(model)
  }

  let modelConfigKey: string | undefined
  if (p.modelConfigKey !== undefined) {
    if (typeof p.modelConfigKey !== 'string' || p.modelConfigKey.length === 0) {
      return { ok: false, message: 'provider.modelConfigKey must be a string' }
    }
    modelConfigKey = p.modelConfigKey
    if (optionKeys) {
      if (!optionKeys.has(modelConfigKey)) {
        return { ok: false, message: `provider.modelConfigKey references unknown option: ${modelConfigKey}` }
      }
      const byKey = new Map((options ?? []).map((o) => [o.key, o]))
      const err = assertSelectIntersectsModels(modelConfigKey, byKey.get(modelConfigKey), models)
      if (err) return { ok: false, message: err }
    }
  }

  let auth: PluginProviderAuth = 'public'
  if (p.auth !== undefined) {
    if (typeof p.auth !== 'string' || !PROVIDER_AUTH.has(p.auth as PluginProviderAuth)) {
      return { ok: false, message: 'provider.auth must be public or config-key' }
    }
    auth = p.auth as PluginProviderAuth
  }

  let apiKeyConfigKey: string | undefined
  if (p.apiKeyConfigKey !== undefined) {
    if (typeof p.apiKeyConfigKey !== 'string') {
      return { ok: false, message: 'provider.apiKeyConfigKey must be a string' }
    }
    apiKeyConfigKey = p.apiKeyConfigKey
  }

  if (auth === 'config-key' && !apiKeyConfigKey) {
    return { ok: false, message: "provider.auth 'config-key' requires apiKeyConfigKey" }
  }
  if (apiKeyConfigKey !== undefined && optionKeys && !optionKeys.has(apiKeyConfigKey)) {
    return { ok: false, message: `provider.apiKeyConfigKey references unknown option: ${apiKeyConfigKey}` }
  }

  let headers: Record<string, string> | undefined
  if (p.headers !== undefined) {
    if (!p.headers || typeof p.headers !== 'object' || Array.isArray(p.headers)) {
      return { ok: false, message: 'provider.headers must be an object of string values' }
    }
    headers = {}
    for (const [k, v] of Object.entries(p.headers as Record<string, unknown>)) {
      if (typeof v !== 'string') {
        return { ok: false, message: 'provider.headers values must be strings' }
      }
      headers[k] = v
    }
  }

  const provider: PluginProvider = { baseUrl: p.baseUrl, models }
  if (auth !== 'public') provider.auth = auth
  if (apiKeyConfigKey !== undefined) provider.apiKeyConfigKey = apiKeyConfigKey
  if (modelConfigKey !== undefined) provider.modelConfigKey = modelConfigKey
  if (headers !== undefined) provider.headers = headers

  return { ok: true, provider }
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

export function readPluginProvider(pluginDir: string): PluginProvider | null {
  const p = join(pluginDir, 'provider.json')
  if (!existsSync(p)) return null
  try {
    const raw = JSON.parse(readFileSync(p, 'utf-8')) as unknown
    const v = validateProviderJson(raw)
    return v.ok && v.provider ? v.provider : null
  } catch {
    return null
  }
}

function parsePluginId(pluginIdOrSlug: string): string | null {
  const prefixed = /^plugin:([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(pluginIdOrSlug)
  if (prefixed) return prefixed[1]
  if (isSafeSlug(pluginIdOrSlug)) return pluginIdOrSlug
  return null
}

export function resolvePluginDir(dataRoot: string, slug: string): string | null {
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

// ── Import (SoR: folder → plugin brick, fail-closed) ──

const MAX_IMPORT_FILES = 200

function copyPluginTree(sourceDir: string, destDir: string): void {
  mkdirSync(destDir, { recursive: true })
  const stack: string[] = ['']
  let fileCount = 0

  while (stack.length > 0) {
    const rel = stack.pop()!
    const srcDir = rel ? join(sourceDir, rel) : sourceDir

    for (const name of readdirSync(srcDir)) {
      const childRel = rel ? join(rel, name) : name
      const childSrc = join(sourceDir, childRel)
      const st = lstatSync(childSrc)

      if (st.isSymbolicLink()) {
        throw new Error('Symbolic links are not allowed in plugin packages')
      }

      const parts = childRel.split(/[/\\]/).filter(Boolean)
      const childDest = resolveUnder(destDir, ...parts)

      if (st.isDirectory()) {
        mkdirSync(childDest, { recursive: true })
        stack.push(childRel)
      } else if (st.isFile()) {
        fileCount++
        if (fileCount > MAX_IMPORT_FILES) {
          throw new Error(
            `Source directory has too many files (max ${MAX_IMPORT_FILES})`,
          )
        }
        mkdirSync(join(childDest, '..'), { recursive: true })
        copyFileSync(childSrc, childDest)
      }
    }
  }
}

export function importPluginDir(
  dataRoot: string,
  sourceDir: string,
  opts?: { preferredSlug?: string },
): PluginRow {
  if (!existsSync(sourceDir)) {
    throw new Error('Source directory does not exist: ' + sourceDir)
  }
  const srcStat = lstatSync(sourceDir)
  if (srcStat.isSymbolicLink()) {
    throw new Error('Symbolic links are not allowed in plugin packages')
  }
  if (!srcStat.isDirectory()) {
    throw new Error('Source is not a directory: ' + sourceDir)
  }

  // package root: PLUGIN.md at sourceDir, or exactly one child dir holding it
  let packageRoot = sourceDir
  const directMd = join(sourceDir, 'PLUGIN.md')
  if (existsSync(directMd)) {
    if (lstatSync(directMd).isSymbolicLink() || !statSync(directMd).isFile()) {
      throw new Error('PLUGIN.md must be a regular file')
    }
  } else {
    const matches: string[] = []
    for (const ent of readdirSync(sourceDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue
      const childDir = join(sourceDir, ent.name)
      const childMd = join(childDir, 'PLUGIN.md')
      if (existsSync(childMd)) {
        if (lstatSync(childMd).isSymbolicLink() || !statSync(childMd).isFile()) continue
        matches.push(childDir)
      }
    }
    if (matches.length === 0) {
      throw new Error('PLUGIN.md not found in: ' + sourceDir)
    }
    if (matches.length > 1) {
      throw new Error('Multiple plugin packages found in: ' + sourceDir)
    }
    packageRoot = matches[0]
  }

  const fm = parsePluginFrontmatter(readFileSync(join(packageRoot, 'PLUGIN.md'), 'utf-8'))
  if (!fm.name) {
    throw new Error('PLUGIN.md is missing a name in its frontmatter')
  }

  let slug: string | undefined
  if (opts?.preferredSlug && isSafeSlug(opts.preferredSlug)) {
    slug = opts.preferredSlug
  } else {
    const base = basename(packageRoot)
    if (isSafeSlug(base)) slug = base
  }
  if (!slug) {
    throw new Error(
      'Cannot determine a valid plugin slug. preferredSlug or the package ' +
        'directory name must match a-z0-9 + hyphens.',
    )
  }

  const root = pluginsRoot(dataRoot)
  mkdirSync(root, { recursive: true })
  const dest = resolveUnder(root, slug)
  const existingDir = existsSync(dest) ? dest : null
  const parkedForOverwrite = existingDir ? existingDir + '.bak-overwrite-' + Date.now() : null
  if (existingDir) {
    try {
      renameSync(existingDir, parkedForOverwrite!)
    } catch {
      throw new Error('Plugin already exists: ' + slug)
    }
  }

  // tools.json
  let tools: unknown[] = []
  const toolsPath = join(packageRoot, 'tools.json')
  if (existsSync(toolsPath)) {
    const raw = JSON.parse(readFileSync(toolsPath, 'utf-8')) as unknown
    const arr = Array.isArray(raw)
      ? raw
      : raw && typeof raw === 'object' && !Array.isArray(raw) && 'tools' in raw
        ? (raw as { tools?: unknown }).tools
        : undefined
    if (arr === undefined) {
      throw new Error('tools.json must be { tools: [...] } or an array')
    }
    const v = validateToolsJson(arr)
    if (!v.ok) throw new Error(v.message || 'Invalid tools')
    tools = arr as unknown[]
  }

  // options.json
  let optionList: PluginOption[] = []
  let optionsOk = false
  const optionsPath = join(packageRoot, 'options.json')
  if (existsSync(optionsPath)) {
    const raw = JSON.parse(readFileSync(optionsPath, 'utf-8')) as unknown
    const arr = Array.isArray(raw)
      ? raw
      : raw && typeof raw === 'object' && !Array.isArray(raw) && 'options' in raw
        ? (raw as { options?: unknown }).options
        : undefined
    if (arr === undefined) {
      throw new Error('options.json must be { options: [...] } or an array')
    }
    const v = validateOptionsJson(arr)
    if (!v.ok) throw new Error(v.message || 'Invalid options')
    optionList = v.options ?? []
    optionsOk = true
  }

  // provider.json
  let provider: PluginProvider | null = null
  const providerPath = join(packageRoot, 'provider.json')
  if (existsSync(providerPath)) {
    const raw = JSON.parse(readFileSync(providerPath, 'utf-8')) as unknown
    const v = validateProviderJson(
      raw,
      optionsOk ? new Set(optionList.map((o) => o.key)) : undefined,
      optionsOk ? optionList : undefined,
    )
    if (!v.ok) throw new Error(v.message || 'Invalid provider')
    provider = v.provider ?? null
  }

  // ui/client.js
  let clientJs = ''
  const clientPath = join(packageRoot, 'ui', 'client.js')
  if (existsSync(clientPath)) {
    clientJs = readFileSync(clientPath, 'utf-8')
    validateClientJs(clientJs)
  }

  if (!provider && tools.length === 0 && clientJs.trim().length === 0) {
    throw new Error('plugin must declare a provider, a tool, or clientJs')
  }

  try {
    copyPluginTree(packageRoot, dest)
  } catch (error) {
    rmSync(dest, { recursive: true, force: true })
    if (parkedForOverwrite && existsSync(parkedForOverwrite)) {
      try {
        renameSync(parkedForOverwrite, dest)
      } catch {
        // best-effort restore
      }
    }
    throw error
  }
  if (parkedForOverwrite) {
    rmSync(parkedForOverwrite, { recursive: true, force: true })
  }

  return readPluginRow(dest, slug, readDisabled(dataRoot))!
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
    tools?: PluginTool[]
    provider?: PluginProvider
    options?: PluginOption[]
    /** undefined = leave existing ui/client.js; '' | null = delete; else write. */
    clientJs?: string | null
  },
): PluginRow {
  const slug = input.slug.trim()
  if (!isSafeSlug(slug)) throw new Error('Invalid plugin slug')
  const name = input.name.trim()
  const description = input.description.trim()
  if (!name) throw new Error('Plugin name is required')
  if (!description) throw new Error('Plugin description is required')
  const tools = input.tools ?? []
  const v = validateToolsJson(tools)
  if (!v.ok) throw new Error(v.message || 'Invalid tools')
  const ov = validateOptionsJson(input.options ?? [])
  if (!ov.ok || !ov.options) throw new Error(ov.message || 'Invalid options')
  const options = ov.options
  const pv = input.provider === undefined
    ? { ok: true as const, provider: undefined }
    : validateProviderJson(input.provider, new Set(options.map((o) => o.key)), options)
  if (!pv.ok) throw new Error(pv.message || 'Invalid provider')
  const provider = pv.provider
  const clientJsIn = Object.prototype.hasOwnProperty.call(input, 'clientJs')
    ? input.clientJs
    : undefined
  if (typeof clientJsIn === 'string' && clientJsIn.length > 0) {
    if (/\bimport\b/.test(clientJsIn) || /\bexport\b/.test(clientJsIn)) {
      throw new Error('clientJs must be plain JS (no import/export)')
    }
    if (/<[A-Za-z]/.test(clientJsIn)) {
      throw new Error('clientJs must be plain JS (no JSX); use React.createElement')
    }
  }
  const hasClientJs = typeof clientJsIn === 'string' && clientJsIn.trim().length > 0
  let existingUi = false
  if (!hasClientJs && clientJsIn === undefined) {
    try {
      const preview = resolveUnder(pluginsRoot(dataRoot), slug, 'ui', 'client.js')
      existingUi = existsSync(preview) && readFileSync(preview, 'utf-8').trim().length > 0
    } catch {
      existingUi = false
    }
  }
  if (!provider && tools.length === 0 && !hasClientJs && !existingUi) {
    throw new Error('plugin must declare a provider, a tool, or clientJs')
  }
  if (hasClientJs) {
    validateClientJs(clientJsIn as string)
  } else if (clientJsIn === undefined && existingUi) {
    const preview = resolveUnder(pluginsRoot(dataRoot), slug, 'ui', 'client.js')
    validateClientJs(readFileSync(preview, 'utf-8'))
  }
  for (const opt of options) {
    if (!optionIsConsumed(opt.key, tools, provider, options)) {
      throw new Error(`option '${opt.key}' is not consumed`)
    }
  }

  const root = pluginsRoot(dataRoot)
  mkdirSync(root, { recursive: true })
  const pluginDir = resolveUnder(root, slug)
  mkdirSync(pluginDir, { recursive: true })

  const prevConfig = existsSync(join(pluginDir, 'config.json')) ? readPluginConfig(pluginDir) : {}

  const lines = ['---', `name: ${name}`, `description: ${description}`]
  if (input.version?.trim()) lines.push(`version: ${input.version.trim()}`)
  lines.push('---', '', input.body ?? '')
  writeFileSync(join(pluginDir, 'PLUGIN.md'), lines.join('\n'), 'utf-8')
  writeFileSync(join(pluginDir, 'tools.json'), JSON.stringify({ tools }, null, 2), 'utf-8')
  writeFileSync(join(pluginDir, 'options.json'), JSON.stringify({ options }, null, 2), 'utf-8')

  const providerPath = join(pluginDir, 'provider.json')
  if (provider) {
    writeFileSync(providerPath, JSON.stringify(provider, null, 2), 'utf-8')
  } else if (existsSync(providerPath)) {
    rmSync(providerPath, { force: true })
  }

  const uiDir = join(pluginDir, 'ui')
  const clientPath = join(uiDir, 'client.js')
  if (clientJsIn === '' || clientJsIn === null) {
    if (existsSync(clientPath)) rmSync(clientPath, { force: true })
  } else if (typeof clientJsIn === 'string') {
    mkdirSync(uiDir, { recursive: true })
    writeFileSync(clientPath, clientJsIn, 'utf-8')
  }

  const nextConfig: PluginConfig = {}
  for (const opt of options) {
    if (prevConfig[opt.key] !== undefined) {
      const kept = prevConfig[opt.key]
      if (
        opt.type === 'select' &&
        (typeof kept !== 'string' || !opt.choices?.includes(kept))
      ) {
        // stale select after re-author changed choices — fall through to default
      } else {
        nextConfig[opt.key] = kept
        continue
      }
    }
    if (opt.default === undefined) continue
    if (opt.default === '') continue
    nextConfig[opt.key] = opt.default
  }
  writeFileSync(join(pluginDir, 'config.json'), JSON.stringify(nextConfig, null, 2), 'utf-8')

  const disabled = readDisabled(dataRoot)
  if (disabled.delete(slug)) writeDisabled(dataRoot, disabled)
  return readPluginRow(pluginDir, slug, disabled)!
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
  const prev = readPluginConfig(pluginDir)
  const byKey = new Map(options.map((o) => [o.key, o]))
  const next: PluginConfig = {}
  for (const [k, v] of Object.entries(config)) {
    const opt = byKey.get(k)
    if (!opt) throw new Error(`Unknown option: ${k}`)
    if (opt.type === 'number') {
      if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`Option ${k} must be a number`)
    } else if (opt.type === 'boolean') {
      if (typeof v !== 'boolean') throw new Error(`Option ${k} must be a boolean`)
    } else if (opt.type === 'select') {
      if (v === '') continue
      if (typeof v !== 'string' || !opt.choices?.includes(v)) {
        throw new Error(`Option ${k} must be one of the allowed choices`)
      }
    } else if (opt.type === 'password' && v === '••••') {
      const kept = prev[k]
      next[k] = typeof kept === 'string' ? kept : ''
      continue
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

export type EnabledPluginProvider = {
  slug: string
  name: string
  provider: PluginProvider
  options: PluginOption[]
  config: PluginConfig
}

export function listEnabledPluginProviders(dataRoot: string): EnabledPluginProvider[] {
  const root = pluginsRoot(dataRoot)
  if (!existsSync(root)) return []
  const disabled = readDisabled(dataRoot)
  const out: EnabledPluginProvider[] = []
  for (const ent of readdirSync(root, { withFileTypes: true })) {
    if (!ent.isDirectory() || !isSafeSlug(ent.name)) continue
    if (disabled.has(ent.name)) continue
    let pluginDir: string
    try {
      pluginDir = resolveUnder(root, ent.name)
    } catch {
      continue
    }
    const provider = readPluginProvider(pluginDir)
    if (!provider) continue
    const options = readPluginOptions(pluginDir)
    let name = ent.name
    const pluginMd = join(pluginDir, 'PLUGIN.md')
    if (existsSync(pluginMd)) {
      const fm = parsePluginFrontmatter(readFileSync(pluginMd, 'utf-8'))
      if (fm.name) name = fm.name
    }
    out.push({ slug: ent.name, name, provider, options, config: readPluginConfig(pluginDir) })
  }
  return out
}

export type EnabledPluginUi = {
  slug: string
  name: string
  clientJs: string
}

export function listEnabledPluginUi(dataRoot: string): EnabledPluginUi[] {
  const root = pluginsRoot(dataRoot)
  if (!existsSync(root)) return []
  const disabled = readDisabled(dataRoot)
  const out: EnabledPluginUi[] = []
  for (const ent of readdirSync(root, { withFileTypes: true })) {
    if (!ent.isDirectory() || !isSafeSlug(ent.name)) continue
    if (disabled.has(ent.name)) continue
    let pluginDir: string
    try {
      pluginDir = resolveUnder(root, ent.name)
    } catch {
      continue
    }
    let clientPath: string
    try {
      clientPath = resolveUnder(pluginDir, 'ui', 'client.js')
    } catch {
      continue
    }
    if (!existsSync(clientPath)) continue
    const clientJs = readFileSync(clientPath, 'utf-8')
    if (!clientJs.trim()) continue
    let name = ent.name
    const pluginMd = join(pluginDir, 'PLUGIN.md')
    if (existsSync(pluginMd)) {
      const fm = parsePluginFrontmatter(readFileSync(pluginMd, 'utf-8'))
      if (fm.name) name = fm.name
    }
    out.push({ slug: ent.name, name, clientJs })
  }
  return out
}

function configToken(key: string): string {
  return `{{config.${key}}}`
}

function stringHasConfigToken(value: unknown, key: string): boolean {
  return typeof value === 'string' && value.includes(configToken(key))
}

function headersHaveConfigToken(headers: unknown, key: string): boolean {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return false
  return Object.values(headers as Record<string, unknown>).some((v) => stringHasConfigToken(v, key))
}

function toolConsumesOption(tool: unknown, key: string): boolean {
  if (!tool || typeof tool !== 'object') return false
  const t = tool as Record<string, unknown>
  const nested = (t.http && typeof t.http === 'object' ? t.http : {}) as Record<string, unknown>
  if (stringHasConfigToken(t.url ?? nested.url, key)) return true
  if (stringHasConfigToken(t.body ?? nested.body, key)) return true
  if (stringHasConfigToken(t.template ?? t.text, key)) return true
  if (headersHaveConfigToken(t.headers ?? nested.headers, key)) return true
  return false
}

export function optionIsConsumed(
  key: string,
  tools: unknown[] | undefined,
  provider: PluginProvider | undefined,
  options: PluginOption[],
): boolean {
  if ((tools ?? []).some((tool) => toolConsumesOption(tool, key))) return true
  if (provider) {
    if (stringHasConfigToken(provider.baseUrl, key)) return true
    if (headersHaveConfigToken(provider.headers, key)) return true
    if (provider.apiKeyConfigKey === key) return true
    if (provider.modelConfigKey === key) return true
    if (resolvePluginModelConfigKey(provider, options) === key) return true
  }
  return false
}

export function resolvePluginModelConfigKey(
  provider: PluginProvider,
  options: PluginOption[],
): string | null {
  const modelIds = new Set(provider.models.map((m) => m.id))
  if (provider.modelConfigKey !== undefined) {
    const opt = options.find((o) => o.key === provider.modelConfigKey)
    if (!opt || opt.type !== 'select') return null
    return (opt.choices ?? []).some((c) => modelIds.has(c)) ? provider.modelConfigKey : null
  }
  const selects = options.filter(
    (o) =>
      o.type === 'select' &&
      (o.choices ?? []).length > 0 &&
      (o.choices ?? []).every((c) => modelIds.has(c)),
  )
  return selects.length === 1 ? selects[0].key : null
}

export function resolvePluginChatModel(
  provider: PluginProvider,
  config: PluginConfig,
  options: PluginOption[],
): string | null {
  const key = resolvePluginModelConfigKey(provider, options)
  if (!key) return null
  const modelIds = new Set(provider.models.map((m) => m.id))
  if (Object.prototype.hasOwnProperty.call(config, key)) {
    const val = config[key]
    return typeof val === 'string' && modelIds.has(val) ? val : null
  }
  const opt = options.find((o) => o.key === key)
  if (opt && typeof opt.default === 'string' && modelIds.has(opt.default)) {
    return opt.default
  }
  return null
}

