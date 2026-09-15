import { join } from 'path'
import { readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync, renameSync } from 'fs'
import { z } from 'zod'
import { PermissionConfigSchema } from '@fatiao/shared'
import type { PermissionConfig } from '@fatiao/shared'

// ── Schema ──

/** Custom model meta — secret-free. apiKey lives in ModelRuntime auth store, never here. */
const CustomModelMetaSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  baseUrl: z.string().refine((v) => /^https?:\/\//.test(v), { message: 'baseUrl must be an http:// or https:// URL' }),
  modelId: z.string().min(1),
  headers: z.record(z.string(), z.string()).optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  contextWindow: z.number().int().positive().optional(),
  maxTokens: z.number().int().positive().optional(),
})

export type CustomModelMeta = z.infer<typeof CustomModelMetaSchema>

const MainSettingsSchema = z.object({
  version: z.number().default(2),
  agentSandbox: z.boolean().default(false),
  agentSelfImprove: z.boolean().default(true),
  /** Sandbox network egress: 'locked' = allowlist via main-side proxy; 'open' = unrestricted. */
  sandboxNetwork: z.enum(['locked', 'open']).default('locked'),
  // Deck -> PDF: inline the deck's webfonts (@import Google Fonts) before printing. Bounded (20s) and
  // cached, but it is the one export step that touches the network, hence the switch.
  pdfEmbedWebfonts: z.boolean().default(true),
  /** Worker fs write-path jail: true = writes outside sandbox roots throw E_ACCESS_DENIED. */
  sandboxHardening: z.boolean().default(true),
  /** Default per-session permission config (v2). */
  defaultPermission: PermissionConfigSchema.default({ approval: 'ask' }),
  llmProvider: z.string().optional(),
  llmModel: z.string().optional(),
  /** Last model used by an agent:run — carried into runs without explicit modelOverride. */
  lastModel: z
    .object({ providerId: z.string().min(1), modelId: z.string().min(1) })
    .nullable()
    .default(null),
  customModels: z.array(CustomModelMetaSchema).default([]),
})

export type MainSettings = z.infer<typeof MainSettingsSchema>

// ── Default ──

const DEFAULT_PERMISSION: PermissionConfig = Object.freeze({ approval: 'ask' })

const DEFAULT_SETTINGS: MainSettings = Object.freeze({ version: 2, agentSandbox: false, agentSelfImprove: true, sandboxNetwork: 'locked', sandboxHardening: true, pdfEmbedWebfonts: true, defaultPermission: DEFAULT_PERMISSION, customModels: [], lastModel: null })

// ── Internal state ──

let dataRoot: string | null = null
let cache: MainSettings | null = null

// ── Lifecycle ──

export function setSettingsDataRoot(root: string): void {
  dataRoot = root
  cache = null // invalidate on re-init
}

export function getDataRoot(): string | null {
  return dataRoot
}

// ── Helpers ──

function ensureDataRoot(): string {
  if (!dataRoot) throw new Error('Settings dataRoot not initialized')
  return dataRoot
}

function filePath(): string {
  return join(ensureDataRoot(), 'settings.json')
}

function loadFromDisk(): MainSettings {
  const fp = filePath()
  try {
    if (!existsSync(fp)) return DEFAULT_SETTINGS
    const raw = readFileSync(fp, 'utf-8')
    const json = JSON.parse(raw)
    // v1 → v2 additive migration: pre-v2/versionless files get version 2 so the schema
    // fills defaultPermission. Unknown future keys are dropped by zod (N-1 safe).
    const legacy = json == null || json.version == null || json.version < 2
    const migrated = legacy ? { ...(json ?? {}), version: 2 } : json

    // v2 → v3 permission migration: three-tier PermissionConfig (sandbox + approval)
    // collapses to two-tier (approval only). Drop the sandbox key in-memory only
    // (no saveToDisk side effect — idempotent, re-runs until the next save writes
    // the cleaned shape).
    const dp = migrated?.defaultPermission
    if (dp && typeof dp === 'object' && !Array.isArray(dp) && 'sandbox' in dp) {
      delete dp.sandbox
    }

    return MainSettingsSchema.parse(migrated) as MainSettings
  } catch {
    // Preserve the corrupt/unsupported file so a later setMainSettings save
    // never silently overwrites user data with the default fallback.
    try {
      const fp = filePath()
      if (existsSync(fp)) copyFileSync(fp, `${fp}.bak`)
    } catch { /* best-effort backup */ }
    return DEFAULT_SETTINGS
  }
}

/** crash-atomic: tmp + renameSync (same dir, pid suffix) */
function atomicWriteFileSync(target: string, data: string): void {
  const tmp = `${target}.tmp-${process.pid}`
  writeFileSync(tmp, data, 'utf-8')
  renameSync(tmp, target)
}

function saveToDisk(settings: MainSettings): void {
  const root = ensureDataRoot()
  if (!existsSync(root)) mkdirSync(root, { recursive: true })
  atomicWriteFileSync(filePath(), JSON.stringify(settings, null, 2))
}

// ── Public API ──

export function getMainSettings(): MainSettings {
  if (!cache) cache = loadFromDisk()
  return cache
}

export function setMainSettings(partial: {
  agentSandbox?: boolean
  sandboxNetwork?: 'locked' | 'open'
  pdfEmbedWebfonts?: boolean
  sandboxHardening?: boolean
  defaultPermission?: PermissionConfig
  llmProvider?: string
  llmModel?: string
  lastModel?: { providerId: string; modelId: string } | null
  customModels?: CustomModelMeta[]
}): MainSettings {
  const current = getMainSettings()
  // Zod strips unknown keys on load; spreading a partial update is enough.
  const merged: MainSettings = { ...current, ...partial }
  saveToDisk(merged)
  cache = merged
  return merged
}
