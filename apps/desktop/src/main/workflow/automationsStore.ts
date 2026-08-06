import { join, basename } from 'path'
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync } from 'fs'
import { assertSafeWorkflowId, getWorkflow } from './store'
import type { WorkflowDocument as WorkflowDocumentType } from './schema'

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
  workflowSnapshotPath?: string | null
  sourceSessionId?: string | null
}

export type AutomationSchedule =
  | { kind: 'interval'; intervalMs: number }
  | { kind: 'daily'; dailyAt: string; timeZone?: string } // HH:mm, optional IANA
  | { kind: 'once'; at: string; timeZone?: string } // ISO-8601 instant or YYYY-MM-DDTHH:mm wall clock
  | { kind: 'weekly'; days: number[]; at: string; timeZone?: string } // days: 0=Sun..6=Sat, HH:mm

export interface AutomationsStore {
  version: 1
  items: Automation[]
}

// ── State ──

let dataRoot: string | null = null

export function setAutomationsDataRoot(root: string): void {
  dataRoot = root
}

export function getAutomationsDataRoot(): string {
  return ensureDataRoot()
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
      // Upsert enable seed: if enabled with null lastRunAt, seed now
      // so interval waits full intervalMs before first fire (not instant)
      if (store.items[idx].enabled && store.items[idx].lastRunAt == null) {
        store.items[idx].lastRunAt = now
      }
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
    lastRunAt: partial.lastRunAt ?? (partial.enabled ? now : null),
    lastStatus: partial.lastStatus ?? null,
    notes: partial.notes,
    createdAt: partial.createdAt ?? now,
    updatedAt: now,
  }
  store.items.push(item)
  saveStore(store)
  return item
}

/** List automations that reference a specific workflow. */
export function listAutomationsByWorkflowId(workflowId: string): Automation[] {
  return listAutomations().filter((a) => a.workflowId === workflowId)
}

/** Remove all automations that reference a specific workflow.
 *  Returns the number of automations removed. */
export function removeAutomationsForWorkflow(workflowId: string): number {
  const matches = listAutomationsByWorkflowId(workflowId)
  let count = 0
  for (const auto of matches) {
    if (removeAutomation(auto.id)) count++
  }
  return count
}

export function removeAutomation(id: string): boolean {
  const safe = assertSafeAutoId(id)
  const store = loadStore()
  const len = store.items.length
  store.items = store.items.filter((a) => a.id !== safe)
  if (store.items.length === len) return false
  saveStore(store)

  // Remove snapshot directory (id already path-safe)
  try {
    const root = ensureDataRoot()
    const dir = join(root, 'automations', safe)
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
  } catch {
    // ignore fs errors during cleanup
  }

  return true
}

export function setAutomationEnabled(id: string, enabled: boolean): Automation | null {
  const store = loadStore()
  const idx = store.items.findIndex((a) => a.id === id)
  if (idx < 0) return null
  const now = Date.now()
  const item = { ...store.items[idx], enabled, updatedAt: now }
  // SCH-INTERVAL: seed lastRunAt on enable so first fire waits intervalMs, not instant
  if (enabled && item.lastRunAt == null) {
    item.lastRunAt = now
  }
  store.items[idx] = item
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

// ── Workflow snapshot ──

/** Copy the current workflow JSON into automations/<autoId>/workflow.json
 *  so the scheduler can load it even if the original session is deleted. */
export function snapshotWorkflowForAutomation(autoId: string, workflowId: string): boolean {
  assertSafeAutoId(autoId)
  assertSafeWorkflowId(workflowId)

  const doc = getWorkflow(workflowId)
  if (!doc) return false

  const root = ensureDataRoot()
  const dir = join(root, 'automations', autoId)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })

  writeFileSync(join(dir, 'workflow.json'), JSON.stringify(doc, null, 2), 'utf-8')

  // Update automation metadata
  const store = loadStore()
  const idx = store.items.findIndex((a) => a.id === autoId)
  if (idx >= 0) {
    store.items[idx].workflowSnapshotPath = `automations/${autoId}/workflow.json`
    store.items[idx].sourceSessionId = doc.sessionId ?? null
    store.items[idx].updatedAt = Date.now()
    saveStore(store)
  }

  return true
}

/** Canonical snapshot file: dataRoot/automations/<safeId>/workflow.json. Null if id unsafe. */
export function resolveAutomationSnapshotFile(autoId: string): string | null {
  try {
    const safe = assertSafeAutoId(autoId)
    return join(ensureDataRoot(), 'automations', safe, 'workflow.json')
  } catch {
    return null
  }
}

/** 7b: refresh snapshots for every enabled automation that references workflowId. */
export function refreshSnapshotsForWorkflow(workflowId: string): void {
  if (!workflowId) return
  assertSafeWorkflowId(workflowId)

  const doc = getWorkflow(workflowId)
  if (!doc) return

  const store = loadStore()
  let changed = false

  for (const auto of store.items) {
    if (!auto.enabled || auto.workflowId !== workflowId) continue

    let safe: string
    try {
      safe = assertSafeAutoId(auto.id)
    } catch {
      continue
    }

    const fp = resolveAutomationSnapshotFile(safe)
    if (!fp) continue
    const dir = join(ensureDataRoot(), 'automations', safe)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    writeFileSync(fp, JSON.stringify(doc, null, 2), 'utf-8')
    auto.workflowSnapshotPath = `automations/${safe}/workflow.json`
    auto.sourceSessionId = doc.sessionId ?? null
    auto.updatedAt = Date.now()
    changed = true
  }

  if (changed) saveStore(store)
}
