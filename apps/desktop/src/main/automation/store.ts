// store.ts — host-owned job store for scheduled automations.
//
// Faithful TypeScript port of apps/desktop/resources/plugins/automation/backend.js
// (PART 1: job store, validation, bot ownership, UI-facing ops). Preserves the
// on-disk `<dataRoot>/pluginJobs.json` format `{ version: 1, items }` byte-for-byte,
// including legacy rows without `botId` (normalised to `default` on read).

import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { join, basename } from 'node:path'

// ── Module-scoped data root + host-call seam ────────────────────────────────

let _dataRoot: string | null = null
let _ownSlug = 'automation'
let _hostCall: ((name: string, args?: Record<string, unknown>) => Promise<unknown>) | null = null

export function setDataRoot(root: string | null): void {
  _dataRoot = root
}

export function getDataRoot(): string | null {
  return _dataRoot
}

export function ensureDataRoot(): string {
  if (!_dataRoot) throw new Error('Automations dataRoot not initialized')
  return _dataRoot
}

export function setOwnSlug(slug: string): void {
  _ownSlug = slug
}

export function ownSlug(): string {
  return _ownSlug
}

export function setHostCaller(fn: ((name: string, args?: Record<string, unknown>) => Promise<unknown>) | null): void {
  _hostCall = fn
}

export function hostCall(name: string, args?: Record<string, unknown>): Promise<unknown> {
  if (!_hostCall) throw new Error('[automation] host not configured; cannot call host service ' + name)
  return _hostCall(name, args)
}

// ── Shared schedule kernel (ported verbatim from schema.ts) ──

export const MIN_PLUGIN_INTERVAL_MS = 60_000

const MAX_PLUGIN_RUNS_HISTORY = 50

export type PluginJobStatus = 'ok' | 'fail' | 'skipped' | 'running'

export interface PluginJobRun {
  at: number
  status: PluginJobStatus
  tool?: string
  message?: string
  sessionId?: string
}

export interface PermissionMode {
  approvals: 'auto' | 'skip'
}

export type AutomationSchedule =
  | { kind: 'interval'; intervalMs: number; timeZone?: string }
  | { kind: 'daily'; dailyAt: string; timeZone?: string }
  | { kind: 'weekly'; days: number[]; at: string; timeZone?: string }
  | { kind: 'once'; at: string; timeZone?: string }

export interface PluginJobBase {
  id: string
  pluginSlug: string
  botId: string
  targetSession: 'main' | 'new'
  schedule: AutomationSchedule
  enabled: boolean
  lastRunAt: number | null
  lastStatus: string | null
  runs: PluginJobRun[]
}

export interface PluginJobPlugin extends PluginJobBase {
  kind: 'plugin'
  toolName: string
  args?: Record<string, unknown>
}

export interface PluginJobAgent extends PluginJobBase {
  kind: 'agent'
  name?: string
  nameKey?: string
  goal: string
  skillSlug: string | null
  modelOverride: { providerId: string; modelId: string } | null
  permissionMode: PermissionMode
}

export type PluginJob = PluginJobPlugin | PluginJobAgent
export type PluginJobInput = Record<string, unknown> & { schedule?: any }

function isValidPermissionMode(mode: unknown): mode is PermissionMode {
  return (
    !!mode &&
    typeof mode === 'object' &&
    !Array.isArray(mode) &&
    Object.keys(mode).length === 1 &&
    ((mode as any).approvals === 'auto' || (mode as any).approvals === 'skip')
  )
}

export function capPluginRuns(runs: PluginJobRun[]): PluginJobRun[] {
  if (runs.length <= MAX_PLUGIN_RUNS_HISTORY) return runs
  return runs.slice(runs.length - MAX_PLUGIN_RUNS_HISTORY)
}

function isValidSchedule(s: unknown): s is AutomationSchedule {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return false
  const x = s as any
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
        x.days.every((d: unknown) => typeof d === 'number') &&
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

// ── Bot ownership (#250) ──

export const DEFAULT_BOT_ID = 'default'
const BOT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
export const TARGET_SESSIONS = ['main', 'new']

export function normalizeBotId(raw: unknown): string {
  return typeof raw === 'string' && BOT_ID_RE.test(raw) ? raw : DEFAULT_BOT_ID
}

function normalizeTargetSession(raw: unknown): 'main' | 'new' {
  return raw === 'new' ? 'new' : 'main'
}

export function validatePluginJob(raw: unknown): PluginJob | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, any>

  if (typeof r.id !== 'string' || !SAFE_ID.test(r.id) || r.id.length > 128) return null
  const kind = r.kind
  if (kind !== 'plugin' && kind !== 'agent') return null
  if (typeof r.pluginSlug !== 'string' || !isSafeSlug(r.pluginSlug)) return null
  if (typeof r.enabled !== 'boolean') return null
  if (!isValidSchedule(r.schedule)) return null

  let schedule: AutomationSchedule = r.schedule
  if (schedule.kind === 'interval') {
    schedule = { ...schedule, intervalMs: Math.max(schedule.intervalMs, MIN_PLUGIN_INTERVAL_MS) }
  }

  const runs: PluginJobRun[] = Array.isArray(r.runs)
    ? capPluginRuns(
        (r.runs as unknown[])
          .filter((x) => !!x && typeof x === 'object' && !Array.isArray(x))
          .map((rr: any) => {
            const at = typeof rr.at === 'number' ? rr.at : 0
            const status: PluginJobStatus =
              rr.status === 'ok' || rr.status === 'fail' || rr.status === 'skipped' || rr.status === 'running'
                ? rr.status
                : 'fail'
            const out: PluginJobRun = { at, status }
            if (typeof rr.tool === 'string') out.tool = rr.tool
            if (typeof rr.message === 'string') out.message = rr.message
            if (typeof rr.sessionId === 'string') out.sessionId = rr.sessionId
            return out
          })
          .filter((x) => x.at > 0),
      )
    : []

  if (kind === 'plugin') {
    if (typeof r.toolName !== 'string' || !isSafeSlug(r.toolName)) return null
    let args: Record<string, unknown> | undefined
    if (r.args !== undefined) {
      if (!r.args || typeof r.args !== 'object' || Array.isArray(r.args)) return null
      args = r.args
    }
    return {
      id: r.id,
      kind: 'plugin',
      pluginSlug: r.pluginSlug,
      botId: normalizeBotId(r.botId),
      targetSession: normalizeTargetSession(r.targetSession),
      toolName: r.toolName,
      args,
      schedule,
      enabled: r.enabled,
      lastRunAt: r.lastRunAt ?? null,
      lastStatus: r.lastStatus ?? null,
      runs,
    }
  }

  // kind === 'agent'
  if (typeof r.goal !== 'string' || r.goal.length === 0 || r.goal.length > 8000) return null
  const permissionMode = r.permissionMode === undefined ? { approvals: 'skip' } : r.permissionMode
  if (!isValidPermissionMode(permissionMode)) return null
  if (r.toolName !== undefined || r.args !== undefined) return null
  if (
    r.skillSlug !== null &&
    r.skillSlug !== undefined &&
    (typeof r.skillSlug !== 'string' || !isSafeSlug(r.skillSlug))
  )
    return null
  let modelOverride: { providerId: string; modelId: string } | undefined
  if (r.modelOverride !== undefined && r.modelOverride !== null) {
    const m = r.modelOverride
    if (
      !m ||
      typeof m !== 'object' ||
      Array.isArray(m) ||
      typeof m.providerId !== 'string' ||
      typeof m.modelId !== 'string'
    )
      return null
    modelOverride = { providerId: m.providerId, modelId: m.modelId }
  }
  const name = typeof r.name === 'string' ? r.name : undefined
  const nameKey = typeof r.nameKey === 'string' && r.nameKey.length > 0 ? r.nameKey : undefined
  return {
    id: r.id,
    kind: 'agent',
    pluginSlug: r.pluginSlug,
    botId: normalizeBotId(r.botId),
    targetSession: normalizeTargetSession(r.targetSession),
    name,
    nameKey,
    goal: r.goal,
    skillSlug: r.skillSlug ?? null,
    modelOverride: modelOverride === undefined ? null : modelOverride,
    permissionMode: { approvals: permissionMode.approvals },
    schedule,
    enabled: r.enabled,
    lastRunAt: r.lastRunAt ?? null,
    lastStatus: r.lastStatus ?? null,
    runs,
  }
}

// ── Store (pluginJobs.json) ──

export function pluginJobsFilePath(): string {
  return join(ensureDataRoot(), 'pluginJobs.json')
}

/** Wipe plugin-job state (pluginJobs.json + legacy automations.json). */
export function clearPluginJobs(dataRoot: string): void {
  rmSync(join(dataRoot, 'pluginJobs.json'), { force: true })
  rmSync(join(dataRoot, 'automations.json'), { force: true })
}

function normalizeStoredPermissionMode(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  const r = raw as Record<string, unknown>
  if (r.permissionMode === undefined || isValidPermissionMode(r.permissionMode)) return raw
  return { ...r, permissionMode: { approvals: 'skip' } }
}

export function loadPluginJobs(): PluginJob[] {
  const fp = pluginJobsFilePath()
  try {
    if (!existsSync(fp)) return []
    const json = JSON.parse(readFileSync(fp, 'utf-8'))
    if (!Array.isArray(json?.items)) return []
    const items: PluginJob[] = []
    for (const raw of json.items) {
      const job = validatePluginJob(normalizeStoredPermissionMode(raw))
      if (job) items.push(job)
    }
    return items
  } catch {
    return []
  }
}

export function savePluginJobs(items: PluginJob[] | unknown[]): void {
  const root = ensureDataRoot()
  if (!existsSync(root)) mkdirSync(root, { recursive: true })
  writeFileSync(pluginJobsFilePath(), JSON.stringify({ version: 1, items }, null, 2), 'utf-8')
}

export function listPluginJobs(botId?: string): PluginJob[] {
  const dataRoot = ensureDataRoot()
  const only = typeof botId === 'string' && botId ? normalizeBotId(botId) : null
  return loadPluginJobs().filter(
    (j) => (only === null || j.botId === only) && getPluginEnabled(dataRoot, j.pluginSlug) !== false,
  )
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

export function upsertPluginJob(input: PluginJobInput): PluginJob {
  const id = assertSafeJobId((input.id as string | undefined) ?? genPluginJobId())
  const kind = input.kind ?? 'plugin'
  const enabled = (input.enabled as boolean | undefined) ?? false
  let lastRunAt = (input.lastRunAt as number | null | undefined) ?? null
  if (enabled && lastRunAt == null && input.schedule.kind === 'interval') {
    lastRunAt = Date.now()
  }

  let candidate: Record<string, unknown>
  if (kind === 'agent') {
    if (typeof input.goal !== 'string' || input.goal.length === 0) {
      throw new Error('agent job requires a non-empty goal')
    }
    const permissionMode = (input.permissionMode as unknown) ?? { approvals: 'skip' }
    if (!isValidPermissionMode(permissionMode)) {
      throw new Error('Invalid plugin job permission mode')
    }
    candidate = {
      id,
      kind: 'agent',
      pluginSlug: input.pluginSlug,
      botId: input.botId,
      targetSession: input.targetSession,
      name: typeof input.name === 'string' ? input.name : undefined,
      nameKey: typeof input.nameKey === 'string' && input.nameKey.length > 0 ? input.nameKey : undefined,
      goal: input.goal,
      skillSlug: input.skillSlug ?? null,
      modelOverride: input.modelOverride ?? null,
      permissionMode: { approvals: permissionMode.approvals },
      schedule: input.schedule,
      enabled,
      lastRunAt,
      lastStatus: input.lastStatus ?? null,
      runs: input.runs ?? [],
    }
  } else {
    if (typeof input.toolName !== 'string') {
      throw new Error('plugin job requires a toolName')
    }
    candidate = {
      id,
      kind: 'plugin',
      pluginSlug: input.pluginSlug,
      botId: input.botId,
      targetSession: input.targetSession,
      toolName: input.toolName,
      args: input.args,
      schedule: input.schedule,
      enabled,
      lastRunAt,
      lastStatus: input.lastStatus ?? null,
      runs: input.runs ?? [],
    }
  }
  if (input.schedule?.kind === 'once') {
    const at = input.schedule.at
    if (typeof at === 'string' && !Number.isNaN(Date.parse(at)) && Date.parse(at) <= Date.now()) {
      throw new Error(`once-at 必须是将来时间（收到 "${at}"，已经过去）。要立刻跑一次请用 action:"run"。`)
    }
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

export function patchPluginJob(id: string, patch: Record<string, unknown>): PluginJob | null {
  const items = loadPluginJobs()
  const idx = items.findIndex((j) => j.id === id)
  if (idx < 0) return null
  if (Object.prototype.hasOwnProperty.call(patch, 'permissionMode') && !isValidPermissionMode(patch.permissionMode)) {
    throw new Error('Invalid plugin job')
  }
  const next: any = {
    ...items[idx],
    ...patch,
    kind: items[idx].kind,
    runs: patch.runs !== undefined ? capPluginRuns(patch.runs as PluginJobRun[]) : items[idx].runs,
  }
  if (patch.enabled === true && next.enabled && next.schedule.kind === 'once') {
    next.lastRunAt = null
  } else if (next.enabled && next.lastRunAt == null && next.schedule.kind === 'interval') {
    next.lastRunAt = Date.now()
  }
  items[idx] = next as PluginJob
  savePluginJobs(items)
  return items[idx]
}

export function removePluginJob(id: string): boolean {
  const items = loadPluginJobs()
  const idx = items.findIndex((j) => j.id === id)
  if (idx < 0) return false
  items.splice(idx, 1)
  savePluginJobs(items)
  return true
}

export interface RemoveBotJobsResult {
  ok: boolean
  botId: string
  removed: number
  ids: string[]
  fatiaoCode?: string
  message?: string
}

// inFlight set lives in scheduler; store needs to clear claims on bot delete.
// Kept behind an injectable hook to avoid a circular import.
let _releaseClaims: ((ids: string[]) => void) | null = null
export function setClaimReleaser(fn: (ids: string[]) => void): void {
  _releaseClaims = fn
}

export function removeBotJobs(args: { botId?: unknown; force?: unknown }): RemoveBotJobsResult {
  const raw = args && typeof args === 'object' ? args.botId : undefined
  const botId = typeof raw === 'string' ? raw.trim() : ''
  if (!botId) throw new Error('botId required')
  if (botId === DEFAULT_BOT_ID && !(args && args.force === true)) {
    return {
      ok: false,
      botId,
      removed: 0,
      ids: [],
      fatiaoCode: 'E_BOT_DEFAULT_IMMUTABLE',
      message: 'refusing to delete the default bot jobs without force:true',
    }
  }
  const ids: string[] = []
  const keep: PluginJob[] = []
  for (const job of loadPluginJobs()) {
    if (job.botId === botId) ids.push(job.id)
    else keep.push(job)
  }
  if (ids.length > 0) {
    savePluginJobs(keep)
    if (_releaseClaims) _releaseClaims(ids)
  }
  return { ok: true, botId, removed: ids.length, ids }
}

export function recordPluginRun(jobId: string, run: Partial<PluginJobRun> & { at: number; status: PluginJobStatus }): PluginJob | null {
  const job = getPluginJob(jobId)
  if (!job) return null
  let runs = job.runs ?? []
  if (run.status === 'running') {
    runs = [...runs, run as PluginJobRun]
  } else {
    const i = runs.findIndex((r) => r.at === run.at && (!run.sessionId || r.sessionId === run.sessionId))
    if (i >= 0) {
      runs = runs.map((r, idx) => (idx === i ? { ...r, status: run.status, message: run.message } : r))
    } else {
      runs = [...runs, run as PluginJobRun]
    }
  }
  const sig = (r: PluginJobRun) => `${r.status}|${r.tool ?? ''}|${r.message ?? ''}`
  if (runs.length >= 2 && sig(runs[runs.length - 1]) === sig(runs[runs.length - 2])) {
    runs = runs.slice(0, -1)
  }
  return patchPluginJob(jobId, { lastStatus: run.status, runs: capPluginRuns(runs) })
}

export function healStalePluginRuns(): void {
  const inFlight = _inFlightCheck
  for (const job of listPluginJobs()) {
    if (inFlight && inFlight(job.id)) continue
    if (!job.runs?.some((r) => r.status === 'running')) continue
    const runs = job.runs.map((r) => (r.status === 'running' ? { ...r, status: 'fail' as PluginJobStatus } : r))
    patchPluginJob(job.id, { runs: capPluginRuns(runs), lastStatus: 'fail' })
  }
}

let _inFlightCheck: ((id: string) => boolean) | null = null
export function setInFlightChecker(fn: (id: string) => boolean): void {
  _inFlightCheck = fn
}

// ── Host-module reimplementations (node:fs only) ──

export function isSafeSlug(s: unknown): s is string {
  return typeof s === 'string' && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(s)
}

function pluginsRoot(dataRoot: string): string {
  return join(dataRoot, 'agent', 'plugins')
}

function readDisabled(dataRoot: string): Set<string> {
  const p = join(pluginsRoot(dataRoot), 'disabled.json')
  if (!existsSync(p)) return new Set()
  try {
    const raw = JSON.parse(readFileSync(p, 'utf-8'))
    if (!Array.isArray(raw)) return new Set()
    return new Set(raw.filter((x) => typeof x === 'string' && isSafeSlug(x)))
  } catch {
    return new Set()
  }
}

function getPluginEnabled(dataRoot: string, slug: string): boolean | undefined {
  if (!isSafeSlug(slug)) return undefined
  const dir = join(pluginsRoot(dataRoot), slug)
  if (!existsSync(dir)) return undefined
  const disabled = readDisabled(dataRoot)
  if (disabled.has(slug)) return false
  return true
}

// ── UI-facing ops (renderer → host RPC) ──

export const WEEKDAY_ALIASES: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 }

export function requireOwnedJob(id: string): PluginJob {
  const job = getPluginJob(id)
  if (!job || job.pluginSlug !== ownSlug()) throw new Error('任务不存在或不属于该插件')
  return job
}

export function normalizeUpsertJobInput(input: unknown): Record<string, any> {
  const outer = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, any>) : {}
  const src =
    outer.job && typeof outer.job === 'object' && !Array.isArray(outer.job)
      ? (outer.job as Record<string, any>)
      : outer
  const v: Record<string, any> = { ...src }

  if (v.id == null) v.id = v['job-id'] ?? v.jobId
  if (v.skillSlug == null && v.skill !== undefined) v.skillSlug = v.skill
  if (v.botId == null) v.botId = v['bot-id']
  if (v.targetSession == null) v.targetSession = v['target-session']
  if (v.permissionMode == null && (v.permission === 'auto' || v.permission === 'skip')) {
    v.permissionMode = { approvals: v.permission }
  }

  if (v.schedule == null) {
    const kind = v['schedule-kind'] ?? v.scheduleKind
    if (kind) v.schedule = scheduleFromFlatFields(kind, v)
  } else {
    v.schedule = normalizeScheduleInput(v.schedule, v)
  }
  return v
}

function scheduleFromFlatFields(kind: string, v: Record<string, any>): Record<string, unknown> {
  if (kind === 'interval') {
    const mins = firstFinite(v['every-minutes'], v.everyMinutes, v.intervalMinutes, v.minutes)
    return { kind, ...(mins !== null ? { intervalMs: mins * 60_000 } : {}) }
  }
  if (kind === 'daily') return { kind, dailyAt: typeof v.at === 'string' ? v.at : '09:00' }
  if (kind === 'weekly') {
    const raw = v.days
    let days: number[] = []
    if (Array.isArray(raw)) days = raw.filter((d) => typeof d === 'number')
    else if (typeof raw === 'string') {
      days = raw
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .map((s) => (/^[0-6]$/.test(s) ? Number(s) : WEEKDAY_ALIASES[s]))
        .filter((d) => typeof d === 'number')
    }
    return { kind, days, at: typeof v.at === 'string' ? v.at : '09:00' }
  }
  if (kind === 'once') {
    const at = v['once-at'] ?? v.onceAt ?? v.at
    return { kind, ...(typeof at === 'string' ? { at } : {}) }
  }
  return { kind }
}

function firstFinite(...vals: unknown[]): number | null {
  for (const val of vals) if (typeof val === 'number' && Number.isFinite(val)) return val
  return null
}

function normalizeScheduleInput(raw: unknown, flat: Record<string, any>): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  const schedule: Record<string, any> = { ...(raw as Record<string, any>) }
  if (schedule.kind === 'interval' && typeof schedule.intervalMs !== 'number') {
    const mins = firstFinite(
      schedule.everyMinutes,
      schedule.every_minutes,
      schedule['every-minutes'],
      schedule.intervalMinutes,
      flat && flat['every-minutes'],
      flat && flat.everyMinutes,
    )
    if (mins !== null) schedule.intervalMs = mins * 60_000
  }
  return schedule
}

export async function upsertJobOp(input: unknown): Promise<PluginJob> {
  const v = normalizeUpsertJobInput(input)
  const kind = v.kind === 'agent' ? 'agent' : 'plugin'
  if (kind === 'agent') {
    if (typeof v.goal !== 'string' || !v.goal.trim()) throw new Error('agent jobs need a goal; agent 任务需要 goal')
  } else {
    if (typeof v.toolName !== 'string' || !v.toolName) throw new Error('plugin 任务需要 toolName')
    const fullName = 'plugin.' + ownSlug() + '.' + v.toolName
    if (!(await hostCall('getPluginToolDef', { name: fullName }))) {
      throw new Error('找不到工具：' + fullName)
    }
  }
  return upsertPluginJob({
    id: v.id,
    kind,
    pluginSlug: ownSlug(),
    botId: v.botId,
    targetSession: v.targetSession,
    name: v.name,
    nameKey: v.nameKey,
    goal: v.goal,
    skillSlug: v.skillSlug == null ? null : v.skillSlug,
    modelOverride: v.modelOverride == null ? null : v.modelOverride,
    toolName: v.toolName,
    schedule: v.schedule,
    enabled: v.enabled === true,
    permissionMode: v.permissionMode,
  })
}
