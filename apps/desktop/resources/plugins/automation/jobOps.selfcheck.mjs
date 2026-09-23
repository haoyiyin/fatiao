// Automation pack selfcheck — the UI-facing job ops the pack now owns.
//
// Replaces the coverage that lived in the deleted host selfcheck
// (src/main/pluginHost/scheduleIpc.selfcheck.mjs): slug ownership, kind-specific
// validation, and the enabled/interval seeding rule. Runs under plain node with
// no Electron: the pack backend only needs its own job store plus the host-call
// bridge (stubbed here — the ops under test never fire the tick).
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { register, MIN_PLUGIN_INTERVAL_MS } from './backend.js'

let failures = 0
const check = (name, cond) => {
  if (cond) console.log('PASS ', name)
  else { console.log('FAIL ', name); failures += 1 }
}

const dataRoot = mkdtempSync(join(tmpdir(), 'auto-selfcheck-'))
const services = new Map()
const hostCalls = []
const tools = new Set(['plugin.automation.ping'])
const bridge = {
  slug: 'automation',
  require: async () => { throw new Error('not needed') },
  registerTool: () => {},
  registerIpcChannel: () => {},
  registerService: (name, fn) => services.set(name, fn),
  registerRetrieval: () => {},
  onLifecycle: () => {},
  host: { call: async (name, args) => { hostCalls.push({ name, args }); return name === 'getPluginToolDef' ? (tools.has(args.name) ? { name: args.name } : undefined) : undefined } },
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
} finally {
  dispose()
  rmSync(dataRoot, { recursive: true, force: true })
}

console.log(failures === 0 ? '\nOK: 0 failure(s)' : `\nFAILED: ${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
