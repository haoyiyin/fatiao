import { join } from 'path'
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs'
import { z } from 'zod'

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
  promptTier: z.enum(['small', 'full']).optional(),
})

export type CustomModelMeta = z.infer<typeof CustomModelMetaSchema>

const MainSettingsSchema = z.object({
  version: z.number().default(1),
  agentSandbox: z.boolean().default(false),
  agentMemory: z.boolean().default(true),
  // default dry — safer until user explicitly chooses real desktop input
  workflowRunMode: z.enum(['dry', 'real']).default('dry'),
  /** Sandbox network egress: 'locked' = allowlist via main-side proxy; 'open' = unrestricted. */
  sandboxNetwork: z.enum(['locked', 'open']).default('locked'),
  /** Worker fs write-path jail: true = writes outside sandbox roots throw E_ACCESS_DENIED. */
  sandboxHardening: z.boolean().default(true),
  llmProvider: z.string().optional(),
  llmModel: z.string().optional(),
  customModels: z.array(CustomModelMetaSchema).default([]),
})

export type MainSettings = z.infer<typeof MainSettingsSchema>

// ── Default ──

const DEFAULT_SETTINGS: MainSettings = Object.freeze({ version: 1, agentSandbox: false, agentMemory: true, workflowRunMode: 'dry', sandboxNetwork: 'locked', sandboxHardening: true, customModels: [] })

// ── Internal state ──

let dataRoot: string | null = null
let cache: MainSettings | null = null

// ── Lifecycle ──

export function setSettingsDataRoot(root: string): void {
  dataRoot = root
  cache = null // invalidate on re-init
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
    return MainSettingsSchema.parse(json) as MainSettings
  } catch {
    return DEFAULT_SETTINGS
  }
}

function saveToDisk(settings: MainSettings): void {
  const root = ensureDataRoot()
  if (!existsSync(root)) mkdirSync(root, { recursive: true })
  // tiny JSON payload — direct write OK
  writeFileSync(filePath(), JSON.stringify(settings, null, 2), 'utf-8')
}

// ── Public API ──

export function getMainSettings(): MainSettings {
  if (!cache) cache = loadFromDisk()
  return cache
}

export function setMainSettings(partial: {
  agentSandbox?: boolean
  agentMemory?: boolean
  workflowRunMode?: 'dry' | 'real'
  sandboxNetwork?: 'locked' | 'open'
  sandboxHardening?: boolean
  llmProvider?: string
  llmModel?: string
  customModels?: CustomModelMeta[]
}): MainSettings {
  const current = getMainSettings()
  const merged: MainSettings = { ...current, ...partial }
  saveToDisk(merged)
  cache = merged
  return merged
}
