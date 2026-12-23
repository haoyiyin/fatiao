// Automation pack selfcheck — the UI-facing job ops the pack now owns.
//
// Replaces the coverage that lived in the deleted host selfcheck
// (src/main/pluginHost/scheduleIpc.selfcheck.mjs): slug ownership, kind-specific
// validation, and the enabled/interval seeding rule. Runs under plain node with
// no Electron: the pack backend only needs its own job store plus the host-call
// bridge (stubbed here — the ops under test never fire the tick).
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { register, MIN_PLUGIN_INTERVAL_MS, fireAgentJob, firePluginJob } from './index.ts'

let failures = 0
const check = (name, cond) => {
  if (cond) console.log('PASS ', name)
  else { console.log('FAIL ', name); failures += 1 }
}

const dataRoot = mkdtempSync(join(tmpdir(), 'auto-selfcheck-'))
const services = new Map()
const hostCalls = []
const tools = new Set(['plugin.automation.ping'])
/** Override for the ensureSessionDir host-service result (tombstone recreate). */
let ensureSessionResult = undefined
/** Override for the agentRun host-service result (vary outcomes so history dedupe keeps both). */
let agentRunResult = undefined
const bridge = {
  slug: 'automation',
  require: async () => { throw new Error('not needed') },
  registerTool: () => {},
  registerIpcChannel: () => {},
  registerService: (name, fn) => services.set(name, fn),
  registerRetrieval: () => {},
  onLifecycle: () => {},
  host: { call: async (name, args) => { hostCalls.push({ name, args }); if (name === 'ensureSessionDir') return ensureSessionResult; if (name === 'agentRun') return agentRunResult; return name === 'getPluginToolDef' ? (tools.has(args.name) ? { name: args.name } : undefined) : undefined } },
}

const dispose = register(bridge)
const call = (name, args) => services.get(name)(args)
const reject = async (name, args) => {
  try { await call(name, args); return null } catch (e) { return e instanceof Error ? e.message : String(e) }
}

try {
  await call('setDataRoot', { root: dataRoot })
  check('register exposes the UI ops', ['listJobs', 'upsertJob', 'removeJob', 'setJobEnabled'].every((n) => services.has(n)))
  check('listJobs starts empty', (await call('listJobs', {})).length === 0)

  // agent job: goal is mandatory, slug is stamped by the pack (never the caller)
  check('agent job without goal is rejected', !!(await reject('upsertJob', { kind: 'agent' })))
  const job = await call('upsertJob', { kind: 'agent', goal: 'say hi', schedule: { kind: 'interval', intervalMs: 120000 }, name: 'n1' })
  check('agent job created', !!job && job.kind === 'agent' && job.goal === 'say hi')
  check('new agent job defaults permission to skip', job.permissionMode?.approvals === 'skip')
  check('slug stamped by the pack', job.pluginSlug === 'automation')
  check('enabled defaults false', job.enabled === false)
  check('spoofed pluginSlug ignored', (await call('upsertJob', { kind: 'agent', goal: 'g2', pluginSlug: 'evil', schedule: { kind: 'interval', intervalMs: 120000 } })).pluginSlug === 'automation')
  check('interval floor clamped', (await call('upsertJob', { kind: 'agent', goal: 'g3', schedule: { kind: 'interval', intervalMs: 1 } })).schedule.intervalMs === MIN_PLUGIN_INTERVAL_MS)
  check('listJobs sees own rows only', (await call('listJobs', {})).length === 3)

  // enabled + interval seeds lastRunAt so the first fire waits a full interval
  const on = await call('setJobEnabled', { id: job.id, enabled: true })
  check('setJobEnabled toggles', on.enabled === true)
  check('interval enable seeds lastRunAt', typeof on.lastRunAt === 'number')
  check('setJobEnabled unknown id rejected', !!(await reject('setJobEnabled', { id: 'nope', enabled: true })))
  check('removeJob unknown id rejected', !!(await reject('removeJob', { id: 'nope' })))
  check('removeJob drops the row', (await call('removeJob', { id: job.id })) === true && (await call('listJobs', {})).length === 2)

  // plugin job: the tool must exist or the tick would skip the row forever
  check('plugin job without toolName rejected', !!(await reject('upsertJob', { kind: 'plugin' })))
  check('plugin job with unknown tool rejected', !!(await reject('upsertJob', { kind: 'plugin', toolName: 'nope', schedule: { kind: 'interval', intervalMs: 120000 } })))
  check('tool existence asked of the host', hostCalls.some((c) => c.name === 'getPluginToolDef' && c.args.name === 'plugin.automation.nope'))
  const pj = await call('upsertJob', { kind: 'plugin', toolName: 'ping', schedule: { kind: 'interval', intervalMs: 120000 } })
  check('plugin job accepted when the tool exists', !!pj && pj.kind === 'plugin' && pj.toolName === 'ping')
  check('invalid schedule rejected', !!(await reject('upsertJob', { kind: 'agent', goal: 'x', schedule: { kind: 'nonsense' } })))

  // Once jobs must be future-dated on every write path; stored legacy rows remain readable.
  {
    const pastAt = '2020-01-01T00:00:00'
    const message = await reject('upsertJob', { kind: 'agent', goal: 'x', schedule: { kind: 'once', at: pastAt } })
    check('upsertJob once-at in the past is rejected', !!message && /已经过去|once-at/.test(message))
    check('past once-at rejection does not persist a row', !(await call('listJobs', {})).some((j) => j.schedule?.kind === 'once' && j.schedule.at === pastAt))

    const future = await call('upsertJob', {
      kind: 'agent', goal: 'future once',
      schedule: { kind: 'once', at: new Date(Date.now() + 3600_000).toISOString() },
    })
    check('upsertJob once-at an hour ahead is accepted', future.schedule?.kind === 'once')
    await call('removeJob', { id: future.id })

    const backendSource = readFileSync(new URL('./store.ts', import.meta.url), 'utf-8')
    const upsertBody = backendSource.match(/function upsertPluginJob\([\s\S]*?(?=\n(?:export )?function )/)?.[0] ?? ''
    const neuteredBody = upsertBody.replaceAll('Date.parse', 'Number.NaN')
    check(
      'NEG past once-at would persist without the write gate',
      upsertBody.includes('Date.parse') && upsertBody.includes('Date.now()') &&
        neuteredBody.includes('Number.NaN') && !neuteredBody.includes('Date.parse') && neuteredBody.includes('Date.now()'),
    )
  }

  // ── fire-time session identity (#183): every fire lands in the main chat ──
  // The per-fire `plugin_sess_<jobId>_<ts>` id and its firstMessage title are
  // gone: a firstMessage RETITLES the session, and the main chat has to keep its
  // own name. Every fire now targets the fixed main chat with no firstMessage.

  const agentJob = await call('upsertJob', { kind: 'agent', name: 'Morning brief', goal: 'summarize\nplease', schedule: { kind: 'interval', intervalMs: 120000 } })
  await call('setJobEnabled', { id: agentJob.id, enabled: true })
  hostCalls.length = 0
  await fireAgentJob(agentJob.id)
  const agentEnsure = hostCalls.find((c) => c.name === 'ensureSessionDir')
  check('agent fire calls ensureSessionDir', !!agentEnsure)
  check('agent fire targets the main chat', !!agentEnsure && agentEnsure.args.sessionId === 'main')
  check('agent fire passes no firstMessage (main chat keeps its title)', !!agentEnsure && !Object.prototype.hasOwnProperty.call(agentEnsure.args, 'firstMessage'))
  check('agent fire creates no plugin_sess_* id', !!agentEnsure && !/^plugin_sess_/.test(String(agentEnsure.args.sessionId)))
  const agentRunCall = hostCalls.find((c) => c.name === 'agentRun')
  check('agent fire requests 跳过 (skip) run permission', !!agentRunCall && agentRunCall.args.permissionMode?.approvals === 'skip')
  check('agent fire passes skip mode to session creation', !!agentEnsure && agentEnsure.args.permissionMode?.approvals === 'skip')
  check('agent fire hides the trigger turn (hiddenUserTurn:true)', !!agentRunCall && agentRunCall.args.hiddenUserTurn === true)
  check('agent fire runs in the main chat', !!agentRunCall && agentRunCall.args.sessionId === 'main')
  const agentRow = await call('getPluginJob', { id: agentJob.id })
  check('the recorded run row points at the main chat', agentRow.runs[agentRow.runs.length - 1]?.sessionId === 'main')

  const autoJob = await call('upsertJob', { kind: 'agent', name: 'Auto job', goal: 'review', permissionMode: { approvals: 'auto' }, schedule: { kind: 'interval', intervalMs: 120000 } })
  await call('setJobEnabled', { id: autoJob.id, enabled: true })
  hostCalls.length = 0
  await fireAgentJob(autoJob.id)
  const autoEnsure = hostCalls.find((c) => c.name === 'ensureSessionDir')
  const autoRun = hostCalls.find((c) => c.name === 'agentRun')
  check('explicit auto mode accepted and fired', !!autoRun && autoRun.args.permissionMode?.approvals === 'auto')
  check('ensureSessionDir receives same auto mode', !!autoEnsure && autoEnsure.args.permissionMode?.approvals === autoRun?.args.permissionMode?.approvals)
  check('invalid permission mode rejected', !!(await reject('upsertJob', { kind: 'agent', goal: 'bad', permissionMode: { approvals: 'never' }, schedule: { kind: 'interval', intervalMs: 120000 } })))

  const pluginJob = await call('upsertJob', { kind: 'plugin', toolName: 'ping', schedule: { kind: 'interval', intervalMs: 120000 }, enabled: true })
  hostCalls.length = 0
  await firePluginJob(pluginJob.id)
  const pluginEnsure = hostCalls.find((c) => c.name === 'ensureSessionDir')
  check('plugin fire calls ensureSessionDir', !!pluginEnsure)
  check('plugin fire targets the main chat', !!pluginEnsure && pluginEnsure.args.sessionId === 'main')
  check('plugin fire passes no firstMessage (main chat keeps its title)', !!pluginEnsure && !Object.prototype.hasOwnProperty.call(pluginEnsure.args, 'firstMessage'))
  check('plugin fire creates no plugin_sess_* id', !!pluginEnsure && !/^plugin_sess_/.test(String(pluginEnsure.args.sessionId)))

  // Tombstoned id: the host service returns a FRESH id (recreated:true) and the
  // run must adopt it, otherwise the recorded run row points at a session that
  // does not exist (review finding). Outcome differs from the previous fire so
  // the trailing history-dedupe keeps both rows.
  ensureSessionResult = { sessionId: 'fresh_recreated_1', relativeDir: '20260925/120000', recreated: true }
  agentRunResult = { ok: true }
  hostCalls.length = 0
  await fireAgentJob(agentJob.id)
  const recreatedRun = hostCalls.find((c) => c.name === 'agentRun')
  check('recreated session id is used for the agent run', !!recreatedRun && recreatedRun.args.sessionId === 'fresh_recreated_1')
  const rowAfter = await call('getPluginJob', { id: agentJob.id })
  const lastRun = rowAfter.runs[rowAfter.runs.length - 1]
  check('run history records the recreated session id', !!lastRun && lastRun.sessionId === 'fresh_recreated_1')
  ensureSessionResult = undefined
  agentRunResult = undefined

  // ── Race: a heal must not finalize an in-flight claim (macos-arm64-F7-1) ──
  // fireAgentJob claims a 'running' row then awaits agentRun; the 15s tick (and
  // the app-ready heal) run healStalePluginRuns mid-flight. Before the fix, heal
  // flipped the still-running claim to fail, so the finalizer found no running
  // row and APPENDED a second terminal row — one run → fail + ok, same at/sess.
  {
    let resolveRun
    const slowRun = new Promise((r) => { resolveRun = r })
    agentRunResult = slowRun
    const raceJob = await call('upsertJob', {
      kind: 'agent', goal: 'race run', schedule: { kind: 'interval', intervalMs: 120000 },
    })
    const firing = fireAgentJob(raceJob.id, { force: true })
    // Wait for the 'running' claim to land, then heal while agentRun is parked.
    for (let i = 0; i < 200; i += 1) {
      const row = await call('getPluginJob', { id: raceJob.id })
      if (row.runs.some((r) => r.status === 'running')) break
      await new Promise((r) => setTimeout(r, 5))
    }
    await call('healStalePluginRuns', {})
    resolveRun({ ok: true })
    await firing
    const rows = (await call('getPluginJob', { id: raceJob.id })).runs
    const terminal = rows.filter((r) => r.status !== 'running')
    const terminalByRun = new Map()
    for (const r of rows) {
      if (r.status === 'running') continue
      const key = `${r.at}|${r.sessionId ?? ''}`
      terminalByRun.set(key, (terminalByRun.get(key) ?? 0) + 1)
    }
    check(
      'slow run healed mid-flight yields exactly one terminal row',
      terminal.length === 1 && terminal[0].status === 'ok' && rows.length === 1 &&
        [...terminalByRun.values()].every((n) => n <= 1),
    )
    agentRunResult = undefined
    await call('removeJob', { id: raceJob.id })
  }

  // ── Finalizer matches the claim by `at` regardless of its status (FIX-3) ──
  // A terminal row for the same `at` may already exist (heal/retry flipped the
  // claim). The finalizer must update it in place; appending would leave TWO
  // terminal rows (fail + ok) for a single run and the UI would show Failed.
  {
    const fixJob = await call('upsertJob', {
      kind: 'agent', goal: 'fix3 run', schedule: { kind: 'interval', intervalMs: 120000 },
    })
    const at = 1791227407302
    const sessionId = 'plugin_sess_fix3_1'
    await call('recordPluginRun', { jobId: fixJob.id, run: { at, status: 'running', sessionId } })
    await call('recordPluginRun', { jobId: fixJob.id, run: { at, status: 'fail', sessionId, message: 'flipped by heal' } })
    await call('recordPluginRun', { jobId: fixJob.id, run: { at, status: 'ok', sessionId } })
    const rows = (await call('getPluginJob', { id: fixJob.id })).runs
    const forAt = rows.filter((r) => r.at === at)
    check(
      'running→fail→ok for one at leaves exactly one terminal row',
      forAt.length === 1 && forAt[0].status === 'ok' && forAt[0].sessionId === sessionId,
    )
    check('lastStatus reflects the final terminal status', (await call('getPluginJob', { id: fixJob.id })).lastStatus === 'ok')
    await call('removeJob', { id: fixJob.id })
  }

  // Manual trigger: force-run a DISABLED job now (bypasses enabled + schedule).
  {
    const offJob = await call('upsertJob', {
      kind: 'agent',
      goal: 'forced run',
      schedule: { kind: 'once', at: new Date(Date.now() + 3600000).toISOString() },
    })
    check('run-now target starts disabled', offJob.enabled === false)
    hostCalls.length = 0
    const started = await call('runJobNow', { id: offJob.id })
    check('runJobNow acks started', !!started && started.started === true)
    await new Promise((r) => setTimeout(r, 20))
    check('runJobNow reached agentRun despite disabled', hostCalls.some((c) => c.name === 'agentRun'))
    check('runJobNow unknown id rejected', !!(await reject('runJobNow', { id: 'nope' })))
  }

  // Write path: default + validate before the candidate is built.
  {
    const direct = await call('upsertPluginJob', { kind: 'agent', pluginSlug: 'automation', goal: 'direct', schedule: { kind: 'interval', intervalMs: 120000 } })
    check('upsertPluginJob defaults omitted mode to skip', direct.permissionMode?.approvals === 'skip')
    check('upsertPluginJob rejects an invalid mode', !!(await reject('upsertPluginJob', {
      kind: 'agent', pluginSlug: 'automation', goal: 'direct', permissionMode: { approvals: 'never' },
      schedule: { kind: 'interval', intervalMs: 120000 },
    })))
    await call('removePluginJob', { id: direct.id })
  }

  // Stored rows are user data: an invalid persisted permissionMode is
  // normalized to the default on load instead of dropping the whole row.
  {
    const stored = join(dataRoot, 'pluginJobs.json')
    const disk = JSON.parse(readFileSync(stored, 'utf-8'))
    disk.items.push({
      id: 'legacy-perm',
      kind: 'agent',
      pluginSlug: 'automation',
      goal: 'legacy row',
      permissionMode: { approvals: 'never' },
      schedule: { kind: 'interval', intervalMs: 120000 },
      enabled: false,
      runs: [],
    })
    writeFileSync(stored, JSON.stringify(disk), 'utf-8')
    const loaded = (await call('listJobs', {})).find((j) => j.id === 'legacy-perm')
    check('invalid stored permissionMode normalized to skip, row kept', !!loaded && loaded.permissionMode?.approvals === 'skip')
    await call('removeJob', { id: 'legacy-perm' })
  }
} finally {
  dispose()
  rmSync(dataRoot, { recursive: true, force: true })
}

console.log(failures === 0 ? '\nOK: 0 failure(s)' : `\nFAILED: ${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
