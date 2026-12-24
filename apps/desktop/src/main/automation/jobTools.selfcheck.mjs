// automation/jobTools.selfcheck.mjs — the agent-facing `job` tool (tools.json
// brick, host seat).
//
// Plain node ESM, no framework, no Electron: the pack backend only needs its own
// job store plus the bridge stub below, because the tool under test never fires
// the tick and never runs an agent for real (host.call('agentRun') is stubbed to
// a promise that NEVER settles, so a handler that awaited the run would hang the
// race and fail).
//
// Runs the REAL store end-to-end: the fixture dataRoot is a mkdtemp dir, the
// store is pointed at it through the pack's own setDataRoot service, and every
// assertion goes through the captured 'job' handler (or reads the fixture's
// pluginJobs.json) rather than through private helpers.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { register, MIN_PLUGIN_INTERVAL_MS } from './index.ts'

const HERE = dirname(fileURLToPath(import.meta.url))

// ── PASS/FAIL plumbing ──

let failures = 0
function check(name, cond) {
  if (cond) {
    console.log('PASS  ' + name)
  } else {
    console.log('FAIL  ' + name)
    failures += 1
  }
}
function eq(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) console.log(`      (${name}: got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`)
  check(name, ok)
}

// ── Fixture ──

const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-'))
const storePath = join(dataRoot, 'pluginJobs.json')
const packDir = join(dataRoot, 'agent', 'plugins', 'automation')
mkdirSync(packDir, { recursive: true })
// Minimal enabled-pack marker: getPluginEnabled looks for the dir (+ disabled.json).
writeFileSync(
  join(packDir, 'plugin.json'),
  JSON.stringify({ id: 'automation', api: 2, name: '自动化', version: '1.1.0', bricks: ['ui', 'i18n', 'tools'] }),
  'utf-8',
)

const handshake = { slug: 'automation', tools: [], services: [], hostCalls: [] }
const bridge = {
  slug: 'automation',
  require() {},
  host: {
    call: async (name, args) => {
      handshake.hostCalls.push({ name, args })
      if (name === 'agentRun') return new Promise(() => {}) // never settles: a run takes minutes
      if (name === 'ensureSessionDir') {
        const sessionId = args && typeof args.sessionId === 'string' ? args.sessionId : 'main'
        return { sessionId, relativeDir: '20260929/120000', recreated: false }
      }
      return undefined
    },
  },
  registerTool(name, fn) {
    handshake.tools.push({ name, fn })
  },
  registerService(name, fn) {
    handshake.services.push({ name, fn })
  },
  registerIpcChannel() {},
  registerRetrieval() {},
  onLifecycle() {},
  emitAgentEvent() {},
  askRaise() {},
  createChildSession() {},
}

const dispose = register(bridge)
const service = (name) => handshake.services.find((s) => s.name === name)?.fn
const tool = handshake.tools.find((t) => t.name === 'job')?.fn
const job = (args, ctx) => tool(args, ctx)

function readStore() {
  return JSON.parse(readFileSync(storePath, 'utf-8'))
}
function storedRow(id) {
  return readStore().items.find((r) => r.id === id)
}

const checkCount = () => handshake.services.length + handshake.tools.length

try {
  // ── registration (the host greps backend.js for registerTool('job')) ──
  check("registerTool('job') is called once", handshake.tools.filter((t) => t.name === 'job').length === 1)
  check('the job tool handler is a function', typeof tool === 'function')
  check("the pack's own setDataRoot service is registered", typeof service('setDataRoot') === 'function')
  check('selfcheck fixture resolves from import.meta.url, not cwd', existsSync(join(HERE, 'tools.ts')) && existsSync(join(HERE, 'index.ts')))

  // ── point the store at the fixture (through the pack's own service) ──
  await service('setDataRoot')({ root: dataRoot })
  check('store file is absent before the first write', !existsSync(storePath))

  // ── list on an empty store ──
  {
    const res = await job({ action: 'list' })
    eq('list (empty) returns ok:true', res.ok, true)
    eq('list (empty) count is 0', res.count, 0)
    eq('list (empty) jobs is []', res.jobs, [])
  }

  // ── create: goal + schedule-kind are required ──
  {
    const noGoal = await job({ action: 'create', 'schedule-kind': 'interval', 'every-minutes': 30 })
    eq('create without goal → ok:false', noGoal.ok, false)
    check('create without goal names the missing field', /goal/.test(String(noGoal.message)))

    const noKind = await job({ action: 'create', goal: 'x' })
    eq('create without schedule-kind → ok:false', noKind.ok, false)
    check('create without schedule-kind names the missing field', /schedule-kind/.test(String(noKind.message)))

    const blankGoal = await job({ action: 'create', goal: '   ', 'schedule-kind': 'daily' })
    eq('create with a whitespace-only goal → ok:false', blankGoal.ok, false)

    const badDays = await job({ action: 'create', goal: 'x', 'schedule-kind': 'weekly', days: '7' })
    eq('weekly day out of range → ok:false', badDays.ok, false)
    const badAt = await job({ action: 'create', goal: 'x', 'schedule-kind': 'daily', at: '25:00' })
    eq('daily at 25:00 → ok:false', badAt.ok, false)
    const badOnce = await job({ action: 'create', goal: 'x', 'schedule-kind': 'once' })
    eq('once without once-at → ok:false', badOnce.ok, false)
    // QA15 w11 E2-1: a past instant fires on creation and auto-disables, so the
    // user gets a job that already ran and never runs again. Refuse it.
    const pastOnce = await job({
      action: 'create',
      goal: 'x',
      'schedule-kind': 'once',
      'once-at': '2020-01-01T09:00:00+08:00',
    })
    eq('once-at in the past → ok:false', pastOnce.ok, false)
    check(
      'a past once-at says the time already passed and points at action:"run"',
      /已经过去/.test(String(pastOnce.message)) && /action:"run"/.test(String(pastOnce.message)),
      pastOnce.message,
    )
    const badPerm = await job({ action: 'create', goal: 'x', 'schedule-kind': 'daily', permission: 'never' })
    eq('permission "never" → ok:false', badPerm.ok, false)
    const badSkill = await job({ action: 'create', goal: 'x', 'schedule-kind': 'daily', skill: 'Bad Slug' })
    eq('non-slug skill → ok:false', badSkill.ok, false)
    check('nothing was written by the rejected creates', !existsSync(storePath))
    const futureOnce = await job({
      action: 'create',
      goal: 'x',
      'schedule-kind': 'once',
      'once-at': new Date(Date.now() + 3600_000).toISOString(),
    })
    eq('once-at an hour ahead is still accepted', futureOnce.ok, true)
    if (futureOnce.ok) await job({ action: 'delete', 'job-id': futureOnce.id })
  }

  // ── create: interval (floor clamp) ──
  let intervalId
  {
    const res = await job({
      action: 'create',
      name: '每5分钟巡检',
      goal: '检查构建状态并汇总',
      'schedule-kind': 'interval',
      'every-minutes': 1,
      enabled: true,
    })
    eq('create (interval) ok', res.ok, true)
    check('create returns the new job id', typeof res.id === 'string' && res.id.length > 0)
    intervalId = res.id
    eq('create summary reports enabled:true', res.job.enabled, true)
    eq('create summary reports the human schedule', res.job.schedule, 'every 1 minute(s)')
    const row = storedRow(intervalId)
    check('stored row exists', !!row)
    eq('stored kind is agent', row.kind, 'agent')
    eq('stored pluginSlug is stamped by the pack', row.pluginSlug, 'automation')
    eq('interval floor clamps 1 minute to MIN_PLUGIN_INTERVAL_MS', row.schedule.intervalMs, MIN_PLUGIN_INTERVAL_MS)
    eq('MIN_PLUGIN_INTERVAL_MS is 60000', MIN_PLUGIN_INTERVAL_MS, 60000)
    eq('create defaults permission to skip', row.permissionMode.approvals, 'skip')
    eq('stored name is the label', row.name, '每5分钟巡检')
  }

  // ── create: weekly (days CSV parse + at normalization) ──
  let weeklyId
  {
    const res = await job({
      action: 'create',
      goal: '每周汇总',
      'schedule-kind': 'weekly',
      days: '1,3,5',
      at: '9:30',
      permission: 'auto',
    })
    eq('create (weekly) ok', res.ok, true)
    weeklyId = res.id
    const row = storedRow(weeklyId)
    eq('weekly days parsed from the CSV string', row.schedule.days, [1, 3, 5])
    eq('weekly at normalized to HH:MM', row.schedule.at, '09:30')
    eq('permission auto accepted', row.permissionMode.approvals, 'auto')
    eq('enabled defaults to true on create', row.enabled, true)
    eq('create (weekly) summary is human readable', res.job.schedule, 'weekly Mon,Wed,Fri 09:30')

    const named = await job({ action: 'create', goal: 'g', 'schedule-kind': 'weekly', days: 'sun,wed', at: '07:00' })
    eq('weekly accepts weekday names', storedRow(named.id).schedule.days, [0, 3])
    await job({ action: 'delete', 'job-id': named.id })
  }

  // ── list shows own rows ──
  {
    const res = await job({ action: 'list' })
    eq('list count is 2', res.count, 2)
    eq('list carries the created ids', res.jobs.map((j) => j.id).sort(), [intervalId, weeklyId].sort())
    check('list rows carry schedule text + runCount', res.jobs.every((j) => typeof j.schedule === 'string' && j.runCount === 0))
  }

  // ── get by id ──
  {
    const res = await job({ action: 'get', 'job-id': intervalId })
    eq('get ok', res.ok, true)
    eq('get returns the same id', res.id, intervalId)
    eq('get returns the full goal', res.job.goal, '检查构建状态并汇总')
    eq('get echoes the raw schedule object', res.job.scheduleRaw, { kind: 'interval', intervalMs: MIN_PLUGIN_INTERVAL_MS })
    eq('get returns no runs yet', res.recentRuns, [])

    const camel = await job({ action: 'get', jobId: intervalId })
    eq('camelCase jobId is accepted as an alias', camel.ok, true)

    const missing = await job({ action: 'get', 'job-id': 'nope' })
    eq('get with an unknown jobId → ok:false', missing.ok, false)
    check('unknown jobId error lists the usable ids', String(missing.message).includes(intervalId))
  }

  // ── disable / enable ──
  {
    const off = await job({ action: 'disable', 'job-id': weeklyId })
    eq('disable ok', off.ok, true)
    eq('disable reports enabled:false', off.enabled, false)
    eq('disable persisted', storedRow(weeklyId).enabled, false)
    eq('list reflects disabled', (await job({ action: 'list' })).jobs.find((j) => j.id === weeklyId).enabled, false)

    const on = await job({ action: 'enable', 'job-id': weeklyId })
    eq('enable reports enabled:true', on.enabled, true)
    eq('enable persisted', storedRow(weeklyId).enabled, true)

    const noId = await job({ action: 'enable' })
    eq('enable without jobId → ok:false', noId.ok, false)
    check('enable without jobId asks for list', /list/.test(String(noId.message)))
  }

  // ── update: partial merge, history preserved ──
  {
    // Seed one run through the pack's own run-recorder service.
    await service('recordPluginRun')({ jobId: weeklyId, run: { at: Date.now(), status: 'ok', message: 'seeded' } })
    const before = storedRow(weeklyId)
    eq('seeded run is stored', before.runs.length, 1)
    const seededLastRunAt = before.lastRunAt

    const res = await job({
      action: 'update',
      'job-id': weeklyId,
      goal: '每周汇总（改）',
      'schedule-kind': 'daily',
      at: '08:00',
    })
    eq('update ok', res.ok, true)
    eq('update keeps the same id', res.id, weeklyId)
    const row = storedRow(weeklyId)
    eq('update changed the goal', row.goal, '每周汇总（改）')
    eq('update changed the schedule kind', row.schedule.kind, 'daily')
    eq('update normalizes the new at', row.schedule.dailyAt, '08:00')
    eq('update preserved the run history', row.runs.length, 1)
    eq('update preserved runs content', row.runs[0].message, 'seeded')
    eq('update preserved enabled', row.enabled, true)
    eq('update preserved permission', row.permissionMode.approvals, 'auto')
    eq('update preserved lastRunAt', row.lastRunAt, seededLastRunAt)
    eq('update summary reflects the new schedule', res.job.schedule, 'daily 08:00')
    eq('update left the other row alone', storedRow(intervalId).goal, '检查构建状态并汇总')

    const empty = await job({ action: 'update', 'job-id': weeklyId })
    eq('update with no fields → ok:false', empty.ok, false)

    const skill = await job({ action: 'update', 'job-id': weeklyId, skill: 'daily-digest' })
    eq('update accepts a skill slug', storedRow(weeklyId).skillSlug, 'daily-digest')
    const clear = await job({ action: 'update', 'job-id': weeklyId, skill: 'none' })
    eq('update clears the skill with "none"', storedRow(weeklyId).skillSlug, null)
    check('skill clear reports ok', clear.ok === true)

    const clearedName = await job({ action: 'update', 'job-id': weeklyId, name: '' })
    eq('update clears the label with an empty name', storedRow(weeklyId).name, undefined)
    check('name clear reports ok', clearedName.ok === true)
    eq('clearing the label kept the goal', storedRow(weeklyId).goal, '每周汇总（改）')
  }

  // ── run: fire-and-forget (a never-settling agentRun must not block) ──
  {
    const before = handshake.hostCalls.length
    const t0 = Date.now()
    const res = await Promise.race([
      job({ action: 'run', 'job-id': weeklyId }, { sessionId: 'sess-1', runId: 'run-1', seat: 'main' }),
      new Promise((r) => setTimeout(() => r('TIMEOUT'), 500)),
    ])
    const elapsed = Date.now() - t0
    check('run resolves without waiting for the agent run', res !== 'TIMEOUT')
    eq('run ok', res && res.ok, true)
    eq('run reports started:true', res && res.started, true)
    eq('run echoes the jobId', res && res.jobId, weeklyId)
    check('run explains that it does not wait', typeof res.note === 'string' && res.note.length > 0)
    check(`run returned fast (${elapsed}ms < 500ms)`, elapsed < 500)

    await new Promise((r) => setTimeout(r, 30))
    const calls = handshake.hostCalls.slice(before)
    const ensure = calls.find((c) => c.name === 'ensureSessionDir')
    const agentRun = calls.find((c) => c.name === 'agentRun')
    check('run lands in the main chat session (#183)', !!ensure && ensure.args.sessionId === 'main', ensure && ensure.args.sessionId)
    check('run does not retitle the main chat (no firstMessage)', !!ensure && !Object.prototype.hasOwnProperty.call(ensure.args, 'firstMessage'))
    check('run carries hiddenUserTurn:true', !!agentRun && agentRun.args.hiddenUserTurn === true)
    check('run reached agentRun with the stored permission', !!agentRun && agentRun.args.permissionMode?.approvals === 'auto')
    eq('run passed the stored goal', agentRun && agentRun.args.goal, '每周汇总（改）')
    const row = storedRow(weeklyId)
    check('run recorded a running row + lastRunAt', row.lastStatus === 'running' && typeof row.lastRunAt === 'number')
  }

  // ── ctx is optional (host seat may call with no session at all) ──
  {
    const noCtx = await job({ action: 'list' })
    eq('list works with ctx undefined (no session is invented)', noCtx.ok, true)
    const nullSession = await job({ action: 'list' }, { sessionId: null, runId: null, seat: 'main' })
    eq('list works with sessionId null', nullSession.ok, true)
  }

  // ── own rows only: a foreign pack's job is invisible and untouchable ──
  {
    const disk = readStore()
    disk.items.push({
      id: 'foreign-job',
      kind: 'agent',
      pluginSlug: 'other-pack',
      goal: 'not ours',
      permissionMode: { approvals: 'skip' },
      schedule: { kind: 'interval', intervalMs: 600000 },
      enabled: true,
      runs: [],
    })
    writeFileSync(storePath, JSON.stringify(disk), 'utf-8')

    const res = await job({ action: 'list' })
    eq('list excludes another pack\'s job', res.jobs.some((j) => j.id === 'foreign-job'), false)
    eq('list still counts own rows only', res.count, 2)
    const foreign = await job({ action: 'delete', 'job-id': 'foreign-job' })
    eq("delete of another pack's job → ok:false", foreign.ok, false)
    eq("another pack's job survived", !!storedRow('foreign-job'), true)
    const foreignGet = await job({ action: 'get', 'job-id': 'foreign-job' })
    eq("get of another pack's job → ok:false", foreignGet.ok, false)

    const cleaned = readStore()
    cleaned.items = cleaned.items.filter((r) => r.id !== 'foreign-job')
    writeFileSync(storePath, JSON.stringify(cleaned), 'utf-8')
  }

  // ── delete ──
  {
    const res = await job({ action: 'delete', 'job-id': intervalId })
    eq('delete ok', res.ok, true)
    eq('delete reports deleted:true', res.deleted, true)
    check('row is gone from the store', !storedRow(intervalId))
    eq('list count dropped to 1', (await job({ action: 'list' })).count, 1)

    await job({ action: 'delete', 'job-id': weeklyId })
    const empty = await job({ action: 'list' })
    eq('list is empty after deleting every job', empty.count, 0)

    const again = await job({ action: 'delete', 'job-id': weeklyId })
    eq('deleting an already-deleted job → ok:false', again.ok, false)
    check('delete failure explains how to recover', /create/.test(String(again.message)))
  }

  // ── dispatch failures never throw ──
  {
    const unknown = await job({ action: 'explode' })
    eq('unknown action → ok:false', unknown.ok, false)
    check('unknown action lists the valid ones', /list/.test(String(unknown.message)) && /create/.test(String(unknown.message)))
    const noAction = await job({})
    eq('missing action → ok:false', noAction.ok, false)
    const garbage = await job('not-an-object')
    eq('non-object args → ok:false', garbage.ok, false)
    const nullArgs = await job(null)
    eq('null args → ok:false', nullArgs.ok, false)
  }


  // ── host tool registration + BotCronPort smoke (Lane 118-B additions) ──
  {
    const { registerAutomationTools, AUTOMATION_TOOL_NAMES, AUTOMATION_TOOLS } = await import('./index.ts')
    const registry = await import('../tools/registry.ts')
    // Clean any pre-existing registration so the real registerAutomationTools runs.
    registry.unregister('automation.job')
    registerAutomationTools()
    check('AUTOMATION_TOOL_NAMES declares automation.job', JSON.stringify(AUTOMATION_TOOL_NAMES) === JSON.stringify(['automation.job']))
    check('registerAutomationTools registers automation.job in the host registry', registry.isRegistered('automation.job'))
    const regDef = registry.getTool('automation.job')
    const obs = await regDef.fn({ action: 'list' })
    check('automation.job tool list dispatches to executeJobTool', !!obs && obs.ok === true && obs.value?.ok === true)
    const bad = await regDef.fn('not-an-object')
    check('automation.job tool failure surfaces a structured ObservationErr', !!bad && bad.ok === false && typeof bad.message === 'string')
    check('AUTOMATION_TOOLS exports one host ToolDef', AUTOMATION_TOOLS.length === 1 && AUTOMATION_TOOLS[0].name === 'automation.job')
  }

  console.log(`      (registered ${handshake.services.length} services + ${handshake.tools.length} tool = ${checkCount()})`)
} catch (e) {
  console.log('FAIL  selfcheck threw: ' + (e instanceof Error ? e.stack : String(e)))
  failures += 1
} finally {
  try {
    if (typeof dispose === 'function') dispose()
  } catch {
    /* ignore */
  }
  rmSync(dataRoot, { recursive: true, force: true })
}

console.log(failures === 0 ? '\nOK: 0 failure(s)' : `\nFAILED: ${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
