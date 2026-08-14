import { join, basename } from 'path'
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs'
import type { GateConfig } from '../agent/autonomousGate'

type PermissionConfig = {
  sandbox: 'read-only' | 'workspace-write' | 'danger-full-access'
  approval: 'ask' | 'never'
}

function assertSafeAutoId(id: string): string {
  if (typeof id !== 'string' || !id || id.length > 128) throw new Error('Invalid automation id')
  if (id !== basename(id) || /[\\/]/.test(id) || id.includes('..')) throw new Error('Invalid automation id')
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id)) throw new Error('Invalid automation id')
  return id
}

// ── Types ──

/** One fire attempt — each run gets its own agent session. */
export interface AutomationRun {
  sessionId: string
  at: number
  status: 'ok' | 'fail' | 'cancelled' | 'running'
  /** Truncated gate output when a gated run ended in gate_failed. */
  gateOutput?: string
}

const MAX_RUNS_HISTORY = 50

export function capRuns(runs: AutomationRun[]): AutomationRun[] {
  if (runs.length <= MAX_RUNS_HISTORY) return runs
  return runs.slice(runs.length - MAX_RUNS_HISTORY)
}

export interface Automation {
  id: string
  name: string
  /** Natural-language goal for agent:run */
  goal: string
  /** Optional skill slug from dataRoot/agent/skills */
  skillSlug?: string | null
  enabled: boolean
  schedule: AutomationSchedule
  maxRuns?: number | null
  runCount: number
  lastRunAt?: number | null
  lastStatus?: 'ok' | 'fail' | 'cancelled' | null
  notes?: string
  createdAt: number
  updatedAt: number
  /** Last fire session (not sticky reuse — each fire creates a new session) */
  sessionId?: string | null
  /** Per-fire history; newest at end; capped */
  runs?: AutomationRun[]
  /** Optional quality gate command run after each agent attempt. */
  gate?: GateConfig | null
  /** Unattended run permission (P9). Omit = legacy default (wsw + never). */
  permissionConfig?: PermissionConfig
}

export type AutomationSchedule =
  | { kind: 'interval'; intervalMs: number }
  | { kind: 'daily'; dailyAt: string; timeZone?: string }
  | { kind: 'once'; at: string; timeZone?: string }
  | { kind: 'weekly'; days: number[]; at: string; timeZone?: string }

export interface AutomationsStore {
  version: 2
  items: Automation[]
}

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

/** Interval only: seed lastRunAt on enable so first fire waits full intervalMs.
 *  once/daily/weekly must stay null until fire claim — else never due same day / forever. */
function shouldSeedLastRunOnEnable(schedule: AutomationSchedule): boolean {
  return schedule.kind === 'interval'
}

function normalizeSkillSlug(v: unknown): string | null {
  if (v == null) return null
  if (typeof v !== 'string') return null
  const s = v.trim()
  return s.length > 0 ? s : null
}

function clampInt(v: unknown, lo: number, hi: number): number | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v)) return undefined
  return Math.max(lo, Math.min(hi, Math.trunc(v)))
}

/** command non-empty string else drop gate; retries/timeout clamped ints. */
function normalizeGate(v: unknown): GateConfig | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const g = v as Record<string, unknown>
  const command = typeof g.command === 'string' ? g.command.trim() : ''
  if (!command) return null
  const maxRetries = clampInt(g.maxRetries, 0, 10)
  const timeoutMs = clampInt(g.timeoutMs, 1000, 3_600_000)
  const gate: GateConfig = { command }
  if (maxRetries !== undefined) gate.maxRetries = maxRetries
  if (timeoutMs !== undefined) gate.timeoutMs = timeoutMs
  return gate
}

/** Valid object passes through; forbidden {dfa,never} and non-objects drop to default. */
function normalizePermissionConfig(v: unknown): PermissionConfig | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined
  const p = v as Record<string, unknown>
  const sandbox = p.sandbox
  const approval = p.approval
  if (
    (sandbox === 'read-only' || sandbox === 'workspace-write' || sandbox === 'danger-full-access') &&
    (approval === 'ask' || approval === 'never')
  ) {
    if (sandbox === 'danger-full-access' && approval === 'never') return undefined
    return { sandbox, approval } as PermissionConfig
  }
  return undefined
}

/** Hard-block the one forbidden combo at write time. */
function assertSafePermissionConfig(pc: PermissionConfig | undefined): void {
  if (pc?.sandbox === 'danger-full-access' && pc.approval === 'never') {
    throw new Error('permissionConfig: danger-full-access + never is forbidden')
  }
}

function loadStore(): AutomationsStore {
  const fp = filePath()
  try {
    if (!existsSync(fp)) return { version: 2, items: [] }
    const raw = readFileSync(fp, 'utf-8')
    const json = JSON.parse(raw) as { version?: number; items?: unknown[] }
    if (!Array.isArray(json?.items)) return { version: 2, items: [] }

    const items: Automation[] = []
    let dropped = 0
    for (const rawItem of json.items) {
      if (!rawItem || typeof rawItem !== 'object') continue
      const it = rawItem as Record<string, unknown>
      const id = typeof it.id === 'string' ? it.id : ''
      if (!id) continue
      const goal =
        typeof it.goal === 'string'
          ? it.goal
          : typeof it.notes === 'string' && !it.workflowId
            ? it.notes
            : ''
      // Skip pure v1 workflow rows with no usable goal text
      if (!goal && typeof it.workflowId === 'string' && !it.skillSlug) {
        dropped++
        continue
      }
      const runCount = typeof it.runCount === 'number' ? it.runCount : 0
      const lastRunAt = (it.lastRunAt as number | null | undefined) ?? null
      const lastStatus = (it.lastStatus as Automation['lastStatus']) ?? null
      const sessionId = typeof it.sessionId === 'string' ? it.sessionId : null
      let runs: AutomationRun[] | undefined
      if (Array.isArray(it.runs)) {
        const parsed: AutomationRun[] = []
        for (const raw of it.runs) {
          if (!raw || typeof raw !== 'object') continue
          const r = raw as Record<string, unknown>
          const sid = typeof r.sessionId === 'string' ? r.sessionId : ''
          const at = typeof r.at === 'number' ? r.at : 0
          if (!sid || at <= 0) continue
          const status: AutomationRun['status'] =
            r.status === 'ok' || r.status === 'fail' || r.status === 'cancelled' || r.status === 'running'
              ? r.status
              : 'fail'
          const gateOutput = typeof r.gateOutput === 'string' ? r.gateOutput : undefined
          parsed.push(
            gateOutput !== undefined
              ? { sessionId: sid, at, status, gateOutput }
              : { sessionId: sid, at, status },
          )
        }
        runs = capRuns(parsed)
      } else if (runCount > 0 || lastRunAt) {
        // Backfill sticky-era single run so history still opens old session
        const sid = sessionId || `auto_sess_${id}`
        runs = [
          {
            sessionId: sid,
            at: lastRunAt ?? Date.now(),
            status: lastStatus === 'ok' || lastStatus === 'fail' || lastStatus === 'cancelled' ? lastStatus : 'ok',
          },
        ]
        dropped++ // force write-through so runs persist
      }
      items.push({
        id,
        name: typeof it.name === 'string' ? it.name : 'Untitled',
        goal,
        skillSlug: normalizeSkillSlug(it.skillSlug),
        enabled: Boolean(it.enabled),
        schedule: (it.schedule as AutomationSchedule) ?? { kind: 'interval', intervalMs: 300_000 },
        maxRuns: (it.maxRuns as number | null | undefined) ?? null,
        runCount,
        lastRunAt,
        lastStatus,
        notes: typeof it.notes === 'string' ? it.notes : undefined,
        createdAt: typeof it.createdAt === 'number' ? it.createdAt : Date.now(),
        updatedAt: typeof it.updatedAt === 'number' ? it.updatedAt : Date.now(),
        sessionId,
        runs,
        gate: normalizeGate(it.gate),
        permissionConfig: normalizePermissionConfig(it.permissionConfig),
      })
    }
    const store: AutomationsStore = { version: 2, items }
    // Write-through migrate when version bump, rows dropped, or runs backfilled
    if (json.version !== 2 || dropped > 0) {
      saveStore(store)
    }
    return store
  } catch {
    return { version: 2, items: [] }
  }
}

function saveStore(store: AutomationsStore): void {
  const root = ensureDataRoot()
  if (!existsSync(root)) mkdirSync(root, { recursive: true })
  writeFileSync(filePath(), JSON.stringify({ version: 2, items: store.items }, null, 2), 'utf-8')
}

let counter = 0
function genId(): string {
  counter++
  const rnd = Math.floor(Math.random() * 0x100000000)
    .toString(16)
    .padStart(8, '0')
  return `auto_${Date.now().toString(36)}_${rnd}_${counter}`
}

export function listAutomations(): Automation[] {
  return loadStore().items
}

export function getAutomation(id: string): Automation | undefined {
  return loadStore().items.find((a) => a.id === id)
}

/** Apply only explicitly provided fields onto a fresh disk row.
 *  Runtime fields (lastRunAt/runCount/lastStatus/sessionId) preserved unless caller sets them.
 *  Commit-time re-read must be used so concurrent patchAutomation claims are not clobbered. */
function onceAt(schedule: AutomationSchedule): string | null {
  return schedule.kind === 'once' ? schedule.at : null
}

function applyUserFields(prev: Automation, partial: Partial<Automation>, now: number): Automation {
  const merged: Automation = { ...prev, updatedAt: now }
  if (partial.name !== undefined) merged.name = partial.name
  if (partial.goal !== undefined) merged.goal = String(partial.goal)
  if (partial.skillSlug !== undefined) merged.skillSlug = normalizeSkillSlug(partial.skillSlug)
  if (partial.schedule !== undefined) merged.schedule = partial.schedule
  if (partial.maxRuns !== undefined) merged.maxRuns = partial.maxRuns
  if (partial.notes !== undefined) merged.notes = partial.notes
  if (partial.gate !== undefined) merged.gate = normalizeGate(partial.gate)
  if (partial.permissionConfig !== undefined) merged.permissionConfig = partial.permissionConfig
  if (partial.enabled !== undefined) merged.enabled = partial.enabled
  if (partial.createdAt !== undefined) merged.createdAt = partial.createdAt
  // Runtime / scheduler-owned — only if explicitly provided
  if (partial.lastRunAt !== undefined) merged.lastRunAt = partial.lastRunAt
  if (partial.runCount !== undefined) merged.runCount = partial.runCount
  if (partial.lastStatus !== undefined) merged.lastStatus = partial.lastStatus
  if (partial.sessionId !== undefined) merged.sessionId = partial.sessionId
  // runs is scheduler-owned; UI upsert must not clobber — only apply if explicitly provided
  if (partial.runs !== undefined) merged.runs = capRuns(partial.runs)

  // once isDue hard-stops when lastRunAt set — clear claim when becoming once or once.at changes
  if (partial.schedule !== undefined && merged.schedule.kind === 'once') {
    const kindChanged = prev.schedule.kind !== 'once'
    const atChanged = onceAt(prev.schedule) !== onceAt(merged.schedule)
    if (kindChanged || atChanged) {
      if (partial.lastRunAt === undefined) merged.lastRunAt = null
    }
  }
  return merged
}

export function upsertAutomation(
  partial: Partial<Automation> & { id?: string },
): Automation {
  const now = Date.now()

  assertSafePermissionConfig(partial.permissionConfig)

  if (partial.id) {
    assertSafeAutoId(partial.id)
    // Commit-time re-read (sync fs, no await) — pick up scheduler claim
    const store = loadStore()
    const idx = store.items.findIndex((a) => a.id === partial.id)
    if (idx >= 0) {
      const merged = applyUserFields(store.items[idx], partial, now)
      // Interval-only seed when becoming/staying enabled with null lastRunAt
      if (
        merged.enabled &&
        merged.lastRunAt == null &&
        shouldSeedLastRunOnEnable(merged.schedule)
      ) {
        merged.lastRunAt = now
      }
      store.items[idx] = merged
      saveStore(store)
      return store.items[idx]
    }
  }

  const store = loadStore()
  const id = assertSafeAutoId(partial.id ?? genId())
  const schedule = partial.schedule ?? { kind: 'interval', intervalMs: 300_000 }
  const enabled = partial.enabled ?? false
  let lastRunAt = partial.lastRunAt ?? null
  if (enabled && lastRunAt == null && shouldSeedLastRunOnEnable(schedule)) {
    lastRunAt = now
  }
  const item: Automation = {
    id,
    name: partial.name ?? 'Untitled',
    goal: partial.goal ?? '',
    skillSlug: normalizeSkillSlug(partial.skillSlug),
    enabled,
    schedule,
    maxRuns: partial.maxRuns ?? null,
    runCount: partial.runCount ?? 0,
    lastRunAt,
    lastStatus: partial.lastStatus ?? null,
    notes: partial.notes,
    createdAt: partial.createdAt ?? now,
    updatedAt: now,
    sessionId: partial.sessionId ?? null,
    runs: partial.runs ? capRuns(partial.runs) : [],
    gate: normalizeGate(partial.gate),
    permissionConfig: partial.permissionConfig,
  }
  store.items.push(item)
  saveStore(store)
  return item
}

export function removeAutomation(id: string): boolean {
  const safe = assertSafeAutoId(id)
  const store = loadStore()
  const len = store.items.length
  store.items = store.items.filter((a) => a.id !== safe)
  if (store.items.length === len) return false
  saveStore(store)
  return true
}

export function setAutomationEnabled(id: string, enabled: boolean): Automation | null {
  const store = loadStore()
  const idx = store.items.findIndex((a) => a.id === id)
  if (idx < 0) return null
  const now = Date.now()
  const item = { ...store.items[idx], enabled, updatedAt: now }
  if (enabled) {
    if (item.schedule.kind === 'once') {
      // Re-enable after fire: clear claim so once can due again
      item.lastRunAt = null
    } else if (item.lastRunAt == null && shouldSeedLastRunOnEnable(item.schedule)) {
      // Interval only — seed so first fire waits full intervalMs
      item.lastRunAt = now
    }
  }
  store.items[idx] = item
  saveStore(store)
  return store.items[idx]
}

/** Merge patch into current disk row (reload-by-id). Avoids clobbering concurrent UI upsert. */

/** Drop one fire session from runs history (disk + meta). Does not touch runCount (maxRuns gate). */
export function removeAutomationRun(autoId: string, sessionId: string): Automation | null {
  const safe = assertSafeAutoId(autoId)
  const auto = getAutomation(safe)
  if (!auto) return null
  const before = auto.runs ?? []
  if (!before.some((r) => r.sessionId === sessionId)) return null
  const runs = before.filter((r) => r.sessionId !== sessionId)
  const patch: Partial<Automation> = { runs: capRuns(runs) }
  if (auto.sessionId === sessionId) {
    const last = runs.length > 0 ? runs[runs.length - 1] : null
    patch.sessionId = last?.sessionId ?? null
    patch.lastRunAt = last?.at ?? null
    patch.lastStatus =
      last && last.status !== 'running'
        ? last.status
        : null
  }
  return patchAutomation(safe, patch)
}

export function patchAutomation(
  id: string,
  patch: Partial<Automation>,
): Automation | null {
  const store = loadStore()
  const idx = store.items.findIndex((a) => a.id === id)
  if (idx < 0) return null
  const now = Date.now()
  const nextRuns =
    patch.runs !== undefined
      ? capRuns(patch.runs)
      : store.items[idx].runs
  store.items[idx] = {
    ...store.items[idx],
    ...patch,
    skillSlug:
      patch.skillSlug !== undefined
        ? normalizeSkillSlug(patch.skillSlug)
        : store.items[idx].skillSlug,
    runs: nextRuns,
    updatedAt: now,
  }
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
