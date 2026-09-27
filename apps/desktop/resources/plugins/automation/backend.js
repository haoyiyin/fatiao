// automation/backend.js — pack backend, PART 1 of the job-store move
// (S7a). Plain ESM.
//
// Self-contained reimplementation of apps/desktop/src/main/automations/schema.ts
// so the host scheduler/automations layer can, in S8, delegate job-store reads
// and writes to this pack (source of truth), then in S9 delete the host copy.
//
// Loaded by pluginRuntime.loadPackBackend via pathToFileURL import; the host
// bridge forwards registerService(name, fn) handlers. No agent-facing tools here
// (the automation pack has no tools.json), so only registerService is used.
//
// Faithful port: identical constants, identical validatePluginJob semantics
// (null on malformed, no zod), identical store JSON shape ({version:1,items})
// at <dataRoot>/pluginJobs.json, identical non-atomic writeFileSync semantics.
//
// Helpers that schema.ts imported from host TS modules (isSafeSlug, getPlugin)
// are reimplemented over node:fs below — packs cannot import host TS modules,
// same as file/windows. Only the .enabled derivation needed by
// listPluginJobs' fail-closed filter is reproduced.
//
// No tick, no due engine, no fire logic in this step (that is S7b).

import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { join, basename } from 'node:path'

// ── Module-scoped data root (set via the setDataRoot service) ──
// Mirrors host setAutomationsDataRoot; the host invokes this once at startup
// before any store op (same pattern as windows backend setDataRoot).
let _dataRoot = null

function ensureDataRoot() {
  if (!_dataRoot) throw new Error('Automations dataRoot not initialized')
  return _dataRoot
}

// ── Shared schedule kernel (ported verbatim from schema.ts) ──

// Job floor: applies to BOTH kinds (plugin + agent). A scheduled job is a
// side-effecting host call, so interval schedules never fire faster than once
// a minute. Stored intervalMs is always ≥ MIN_PLUGIN_INTERVAL_MS.
export const MIN_PLUGIN_INTERVAL_MS = 60_000

// Status enum (plain string union in JS).
// PluginJobStatus = 'ok' | 'fail' | 'skipped' | 'running'

const MAX_PLUGIN_RUNS_HISTORY = 50

function isValidPermissionMode(mode) {
  return !!mode && typeof mode === 'object' && !Array.isArray(mode) &&
    Object.keys(mode).length === 1 && (mode.approvals === 'auto' || mode.approvals === 'skip')
}

function capPluginRuns(runs) {
  if (runs.length <= MAX_PLUGIN_RUNS_HISTORY) return runs
  return runs.slice(runs.length - MAX_PLUGIN_RUNS_HISTORY)
}

// Reuses the host AutomationSchedule union shape (interval/daily/once/weekly).
function isValidSchedule(s) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return false
  const x = s
  switch (x.kind) {
    case 'interval':
      return typeof x.intervalMs === 'number' && x.intervalMs > 0
    case 'daily':
      return typeof x.dailyAt === 'string'
    case 'once':
      return typeof x.at === 'string'
    case 'weekly':
      return (
        Array.isArray(x.days) && x.days.every((d) => typeof d === 'number') && typeof x.at === 'string'
      )
    default:
      return false
  }
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/

function assertSafeJobId(id) {
  if (typeof id !== 'string' || !id || id.length > 128) throw new Error('Invalid plugin job id')
  if (id !== basename(id) || /[\\/]/.test(id) || id.includes('..')) throw new Error('Invalid plugin job id')
  if (!SAFE_ID.test(id)) throw new Error('Invalid plugin job id')
  return id
}

/**
 * Strict validator for a plugin/agent job row. Returns null for any malformed
 * input: bad id, bad pluginSlug, invalid schedule, non-boolean enabled, unknown
 * kind, or kind-specific violations. The interval floor (≥60s) is enforced by
 * clamping up for BOTH kinds; stored intervalMs is always ≥
 * MIN_PLUGIN_INTERVAL_MS. Port of schema.ts validatePluginJob (no zod).
 */
function validatePluginJob(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw

  // ── common checks ──
  if (typeof r.id !== 'string' || !SAFE_ID.test(r.id) || r.id.length > 128) return null
  const kind = r.kind
  if (kind !== 'plugin' && kind !== 'agent') return null
  if (typeof r.pluginSlug !== 'string' || !isSafeSlug(r.pluginSlug)) return null
  if (typeof r.enabled !== 'boolean') return null
  if (!isValidSchedule(r.schedule)) return null

  let schedule = r.schedule
  if (schedule.kind === 'interval') {
    schedule = { ...schedule, intervalMs: Math.max(schedule.intervalMs, MIN_PLUGIN_INTERVAL_MS) }
  }

  const runs = Array.isArray(r.runs)
    ? capPluginRuns(
        (r.runs)
          .filter((x) => !!x && typeof x === 'object' && !Array.isArray(x))
          .map((rr) => {
            const at = typeof rr.at === 'number' ? rr.at : 0
            const status =
              rr.status === 'ok' || rr.status === 'fail' || rr.status === 'skipped' || rr.status === 'running'
                ? rr.status
                : 'fail'
            const out = { at, status }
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
    let args
    if (r.args !== undefined) {
      if (!r.args || typeof r.args !== 'object' || Array.isArray(r.args)) return null
      args = r.args
    }
    // goal/skillSlug/modelOverride are absent-or-ignored on plugin rows.
    return {
      id: r.id,
      kind: 'plugin',
      pluginSlug: r.pluginSlug,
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
  // toolName/args are plugin-only; reject if present on an agent row.
  if (r.toolName !== undefined || r.args !== undefined) return null
  if (r.skillSlug !== null && r.skillSlug !== undefined && (typeof r.skillSlug !== 'string' || !isSafeSlug(r.skillSlug)))
    return null
  let modelOverride
  if (r.modelOverride !== undefined && r.modelOverride !== null) {
    const m = r.modelOverride
    if (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.providerId !== 'string' || typeof m.modelId !== 'string')
      return null
    modelOverride = { providerId: m.providerId, modelId: m.modelId }
  }
  const name = typeof r.name === 'string' ? r.name : undefined
  return {
    id: r.id,
    kind: 'agent',
    pluginSlug: r.pluginSlug,
    name,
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

// ── Store (pluginJobs.json beside automations.json) ──

function pluginJobsFilePath() {
  return join(ensureDataRoot(), 'pluginJobs.json')
}

/** Wipe plugin-job state (pluginJobs.json + legacy automations.json) on plugin
 * uninstall. Idempotent: missing files are a no-op. args: { dataRoot }. */
function clearPluginJobs(dataRoot) {
  rmSync(join(dataRoot, 'pluginJobs.json'), { force: true })
  rmSync(join(dataRoot, 'automations.json'), { force: true })
}

/**
 * A persisted agent row with an invalid permissionMode is user data, not
 * corruption: normalize it to the unattended default on load instead of
 * dropping the whole row. Writes stay strict (upsertPluginJob validates).
 */
function normalizeStoredPermissionMode(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  if (raw.permissionMode === undefined || isValidPermissionMode(raw.permissionMode)) return raw
  return { ...raw, permissionMode: { approvals: 'skip' } }
}

/**
 * Load + validate. Returns the validated job rows. Corrupt/missing file ⇒ [].
 * Drop-in compatible with the host pluginJobs.json shape: {version:1, items}.
 */
function loadPluginJobs() {
  const fp = pluginJobsFilePath()
  try {
    if (!existsSync(fp)) return []
    const json = JSON.parse(readFileSync(fp, 'utf-8'))
    if (!Array.isArray(json?.items)) return []
    const items = []
    for (const raw of json.items) {
      const job = validatePluginJob(normalizeStoredPermissionMode(raw))
      if (job) items.push(job)
    }
    return items
  } catch {
    return []
  }
}

function savePluginJobs(items) {
  const root = ensureDataRoot()
  if (!existsSync(root)) mkdirSync(root, { recursive: true })
  writeFileSync(pluginJobsFilePath(), JSON.stringify({ version: 1, items }, null, 2), 'utf-8')
}

/**
 * Surface jobs whose owning plugin pack is still enabled (mirror
 * getPlugin().enabled). Disabled/missing packs' jobs must not fire — same
 * fail-closed intent as the schedule capability gate. getPlugin returns null
 * for a missing pack, which keeps the job listed (firePluginJob then
 * warns+skips on a missing tool).
 */
function listPluginJobs() {
  const dataRoot = ensureDataRoot()
  return loadPluginJobs().filter((j) => getPluginEnabled(dataRoot, j.pluginSlug) !== false)
}

function getPluginJob(id) {
  return loadPluginJobs().find((j) => j.id === id)
}

let pjCounter = 0
function genPluginJobId() {
  pjCounter++
  const rnd = Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, '0')
  return `pj_${Date.now().toString(36)}_${rnd}_${pjCounter}`
}

// Widened upsert input: optional fields from either job variant.
function upsertPluginJob(input) {
  const id = assertSafeJobId(input.id ?? genPluginJobId())
  const kind = input.kind ?? 'plugin'
  const enabled = input.enabled ?? false
  // Interval-only: seed lastRunAt on enable so first fire waits a full
  // interval (don't fire immediately on enable). once/daily/weekly stay null.
  let lastRunAt = input.lastRunAt ?? null
  if (enabled && lastRunAt == null && input.schedule.kind === 'interval') {
    lastRunAt = Date.now()
  }

  let candidate
  if (kind === 'agent') {
    if (typeof input.goal !== 'string' || input.goal.length === 0) {
      throw new Error('agent job requires a non-empty goal')
    }
    // Default + validate on write. validatePluginJob's default stays as the
    // tolerant path for rows persisted before the two-mode permission model.
    const permissionMode = input.permissionMode ?? { approvals: 'skip' }
    if (!isValidPermissionMode(permissionMode)) {
      throw new Error('Invalid plugin job permission mode')
    }
    candidate = {
      id,
      kind: 'agent',
      pluginSlug: input.pluginSlug,
      name: typeof input.name === 'string' ? input.name : undefined,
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
      toolName: input.toolName,
      args: input.args,
      schedule: input.schedule,
      enabled,
      lastRunAt,
      lastStatus: input.lastStatus ?? null,
      runs: input.runs ?? [],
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

function patchPluginJob(id, patch) {
  const items = loadPluginJobs()
  const idx = items.findIndex((j) => j.id === id)
  if (idx < 0) return null
  // Spread of a PluginJob union widens `kind` to the union type; cast back
  // since base+patch is always a valid row of the preserved kind.
  if (Object.prototype.hasOwnProperty.call(patch, 'permissionMode') && !isValidPermissionMode(patch.permissionMode)) {
    throw new Error('Invalid plugin job')
  }
  const next = {
    ...items[idx],
    ...patch,
    kind: items[idx].kind,
    runs: patch.runs !== undefined ? capPluginRuns(patch.runs) : items[idx].runs,
  }
  // Once re-enable: clear lastRunAt so a once job can due again (mirrors
  // automationsStore.setAutomationEnabled).
  if (patch.enabled === true && next.enabled && next.schedule.kind === 'once') {
    next.lastRunAt = null
  } else if (next.enabled && next.lastRunAt == null && next.schedule.kind === 'interval') {
    // Interval-only seed when becoming/staying enabled with null lastRunAt.
    next.lastRunAt = Date.now()
  }
  items[idx] = next
  savePluginJobs(items)
  return next
}

/** Delete a job row by id; persists and returns whether a row was removed. */
function removePluginJob(id) {
  const items = loadPluginJobs()
  const idx = items.findIndex((j) => j.id === id)
  if (idx < 0) return false
  items.splice(idx, 1)
  savePluginJobs(items)
  return true
}

/**
 * Append / finalize a plugin job run with trailing dedupe reuse:
 * - 'running' claim → new entry (one per fire).
 * - final (ok/fail/skipped) → updates the matching 'running' entry in place.
 * - If the newest two entries share a signature, the older duplicate is dropped
 *   (reuse the newest slot) so repeated identical outcomes don't flood history.
 */
function recordPluginRun(jobId, run) {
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
  const sig = (r) => `${r.status}|${r.tool ?? ''}|${r.message ?? ''}`
  if (runs.length >= 2 && sig(runs[runs.length - 1]) === sig(runs[runs.length - 2])) {
    runs = runs.slice(0, -1)
  }
  return patchPluginJob(jobId, { lastStatus: run.status, runs: capPluginRuns(runs) })
}

/** Crash/restart leaves claim rows status=running forever — flip to fail. */
function healStalePluginRuns() {
  for (const job of listPluginJobs()) {
    if (!job.runs?.some((r) => r.status === 'running')) continue
    const runs = job.runs.map((r) => (r.status === 'running' ? { ...r, status: 'fail' } : r))
    patchPluginJob(job.id, { runs: capPluginRuns(runs), lastStatus: 'fail' })
  }
}

// ── Host-module reimplementations (node:fs only) ──
// Only the surface listPluginJobs' filter needs is reproduced faithfully: a
// plugin is .enabled iff its slug is safe, its dir exists, and it is not in
// disabled.json. getPlugin returns null for a missing/unsafe slug; listPluginJobs
// keeps those jobs listed (enabled !== false ⇒ undefined/true kept).

function isSafeSlug(s) {
  return /^[a-z0-9]+(-[a-z0-9]+)*$/.test(s)
}

function pluginsRoot(dataRoot) {
  return join(dataRoot, 'agent', 'plugins')
}

function readDisabled(dataRoot) {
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

/**
 * Mirrors getPlugin(dataRoot, slug)?.enabled for the listPluginJobs filter.
 * Returns true | false | undefined:
 *   - true:  enabled pack present
 *   - false: present but disabled (job excluded)
 *   - undefined: missing/unsafe slug (getPlugin null ⇒ job kept listed)
 */
function getPluginEnabled(dataRoot, slug) {
  if (!isSafeSlug(slug)) return undefined
  const dir = join(pluginsRoot(dataRoot), slug)
  if (!existsSync(dir)) return undefined
  const disabled = readDisabled(dataRoot)
  if (disabled.has(slug)) return false
  return true
}

// ── Registration (S8 delegation surface) ──
//
// Every function the host currently imports from automations/schema.ts is
// exposed as a SERVICE (single args object; multi-arg fns take {a,b,...}):
//   scheduleIpc.ts  : listPluginJobs, upsertPluginJob, removePluginJob,
//                     patchPluginJob, getPluginJob
//   pluginsStore.ts : clearPluginJobs(dataRoot)
//   index.ts        : setAutomationsDataRoot  → setDataRoot (store module root)
// Plus the internally-used store ops the S8 host callers will delegate:
//   validatePluginJob, recordPluginRun, healStalePluginRuns
// No registerTool — the automation pack has no tools.json (no agent-facing tools).
// ── UI-facing ops (renderer → pack RPC through the generic plugins:call port) ──
// These replace the former host IPC shell (src/main/pluginHost/scheduleIpc.ts).
// Ownership is by construction: every row is stamped with this pack's own slug,
// and each mutation re-reads the stored row before touching it, so a stale or
// foreign id can never be modified. Validation mirrors the removed shell (agent
// needs a goal; plugin needs a tool that actually exists, or the tick would skip
// the row forever).

function ownSlug() {
  return _bridge ? _bridge.slug : 'automation'
}

function requireOwnedJob(id) {
  const job = getPluginJob(id)
  if (!job || job.pluginSlug !== ownSlug()) throw new Error('任务不存在或不属于该插件')
  return job
}

async function upsertJobOp(input) {
  const v = input && typeof input === 'object' ? input : {}
  const kind = v.kind === 'agent' ? 'agent' : 'plugin'
  if (kind === 'agent') {
    if (typeof v.goal !== 'string' || !v.goal.trim()) throw new Error('agent 任务需要 goal')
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
    name: v.name,
    goal: v.goal,
    skillSlug: v.skillSlug == null ? null : v.skillSlug,
    modelOverride: v.modelOverride == null ? null : v.modelOverride,
    toolName: v.toolName,
    schedule: v.schedule,
    enabled: v.enabled === true,
    permissionMode: v.permissionMode,
  })
}

export function register(bridge) {
  _bridge = bridge

  // Generic renderer → pack RPC surface. Method names are the strings the pack
  // UI passes to ctx.host.call. Keep the older services below: the host tick and
  // the purge path still call them directly.
  bridge.registerService('listJobs', () =>
    listPluginJobs().filter((j) => j.pluginSlug === bridge.slug),
  )
  // Manual trigger: fire the job immediately (bypassing enabled + due engine),
  // fire-and-forget — an agent run can take minutes and the UI polls
  // lastStatus. lastRunAt is patched by the fire, resetting the interval timer.
  bridge.registerService('runJobNow', (args) => {
    const job = requireOwnedJob(args && args.id)
    const p =
      job.kind === 'agent'
        ? fireAgentJob(job.id, { force: true })
        : firePluginJob(job.id, { force: true })
    p.catch(() => {})
    return { started: true, id: job.id }
  })
  bridge.registerService('upsertJob', (args) => upsertJobOp(args))
  bridge.registerService('removeJob', (args) => {
    requireOwnedJob(args && args.id)
    removePluginJob(args.id)
    return true
  })
  bridge.registerService('setJobEnabled', (args) => {
    const job = requireOwnedJob(args && args.id)
    const updated = patchPluginJob(job.id, { enabled: !!(args && args.enabled) })
    if (!updated) throw new Error('任务不存在')
    return updated
  })
  bridge.registerService('setDataRoot', (args) => {
    _dataRoot = args?.root
  })
  bridge.registerService('listPluginJobs', () => listPluginJobs())
  bridge.registerService('getPluginJob', (args) => getPluginJob(args.id))
  bridge.registerService('upsertPluginJob', (args) => upsertPluginJob(args))
  bridge.registerService('patchPluginJob', (args) => patchPluginJob(args.id, args.patch))
  bridge.registerService('removePluginJob', (args) => removePluginJob(args.id))
  bridge.registerService('clearPluginJobs', (args) => clearPluginJobs(args.dataRoot))
  bridge.registerService('validatePluginJob', (args) => validatePluginJob(args.raw))
  bridge.registerService('recordPluginRun', (args) => recordPluginRun(args.jobId, args.run))
  bridge.registerService('healStalePluginRuns', () => healStalePluginRuns())

  // ── Part 2 (S7b): own the due engine + fire logic + 15s tick ──
  // The host emits 'app-ready' once the app is up (wired in S8) and
  // 'before-quit'/'plugin-disabled' on teardown. The tick stays dormant until
  // S8 emits lifecycle events; this is expected in S7b.
  bridge.onLifecycle((ev) => {
    // startTick guards double-start (if (_timer) return), so a host that emits
    // both 'app-ready' and 'plugin-enabled' — or 'plugin-enabled' twice — still
    // runs exactly one tick.
    if (ev.type === 'app-ready' || ev.type === 'plugin-enabled') startTick()
    if (ev.type === 'before-quit' || ev.type === 'plugin-disabled') stopTick()
  })

  // register() returns a disposer; loadPackBackend keeps it as an extra disposer.
  return () => stopTick()
}

// ════════════════════════════════════════════════════════════════════════════
// PART 2 (S7b): due engine + fire logic + 15s tick — ported verbatim from
// apps/desktop/src/main/automations/scheduleDue.ts + scheduler.ts.
//
// The pack now OWNS its due-check, its fire path (via bridge.host.call to the
// 4 allowlisted host services), and its own setInterval tick (one per backend
// load, started on the host 'app-ready' lifecycle event). Host automations/
// stays untouched; host callers are switched to this in S8.
// ════════════════════════════════════════════════════════════════════════════

// ── Module-scoped tick state ──

let _bridge = null
/** Bridge host-service caller; null until register(bridge) runs. */
function hostCall(name, args) {
  if (!_bridge) throw new Error('[automation] backend not registered; cannot call host service ' + name)
  return _bridge.host.call(name, args)
}

let _timer = null
/** Skip re-fire while a tick is still in flight (mirror host inFlight guard). */
let _tickInFlight = false
/** Per-job in-flight set — a job already firing is not re-added to a tick. */
const inFlightPlugin = new Set()

// ── Due engine (ported from scheduleDue.ts) ──

export const MIN_INTERVAL_MS = 30_000

function parseHHmm(s) {
  const m = /^(\d{2}):(\d{2})$/.exec(s)
  if (!m) return null
  const h = Number(m[1])
  const mi = Number(m[2])
  if (h > 23 || mi > 59) return null
  return { h, m: mi }
}

const TZ_CACHE = new Map()
function isValidTz(tz) {
  const cached = TZ_CACHE.get(tz)
  if (cached !== undefined) return cached
  try {
    Intl.DateTimeFormat('en-US', { timeZone: tz })
    TZ_CACHE.set(tz, true)
    return true
  } catch {
    TZ_CACHE.set(tz, false)
    return false
  }
}
function resolveTimeZone(tz) {
  if (!tz) return undefined
  return isValidTz(tz) ? tz : undefined
}

function zonedParts(ms, timeZone) {
  const tz = resolveTimeZone(timeZone)
  const date = new Date(ms)
  if (!tz) {
    return {
      y: date.getFullYear(),
      mo: date.getMonth() + 1,
      d: date.getDate(),
      h: date.getHours(),
      mi: date.getMinutes(),
      dow: date.getDay(),
    }
  }
  const fmt = Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
  const parts = fmt.formatToParts(date)
  const map = {}
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value
  }
  const dowMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }
  return {
    y: Number(map.year),
    mo: Number(map.month),
    d: Number(map.day),
    h: Number(map.hour),
    mi: Number(map.minute),
    dow: dowMap[map.weekday] ?? 0,
  }
}

function sameCalendarDay(aMs, bMs, timeZone) {
  const a = zonedParts(aMs, timeZone)
  const b = zonedParts(bMs, timeZone)
  return a.y === b.y && a.mo === b.mo && a.d === b.d
}

function getTzOffsetMinutes(epochMs, tz) {
  const fmt = Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'longOffset' })
  const parts = fmt.formatToParts(new Date(epochMs))
  const namePart = parts.find((p) => p.type === 'timeZoneName')
  if (!namePart) return 0
  return parseGmtOffset(namePart.value)
}
function parseGmtOffset(s) {
  const m = /^GMT([+-])(\d{1,2}):?(\d{2})$/.exec(s)
  if (!m) return 0
  const sign = m[1] === '+' ? 1 : -1
  const hours = Number(m[2])
  const minutes = Number(m[3])
  return sign * (hours * 60 + minutes)
}

function resolveOnceFireAtMs(at, timeZone, _nowMs) {
  if (/[Zz]$|[+-]\d{2}:\d{2}$/.test(at)) {
    const ms = Date.parse(at)
    return Number.isNaN(ms) ? null : ms
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(at)
  if (!m) {
    const ms = Date.parse(at)
    return Number.isNaN(ms) ? null : ms
  }
  const y = Number(m[1])
  const mo = Number(m[2]) - 1
  const d = Number(m[3])
  const h = Number(m[4])
  const mi = Number(m[5])
  const tz = resolveTimeZone(timeZone)
  if (!tz) {
    return new Date(y, mo, d, h, mi, 0, 0).getTime()
  }
  const utcEpoch = Date.UTC(y, mo, d, h, mi, 0, 0)
  const offsetMinutes = getTzOffsetMinutes(utcEpoch, tz)
  const corrected = utcEpoch - offsetMinutes * 60_000
  const offset2 = getTzOffsetMinutes(corrected, tz)
  if (offset2 !== offsetMinutes) {
    return corrected - (offset2 - offsetMinutes) * 60_000
  }
  return corrected
}

function isAutomationDue(schedule, nowMs, lastRunAt) {
  const kind = schedule.kind
  if (kind === 'interval') {
    if (lastRunAt == null) return false
    const ms = Math.max(schedule.intervalMs, MIN_INTERVAL_MS)
    return nowMs - lastRunAt >= ms
  }
  if (kind === 'daily') {
    const parsed = parseHHmm(schedule.dailyAt)
    if (!parsed) return false
    const targetMin = parsed.h * 60 + parsed.m
    const nowParts = zonedParts(nowMs, schedule.timeZone)
    const nowMin = nowParts.h * 60 + nowParts.mi
    if (nowMin < targetMin) return false
    if (lastRunAt != null && sameCalendarDay(lastRunAt, nowMs, schedule.timeZone)) return false
    return true
  }
  if (kind === 'weekly') {
    const days = schedule.days
    if (!days || days.length === 0) return false
    const parsed = parseHHmm(schedule.at)
    if (!parsed) return false
    const targetMin = parsed.h * 60 + parsed.m
    const nowParts = zonedParts(nowMs, schedule.timeZone)
    if (!days.includes(nowParts.dow)) return false
    const nowMin = nowParts.h * 60 + nowParts.mi
    if (nowMin < targetMin) return false
    if (lastRunAt != null && sameCalendarDay(lastRunAt, nowMs, schedule.timeZone)) return false
    return true
  }
  if (kind === 'once') {
    if (lastRunAt != null) return false
    const fireAt = resolveOnceFireAtMs(schedule.at, schedule.timeZone, nowMs)
    if (fireAt == null) return false
    return nowMs >= fireAt
  }
  return false
}

// ── Fire logic (ported from scheduler.ts; host services via bridge.host.call) ──

/**
 * Build the goal string for an agent job, merging the skill hint the same way
 * fireAutomation merges skillSlug into an Automation goal. Reuses the S7a
 * isSafeSlug reimplementation so a bad skillSlug is dropped (not injected).
 */
function buildAgentGoal(job) {
  const goal = (job.goal ?? '').trim()
  const skillRaw = (job.skillSlug ?? '').trim()
  const skill = skillRaw && isSafeSlug(skillRaw) ? skillRaw : ''
  if (skill && goal) return `使用技能「${skill}」执行以下任务：\n${goal}`
  if (skill) return `按照技能「${skill}」执行其描述的任务。`
  return goal
}

/**
 * Index title stamped at fire time (sessionTitleFrom caps at 60 chars on the
 * host). Passing it to ensureSessionDir makes the run visible + labeled in the
 * left task list immediately, independent of whether pi later writes a
 * transcript. Agent: job.name, else the goal's first line. Plugin: toolName.
 */
export function sessionTitleForJob(job) {
  if (!job || typeof job !== 'object') return undefined
  if (job.kind === 'agent') {
    const name = typeof job.name === 'string' ? job.name.trim() : ''
    if (name) return name
    const goal = typeof job.goal === 'string' ? job.goal : ''
    return goal.split('\n')[0].trim() || undefined
  }
  const tool = typeof job.toolName === 'string' ? job.toolName.trim() : ''
  return tool || undefined
}

/**
 * Fire one plugin job: validate the tool still exists in the pack (via the
 * getPluginToolDef host service), invoke it under a synthetic session. Plugin
 * tools are direct host invocations (full trust), so this is the
 * direct host invocations; agent permission mode does not apply. A missing/expired tool is warned + skipped.
 * Claim (patchPluginJob lastRunAt=-now) happens BEFORE the await so a 15s tick
 * cannot re-fire the same job. 'once' jobs are disabled on claim.
 */
export async function firePluginJob(jobId, opts) {
  if (inFlightPlugin.has(jobId)) return
  inFlightPlugin.add(jobId)
  try {
    const job = getPluginJob(jobId)
    // `force` = manual "run now": bypasses the enabled flag (the due engine and
    // the enabled gate are the scheduled path's business, not a manual trigger's).
    if (!job || (!job.enabled && !(opts && opts.force))) return
    if (job.kind !== 'plugin') return

    const fullName = `plugin.${job.pluginSlug}.${job.toolName}`
    const def = await hostCall('getPluginToolDef', { name: fullName })
    if (!def) {
      console.warn(`[automation] plugin job ${job.id}: tool not found (${fullName}); skipping`)
      const at = Date.now()
      recordPluginRun(jobId, { at, status: 'skipped', tool: fullName, message: 'tool not found' })
      patchPluginJob(jobId, { lastRunAt: at })
      return
    }

    const at = Date.now()
    const ts = at.toString(36)
    const prefix = 'plugin_sess_'
    const maxIdLen = Math.max(4, 128 - prefix.length - 1 - ts.length)
    const shortJobId = job.id.length > maxIdLen ? job.id.slice(0, maxIdLen) : job.id
    const sessionId = `${prefix}${shortJobId}_${ts}`
    const ensured = await hostCall('ensureSessionDir', { sessionId, firstMessage: sessionTitleForJob(job) })
    // A tombstoned id is recreated under a FRESH id; run under that one so the
    // recorded run row and the produced session directory stay in sync.
    const runSessionId = ensured && typeof ensured.sessionId === 'string' ? ensured.sessionId : sessionId
    recordPluginRun(jobId, { at, status: 'running', tool: fullName, sessionId: runSessionId })
    patchPluginJob(jobId, { lastRunAt: at })
    if (job.schedule.kind === 'once') {
      patchPluginJob(jobId, { enabled: false })
    }

    const result = await hostCall('invokePluginTool', {
      name: fullName,
      args: job.args ?? {},
      ctx: { id: runSessionId, runId: '' },
    })
    const status = result && result.ok ? 'ok' : 'fail'
    recordPluginRun(jobId, {
      at,
      status,
      tool: fullName,
      sessionId: runSessionId,
      message: result && result.ok ? undefined : result && result.message,
    })
  } catch {
    const latest = getPluginJob(jobId)
    if (latest && latest.lastRunAt != null) {
      recordPluginRun(jobId, { at: latest.lastRunAt, status: 'fail', message: 'unexpected error' })
    } else {
      recordPluginRun(jobId, { at: Date.now(), status: 'fail', message: 'unexpected error' })
    }
  } finally {
    inFlightPlugin.delete(jobId)
  }
}

/**
 * Fire one agent job: run the job's goal in a NEW session each fire with its
 * stored permission mode. Mirrors fireAutomation's
 * claim-before-await + finalize, writing runs via
 * recordPluginRun so the plugin UI shows the produced sidebar session.
 */
export async function fireAgentJob(jobId, opts) {
  if (inFlightPlugin.has(jobId)) return
  inFlightPlugin.add(jobId)
  try {
    const job = getPluginJob(jobId)
    // `force` = manual "run now" (see firePluginJob).
    if (!job || (!job.enabled && !(opts && opts.force))) return
    if (job.kind !== 'agent') return

    const goalStr = buildAgentGoal(job)
    if (!goalStr) {
      const at = Date.now()
      recordPluginRun(jobId, { at, status: 'skipped', message: 'empty goal' })
      patchPluginJob(jobId, { lastRunAt: at })
      return
    }

    const at = Date.now()
    const ts = at.toString(36)
    const prefix = 'plugin_sess_'
    const maxIdLen = Math.max(8, 128 - prefix.length - 1 - ts.length)
    const shortJobId = job.id.length > maxIdLen ? job.id.slice(0, maxIdLen) : job.id
    const sessionId = `${prefix}${shortJobId}_${ts}`
    const permissionMode = job.permissionMode ?? { approvals: 'skip' }
    const ensured = await hostCall('ensureSessionDir', { sessionId, firstMessage: sessionTitleForJob(job), permissionMode })
    // Tombstoned id → ensureSessionDir returns a fresh one; the run must use it
    // (see firePluginJob).
    const runSessionId = ensured && typeof ensured.sessionId === 'string' ? ensured.sessionId : sessionId
    recordPluginRun(jobId, { at, status: 'running', sessionId: runSessionId })
    patchPluginJob(jobId, { lastRunAt: at })
    if (job.schedule.kind === 'once') {
      patchPluginJob(jobId, { enabled: false })
    }

    const runOpts = { sessionId: runSessionId, goal: goalStr, permissionMode }
    if (job.modelOverride) runOpts.modelOverride = job.modelOverride
    const result = await hostCall('agentRun', runOpts)
    const status = result && result.ok ? 'ok' : 'fail'
    recordPluginRun(jobId, {
      at,
      status,
      sessionId: runSessionId,
      message: result && result.ok ? undefined : result && result.message,
    })
  } catch {
    const latest = getPluginJob(jobId)
    const at = latest?.lastRunAt ?? Date.now()
    recordPluginRun(jobId, { at, status: 'fail', message: 'unexpected error' })
  } finally {
    inFlightPlugin.delete(jobId)
  }
}

// ── Tick (owned by the pack; started on 'app-ready') ──

/**
 * One scan of every enabled job. No capability gate here — the host gate stays
 * in automations/scheduler.ts and will only deliver lifecycle events when the
 * pack is enabled (S8). This tick faithfully reproduces the host's job-scan +
 * due-check + fire loop, plus a per-tick inFlight guard (skip if still running).
 */
async function tick() {
  if (!_dataRoot) return
  if (_tickInFlight) return
  _tickInFlight = true
  try {
    healStalePluginRuns()
    const now = Date.now()
    const fires = []
    for (const job of listPluginJobs()) {
      if (!job.enabled) continue
      if (inFlightPlugin.has(job.id)) continue
      if (!isAutomationDue(job.schedule, now, job.lastRunAt)) continue
      fires.push(job.kind === 'agent' ? fireAgentJob(job.id) : firePluginJob(job.id))
    }
    if (fires.length > 0) await Promise.allSettled(fires)
  } finally {
    _tickInFlight = false
  }
}

export function startTick() {
  if (_timer) return
  try {
    healStalePluginRuns()
  } catch {
    // ignore heal errors
  }
  tick()
  _timer = setInterval(tick, 15_000)
}

export function stopTick() {
  if (_timer) {
    clearInterval(_timer)
    _timer = null
  }
}
