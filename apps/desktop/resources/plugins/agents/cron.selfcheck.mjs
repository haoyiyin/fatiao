// cron.selfcheck.mjs — the per-agent cron store (cron.js), offline.
//
// Every check drives the store with an explicit temp dataDir: no pack copy, no
// real dataRoot, no network. Paths resolve from import.meta.url (the whole-tree
// harness runs this file from the repo root, so process.cwd() must stay
// irrelevant). The due/occurrence math is exercised with crafted clocks so the
// grace boundary is asserted from BOTH sides (a check that cannot pass when the
// gate or the interval floor is removed).
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  GRACE_MS,
  MAX_JOBS_PER_AGENT,
  MAX_NAME_CHARS,
  MAX_PROMPT_CHARS,
  MIN_INTERVAL_MS,
  ONCE_GRACE_MS,
  RUNS_HISTORY,
  SCHEDULE_KINDS,
  addAgentJob,
  describeSchedule,
  getAgentJob,
  isDue,
  jobsFile,
  lastDueAt,
  listAgentJobs,
  nextRunAtAfter,
  normalizeJob,
  normalizeSchedule,
  readAgentJobs,
  recordAgentJobRun,
  removeAgentJob,
  updateAgentJob,
} from './cron.js'

const here = dirname(fileURLToPath(import.meta.url))

let pass = 0
let fail = 0
function check(name, fn) {
  try {
    fn()
    pass++
    console.log('ok -', name)
  } catch (e) {
    fail++
    console.error('FAIL -', name + ':', e && e.message ? e.message : e)
  }
}

const root = mkdtempSync(join(tmpdir(), 'fatiao-cron-'))
let seq = 0
/** One isolated dataDir per check, so a failure can never bleed into the next. */
function freshData() {
  seq++
  const d = join(root, `data-${seq}`)
  mkdirSync(d, { recursive: true })
  return d
}
/** A normalized job for the pure-math checks. */
function mkJob(over) {
  return normalizeJob(
    { id: 'c1', prompt: 'p', schedule: { kind: 'interval', intervalMs: 60_000 }, enabled: true, createdAt: 1, lastRunAt: 0, ...over },
    'c1',
  )
}
/** Local wall-clock instant (the box is Asia/Shanghai: no DST). */
const local = (y, mo, d, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi, 0, 0).getTime()
const DAY = 24 * 60 * 60 * 1000
const isoStamp = (iso) => {
  const d = new Date(Date.parse(iso))
  const p2 = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`
}
const code = (c) => (e) => e && e.code === c

try {
  // ── 1. file location + id jail ─────────────────────────────────────────
  check('jobsFile lives inside the agent tree and refuses unsafe ids', () => {
    const d = freshData()
    assert.equal(jobsFile(d, 'a1'), join(d, 'agents', 'a1', 'jobs.json'))
    assert.throws(() => jobsFile(d, '../x'), /invalid agent id/)
    assert.throws(() => jobsFile(d, ''), /invalid agent id/)
    assert.throws(() => listAgentJobs(d, 'a b'), /invalid agent id/)
    assert.throws(() => readAgentJobs(d, 'a/1'), /invalid agent id/)
  })

  // ── 2. create / list / get round-trip ──────────────────────────────────
  check('create/list/get round-trip a job with defaults and a copied target', () => {
    const d = freshData()
    const a = addAgentJob(d, 'a1', {
      prompt: '  每日简报  ',
      schedule: { kind: 'daily', dailyAt: '09:00' },
      target: { channel: 'telegram', botId: 'b1', peerKey: 'p1', chatId: '42', messageThreadId: 3, chatType: 'private' },
    })
    assert.equal(a.id, 'c1')
    assert.equal(a.prompt, '每日简报', 'the prompt is trimmed')
    assert.equal(a.name, '')
    assert.equal(a.enabled, true)
    assert.equal(a.lastRunAt, 0, 'daily jobs are not seeded')
    assert.equal(a.schedule.kind, 'daily')
    assert.equal(a.schedule.dailyAt, '09:00')
    assert.equal(a.target.channel, 'telegram')
    assert.equal(a.target.botId, 'b1')
    assert.equal(a.target.peerKey, 'p1')
    assert.equal(a.target.chatId, '42')
    assert.equal(a.target.messageThreadId, 3)
    assert.equal(a.target.chatType, 'private')
    assert.deepEqual(a.runs, [])
    assert.ok(a.createdAt > 0)
    assert.equal(listAgentJobs(d, 'a1').length, 1)
    assert.equal(getAgentJob(d, 'a1', 'c1').prompt, '每日简报')
    assert.equal(getAgentJob(d, 'a1', 'c9'), null)
    const onDisk = JSON.parse(readFileSync(jobsFile(d, 'a1'), 'utf8'))
    assert.equal(onDisk.version, 1)
    assert.equal(onDisk.nextNum, 2)
    assert.equal(onDisk.jobs.length, 1)
    assert.deepEqual(readdirSync(join(d, 'agents', 'a1')).filter((f) => f.includes('.tmp')), [], 'no temp file survives')
  })

  // ── 3. monotonic ids ───────────────────────────────────────────────────
  check('ids are monotonic per agent and never reused after a delete', () => {
    const d = freshData()
    const c1 = addAgentJob(d, 'a1', { prompt: 'one', schedule: { kind: 'interval', intervalMs: 60_000 } })
    const c2 = addAgentJob(d, 'a1', { prompt: 'two', schedule: { kind: 'interval', intervalMs: 60_000 } })
    assert.equal(c1.id, 'c1')
    assert.equal(c2.id, 'c2')
    assert.equal(removeAgentJob(d, 'a1', 'c1').id, 'c1')
    const c3 = addAgentJob(d, 'a1', { prompt: 'three', schedule: { kind: 'interval', intervalMs: 60_000 } })
    assert.equal(c3.id, 'c3', 'a deleted id is never handed out again')
    assert.equal(getAgentJob(d, 'a1', 'c1'), null)
    assert.equal(listAgentJobs(d, 'a1').length, 2)
    assert.equal(readAgentJobs(d, 'a1').nextNum, 4, 'the counter only moves forward')
  })

  // ── 4. update ──────────────────────────────────────────────────────────
  check('updateAgentJob merges a patch, keeps id/createdAt, and validates', () => {
    const d = freshData()
    const a = addAgentJob(d, 'a1', { prompt: 'keep me', name: 'old', schedule: { kind: 'daily', dailyAt: '08:00' }, target: { channel: 'telegram', botId: 'b1' } })
    const u = updateAgentJob(d, 'a1', a.id, { name: '夜间任务', enabled: false, schedule: { kind: 'interval', intervalMs: 1 } })
    assert.equal(u.id, a.id)
    assert.equal(u.createdAt, a.createdAt, 'createdAt is immutable')
    assert.equal(u.name, '夜间任务')
    assert.equal(u.enabled, false)
    assert.equal(u.prompt, 'keep me', 'untouched fields survive')
    assert.equal(u.target.channel, 'telegram', 'untouched target fields survive')
    assert.equal(u.schedule.intervalMs, MIN_INTERVAL_MS, 'the patch schedule is clamped on write')
    assert.equal(getAgentJob(d, 'a1', a.id).name, '夜间任务')
    assert.throws(() => updateAgentJob(d, 'a1', 'cX', {}), code('E_JOB_NOT_FOUND'))
    assert.throws(() => updateAgentJob(d, 'a1', a.id, { prompt: '   ' }), code('E_JOB_PROMPT'))
    assert.throws(() => updateAgentJob(d, 'a1', a.id, { schedule: { kind: 'weekly', days: [], at: '09:00' } }), code('E_JOB_SCHEDULE'))
    const longName = updateAgentJob(d, 'a1', a.id, { name: 'x'.repeat(MAX_NAME_CHARS + 50) })
    assert.equal(longName.name.length, MAX_NAME_CHARS, 'a long name is clamped, not rejected')
  })

  // ── 5. remove ──────────────────────────────────────────────────────────
  check('removeAgentJob returns the removed row and errors on a miss', () => {
    const d = freshData()
    const a = addAgentJob(d, 'a1', { prompt: 'gone', schedule: { kind: 'once', at: '2026-10-02T01:00:00.000Z' } })
    assert.throws(() => removeAgentJob(d, 'a1', 'c9'), code('E_JOB_NOT_FOUND'))
    const removed = removeAgentJob(d, 'a1', a.id)
    assert.equal(removed.prompt, 'gone')
    assert.equal(listAgentJobs(d, 'a1').length, 0)
    assert.equal(getAgentJob(d, 'a1', a.id), null)
  })

  // ── 6. caps + empty prompt ─────────────────────────────────────────────
  check('an empty prompt is rejected and the per-agent cap raises E_JOBS_FULL', () => {
    const d = freshData()
    assert.throws(() => addAgentJob(d, 'a1', { prompt: '   ', schedule: { kind: 'interval', intervalMs: 60_000 } }), code('E_JOB_PROMPT'))
    assert.throws(() => addAgentJob(d, 'a1', { prompt: 'x', schedule: { kind: 'nope' } }), code('E_JOB_SCHEDULE'))
    assert.equal(listAgentJobs(d, 'a1').length, 0, 'nothing half-written')
    for (let i = 0; i < MAX_JOBS_PER_AGENT; i++) {
      addAgentJob(d, 'a1', { prompt: `job ${i}`, schedule: { kind: 'interval', intervalMs: 60_000 } })
    }
    assert.equal(listAgentJobs(d, 'a1').length, MAX_JOBS_PER_AGENT)
    assert.throws(() => addAgentJob(d, 'a1', { prompt: 'over', schedule: { kind: 'interval', intervalMs: 60_000 } }), code('E_JOBS_FULL'))
    assert.equal(listAgentJobs(d, 'a1').length, MAX_JOBS_PER_AGENT)
    assert.equal(addAgentJob(d, 'a2', { prompt: 'other agent still free', schedule: { kind: 'interval', intervalMs: 60_000 } }).id, 'c1', 'the cap is per agent')
  })

  // ── 7. interval seeding ────────────────────────────────────────────────
  check('an interval job is seeded so its first fire is one full interval away', () => {
    const d = freshData()
    const before = Date.now()
    const j = addAgentJob(d, 'a1', { prompt: 'tick', schedule: { kind: 'interval', intervalMs: 3_600_000 } })
    const after = Date.now()
    assert.ok(j.lastRunAt >= before && j.lastRunAt <= after, 'lastRunAt ~= create time')
    assert.equal(lastDueAt(j, j.lastRunAt + 3_599_999), null, 'not due before the first interval elapsed')
    assert.equal(isDue(j, j.lastRunAt + 3_599_999), false)
    assert.equal(lastDueAt(j, j.lastRunAt + 3_600_000), j.lastRunAt + 3_600_000)
    assert.equal(isDue(j, j.lastRunAt + 3_600_000), true)
    assert.equal(nextRunAtAfter(j, j.lastRunAt), j.lastRunAt + 3_600_000)
  })

  // ── 8. schedule normalization matrix ───────────────────────────────────
  check('normalizeSchedule validates and normalizes every kind', () => {
    assert.deepEqual(normalizeSchedule({ kind: 'interval', intervalMs: 1 }), { kind: 'interval', intervalMs: MIN_INTERVAL_MS })
    assert.deepEqual(normalizeSchedule({ kind: 'interval', intervalMs: MIN_INTERVAL_MS + 1 }), { kind: 'interval', intervalMs: MIN_INTERVAL_MS + 1 })
    assert.equal(normalizeSchedule({ kind: 'interval', intervalMs: 0 }), null)
    assert.equal(normalizeSchedule({ kind: 'interval', intervalMs: -1 }), null)
    assert.equal(normalizeSchedule({ kind: 'interval', intervalMs: '60000' }), null, 'a string is not a number')
    assert.equal(normalizeSchedule({ kind: 'interval' }), null)

    assert.deepEqual(normalizeSchedule({ kind: 'daily', dailyAt: '09:00' }), { kind: 'daily', dailyAt: '09:00' })
    assert.deepEqual(normalizeSchedule({ kind: 'daily', dailyAt: '9:00' }), { kind: 'daily', dailyAt: '09:00' }, 'hour is zero-padded')
    assert.equal(normalizeSchedule({ kind: 'daily', dailyAt: '24:00' }), null, 'hour 24 is rejected')
    assert.equal(normalizeSchedule({ kind: 'daily', dailyAt: '23:60' }), null, 'minute 60 is rejected')
    assert.equal(normalizeSchedule({ kind: 'daily', dailyAt: '9:5' }), null)
    assert.equal(normalizeSchedule({ kind: 'daily', dailyAt: '09:00:00' }), null)
    assert.equal(normalizeSchedule({ kind: 'daily' }), null)

    assert.deepEqual(normalizeSchedule({ kind: 'weekly', days: [3, 1, 3, 1], at: '9:00' }), { kind: 'weekly', days: [1, 3], at: '09:00' }, 'days dedupe + sort')
    assert.equal(normalizeSchedule({ kind: 'weekly', days: [], at: '09:00' }), null, 'weekly needs a day')
    assert.equal(normalizeSchedule({ kind: 'weekly', days: [7], at: '09:00' }), null, 'day 7 is out of range')
    assert.equal(normalizeSchedule({ kind: 'weekly', days: [-1], at: '09:00' }), null)
    assert.equal(normalizeSchedule({ kind: 'weekly', days: ['1'], at: '09:00' }), null, 'days must be numbers')
    assert.equal(normalizeSchedule({ kind: 'weekly', days: [1], at: 'bogus' }), null)

    const once = normalizeSchedule({ kind: 'once', at: '2026-10-02T01:00:00.000Z' })
    assert.deepEqual(once, { kind: 'once', at: '2026-10-02T01:00:00.000Z' })
    assert.equal(normalizeSchedule({ kind: 'once', at: 'not a date' }), null)
    assert.equal(normalizeSchedule({ kind: 'once', at: '2026-10-02' }), null, 'a bare date is not an instant')
    assert.equal(normalizeSchedule({ kind: 'once', at: '' }), null)
    assert.equal(normalizeSchedule({ kind: 'once' }), null)

    assert.equal(normalizeSchedule({ kind: 'everywhere' }), null, 'unknown kind -> null')
    assert.equal(normalizeSchedule(null), null)
    assert.equal(normalizeSchedule('09:00'), null)
  })

  // ── 9. positive+negative control: the interval clamp does work ─────────
  check('positive+negative control: the interval floor really clamps', () => {
    assert.equal(normalizeSchedule({ kind: 'interval', intervalMs: 1 }).intervalMs, MIN_INTERVAL_MS)
    assert.notEqual(normalizeSchedule({ kind: 'interval', intervalMs: 1 }).intervalMs, 1, 'without the floor this would stay 1')
    assert.equal(normalizeSchedule({ kind: 'interval', intervalMs: MIN_INTERVAL_MS }).intervalMs, MIN_INTERVAL_MS)
    assert.equal(normalizeSchedule({ kind: 'interval', intervalMs: MIN_INTERVAL_MS + 123 }).intervalMs, MIN_INTERVAL_MS + 123, 'no clamping down')
    const d = freshData()
    const j = addAgentJob(d, 'a1', { prompt: 'fast', schedule: { kind: 'interval', intervalMs: 1 } })
    assert.equal(j.schedule.intervalMs, MIN_INTERVAL_MS, 'the clamp survives the store round-trip')
    assert.equal(nextRunAtAfter(j, j.lastRunAt) - j.lastRunAt, MIN_INTERVAL_MS, 'and drives the occurrence spacing')
  })

  // ── 10. run history ────────────────────────────────────────────────────
  check('run history is capped and recordAgentJobRun advances lastRunAt', () => {
    const d = freshData()
    const j = addAgentJob(d, 'a1', { prompt: 'history', schedule: { kind: 'interval', intervalMs: 60_000 } })
    let last = null
    const total = RUNS_HISTORY + 5
    for (let i = 0; i < total; i++) {
      last = recordAgentJobRun(d, 'a1', j.id, { at: 1_000 + i, status: i % 2 ? 'fail' : 'ok', message: `run ${i}`, sessionId: 's1' })
    }
    assert.equal(last.runs.length, RUNS_HISTORY, 'history is capped')
    assert.equal(last.lastRunAt, 1_000 + total - 1, 'lastRunAt follows the entry')
    assert.equal(last.runs[0].at, 1_000 + (total - RUNS_HISTORY), 'the oldest rows fall off')
    assert.equal(last.runs[last.runs.length - 1].at, 1_000 + total - 1)
    assert.equal(last.runs[last.runs.length - 1].status, 'ok')
    assert.equal(last.runs[last.runs.length - 1].sessionId, 's1')
    const persisted = JSON.parse(readFileSync(jobsFile(d, 'a1'), 'utf8'))
    assert.equal(persisted.jobs[0].runs.length, RUNS_HISTORY)
    assert.equal(persisted.jobs[0].lastRunAt, 1_000 + total - 1)
    assert.throws(() => recordAgentJobRun(d, 'a1', 'cX', { at: Date.now() }), code('E_JOB_NOT_FOUND'))
    const skipped = recordAgentJobRun(d, 'a1', j.id, { at: 9_999, status: 'skipped' })
    assert.equal(skipped.runs[skipped.runs.length - 1].status, 'skipped')
    assert.equal(skipped.lastRunAt, 9_999)
  })

  // ── 11. corrupt file heals ─────────────────────────────────────────────
  check('a corrupt jobs.json reads empty and the next write heals it', () => {
    const d = freshData()
    mkdirSync(join(d, 'agents', 'a1'), { recursive: true })
    writeFileSync(jobsFile(d, 'a1'), '{ this is not json', 'utf8')
    assert.deepEqual(readAgentJobs(d, 'a1').jobs, [])
    assert.equal(readAgentJobs(d, 'a1').nextNum, 1)
    assert.equal(listAgentJobs(d, 'a1').length, 0)
    const j = addAgentJob(d, 'a1', { prompt: 'heal', schedule: { kind: 'interval', intervalMs: 60_000 } })
    assert.equal(j.id, 'c1')
    const onDisk = JSON.parse(readFileSync(jobsFile(d, 'a1'), 'utf8'))
    assert.equal(onDisk.version, 1)
    assert.equal(onDisk.jobs.length, 1)
    assert.equal(onDisk.nextNum, 2)
    assert.equal(listAgentJobs(d, 'a1').length, 1)
  })

  // ── 12. per-agent isolation ────────────────────────────────────────────
  check('every store is per agent: A never sees or touches B', () => {
    const d = freshData()
    addAgentJob(d, 'a1', { prompt: 'A job', schedule: { kind: 'interval', intervalMs: 60_000 } })
    addAgentJob(d, 'a2', { prompt: 'B job 1', schedule: { kind: 'interval', intervalMs: 60_000 } })
    addAgentJob(d, 'a2', { prompt: 'B job 2', schedule: { kind: 'interval', intervalMs: 60_000 } })
    assert.equal(listAgentJobs(d, 'a1').length, 1)
    assert.equal(listAgentJobs(d, 'a2').length, 2)
    assert.equal(getAgentJob(d, 'a1', 'c1').prompt, 'A job', 'the shared id is A\'s own row, never B\'s')
    assert.ok(!JSON.stringify(listAgentJobs(d, 'a1')).includes('B job'), "A's list never carries B's data")
    assert.equal(getAgentJob(d, 'a1', 'c2'), null, 'a job that only exists for B is invisible to A')
    assert.throws(() => removeAgentJob(d, 'a1', 'c2'), code('E_JOB_NOT_FOUND'))
    assert.throws(() => updateAgentJob(d, 'a1', 'c2', { name: 'hijack' }), code('E_JOB_NOT_FOUND'))
    assert.equal(getAgentJob(d, 'a2', 'c2').prompt, 'B job 2', 'B still owns its own row')
    assert.ok(existsSync(jobsFile(d, 'a1')) && existsSync(jobsFile(d, 'a2')))
    assert.notEqual(jobsFile(d, 'a1'), jobsFile(d, 'a2'))
  })

  // ── 13. normalizeJob hygiene ───────────────────────────────────────────
  check('normalizeJob drops unknown keys and clamps strings/history', () => {
    const runs = Array.from({ length: RUNS_HISTORY + 7 }, (_, i) => ({ at: 1_000 + i, status: 'ok' }))
    const j = normalizeJob(
      { id: 'c7', bogus: 'nope', prompt: 'p'.repeat(MAX_PROMPT_CHARS + 500), name: 'n'.repeat(MAX_NAME_CHARS + 500), schedule: { kind: 'daily', dailyAt: '09:00' }, runs, createdAt: 5 },
      'zz',
    )
    assert.equal(Object.hasOwn(j, 'bogus'), false, 'unknown keys are dropped')
    assert.equal(j.id, 'c7')
    assert.equal(j.prompt.length, MAX_PROMPT_CHARS, 'prompt clamped')
    assert.equal(j.name.length, MAX_NAME_CHARS, 'name clamped')
    assert.equal(j.runs.length, RUNS_HISTORY, 'stored history trimmed')
    assert.equal(j.createdAt, 5)
    assert.equal(normalizeJob({ prompt: 'q', schedule: { kind: 'daily', dailyAt: '09:00' } }, 'fb').id, 'fb', 'fallback id is used when absent')
    assert.deepEqual(normalizeJob({ prompt: 'q', schedule: { kind: 'daily', dailyAt: '09:00' } }).runs, [])
    assert.equal(normalizeJob({ prompt: 'q', schedule: { kind: 'daily', dailyAt: '09:00' } }).enabled, true, 'defaults to enabled')
    assert.equal(normalizeJob({ prompt: 'q', schedule: { kind: 'daily', dailyAt: '09:00' }, enabled: false }).enabled, false)
  })

  // ── 14. interval occurrence math ───────────────────────────────────────
  check('nextRunAtAfter/lastDueAt for interval (strictly after, never before)', () => {
    const base = 1_700_000_000_000
    const j = mkJob({ schedule: { kind: 'interval', intervalMs: 60_000 }, lastRunAt: base, createdAt: 1 })
    assert.equal(lastDueAt(j, base), null, 'lastRunAt itself is not an occurrence')
    assert.equal(lastDueAt(j, base + 60_000), base + 60_000)
    assert.equal(lastDueAt(j, base + 125_000), base + 120_000, 'most recent multiple <= now')
    assert.equal(nextRunAtAfter(j, base), base + 60_000)
    assert.equal(nextRunAtAfter(j, base + 60_000), base + 120_000, 'strictly after now')
    const never = mkJob({ schedule: { kind: 'interval', intervalMs: 60_000 }, lastRunAt: 0 })
    assert.equal(lastDueAt(never, base), null, 'a never-run interval has no occurrence')
    assert.equal(nextRunAtAfter(never, base), base + 60_000)
  })

  // ── 15. once occurrence math ───────────────────────────────────────────
  check('nextRunAtAfter/lastDueAt for once, incl. an already-past instant', () => {
    const at = Date.parse('2026-06-15T01:00:00.000Z')
    const past = mkJob({ schedule: { kind: 'once', at: '2026-06-15T01:00:00.000Z' }, lastRunAt: 0, createdAt: 1 })
    assert.equal(lastDueAt(past, at + 30 * 60_000), at)
    assert.equal(isDue(past, at + 30 * 60_000), true, 'within ONCE_GRACE_MS it still fires')
    assert.equal(nextRunAtAfter(past, at + 30 * 60_000), null, 'no next occurrence for a spent once')
    assert.equal(isDue(past, at + ONCE_GRACE_MS + 1), false, 'too late: outside the once grace')
    const future = mkJob({ schedule: { kind: 'once', at: '2026-06-15T01:00:00.000Z' }, lastRunAt: 0, createdAt: 1 })
    assert.equal(nextRunAtAfter(future, at - 60_000), at)
    assert.equal(lastDueAt(future, at - 60_000), null)
    assert.equal(isDue(future, at - 60_000), false)
    const off = mkJob({ schedule: { kind: 'once', at: '2026-06-15T01:00:00.000Z' }, enabled: false })
    assert.equal(nextRunAtAfter(off, at - 60_000), null, 'a disabled once has no next run')
  })

  // ── 16. daily occurrence math ──────────────────────────────────────────
  check('daily math uses local wall clock, incl. a job created before today time', () => {
    const base = local(2026, 6, 15, 9, 0) // 2026-06-15 09:00 local
    const j = mkJob({ schedule: { kind: 'daily', dailyAt: '09:00' }, createdAt: base - 20 * 3_600_000, lastRunAt: 0 })
    assert.equal(lastDueAt(j, base - 3_600_000), null, "created after yesterday's time -> no occurrence yet")
    assert.equal(isDue(j, base - 3_600_000), false, 'NOT due until the next occurrence')
    assert.equal(lastDueAt(j, base + 60_000), base, "today's occurrence is due once its time passes")
    assert.equal(isDue(j, base + 60_000), true)
    assert.equal(nextRunAtAfter(j, base - 3_600_000), base, 'the UI shows the upcoming time')
    assert.equal(nextRunAtAfter(j, base + 1), base + DAY, 'after the time, next is tomorrow')
  })

  // ── 17. grace gate, both sides + a per-kind control ────────────────────
  check('positive+negative control: the daily grace boundary is exclusive past', () => {
    const base = local(2026, 6, 15, 9, 0)
    const j = mkJob({ schedule: { kind: 'daily', dailyAt: '09:00' }, createdAt: base - 3_600_000, lastRunAt: 0 })
    assert.equal(isDue(j, base + GRACE_MS), true, 'exactly at the boundary it is still due')
    assert.equal(isDue(j, base + GRACE_MS + 1), false, 'one millisecond later it is not')
    // Same lateness, interval kind: the wider ONCE_GRACE_MS window makes it due —
    // so it is really the per-kind grace gate deciding, not some other condition.
    const iv = mkJob({ schedule: { kind: 'interval', intervalMs: 3_600_000 }, lastRunAt: base - 3_600_000, createdAt: 1 })
    assert.equal(isDue(iv, base + GRACE_MS + 1), true, 'the interval window is wider')
    assert.equal(isDue(j, base - 1), false, 'before the occurrence, never due')
  })

  // ── 18. weekly occurrence math ─────────────────────────────────────────
  check('weekly math resolves the most recent matching weekday, past or next', () => {
    const base = local(2026, 6, 15, 9, 0)
    const dow = new Date(base).getDay()
    const j = mkJob({ schedule: { kind: 'weekly', days: [dow], at: '09:00' }, createdAt: base - 7 * DAY, lastRunAt: 0 })
    assert.equal(lastDueAt(j, base + 2 * DAY), base, 'the day has passed: the last occurrence is used')
    assert.equal(isDue(j, base + 2 * DAY), false, 'but 2 days late is outside the grace window')
    assert.equal(nextRunAtAfter(j, base + 2 * DAY), base + 7 * DAY, 'next week, same weekday')
    assert.equal(nextRunAtAfter(j, base), base + 7 * DAY, 'strictly after now')
    assert.equal(isDue(j, base + 60_000), true, 'a minute late is due')
  })

  // ── 19. isDue truth table ──────────────────────────────────────────────
  check('isDue: disabled, never-run and already-run jobs never fire', () => {
    const base = local(2026, 6, 15, 9, 0)
    const disabled = mkJob({ schedule: { kind: 'daily', dailyAt: '09:00' }, createdAt: base - DAY, lastRunAt: 0, enabled: false })
    assert.equal(isDue(disabled, base + 60_000), false, 'disabled jobs are skipped')
    const never = mkJob({ schedule: { kind: 'interval', intervalMs: 60_000 }, lastRunAt: 0 })
    assert.equal(isDue(never, Date.now()), false, 'an interval job with no lastRunAt has not started')
    const ran = mkJob({ schedule: { kind: 'daily', dailyAt: '09:00' }, createdAt: base - DAY, lastRunAt: base })
    assert.equal(isDue(ran, base + 60_000), false, 'already run for this occurrence')
    assert.equal(isDue(ran, base + DAY + 60_000), true, 'the next day it fires again')
  })

  // ── 20. describeSchedule ───────────────────────────────────────────────
  check('describeSchedule renders all four kinds in zh and en', () => {
    assert.equal(describeSchedule({ kind: 'interval', intervalMs: 60_000 }, 'zh'), '每 1 分钟')
    assert.equal(describeSchedule({ kind: 'interval', intervalMs: 60_000 }, 'en'), 'every 1 minute')
    assert.equal(describeSchedule({ kind: 'interval', intervalMs: 3_600_000 }, 'zh'), '每 1 小时')
    assert.equal(describeSchedule({ kind: 'interval', intervalMs: 7_200_000 }, 'en'), 'every 2 hours')
    assert.equal(describeSchedule({ kind: 'daily', dailyAt: '09:00' }, 'zh'), '每天 09:00')
    assert.equal(describeSchedule({ kind: 'daily', dailyAt: '09:00' }, 'en'), 'Daily at 09:00')
    assert.equal(describeSchedule({ kind: 'weekly', days: [1, 3], at: '09:00' }, 'zh'), '每周一、周三 09:00')
    assert.equal(describeSchedule({ kind: 'weekly', days: [1, 3], at: '09:00' }, 'en'), 'Weekly on Mon, Wed at 09:00')
    const onceIso = '2026-10-02T01:00:00.000Z'
    assert.equal(describeSchedule({ kind: 'once', at: onceIso }, 'zh'), `单次 ${isoStamp(onceIso)}`)
    assert.equal(describeSchedule({ kind: 'once', at: onceIso }, 'en'), `Once at ${isoStamp(onceIso)}`)
    assert.equal(describeSchedule({ kind: 'daily', dailyAt: '99:99' }, 'zh'), '无效的定时规则')
    assert.equal(describeSchedule({ kind: 'daily', dailyAt: '99:99' }, 'en'), 'Invalid schedule')
    assert.equal(describeSchedule({ kind: 'daily', dailyAt: '09:00' }), '每天 09:00', 'zh is the default')
  })

  // ── 21. module surface resolved from import.meta.url ───────────────────
  check('the module exports the frozen surface and the file is cwd-independent', () => {
    const src = readFileSync(join(here, 'cron.js'), 'utf8')
    assert.ok(src.includes('export const MIN_INTERVAL_MS = 60_000'))
    assert.ok(src.includes('export function isDue'))
    assert.ok(src.includes('export function nextRunAtAfter'))
    assert.ok(src.includes('export function describeSchedule'))
    assert.ok(!src.includes('process.cwd()'), 'the store never resolves against the cwd')
    assert.deepEqual(SCHEDULE_KINDS, ['interval', 'daily', 'weekly', 'once'])
    assert.equal(MIN_INTERVAL_MS, 60_000)
    assert.equal(GRACE_MS, 3_600_000)
    assert.equal(ONCE_GRACE_MS, 86_400_000)
    assert.equal(RUNS_HISTORY, 20)
  })
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\ncron.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
