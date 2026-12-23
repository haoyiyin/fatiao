#!/usr/bin/env node
/**
 * hostSubagent selfcheck — run:
 *   node --import tsx apps/desktop/src/main/agent/subagent/hostSubagent.selfcheck.mjs
 *
 * Migrates the subagent pack selfcheck assertions to the host runtime/registry,
 * plus per-bot preset isolation, legacy default read-through/migration,
 * cancelAll/cancelSession, IPC and progress reporting.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  AGENT_TOOL_NAME,
  GET_SUBAGENT_RESULT_TOOL_NAME,
  STEER_SUBAGENT_TOOL_NAME,
  SUBAGENT_SPAWN_TOOL_NAME,
  SUBAGENT_RESULT_TOOL_NAME,
  SUBAGENT_STEER_TOOL_NAME,
  SUBAGENT_TOOL_NAMES,
  isSubagentToolName,
  AgentParamsSchema,
  GetResultParamsSchema,
  SteerParamsSchema,
  MAX_CONCURRENT,
  TEXT_CAP,
  EMIT_THROTTLE_MS,
  SUBAGENT_STATE_FILE,
  LEGACY_SUBAGENT_STATE_FILE,
  migrateSubagentStateFile,
  appendCapped,
  friendlySubagentError,
  resolveMaxConcurrent,
  parsePluginSubagentPresets,
  presetsFromConfig,
  formatPresetsForPrompt,
  SubagentManager,
} from './runtime.ts'
import { HostSubagentSessionRegistry, createHostSubagentExtension } from './manager.ts'
import {
  readSubagentConfig,
  writeSubagentConfig,
  migrateLegacyDefaultSubagentPresets,
  registerSubagentIpc,
  subagentPresetsPath,
  legacySubagentConfigPath,
} from './presets.ts'

let failures = 0
let passed = 0
const check = (name, ok, detail) => {
  if (ok) {
    passed++
    console.log('PASS', name)
  } else {
    failures++
    console.log('FAIL', name, detail === undefined ? '' : `— ${detail}`)
  }
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

check('runtime constants and persisted file contract', MAX_CONCURRENT === 10 && TEXT_CAP === 8000 && EMIT_THROTTLE_MS === 200 && SUBAGENT_STATE_FILE === 'subagents-state.json' && LEGACY_SUBAGENT_STATE_FILE === 'pi-subagents-state.json')
check('canonical tool names', SUBAGENT_SPAWN_TOOL_NAME === 'subagent_spawn' && SUBAGENT_RESULT_TOOL_NAME === 'subagent_result' && SUBAGENT_STEER_TOOL_NAME === 'subagent_steer' && SUBAGENT_TOOL_NAMES.join(',') === 'subagent_spawn,subagent_result,subagent_steer')
check('legacy aliases remain recognized', isSubagentToolName('subagent_spawn') && isSubagentToolName('plugin.subagent.agent') && isSubagentToolName('plugin_subagent_result') && !isSubagentToolName('bash'))
check('legacy name constants alias canonical names', AGENT_TOOL_NAME === 'subagent_spawn' && GET_SUBAGENT_RESULT_TOOL_NAME === 'subagent_result' && STEER_SUBAGENT_TOOL_NAME === 'subagent_steer')
check('three rich tool schemas', [AgentParamsSchema, GetResultParamsSchema, SteerParamsSchema].every((s) => s.type === 'object' && s.properties))
check('append cap + error localization', appendCapped('ab', 'cdef', 5) === 'bcdef' && friendlySubagentError('parent_abort') === '已停止' && friendlySubagentError('boom') === 'boom')
check('friendly error en locale', friendlySubagentError('session_delete', 'en') === 'Session deleted' && friendlySubagentError('superseded', 'en') === 'Replaced by a newer run')
check('max concurrency policy', resolveMaxConcurrent({ 'max-concurrent': 3 }) === 3 && resolveMaxConcurrent({ 'max-concurrent': 11 }) === 10 && resolveMaxConcurrent({ maxConcurrent: 4 }) === 4)
const parsed = parsePluginSubagentPresets(JSON.stringify([{ name: 'reviewer', prompt: 'Review.', model: 'x' }]))
check('presets parse and prompt appendix', presetsFromConfig({ presets: JSON.stringify([{ name: 'reviewer', prompt: 'Review.' }]) }).length === 1 && formatPresetsForPrompt(parsed).includes('reviewer') && formatPresetsForPrompt([]) === '')

function makeChild(opts) {
  let finish
  const handle = {
    opts,
    aborted: false,
    disposed: false,
    steered: [],
    done: new Promise((resolve) => { finish = resolve }),
  }
  handle.finish = finish
  handle.abort = async () => {
    handle.aborted = true
    finish({ ok: false, error: 'cancelled' })
  }
  handle.dispose = () => { handle.disposed = true }
  handle.steer = async (message) => handle.steered.push(message)
  return handle
}

const root = mkdtempSync(join(tmpdir(), 'fatiao-host-subagent-'))
try {
  // ── per-bot presets + legacy default fallback ──
  writeSubagentConfig(root, 'default', {
    maxConcurrent: 2,
    presets: [{ name: 'reviewer', prompt: 'Review code.' }],
  })
  writeSubagentConfig(root, 'bot-a', {
    maxConcurrent: 3,
    presets: [{ name: 'a-only', prompt: 'A prompt' }],
  })
  writeSubagentConfig(root, 'bot-b', {
    maxConcurrent: 4,
    presets: [{ name: 'b-only', prompt: 'B prompt' }],
  })
  const cfgDefault = readSubagentConfig(root, 'default')
  const cfgA = readSubagentConfig(root, 'bot-a')
  const cfgB = readSubagentConfig(root, 'bot-b')
  check('per-bot config writes canonical path', existsSync(subagentPresetsPath(root, 'bot-a')) && cfgA.maxConcurrent === 3 && cfgA.presets[0].name === 'a-only')
  check('custom bots isolated from default and each other', cfgA.presets.every((p) => p.name !== 'reviewer') && cfgB.presets[0].name === 'b-only' && cfgDefault.presets[0].name === 'reviewer')
  let badBotErr = ''
  try { readSubagentConfig(root, '../escape') } catch (e) { badBotErr = String(e?.message ?? e) }
  check('invalid botId rejected', badBotErr.length > 0)

  // legacy default read-through + migration
  const legacyRoot = mkdtempSync(join(tmpdir(), 'fatiao-host-subagent-legacy-'))
  try {
    mkdirSync(join(legacyRoot, 'agent', 'plugins', 'subagent'), { recursive: true })
    const legacyPath = legacySubagentConfigPath(legacyRoot)
    writeFileSync(
      legacyPath,
      JSON.stringify({
        'max-concurrent': 4,
        presets: JSON.stringify([{ name: 'legacy-reviewer', prompt: 'Legacy prompt.' }]),
      }),
    )
    const rdDefault = readSubagentConfig(legacyRoot, 'default')
    check('legacy default config read-through', rdDefault.maxConcurrent === 4 && rdDefault.presets[0].name === 'legacy-reviewer')
    const rdCustom = readSubagentConfig(legacyRoot, 'bot-x')
    check('custom bot never reads default legacy config', rdCustom.maxConcurrent === 10 && rdCustom.presets.length === 0)
    check('canonical default file absent before migration', !existsSync(subagentPresetsPath(legacyRoot, 'default')))
    const migrated = migrateLegacyDefaultSubagentPresets(legacyRoot)
    check('migration writes canonical file', migrated === true && existsSync(subagentPresetsPath(legacyRoot, 'default')))
    const migratedRaw = JSON.parse(readFileSync(subagentPresetsPath(legacyRoot, 'default'), 'utf8'))
    check('migrated file shape {maxConcurrent, presets}', migratedRaw.maxConcurrent === 4 && Array.isArray(migratedRaw.presets) && migratedRaw.presets[0].name === 'legacy-reviewer')
    check('legacy file preserved untouched', existsSync(legacyPath) && JSON.parse(readFileSync(legacyPath, 'utf8')).presets.includes('legacy-reviewer'))
    check('migration idempotent', migrateLegacyDefaultSubagentPresets(legacyRoot) === false)

    // legacy array form
    const arrayRoot = mkdtempSync(join(tmpdir(), 'fatiao-host-subagent-legacy-arr-'))
    try {
      mkdirSync(join(arrayRoot, 'agent', 'plugins', 'subagent'), { recursive: true })
      writeFileSync(
        legacySubagentConfigPath(arrayRoot),
        JSON.stringify({ 'max-concurrent': 5, presets: [{ name: 'arr-preset', prompt: 'Arr.' }] }),
      )
      const arrCfg = readSubagentConfig(arrayRoot, 'default')
      check('legacy array presets read-through', arrCfg.maxConcurrent === 5 && arrCfg.presets[0].name === 'arr-preset')
    } finally {
      rmSync(arrayRoot, { recursive: true, force: true })
    }
  } finally {
    rmSync(legacyRoot, { recursive: true, force: true })
  }

  // presets IPC
  {
    const handlers = {}
    const fakeIpc = { handle: (c, fn) => { handlers[c] = fn } }
    registerSubagentIpc(root, (ev) => !ev?.untrusted, fakeIpc)
    registerSubagentIpc(root, (ev) => !ev?.untrusted, fakeIpc) // idempotent
    check('registers subagent IPC channels', typeof handlers['subagent:presetsGet'] === 'function' && typeof handlers['subagent:presetsSave'] === 'function')
    const got = await handlers['subagent:presetsGet']({}, { botId: 'bot-a' })
    check('IPC presetsGet returns per-bot config', got.ok === true && got.value.maxConcurrent === 3 && got.value.presets[0].name === 'a-only')
    const saved = await handlers['subagent:presetsSave']({}, { botId: 'bot-a', maxConcurrent: 6, presets: [{ name: 'a2', prompt: 'A2' }] })
    check('IPC presetsSave writes per-bot config', saved.ok === true && saved.value.maxConcurrent === 6 && readSubagentConfig(root, 'bot-a').presets[0].name === 'a2')
    const denied = await handlers['subagent:presetsGet']({ untrusted: true }, { botId: 'bot-a' })
    check('IPC rejects untrusted sender', denied.ok === false && denied.fatal !== true)
    // restore bot-a for extension test
    writeSubagentConfig(root, 'bot-a', { maxConcurrent: 3, presets: [{ name: 'a-only', prompt: 'A prompt' }] })
  }

  // ── extension lifecycle (default bot) ──
  const tools = new Map()
  const hooks = { before: [], settled: [] }
  const events = []
  const children = []
  const sessionCwd = mkdtempSync(join(tmpdir(), 'fatiao-host-subagent-session-'))
  try {
    const registry = new HostSubagentSessionRegistry({
      dataRoot: root,
      botId: 'default',
      sessionCwd,
      createChildSession: async (opts) => {
        const child = makeChild(opts)
        children.push(child)
        return child
      },
      emitEvent: (e) => events.push(e),
    })
    const ext = createHostSubagentExtension({ registry, dataRoot: root, botId: 'default', sessionCwd })
    check('extension exposes direct cancel helpers', typeof ext.cancelAll === 'function' && typeof ext.cancelSession === 'function')
    ext({
      registerTool: (t) => tools.set(t.name, t),
      on: (name, fn) => {
        if (name === 'before_agent_start') hooks.before.push(fn)
        if (name === 'agent_settled') hooks.settled.push(fn)
      },
    })
    check('registers subagent_spawn/result/steer tools', ['subagent_spawn', 'subagent_result', 'subagent_steer'].every((n) => tools.has(n)) && tools.size === 3)
    check('registers before-start and settled hooks', hooks.before.length === 1 && hooks.settled.length === 1)
    check('schemas required fields match manifest contract', AgentParamsSchema.required.join(',') === 'name,prompt,description' && GetResultParamsSchema.required[0] === 'agent_id' && SteerParamsSchema.required.join(',') === 'agent_id,message')

    const prompt = await hooks.before[0]({ sessionId: 's1', runId: 'r1', systemPrompt: 'BASE' })
    check('before-start creates manager and appends presets', !!prompt && prompt.systemPrompt.startsWith('BASE') && prompt.systemPrompt.includes('reviewer'))

    const spawnTool = tools.get('subagent_spawn')
    const resultTool = tools.get('subagent_result')
    const steerTool = tools.get('subagent_steer')
    const invalid = await spawnTool.fn({ name: '', prompt: 'p', description: 'd' }, { sessionId: 's1', runId: 'r1', cwd: sessionCwd })
    check('validation error wording preserved', invalid === 'Error: name must be a non-empty string')

    const spawned = JSON.parse(await spawnTool.fn({ name: 'Scout', prompt: 'find docs', description: 'search docs' }, { sessionId: 's1', runId: 'r1', cwd: sessionCwd }))
    await tick()
    check('tool spawns child with run context + cwd', spawned.agent_id.startsWith('sub_') && children.length === 1 && children[0].opts.prompt === 'find docs' && children[0].opts.signal instanceof AbortSignal)
    check('tool emits subagent snapshots', events.some((e) => e.kind === 'subagent' && Array.isArray(e.agents) && e.agents.length > 0))
    const snapshotPath = join(sessionCwd, SUBAGENT_STATE_FILE)
    await tick()
    const persisted = JSON.parse(readFileSync(snapshotPath, 'utf8'))
    check('terminal subagent snapshot omits runId and replays after run end', !Object.hasOwn(persisted, 'runId') && Array.isArray(persisted.agents))

    // progress: text delta + tool activity reaches the agent view
    children[0].opts.onTextDelta('found ')
    children[0].opts.onToolActivity('file.search')
    const viewNow = registry.snapshot('s1').find((a) => a.id === spawned.agent_id)
    check('progress updates agent view text + activeTool', viewNow?.text.includes('found ') && viewNow?.activeTool === 'file.search')

    const steer = JSON.parse(await steerTool.fn({ agent_id: spawned.agent_id, message: 'focus docs' }, { sessionId: 's1', runId: 'r1', cwd: sessionCwd }))
    check('steer tool returns result and forwards message', steer.ok && children[0].steered[0] === 'focus docs')
    children[0].finish({ ok: true, text: 'found docs' })
    const result = JSON.parse(await resultTool.fn({ agent_id: spawned.agent_id, wait: true }, { sessionId: 's1', runId: 'r1', cwd: sessionCwd }))
    check('result tool returns final child output', result.status === 'completed' && result.text === 'found docs')

    await hooks.settled[0]({ sessionId: 's1', runId: 'r1' })
    check('settled drains and removes manager', children[0].disposed && (await resultTool.fn({ agent_id: spawned.agent_id }, { sessionId: 's1', runId: 'r1' })) === 'Error: no active subagent run context')

    // cancelSession
    await hooks.before[0]({ sessionId: 's2', runId: 'r2', systemPrompt: 'BASE' })
    const child2 = JSON.parse(await spawnTool.fn({ name: 'CancelOne', prompt: 'p', description: 'd' }, { sessionId: 's2', runId: 'r2', cwd: sessionCwd }))
    await tick()
    await registry.cancelSession('s2', 'cancelled')
    check('cancelSession cancels owned children and removes manager', children.at(-1).aborted && (await resultTool.fn({ agent_id: child2.agent_id }, { sessionId: 's2', runId: 'r2' })) === 'Error: no active subagent run context')

    // cancelAll
    await hooks.before[0]({ sessionId: 's3', runId: 'r3', systemPrompt: 'BASE' })
    await hooks.before[0]({ sessionId: 's4', runId: 'r4', systemPrompt: 'BASE' })
    const child3 = JSON.parse(await spawnTool.fn({ name: 'CancelAll3', prompt: 'p', description: 'd' }, { sessionId: 's3', runId: 'r3', cwd: sessionCwd }))
    const child4 = JSON.parse(await spawnTool.fn({ name: 'CancelAll4', prompt: 'p', description: 'd' }, { sessionId: 's4', runId: 'r4', cwd: sessionCwd }))
    await tick()
    await registry.cancelAll('plugin_disabled')
    check('cancelAll drains all managers', children.at(-2).aborted && children.at(-1).aborted && (await resultTool.fn({ agent_id: child3.agent_id }, { sessionId: 's3', runId: 'r3' })) === 'Error: no active subagent run context' && (await resultTool.fn({ agent_id: child4.agent_id }, { sessionId: 's4', runId: 'r4' })) === 'Error: no active subagent run context')

    // clearSession
    await hooks.before[0]({ sessionId: 's5', runId: 'r5', systemPrompt: 'BASE' })
    const child5 = JSON.parse(await spawnTool.fn({ name: 'Delete', prompt: 'p', description: 'd' }, { sessionId: 's5', runId: 'r5', cwd: sessionCwd }))
    await tick()
    await registry.clearSession('s5')
    check('clearSession cancels owned children', children.at(-1).aborted && (await resultTool.fn({ agent_id: child5.agent_id }, { sessionId: 's5', runId: 'r5' })) === 'Error: no active subagent run context')

    // custom bot preset injection: bot-a gets a-only, not default reviewer
    const botATools = new Map()
    const botAHooks = []
    const botAEvents = []
    const registryA = new HostSubagentSessionRegistry({
      dataRoot: root,
      botId: 'bot-a',
      sessionCwd,
      createChildSession: async (opts) => {
        const child = makeChild(opts)
        children.push(child)
        return child
      },
      emitEvent: (e) => botAEvents.push(e),
    })
    const extA = createHostSubagentExtension({ registry: registryA, dataRoot: root, botId: 'bot-a', sessionCwd })
    extA({
      registerTool: (t) => botATools.set(t.name, t),
      on: (name, fn) => { if (name === 'before_agent_start') botAHooks.push(fn) },
    })
    const pA = await botAHooks[0]({ sessionId: 'sa', runId: 'ra', systemPrompt: 'BASE' })
    check('custom bot gets its own presets in system prompt', pA.systemPrompt.includes('a-only') && !pA.systemPrompt.includes('reviewer'))
    const botAHooksOnlyA = botAHooks.length === 1
    check('custom bot extension loaded', botAHooksOnlyA && botATools.has('subagent_spawn'))
  } finally {
    rmSync(sessionCwd, { recursive: true, force: true })
  }

  // ── legacy snapshot migration ──
  {
    const legacyDir = join(root, 'legacy-session')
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
    writeFileSync(legacyPath, 'legacy-untouched', 'utf8')
    writeFileSync(nextPath, 'new-wins', 'utf8')
    migrateSubagentStateFile(legacyDir)
    check('both present → new wins and the legacy file is left in place', readFileSync(nextPath, 'utf8') === 'new-wins' && readFileSync(legacyPath, 'utf8') === 'legacy-untouched')
  }

  // ── direct SubagentManager (sync/async spawn + run_in_background false) ──
  {
    let child = null
    const manager = new SubagentManager({
      parentSessionId: 'sm',
      parentRunId: 'rm',
      sessionCwd: join(root, 'mgr-session'),
      maxConcurrent: 1,
      emit: () => {},
      spawnChild: (opts) => {
        child = makeChild(opts)
        return child
      },
    })
    const sync = manager.spawnWithPrompt({ name: 'Sync', prompt: 'p', description: 'd', runInBackground: false })
    await tick()
    child.opts.onTextDelta('partial')
    child.finish({ ok: true, text: 'done sync' })
    const view = await sync.done
    check('blocking spawn returns done view', view.status === 'completed' && view.text === 'done sync')
    await manager.cancelAndDrain('done')
    check('manager cancelAndDrain completes', manager.hasActive() === false)
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(failures === 0 ? `\nOK: ${passed} passed, 0 failure(s)` : `\nFAILED: ${failures} failure(s) (${passed} passed)`)
process.exit(failures === 0 ? 0 : 1)
