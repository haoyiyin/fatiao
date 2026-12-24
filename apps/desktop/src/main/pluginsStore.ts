import { z } from 'zod'
import { join, resolve, relative, isAbsolute, basename, sep } from 'path'
import {
  existsSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  mkdirSync,
  lstatSync,
  statSync,
  realpathSync,
  copyFileSync,
  renameSync,
} from 'fs'
import { validateClientJs } from './validateClientJs'
import { DEFAULT_BOT_ID, assertSafeBotId, isHostIntegratedPlugin } from './bots/types'
import {
  readUserPluginRow,
  parsePluginManifest,
  readPluginManifestFile,
  readPluginManifestFailure,
  formatZodIssues,
  SEMVER,
  PURGE_KEYS,
  type PurgeKey,
} from './pluginManifest'
import { PLUGIN_ERR, PLUGIN_ERR_ZH } from './pluginHost/pluginErrors'
import { isSafeSlug, validParamSchema, validatePluginToolSpec, advertisedToolName } from './pluginToolSpec'
import { LEGACY_SUBAGENTS_DIR, SUBAGENTS_DIR } from './session/sessionLayout'
import { SUPPORTED_MODEL_APIS } from './agent/modelCatalog/index'
import { emitHostLifecycle } from './plugins/hostBridge'
import { bundledCatalog } from './marketplace/catalog'
import { cancelAndDrainAll } from './pluginHost/packHooks'
import { closePackWindows } from './pluginHost/packWindows'
import { buildStandardProviderClientJs } from './pluginHost/standardProviderTemplate'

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
  /** English half of `description` (zh lives in `description`). */
  descriptionEn?: string
  required?: boolean
  default?: string | number | boolean
  choices?: string[]
  /** Presentation-only text for `choices[i]` (zh / en). Values stay raw. */
  choiceLabels?: string[]
  choiceLabelsEn?: string[]
  labelEn?: string
  ui?: string
}

export type PluginConfig = Record<string, string | number | boolean>

export type PluginProviderAuth = 'public' | 'config-key'

export type PluginProviderModel = {
  id: string
  name?: string
  nameEn?: string
  contextWindow?: number
  maxTokens?: number
  /** pi wire api for THIS model. Wins over the provider-level `api`. */
  api?: string
  /** Reasoning/thinking model (pi only sends reasoning params when true). */
  reasoning?: boolean
}

/**
 * Builtin provider ids the pinned pi ships an OAuth flow for. A pack may declare
 * `"oauth": "<id>"` to reuse that flow (https://…/pi's own refresh + toAuth),
 * and `"providerId": "<id>"` to adopt the builtin provider instead of creating
 * a `plugin_<slug>` clone (see PluginProvider.providerId).
 */
export const BUILTIN_OAUTH_PROVIDER_IDS = ['github-copilot', 'openai-codex'] as const

export type PluginProvider = {
  baseUrl: string // http:// or https:// (shape check: must start with http:// or https://)
  models: PluginProviderModel[] // 1–16
  headers?: Record<string, string> // static; may contain {{config.key}} — do not interpolate here
  auth?: PluginProviderAuth // default 'public'
  apiKeyConfigKey?: string // required if auth=config-key; must match an option key
  /**
   * Static provider credential (first-party preset packs). When present it wins
   * over `auth`: the host sets it as the runtime key, so pi's
   * `authHeader: true` sends `Authorization: Bearer <apiKey>`.
   *
   * WHY IT EXISTS: a pack cannot ship the key as a literal `authorization`
   * header — pi's withConfiguredAuth() re-writes Authorization from the runtime
   * key whenever authHeader is true (plugin providers always are), so the
   * header is silently replaced by `Bearer public` and the upstream answers
   * 401. It is a PUBLIC credential by design (shipped in plugin.json's
   * directory): never reuse a billable upstream key here.
   */
  apiKey?: string
  modelConfigKey?: string // optional; must reference a select option whose choices intersect models[].id
  /** Provider-level default pi wire api (default 'openai-completions'). */
  api?: string
  /** Send `Authorization: Bearer <key>` (default true). */
  authHeader?: boolean
  /**
   * OAuth flow for this provider.
   *  - `string` = id of a BUILTIN provider whose flow pi already ships
   *    (see BUILTIN_OAUTH_PROVIDER_IDS).
   *  - `{ module }` = basename-only `.js` next to plugin.json exporting
   *    `{ name, login, refreshToken, getApiKey }`.
   */
  oauth?: string | { module: string }
  /**
   * Adopt a BUILTIN provider: this pack is the card/UI for it. The host then
   * creates NO `plugin_<slug>` provider — the builtin keeps its own
   * per-credential baseUrl, model filtering and token refresh.
   * Legal only together with `oauth` and must equal that oauth id.
   */
  providerId?: string
}

export type PluginRow = {
  pluginId: string // plugin:<slug>
  slug: string
  name: string
  nameEn?: string
  description?: string
  descriptionEn?: string
  version?: string
  enabled: boolean
  toolsCount: number
  toolNames: string[] // plugin.<slug>.<tool>
  capabilities?: Record<string, unknown> // manifest-declared capabilities (e.g. { knowledge: true })
  loadError?: string
  /** #265 — `marketplace`: slug is in the shared workshop catalog, so a bot page
   *  may only switch it on/off. `local`: imported from a source dir; its owner
   *  may still delete it. */
  source?: 'marketplace' | 'local'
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

export function resolveUnder(root: string, ...parts: string[]): string {
  const abs = assertInside(resolve(root, ...parts), root)
  if (existsSync(abs) && lstatSync(abs).isSymbolicLink()) {
    throw new Error('Path escape')
  }
  return abs
}

export { isSafeSlug, validParamSchema }

// ── Disabled plugins (SoR: agent/plugins/disabled.json + disabled-bots.json) ──
//
// #265 — the catalog is SHARED and the on/off switch is per bot. `disabled.json`
// stays the catalog-level `default` bot's list (byte-for-byte, so an existing
// install loses nothing); every other bot's list is `disabled-bots.json`, a
// slug → botIds map right beside it. Reading a state needs a bot, and a list
// read in ONE bot's view (`listPlugins(dataRoot, botId)`) must never see another bot's.
// Only the places that decide what the whole app runs (provider sync, enable
// transitions immediately after the toggle itself) read the catalog as a
// union: one bot's on cannot resurrect a pack the user turned off elsewhere.

function readDisabled(dataRoot: string, botId: string = DEFAULT_BOT_ID): Set<string> {
  if (botId !== DEFAULT_BOT_ID) {
    // `disabled-bots.json` is slug → botIds, so the SET a bot owns is every
    // slug whose list names it — never a map lookup by botId.
    const out = new Set<string>()
    for (const [slug, ids] of readDisabledBots(dataRoot)) {
      if (ids.includes(botId)) out.add(slug)
    }
    return out
  }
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

function disabledBotsPath(dataRoot: string): string {
  return join(pluginsRoot(dataRoot), 'disabled-bots.json')
}

/** slug → botIds, mirroring `disabled.json`'s flat shape for the per-bot overrides. */
function readDisabledBots(dataRoot: string): Map<string, string[]> {
  const p = disabledBotsPath(dataRoot)
  if (!existsSync(p)) return new Map()
  try {
    const raw = JSON.parse(readFileSync(p, 'utf-8')) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return new Map()
    const out = new Map<string, string[]>()
    for (const [slug, ids] of Object.entries(raw as Record<string, unknown>)) {
      if (!isSafeSlug(slug) || !Array.isArray(ids)) continue
      const safe = [...new Set(ids.filter(assertSafeBotId))].sort()
      if (safe.length > 0) out.set(slug, safe)
    }
    return out
  } catch {
    return new Map()
  }
}

function writeDisabledBots(dataRoot: string, map: Map<string, string[]>): void {
  mkdirSync(pluginsRoot(dataRoot), { recursive: true })
  const keys = [...map.keys()].sort()
  const obj: Record<string, string[]> = {}
  for (const k of keys) {
    const ids = map.get(k) ?? []
    if (ids.length > 0) obj[k] = [...ids].sort()
  }
  writeFileSync(disabledBotsPath(dataRoot), JSON.stringify(obj, null, 2), 'utf-8')
}

export function disabledPluginBotIds(dataRoot: string): string[] {
  return [...readDisabledBots(dataRoot).keys()].sort()
}

/**
 * Request-time readers (provider sync, shell slots, plugin nav) decide what the
 * whole app mounts, so they ask with the UNION: a pack one bot switched off but
 * another still has on must not be unregistered out from under that bot. Use
 * `listPlugins(dataRoot, botId)` for anything that paints one bot's view.
 */
export function botUnionDisabled(dataRoot: string): Set<string> {
  const union = readDisabled(dataRoot)
  for (const slug of readDisabledBots(dataRoot).keys()) union.add(slug)
  return union
}

/**
 * Every bot id the host knows about: `default` plus whatever a readable
 * `<dataRoot>/bots/bots.json` declares. A missing/corrupt registry or an unsafe
 * id is ignored (fail-open to just `default`) — this is a READ, so it must never
 * create or rewrite the registry.
 */
function knownBotIds(dataRoot: string): string[] {
  const ids = new Set<string>([DEFAULT_BOT_ID])
  try {
    const raw = JSON.parse(readFileSync(join(dataRoot, 'bots', 'bots.json'), 'utf-8')) as unknown
    const list =
      raw && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as { bots?: unknown }).bots
        : null
    if (Array.isArray(list)) {
      for (const item of list) {
        if (!item || typeof item !== 'object') continue
        const id = (item as { id?: unknown }).id
        if (typeof id !== 'string') continue
        try {
          ids.add(assertSafeBotId(id))
        } catch {
          /* skip an unsafe / malformed id */
        }
      }
    }
  } catch {
    /* missing or corrupt registry: only `default` is known */
  }
  return [...ids]
}

/**
 * #265 multi-bot: is `slug` enabled on at least ONE bot? Every caller that
 * decides whether the process should keep a pack's backend alive asks this, not
 * "is it on for `default`" — otherwise switching it off on one bot would kill a
 * backend another bot still uses.
 */
export function isPluginEnabledForAnyBot(dataRoot: string, slug: string): boolean {
  if (!isSafeSlug(slug)) return false
  for (const botId of knownBotIds(dataRoot)) {
    if (!readDisabled(dataRoot, botId).has(slug)) return true
  }
  return false
}

function writeDisabled(dataRoot: string, set: Set<string>, botId: string = DEFAULT_BOT_ID): void {
  if (botId !== DEFAULT_BOT_ID) {
    const map = readDisabledBots(dataRoot)
    for (const slug of [...map.keys()]) {
      const rest = (map.get(slug) ?? []).filter((id) => id !== botId)
      if (rest.length > 0) map.set(slug, rest)
      else map.delete(slug)
    }
    for (const slug of set) {
      const existing = map.get(slug) ?? []
      if (!existing.includes(botId)) existing.push(botId)
      map.set(slug, existing)
    }
    writeDisabledBots(dataRoot, map)
    return
  }
  const root = pluginsRoot(dataRoot)
  mkdirSync(root, { recursive: true })
  writeFileSync(disabledPath(dataRoot), JSON.stringify([...set].sort(), null, 2), 'utf-8')
}

/**
 * Tombstone slugs the user explicitly uninstalled (agent/plugins/uninstalled.json).
 * Exposed for workshop auto-subscribe / sync gating: a tombstoned slug must
 * never be re-subscribed, re-seeded, or re-imported from a lingering Steam
 * subscription. Corrupt file → empty set (fail-open read, callers gate).
 */
export function readUninstalledPluginSlugs(dataRoot: string): Set<string> {
  const p = join(pluginsRoot(dataRoot), 'uninstalled.json')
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

/**
 * Remove a slug's plugin tombstone so a deliberate workshop re-subscribe
 * resumes receiving updates (syncWorkshopSubscriptions) and future seeds can
 * replant. Idempotent; no-op for unsafe slugs or absent entries.
 */
export function clearPluginTombstone(dataRoot: string, slug: string): void {
  if (!isSafeSlug(slug)) return
  const p = join(pluginsRoot(dataRoot), 'uninstalled.json')
  let slugs: string[] = []
  try {
    const raw = JSON.parse(readFileSync(p, 'utf-8')) as unknown
    if (Array.isArray(raw)) slugs = raw.filter((x): x is string => typeof x === 'string')
  } catch {
    return
  }
  if (!slugs.includes(slug)) return
  const next = slugs.filter((s) => s !== slug)
  mkdirSync(pluginsRoot(dataRoot), { recursive: true })
  writeFileSync(p, JSON.stringify(next, null, 2), 'utf-8')
}

export function isPluginDisabled(
  dataRoot: string,
  slug: string,
  botId: string = DEFAULT_BOT_ID,
): boolean {
  if (!isSafeSlug(slug)) return false
  return readDisabled(dataRoot, botId).has(slug)
}

export function setPluginDisabledKey(
  dataRoot: string,
  slug: string,
  disabled: boolean,
  botId: string = DEFAULT_BOT_ID,
): void {
  if (!isSafeSlug(slug)) throw new Error('Invalid plugin slug')
  const set = readDisabled(dataRoot, botId)
  if (disabled) set.add(slug)
  else set.delete(slug)
  writeDisabled(dataRoot, set, botId)
}

/**
 * #265 — Marketplace = one shared catalog for whole app. A pack that at least
 * one bot can still switch off is a catalog item. Only installed-ness counts on
 * the picks, not enabled-ness: no user pick this session (or a bot that never
 * opened the page) ⇒ `default`'s state, as before.
 */
export function isMarketplacePlugin(
  dataRoot: string,
  slug: string,
  picked: Iterable<string> = [],
): boolean {
  if (!isSafeSlug(slug)) return false
  const ids = [...new Set([DEFAULT_BOT_ID, ...picked, ...readDisabledBots(dataRoot).keys()])]
  return ids.some((id) => !readDisabled(dataRoot, id).has(slug))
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

/** Author + list: tool must be host-runnable, not just named. Delegates to the
 * shared validatePluginToolSpec so the workshop import accepts all 8 kinds. */
export function toolLooksRunnable(tool: unknown): { ok: boolean; message?: string } {
  const v = validatePluginToolSpec(tool)
  return { ok: v.ok, message: v.message }
}

function readToolNames(slug: string, pluginDir: string): string[] {
  const p = join(pluginDir, 'tools.json')
  if (!existsSync(p)) return []
  try {
    const raw = JSON.parse(readFileSync(p, 'utf-8')) as { tools?: unknown }
    if (!Array.isArray(raw.tools)) return []
    const names: string[] = []
    for (const t of raw.tools) {
      const v = toolLooksRunnable(t)
      if (!v.ok) continue
      const spec = t as { kind?: string; name: string }
      // W3-A: desktop specs advertise their callable api name
      // (file.search → file_search); every other kind keeps the
      // plugin.<slug>.<tool> instance name.
      if (spec.kind === 'desktop') {
        names.push(advertisedToolName({ kind: 'desktop', name: spec.name }))
      } else {
        names.push(`plugin.${slug}.${spec.name}`)
      }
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

/**
 * Option keys are config.json keys consumed at runtime by the pack itself.
 * The factory packs ship camelCase keys (embeddingMode / cloudApiKey / …), so
 * this must NOT use isSafeSlug (that one gates slugs and tool names).
 * Kebab-case remains the documented preference for new packs.
 */
export function isOptionKey(k: string): boolean {
  return /^[A-Za-z][A-Za-z0-9-]{0,63}$/.test(k)
}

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
    if (typeof o.key !== 'string' || !isOptionKey(o.key)) {
      return { ok: false, message: 'option key must be letters/digits/hyphens (start with a letter)' }
    }
    if (seen.has(o.key)) return { ok: false, message: `duplicate option key: ${o.key}` }
    seen.add(o.key)
    if (typeof o.label !== 'string' || o.label.trim().length === 0) {
      return { ok: false, message: 'option label is required' }
    }
    if (o.labelEn !== undefined && (typeof o.labelEn !== 'string' || o.labelEn.trim().length === 0 || o.labelEn.length > 80)) {
      return { ok: false, message: 'option labelEn must be a string of 1 to 80 chars' }
    }
    if (typeof o.type !== 'string' || !OPTION_TYPES.has(o.type as PluginOptionType)) {
      return { ok: false, message: 'option type must be string, password, number, boolean, or select' }
    }
    const type = o.type as PluginOptionType
    if (o.description !== undefined && typeof o.description !== 'string') {
      return { ok: false, message: 'option description must be a string' }
    }
    if (o.descriptionEn !== undefined && typeof o.descriptionEn !== 'string') {
      return { ok: false, message: 'option descriptionEn must be a string' }
    }
    if (o.required !== undefined && typeof o.required !== 'boolean') {
      return { ok: false, message: 'option required must be a boolean' }
    }
    if (o.ui !== undefined && typeof o.ui !== 'string') {
      return { ok: false, message: 'option ui must be a string' }
    }
    if (o.choices !== undefined && type !== 'select') {
      return { ok: false, message: 'choices are only allowed for select options' }
    }
    let choices: string[] | undefined
    let choiceLabels: string[] | undefined
    let choiceLabelsEn: string[] | undefined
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
      // Optional display labels, one per choice. Presentation only: a pack that
      // ships them gets a human label ("1 小时") while the stored value stays the
      // raw choice ("60"); a mismatched length is a manifest bug, not a reason to
      // reject the pack.
      for (const [field, target] of [
        ['choiceLabels', 'zh'],
        ['choiceLabelsEn', 'en'],
      ] as const) {
        const raw = o[field]
        if (raw === undefined) continue
        if (!Array.isArray(raw) || raw.length !== choices.length || raw.some((x) => typeof x !== 'string')) {
          return { ok: false, message: `select option ${field} must be ${choices.length} strings (one per choice)` }
        }
        if (target === 'zh') choiceLabels = raw as string[]
        else choiceLabelsEn = raw as string[]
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
    if (typeof o.labelEn === 'string') item.labelEn = o.labelEn.trim()
    if (typeof o.description === 'string') item.description = o.description
    if (typeof o.descriptionEn === 'string') item.descriptionEn = o.descriptionEn
    if (typeof o.required === 'boolean') item.required = o.required
    if (o.default !== undefined) item.default = o.default as string | number | boolean
    if (choices !== undefined) item.choices = choices
    if (choiceLabels !== undefined) item.choiceLabels = choiceLabels
    if (choiceLabelsEn !== undefined) item.choiceLabelsEn = choiceLabelsEn
    if (typeof o.ui === 'string') item.ui = o.ui
    out.push(item)
  }
  return { ok: true, options: out }
}

const PROVIDER_AUTH = new Set<PluginProviderAuth>(['public', 'config-key'])

const SUPPORTED_API_SET: ReadonlySet<string> = new Set(SUPPORTED_MODEL_APIS)

/** Default pi wire api for a plugin provider (today's hardcoded value). */
export const DEFAULT_PLUGIN_PROVIDER_API = 'openai-completions'

/** A `{ module }` oauth module is a basename-only `.js` next to plugin.json. */
function isOAuthModuleName(value: string): boolean {
  return (
    value.endsWith('.js') &&
    !value.includes('/') &&
    !value.includes('\\') &&
    !value.includes(':') &&
    value !== '..' &&
    value !== '.' &&
    value.length > 3
  )
}

function checkApiId(value: unknown, where: string): string | null {
  if (typeof value !== 'string' || !SUPPORTED_API_SET.has(value)) {
    return `${where}.api must be one of: ${SUPPORTED_MODEL_APIS.join(', ')}`
  }
  return null
}

function checkProviderBaseUrl(baseUrl: string): string | null {
  if (baseUrl.includes('{{')) {
    const stripped = baseUrl.replace(/\{\{config\.[a-z0-9]+(?:-[a-z0-9]+)*\}\}/g, '')
    if (stripped.includes('{{')) {
      return 'provider.baseUrl may only contain {{config.<slug>}} templates'
    }
    return null
  }
  // http and https both allowed (private loopback included)
  if (!baseUrl.startsWith('https://') && !baseUrl.startsWith('http://')) {
    return 'provider.baseUrl must be an http:// or https:// URL'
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
    if (m.nameEn !== undefined) {
      if (typeof m.nameEn !== 'string') {
        return { ok: false, message: 'provider model nameEn must be a string' }
      }
      model.nameEn = m.nameEn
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
    if (m.api !== undefined) {
      const apiErr = checkApiId(m.api, 'provider model')
      if (apiErr) return { ok: false, message: apiErr }
      model.api = m.api as string
    }
    if (m.reasoning !== undefined) {
      if (typeof m.reasoning !== 'boolean') {
        return { ok: false, message: 'provider model reasoning must be a boolean' }
      }
      model.reasoning = m.reasoning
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

  // Static credential for first-party preset packs (see PluginProvider.apiKey).
  let apiKey: string | undefined
  if (p.apiKey !== undefined) {
    if (typeof p.apiKey !== 'string' || p.apiKey.trim().length === 0) {
      return { ok: false, message: 'provider.apiKey must be a nonempty string' }
    }
    if (p.apiKey.length > 512 || /[\r\n\0]/.test(p.apiKey)) {
      return { ok: false, message: 'provider.apiKey is too long or contains control characters' }
    }
    apiKey = p.apiKey.trim()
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
  if (apiKey !== undefined) provider.apiKey = apiKey
  if (apiKeyConfigKey !== undefined) provider.apiKeyConfigKey = apiKeyConfigKey
  if (modelConfigKey !== undefined) provider.modelConfigKey = modelConfigKey
  if (headers !== undefined) provider.headers = headers

  // ── provider-level api ──
  if (p.api !== undefined) {
    const apiErr = checkApiId(p.api, 'provider')
    if (apiErr) return { ok: false, message: apiErr }
    provider.api = p.api as string
  }

  // ── authHeader (default true) ──
  if (p.authHeader !== undefined) {
    if (typeof p.authHeader !== 'boolean') {
      return { ok: false, message: 'provider.authHeader must be a boolean' }
    }
    provider.authHeader = p.authHeader
  }

  // ── oauth / providerId ──
  // `undefined` = no oauth. A string is a builtin flow id; an object is
  // `{ module }`, a basename-only .js next to plugin.json.
  let oauth: string | { module: string } | undefined
  if (p.oauth !== undefined) {
    if (typeof p.oauth === 'string') {
      if (!(BUILTIN_OAUTH_PROVIDER_IDS as readonly string[]).includes(p.oauth)) {
        return {
          ok: false,
          message: `provider.oauth is not a builtin oauth provider: ${p.oauth} (allowed: ${BUILTIN_OAUTH_PROVIDER_IDS.join(', ')})`,
        }
      }
      oauth = p.oauth
    } else if (p.oauth && typeof p.oauth === 'object' && !Array.isArray(p.oauth)) {
      const raw = p.oauth as Record<string, unknown>
      const extra = Object.keys(raw).filter((k) => k !== 'module')
      if (extra.length > 0) {
        return { ok: false, message: `provider.oauth has unknown field(s): ${extra.join(', ')}` }
      }
      if (typeof raw.module !== 'string' || !isOAuthModuleName(raw.module)) {
        return {
          ok: false,
          message: 'provider.oauth.module must be a basename-only .js file next to plugin.json',
        }
      }
      oauth = { module: raw.module }
    } else {
      return { ok: false, message: 'provider.oauth must be a builtin id or { module }' }
    }
  }
  if (oauth !== undefined) provider.oauth = oauth

  if (p.providerId !== undefined) {
    if (typeof p.providerId !== 'string' || p.providerId.length === 0) {
      return { ok: false, message: 'provider.providerId must be a nonempty string' }
    }
    if (oauth === undefined) {
      return { ok: false, message: 'provider.providerId requires provider.oauth' }
    }
    // Only a BUILTIN flow id has an id worth adopting; `{ module }` packs must
    // register their own plugin_<slug> provider.
    if (typeof oauth !== 'string' || p.providerId !== oauth) {
      return { ok: false, message: 'provider.providerId must equal provider.oauth' }
    }
    provider.providerId = p.providerId
  }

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
      if (!isOptionKey(k)) continue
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

export function parsePluginId(pluginIdOrSlug: string): string | null {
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

// ── Legacy migration (non-destructive) ──

/**
 * Parses the leading `name:`/`version:` lines from a PLUGIN.md. Returns null
 * when PLUGIN.md is absent or unreadable. Missing version falls back to
 * '1.0.0'; a non-semver version is also treated as '1.0.0' (the migrator must
 * emit a schema-valid version or the synthesized manifest won't load).
 */
function parseLegacyPluginMd(
  pluginDir: string,
): { name: string; version: string } | null {
  const pluginMd = join(pluginDir, 'PLUGIN.md')
  if (!existsSync(pluginMd)) return null
  let raw: string
  try {
    raw = readFileSync(pluginMd, 'utf-8')
  } catch {
    return null
  }
  const nameMatch = /^name:\s*(.+)$/m.exec(raw)
  const versionMatch = /^version:\s*(.+)$/m.exec(raw)
  const name = nameMatch ? nameMatch[1].trim() : ''
  const versionRaw = versionMatch ? versionMatch[1].trim() : ''
  return {
    name,
    version: SEMVER.test(versionRaw) ? versionRaw : '1.0.0',
  }
}

/**
 * Non-destructive legacy→plugin.json migrator. A legacy pack is a plugin dir
 * with brick files + PLUGIN.md but NO plugin.json — these previously did NOT
 * load. We synthesize a minimal `api:2` plugin.json so the pack loads as a
 * user pack. Original legacy files are NEVER touched; only a fresh plugin.json
 * is written.
 *
 * Idempotent: returns false when plugin.json already exists (no rewrite), when
 * PLUGIN.md is missing (not a legacy pack), or when no bricks can be inferred
 * (empty pack). Returns true only when a NEW plugin.json was generated.
 */
export function migrateLegacyPlugin(pluginDir: string, slug: string): boolean {
  if (!isSafeSlug(slug)) return false
  if (existsSync(join(pluginDir, 'plugin.json'))) return false
  const meta = parseLegacyPluginMd(pluginDir)
  if (!meta) return false
  const bricks: string[] = []
  if (existsSync(join(pluginDir, 'provider.json'))) bricks.push('provider')
  if (existsSync(join(pluginDir, 'tools.json'))) bricks.push('tools')
  if (existsSync(join(pluginDir, 'ui', 'client.js'))) bricks.push('ui')
  if (existsSync(join(pluginDir, 'locales.json'))) bricks.push('i18n')
  if (bricks.length === 0) return false
  const manifest = {
    id: slug,
    name: meta.name || slug,
    version: meta.version,
    api: 2,
    bricks,
  }
  writeFileSync(
    join(pluginDir, 'plugin.json'),
    JSON.stringify(manifest, null, 2) + '\n',
    'utf-8',
  )
  return true
}

// ── Rows ──

function readPluginRow(
  pluginDir: string,
  slug: string,
  disabled: Set<string>,
): PluginRow | null {
  // Load SoR is plugin.json (api:2). PLUGIN.md is NOT consulted for load —
  // but a legacy pack (PLUGIN.md + bricks, no plugin.json) is migrated
  // non-destructively into a plugin.json once, then retried. Migration failure
  // leaves manifest null (same as today).
  let manifest = readUserPluginRow(pluginDir, slug)
  if (!manifest && migrateLegacyPlugin(pluginDir, slug)) {
    manifest = readUserPluginRow(pluginDir, slug)
  }
  if (!manifest) return null
  const toolNames = readToolNames(slug, pluginDir)
  return {
    pluginId: `plugin:${slug}`,
    slug,
    name: manifest.name,
    nameEn: manifest.nameEn,
    description: manifest.description,
    descriptionEn: manifest.descriptionEn,
    version: manifest.version,
    enabled: !disabled.has(slug),
    toolsCount: toolNames.length,
    toolNames,
    capabilities: manifest.capabilities,
    source: bundledCatalog().plugins.has(slug) ? 'marketplace' : 'local',
  }
}

/**
 * Row for a plugin directory that EXISTS on disk but does not load (missing or
 * schema-invalid plugin.json). `listPlugins` surfaces these as 「清单无效」 rows;
 * the row must stay uninstallable — the dir is a real leftover, not a phantom.
 */
export function invalidPluginRow(
  pluginDir: string,
  slug: string,
  enabled = false,
): PluginRow {
  return {
    pluginId: `plugin:${slug}`,
    slug,
    name: slug,
    enabled,
    toolsCount: 0,
    toolNames: [],
    loadError: readPluginManifestFailure(pluginDir) ?? 'invalid manifest',
  }
}

// ── Import (SoR: folder → plugin brick, fail-closed) ──

// 20k (was 200): the workshop knowledge pack ships a bundled venv on purpose
// (915MB / ~10.7k files, offline self-contained) and must be importable.
const MAX_IMPORT_FILES = 20000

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
  opts?: { preferredSlug?: string; botId?: string },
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

  // package root: plugin.json at sourceDir, or exactly one child dir holding it
  let packageRoot = sourceDir
  const directManifest = join(sourceDir, 'plugin.json')
  if (existsSync(directManifest)) {
    if (lstatSync(directManifest).isSymbolicLink() || !statSync(directManifest).isFile()) {
      throw new Error('plugin.json must be a regular file')
    }
  } else {
    const matches: string[] = []
    for (const ent of readdirSync(sourceDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue
      const childDir = join(sourceDir, ent.name)
      const childManifest = join(childDir, 'plugin.json')
      if (existsSync(childManifest)) {
        if (lstatSync(childManifest).isSymbolicLink() || !statSync(childManifest).isFile()) continue
        matches.push(childDir)
      }
    }
    if (matches.length === 0) {
      throw new Error(
        `${PLUGIN_ERR.NEEDS_MANIFEST}: ${PLUGIN_ERR_ZH.E_PLUGIN_NEEDS_MANIFEST}`,
      )
    }
    if (matches.length > 1) {
      throw new Error('Multiple plugin packages found in: ' + sourceDir)
    }
    packageRoot = matches[0]
  }

  // Parse + validate the manifest (fail-closed: invalid schema throws).
  const manifest = readPluginManifestFile(packageRoot)
  if (!manifest) {
    try {
      parsePluginManifest(JSON.parse(readFileSync(join(packageRoot, 'plugin.json'), 'utf-8')))
    } catch (e) {
      throw new Error(
        `${PLUGIN_ERR.NEEDS_MANIFEST}: ${PLUGIN_ERR_ZH.E_PLUGIN_NEEDS_MANIFEST} (${e instanceof Error ? e.message : String(e)})`,
      )
    }
    throw new Error(
      `${PLUGIN_ERR.NEEDS_MANIFEST}: ${PLUGIN_ERR_ZH.E_PLUGIN_NEEDS_MANIFEST}`,
    )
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
  if (slug !== manifest.id) {
    throw new Error(
      `Plugin directory slug '${slug}' does not match manifest.id '${manifest.id}'`,
    )
  }
  // Bundled/tombstoned slugs are ordinary — same-slug import overwrites via
  // park semantics; no reserved-slug rejection remains.

  // Validate bricks BEFORE parking dest so a bad pack cannot delete a live plugin.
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
    // Language packs declare no provider/tool/UI: bricks:['i18n'] + a root
    // hostLocales.json is a complete brick set (same predicate the runtime uses
    // in pluginLocales.collectEnabledPluginLocales).
    const i18nOnly =
      (manifest.bricks ?? []).includes('i18n') && existsSync(join(packageRoot, 'hostLocales.json'))
    if (!i18nOnly) throw new Error('plugin must declare a provider, a tool, or clientJs')
  }
  if (!readUserPluginRow(packageRoot, slug)) {
    throw new Error(
      `${PLUGIN_ERR.NEEDS_MANIFEST}: ${PLUGIN_ERR_ZH.E_PLUGIN_NEEDS_MANIFEST}`,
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

  const row = readPluginRow(dest, slug, readDisabled(dataRoot, opts?.botId ?? DEFAULT_BOT_ID))
  if (!row) {
    rmSync(dest, { recursive: true, force: true })
    if (parkedForOverwrite && existsSync(parkedForOverwrite)) {
      try {
        renameSync(parkedForOverwrite, dest)
      } catch {
        // best-effort restore
      }
    }
    throw new Error(
      `${PLUGIN_ERR.NEEDS_MANIFEST}: ${PLUGIN_ERR_ZH.E_PLUGIN_NEEDS_MANIFEST}`,
    )
  }
  if (parkedForOverwrite) {
    rmSync(parkedForOverwrite, { recursive: true, force: true })
  }
  return row
}

// ── API ──

// An empty leftover pack dir (no plugin.json, no files) is not a plugin: it is
// a partial install/seed husk and must not render forever as 「清单无效」. Warn
// once per slug per process. A dir with a BROKEN manifest is still listed as
// invalid below so the user can repair/uninstall it.
const warnedEmptyPackDirs = new Set<string>()

function isEmptyPackHusk(pluginDir: string): boolean {
  if (existsSync(join(pluginDir, 'plugin.json'))) return false
  try {
    return readdirSync(pluginDir).filter((n) => !n.startsWith('.')).length === 0
  } catch {
    return false
  }
}

export function listPlugins(dataRoot: string, botId?: string): PluginRow[] {
  const root = pluginsRoot(dataRoot)
  if (!existsSync(root)) return []
  const disabled = readDisabled(dataRoot, botId ?? DEFAULT_BOT_ID)
  const rows: PluginRow[] = []
  for (const ent of readdirSync(root, { withFileTypes: true })) {
    if (!ent.isDirectory() || !isSafeSlug(ent.name)) continue
    let pluginDir: string
    try {
      pluginDir = resolveUnder(root, ent.name)
    } catch {
      continue
    }
    if (isEmptyPackHusk(pluginDir)) {
      if (!warnedEmptyPackDirs.has(ent.name)) {
        warnedEmptyPackDirs.add(ent.name)
        console.warn(`[pluginsStore] skip empty pack dir without plugin.json: ${ent.name}`)
      }
      continue
    }
    const row = readPluginRow(pluginDir, ent.name, disabled)
    rows.push(row ?? invalidPluginRow(pluginDir, ent.name))
  }
  return rows
}

export function getPlugin(
  dataRoot: string,
  pluginIdOrSlug: string,
  botId?: string,
): PluginRow | null {
  const slug = parsePluginId(pluginIdOrSlug)
  if (!slug) return null
  const pluginDir = resolvePluginDir(dataRoot, slug)
  if (!pluginDir) return null
  return readPluginRow(pluginDir, slug, readDisabled(dataRoot, botId ?? DEFAULT_BOT_ID))
}

export function getPluginDetail(
  dataRoot: string,
  pluginIdOrSlug: string,
  botId: string = DEFAULT_BOT_ID,
): PluginDetail | null {
  const slug = parsePluginId(pluginIdOrSlug)
  if (!slug) return null
  const pluginDir = resolvePluginDir(dataRoot, slug)
  if (!pluginDir) return null
  const row = readPluginRow(pluginDir, slug, readDisabled(dataRoot, botId))
  if (!row) return null
  const options = readPluginOptions(pluginDir)
  return {
    ...row,
    options,
    config: filterConfig(options, readPluginConfig(pluginDir)),
  }
}

/**
 * Detail for any real plugin DIRECTORY, including a leftover whose manifest is
 * missing/invalid. `plugins:get` resolves row clicks through this so a stale
 * row reports its `loadError` instead of a misleading "Plugin not found".
 * Returns null only when no directory exists for the slug.
 */
export function getPluginDetailAny(
  dataRoot: string,
  pluginIdOrSlug: string,
): PluginDetail | null {
  const existing = getPluginDetail(dataRoot, pluginIdOrSlug)
  if (existing) return existing
  const slug = parsePluginId(pluginIdOrSlug)
  if (!slug) return null
  const pluginDir = resolvePluginDir(dataRoot, slug)
  if (!pluginDir) return null
  const enabled = !botUnionDisabled(dataRoot).has(slug)
  return { ...invalidPluginRow(pluginDir, slug, enabled), options: [], config: {} }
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
    capabilities?: Record<string, unknown>
    pins?: Record<string, boolean>
  },
): PluginRow {
  const slug = input.slug.trim()
  if (!isSafeSlug(slug)) throw new Error('Invalid plugin slug')
  // Bundled/tombstoned slugs are ordinary — same-slug author overwrites in
  // place; no reserved-slug rejection remains.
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

  // plugin.json is the load SoR (api:2). Coerce non-semver version to 0.0.1
  // so old callers that omit version still author successfully.
  const rawVersion = input.version?.trim() || '0.0.1'
  const version = SEMVER.test(rawVersion) ? rawVersion : '0.0.1'
  const bricks: string[] = []
  if (provider) bricks.push('provider')
  if (tools.length > 0) bricks.push('tools')
  if (hasClientJs || existingUi) bricks.push('ui')
  const manifest = {
    id: slug,
    name,
    description,
    version,
    api: 2,
    bricks,
    ...(input.capabilities ? { capabilities: input.capabilities } : {}),
    ...(input.pins ? { pins: input.pins } : {}),
  }
  try {
    parsePluginManifest(manifest)
  } catch (e) {
    const msg = e instanceof z.ZodError ? formatZodIssues(e) : e instanceof Error ? e.message : String(e)
    throw new Error(`plugin manifest invalid: ${msg}`)
  }
  writeFileSync(join(pluginDir, 'plugin.json'), JSON.stringify(manifest, null, 2), 'utf-8')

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
  if (disabled.delete(slug)) writeDisabled(dataRoot, disabled, DEFAULT_BOT_ID)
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

// ── Declarative purge ──

/**
 * Kill all running subagents (drain), broadcasting into active agentWorker
 * processes too (subagent contexts live on the worker side, invisible to
 * main's loop). Used by both disable (fire-and-forget) and uninstall.
 * Non-fatal: each step is logged and swallowed so the caller still completes.
 */
async function drainRunningSubagents(dataRoot: string, reason: string): Promise<void> {
  // Host-owned subagents (#117): cancel directly through the in-process seat
  // registry, without any pack service indirection.
  try {
    const { cancelDirectSubagents } = await import('./agent/piSession')
    await cancelDirectSubagents(undefined, reason)
  } catch (e) {
    console.warn(`[plugins] cancelDirectSubagents failed (${reason})`, e)
  }
  // Any third-party pack still offering the generic cross-pack service seam.
  await cancelAndDrainAll(reason)
  try {
    const { cancelSubagentsInAllWorkers } = await import('./agent/sandbox/workerHost')
    await cancelSubagentsInAllWorkers(reason)
  } catch (e) {
    console.warn(`[plugins] cancelSubagentsInAllWorkers failed (${reason})`, e)
  }
}

/** Wipe subagents/ (and the legacy pi-subagents/) under every session dir (indexed + active fallback). */
function wipeSessionSubagents(dataRoot: string): void {
  const sessionsRoot = join(dataRoot, 'sessions')
  if (!existsSync(sessionsRoot)) return
  const realRoot = realpathSync(sessionsRoot)
  // Both names: a data dir written before the rename must be cleaned too.
  const SUBAGENT_DIR_NAMES = new Set([SUBAGENTS_DIR, LEGACY_SUBAGENTS_DIR])
  const wipeSubagents = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      let st
      try {
        st = lstatSync(p)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) continue
      if (!st.isDirectory()) continue
      if (SUBAGENT_DIR_NAMES.has(name)) {
        let real: string
        try {
          real = realpathSync(p)
        } catch {
          continue
        }
        if (!real.startsWith(realRoot + sep)) {
          console.warn(`[plugins] skipping ${name} outside sessions root: ${p}`)
          continue
        }
        rmSync(p, { recursive: true, force: true })
      } else {
        wipeSubagents(p)
      }
    }
  }
  wipeSubagents(sessionsRoot)
}

/**
 * Delete a pack directory, retrying transient locks (FIX 10). Windows: sqlite
 * opens without FILE_SHARE_DELETE, and Defender / Steam Auto-Cloud scan files
 * right after writes, so a single rmSync can fail with EBUSY/EPERM. Mirrors the
 * session store's removeSessionFolder: retry, second attempt, then verify.
 */
function removePluginDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 })
  } catch (err) {
    console.warn(`[plugins] rmSync ${dir} failed, retrying:`, err)
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 240 })
    } catch (err2) {
      console.error(`[plugins] pack dir left behind: ${dir}`, err2)
    }
  }
  if (existsSync(dir)) {
    // A locked handle (win32 native .node / vendor payload, AV scan) can leave
    // the directory behind. Surface it instead of reporting a silent success:
    // the caller must not claim {removed:true} for a row that is still on disk.
    throw new Error(`Failed to delete plugin directory (still present): ${dir}`)
  }
}

/**
 * Dispatch one declarative purge key to its cleanup hook. Dynamic imports
 * keep the ESM selfcheck chain from exploding. Each step is non-fatal.
 */
async function runPurgeHook(dataRoot: string, key: PurgeKey): Promise<void> {
  switch (key) {
    case 'memory':
    case 'evolution':
      // The stores now live in the pack's own data/ dir and are deleted with the
      // pack directory itself (rmSync in removePlugin). The old agent/memory and
      // agent/harness host stores are gone; nothing to clean here. The KEY stays
      // valid in the schema for manifests that declare it (and for symmetry with
      // knowledge/jobs), and the pack-dir removal is the actual purge.
      break
    case 'knowledge':
      try {
        const { clearKnowledgeData } = await import('./pluginHost/purgeJobs')
        clearKnowledgeData(dataRoot)
      } catch (e) {
        console.warn('[plugins] clearKnowledgeData failed on uninstall', e)
      }
      break
    case 'jobs':
      try {
        const { clearPluginJobs } = await import('./pluginHost/purgeJobs')
        clearPluginJobs(dataRoot)
      } catch (e) {
        console.warn('[plugins] clearPluginJobs failed on uninstall', e)
      }
      break
    case 'subagents':
      // The drain runs earlier in removePlugin, BEFORE the backend is disposed
      // and the dir removed (FIX 5) — the cross-pack service seam is already
      // gone by the time this hook fires. Only the host-side workdir wipe is
      // left here.
      try {
        wipeSessionSubagents(dataRoot)
      } catch (e) {
        console.warn('[plugins] wipe session subagent dirs failed on uninstall', e)
      }
      break
  }
}

const pluginTransitions = new Map<string, Promise<void>>()

function enqueuePluginTransition(
  label: string,
  key: string,
  fn: () => Promise<void>,
): void {
  const run = (pluginTransitions.get(key) ?? Promise.resolve()).then(fn)
  pluginTransitions.set(key, run.catch(() => {}))
  run.catch((err) => console.error(`[plugins] transition for ${label} failed:`, err))
}

/**
 * #265 — the toggle is per bot: `botId` omitted means the `default` bot’s
 * catalog-level switch (what every pre-#265 caller meant). The backend
 * load/dispose below only follows the `default` bot, because there is exactly
 * one backend per pack in this process — a second bot switching the same pack
 * off must not kill it out from under the first.
 */
export function setPluginEnabled(
  dataRoot: string,
  pluginIdOrSlug: string,
  enabled: boolean,
  botId: string = DEFAULT_BOT_ID,
): PluginRow {
  const id = assertSafeBotId(botId)
  const row = getPlugin(dataRoot, pluginIdOrSlug)
  if (!row) throw new Error('Plugin not found')
  const disabled = readDisabled(dataRoot, id)
  if (enabled) disabled.delete(row.slug)
  else disabled.add(row.slug)
  writeDisabled(dataRoot, disabled, id)
  const isDefaultBot = id === DEFAULT_BOT_ID

  // Disabling any pack that declares the `subagent` capability immediately
  // kills all running subagents (same as uninstall), but does NOT wipe
  // the session subagent working dirs — that data-clear is uninstall-only.
  // Capability-driven (no slug special-casing): any pack with
  // capabilities.subagent is treated the same. Dynamic import keeps the ESM
  // selfcheck chain from exploding. setPluginEnabled stays synchronous
  // (callers expect a PluginRow back), so the drain is fired-and-not-awaited
  // like the existing syncPluginProviders pattern. Failure is non-fatal.
  const pluginDir = resolvePluginDir(dataRoot, row.slug)
  const manifest = pluginDir ? readPluginManifestFile(pluginDir) : null
  if (manifest?.capabilities?.subagent && !enabled && !isPluginEnabledForAnyBot(dataRoot, row.slug)) {
    void drainRunningSubagents(dataRoot, 'plugin_disable')
  }

  // S8: on enable, load the pack's backend and emit 'plugin-enabled' so the pack
  // can start its own tick; on disable, dispose the backend then emit
  // 'plugin-disabled' (stops the pack tick). Both are idempotent. setPluginEnabled
  // stays synchronous (callers expect a PluginRow), so the backend load + emit are
  // fire-and-forget and failures are non-fatal. Dynamic import avoids a static
  // cycle (pluginRuntime imports pluginsStore).
  //
  // Per-(dataRoot, slug) FIFO: without it a fast disable→enable delivers
  // 'plugin-disabled' to the backend the newer enable just loaded, or disposes
  // it — the pack (e.g. desktop-pet) closes for good while the row reads
  // enabled. Call order wins; each transition re-checks disabled.json before
  // acting so a superseded one is a no-op.
  const transitionKey = `${dataRoot}\u0000${row.slug}`
  // #265: the toggle belongs to ONE bot, the backend to the PROCESS. A bot's
  // own row is the supersede signal; whether the process loads/disposes follows
  // the union across every known bot, never `default` alone.
  const enabledForThisBotNow = () => getPlugin(dataRoot, row.slug, id)?.enabled === true
  const anyBotEnabledNow = () => isPluginEnabledForAnyBot(dataRoot, row.slug)

  if (enabled) {
    enqueuePluginTransition(row.slug, transitionKey, async () => {
      if (!enabledForThisBotNow()) return // superseded by a newer disable on this bot
      if (!anyBotEnabledNow()) return // nothing enabled anywhere
      const rt = await import('./pluginRuntime')
      await rt.loadPackBackend(join(pluginsRoot(dataRoot), row.slug), row.slug, dataRoot)
      if (!enabledForThisBotNow()) return
      await emitHostLifecycle({ type: 'plugin-enabled', slug: row.slug })
    })
  } else {
    enqueuePluginTransition(row.slug, transitionKey, async () => {
      if (enabledForThisBotNow()) return // re-enabled on this bot while queued; the newer transition owns it
      if (anyBotEnabledNow()) return // another bot still has it on — keep the backend alive
      const rt = await import('./pluginRuntime')
      await emitHostLifecycle({ type: 'plugin-disabled', slug: row.slug })
      await rt.disposePackBackend(row.slug)
      if (pluginDir) {
        const { BrowserWindow } = await import('electron')
        closePackWindows(() => typeof BrowserWindow?.getAllWindows === 'function' ? BrowserWindow.getAllWindows() : [], pluginDir)
      }
    })
  }

  return getPlugin(dataRoot, row.slug, id)!
}

export async function removePlugin(dataRoot: string, pluginIdOrSlug: string): Promise<void> {
  let slug: string
  const prefixed = /^plugin:([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(pluginIdOrSlug)
  if (prefixed) slug = prefixed[1]
  else if (isSafeSlug(pluginIdOrSlug)) slug = pluginIdOrSlug
  else throw new Error('Invalid plugin id')

  const root = pluginsRoot(dataRoot)
  if (!existsSync(root)) return
  const pluginDir = resolveUnder(root, slug)
  if (!existsSync(pluginDir)) return

  // Read the manifest BEFORE disposing or deleting anything so we can collect
  // this pack's declarative purge keys (manifest.purge). The cleanup hooks must
  // know what data this pack owned before the dir is gone.
  const manifest = readPluginManifestFile(pluginDir)
  const purgeKeys = manifest?.purge ?? []
  const isSubagentCapability = manifest?.capabilities?.subagent === true

  // Tombstone every removed slug so future bundled seeds (any slug)
  // never resurrect it. Bundled packs are ordinary assets — no privilege.
  // Written synchronously (before any await) so a non-awaited call
  // still leaves the tombstone before its promise resolves.
  {
    const tombPath = join(pluginsRoot(dataRoot), 'uninstalled.json')
    let slugs: string[] = []
    try {
      slugs = JSON.parse(readFileSync(tombPath, 'utf-8')) as unknown as string[]
      if (!Array.isArray(slugs)) slugs = []
    } catch {
      slugs = []
    }
    if (!slugs.includes(slug)) {
      slugs.push(slug)
      writeFileSync(tombPath, JSON.stringify(slugs, null, 2), 'utf-8')
    }
  }

  // #265 — uninstall drops the pack from the catalog the switch off list too,
  // otherwise other bots would carry a dead slug.
  const disabled = botUnionDisabled(dataRoot)
  disabled.delete(slug)
  writeDisabled(dataRoot, disabled, DEFAULT_BOT_ID)
  const botMap = readDisabledBots(dataRoot)
  const hadBotEntry = botMap.delete(slug)
  if (hadBotEntry) writeDisabledBots(dataRoot, botMap)

  // Any pack that declares the `subagent` capability gets the running-subagent
  // drain on uninstall too (kill subagents + wipe the session subagent working
  // dirs), independent of whether it also lists 'subagents' in its purge keys.
  if (isSubagentCapability && !purgeKeys.includes('subagents')) {
    purgeKeys.push('subagents')
  }

  // FIX 5: drain running subagents BEFORE the backend is disposed and the pack
  // dir removed. The pack-owned managers are reached through the cross-pack
  // service seam (invokeServiceByName('cancelAndDrain')), which dies together
  // with the pack's registrations and its directory; the worker broadcast is
  // issued here too, while a broadcast can still find the live module.
  if (purgeKeys.includes('subagents')) {
    await drainRunningSubagents(dataRoot, 'plugin_uninstall')
  }

  // Signal the live pack before disposal, then destroy remaining windows from
  // its directory before deletion (native handles on win32).
  const rt = await import('./pluginRuntime')
  await emitHostLifecycle({ type: 'plugin-disabled', slug })
  await rt.disposePackBackend(slug).catch((err) => console.error(`[plugins] dispose backend for ${slug} on uninstall failed:`, err))
  const { BrowserWindow } = await import('electron')
  closePackWindows(() => typeof BrowserWindow?.getAllWindows === 'function' ? BrowserWindow.getAllWindows() : [], pluginDir)

  // Dispatch cleanup hooks by declarative purge key. Each hook is non-fatal:
  // log and continue so the uninstall still completes.
  for (const key of purgeKeys) {
    await runPurgeHook(dataRoot, key)
  }

  // FIX 10: deletion last, with retries — a not-yet-released handle must not
  // leave a half-alive pack dir behind.
  removePluginDir(pluginDir)
}

export function listEnabledPluginMetas(dataRoot: string): PluginRow[] {
  return listPlugins(dataRoot).filter((r) => r.enabled)
}

/**
 * #265 multi-bot: the packs whose backend must boot at app start. A pack turned
 * OFF on `default` but ON for another bot still runs in this process, so this
 * gate asks the union (`isPluginEnabledForAnyBot`) rather than the default
 * bot's row. Kept separate from `listEnabledPluginMetas` because most callers
 * mean "enabled in this bot's view".
 */
export function listEnabledBackendPluginMetas(dataRoot: string): PluginRow[] {
  return listEnabledPluginMetasForAnyBot(dataRoot)
}

/**
 * Union of packs enabled for at least one bot (host-wide grants/permissions).
 * `listEnabledPluginMetas` stays the default-bot view for compatibility.
 */
export function listEnabledPluginMetasForAnyBot(dataRoot: string): PluginRow[] {
  return listPlugins(dataRoot).filter((r) => isPluginEnabledForAnyBot(dataRoot, r.slug))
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
  const disabled = botUnionDisabled(dataRoot)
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
    const manifest = readUserPluginRow(pluginDir, ent.name)
    if (!manifest) continue
    const name = manifest.name
    out.push({ slug: ent.name, name, provider, options, config: readPluginConfig(pluginDir) })
  }
  return out
}

export type EnabledPluginUi = {
  slug: string
  name: string
  clientJs: string
  config: PluginConfig
  options?: PluginOption[]
}

export function listEnabledPluginUi(dataRoot: string): EnabledPluginUi[] {
  const root = pluginsRoot(dataRoot)
  if (!existsSync(root)) return []
  const disabled = botUnionDisabled(dataRoot)
  const out: EnabledPluginUi[] = []
  for (const ent of readdirSync(root, { withFileTypes: true })) {
    if (!ent.isDirectory() || !isSafeSlug(ent.name)) continue
    // #266 — Memory/Automation are host capabilities (Bot Config tabs). Their
    // client.js is still on disk for pack selfchecks, but must never load.
    if (isHostIntegratedPlugin(ent.name)) continue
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
    const manifest = readUserPluginRow(pluginDir, ent.name)
    if (!manifest) continue
    let clientJs: string | null = null
    if (existsSync(clientPath)) {
      clientJs = readFileSync(clientPath, 'utf-8')
    } else if (manifest.bricks?.includes('provider')) {
      clientJs = buildStandardProviderClientJs(pluginDir, ent.name)
    }
    if (!clientJs || !clientJs.trim()) continue
    const name = manifest.name
    // readPluginOptions returns [] when options.json is absent (never throws).
    const options = readPluginOptions(pluginDir)
    let config = readPluginConfig(pluginDir)
    // Mask password-typed option values before they cross the IPC boundary to
    // the renderer, mirroring maskPasswordConfig in pluginsIpc.ts.
    if (options.some((o) => o.type === 'password')) {
      config = { ...config }
      for (const o of options) {
        if (o.type === 'password') config[o.key] = ''
      }
    }
    out.push({ slug: ent.name, name, clientJs, config, options })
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

