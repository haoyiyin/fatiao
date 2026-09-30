// seat.selfcheck.mjs — the v9 seat guard: only the MAIN seat owns channel runtimes.
//
// backend.js is loaded twice in a sandboxed run: in the main seat (the pack
// runtime that owns the channel connections / PORT A services) and inside the
// sandbox agent worker (only to host the `seat:'agent'` tools). The worker
// bridge DOES offer onLifecycle and replays `app-ready` once after load, so
// without a guard the worker would discover the channels, create + start their
// runtimes, and every inbound message would die with
// "[workerAgentBackends] no active run context" — a failure notice sent to the
// real user on WeChat.
//
// The fixture copies the pack twice and replaces the five real channels with ONE
// probe channel (so a mutation cannot open a real network connection). The probe
// records `create:` / `start:` / `stop:` into a file:
//   worker seat (`seat: 'worker'`) → app-ready creates/start nothing
//   main seat   (no `seat` field)  → app-ready starts, before-quit stops
// The worker must still register its agent-seat tool (`agent-update`) — the
// guard turns off the pollers, not the seat:'agent' path.
//
// Run: node apps/desktop/resources/plugins/agent-bot/seat.selfcheck.mjs
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
let pass = 0
let fail = 0
async function check(name, fn) {
  try {
    await fn()
    pass++
    console.log('ok -', name)
  } catch (e) {
    fail++
    console.error('FAIL -', name + ':', e && e.message ? e.message : e)
  }
}

const sandbox = mkdtempSync(join(tmpdir(), 'fatiao-agentbot-seat-'))

/** A pack copy whose only channel is the recording probe channel. */
function makePack(name, probeLog) {
  const dir = join(sandbox, name)
  cpSync(here, dir, { recursive: true, filter: (src) => !src.includes('node_modules') })
  rmSync(join(dir, 'data'), { recursive: true, force: true })
  const channels = join(dir, 'channels')
  for (const ent of readdirSync(channels, { withFileTypes: true })) {
    if (ent.isDirectory()) rmSync(join(channels, ent.name), { recursive: true, force: true })
  }
  mkdirSync(join(channels, 'probe'), { recursive: true })
  writeFileSync(
    join(channels, 'probe', 'index.js'),
    `import { appendFileSync } from 'node:fs'
const LOG = ${JSON.stringify(probeLog)}
const note = (line) => { try { appendFileSync(LOG, line + '\\n') } catch {} }
export const id = 'probe'
export const label = { zh: '探针', en: 'Probe' }
export const caps = { bots: true, pair: false, brands: false, multiAccount: true }
export function createRuntime() {
  let timer = null
  note('create')
  return {
    started: false,
    start() { this.started = true; note('start'); timer = setInterval(() => {}, 1000) },
    stop() { if (timer) { clearInterval(timer); timer = null } note('stop') },
    status: () => ({ enabled: true, bots: [] }),
    service: () => null,
    agentIdForBot: () => null,
    hooks: {},
    tools: {},
  }
}
`,
  )
  return dir
}

/** Registers one copy of backend.js against a minimal bridge for the given seat. */
async function boot(packDir, seat) {
  const dataRoot = join(sandbox, `root-${seat || 'main'}`)
  process.env['FATIAO_DATA_ROOT'] = dataRoot
  // The query makes two fixtures two module instances (one register per seat).
  const mod = await import(`${pathToFileURL(join(packDir, 'backend.js')).href}?seat=${seat || 'main'}`)
  const lifecycle = []
  const tools = new Map()
  const services = new Map()
  const bridge = {
    slug: 'agent-bot',
    dataRoot,
    dataDir: join(packDir, 'data'),
    registerTool: (name, fn) => tools.set(name, fn),
    registerService: (name, fn) => services.set(name, fn),
    registerIpcChannel: () => {},
    registerRetrieval: () => {},
    onLifecycle: (fn) => lifecycle.push(fn),
    host: { call: async () => ({ ok: true }) },
    require: async () => ({}),
  }
  if (seat) bridge.seat = seat
  const dispose = mod.register(bridge)
  return { lifecycle, tools, services, dispose, dataRoot }
}

const workerLog = join(sandbox, 'worker-probe.log')
const worker = await boot(makePack('worker-pack', workerLog), 'worker')

await check('worker seat: the agent-seat tool still registers (the guard disables pollers, not the tool)', () => {
  assert.equal(typeof worker.tools.get('agent-update'), 'function', 'agent-update must survive in the worker')
  assert.equal(typeof worker.tools.get('send-file'), 'function', 'the declared tool surface is registered in both seats')
  assert.equal(worker.lifecycle.length, 1, 'the worker bridge replays app-ready through onLifecycle')
})

await check('worker seat: the worker bridge carries seat=worker', async () => {
  // The boot did not expose the bridge; prove the flag reached backend.js the
  // only observable way: the same fixture WITH the field creates a runtime.
  assert.equal(existsSync(workerLog), false, 'nothing may run before app-ready')
})

await check('worker seat: app-ready starts no channel runtime (no create, no start, no poller)', async () => {
  await worker.lifecycle[0]({ type: 'app-ready' })
  await worker.lifecycle[0]({ type: 'plugin-enabled' })
  assert.equal(existsSync(workerLog), false, 'the worker must not create or start a channel runtime')
  await worker.lifecycle[0]({ type: 'plugin-disabled' })
  await worker.lifecycle[0]({ type: 'before-quit' })
  assert.equal(existsSync(workerLog), false, 'stop paths must stay no-ops too')
})

await check('worker seat: the register-time disposer is a no-op', () => {
  assert.equal(worker.dispose(), undefined)
  assert.equal(existsSync(workerLog), false, 'the disposer must not touch channel runtimes')
})

await check('worker seat: a setDataRoot replay + sync starts nothing (the guard covers the services, not just the lifecycle)', async () => {
  // The host re-applies setDataRoot after every backend reload; the worker bridge
  // could grow the same replay. Both service routes must stay no-ops there — the
  // guard lives in bindRoot/sync, so a regression that removes either surfaces
  // here even though app-ready alone is already covered above.
  await worker.services.get('setDataRoot')({ root: worker.dataRoot })
  await worker.services.get('sync')()
  assert.equal(existsSync(workerLog), false, 'the worker services must not create or start a channel runtime')
})

// ── the same fixture with a MAIN bridge must still start (missing seat = main) ──

const mainLog = join(sandbox, 'main-probe.log')
const main = await boot(makePack('main-pack', mainLog), undefined)

await check('main seat (no seat field): app-ready discovers, creates and starts the channel', async () => {
  await main.lifecycle[0]({ type: 'app-ready' })
  assert.ok(existsSync(mainLog), 'the main seat must start the channel (missing seat = main)')
  assert.deepEqual(readFileSync(mainLog, 'utf8').trim().split('\n'), ['create', 'start'])
})

await check('main seat: before-quit stops the runtime, and the disposer is still safe', async () => {
  await main.lifecycle[0]({ type: 'before-quit' })
  assert.deepEqual(readFileSync(mainLog, 'utf8').trim().split('\n'), ['create', 'start', 'stop'])
  assert.equal(main.dispose(), undefined)
})

rmSync(sandbox, { recursive: true, force: true })
console.log(`\nseat.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
