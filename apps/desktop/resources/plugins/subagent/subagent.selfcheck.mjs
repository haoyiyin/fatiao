// subagent pack selfcheck — ports the host's pure checks over a stubbed api.
//
// Covers: constants/helpers (subagentManager.selfcheck.mjs), presets policy
// (subagentPolicy.selfcheck.mjs), the manager queue/cancel/steer/persist
// semantics, the pi-extension surface (tools + prompt appendix + agent_settled
// drain) and pack purity (no host imports, never builds a pi session itself).
//
// Plain node, no Electron: api.createChildSession is stubbed with a controllable
// handle. Run: node apps/desktop/resources/plugins/subagent/subagent.selfcheck.mjs
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  AGENT_TOOL_NAME,
  GET_SUBAGENT_RESULT_TOOL_NAME,
  STEER_SUBAGENT_TOOL_NAME,
  SUBAGENT_TOOL_NAMES,
  MAX_CONCURRENT,
  TEXT_CAP,
  EMIT_THROTTLE_MS,
  SUBAGENT_STATE_FILE,
  appendCapped,
  friendlySubagentError,
  resolveMaxConcurrent,
  parsePluginSubagentPresets,
  presetsFromConfig,
  formatPresetsForPrompt,
  SubagentManager,
  createPiExtensions,
  cancelAndDrainAll,
  clearSession,
} from './pi-extension.js'

let failures = 0
const check = (name, cond) => {
  if (cond) console.log('PASS ', name)
  else {
    console.log('FAIL ', name)
    failures += 1
  }
}
const tick = () => new Promise((r) => setTimeout(r, 0))
const text = (res) => res.content[0].text

// ── constants + helpers (ported from subagentManager.selfcheck) ──

check('MAX_CONCURRENT is 10 per session', MAX_CONCURRENT === 10)
check('TEXT_CAP is 8000', TEXT_CAP === 8000)
check('EMIT_THROTTLE_MS is 200', EMIT_THROTTLE_MS === 200)
check('tool names stable', AGENT_TOOL_NAME === 'Agent' && GET_SUBAGENT_RESULT_TOOL_NAME === 'get_subagent_result' && STEER_SUBAGENT_TOOL_NAME === 'steer_subagent')
check('three subagent tools', SUBAGENT_TOOL_NAMES.length === 3)
check('appendCapped trims head', appendCapped('ab', 'cdef', 5) === 'bcdef')
check('appendCapped keeps under cap', appendCapped('ab', 'cd', 10) === 'abcd')
check('friendly parent_abort zh', friendlySubagentError('parent_abort') === '已停止')
check('friendly parent_abort en', friendlySubagentError('parent_abort', 'en') === 'Stopped')
check('friendly session_delete en', friendlySubagentError('session_delete', 'en') === 'Session deleted')
check('friendly superseded zh', friendlySubagentError('superseded') === '已被新任务取代')
check('friendly passthrough', friendlySubagentError('boom') === 'boom')
check('friendly empty', friendlySubagentError('') === undefined && friendlySubagentError(undefined) === undefined)

// ── policy (ported from subagentPolicy.selfcheck) ──

check('max-concurrent valid 3 honored', resolveMaxConcurrent({ 'max-concurrent': 3 }) === 3)
check('max-concurrent out of range ignored', resolveMaxConcurrent({ 'max-concurrent': 0 }) === 10 && resolveMaxConcurrent({ 'max-concurrent': 99 }) === 10)
check('max-concurrent non-number ignored', resolveMaxConcurrent({ 'max-concurrent': 'abc' }) === 10 && resolveMaxConcurrent({}) === 10 && resolveMaxConcurrent(undefined) === 10)

const pValid = JSON.stringify([{ name: 'reviewer', prompt: 'Review code.' }])
check('presets valid parses', (() => {
  const p = parsePluginSubagentPresets(pValid)
  return p.length === 1 && p[0].name === 'reviewer'
})())
check('presets bad JSON → []', parsePluginSubagentPresets('{not json').length === 0)
check('presets non-string → []', parsePluginSubagentPresets(null).length === 0 && parsePluginSubagentPresets(5).length === 0)
check('presets oversized name/prompt skipped', (() => {
  const p = parsePluginSubagentPresets(JSON.stringify([
    { name: 'x'.repeat(81), prompt: 'ok' },
    { name: 'y', prompt: 'x'.repeat(4001) },
    { name: 'kept', prompt: 'ok' },
  ]))
  return p.length === 1 && p[0].name === 'kept'
})())
check('presets non-object/empty skipped', (() => {
  const p = parsePluginSubagentPresets(JSON.stringify([null, 5, { prompt: 'no name' }, { name: 7, prompt: 'bad' }, { name: '', prompt: 'empty' }, { name: 'good', prompt: 'ok' }]))
  return p.length === 1 && p[0].name === 'good'
})())
check('presets invalid maxTurns skipped', (() => {
  const p = parsePluginSubagentPresets(JSON.stringify([
    { name: 'a', prompt: 'ok', maxTurns: 0 },
    { name: 'b', prompt: 'ok', maxTurns: 101 },
    { name: 'c', prompt: 'ok', maxTurns: 'abc' },
    { name: 'kept', prompt: 'ok' },
  ]))
  return p.length === 1 && p[0].name === 'kept'
})())
check('presets out-of-range timeoutMs skipped', (() => {
  const p = parsePluginSubagentPresets(JSON.stringify([
    { name: 'a', prompt: 'ok', timeoutMs: 999 },
    { name: 'b', prompt: 'ok', timeoutMs: 3600001 },
    { name: 'kept', prompt: 'ok' },
  ]))
  return p.length === 1 && p[0].name === 'kept'
})())
check('presets oversized description skipped', (() => {
  const p = parsePluginSubagentPresets(JSON.stringify([
    { name: 'a', prompt: 'ok', description: 'x'.repeat(2001) },
    { name: 'kept', prompt: 'ok', description: 'fine' },
  ]))
  return p.length === 1 && p[0].name === 'kept'
})())
check('presets description+model parsed', (() => {
  const p = parsePluginSubagentPresets(JSON.stringify([{ name: 'sum', prompt: 'Summary.', description: '何时用摘要', model: 'gpt-4' }]))
  return p.length === 1 && p[0].description === '何时用摘要' && p[0].model === 'gpt-4'
})())
check('presets capped at 20', parsePluginSubagentPresets(JSON.stringify(Array.from({ length: 25 }, (_, i) => ({ name: 'n' + i, prompt: 'p' })))).length === 20)
check('presetsFromConfig reads config.presets', presetsFromConfig({ presets: pValid }).length === 1 && presetsFromConfig({}).length === 0)

check('format empty → \'\'', formatPresetsForPrompt([]) === '')
check('format heading + name + hints', (() => {
  const s = formatPresetsForPrompt(parsePluginSubagentPresets(JSON.stringify([{ name: 'p', prompt: 'do', maxTurns: 5, timeoutMs: 60000, description: '何时用' }])))
  return s.includes('用户预设小助理') && s.includes('- **p**') && s.includes('（max_turns 5，timeout 60s）') && s.includes('何时用 → ')
})())
check('format model tag honors empty/absent model', (() => {
  const s = formatPresetsForPrompt(parsePluginSubagentPresets(JSON.stringify([{ name: 'dm', prompt: 'ok', model: '' }])))
  return s.includes('model: inherit（继承主模型）')
})())

// ── manager harness ──

function makeChild(opts) {
  const h = {
    opts,
    aborted: false,
    disposed: false,
    steered: [],
    finish: null,
    done: null,
  }
  h.done = new Promise((resolve) => {
    h.finish = resolve
  })
  h.abort = async () => {
    h.aborted = true
    h.finish({ ok: false, text: '', error: 'cancelled' })
  }
  h.dispose = () => {
    h.disposed = true
  }
  h.steer = async (m) => {
    h.steered.push(m)
  }
  return h
}

function makeApi({ sessionId = 'sess-1', cwd = mkdtempSync(join(tmpdir(), 'ft-subagent-')), config = {} } = {}) {
  const events = []
  const children = []
  return {
    events,
    children,
    config,
    api: {
      slug: 'subagent',
      dataRoot: cwd,
      agentDir: cwd,
      dataDir: cwd,
      sessionId,
      cwd,
      hostCall: async (name) => {
        if (name === 'getPluginConfig') return config
        if (name === 'ensureSessionDir') return { absolutePath: cwd }
        throw new Error('unexpected hostCall ' + name)
      },
      require: async (id) => {
        throw new Error('unexpected require ' + id)
      },
      log: () => {},
      emitEvent: (e) => events.push(e),
      createChildSession: (opts) => {
        const h = makeChild(opts)
        children.push(h)
        return Promise.resolve(h)
      },
    },
  }
}

// pool cap + queue (ported from subagentManager pool checks)
{
  const { api, children } = makeApi()
  const manager = new SubagentManager({ parentSessionId: 'sess-1', parentRunId: null, sessionCwd: '/tmp/x', maxConcurrent: MAX_CONCURRENT, emit: () => {}, spawnChild: (o) => api.createChildSession(o) })
  for (let i = 0; i < MAX_CONCURRENT + 3; i++) {
    manager.spawnWithPrompt({ name: 'a' + i, prompt: 'p', description: 'd' })
  }
  const snap = manager.snapshot()
  check('running cap enforced', snap.filter((a) => a.status === 'running').length === MAX_CONCURRENT)
  check('extras queued', snap.filter((a) => a.status === 'queued').length === 3)
  check('hasActive true with queue', manager.hasActive() === true)
  check('activity view falls back to text/activeTool', snap.every((a) => a.activity === undefined || typeof a.activity === 'string'))
  await manager.cancelAndDrain('parent_abort')
  const after = manager.snapshot()
  check('cancelAll marks all cancelled', after.every((a) => a.status === 'cancelled'))
  check('cancelAll keeps raw reason', after.every((a) => a.error === 'parent_abort'))
  check('hasActive false after cancel', manager.hasActive() === false)
  check('children disposed on cancel', children.every((c) => c.disposed === true))
}

// per-session independence: two managers, 10 running each
{
  const mk = (sid) => {
    const { api } = makeApi({ sessionId: sid })
    return new SubagentManager({ parentSessionId: sid, parentRunId: null, sessionCwd: '', maxConcurrent: MAX_CONCURRENT, emit: () => {}, spawnChild: (o) => api.createChildSession(o) })
  }
  const s1 = mk('a')
  const s2 = mk('b')
  for (let i = 0; i < MAX_CONCURRENT; i++) {
    s1.spawnWithPrompt({ name: 'x' + i, prompt: 'p', description: 'd' })
    s2.spawnWithPrompt({ name: 'y' + i, prompt: 'p', description: 'd' })
  }
  check('two sessions independent caps', s1.snapshot().filter((a) => a.status === 'running').length === 10 && s2.snapshot().filter((a) => a.status === 'running').length === 10)
  await s1.cancelAndDrain()
  await s2.cancelAndDrain()
}

// completion, precedence of final result text, persistence
{
  const dir = mkdtempSync(join(tmpdir(), 'ft-subagent-persist-'))
  const { api, children } = makeApi({ cwd: dir })
  const events = []
  const manager = new SubagentManager({ parentSessionId: 'sess-1', parentRunId: 'run-1', sessionCwd: dir, emit: (e) => events.push(e), spawnChild: (o) => api.createChildSession(o) })
  const spawned = manager.spawnWithPrompt({ name: 'n', prompt: 'p', description: 'd', runInBackground: false })
  await tick()
  children[0].finish({ ok: true, text: 'final answer' })
  const view = await spawned.done
  check('non-bg spawn blocks to completed', view.status === 'completed' && view.text === 'final answer')
  check('manager emits subagent snapshots', events.length > 0 && events.every((e) => e.kind === 'subagent' && Array.isArray(e.agents)))
  check('snapshot carries runId/ts', events[0].runId === 'run-1' && typeof events[0].ts === 'number')
  check('state file written with agents/ts/runId', (() => {
    const p = join(dir, SUBAGENT_STATE_FILE)
    if (!existsSync(p)) return false
    const s = JSON.parse(readFileSync(p, 'utf8'))
    return s.agents.length === 1 && s.agents[0].id === spawned.agent_id && typeof s.ts === 'number' && s.runId === 'run-1'
  })())
  check('child disposed after completion', children[0].disposed === true)
  rmSync(dir, { recursive: true, force: true })
}

// failure + cancel mapping via tool helpers, steer, unknown id
{
  const { api, children } = makeApi()
  const manager = new SubagentManager({ parentSessionId: 'sess-1', parentRunId: null, sessionCwd: '', emit: () => {}, spawnChild: (o) => api.createChildSession(o) })
  const bg = manager.spawnWithPrompt({ name: 'n', prompt: 'p', description: 'd' })
  check('bg spawn returns queued/running immediately', bg.status === 'queued' || bg.status === 'running')
  await tick()
  const cur = await manager.getResult(bg.agent_id, false)
  check('getResult non-wait returns current view', cur.id === bg.agent_id)
  await manager.steer(bg.agent_id, 'turn left')
  check('steer forwards to running session', children[0].steered[0] === 'turn left')
  children[0].finish({ ok: false, text: 'partial', error: 'boom' })
  const failed = await manager.getResult(bg.agent_id, true)
  check('failed run maps error', failed.status === 'failed' && failed.error === 'boom' && failed.text === 'partial')
  let unknown = false
  try {
    await manager.getResult('sub_nope', false)
  } catch (e) {
    unknown = /unknown agent_id/.test(String(e.message))
  }
  check('unknown agent_id throws', unknown)
  let notRunning = false
  try {
    await manager.steer('sub_nope', 'x')
  } catch (e) {
    notRunning = /unknown agent_id/.test(String(e.message))
  }
  check('steer unknown agent_id throws', notRunning)
  const closed = manager.closed
  manager.cancelAll('cancelled')
  let spawnAfterClose = false
  try {
    manager.spawnWithPrompt({ name: 'n', prompt: 'p', description: 'd' })
  } catch (e) {
    spawnAfterClose = /parent run ended/.test(String(e.message))
  }
  check('spawn after cancelAll throws', spawnAfterClose && !closed)
}

// ── pi-extension surface ──

function makePi() {
  const tools = new Map()
  const handlers = new Map()
  return {
    tools,
    handlers,
    registerTool(t) {
      tools.set(t.name, t)
    },
    on(ev, fn) {
      const l = handlers.get(ev) || []
      l.push(fn)
      handlers.set(ev, l)
    },
    async fire(ev, event) {
      let result
      for (const fn of handlers.get(ev) || []) {
        const r = await fn(event)
        if (r !== undefined) result = r
      }
      return result
    },
  }
}

{
  const { api, children, events, config } = makeApi({ sessionId: 'sess-ext' })
  const ext = await createPiExtensions(api)
  check('extension exposes subagent capability', Array.isArray(ext.subagent) && ext.subagent.length === 1 && typeof ext.subagent[0] === 'function')
  const pi = makePi()
  ext.subagent[0](pi)
  check('three tools registered with exact names', pi.tools.size === 3 && pi.tools.has(AGENT_TOOL_NAME) && pi.tools.has(GET_SUBAGENT_RESULT_TOOL_NAME) && pi.tools.has(STEER_SUBAGENT_TOOL_NAME))
  check('agent_settled + before_agent_start hooks registered', (pi.handlers.get('agent_settled') || []).length === 1 && (pi.handlers.get('before_agent_start') || []).length === 1)

  // prompt appendix from own config
  config.presets = JSON.stringify([{ name: 'reviewer', prompt: 'Review code.' }])
  const promptRes = await pi.fire('before_agent_start', { type: 'before_agent_start', systemPrompt: 'BASE' })
  check('before_agent_start appends presets appendix', promptRes && promptRes.systemPrompt.startsWith('BASE') && promptRes.systemPrompt.includes('用户预设小助理') && promptRes.systemPrompt.includes('reviewer'))
  config.presets = '[]'
  const none = await pi.fire('before_agent_start', { type: 'before_agent_start', systemPrompt: 'BASE' })
  check('before_agent_start no presets → undefined', none === undefined)

  // Agent tool: validation + background spawn + get result (wait) + steer
  const bad = await pi.tools.get(AGENT_TOOL_NAME).execute('t', { name: '', prompt: 'p', description: 'd' })
  check('Agent validates name', text(bad) === 'Error: name must be a non-empty string')
  const spawned = await pi.tools.get(AGENT_TOOL_NAME).execute('t', { name: 'Scout', prompt: 'find it', description: 'search docs' })
  const spawnJson = JSON.parse(text(spawned))
  check('Agent returns agent_id/name/status', spawnJson.agent_id.startsWith('sub_') && spawnJson.name === 'Scout' && (spawnJson.status === 'queued' || spawnJson.status === 'running'))
  await tick()
  check('child created with agentId/workdir contract opts', children.length === 1 && children[0].opts.agentId === spawnJson.agent_id && children[0].opts.prompt === 'find it' && !!children[0].opts.signal && children[0].opts.signal.aborted === false)
  const steered = await pi.tools.get(STEER_SUBAGENT_TOOL_NAME).execute('t', { agent_id: spawnJson.agent_id, message: 'narrow to docs' })
  check('steer_subagent returns ok envelope', JSON.parse(text(steered)).ok === true && children[0].steered[0] === 'narrow to docs')
  children[0].finish({ ok: true, text: 'found it' })
  const got = await pi.tools.get(GET_SUBAGENT_RESULT_TOOL_NAME).execute('t', { agent_id: spawnJson.agent_id, wait: true })
  const gotJson = JSON.parse(text(got))
  check('get_subagent_result wait reflects completion', gotJson.status === 'completed' && gotJson.text === 'found it')

  // events reached the api emitter with the host-compatible shape
  check('emitEvent carries kind subagent + agents', events.some((e) => e.kind === 'subagent' && Array.isArray(e.agents) && e.agents.length === 1))

  // agent_settled drains and drops the run context (fail-closed afterwards)
  const { api: api2, children: children2 } = makeApi({ sessionId: 'sess-ext2' })
  const ext2 = await createPiExtensions(api2)
  const pi2 = makePi()
  ext2.subagent[0](pi2)
  const spawned2 = await pi2.tools.get(AGENT_TOOL_NAME).execute('t', { name: 'Async', prompt: 'p', description: 'd' })
  const json2 = JSON.parse(text(spawned2))
  await tick()
  await pi2.fire('agent_settled', { type: 'agent_settled' })
  check('agent_settled aborts + disposes running child', children2[0].aborted === true && children2[0].disposed === true)
  const afterSettle = await pi2.tools.get(GET_SUBAGENT_RESULT_TOOL_NAME).execute('t', { agent_id: json2.agent_id, wait: false })
  check('after settle tools fail closed', text(afterSettle) === 'Error: no active subagent run context')
}

// resident session: second run supersedes the first; tools resolve the live api
{
  const sharedConfig = {}
  const run1 = makeApi({ sessionId: 'sess-resident', config: sharedConfig })
  const ext1 = await createPiExtensions(run1.api)
  const pi = makePi()
  ext1.subagent[0](pi)
  const run2 = makeApi({ sessionId: 'sess-resident', config: sharedConfig })
  await createPiExtensions(run2.api)
  sharedConfig.presets = JSON.stringify([{ name: 'r2', prompt: 'second run' }])
  const spawned = await pi.tools.get(AGENT_TOOL_NAME).execute('t', { name: 'R2', prompt: 'p', description: 'd' })
  await tick()
  check('run-2 createPiExtensions routes spawns through run-2 api', run2.children.length === 1 && run1.children.length === 0)
  check('run-2 spawn snapshot emits through run-2 emitter', run2.events.some((e) => e.kind === 'subagent' && e.agents.length === 1))
  const appendix = await pi.fire('before_agent_start', { type: 'before_agent_start', systemPrompt: 'BASE' })
  check('prompt appendix reads live config on resident session', !!appendix && appendix.systemPrompt.includes('second run'))
  await pi.fire('agent_settled', { type: 'agent_settled' })
  check('agent_settled drains run-2 manager', run2.children[0].aborted === true && run2.children[0].disposed === true)
  void spawned
}

// ── host lifecycle hooks: cancelAndDrainAll + clearSession ──
// The host's plugin-disable/uninstall + session-delete paths reach the pack
// through these two exports (packHooks.ts → invokeServiceByName → backend.js).
{
  const a = makeApi({ sessionId: 'sess-hook-a' })
  const extA = await createPiExtensions(a.api)
  const piA = makePi()
  extA.subagent[0](piA)
  const b = makeApi({ sessionId: 'sess-hook-b' })
  const extB = await createPiExtensions(b.api)
  const piB = makePi()
  extB.subagent[0](piB)
  await piA.tools.get(AGENT_TOOL_NAME).execute('t', { name: 'A', prompt: 'p', description: 'd' })
  await piB.tools.get(AGENT_TOOL_NAME).execute('t', { name: 'B', prompt: 'p', description: 'd' })
  await tick()
  await cancelAndDrainAll('plugin_disabled')
  check('cancelAndDrainAll aborts + disposes every run', a.children[0].aborted === true && a.children[0].disposed === true && b.children[0].aborted === true && b.children[0].disposed === true)
  const goneA = await piA.tools.get(GET_SUBAGENT_RESULT_TOOL_NAME).execute('t', { agent_id: 'x', wait: false })
  const goneB = await piB.tools.get(GET_SUBAGENT_RESULT_TOOL_NAME).execute('t', { agent_id: 'x', wait: false })
  check('cancelAndDrainAll drops every run context (fail-closed)', text(goneA) === 'Error: no active subagent run context' && text(goneB) === 'Error: no active subagent run context')

  const c = makeApi({ sessionId: 'sess-hook-c' })
  const extC = await createPiExtensions(c.api)
  const piC = makePi()
  extC.subagent[0](piC)
  await piC.tools.get(AGENT_TOOL_NAME).execute('t', { name: 'C', prompt: 'p', description: 'd' })
  await tick()
  clearSession('sess-hook-c')
  // FIX 13 contract: session delete CANCELS the children (HEAD parity
  // manager.cancelAll('session_delete')) instead of dropping the map entry and
  // leaving an orphan pi session writing into the deleted workdir.
  check('clearSession drops the context AND cancels the child', c.children[0].aborted === true)
  const goneC = await piC.tools.get(GET_SUBAGENT_RESULT_TOOL_NAME).execute('t', { agent_id: 'x', wait: false })
  check('clearSession is fail-closed afterwards', text(goneC) === 'Error: no active subagent run context')

  // backend registers the two services the host hooks call by name.
  const backendMod = await import('./backend.js')
  const services = new Map()
  const bridge = { host: { call: async () => ({}) }, registerService: (n, fn) => services.set(n, fn) }
  backendMod.register(bridge)
  check('backend registers cancelAndDrain + clearSession services', services.has('cancelAndDrain') && services.has('clearSession'))

  // packHooks.ts passes { reason }; any sessions left from earlier blocks are
  // already cleared, so this is the fail-soft no-op path.
  const noop = await services.get('cancelAndDrain')({ reason: 'plugin_disable' })
  check('backend cancelAndDrain no-op when no manager is registered', noop === undefined)

  const e = makeApi({ sessionId: 'sess-svc-e' })
  const extE = await createPiExtensions(e.api)
  const piE = makePi()
  extE.subagent[0](piE)
  await piE.tools.get(AGENT_TOOL_NAME).execute('t', { name: 'E', prompt: 'p', description: 'd' })
  await tick()
  await services.get('cancelAndDrain')({ reason: 'plugin_disable' })
  check('backend cancelAndDrain drains a registered manager', e.children[0].aborted === true && e.children[0].disposed === true)
  const goneE = await piE.tools.get(GET_SUBAGENT_RESULT_TOOL_NAME).execute('t', { agent_id: 'x', wait: false })
  check('backend cancelAndDrain drops the run context', text(goneE) === 'Error: no active subagent run context')

  // packHooks.ts passes { sessionId }; clearSession drops one context and
  // cancels its children (FIX 13).
  const f = makeApi({ sessionId: 'sess-svc-f' })
  const extF = await createPiExtensions(f.api)
  const piF = makePi()
  extF.subagent[0](piF)
  await piF.tools.get(AGENT_TOOL_NAME).execute('t', { name: 'F', prompt: 'p', description: 'd' })
  await tick()
  await services.get('clearSession')({ sessionId: 'sess-svc-f' })
  check('backend clearSession cancels the named session child', f.children[0].aborted === true)
  const goneF = await piF.tools.get(GET_SUBAGENT_RESULT_TOOL_NAME).execute('t', { agent_id: 'x', wait: false })
  check('backend clearSession leaves the tool fail-closed', text(goneF) === 'Error: no active subagent run context')
}

// ── UI smoke: renderer config page talks to backend service names ──

{
  const here = dirname(fileURLToPath(import.meta.url))
  const clientSrc = readFileSync(join(here, 'ui', 'client.js'), 'utf8')
  const cells = []
  const stubReact = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    Fragment: 'fragment',
    useState: (init) => {
      const cell = { value: typeof init === 'function' ? init() : init, set: (x) => { cell.value = x } }
      cells.push(cell)
      return [cell.value, cell.set]
    },
    useEffect: (fn) => { fn() },
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useRef: (v) => ({ current: v }),
  }
  const stubAntd = new Proxy(
    {
      Typography: { Text: 'span', Title: 'h5' },
      message: { success: () => {}, error: () => {} },
      Form: Object.assign(() => null, { Item: 'item', useForm: () => [{}] }),
    },
    { get: (target, prop) => (prop in target ? target[prop] : 'tag') },
  )
  const calls = []
  const registered = []
  const ctx = {
    slots: { register: (meta, comp) => (registered.push({ meta, comp }), () => {}) },
    t: (k) => k,
    host: {
      call: async (method, args) => {
        calls.push({ method, args })
        if (method === 'getConfig') {
          return { 'max-concurrent': 4, presets: JSON.stringify([{ name: 'x', prompt: 'y' }]) }
        }
        return {}
      },
    },
  }
  const mount = new Function('React', 'antd', clientSrc)(stubReact, stubAntd)
  mount(ctx)
  const configSeat = registered.find((r) => r.meta.name === 'plugin.config')
  check('ui registers plugin.config occupant (id=slug)', !!configSeat && configSeat.meta.id === 'subagent')
  check('ui registers conversation.input.dock occupant', registered.some((r) => r.meta.name === 'conversation.input.dock'))
  configSeat.comp({})
  await tick()
  await tick()
  check('ui loads config via host.call(getConfig)', calls.some((c) => c.method === 'getConfig'))
  check('ui applies presets + max-concurrent from backend', cells[0].value.length === 1 && cells[0].value[0].name === 'x' && cells[1].value === 4)
}

// ── pack purity (ported intent of childRuntime.selfcheck: never build pi) ──

{
  const here = dirname(fileURLToPath(import.meta.url))
  const src = readFileSync(join(here, 'pi-extension.js'), 'utf8')
  const backend = readFileSync(join(here, 'backend.js'), 'utf8')
  const client = readFileSync(join(here, 'ui', 'client.js'), 'utf8')
  check('pack spawns via api.createChildSession', src.includes('api.createChildSession'))
  check('pack never constructs a pi session', !src.includes('createAgentSession') && !src.includes('ModelRuntime'))
  check('pack imports only node core', !/from\s+'(?!node:|\.\/)/.test(src) && !src.includes('require('))
  check('backend registers getConfig/setConfig', backend.includes("registerService('getConfig'") && backend.includes("registerService('setConfig'"))
  check('backend routes through slug-bound host services', backend.includes("bridge.host.call('getPluginConfig'") && backend.includes("bridge.host.call('setPluginConfig'"))
  check('UI config IO goes through ctx.host.call', client.includes("host.call('getConfig'") && client.includes("host.call('setConfig'") && !client.includes('pluginsGet') && !client.includes('pluginsSetConfig'))
  check('UI keeps the agent-owned onAgentLog channel', client.includes('api.onAgentLog'))
}

console.log(failures === 0 ? '\nOK: 0 failure(s)' : `\nFAILED: ${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
