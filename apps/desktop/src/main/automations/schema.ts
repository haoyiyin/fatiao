// schema.ts — Plugin job rows for Automations v2 (C3 schedule capability).
//
// A plugin job is a scheduler row that fires a host-interpreted plugin tool on
// a schedule. The row shape is the single SoR; the scheduler tick validates the
// tool still exists in the pack (getPluginToolDef) and invokes it via
// invokePluginTool under a synthetic session. No electron. No extra deps.

import { join, basename } from 'path'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs'
import { isSafeSlug } from '../pluginsStore'
import { getAutomationsDataRoot, type AutomationSchedule } from './automationsStore'

// Plugin schedules must never fire faster than once a minute — a plugin tool is
// a side-effecting host call, so the floor is stricter than agent automations.
export const MIN_PLUGIN_INTERVAL_MS = 60_000

export type PluginJobStatus = 'ok' | 'fail' | 'skipped' | 'running'

export interface PluginJobRun {
  at: number
  status: PluginJobStatus
  /** Full plugin tool name (plugin.{slug}.{tool}) for traceability. */
  tool?: string
  message?: string
}

const MAX_PLUGIN_RUNS_HISTORY = 50

export function capPluginRuns(runs: PluginJobRun[]): PluginJobRun[] {
  if (runs.length <= MAX_PLUGIN_RUNS_HISTORY) return runs
  return runs.slice(runs.length - MAX_PLUGIN_RUNS_HISTORY)
}

export interface PluginJob {
  id: string
  kind: 'plugin'
  /** Enabled plugin slug (must be a safe slug). */
  pluginSlug: string
  /** Tool name within the plugin (safe slug); full name is plugin.{slug}.{tool}. */
  toolName: string
  /** Optional invocation args (plain object). */
  args?: Record<string, unknown>
  /** Reuses the agent AutomationSchedule shape. */
  schedule: AutomationSchedule
  enabled: boolean
  lastRunAt?: number | null
  lastStatus?: PluginJobStatus | null
  runs?: PluginJobRun[]
}

// ── Schedule validation (reuse AutomationSchedule union) ──

function isValidSchedule(s: unknown): s is AutomationSchedule {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return false
  const x = s as Record<string, unknown>
  switch (x.kind) {
    case 'interval':
      return typeof x.intervalMs === 'number' && x.intervalMs > 0
    case 'daily':
      return typeof x.dailyAt === 'string'
    case 'once':
      return typeof x.at === 'string'
    case 'weekly':
      return (
        Array.isArray(x.days) &&
        x.days.every((d) => typeof d === 'number') &&
        typeof x.at === 'string'
      )
    default:
      return false
  }
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/

function assertSafeJobId(id: string): string {
  if (typeof id !== 'string' || !id || id.length > 128) throw new Error('Invalid plugin job id')
  if (id !== basename(id) || /[\\/]/.test(id) || id.includes('..')) throw new Error('Invalid plugin job id')
  if (!SAFE_ID.test(id)) throw new Error('Invalid plugin job id')
  return id
}

/**
 * Strict validator for a plugin job row. Returns null for any malformed input:
 * non-plugin kind, unsafe pluginSlug/toolName, invalid schedule, non-object
 * args, or non-string id. The interval floor (≥60s) is enforced by clamping
 * up; stored intervalMs is always ≥ MIN_PLUGIN_INTERVAL_MS.
 */
export function validatePluginJob(raw: unknown): PluginJob | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (typeof r.id !== 'string' || !SAFE_ID.test(r.id) || r.id.length > 128) return null
  if (r.kind !== 'plugin') return null
  if (typeof r.pluginSlug !== 'string' || !isSafeSlug(r.pluginSlug)) return null
  if (typeof r.toolName !== 'string' || !isSafeSlug(r.toolName)) return null
  if (!isValidSchedule(r.schedule)) return null

  let schedule = r.schedule
  if (schedule.kind === 'interval') {
    schedule = { ...schedule, intervalMs: Math.max(schedule.intervalMs, MIN_PLUGIN_INTERVAL_MS) }
  }

  let args: Record<string, unknown> | undefined
  if (r.args !== undefined) {
    if (!r.args || typeof r.args !== 'object' || Array.isArray(r.args)) return null
    args = r.args as Record<string, unknown>
  }

  const runs = Array.isArray(r.runs)
    ? capPluginRuns(
        (r.runs as unknown[])
          .filter((x): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x))
          .map((rr) => {
            const at = typeof rr.at === 'number' ? rr.at : 0
            const status: PluginJobStatus =
              rr.status === 'ok' || rr.status === 'fail' || rr.status === 'skipped' || rr.status === 'running'
                ? rr.status
                : 'fail'
            const out: PluginJobRun = { at, status }
            if (typeof rr.tool === 'string') out.tool = rr.tool
            if (typeof rr.message === 'string') out.message = rr.message
            return out
          })
          .filter((x) => x.at > 0),
      )
    : []

  return {
    id: r.id,
    kind: 'plugin',
    pluginSlug: r.pluginSlug,
    toolName: r.toolName,
    args,
    schedule,
    enabled: Boolean(r.enabled),
    lastRunAt: (r.lastRunAt as number | null | undefined) ?? null,
    lastStatus: (r.lastStatus as PluginJobStatus | null | undefined) ?? null,
    runs,
  }
}

// ── Store (pluginJobs.json beside automations.json) ──

let pluginDataRoot: string | null = null

export function setPluginJobsDataRoot(root: string): void {
  pluginDataRoot = root
}

/** Falls back to the automations data root so a single app init wires both. */
function ensurePluginDataRoot(): string {
  if (pluginDataRoot) return pluginDataRoot
  return getAutomationsDataRoot()
}

function pluginJobsFilePath(): string {
  return join(ensurePluginDataRoot(), 'pluginJobs.json')
}

export interface PluginJobsStore {
  version: 1
  items: PluginJob[]
}

function loadPluginJobs(): PluginJob[] {
  const fp = pluginJobsFilePath()
  try {
    if (!existsSync(fp)) return []
    const json = JSON.parse(readFileSync(fp, 'utf-8')) as { version?: number; items?: unknown[] }
    if (!Array.isArray(json?.items)) return []
    const items: PluginJob[] = []
    for (const raw of json.items) {
      const job = validatePluginJob(raw)
      if (job) items.push(job)
    }
    return items
  } catch {
    return []
  }
}

function savePluginJobs(items: PluginJob[]): void {
  const root = ensurePluginDataRoot()
  if (!existsSync(root)) mkdirSync(root, { recursive: true })
  writeFileSync(pluginJobsFilePath(), JSON.stringify({ version: 1, items }, null, 2), 'utf-8')
}

export function listPluginJobs(): PluginJob[] {
  return loadPluginJobs()
}

export function getPluginJob(id: string): PluginJob | undefined {
  return loadPluginJobs().find((j) => j.id === id)
}

let pjCounter = 0
function genPluginJobId(): string {
  pjCounter++
  const rnd = Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, '0')
  return `pj_${Date.now().toString(36)}_${rnd}_${pjCounter}`
}

export function upsertPluginJob(
  input: Partial<PluginJob> & { pluginSlug: string; toolName: string; schedule: AutomationSchedule; id?: string },
): PluginJob {
  const id = assertSafeJobId(input.id ?? genPluginJobId())
  const enabled = input.enabled ?? false
  // Interval-only: seed lastRunAt on enable so first fire waits a full
  // interval (don't fire immediately on enable). once/daily/weekly stay null.
  let lastRunAt = input.lastRunAt ?? null
  if (enabled && lastRunAt == null && input.schedule.kind === 'interval') {
    lastRunAt = Date.now()
  }
  const candidate: PluginJob = {
    id,
    kind: 'plugin',
    pluginSlug: input.pluginSlug,
    toolName: input.toolName,
    args: input.args,
    schedule: input.schedule,
    enabled,
    lastRunAt,
    lastStatus: input.lastStatus ?? null,
    runs: input.runs ?? [],
  }
  const job = validatePluginJob(candidate)
  if (!job) throw new Error('Invalid plugin job')
  const items = loadPluginJobs()
  const idx = items.findIndex((j) => j.id === id)
  if (idx >= 0) items[idx] = job
  else items.push(job)
  savePluginJobs(items)
  return job
}

export function patchPluginJob(id: string, patch: Partial<PluginJob>): PluginJob | null {
  const items = loadPluginJobs()
  const idx = items.findIndex((j) => j.id === id)
  if (idx < 0) return null
  const next: PluginJob = {
    ...items[idx],
    ...patch,
    kind: 'plugin',
    runs: patch.runs !== undefined ? capPluginRuns(patch.runs) : items[idx].runs,
  }
  // Interval-only seed when becoming/staying enabled with null lastRunAt.
  if (next.enabled && next.lastRunAt == null && next.schedule.kind === 'interval') {
    next.lastRunAt = Date.now()
  }
  items[idx] = next
  savePluginJobs(items)
  return next
}

/**
 * Append / finalize a plugin job run with trailing dedupe reuse:
 * - 'running' claim → new entry (one per fire).
 * - final (ok/fail/skipped) → updates the matching 'running' entry in place.
 * - If the newest two entries share a signature, the older duplicate is dropped
 *   (reuse the newest slot) so repeated identical outcomes don't flood history.
 */
export function recordPluginRun(jobId: string, run: PluginJobRun): PluginJob | null {
  const job = getPluginJob(jobId)
  if (!job) return null
  let runs = job.runs ?? []
  if (run.status === 'running') {
    runs = [...runs, run]
  } else {
    const i = runs.findIndex((r) => r.at === run.at && r.status === 'running')
    if (i >= 0) {
      runs = runs.map((r, idx) => (idx === i ? { ...r, status: run.status, message: run.message } : r))
    } else {
      runs = [...runs, run]
    }
  }
  const sig = (r: PluginJobRun) => `${r.status}|${r.tool ?? ''}|${r.message ?? ''}`
  if (runs.length >= 2 && sig(runs[runs.length - 1]) === sig(runs[runs.length - 2])) {
    runs = runs.slice(0, -1)
  }
  return patchPluginJob(jobId, { lastStatus: run.status, runs: capPluginRuns(runs) })
}

/** Crash/restart leaves claim rows status=running forever — flip to fail. */
export function healStalePluginRuns(): void {
  for (const job of listPluginJobs()) {
    if (!job.runs?.some((r) => r.status === 'running')) continue
    const runs = job.runs.map((r) => (r.status === 'running' ? { ...r, status: 'fail' as const } : r))
    patchPluginJob(job.id, { runs: capPluginRuns(runs), lastStatus: 'fail' })
  }
}
