/**
 * customModels/store.ts — host-owned custom-model CRUD.
 *
 * Moved out of the `models` plugin pack (user decision 2026-10-27: the model page
 * is a host page, so the CRUD is host code). Two consequences shape this file:
 *
 *  - `settings.json` has ONE writer again. Everything here goes through
 *    `getMainSettings()` / `setMainSettings()`; no direct file reads/writes, so
 *    the pack's whole concurrent-full-file-writer repair dance is gone with it.
 *  - A stored row ALWAYS carries concrete `contextWindow` / `maxTokens`
 *    (DEFAULT_* fills the gap at upsert time). That is the precondition for
 *    deleting the two boot-time heal passes (`healMissingLimits` /
 *    `healOptimisticLimits`+`correctLimitsDown`): there is nothing left for them
 *    to fix. `effectiveLimits` still guards the READ path, because a row written
 *    by an older build may have been hand-edited or truncated.
 *
 * Detection (`/models` probe) is an explicit user/agent action only — never a
 * boot side effect, and it never writes a file.
 *
 * Limits of this design (deliberate, see the plan's §1.2): auto-detection is
 * best-effort; an endpoint that declares nothing leaves the defaults in place.
 */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { getMainSettings, setMainSettings, type CustomModelMeta } from '../../settings/store'
import {
  getCredentialStore,
  hasStoredApiKey,
  invalidateModelAuthRuntime,
  persistApiKey,
  syncCustomModelsToModelsJson,
  tryModelAuthDataRoot,
} from '../modelAuth'

// ── Result envelope (same shape as modelAuthIpc / the file/browser packs) ──

type Ok<T> = { ok: true; value: T }
type Err = { ok: false; message: string; code?: string }
export type Result<T> = Ok<T> | Err

const success = <T>(value: T): Ok<T> => ({ ok: true, value })
const failure = (message: string, code?: string): Err =>
  code === undefined ? { ok: false, message } : { ok: false, message, code }

/**
 * Blank model name carries a MACHINE code so the settings page can show
 * `settings.model.nameRequired` next to the Name field instead of toasting the
 * raw `name: Required` (QA-1027 L4). The message stays for the agent tools and
 * for old callers that only read `message`.
 */
export const E_NAME_REQUIRED = 'E_NAME_REQUIRED'
const nameRequired = (): Err => failure('name: Required', E_NAME_REQUIRED)
const errMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err))

// ── Limit policy ──

/** Under pi's implicit 128000 fallback on purpose: an under-declared row
 *  compacts early (safe) instead of overflowing the real context (not safe). */
export const DEFAULT_CONTEXT_WINDOW = 65536
/** pi's own implicit output cap (`maxTokens ?? 16384`), made explicit here. */
export const DEFAULT_MAX_TOKENS = 16384

/** Accepted range for a user-supplied / detected limit (the write boundary). */
export const LIMIT_RANGES = {
  contextWindow: { min: 4096, max: 1048576 },
  maxTokens: { min: 512, max: 262144 },
} as const

/** `/models` entry fields that carry a context window, in priority order. */
export const CONTEXT_WINDOW_FIELDS = [
  'context_length',
  'context_window',
  'max_context_length',
  'max_input_tokens',
] as const

/** `/models` entry fields that carry an output cap, in priority order. */
export const MAX_TOKENS_FIELDS = ['max_tokens', 'max_output_tokens'] as const

/** Effective limits for a row: the stored value, or the documented default. */
export function effectiveLimits(
  entry: Partial<Pick<CustomModelMeta, 'contextWindow' | 'maxTokens'>> | null | undefined,
): { contextWindow: number; maxTokens: number } {
  const e = entry && typeof entry === 'object' ? entry : {}
  const positive = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined
  return {
    contextWindow: positive(e.contextWindow) ?? DEFAULT_CONTEXT_WINDOW,
    maxTokens: positive(e.maxTokens) ?? DEFAULT_MAX_TOKENS,
  }
}

/** First in-range integer of `fields` on one `/models` entry (out of range = dropped). */
function firstLimit(
  entry: unknown,
  fields: readonly string[],
  range: { min: number; max: number },
): number | undefined {
  if (!entry || typeof entry !== 'object') return undefined
  const row = entry as Record<string, unknown>
  for (const field of fields) {
    const v = row[field]
    if (typeof v === 'number' && Number.isInteger(v) && v >= range.min && v <= range.max) return v
  }
  return undefined
}

/** Declared limits from one `/models` entry (absent field = key omitted). */
export function pickModelLimits(entry: unknown): { contextWindow?: number; maxTokens?: number } {
  const contextWindow = firstLimit(entry, CONTEXT_WINDOW_FIELDS, LIMIT_RANGES.contextWindow)
  const maxTokens = firstLimit(entry, MAX_TOKENS_FIELDS, LIMIT_RANGES.maxTokens)
  return {
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
  }
}

// ── Name prefix ──
//
// The composer's model picker shows `m.name` verbatim, so the stored name keeps
// the "Custom Models / " label prefix (old rows already have it); only the
// settings page strips it for display.

export const CUSTOM_NAME_PREFIX = 'Custom Models / '

export function stripCustomName(name: unknown): string {
  const s = typeof name === 'string' ? name : ''
  return s.startsWith(CUSTOM_NAME_PREFIX) ? s.slice(CUSTOM_NAME_PREFIX.length) : s
}

/** Stored form: exactly one prefix, whitespace-trimmed. */
function storedName(raw: string): string {
  return CUSTOM_NAME_PREFIX + stripCustomName(raw).trim()
}

/** Duplicate-comparison key (case-insensitive, prefix-blind). */
function nameKey(name: unknown): string {
  return stripCustomName(name).trim().toLowerCase()
}

// ── Header sanitisation ──
//
// A header the user pasted must never smuggle a credential into settings.json —
// keys belong in the sealed store, one per provider.

const SENSITIVE_HEADER_PATTERN = /(auth|token|key|secret|password|cookie|bearer)/i
const SENSITIVE_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'api-key',
  'x-api-key',
  'x-goog-api-key',
  'openai-api-key',
  'x-auth-token',
  'cookie',
  'set-cookie',
])

function isSensitiveHeader(name: string): boolean {
  const lower = String(name).toLowerCase().trim()
  return SENSITIVE_HEADER_NAMES.has(lower) || SENSITIVE_HEADER_PATTERN.test(lower)
}

export function sanitizeHeaders(headers: unknown): Record<string, string> | undefined {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
    if (typeof v !== 'string') continue
    if (isSensitiveHeader(k)) continue
    out[k] = v
  }
  return Object.keys(out).length > 0 ? out : undefined
}

// ── Validation boundary (fail-closed, runs before any write) ──

const UpsertSchema = z.object({
  id: z.string().min(1).optional(),
  name: z.string(),
  baseUrl: z
    .string()
    .max(1024)
    .regex(/^https?:\/\//i, 'must be an http:// or https:// URL'),
  modelId: z.string().min(1).max(200),
  apiKey: z.string().max(8192).optional(),
  contextWindow: z
    .number()
    .int()
    .min(LIMIT_RANGES.contextWindow.min)
    .max(LIMIT_RANGES.contextWindow.max)
    .optional(),
  maxTokens: z
    .number()
    .int()
    .min(LIMIT_RANGES.maxTokens.min)
    .max(LIMIT_RANGES.maxTokens.max)
    .optional(),
  headers: z.record(z.string(), z.string()).optional(),
})

const RemoveSchema = z.object({ id: z.string().min(1) })

const SetEnabledSchema = z.object({ id: z.string().min(1), enabled: z.boolean() })

const SetKeySchema = z.object({ id: z.string().min(1), apiKey: z.string().min(1).max(8192) })

const DetectSchema = z.object({
  baseUrl: z
    .string()
    .max(1024)
    .regex(/^https?:\/\//i, 'must be an http:// or https:// URL')
    .optional(),
  modelId: z.string().max(200).optional(),
  apiKey: z.string().max(8192).optional(),
  id: z.string().min(1).optional(),
  timeoutMs: z.number().finite().optional(),
})

/** `baseUrl: Required` — the field name is what the caller has to fix. */
function issueMessage(error: z.ZodError): string {
  return error.issues
    .map((i) => `${i.path.length > 0 ? i.path.join('.') : '(root)'}: ${i.message}`)
    .join('; ')
}

// ── Rows ──

export type CustomModelRow = {
  id: string
  name: string
  baseUrl: string
  modelId: string
  hasKey: boolean
  /** `false` = 关闭：不出现在模型下拉里，配置保留。缺失 = 启用。 */
  enabled: boolean
  createdAt?: string
  updatedAt?: string
  contextWindow: number
  maxTokens: number
}

function listMetas(): CustomModelMeta[] {
  try {
    return getMainSettings().customModels ?? []
  } catch {
    // settings root not initialised (headless import) — no rows, never throw.
    return []
  }
}

function toRow(meta: CustomModelMeta): CustomModelRow {
  const limits = effectiveLimits(meta)
  return {
    id: meta.id,
    name: meta.name,
    baseUrl: meta.baseUrl,
    modelId: meta.modelId,
    hasKey: hasStoredApiKey(meta.id),
    enabled: meta.enabled !== false,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    contextWindow: limits.contextWindow,
    maxTokens: limits.maxTokens,
  }
}

/** Every custom model, secret-free (`hasKey` only — a key value never leaves main). */
export function listRows(): CustomModelRow[] {
  return listMetas().map(toRow)
}

// ── Post-write refresh ──

/**
 * After a successful write: drop the cached model-auth runtime (it snapshotted
 * models.json) and tell the renderer to refetch its model list. Both halves are
 * best-effort — a UI refresh must never fail a write the user already made.
 */
async function refreshModelStore(): Promise<void> {
  try {
    invalidateModelAuthRuntime()
  } catch {
    /* no runtime yet */
  }
  try {
    // Mirror custom_* into agent/models.json so a fresh pi runtime resolves them.
    syncCustomModelsToModelsJson()
  } catch {
    /* fail-open: in-process registerProvider still serves the run */
  }
  try {
    const { notifyProvidersChanged } = await import('../modelAuthIpc')
    notifyProvidersChanged()
  } catch {
    /* no window / no electron (selfcheck) — nothing to refresh */
  }
}

// ── CRUD ──

/** Create (no `id`) or update (existing `id`) one row. */
export async function upsertCustomModel(raw: unknown): Promise<Result<{ model: CustomModelRow }>> {
  const parsed = UpsertSchema.safeParse(raw)
  if (!parsed.success) {
    // `name: ''` fails the schema before the blank check below; same code either way.
    if (parsed.error.issues.some((i) => i.path[0] === 'name')) return nameRequired()
    return failure(issueMessage(parsed.error))
  }

  const input = parsed.data
  const name = storedName(input.name)
  if (!stripCustomName(name).trim()) return nameRequired()

  const metas = listMetas()
  if (metas.some((m) => m.id !== input.id && nameKey(m.name) === nameKey(name))) {
    return failure('Custom model name already exists')
  }
  const index = input.id ? metas.findIndex((m) => m.id === input.id) : -1
  if (input.id && index === -1) return failure(`Custom model ${input.id} not found`)

  const id = input.id ?? `custom_${randomUUID()}`
  // Row lands with CONCRETE limits — this is what makes the deleted boot-time
  // heal passes unnecessary (plan §1.2).
  const limits = {
    contextWindow: input.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
    maxTokens: input.maxTokens ?? DEFAULT_MAX_TOKENS,
  }

  // Credential FIRST: a key that cannot be sealed must never leave a keyless row
  // behind (that row is exactly what makes the next run say "not configured").
  if (input.apiKey) {
    try {
      await persistApiKey(id, input.apiKey)
    } catch (err) {
      return failure(`Failed to persist API key: ${errMessage(err)}`)
    }
  }

  const now = new Date().toISOString()
  const headers = sanitizeHeaders(input.headers)
  const entry: CustomModelMeta =
    index === -1
      ? { id, name, baseUrl: input.baseUrl, modelId: input.modelId, headers, createdAt: now, updatedAt: now, ...limits }
      : {
          ...metas[index],
          name,
          baseUrl: input.baseUrl,
          modelId: input.modelId,
          headers,
          updatedAt: now,
          ...limits,
        }
  const next = index === -1 ? [...metas, entry] : metas.map((m, i) => (i === index ? entry : m))

  try {
    setMainSettings({ customModels: next })
  } catch (err) {
    return failure(`Failed to persist custom model: ${errMessage(err)}`)
  }
  await refreshModelStore()
  return success({ model: toRow(entry) })
}

/** Delete one row by exact id (and reset the default-model pointer when it was current). */
export async function removeCustomModel(raw: unknown): Promise<Result<{ id: string }>> {
  const parsed = RemoveSchema.safeParse(raw)
  if (!parsed.success) return failure(issueMessage(parsed.error))

  const { id } = parsed.data
  const metas = listMetas()
  if (!metas.some((m) => m.id === id)) return failure(`Custom model ${id} not found`)

  let clearPointer = false
  let clearLastModel = false
  try {
    const current = getMainSettings()
    clearPointer = current.llmProvider === id
    clearLastModel = current.lastModel?.providerId === id
  } catch {
    /* settings root not initialised — nothing to point at */
  }

  try {
    // One write: the row disappears and any dangling pointers are cleared together.
    setMainSettings({
      customModels: metas.filter((m) => m.id !== id),
      ...(clearPointer ? { llmProvider: undefined, llmModel: undefined } : {}),
      ...(clearLastModel ? { lastModel: null } : {}),
    })
  } catch (err) {
    return failure(`Failed to remove custom model: ${errMessage(err)}`)
  }
  try {
    const root = tryModelAuthDataRoot()
    if (root) await getCredentialStore(root).delete(id)
  } catch {
    /* best-effort: an unreadable credential store must not fail the model delete */
  }
  await refreshModelStore()
  return success({ id })
}

/**
 * Flip a row's `enabled` flag. Everything else — key, limits, name, endpoints —
 * stays as it was: off means "do not offer this model", not "delete it".
 */
export async function setCustomModelEnabled(raw: unknown): Promise<Result<{ id: string; enabled: boolean }>> {
  const parsed = SetEnabledSchema.safeParse(raw)
  if (!parsed.success) return failure(issueMessage(parsed.error))

  const { id, enabled } = parsed.data
  const metas = listMetas()
  const index = metas.findIndex((m) => m.id === id)
  if (index === -1) return failure(`Custom model ${id} not found`)

  const next = metas.map((m, i) => (i === index ? { ...m, enabled, updatedAt: new Date().toISOString() } : m))
  try {
    setMainSettings({ customModels: next })
  } catch (err) {
    return failure(`Failed to update custom model: ${errMessage(err)}`)
  }
  await refreshModelStore()
  return success({ id, enabled })
}

/** Replace the sealed credential of an existing row. */
export async function setCustomModelKey(raw: unknown): Promise<Result<{ id: string }>> {
  const parsed = SetKeySchema.safeParse(raw)
  if (!parsed.success) return failure(issueMessage(parsed.error))

  const { id, apiKey } = parsed.data
  if (!listMetas().some((m) => m.id === id)) return failure(`Custom model ${id} not found`)
  try {
    await persistApiKey(id, apiKey)
  } catch (err) {
    return failure(`Failed to persist API key: ${errMessage(err)}`)
  }
  await refreshModelStore()
  return success({ id })
}

// ── Limit detection (read-only, never writes) ──

export const DETECT_TIMEOUT_DEFAULT_MS = 6000
export const DETECT_TIMEOUT_MAX_MS = 20000

/** Probe credential: the one just typed, else the row's sealed key (never stored). */
function probeKey(a: { apiKey?: string; id?: string }): string {
  const typed = typeof a.apiKey === 'string' ? a.apiKey.trim() : ''
  if (typed) return typed
  if (!a.id) return ''
  try {
    const root = tryModelAuthDataRoot()
    if (!root) return ''
    return getCredentialStore(root).resolveApiKey(a.id) ?? ''
  } catch {
    return ''
  }
}

/** Exact id/name match (case-insensitive); a single-entry list is unambiguous. */
function selectModelEntry(list: unknown[], modelId: string): unknown | undefined {
  const want = modelId.trim().toLowerCase()
  if (want) {
    const hit = list.find((m) => {
      if (!m || typeof m !== 'object') return false
      const row = m as Record<string, unknown>
      return (
        String(row['id'] ?? '').toLowerCase() === want ||
        String(row['name'] ?? '').toLowerCase() === want
      )
    })
    if (hit) return hit
  }
  return list.length === 1 ? list[0] : undefined
}

/**
 * Best-effort `GET {baseUrl}/models` lookup of the provider's OWN declared limits.
 * Envelope only; failures are `{ok:false,message}` and nothing on disk changes.
 */
export async function detectModelLimits(
  raw: unknown,
): Promise<Result<{ contextWindow?: number; maxTokens?: number }>> {
  const parsed = DetectSchema.safeParse(raw)
  if (!parsed.success) return failure(issueMessage(parsed.error))

  const a = parsed.data
  const stored = a.id ? listMetas().find((m) => m.id === a.id) : undefined
  const baseUrl = (a.baseUrl ?? stored?.baseUrl ?? '').trim()
  if (!/^https?:\/\//i.test(baseUrl)) return failure('baseUrl must be an http:// or https:// URL')
  const modelId = (a.modelId ?? stored?.modelId ?? '').trim()
  const apiKey = probeKey(a)
  const budget = Math.min(
    Math.max(Math.round(a.timeoutMs ?? DETECT_TIMEOUT_DEFAULT_MS), 500),
    DETECT_TIMEOUT_MAX_MS,
  )

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), budget)
  let resp: Response
  try {
    resp = await fetch(`${baseUrl.replace(/\/+$/, '')}/models`, {
      method: 'GET',
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
      signal: controller.signal,
    })
  } catch (err) {
    return failure(`model list request failed: ${errMessage(err)}`)
  } finally {
    clearTimeout(timer)
  }
  if (!resp.ok) return failure(`model list request failed (HTTP ${resp.status})`)

  let json: unknown
  try {
    json = await resp.json()
  } catch {
    return failure('model list response is not JSON')
  }
  const body = json && typeof json === 'object' ? (json as Record<string, unknown>) : {}
  const list = Array.isArray(body['data'])
    ? (body['data'] as unknown[])
    : Array.isArray(body['models'])
      ? (body['models'] as unknown[])
      : undefined
  if (!list) return failure('model list response has no data[] / models[] array')

  const entry = selectModelEntry(list, modelId)
  if (!entry) {
    return failure(
      modelId
        ? `model '${modelId}' not found in the provider list`
        : 'the provider lists several models; pass a model id',
    )
  }
  const picked = pickModelLimits(entry)
  if (picked.contextWindow === undefined && picked.maxTokens === undefined) {
    return failure('The endpoint returned no context/output limits')
  }
  return success(picked)
}
