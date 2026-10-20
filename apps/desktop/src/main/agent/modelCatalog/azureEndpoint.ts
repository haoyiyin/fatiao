/**
 * Azure OpenAI endpoint settings — validation + the request-time env contract.
 *
 * WHY THIS FILE EXISTS
 *   The pinned pi (`@earendil-works/pi-ai@0.80.10`) does NOT ship a provider named
 *   `azure`; it ships `azure-openai-responses` with 46 model ids whose `baseUrl` is
 *   "" everywhere. `models.json` cannot carry an empty `baseUrl` (schema
 *   `minLength: 1`) and pi's `modelFromJson()` throws when neither the definition
 *   nor the provider config has one — a throw there discards the WHOLE models.json,
 *   which would also break the user's `custom_*` entries.
 *
 *   So the endpoint has to come from the user, and it has to be validated before it
 *   is ever written into `models.json`:
 *
 *     settings.json.azureEndpoint → normalizeAzureEndpoint() → providers.azure.baseUrl
 *                                → AZURE_OPENAI_* env for the request seat
 *
 *   The module is host-only and imports nothing from electron: the same functions
 *   run in the main process, in the sandboxed worker host and in plain-node
 *   selfchecks. A pure function here is also the reason the settings store only
 *   checks SHAPE (loose strings) — see `../settings/store.ts`.
 *
 * MIRROR
 *   `normalizeAzureEndpoint` mirrors `normalizeAzureBaseUrl()` in
 *   `pi-ai/dist/api/azure-openai-responses.js` (same three host suffixes, same
 *   `/` → `/openai/v1` rewrite) so what we persist is exactly what pi would build
 *   at request time — no second normalization surprise on the wire.
 */

import { readFileSync, existsSync } from 'fs'
import { join } from 'path'
import { getMainSettings } from '../../settings/store'

/** models.json / settings.json provider id of the user-endpoint provider. */
export const AZURE_PROVIDER_ID = 'azure'

/** Longest endpoint we accept (a resource-level Azure URL is ~60 chars). */
export const AZURE_ENDPOINT_MAX_LEN = 300

/** The three env names pi's azure api reads at REQUEST time. */
export const AZURE_REQUEST_ENV_NAMES: readonly string[] = Object.freeze([
  'AZURE_OPENAI_BASE_URL',
  'AZURE_OPENAI_DEPLOYMENT_NAME_MAP',
  'AZURE_OPENAI_API_VERSION',
])

/** Secret-free Azure settings as they live in settings.json. */
export type AzureEndpointSettings = { endpoint: string; deploymentMap?: string; apiVersion?: string }

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string }
export type EndpointResult = { ok: true; url: string } | { ok: false; error: string }

// ── messages ────────────────────────────────────────────────────────────────
// Every rejection reason has its OWN text: the renderer shows `error` verbatim
// (msg.error(res.message)), so "invalid endpoint" for five different causes would
// leave the user guessing which input to fix.

const ERR_EMPTY = 'endpoint is required'
const ERR_TOO_LONG = `endpoint is too long (max ${AZURE_ENDPOINT_MAX_LEN} characters)`
const ERR_NOT_A_URL = 'endpoint is not a valid URL'
const ERR_NOT_HTTPS = 'endpoint must use https://'
const ERR_QUERY = 'endpoint must not contain a query string'
const ERR_FRAGMENT = 'endpoint must not contain a fragment'
const ERR_NOT_AZURE = 'endpoint host must end with .openai.azure.com, .cognitiveservices.azure.com or .ai.azure.com'

const AZURE_HOST_SUFFIXES: readonly string[] = Object.freeze([
  '.openai.azure.com',
  '.cognitiveservices.azure.com',
  '.ai.azure.com',
])

function isAzureHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return AZURE_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
}

/**
 * Validate + canonicalize a user-supplied Azure OpenAI endpoint.
 *
 * Accepts only https URLs on one of the three Azure OpenAI host suffixes and
 * rewrites the base path the way pi does:
 *   `…/` and `…` → `…/openai/v1`, `…/openai` → `…/openai/v1`,
 *   `…/openai/v1` and `…/openai/v1/responses` → `…/openai/v1`.
 * The rewrite is idempotent: normalizing our own output returns it unchanged,
 * which is what makes a settings.json round-trip a byte-stable no-op.
 */
export function normalizeAzureEndpoint(input: string): EndpointResult {
  const trimmed = typeof input === 'string' ? input.trim() : ''
  if (trimmed.length === 0) return { ok: false, error: ERR_EMPTY }
  if (trimmed.length > AZURE_ENDPOINT_MAX_LEN) return { ok: false, error: ERR_TOO_LONG }

  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return { ok: false, error: ERR_NOT_A_URL }
  }
  if (url.protocol !== 'https:') return { ok: false, error: ERR_NOT_HTTPS }
  // A query string or fragment can never be part of a base URL pi appends
  // `/deployments/<model>/…` to — reject instead of silently dropping it.
  if (url.search.length > 0) return { ok: false, error: ERR_QUERY }
  if (url.hash.length > 0) return { ok: false, error: ERR_FRAGMENT }
  if (!isAzureHost(url.hostname)) return { ok: false, error: ERR_NOT_AZURE }

  const normalizedPath = url.pathname.replace(/\/+$/, '')
  if (
    normalizedPath === '' ||
    normalizedPath === '/' ||
    normalizedPath === '/openai' ||
    normalizedPath === '/openai/v1/responses'
  ) {
    url.pathname = '/openai/v1'
  } else {
    url.pathname = normalizedPath
  }
  url.search = ''
  url.hash = ''
  return { ok: true, url: url.toString().replace(/\/+$/, '') }
}

/**
 * Validate `modelId=deploymentName,…` (pi's AZURE_OPENAI_DEPLOYMENT_NAME_MAP).
 * Empty input is valid and means "unset" — every model id is then used as its own
 * deployment name, which is Azure's default naming.
 */
export function validateDeploymentMap(map: string): ValidationResult<string> {
  const trimmed = typeof map === 'string' ? map.trim() : ''
  if (trimmed.length === 0) return { ok: true, value: '' }
  const pairs: string[] = []
  for (const rawPair of trimmed.split(',')) {
    const pair = rawPair.trim()
    if (pair.length === 0) return { ok: false, error: 'deployment map has an empty entry' }
    const eq = pair.indexOf('=')
    if (eq < 0) return { ok: false, error: `deployment map entry "${pair}" is missing "=" (expected modelId=deploymentName)` }
    if (pair.indexOf('=', eq + 1) >= 0) {
      return { ok: false, error: `deployment map entry "${pair}" has more than one "="` }
    }
    const modelId = pair.slice(0, eq).trim()
    const deployment = pair.slice(eq + 1).trim()
    if (modelId.length === 0) return { ok: false, error: `deployment map entry "${pair}" has an empty model id` }
    if (deployment.length === 0) return { ok: false, error: `deployment map entry "${pair}" has an empty deployment name` }
    pairs.push(`${modelId}=${deployment}`)
  }
  return { ok: true, value: pairs.join(',') }
}

/** pi defaults `AZURE_OPENAI_API_VERSION` to `v1`; an empty setting means that default. */
export function validateApiVersion(v: string): ValidationResult<string> {
  const raw = typeof v === 'string' ? v : ''
  if (raw.trim().length === 0) return { ok: true, value: 'v1' }
  // Whitespace is rejected rather than trimmed: the value is compared as a literal
  // against Azure's api-version (`v1`, `2025-01-01-preview`) and a pasted tab/space
  // is a typo worth reporting, not a formatting choice worth hiding.
  if (/\s/.test(raw)) return { ok: false, error: 'api version must not contain whitespace' }
  if (raw.includes('/')) return { ok: false, error: 'api version must not contain "/"' }
  if (!/^[A-Za-z0-9._-]+$/.test(raw)) {
    return { ok: false, error: 'api version may only contain letters, digits, ".", "_" and "-"' }
  }
  return { ok: true, value: raw }
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** Read `<root>/settings.json` without the store singleton; never throws. */
function readSettingsObject(root: string): Record<string, unknown> | undefined {
  try {
    const file = join(root, 'settings.json')
    if (!existsSync(file)) return undefined
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    return parsed as Record<string, unknown>
  } catch {
    return undefined
  }
}

/** Read through the settings store singleton; an uninitialised root means "empty". */
function readMainSettingsObject(): Record<string, unknown> | undefined {
  try {
    const settings = getMainSettings() as unknown
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return undefined
    return settings as Record<string, unknown>
  } catch {
    // `getMainSettings()` throws "Settings dataRoot not initialized" before
    // `setSettingsDataRoot()` runs (worker boot, selfchecks, early IPC). The
    // endpoint is simply not configured yet in that window — never throw here,
    // the caller is on a sync path that must not break model listing.
    return undefined
  }
}

/**
 * Current Azure settings: `endpoint: ''` means "not configured".
 *
 * `root` (optional) pins the data root — the sandbox worker host reads the HOST's
 * settings.json for a data root that is not this process's singleton. Without it
 * the settings store is used. Values are read tolerantly (strings only, trimmed)
 * because the store's zod schema is deliberately loose; semantic validation is the
 * job of the callers (`normalizeAzureEndpoint` etc.).
 */
export function azureRuntimeSettings(root?: string): AzureEndpointSettings {
  const settings = root ? readSettingsObject(root) : readMainSettingsObject()
  const candidate = settings?.['azureEndpoint']
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return { endpoint: '' }
  const obj = candidate as Record<string, unknown>
  const endpoint = asString(obj['endpoint'])
  const deploymentMap = asString(obj['deploymentMap'])
  const apiVersion = asString(obj['apiVersion'])
  return {
    endpoint,
    ...(deploymentMap.length > 0 ? { deploymentMap } : {}),
    ...(apiVersion.length > 0 ? { apiVersion } : {}),
  }
}

/**
 * The env vars pi's azure api needs at REQUEST time — ONLY the ones that are set.
 * Invalid settings are dropped here rather than thrown: a bad endpoint must never
 * take the model list down with it (the IPC validator already told the user).
 */
export function azureRequestEnv(settings: AzureEndpointSettings): Record<string, string> {
  const env: Record<string, string> = {}
  const endpoint = normalizeAzureEndpoint(settings?.endpoint ?? '')
  if (endpoint.ok) env['AZURE_OPENAI_BASE_URL'] = endpoint.url

  const map = validateDeploymentMap(settings?.deploymentMap ?? '')
  if (map.ok && map.value.length > 0) env['AZURE_OPENAI_DEPLOYMENT_NAME_MAP'] = map.value

  const apiVersion = asString(settings?.apiVersion)
  if (apiVersion.length > 0) {
    const version = validateApiVersion(apiVersion)
    if (version.ok) env['AZURE_OPENAI_API_VERSION'] = version.value
  }
  return env
}

/**
 * Keys this module wrote into `process.env`, plus the value that was there before we
 * first overwrote it, so clearing an endpoint restores the user's environment instead of
 * destroying it.
 *
 * Deleting unconditionally looked symmetric but was destructive: `sync` runs before
 * every runtime compose, so a profile without a configured endpoint deleted a user's own
 * `AZURE_OPENAI_BASE_URL` (measured: before=set, after=undefined), and with two profiles
 * profile B's sync wiped profile A's endpoint. Overwriting without remembering was just
 * as bad in the other direction: the user's original value never came back.
 */
const ENV_SAVED = new Map<string, string | undefined>()

/**
 * Write/clear the three AZURE_OPENAI_* keys on `process.env`.
 *
 * Both directions matter: pi reads the env at request time, so a CLEARED endpoint that
 * only skips the write leaves the previous endpoint (or deployment map) in place — the
 * next turn would still call the old resource. But only values this module owns may be
 * removed: the first time we touch a key we remember what was there, and clearing puts
 * that back (or unsets the key when it was ours to begin with).
 */
export function applyAzureRequestEnv(settings?: AzureEndpointSettings): void {
  const env = settings ? azureRequestEnv(settings) : {}
  for (const name of AZURE_REQUEST_ENV_NAMES) {
    const value = env[name]
    if (typeof value === 'string' && value.length > 0) {
      if (!ENV_SAVED.has(name)) ENV_SAVED.set(name, process.env[name])
      process.env[name] = value
    } else if (ENV_SAVED.has(name)) {
      const before = ENV_SAVED.get(name)
      ENV_SAVED.delete(name)
      if (before === undefined) delete process.env[name]
      else process.env[name] = before
    }
  }
}
