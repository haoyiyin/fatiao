import { join } from 'path'
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs'
import { z } from 'zod'

// ── Schema ──

const MainSettingsSchema = z.object({
  version: z.number().default(1),
  agentSandbox: z.boolean().default(false),
  agentMemory: z.boolean().default(true),
  // default dry — safer until user explicitly chooses real desktop input
  workflowRunMode: z.enum(['dry', 'real']).default('dry'),
  llmProvider: z.string().optional(),
  llmModel: z.string().optional(),
})

export type MainSettings = z.infer<typeof MainSettingsSchema>

// ── Default ──

const DEFAULT_SETTINGS: MainSettings = Object.freeze({ version: 1, agentSandbox: false, agentMemory: true, workflowRunMode: 'dry' })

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

export function setMainSettings(partial: { agentSandbox?: boolean; agentMemory?: boolean; workflowRunMode?: 'dry' | 'real'; llmProvider?: string; llmModel?: string }): MainSettings {
  const current = getMainSettings()
  const merged: MainSettings = { ...current, ...partial }
  saveToDisk(merged)
  cache = merged
  return merged
}
