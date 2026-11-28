// automation/backend.js — pack backend, PART 1 of the job-store move
// (S7a). Plain ESM.
//
// Self-contained reimplementation of apps/desktop/src/main/automations/schema.ts
// so the host scheduler/automations layer can, in S8, delegate job-store reads
// and writes to this pack (source of truth), then in S9 delete the host copy.
//
// Loaded by pluginRuntime.loadPackBackend via pathToFileURL import; the host
// bridge forwards registerService(name, fn) handlers, and the pack exposes ONE
// agent-facing tool (tools.json brick, host seat): `job` — the chat surface over
// this same store, registered at the bottom of register().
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

// ── Bot ownership (#250) ──
//
// A scheduled job belongs to ONE bot: `botId` decides whose main chat it lands
// in, whose model the run inherits, and which delete cascade removes it. Every
// row written before #250 carries no `botId` at all — it defaults to `default`
// on read, which is the bot such a row has always belonged to (zero loss, no
// rewrite of the store on load).
const DEFAULT_BOT_ID = 'default'
/** Mirrors bots/types.ts BOT_ID_PATTERN + BOT_ID_MAX_CHARS. */
const BOT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
/** Where a fire lands: the bot's main chat (`main`) or a fresh session (`new`). */
const TARGET_SESSIONS = ['main', 'new']

/** Unknown / unsafe / missing ⇒ `default` (never a path segment, never a drop). */
function normalizeBotId(raw) {
  return typeof raw === 'string' && BOT_ID_RE.test(raw) ? raw : DEFAULT_BOT_ID
}

function normalizeTargetSession(raw) {
  return raw === 'new' ? 'new' : 'main'
}

/**
 * Strict validator for a plugin/agent job row. Returns null for any malformed
 * input: bad id, bad pluginSlug, invalid schedule, non-boolean enabled, unknown
 * kind, or kind-specific violations. The interval floor (≥60s) is enforced by
 * clamping up for BOTH kinds; stored intervalMs is always ≥
 * MIN_PLUGIN_INTERVAL_MS. Port of schema.ts validatePluginJob (no zod).
 *
 * #250 adds two DERIVED-on-read fields, never rejections: `botId` (missing or
 * unsafe ⇒ `default`) and `targetSession` (anything but `new` ⇒ `main`). Rows
 * persisted by any earlier version validate exactly as before.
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
  // #186-2: `nameKey` is the FULL i18n key (e.g. plugin.automation.job.guide.name)
  // the UI hands straight to t(); the stored `name` stays a locale-neutral
  // fallback for rows that predate the key. Carried through unchanged.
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
 *
 * `botId` (#250) is an OPTIONAL listing filter for the UI/port surface. The
 * tick calls this with no argument on purpose: every bot's jobs must fire.
 */
function listPluginJobs(botId) {
  const dataRoot = ensureDataRoot()
  const only = typeof botId === 'string' && botId ? normalizeBotId(botId) : null
  return loadPluginJobs().filter(
    (j) => (only === null || j.botId === only) && getPluginEnabled(dataRoot, j.pluginSlug) !== false,
  )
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
      // #250 — validated (and defaulted) by validatePluginJob below, one place.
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
 * #250 — drop every job owned by ONE bot (the bot-delete cascade's step).
 *
 * "Stop" means: no future fire can pick the row up (it is gone from the store
 * before this returns) and any claim it still holds is released, so a late
 * finalize cannot resurrect it. Rows are matched on the normalized `botId`, so
 * every other bot's jobs stay byte-identical.
 *
 * Live runs are NOT touched here: the cascade's `cancelRuns` step (#249) already
 * stopped them, and cancelling by session would hit anything that shares an id.
 *
 * `default` is refused unless `force:true` — that bot is immutable, so its jobs
 * must never disappear because a generic cleanup ran with no bot in hand.
 */
export function removeBotJobs(args) {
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
  const ids = []
  const keep = []
  for (const job of loadPluginJobs()) {
    if (job.botId === botId) ids.push(job.id)
    else keep.push(job)
  }
  if (ids.length > 0) {
    savePluginJobs(keep)
    for (const id of ids) inFlightPlugin.delete(id)
  }
  return { ok: true, botId, removed: ids.length, ids }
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
    // Match the claim for THIS run by `at` regardless of its current status:
    // a heal (or any other path) may already have flipped the 'running' claim
    // to a terminal status, and appending then would leave TWO terminal rows
    // (fail + ok) for one run.
    const i = runs.findIndex((r) => r.at === run.at && (!run.sessionId || r.sessionId === run.sessionId))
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
    // A job whose run is still in flight has a legitimately 'running' claim:
    // fireAgentJob added the id to inFlightPlugin and is awaiting agentRun,
    // which can outlive a tick (or the app-ready heal). Flipping that claim to
    // 'fail' here makes the finalizer miss its match and append a SECOND
    // terminal row for one run (fail + ok, same at/session). Crash recovery
    // still works because a fresh process has an empty inFlightPlugin.
    if (inFlightPlugin.has(job.id)) continue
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
// Plus ONE agent-facing tool, registerTool('job'), which serves the tools.json
// brick in the HOST seat (see the "Agent-facing tool: job" section below).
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

/**
 * Tolerant input normalisation for the renderer/port `upsertJob` call.
 *
 * The agent-facing `job` tool documents flat action/every-minutes fields, while
 * the port historically took a flat job row with `schedule.intervalMs`. Accept
 * both documented shapes plus the nested `{job:{…}}` wrapper and the
 * camelCase / kebab-case interval spellings, so one operation has one tolerant
 * parser instead of two incompatible surfaces. Pure (no I/O) — the selfcheck
 * exercises it directly.
 */
export function normalizeUpsertJobInput(input) {
  const outer = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const src =
    outer.job && typeof outer.job === 'object' && !Array.isArray(outer.job) ? outer.job : outer
  const v = { ...src }

  // Flat job-schema aliases (tools.json uses job-id / skill / permission).
  if (v.id == null) v.id = v['job-id'] ?? v.jobId
  if (v.skillSlug == null && v.skill !== undefined) v.skillSlug = v.skill
  // #250 — bot ownership / target session, kebab spellings accepted like the rest.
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

function scheduleFromFlatFields(kind, v) {
  if (kind === 'interval') {
    const mins = firstFinite(v['every-minutes'], v.everyMinutes, v.intervalMinutes, v.minutes)
    return { kind, ...(mins !== null ? { intervalMs: mins * 60_000 } : {}) }
  }
  if (kind === 'daily') return { kind, dailyAt: typeof v.at === 'string' ? v.at : '09:00' }
  if (kind === 'weekly') {
    const raw = v.days
    let days = []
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

function firstFinite(...vals) {
  for (const val of vals) if (typeof val === 'number' && Number.isFinite(val)) return val
  return null
}

function normalizeScheduleInput(raw, flat) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  const schedule = { ...raw }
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

function requireOwnedJob(id) {
  const job = getPluginJob(id)
  if (!job || job.pluginSlug !== ownSlug()) throw new Error('任务不存在或不属于该插件')
  return job
}

async function upsertJobOp(input) {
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

// ════════════════════════════════════════════════════════════════════════════
// Agent-facing tool: `job` (tools.json brick, HOST seat)
//
// The chat surface over the SAME store the automation page uses: a job is a
// goal (optionally one skill) re-run on a schedule in a fresh task session.
// Host seat on purpose — pluginJobs.json lives OUTSIDE the sandbox worker's fs
// roots, and `run` must reach the main-process-only host services
// (ensureSessionDir / agentRun) through bridge.host.call, so the handler has to
// execute in the main-process pack instance. The host invokes it through the
// host branch of invokePluginTool with toolCtx
// {sessionId, runId, seat:'main', signal?}.
//
// Parameters are FLAT (the host flat-schema gate rejects arrays / nested
// objects), so structured input arrives as a CSV string (days) that the handler
// parses, and the declared names are kebab-case (the gate only accepts safe
// slugs for property keys) with camel/snake spellings accepted as aliases.
//
// Every action returns {ok:true, ...} / {ok:false, message}; nothing throws out
// of the handler, and the failure text names the field to fix or lists the
// job-ids that are actually usable.
// ════════════════════════════════════════════════════════════════════════════

const JOB_TOOL_ACTIONS = ['list', 'get', 'create', 'update', 'delete', 'enable', 'disable', 'run']
const SCHEDULE_KINDS = ['interval', 'daily', 'weekly', 'once']
const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const WEEKDAY_ALIASES = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 }
const MAX_JOB_NAME_CHARS = 200
const MAX_GOAL_CHARS = 8000

/**
 * Read one flat parameter, accepting the declared kebab-case name plus the
 * camelCase / snake_case spellings a model may guess (same convention as the
 * crawl4ai pack). null is treated as absent so a JSON null never masks a
 * default.
 */
function pick(args, key) {
  const hit = args[key]
  if (hit !== undefined && hit !== null) return hit
  const camel = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase())
  const camelHit = args[camel]
  if (camelHit !== undefined && camelHit !== null) return camelHit
  const snake = key.replace(/-/g, '_')
  const snakeHit = args[snake]
  return snakeHit === null ? undefined : snakeHit
}

function clip(text, max) {
  const s = typeof text === 'string' ? text : ''
  return s.length > max ? s.slice(0, max) + '…' : s
}

function isoOrNull(ms) {
  return typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

/** Human-readable schedule for the model (mirrors the UI's row formatter). */
function fmtSchedule(s) {
  if (!s || typeof s !== 'object') return '—'
  if (s.kind === 'interval') {
    const mins = Math.max(1, Math.round((s.intervalMs || MIN_PLUGIN_INTERVAL_MS) / 60000))
    return `every ${mins} minute(s)`
  }
  if (s.kind === 'daily') return `daily ${s.dailyAt || ''}`.trim()
  if (s.kind === 'weekly') {
    const days = Array.isArray(s.days) ? s.days.map((d) => WEEKDAY_NAMES[d] ?? d).join(',') : ''
    return `weekly ${days} ${s.at || ''}`.trim()
  }
  if (s.kind === 'once') return `once ${s.at || ''}`.trim()
  return String(s.kind)
}

/** Own rows only (pluginSlug === ownSlug()) — same filter listJobs uses. */
function ownJobs() {
  return listPluginJobs().filter((j) => j.pluginSlug === ownSlug())
}

/** Compact row for list/mutation replies. */
function summarizeJob(job) {
  const out = {
    id: job.id,
    type: job.kind,
    schedule: fmtSchedule(job.schedule),
    enabled: job.enabled === true,
    lastRunAt: isoOrNull(job.lastRunAt),
    lastStatus: job.lastStatus ?? null,
    runCount: Array.isArray(job.runs) ? job.runs.length : 0,
  }
  const name = typeof job.name === 'string' ? job.name : ''
  if (name) out.name = name
  // #250 — only non-default values are surfaced, so a legacy row's reply stays
  // byte-identical to what it was before this change.
  if (job.botId && job.botId !== DEFAULT_BOT_ID) out.botId = job.botId
  if (job.targetSession === 'new') out.targetSession = 'new'
  if (job.kind === 'agent') {
    out.goal = clip(job.goal, 200)
    if (job.skillSlug) out.skill = job.skillSlug
  } else {
    out.tool = job.toolName
  }
  return out
}

/** Full row for `get` (raw schedule object included so nothing is guessed). */
function describeJob(job) {
  const out = { ...summarizeJob(job), schedule: fmtSchedule(job.schedule), scheduleRaw: job.schedule }
  if (job.kind === 'agent') {
    out.goal = typeof job.goal === 'string' ? job.goal : ''
    out.skill = job.skillSlug ?? null
    out.permission = job.permissionMode?.approvals ?? 'skip'
  } else {
    out.args = job.args ?? {}
  }
  return out
}

function recentRunsOf(job) {
  const runs = Array.isArray(job.runs) ? job.runs : []
  return runs.slice(-5).map((r) => {
    const row = { at: isoOrNull(r.at), status: r.status }
    if (typeof r.message === 'string' && r.message) row.message = r.message
    if (typeof r.sessionId === 'string' && r.sessionId) row.sessionId = r.sessionId
    return row
  })
}

/** Self-correcting hint: which job-ids the model may actually use right now. */
function ownIdsHint() {
  let ids = []
  try {
    ids = ownJobs().map((j) => j.id)
  } catch {
    return '（暂时读不到任务列表，请稍后再试）'
  }
  return ids.length > 0
    ? `当前可用的 job-id：${ids.join(', ')}`
    : '当前没有任何定时任务，先用 action:"create" 新建。'
}

/** Resolve the required job-id argument to an OWNED row. */
function ownedJobOf(args) {
  const raw = pick(args, 'job-id')
  const id = typeof raw === 'string' ? raw.trim() : ''
  if (!id) {
    return { error: { ok: false, message: `这个 action 需要 job-id；请先用 action:"list" 取 id。${ownIdsHint()}` } }
  }
  try {
    // Ownership gate: throws for a missing row or a foreign packSlug.
    return { job: requireOwnedJob(id) }
  } catch {
    return { error: { ok: false, message: `找不到 job-id "${id}"（或它不属于本插件）；${ownIdsHint()}` } }
  }
}

/** 'HH:MM' 24h (accepts H:MM and normalizes). null when unparseable. */
function normalizeHHmm(raw) {
  const s = String(raw == null ? '' : raw).trim()
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(s)
  if (!m) return null
  return `${m[1].padStart(2, '0')}:${m[2]}`
}

/** Parse the flat `days` CSV ("1,3,5" / "mon,wed") into sorted unique 0..6. */
function parseDaysOfWeek(raw) {
  const parts = Array.isArray(raw) ? raw.flat() : String(raw).split(/[,，;、\s]+/)
  const days = []
  for (const part of parts) {
    const token = String(part).trim().toLowerCase()
    if (!token) continue
    let day
    if (/^[0-6]$/.test(token)) day = Number(token)
    else day = WEEKDAY_ALIASES[token.slice(0, 3)]
    if (day === undefined) {
      return {
        error: {
          ok: false,
          message: `days 里无法识别 "${part}"；请用逗号分隔的星期数字 0=周日…6=周六（例如 "1,3,5" 表示周一/周三/周五）。`,
        },
      }
    }
    if (!days.includes(day)) days.push(day)
  }
  days.sort((a, b) => a - b)
  return { days }
}

/**
 * Build the stored schedule object from the FLAT args, merging with `base` (the
 * stored schedule on update) so one field can change at a time.
 */
function scheduleFromArgs(args, base) {
  const kindRaw = pick(args, 'schedule-kind')
  const kind = typeof kindRaw === 'string' ? kindRaw.trim().toLowerCase() : ''
  const baseKind = base && typeof base.kind === 'string' ? base.kind : ''
  const chosen = kind || baseKind
  if (!chosen) {
    return {
      error: {
        ok: false,
        message:
          '需要 schedule-kind：interval（每隔 N 分钟）/ daily（每天 HH:MM）/ weekly（每周几天的 HH:MM）/ once（一次性 ISO8601 时间）。',
      },
    }
  }
  if (!SCHEDULE_KINDS.includes(chosen)) {
    return {
      error: { ok: false, message: `schedule-kind 只能是 ${SCHEDULE_KINDS.join(' / ')}，收到 "${chosen}"。` },
    }
  }

  if (chosen === 'interval') {
    const raw = pick(args, 'every-minutes')
    let minutes
    if (raw === undefined || raw === '') {
      minutes =
        base && base.kind === 'interval'
          ? Math.max(1, Math.round((base.intervalMs || MIN_PLUGIN_INTERVAL_MS) / 60000))
          : 60
    } else {
      const n = typeof raw === 'number' ? raw : Number(raw)
      if (!Number.isFinite(n) || n <= 0) {
        return { error: { ok: false, message: `every-minutes 必须是正数（分钟），收到 "${String(raw)}"。` } }
      }
      minutes = Math.floor(n)
    }
    if (minutes < 1) minutes = 1
    return { schedule: { kind: 'interval', intervalMs: Math.max(minutes * 60000, MIN_PLUGIN_INTERVAL_MS) } }
  }

  if (chosen === 'daily') {
    const raw = pick(args, 'at')
    const at = raw === undefined ? (base && base.kind === 'daily' ? base.dailyAt : '09:00') : normalizeHHmm(raw)
    if (!at) {
      return { error: { ok: false, message: `at 必须写成 24 小时制 HH:MM（例如 09:30），收到 "${String(raw)}"。` } }
    }
    return { schedule: { kind: 'daily', dailyAt: at } }
  }

  if (chosen === 'weekly') {
    const rawDays = pick(args, 'days')
    let days
    if (rawDays === undefined) {
      days = base && base.kind === 'weekly' && Array.isArray(base.days) ? base.days.slice() : []
    } else {
      const parsed = parseDaysOfWeek(rawDays)
      if (parsed.error) return { error: parsed.error }
      days = parsed.days
    }
    if (days.length === 0) {
      return {
        error: {
          ok: false,
          message: 'weekly 需要 days：逗号分隔的星期数字 0=周日…6=周六（例如 "1,3,5" 表示周一/周三/周五）。',
        },
      }
    }
    const rawAt = pick(args, 'at')
    const at = rawAt === undefined ? (base && base.kind === 'weekly' ? base.at : '09:00') : normalizeHHmm(rawAt)
    if (!at) {
      return { error: { ok: false, message: `at 必须写成 24 小时制 HH:MM（例如 09:30），收到 "${String(rawAt)}"。` } }
    }
    return { schedule: { kind: 'weekly', days, at } }
  }

  // once — `once-at` (or a parseable `at`) is the datetime itself.
  const rawOnce = pick(args, 'once-at') !== undefined ? pick(args, 'once-at') : pick(args, 'at')
  const onceAt =
    rawOnce === undefined ? (base && base.kind === 'once' ? base.at : '') : String(rawOnce).trim()
  if (!onceAt) {
    return {
      error: {
        ok: false,
        message: 'once 需要 once-at：ISO8601 时间，例如 2026-10-01T09:00（本地时间）或 2026-10-01T09:00:00+08:00。',
      },
    }
  }
  if (Number.isNaN(Date.parse(onceAt))) {
    return {
      error: {
        ok: false,
        message: `once-at 解析不出时间（需要 ISO8601，例如 2026-10-01T09:00），收到 "${onceAt}"。`,
      },
    }
  }
  // A past instant is not a schedule: it fires the moment it is created and then
  // auto-disables, so the user sees a "saved" job that already ran and never runs
  // again (QA15 w11 E2-1). Refuse it at create/update instead of running silently.
  // `update` may carry an existing schedule forward, so compare only a value the
  // caller actually supplied.
  if (rawOnce !== undefined && Date.parse(onceAt) <= Date.now()) {
    return {
      error: {
        ok: false,
        message: `once-at 必须是将来时间（收到 "${onceAt}"，已经过去）。要立刻跑一次请用 action:"run"。`,
      },
    }
  }
  return { schedule: { kind: 'once', at: onceAt } }
}

/** name → {present, name} | {error} (≤200 chars, trimmed; '' clears it). */
function nameFromArgs(args) {
  const raw = pick(args, 'name')
  if (raw === undefined) return { present: false }
  const name = String(raw).trim()
  if (name.length > MAX_JOB_NAME_CHARS) {
    return { error: { ok: false, message: `name 最长 ${MAX_JOB_NAME_CHARS} 字符（当前 ${name.length}）。` } }
  }
  return { present: true, name: name || undefined }
}

/** skill → {skillSlug|null} | {error}; ''/none/null clears the binding. */
function skillFromArgs(args) {
  const raw = pick(args, 'skill')
  if (raw === undefined) return { skillSlug: undefined }
  const skill = String(raw).trim()
  if (!skill || skill === 'none' || skill === 'null' || skill === '-') return { skillSlug: null }
  if (!isSafeSlug(skill)) {
    return {
      error: {
        ok: false,
        message: `skill 必须是技能 slug（小写字母/数字/连字符，例如 daily-digest），收到 "${skill}"；清除绑定请传 "" 或 none。`,
      },
    }
  }
  return { skillSlug: skill }
}

/** permission → {permissionMode} | {error}; default 'skip'. */
function permissionFromArgs(args) {
  const raw = pick(args, 'permission')
  if (raw === undefined || raw === '') return { permissionMode: { approvals: 'skip' } }
  const v = String(raw).trim().toLowerCase()
  if (v !== 'skip' && v !== 'auto') {
    return { error: { ok: false, message: `permission 只能是 skip（跳过审批，默认）或 auto（自动审批），收到 "${String(raw)}"。` } }
  }
  return { permissionMode: { approvals: v } }
}

/** enabled → {enabled} | {error}; `fallback` when absent. */
function enabledFromArgs(args, fallback) {
  const raw = pick(args, 'enabled')
  if (raw === undefined || raw === '') return { enabled: fallback }
  if (typeof raw === 'boolean') return { enabled: raw }
  if (raw === 'true') return { enabled: true }
  if (raw === 'false') return { enabled: false }
  return { error: { ok: false, message: `enabled 必须是 true / false，收到 "${String(raw)}"。` } }
}

// ── Actions ──

async function jobToolCreate(args) {
  const goalRaw = pick(args, 'goal')
  const goal = typeof goalRaw === 'string' ? goalRaw.trim() : ''
  if (!goal) {
    return {
      ok: false,
      // Agent-facing: the model echoes this back to the user, and packs have no
      // locale plumbing, so both languages ship in one string (MAC-B-automation-03).
      message:
        'create needs a goal (a non-empty task description, ≤8000 chars): say what to do and what to produce — scheduled jobs run unattended. ' +
        'create 需要 goal（非空的任务描述，≤8000 字符）：写清要做什么、产出什么，定时任务无人值守运行。',
    }
  }
  if (goal.length > MAX_GOAL_CHARS) {
    return { ok: false, message: `goal 最长 ${MAX_GOAL_CHARS} 字符（当前 ${goal.length}）。` }
  }
  const nameRes = nameFromArgs(args)
  if (nameRes.error) return nameRes.error
  const skillRes = skillFromArgs(args)
  if (skillRes.error) return skillRes.error
  const permRes = permissionFromArgs(args)
  if (permRes.error) return permRes.error
  const enabledRes = enabledFromArgs(args, true)
  if (enabledRes.error) return enabledRes.error
  const sched = scheduleFromArgs(args, null)
  if (sched.error) return sched.error

  // Reuse the UI-facing op so create and the automation page share validation
  // and slug stamping (upsertJobOp → upsertPluginJob).
  const job = await upsertJobOp({
    kind: 'agent',
    name: nameRes.name,
    goal,
    skillSlug: skillRes.skillSlug,
    schedule: sched.schedule,
    enabled: enabledRes.enabled,
    permissionMode: permRes.permissionMode,
  })
  return {
    ok: true,
    id: job.id,
    job: summarizeJob(job),
    message: `已创建定时任务 ${job.id}（${fmtSchedule(job.schedule)}，${job.enabled ? '已启用' : '已停用'}）。`,
  }
}

async function jobToolUpdate(args, job) {
  if (job.kind !== 'agent') {
    return {
      ok: false,
      message: `任务 ${job.id} 是 kind:"plugin" 的类型（由插件工具调用驱动），本工具只能编辑 agent 定时任务（kind:"agent"）；请在自动化页面编辑它。`,
    }
  }
  const patch = {}
  const goalRaw = pick(args, 'goal')
  if (goalRaw !== undefined) {
    const goal = typeof goalRaw === 'string' ? goalRaw.trim() : ''
    if (!goal) return { ok: false, message: 'goal 不能为空（不改动 goal 就省略这个字段）。' }
    if (goal.length > MAX_GOAL_CHARS) {
      return { ok: false, message: `goal 最长 ${MAX_GOAL_CHARS} 字符（当前 ${goal.length}）。` }
    }
    patch.goal = goal
  }
  const nameRes = nameFromArgs(args)
  if (nameRes.error) return nameRes.error
  if (nameRes.present) patch.name = nameRes.name
  const skillRes = skillFromArgs(args)
  if (skillRes.error) return skillRes.error
  if (skillRes.skillSlug !== undefined) patch.skillSlug = skillRes.skillSlug
  const permRes = permissionFromArgs(args)
  if (permRes.error) return permRes.error
  if (pick(args, 'permission') !== undefined) patch.permissionMode = permRes.permissionMode
  const enabledRaw = pick(args, 'enabled')
  if (enabledRaw !== undefined) {
    const enabledRes = enabledFromArgs(args, job.enabled)
    if (enabledRes.error) return enabledRes.error
    patch.enabled = enabledRes.enabled
  }
  const scheduleInput = ['schedule-kind', 'every-minutes', 'at', 'days', 'once-at'].some(
    (k) => pick(args, k) !== undefined,
  )
  if (scheduleInput) {
    const sched = scheduleFromArgs(args, job.schedule)
    if (sched.error) return sched.error
    patch.schedule = sched.schedule
  }
  if (Object.keys(patch).length === 0) {
    return {
      ok: false,
      message:
        'update 没有要修改的字段：至少给出 goal / name / skill / schedule-kind（含 every-minutes、at、days、once-at）/ enabled / permission 之一。',
    }
  }
  // Re-upsert the FULL merged row with the SAME id/kind/pluginSlug so run
  // history (runs/lastRunAt/lastStatus) survives an edit.
  const merged = { ...job, ...patch, id: job.id, kind: 'agent', pluginSlug: ownSlug() }
  const saved = upsertPluginJob(merged)
  return {
    ok: true,
    id: saved.id,
    job: summarizeJob(saved),
    message: `已更新定时任务 ${saved.id}（${fmtSchedule(saved.schedule)}，${saved.enabled ? '已启用' : '已停用'}）。`,
  }
}

function jobToolDelete(job) {
  const removed = removePluginJob(job.id)
  if (!removed) return { ok: false, message: `删除失败：找不到 job-id "${job.id}"。${ownIdsHint()}` }
  return { ok: true, id: job.id, deleted: true, message: `已删除定时任务 ${job.id}。` }
}

function jobToolSetEnabled(job, enabled) {
  const saved = patchPluginJob(job.id, { enabled })
  if (!saved) return { ok: false, message: `找不到 job-id "${job.id}"。${ownIdsHint()}` }
  return {
    ok: true,
    id: saved.id,
    enabled: saved.enabled === true,
    job: summarizeJob(saved),
    message: `${saved.enabled ? '已启用' : '已停用'}定时任务 ${saved.id}。`,
  }
}

/**
 * Fire and forget, exactly like the runJobNow service: a run can take minutes,
 * so the tool must NOT await it (the host bridge would hold the model turn).
 * force:true bypasses the enabled flag and the due engine.
 */
function jobToolRun(job) {
  const p =
    job.kind === 'agent' ? fireAgentJob(job.id, { force: true }) : firePluginJob(job.id, { force: true })
  if (p && typeof p.catch === 'function') p.catch(() => {})
  return {
    ok: true,
    started: true,
    jobId: job.id,
    name: job.name,
    note: `定时任务 ${job.id} 已在一个全新的任务会话中立刻启动，后台运行（可能要几分钟）；本工具不等待结果，成功/失败会写进该任务的运行记录（get 可查看）。`,
  }
}

/**
 * The `job` tool handler registered via bridge.registerTool('job', ...).
 *
 * ctx (toolCtx from the host branch) is OPTIONAL and required by no action:
 * this tool manages global scheduler state, and `run` materialises its own
 * fresh session, so there is no conversation to resolve or guess. An absent
 * ctx therefore never causes a fabricated session — the draft ctx shape
 * {sessionId, runId, seat:'main', signal?} is accepted when present.
 */
export async function executeJobTool(rawArgs, ctx) {
  void ctx // accepted, never needed — see the note above.
  try {
    const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {}
    const actionRaw = pick(args, 'action')
    const action = typeof actionRaw === 'string' ? actionRaw.trim().toLowerCase() : ''
    if (!action) {
      return { ok: false, message: `action 必填，可选：${JOB_TOOL_ACTIONS.join(' / ')}。` }
    }
    if (!JOB_TOOL_ACTIONS.includes(action)) {
      return { ok: false, message: `无法识别的 action "${action}"；可选：${JOB_TOOL_ACTIONS.join(', ')}。` }
    }
    if (!_dataRoot) {
      return { ok: false, message: '任务存储尚未就绪（dataRoot 未初始化），请稍后再试。' }
    }

    if (action === 'list') {
      const jobs = ownJobs()
      return { ok: true, count: jobs.length, jobs: jobs.map(summarizeJob) }
    }
    if (action === 'create') return await jobToolCreate(args)

    // Every remaining action targets one owned row.
    const owned = ownedJobOf(args)
    if (owned.error) return owned.error
    const job = owned.job
    if (action === 'get') {
      return { ok: true, id: job.id, job: describeJob(job), recentRuns: recentRunsOf(job) }
    }
    if (action === 'update') return await jobToolUpdate(args, job)
    if (action === 'delete') return jobToolDelete(job)
    if (action === 'enable') return jobToolSetEnabled(job, true)
    if (action === 'disable') return jobToolSetEnabled(job, false)
    return jobToolRun(job)
  } catch (e) {
    // Store/validation throws become a model-readable failure, never a throw
    // out of the tool (an unhandled rejection costs the model a whole turn).
    const message = e instanceof Error ? e.message : String(e)
    return { ok: false, message: `定时任务操作失败：${message}` }
  }
}

export function register(bridge) {
  _bridge = bridge

  // Generic renderer → pack RPC surface. Method names are the strings the pack
  // UI passes to ctx.host.call. Keep the older services below: the host tick and
  // the purge path still call them directly.
  bridge.registerService('listJobs', (args) => {
    const botId = args && typeof args.botId === 'string' ? args.botId : undefined
    return listPluginJobs(botId).filter((j) => j.pluginSlug === bridge.slug)
  })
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
  bridge.registerService('listPluginJobs', (args) => listPluginJobs(args && args.botId))
  // #250 — the bot-delete cascade's `stopCronJobs` step. Refuses `default` unless
  // `force:true` (that bot is immutable), and leaves every other bot's rows
  // untouched: rows are matched on their normalized `botId`, never on a guess.
  bridge.registerService('stopAndRemoveBotJobs', (args) => removeBotJobs(args))
  bridge.registerService('deleteJobsForBot', (args) => removeBotJobs(args))
  bridge.registerService('getPluginJob', (args) => getPluginJob(args.id))
  bridge.registerService('upsertPluginJob', (args) => upsertPluginJob(args))
  bridge.registerService('patchPluginJob', (args) => patchPluginJob(args.id, args.patch))
  bridge.registerService('removePluginJob', (args) => removePluginJob(args.id))
  bridge.registerService('clearPluginJobs', (args) => clearPluginJobs(args.dataRoot))
  bridge.registerService('validatePluginJob', (args) => validatePluginJob(args.raw))
  bridge.registerService('recordPluginRun', (args) => recordPluginRun(args.jobId, args.run))
  bridge.registerService('healStalePluginRuns', () => healStalePluginRuns())

  // Agent-facing tool declared in tools.json (kind:'native', no seat → the
  // HOST seat: this handler runs in the main-process pack instance, which is
  // where the store root and the fire path's host services live).
  bridge.registerTool('job', (args, ctx) => executeJobTool(args, ctx))

  // ── Part 2 (S7b): own the due engine + fire logic + 15s tick ──
  // The host emits 'app-ready' once the app is up (wired in S8) and
  // 'before-quit'/'plugin-disabled' on teardown. The tick stays dormant until
  // S8 emits lifecycle events; this is expected in S7b.
  bridge.onLifecycle((ev) => {
    // startTick guards double-start (if (_timer) return), so a host that emits
    // both 'app-ready' and 'plugin-enabled' — or 'plugin-enabled' twice — still
    // runs exactly one tick.
    if (ev.type === 'app-ready') {
      // #183: seed the default guide row before the first scan, so a launch after
      // 21:00 catches up on the boot tick like any other missed daily job.
      // #186-2: a brand-new profile (no conversation ever) also gets ONE immediate
      // run ~90s after boot, so the shipped guide is not invisible until 21:00.
      let seeded = false
      try {
        seeded = seedDefaultGuideJob()
      } catch {
        // No data root yet (or a broken store): the next app-ready/launch retries.
      }
      if (seeded) armGuideFirstRun()
    }
    if (ev.type === 'app-ready' || ev.type === 'plugin-enabled') startTick()
    if (ev.type === 'before-quit' || ev.type === 'plugin-disabled') {
      stopTick()
      disarmGuideFirstRun()
    }
  })

  // register() returns a disposer; loadPackBackend keeps it as an extra disposer.
  return () => {
    stopTick()
    disarmGuideFirstRun()
  }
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
/** #186-2: the one-shot "first run on a brand-new profile" timer (guide only). */
let _guideFirstRunTimer = null
/**
 * Monotonic 15s-tick counter since the first startTick(). Diagnostic only.
 * #177: the proactive judge that used to ride this counter is GONE (the user
 * deleted proactive); the tick now only drives the job due engine. Kept because
 * a real-device QA session may still want to know how many ticks ran.
 */
let _tickCount = 0
/** Skip re-fire while a tick is still in flight (mirror host inFlight guard). */
let _tickInFlight = false
/** Per-job in-flight set — a job already firing is not re-added to a tick. */
const inFlightPlugin = new Set()

// ── #177: the proactive heartbeat is REMOVED ──
//
// #165 used to make this 15s tick ask the host for a proactive judgment every
// 30 min (`shouldRunProactive` / `PROACTIVE_EVERY_N_TICKS` /
// `PROACTIVE_FIRST_TICK`). The user deleted the proactive feature (#177 item 3),
// so the pack must not ask any more: the host no longer provides that host
// service and it left `HOST_SERVICE_ALLOWLIST`. The tick's remaining job is
// exactly the due engine below — scheduling jobs. Do NOT grow this back: the
// run-complete OS notice (host-side `notify/backgroundNotice.ts`) is the
// surviving 通知 part, and it needs no pack beat.

/**
 * Diagnostic only: the current 15s tick number. Exists so a selfcheck (and a
 * real-device QA session) can answer "how many ticks have run?" without
 * guessing; nothing in the product path reads it.
 */
export function getTickCount() {
  return _tickCount
}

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

// ── Default guide job (#183) ──
//
// The guide is not a pack of its own: it ships as THIS pack's default job —
// visible, editable, disableable, enabled at first launch. It is a full agent
// turn (`kind:'agent'`), so it can use tools, and it fires into the main chat
// like every other automation job (#183 item 3).
//
// Seeding happens once per install: `<dataRoot>/defaults.json` carries the
// `guideSeededAt` stamp. A failed upsert does NOT write the stamp, so the next
// launch retries. `pluginJobs.json` missing means a reinstall (the pack's
// `purge:["jobs"]` wipes that file) ⇒ seed again; a store that exists but no
// longer holds the row means the USER deleted it ⇒ never resurrect it.

export const GUIDE_JOB_ID = 'automation-guide-default'
// Stored row names are NOT localized: `name` is one neutral English fallback (no
// hour — the schedule column renders the time), and `nameKey` carries the FULL
// i18n key (`plugin.<slug>.<key>` — the same shape pluginUiLoader registers) so
// the UI can render the localized label and fall back to `name` when the pack has
// no string for that locale (#186-2).
export const GUIDE_JOB_NAME = 'Getting started'
export const GUIDE_JOB_NAME_KEY = 'plugin.automation.job.guide.name'
export const GUIDE_DAILY_AT = '21:00'
/** #186-2: how long after boot a brand-new profile's one-shot guide run waits. */
export const GUIDE_FIRST_RUN_DELAY_MS = 90_000

/**
 * The guide prompt (English constant, stored once per install). It teaches the
 * five host-scope topics and never enumerates what happens to be installed. The
 * locale clause is an INSTRUCTION, not a translation: the goal is byte-identical
 * on every machine, and the only per-run persistence is `lastRunAt`'s day stamp
 * (recordPluginRun) — never a translated string (#183).
 */
export function guideGoal(dataRoot) {
  const localePath = join(dataRoot, 'ui-locale')
  return [
    'You are the built-in guide of this desktop agent. Teach LIVE, on this actual machine: inspect the real state with your tools and only claim what you can see or do. Never invent a feature, a menu or a path.',
    '',
    'Cover these five topics, in this order, short and concrete:',
    '1. How to make a plugin — a plugin is a folder under the app plugins directory holding `plugin.json` (api 2) and a `backend.js` that exports `register(ctx)`; it can add tools, a settings card, or a UI seat. Point at the `plugin-authoring` skill for the exact fields instead of listing packs.',
    '2. How to make a skill — a skill is a folder with a `SKILL.md` the agent loads on demand; describe the front-matter and what belongs inside it, and point at the `write-a-skill` docs rather than listing skills.',
    '3. How to switch the UI language — the language picker is in the tray menu; the choice is written to `ui-locale` in the app data directory, and it applies immediately.',
    '4. How to do real work on the computer — do one small real task with the tools you actually have (save a note in a folder, read it back, run a command) instead of describing it in the abstract.',
    '5. The artifact/export loop — work that produces a document, spreadsheet, presentation or HTML page lands in the chat as an artifact card; the user can edit it in place and export it to docx / xlsx / pptx / pdf.',
    '',
    'Rules:',
    '- Do NOT list, count or advertise the skills or plugins that happen to be installed here. Name one only when a step needs it to be understood, never as an inventory.',
    '- Keep the whole reply readable in a couple of screens.',
    '',
    'Language:',
    `- Read ${localePath} (UTF-8, a single locale tag such as zh, en, ja). If it is missing, empty or unreadable, use zh.`,
    '- Write your entire reply in that UI language.',
  ].join('\n')
}

function defaultsFilePath() {
  return join(ensureDataRoot(), 'defaults.json')
}

function readDefaults() {
  try {
    const json = JSON.parse(readFileSync(defaultsFilePath(), 'utf-8'))
    return json && typeof json === 'object' && !Array.isArray(json) ? json : {}
  } catch {
    return {}
  }
}

function writeGuideSeededMarker() {
  writeFileSync(defaultsFilePath(), JSON.stringify({ ...readDefaults(), guideSeededAt: Date.now() }, null, 2), 'utf-8')
}

/**
 * Seed the default guide row, at most once per install. Returns true when a row
 * was written. Never throws on a bad store: the caller (app-ready) must not be
 * broken by it, and an unwritten marker means the next launch retries.
 */
export function seedDefaultGuideJob() {
  const root = ensureDataRoot()
  const marked = readDefaults().guideSeededAt != null
  // Marker + an existing store ⇒ this install already decided about the guide.
  if (marked && existsSync(pluginJobsFilePath())) return false
  try {
    upsertPluginJob({
      id: GUIDE_JOB_ID,
      kind: 'agent',
      pluginSlug: 'automation',
      name: GUIDE_JOB_NAME,
      nameKey: GUIDE_JOB_NAME_KEY,
      goal: guideGoal(root),
      // No `timeZone` key on purpose: the fire engine then uses the machine's
      // local zone, which is what a shipped default must do (#183).
      schedule: { kind: 'daily', dailyAt: GUIDE_DAILY_AT },
      enabled: true,
      permissionMode: { approvals: 'skip' },
    })
  } catch (err) {
    console.warn('[automation] guide seed failed; retrying next launch:', err && err.message)
    return false
  }
  writeGuideSeededMarker()
  return true
}

/**
 * True when this install has never had a conversation. Read LOCALLY (zero host
 * calls): `<dataRoot>/sessions/index.json` is the SessionIndex from
 * apps/desktop/src/main/session/store.ts, and the only field that proves a user
 * message was sent is `firstMessageAt` — a row without it is an attach-before-send
 * placeholder (`draft: true`) that the host sweeps as empty. A missing/corrupt
 * file ⇒ EMPTY: that is the safe direction, because a wrongly-skipped guide is
 * exactly the #186-2 bug (a teaching turn that never happened), while a
 * wrongly-fired one is still just a teaching turn.
 */
export function mainChatLooksEmpty(dataRoot) {
  try {
    const json = JSON.parse(readFileSync(join(dataRoot, 'sessions', 'index.json'), 'utf-8'))
    const items = Array.isArray(json?.items) ? json.items : []
    return !items.some((it) => it && typeof it.firstMessageAt === 'number' && it.draft !== true)
  } catch {
    return true
  }
}

/**
 * Arm the ONE first-run catch-up for a brand-new profile (#186-2). Deliberately
 * not a fake schedule and not a same-tick fire: a single timer, cleared on
 * teardown, whose callback is the same `fireAgentJob` the 15s tick uses — its
 * in-flight guard and `lastRunAt` claim are what make a double fire impossible.
 */
function armGuideFirstRun() {
  if (_guideFirstRunTimer) return
  let root
  try {
    root = ensureDataRoot()
  } catch {
    return
  }
  if (!mainChatLooksEmpty(root)) return
  _guideFirstRunTimer = setTimeout(() => {
    _guideFirstRunTimer = null
    Promise.resolve(fireAgentJob(GUIDE_JOB_ID)).catch(() => {})
  }, GUIDE_FIRST_RUN_DELAY_MS)
}

function disarmGuideFirstRun() {
  if (!_guideFirstRunTimer) return
  clearTimeout(_guideFirstRunTimer)
  _guideFirstRunTimer = null
}

// ── Fire logic (ported from scheduler.ts; host services via bridge.host.call) ──

/**
 * #183: every automation fire lands in the MAIN chat (`main`), so unattended
 * work shows up in one place. The old `plugin_sess_<jobId>_<ts>` id is therefore
 * unreachable for NEW fires; that prefix only survives as the shape of rows
 * already on disk (see healStalePluginRuns).
 *
 * The host's fixed main-chat id (mirrors renderer `state/mainChat.ts`). This is
 * load-bearing twice: the run must reach the main transcript, and
 * `ensureSessionDir` must NOT receive a `firstMessage` (a firstMessage RETITLES
 * the session — the main row has to stay named 「Fatiao」).
 */
export const MAIN_CHAT_ID = 'main'

/** Mirrors session/paths.ts mainChatId: `default` → `main`, else `main_<botId>`. */
function mainChatId(botId) {
  const safe = normalizeBotId(botId)
  return safe === DEFAULT_BOT_ID ? MAIN_CHAT_ID : `main_${safe}`
}

/** Fresh, bot-tagged session id for `targetSession:'new'` fires. */
function genAutoSessionId(botId) {
  const rnd = Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, '0')
  return `auto_${normalizeBotId(botId)}_${Date.now().toString(36)}_${rnd}`
}

/** Where one job's run lands (#250). */
function jobSessionIdFor(job) {
  const botId = normalizeBotId(job.botId)
  return job.targetSession === 'new' ? genAutoSessionId(botId) : mainChatId(botId)
}

/**
 * The owning bot's `defaultModel` (#250), read LOCALLY from
 * `<dataRoot>/bots/bots.json` — the same file `bots/store.ts` owns; packs have no
 * host service for it. Missing / malformed / no model ⇒ null (follow the host
 * default), never a throw: a bot without a model must not cost the fire.
 */
function botDefaultModel(botId) {
  try {
    const json = JSON.parse(readFileSync(join(_dataRoot, 'bots', 'bots.json'), 'utf-8'))
    const rows = Array.isArray(json?.bots) ? json.bots : []
    const rec = rows.find((b) => b && b.id === botId)
    const m = rec && rec.defaultModel
    if (!m || typeof m.providerId !== 'string' || typeof m.modelId !== 'string') return null
    return { providerId: m.providerId, modelId: m.modelId }
  } catch {
    return null
  }
}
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
 * Fire one plugin job: validate the tool still exists in the pack (via the
 * getPluginToolDef host service), invoke it under the main-chat session. Plugin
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
    // #250 — the job's bot decides WHERE the run lands (its own main chat, or a
    // fresh session tagged with it); #183's rule still holds: no firstMessage,
    // because that would retitle the bot's main chat.
    const botId = normalizeBotId(job.botId)
    const sessionId = jobSessionIdFor(job)
    const ensured = await hostCall('ensureSessionDir', { sessionId, botId })
    // 'main' is never deletable, so this only guards the host contract: a
    // recreated id would still have to be the one the run row records.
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
 * Fire one agent job: run the job's goal in the MAIN chat with its stored
 * permission mode and `hiddenUserTurn` (the trigger prompt stays out of the chat
 * surface; the assistant's output shows as usual). Mirrors fireAutomation's
 * claim-before-await + finalize, writing runs via recordPluginRun.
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
    // #250 — the fire belongs to the job's bot: its own main chat (or a fresh
    // session tagged with it), its botId on the run, and its default model when
    // the job carries no explicit override.
    const botId = normalizeBotId(job.botId)
    const sessionId = jobSessionIdFor(job)
    const permissionMode = job.permissionMode ?? { approvals: 'skip' }
    const ensured = await hostCall('ensureSessionDir', { sessionId, permissionMode, botId })
    // Tombstoned id → ensureSessionDir returns a fresh one; the run must use it
    // (see firePluginJob).
    const runSessionId = ensured && typeof ensured.sessionId === 'string' ? ensured.sessionId : sessionId
    recordPluginRun(jobId, { at, status: 'running', sessionId: runSessionId })
    patchPluginJob(jobId, { lastRunAt: at })
    if (job.schedule.kind === 'once') {
      patchPluginJob(jobId, { enabled: false })
    }

    // hiddenUserTurn: the chat surface skips this run's trigger prompt (the user
    // bubble), the assistant's answer still lands in the main chat (#183 §1).
    const runOpts = { sessionId: runSessionId, goal: goalStr, permissionMode, hiddenUserTurn: true, botId }
    if (job.modelOverride) {
      runOpts.modelOverride = job.modelOverride
    } else {
      const botModel = botDefaultModel(botId)
      if (botModel) runOpts.modelOverride = botModel
    }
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
    _tickCount += 1
    // #177: no proactive beat here any more — the tick only schedules jobs.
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
  _tickCount = 0
  tick()
  _timer = setInterval(tick, 15_000)
}

export function stopTick() {
  if (_timer) {
    clearInterval(_timer)
    _timer = null
  }
}
