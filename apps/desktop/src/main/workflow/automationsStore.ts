import { join, basename } from 'path'
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs'
import { assertSafeWorkflowId } from './store'

function assertSafeAutoId(id: string): string {
  if (typeof id !== 'string' || !id || id.length > 128) throw new Error('Invalid automation id')
  if (id !== basename(id) || /[\\/]/.test(id) || id.includes('..')) throw new Error('Invalid automation id')
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id)) throw new Error('Invalid automation id')
  return id
}

// ── Types ──

export interface Automation {
  id: string
  name: string
  workflowId: string
  enabled: boolean
  schedule: AutomationSchedule
  maxRuns?: number | null
  runCount: number
  lastRunAt?: number | null
  lastStatus?: 'ok' | 'fail' | 'cancelled' | null
  notes?: string
  createdAt: number
  updatedAt: number
}

export type AutomationSchedule =
  | { kind: 'interval'; intervalMs: number }
  | { kind: 'daily'; dailyAt: string }

export interface AutomationsStore {
  version: 1
  items: Automation[]
}

// ── State ──

let dataRoot: string | null = null

export function setAutomationsDataRoot(root: string): void {
  dataRoot = root
}

function ensureDataRoot(): string {
  if (!dataRoot) throw new Error('Automations dataRoot not initialized')
  return dataRoot
}

function filePath(): string {
  return join(ensureDataRoot(), 'automations.json')
}

// ── Persistence ──

function loadStore(): AutomationsStore {
  const fp = filePath()
  try {
    if (!existsSync(fp)) return { version: 1, items: [] }
    const raw = readFileSync(fp, 'utf-8')
    const json = JSON.parse(raw)
    if (json?.version !== 1 || !Array.isArray(json?.items)) return { version: 1, items: [] }
    return { version: 1, items: json.items }
  } catch {
    return { version: 1, items: [] }
  }
}

function saveStore(store: AutomationsStore): void {
  const root = ensureDataRoot()
  if (!existsSync(root)) mkdirSync(root, { recursive: true })
  writeFileSync(filePath(), JSON.stringify(store, null, 2), 'utf-8')
}

// ── ID gen ──

let counter = 0
function genId(): string {
  counter++
  const rnd = Math.floor(Math.random() * 0x100000000)
    .toString(16)
    .padStart(8, '0')
  return `auto_${Date.now().toString(36)}_${rnd}_${counter}`
}

// ── Public API ──

export function listAutomations(): Automation[] {
  return loadStore().items
}

export function getAutomation(id: string): Automation | undefined {
  return loadStore().items.find((a) => a.id === id)
}

export function upsertAutomation(partial: Partial<Automation> & { id?: string }): Automation {
  const store = loadStore()
  const now = Date.now()

  if (partial.id) {
    assertSafeAutoId(partial.id)
    if (partial.workflowId) assertSafeWorkflowId(partial.workflowId)
    const idx = store.items.findIndex((a) => a.id === partial.id)
    if (idx >= 0) {
      store.items[idx] = { ...store.items[idx], ...partial, updatedAt: now }
      saveStore(store)
      return store.items[idx]
    }
    // id given but not found — create with that id
  }

  const id = assertSafeAutoId(partial.id ?? genId())
  const wfId = partial.workflowId ?? ''
  if (wfId) assertSafeWorkflowId(wfId)
  const item: Automation = {
    id,
    name: partial.name ?? 'Untitled',
    workflowId: wfId,
    enabled: partial.enabled ?? false,
    schedule: partial.schedule ?? { kind: 'interval', intervalMs: 300_000 },
    maxRuns: partial.maxRuns ?? null,
    runCount: partial.runCount ?? 0,
    lastRunAt: partial.lastRunAt ?? null,
    lastStatus: partial.lastStatus ?? null,
    notes: partial.notes,
    createdAt: partial.createdAt ?? now,
    updatedAt: now,
  }
  store.items.push(item)
  saveStore(store)
  return item
}

export function removeAutomation(id: string): boolean {
  const store = loadStore()
  const len = store.items.length
  store.items = store.items.filter((a) => a.id !== id)
  if (store.items.length === len) return false
  saveStore(store)
  return true
}

export function setAutomationEnabled(id: string, enabled: boolean): Automation | null {
  const store = loadStore()
  const idx = store.items.findIndex((a) => a.id === id)
  if (idx < 0) return null
  store.items[idx] = { ...store.items[idx], enabled, updatedAt: Date.now() }
  saveStore(store)
  return store.items[idx]
}

export function saveAutomation(automation: Automation): Automation {
  const store = loadStore()
  const idx = store.items.findIndex((a) => a.id === automation.id)
  if (idx >= 0) {
    store.items[idx] = automation
  } else {
    store.items.push(automation)
  }
  saveStore(store)
  return automation
}
