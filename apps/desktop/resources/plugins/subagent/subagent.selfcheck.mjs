// Subagent pack selfcheck. Run: node apps/desktop/resources/plugins/subagent/subagent.selfcheck.mjs
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  AGENT_TOOL_NAME, GET_SUBAGENT_RESULT_TOOL_NAME, STEER_SUBAGENT_TOOL_NAME,
  AgentParamsSchema, GetResultParamsSchema, SteerParamsSchema,
  MAX_CONCURRENT, TEXT_CAP, EMIT_THROTTLE_MS, SUBAGENT_STATE_FILE, LEGACY_SUBAGENT_STATE_FILE,
  migrateSubagentStateFile,
  appendCapped, friendlySubagentError, resolveMaxConcurrent,
  parsePluginSubagentPresets, presetsFromConfig, formatPresetsForPrompt, SubagentManager,
} from './subagentRuntime.js'

let failures = 0
const check = (name, ok) => {
  if (ok) console.log('PASS', name)
  else { console.log('FAIL', name); failures++ }
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

check('runtime constants and persisted file contract', MAX_CONCURRENT === 10 && TEXT_CAP === 8000 && EMIT_THROTTLE_MS === 200 && SUBAGENT_STATE_FILE === 'subagents-state.json' && LEGACY_SUBAGENT_STATE_FILE === 'pi-subagents-state.json')
check('agent-seat registry tool names', AGENT_TOOL_NAME === 'plugin.subagent.agent' && GET_SUBAGENT_RESULT_TOOL_NAME === 'plugin.subagent.result' && STEER_SUBAGENT_TOOL_NAME === 'plugin.subagent.steer')
check('three rich tool schemas', [AgentParamsSchema, GetResultParamsSchema, SteerParamsSchema].every((s) => s.type === 'object' && s.properties))
check('append cap + error localization', appendCapped('ab', 'cdef', 5) === 'bcdef' && friendlySubagentError('parent_abort') === '已停止' && friendlySubagentError('boom') === 'boom')
check('max concurrency policy', resolveMaxConcurrent({ 'max-concurrent': 3 }) === 3 && resolveMaxConcurrent({ 'max-concurrent': 11 }) === 10)
const parsed = parsePluginSubagentPresets(JSON.stringify([{ name: 'reviewer', prompt: 'Review.', model: 'x' }]))
check('presets parse and prompt appendix', presetsFromConfig({ presets: JSON.stringify([{ name: 'reviewer', prompt: 'Review.' }]) }).length === 1 && formatPresetsForPrompt(parsed).includes('reviewer') && formatPresetsForPrompt([]) === '')

function makeChild(opts) {
  let finish
  const handle = { opts, aborted: false, disposed: false, steered: [], done: new Promise((resolve) => { finish = resolve }) }
  handle.finish = finish
  handle.abort = async () => { handle.aborted = true; finish({ ok: false, error: 'cancelled' }) }
  handle.dispose = () => { handle.disposed = true }
  handle.steer = async (message) => handle.steered.push(message)
  return handle
}

const temp = mkdtempSync(join(tmpdir(), 'ft-subagent-'))
try {
  const services = new Map()
  const tools = new Map()
  const hooks = { before: [], settled: [] }
  const events = []
  const children = []
  const cfg = { 'max-concurrent': 2, presets: JSON.stringify([{ name: 'reviewer', prompt: 'Review code.' }]) }
  const calls = []
  const ctx = {
    host: { call: async (name, args) => {
      calls.push({ name, args })
      if (name === 'getPluginConfig') return cfg
      if (name === 'setPluginConfig') return args.patch
      if (name === 'ensureSessionDir') return { absolutePath: temp }
      throw new Error('unexpected host call ' + name)
    } },
    registerTool: (name, fn) => tools.set(name, fn),
    registerService: (name, fn) => services.set(name, fn),
    onBeforeAgentStart: (fn) => hooks.before.push(fn),
    onAgentSettled: (fn) => hooks.settled.push(fn),
    emitAgentEvent: (event) => events.push(event),
    createChildSession: async (opts) => { const child = makeChild(opts); children.push(child); return child },
  }
  const { register } = await import('./backend.js')
  register(ctx)
  check('registers agent/result/steer tools', ['agent', 'result', 'steer'].every((name) => tools.has(name)) && tools.size === 3)
  check('registers config and lifecycle services', ['getConfig', 'setConfig', 'cancelAndDrain', 'clearSession'].every((name) => services.has(name)))
  check('registers before-start and settled hooks', hooks.before.length === 1 && hooks.settled.length === 1)
  check('manifest schemas/descriptions correspond to tool contracts', AgentParamsSchema.required.join(',') === 'name,prompt,description' && GetResultParamsSchema.required[0] === 'agent_id' && SteerParamsSchema.required.join(',') === 'agent_id,message')

  const prompt = await hooks.before[0]({ sessionId: 's1', runId: 'r1', systemPrompt: 'BASE' })
  check('before-start creates manager and appends presets', prompt?.systemPrompt.startsWith('BASE') && prompt.systemPrompt.includes('reviewer') && calls.some((c) => c.name === 'ensureSessionDir'))
  const invalid = await tools.get('agent')({ name: '', prompt: 'p', description: 'd' }, { sessionId: 's1', runId: 'r1', cwd: temp })
  check('validation error wording preserved', invalid === 'Error: name must be a non-empty string')
  const spawned = JSON.parse(await tools.get('agent')({ name: 'Scout', prompt: 'find docs', description: 'search docs' }, { sessionId: 's1', runId: 'r1', cwd: temp }))
  await tick()
  const snapshotPath = join(temp, SUBAGENT_STATE_FILE)
  const persisted = JSON.parse(readFileSync(snapshotPath, 'utf8'))
  check('terminal subagent snapshot omits runId and replays after run end', !Object.hasOwn(persisted, 'runId'))
  check('tool spawns child with run context + cwd', spawned.agent_id.startsWith('sub_') && children.length === 1 && children[0].opts.prompt === 'find docs' && children[0].opts.signal instanceof AbortSignal)
  check('tool emits subagent snapshots', events.some((e) => e.kind === 'subagent' && e.agents.length > 0))
  const steer = JSON.parse(await tools.get('steer')({ agent_id: spawned.agent_id, message: 'focus docs' }, { sessionId: 's1', runId: 'r1', cwd: temp }))
  check('steer tool returns result and forwards message', steer.ok && children[0].steered[0] === 'focus docs')
  children[0].finish({ ok: true, text: 'found docs' })
  const result = JSON.parse(await tools.get('result')({ agent_id: spawned.agent_id, wait: true }, { sessionId: 's1', runId: 'r1', cwd: temp }))
  check('result tool returns final child output', result.status === 'completed' && result.text === 'found docs')

  await hooks.settled[0]({ sessionId: 's1', runId: 'r1' })
  check('settled drains and removes manager', children[0].disposed && await tools.get('result')({ agent_id: spawned.agent_id }, { sessionId: 's1', runId: 'r1' }) === 'Error: no active subagent run context')

  await hooks.before[0]({ sessionId: 's2', runId: 'r2', systemPrompt: 'BASE' })
  const child2 = JSON.parse(await tools.get('agent')({ name: 'Async', prompt: 'p', description: 'd' }, { sessionId: 's2', runId: 'r2', cwd: temp }))
  await tick()
  await services.get('cancelAndDrain')({ reason: 'plugin_disabled' })
  check('cancelAndDrain service drains and removes managers', children.at(-1).aborted && await tools.get('result')({ agent_id: child2.agent_id }, { sessionId: 's2', runId: 'r2' }) === 'Error: no active subagent run context')

  await hooks.before[0]({ sessionId: 's3', runId: 'r3', systemPrompt: 'BASE' })
  const child3 = JSON.parse(await tools.get('agent')({ name: 'Delete', prompt: 'p', description: 'd' }, { sessionId: 's3', runId: 'r3', cwd: temp }))
  await tick()
  await services.get('clearSession')({ sessionId: 's3' })
  check('clearSession cancels owned children', children.at(-1).aborted && await tools.get('result')({ agent_id: child3.agent_id }, { sessionId: 's3', runId: 'r3' }) === 'Error: no active subagent run context')

  await services.get('setConfig')({ patch: { 'max-concurrent': 4 } })
  check('config services remain slug-bound host calls', calls.some((c) => c.name === 'getPluginConfig') && calls.some((c) => c.name === 'setPluginConfig' && c.args.patch['max-concurrent'] === 4))

  const specs = JSON.parse((await import('node:fs')).readFileSync(new URL('./tools.json', import.meta.url), 'utf8')).tools
  check('tools.json declares expected silent agent-seat tools', specs.length === 3 && specs.every((s) => s.kind === 'native' && s.seat === 'agent' && s.silent === true) && specs.map((s) => s.name).join(',') === 'agent,result,steer')
  // PORT B is gone for this pack — under BOTH the current file name and the
  // legacy `pi-extension.js` one (the feature was removed, not renamed): a rename
  // must not quietly resurrect the entry file here.
  const fsProbe = await import('node:fs')
  check(
    'no extension entry file remains (current or legacy name)',
    !fsProbe.existsSync(new URL('./extension.js', import.meta.url)) &&
      !fsProbe.existsSync(new URL('./pi-extension.js', import.meta.url)),
  )

  // ── A-class rename: legacy snapshot migrates quietly, without data loss ──
  const legacyDir = join(temp, 'legacy-session')
  mkdirSync(legacyDir, { recursive: true })
  const legacyPath = join(legacyDir, LEGACY_SUBAGENT_STATE_FILE)
  const legacyBody = JSON.stringify({ agents: [{ id: 'old-dock-row' }], ts: 1 })
  writeFileSync(legacyPath, legacyBody, 'utf8')
  migrateSubagentStateFile(legacyDir)
  const nextPath = join(legacyDir, SUBAGENT_STATE_FILE)
  check('legacy snapshot is renamed onto the new name, content preserved', existsSync(nextPath) && readFileSync(nextPath, 'utf8') === legacyBody)
  check('legacy snapshot name is gone after the migration', !existsSync(legacyPath))
  migrateSubagentStateFile(legacyDir)
  check('migration is idempotent (second call changes nothing)', readFileSync(nextPath, 'utf8') === legacyBody)
  // Both names present → keep the new one, leave the legacy file untouched.
  writeFileSync(legacyPath, 'legacy-untouched', 'utf8')
  writeFileSync(nextPath, 'new-wins', 'utf8')
  migrateSubagentStateFile(legacyDir)
  check('both present → new wins and the legacy file is left in place', readFileSync(nextPath, 'utf8') === 'new-wins' && readFileSync(legacyPath, 'utf8') === 'legacy-untouched')
} finally {
  rmSync(temp, { recursive: true, force: true })
}

console.log(failures === 0 ? '\nOK: 0 failure(s)' : `\nFAILED: ${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
