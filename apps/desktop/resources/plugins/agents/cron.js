// cron.js — THIS agent's own scheduled jobs (one store per agent).
//
//   data/agents/<agentId>/jobs.json
//   { version: 1, nextNum, jobs: [ { id, name, prompt, schedule, enabled,
//     createdAt, lastRunAt, target, runs } ] }
//
// Isolation is the whole point (mirror of memory.js): everything here is keyed
// by `agentId` and nothing by `sessionId`, so one agent's jobs never leak into
// another's store. A job remembers WHERE it was created (`target`, copied from
// the calling session) and fires an agent turn back into that same chat; the
// tick that decides "is it due" lives in backend.js — this module is pure
// storage + schedule math, with no I/O beyond its own file.
//
// Why JSON + atomic tmp/rename rather than the automation pack's host job
// tables: the store is tiny (caps below), both seats (Electron main and the
// sandbox worker) read it, and the pack's usual atomic write is enough — worst
// case is one lost run row when two runs of the SAME agent finish at the same
// instant. Ids are `c<n>` per agent and the counter only ever moves forward, so
// a deleted job's id is never handed to a different job.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { isSafeSkillSlug } from './skillpaths.js'

/** Hard floor for interval schedules (mirror of automation's MIN_PLUGIN_INTERVAL_MS). */
export const MIN_INTERVAL_MS = 60_000

export const SCHEDULE_KINDS = ['interval', 'daily', 'weekly', 'once']

/** Hard cap: a chatty agent must not turn its notes into a job farm. */
export const MAX_JOBS_PER_AGENT = 20
export const MAX_NAME_CHARS = 200
export const MAX_PROMPT_CHARS = 4000

/** How many run rows one job keeps (oldest fall off the front). */
export const RUNS_HISTORY = 20

/** daily/weekly: fire at most this late, else the occurrence is "missed". */
export const GRACE_MS = 60 * 60 * 1000

/** interval/once: a run may start this late and still fire. */
export const ONCE_GRACE_MS = 24 * 60 * 60 * 1000

const RUN_STATUSES = ['ok', 'fail', 'skipped', 'running']

function str(v) {
  return typeof v === 'string' ? v : ''
}

function fail(message, code) {
  const err = new Error(message)
  if (code) err.code = code
  throw err
}

function jobNum(id) {
  const m = /^c(\d+)$/.exec(str(id))
  const n = m ? Number(m[1]) : 0
  return Number.isFinite(n) && n > 0 ? n : 0
}

function highestJobNum(jobs) {
  let max = 0
  for (const j of Array.isArray(jobs) ? jobs : []) max = Math.max(max, jobNum(j?.id))
  return max
}

/** `data/agents/<agentId>/jobs.json` — jailed to the agent's own tree. */
export function jobsFile(dataDir, agentId) {
  const id = str(agentId)
  if (!isSafeSkillSlug(id)) fail(`invalid agent id: ${JSON.stringify(agentId)}`, 'E_AGENT_ID')
  return join(String(dataDir), 'agents', id, 'jobs.json')
}

// ── schedule normalization ─────────────────────────────────────────────────

function pad2(n) {
  return String(n).padStart(2, '0')
}

/** `HH:MM`, hour 0–23, minute 0–59; returns `{h, mi, text}` or null. */
function parseHHMM(raw) {
  const s = str(raw)
  if (!/^\d{1,2}:\d{2}$/.test(s)) return null
  const [hs, ms] = s.split(':')
  const h = Number(hs)
  const mi = Number(ms)
  if (!Number.isInteger(h) || h < 0 || h > 23) return null
  if (!Number.isInteger(mi) || mi < 0 || mi > 59) return null
  return { h, mi, text: `${pad2(h)}:${pad2(mi)}` }
}

/**
 * Returns a normalized schedule or `null` for anything unusable. The interval
 * floor is enforced by clamping UP (never down); weekly days are deduped and
 * sorted; `once` keeps a canonical ISO instant.
 */
export function normalizeSchedule(raw) {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null
  if (!r) return null
  switch (r.kind) {
    case 'interval': {
      if (typeof r.intervalMs !== 'number' || !Number.isFinite(r.intervalMs) || r.intervalMs <= 0) return null
      return { kind: 'interval', intervalMs: Math.max(Math.trunc(r.intervalMs), MIN_INTERVAL_MS) }
    }
    case 'daily': {
      const t = parseHHMM(r.dailyAt)
      return t ? { kind: 'daily', dailyAt: t.text } : null
    }
    case 'weekly': {
      const t = parseHHMM(r.at)
      if (!t) return null
      const days = Array.isArray(r.days) ? r.days : []
      const set = new Set()
      for (const d of days) {
        if (typeof d !== 'number' || !Number.isInteger(d) || d < 0 || d > 6) continue
        set.add(d)
      }
      if (set.size === 0) return null
      return { kind: 'weekly', days: [...set].sort((a, b) => a - b), at: t.text }
    }
    case 'once': {
      const s = str(r.at)
      // Require a real ISO datetime, not a bare date or a lenient parse.
      if (!/^\d{4}-\d{2}-\d{2}T/.test(s)) return null
      const ms = Date.parse(s)
      if (!Number.isFinite(ms)) return null
      return { kind: 'once', at: new Date(ms).toISOString() }
    }
    default:
      return null
  }
}

// ── record normalization ───────────────────────────────────────────────────

function normalizeTarget(raw) {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return {
    channel: str(r.channel),
    botId: str(r.botId),
    peerKey: str(r.peerKey),
    chatId: str(r.chatId),
    messageThreadId: Math.trunc(Number(r.messageThreadId)) || 0,
    chatType: str(r.chatType),
  }
}

function normalizeRun(raw) {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null
  if (!r) return null
  const at = Math.trunc(Number(r.at))
  if (!Number.isFinite(at) || at <= 0) return null
  const status = RUN_STATUSES.includes(str(r.status)) ? str(r.status) : 'fail'
  const out = { at, status }
  if (str(r.message)) out.message = str(r.message).slice(0, 1000)
  if (str(r.sessionId)) out.sessionId = str(r.sessionId)
  return out
}

/**
 * Normalizes one stored/created job; unknown keys are dropped, strings are
 * clamped. An empty prompt is a hard error (`E_JOB_PROMPT`) and an unusable
 * schedule is a hard error (`E_JOB_SCHEDULE`) — readers catch and drop those
 * rows instead of throwing.
 */
export function normalizeJob(raw, fallbackId = '') {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const prompt = str(r.prompt).trim()
  if (!prompt) fail('定时任务的指令不能为空', 'E_JOB_PROMPT')
  const schedule = normalizeSchedule(r.schedule)
  if (!schedule) fail('定时规则无效', 'E_JOB_SCHEDULE')
  const runs = (Array.isArray(r.runs) ? r.runs : []).map(normalizeRun).filter(Boolean)
  return {
    id: str(r.id) || str(fallbackId),
    name: str(r.name).trim().slice(0, MAX_NAME_CHARS),
    prompt: prompt.slice(0, MAX_PROMPT_CHARS),
    schedule,
    enabled: r.enabled !== false,
    createdAt: Number(r.createdAt) || 0,
    lastRunAt: Number(r.lastRunAt) || 0,
    target: normalizeTarget(r.target),
    runs: runs.slice(Math.max(runs.length - RUNS_HISTORY, 0)),
  }
}

// ── store ──────────────────────────────────────────────────────────────────

/** Reads one agent's store; a missing or corrupt file reads as empty. */
export function readAgentJobs(dataDir, agentId) {
  const file = jobsFile(dataDir, agentId)
  let raw = null
  try {
    raw = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
  } catch {
    raw = null
  }
  const list = Array.isArray(raw?.jobs) ? raw.jobs : []
  const seen = new Set()
  const jobs = []
  for (const item of list) {
    let job = null
    try {
      job = normalizeJob(item)
    } catch {
      job = null
    }
    if (!job || !job.id || seen.has(job.id)) continue
    seen.add(job.id)
    jobs.push(job)
  }
  const persisted = Math.trunc(Number(raw?.nextNum))
  const nextNum = Math.max(Number.isFinite(persisted) ? persisted : 0, highestJobNum(jobs) + 1, 1)
  return { version: 1, nextNum, jobs }
}

function writeAgentJobs(dataDir, agentId, doc) {
  const file = jobsFile(dataDir, agentId)
  mkdirSync(dirname(file), { recursive: true })
  const jobs = (Array.isArray(doc?.jobs) ? doc.jobs : []).map((j) => normalizeJob(j)).filter(Boolean)
  const nextNum = Math.max(
    Math.trunc(Number(doc?.nextNum)) || 0,
    readAgentJobs(dataDir, agentId).nextNum,
    highestJobNum(jobs) + 1,
    1,
  )
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify({ version: 1, nextNum, jobs }, null, 2), 'utf8')
  renameSync(tmp, file)
  return { version: 1, nextNum, jobs }
}

export function listAgentJobs(dataDir, agentId) {
  return readAgentJobs(dataDir, agentId).jobs
}

export function getAgentJob(dataDir, agentId, jobId) {
  const id = str(jobId)
  if (!id) return null
  return readAgentJobs(dataDir, agentId).jobs.find((j) => j.id === id) || null
}

function nextJobId(jobs, nextNum) {
  const used = new Set((Array.isArray(jobs) ? jobs : []).map((j) => str(j.id)))
  let n = Math.max(Math.trunc(Number(nextNum)) || 0, highestJobNum(jobs) + 1, 1)
  while (used.has(`c${n}`)) n++
  return `c${n}`
}

/** Creates a job. `prompt` is required; interval jobs seed `lastRunAt` (one full interval to first fire). */
export function addAgentJob(dataDir, agentId, input) {
  const doc = readAgentJobs(dataDir, agentId)
  if (doc.jobs.length >= MAX_JOBS_PER_AGENT) {
    fail(`该智能体的定时任务已达上限（${MAX_JOBS_PER_AGENT} 个）`, 'E_JOBS_FULL')
  }
  const src = input && typeof input === 'object' ? input : {}
  const schedule = normalizeSchedule(src.schedule)
  if (!schedule) fail('定时规则无效', 'E_JOB_SCHEDULE')
  const id = nextJobId(doc.jobs, doc.nextNum)
  const job = normalizeJob({ ...src, schedule, id: '', createdAt: Date.now() }, id)
  if (schedule.kind === 'interval') job.lastRunAt = Date.now()
  writeAgentJobs(dataDir, agentId, { nextNum: jobNum(job.id) + 1, jobs: [...doc.jobs, job] })
  return job
}

/** Updates one job in place; `id`/`createdAt` are immutable, `target` merges. */
export function updateAgentJob(dataDir, agentId, jobId, patch) {
  const doc = readAgentJobs(dataDir, agentId)
  const idx = doc.jobs.findIndex((j) => j.id === str(jobId))
  if (idx < 0) fail(`定时任务不存在：${jobId}`, 'E_JOB_NOT_FOUND')
  const prev = doc.jobs[idx]
  const p = patch && typeof patch === 'object' ? patch : {}
  let schedule = prev.schedule
  if (Object.hasOwn(p, 'schedule')) {
    schedule = normalizeSchedule(p.schedule)
    if (!schedule) fail('定时规则无效', 'E_JOB_SCHEDULE')
  }
  const target = p.target === undefined ? prev.target : { ...prev.target, ...normalizeTarget(p.target) }
  const merged = normalizeJob({ ...prev, ...p, id: prev.id, createdAt: prev.createdAt, schedule, target }, prev.id)
  const jobs = doc.jobs.slice()
  jobs[idx] = merged
  writeAgentJobs(dataDir, agentId, { nextNum: doc.nextNum, jobs })
  return merged
}

export function removeAgentJob(dataDir, agentId, jobId) {
  const doc = readAgentJobs(dataDir, agentId)
  const idx = doc.jobs.findIndex((j) => j.id === str(jobId))
  if (idx < 0) fail(`定时任务不存在：${jobId}`, 'E_JOB_NOT_FOUND')
  const [removed] = doc.jobs.splice(idx, 1)
  writeAgentJobs(dataDir, agentId, { nextNum: doc.nextNum, jobs: doc.jobs })
  return removed
}

/**
 * Appends one run row (capped at RUNS_HISTORY) and moves `lastRunAt` to the
 * entry's instant — the tick's "one fire per job per tick" guarantee.
 * entry = { at, status, message?, sessionId? }.
 */
export function recordAgentJobRun(dataDir, agentId, jobId, entry) {
  const doc = readAgentJobs(dataDir, agentId)
  const idx = doc.jobs.findIndex((j) => j.id === str(jobId))
  if (idx < 0) fail(`定时任务不存在：${jobId}`, 'E_JOB_NOT_FOUND')
  const prev = doc.jobs[idx]
  const src = entry && typeof entry === 'object' ? entry : {}
  const at = Math.trunc(Number(src.at)) > 0 ? Math.trunc(Number(src.at)) : Date.now()
  const status = RUN_STATUSES.includes(str(src.status)) ? str(src.status) : 'ok'
  const run = { at, status }
  if (str(src.message)) run.message = str(src.message).slice(0, 1000)
  if (str(src.sessionId)) run.sessionId = str(src.sessionId)
  const runs = [...prev.runs, run].slice(-RUNS_HISTORY)
  const updated = { ...prev, runs, lastRunAt: at }
  const jobs = doc.jobs.slice()
  jobs[idx] = updated
  writeAgentJobs(dataDir, agentId, { nextNum: doc.nextNum, jobs })
  return updated
}

// ── occurrence math (local wall-clock for daily/weekly, instant for once) ──

/** Local timestamp for a calendar date at hh:mm (Asia/Shanghai: no DST gap). */
function localAt(ms, h, mi) {
  const d = new Date(ms)
  d.setHours(h, mi, 0, 0)
  return d.getTime()
}

function scheduleOf(job) {
  return job && typeof job === 'object' && job.schedule && typeof job.schedule === 'object'
    ? job.schedule
    : null
}

/** The most recent occurrence ≤ now, or `null` when the schedule has none yet. */
export function lastDueAt(job, now) {
  const s = scheduleOf(job)
  if (!s) return null
  const t = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const floor = Number(job?.createdAt) > 0 ? Number(job.createdAt) : 0
  switch (s.kind) {
    case 'interval': {
      const base = Number(job?.lastRunAt) > 0 ? Number(job.lastRunAt) : 0
      if (base <= 0) return null
      const iv = Math.max(Number(s.intervalMs) || 0, MIN_INTERVAL_MS)
      const k = Math.floor((t - base) / iv)
      return k >= 1 ? base + k * iv : null
    }
    case 'daily': {
      const p = parseHHMM(s.dailyAt)
      if (!p) return null
      let cand = localAt(t, p.h, p.mi)
      if (cand > t) cand -= 24 * 60 * 60 * 1000
      if (cand < floor) return null
      return cand
    }
    case 'weekly': {
      const p = parseHHMM(s.at)
      const days = Array.isArray(s.days) ? s.days : []
      if (!p || days.length === 0) return null
      for (let back = 0; back <= 7; back++) {
        const d = new Date(t)
        d.setDate(d.getDate() - back)
        d.setHours(p.h, p.mi, 0, 0)
        if (!days.includes(d.getDay())) continue
        const cand = d.getTime()
        if (cand > t) continue
        return cand < floor ? null : cand
      }
      return null
    }
    case 'once': {
      const ms = Date.parse(str(s.at))
      if (!Number.isFinite(ms)) return null
      return ms <= t ? ms : null
    }
    default:
      return null
  }
}

/** Strictly the next occurrence after now (for the UI); `null` for a spent/disabled `once`. */
export function nextRunAtAfter(job, now) {
  const s = scheduleOf(job)
  if (!s) return null
  const t = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  switch (s.kind) {
    case 'interval': {
      const iv = Math.max(Number(s.intervalMs) || 0, MIN_INTERVAL_MS)
      const base = Number(job?.lastRunAt) > 0 ? Number(job.lastRunAt) : t
      if (base > t) return base
      const k = Math.floor((t - base) / iv) + 1
      return base + k * iv
    }
    case 'daily': {
      const p = parseHHMM(s.dailyAt)
      if (!p) return null
      const today = localAt(t, p.h, p.mi)
      if (today > t) return today
      const d = new Date(t)
      d.setDate(d.getDate() + 1)
      d.setHours(p.h, p.mi, 0, 0)
      return d.getTime()
    }
    case 'weekly': {
      const p = parseHHMM(s.at)
      const days = Array.isArray(s.days) ? s.days : []
      if (!p || days.length === 0) return null
      for (let fwd = 0; fwd <= 7; fwd++) {
        const d = new Date(t)
        d.setDate(d.getDate() + fwd)
        d.setHours(p.h, p.mi, 0, 0)
        if (!days.includes(d.getDay())) continue
        const cand = d.getTime()
        if (cand > t) return cand
      }
      return null
    }
    case 'once': {
      const ms = Date.parse(str(s.at))
      if (!Number.isFinite(ms)) return null
      if (job?.enabled === false) return null
      return ms > t ? ms : null
    }
    default:
      return null
  }
}

/**
 * Exact due gate. A job fires only when it is enabled, the schedule already has
 * an occurrence at or before now, that occurrence is newer than the last run,
 * and the run is not too late. Grace per kind: daily/weekly get GRACE_MS after
 * the occurrence; `once` gets ONCE_GRACE_MS; `interval` gets one full interval,
 * because "the period has elapsed" IS the due condition there — a 3-day interval
 * job must still fire once when a sleeping machine wakes up.
 */
export function isDue(job, now) {
  if (!job || job.enabled !== true) return false
  const t = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const due = lastDueAt(job, t)
  if (due == null) return false
  if (!(due > (Number(job.lastRunAt) || 0))) return false
  const s = scheduleOf(job)
  const kind = s?.kind
  const grace =
    kind === 'interval'
      ? Math.max(Number(s.intervalMs) || 0, MIN_INTERVAL_MS)
      : kind === 'once'
        ? ONCE_GRACE_MS
        : GRACE_MS
  return t - due <= grace
}

/**
 * The occurrence a job has already MISSED (older than its grace window), or
 * `null` when there is nothing stale to report. The tick records exactly ONE
 * `skipped` row for it so a closed laptop never fires a storm, while the miss
 * stays visible in the run history. Kept here (not in backend.js) so the due
 * gate and the miss gate can never drift apart.
 */
export function missedAt(job, now) {
  if (!job || job.enabled !== true) return null
  const t = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const due = lastDueAt(job, t)
  if (due == null || !(due > (Number(job.lastRunAt) || 0))) return null
  return isDue(job, t) ? null : due
}

// ── human text ─────────────────────────────────────────────────────────────

function localStamp(ms) {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function humanInterval(ms, lang) {
  const hours = ms / 3_600_000
  if (Number.isInteger(hours)) {
    return lang === 'en' ? `every ${hours} hour${hours === 1 ? '' : 's'}` : `每 ${hours} 小时`
  }
  const raw = ms / 60_000
  const mins = Number.isInteger(raw) ? raw : Math.round(raw * 10) / 10
  return lang === 'en' ? `every ${mins} minute${mins === 1 ? '' : 's'}` : `每 ${mins} 分钟`
}

const DAY_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
const DAY_EN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

/** Bilingual human text for a schedule (zh default). */
export function describeSchedule(schedule, lang = 'zh') {
  const en = lang === 'en'
  const s = normalizeSchedule(schedule)
  if (!s) return en ? 'Invalid schedule' : '无效的定时规则'
  switch (s.kind) {
    case 'interval':
      return humanInterval(s.intervalMs, en ? 'en' : 'zh')
    case 'daily':
      return en ? `Daily at ${s.dailyAt}` : `每天 ${s.dailyAt}`
    case 'weekly': {
      const names = s.days.map((d) => (en ? DAY_EN[d] : DAY_ZH[d]))
      return en ? `Weekly on ${names.join(', ')} at ${s.at}` : `每${names.join('、')} ${s.at}`
    }
    case 'once':
      return en ? `Once at ${localStamp(Date.parse(s.at))}` : `单次 ${localStamp(Date.parse(s.at))}`
    default:
      return en ? 'Invalid schedule' : '无效的定时规则'
  }
}
