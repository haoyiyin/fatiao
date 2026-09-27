#!/usr/bin/env node
/**
 * Agent-seat mechanism selfcheck — run:
 *   node apps/desktop/src/main/agent/agentSeat.selfcheck.mjs
 *
 * Covers the main-seat half of the agent-seat tools (plan §1/§2/§3/§5):
 *   - pluginToolSpec adds seat/promptSnippet/promptGuidelines/silent validation,
 *     keeps the flat gate for host-seat native specs, and allows rich nested
 *     schemas only for seat:'agent'
 *   - agentToolRunContext begin/get/end, ALS fallback and stale-run guard
 *   - hostBridge registers + clears agent hooks via disposers and exposes them
 *     through listPackAgentHooks()
 *   - listAgentSeatToolApiNames / listAgentSeatSilentApiNames derive the
 *     plugin_<slug>_<tool> names and the silent default (silent !== false)
 *
 * Imports real .ts sources (Node typeless ESM + resolve hook for extensionless
 * relative specifiers), same idiom as the sibling selfchecks.
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { validatePluginToolSpec, validParamSchema, validAgentParamSchema } = await import(
  './pluginToolSpec.ts'
)
const {
  beginAgentToolRunContext,
  endAgentToolRunContext,
  getAgentToolRunContext,
} = await import('./agent/agentToolRunContext.ts')
const { withAgentSessionId } = await import('./agent/runContext.ts')

let failed = 0
function check(name, cond, detail) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

// ── 1. spec: seat / prompt fields / silent ──────────────────────────────────
{
  const rich = {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['create', 'update'] },
      blockedBy: { type: 'array', items: { type: 'number' } },
      metadata: { type: 'object', properties: { x: { type: 'string' } } },
    },
    required: ['action'],
  }
  const agent = validatePluginToolSpec({
    name: 'todo',
    description: 'd',
    kind: 'native',
    seat: 'agent',
    parameters: rich,
    promptSnippet: 'Track tasks',
    promptGuidelines: ['a', 'b'],
    silent: true,
  })
  check('agent seat with rich nested params validates', agent.ok && agent.tool?.seat === 'agent', agent.message)
  check('agent seat keeps promptSnippet', agent.tool?.promptSnippet === 'Track tasks')
  check('agent seat keeps promptGuidelines', agent.tool?.promptGuidelines?.length === 2)
  check('agent seat keeps explicit silent', agent.tool?.silent === true)

// Restored transcript rows must extract the first question from the new array schema.
{
  const source = readFileSync(new URL('./sessionIpc.ts', import.meta.url), 'utf8')
  check('transcript ask extraction handles questions array', /Array\.isArray\(questions\)[\s\S]*questions\[0\][\s\S]*first\?\.question/.test(source))
}

{
  const source = readFileSync(new URL('./agent/piTools.ts', import.meta.url), 'utf8')
  check('main-seat tool definition forwards prompt metadata', /description: def\.description,[\s\S]*parameters: def\.parameters,[\s\S]*def\.promptSnippet[\s\S]*def\.promptGuidelines/.test(source))
}

{
  // Depth=1: the default inproc child surface must exclude agent-seat tools
  // (sandbox children already get a filtered list via childActiveTools).
  const source = readFileSync(new URL('./agent/childSession.ts', import.meta.url), 'utf8')
  check(
    'depth-1 inproc children exclude agent-seat tools',
    source.includes('listAgentSeatToolApiNames(') &&
      source.includes('.filter((n) => !parentOnly.has(n))'),
  )
}

{
  const source = readFileSync(new URL('./agent/piSession.ts', import.meta.url), 'utf8')
  check('run context published after setup reload', source.indexOf('await resourceLoader.reload()') < source.indexOf('beginAgentToolRunContext({'))
}


  const host = validatePluginToolSpec({
    name: 'echo',
    description: 'd',
    kind: 'native',
    parameters: { type: 'object', properties: { a: { type: 'string' } } },
  })
  check('host seat (default) still validates flat params', host.ok && host.tool?.seat === undefined)

  // host-seat flat gate unchanged: nested params rejected
  const hostNested = validatePluginToolSpec({
    name: 'echo',
    description: 'd',
    kind: 'native',
    parameters: rich,
  })
  check('host seat still rejects nested params (flat gate unchanged)', !hostNested.ok)

  // agent seat without type:'object' rejected
  const noObject = validatePluginToolSpec({
    name: 'x',
    description: 'd',
    kind: 'native',
    seat: 'agent',
    parameters: { type: 'array', items: { type: 'string' } },
  })
  check("agent seat requires type:'object'", !noObject.ok)

  // $ref / anyOf rejected anywhere in an agent-seat schema
  const ref = validatePluginToolSpec({
    name: 'x',
    description: 'd',
    kind: 'native',
    seat: 'agent',
    parameters: { type: 'object', properties: { a: { $ref: '#/x' } } },
  })
  check('agent seat rejects $ref', !ref.ok)
  const anyOf = validatePluginToolSpec({
    name: 'x',
    description: 'd',
    kind: 'native',
    seat: 'agent',
    parameters: { type: 'object', properties: { a: { anyOf: [{ type: 'string' }] } } },
  })
  check('agent seat rejects anyOf', !anyOf.ok)

  // bad seat value rejected
  const badSeat = validatePluginToolSpec({ name: 'x', description: 'd', kind: 'native', seat: 'worker' })
  check('unknown seat rejected', !badSeat.ok && /seat/.test(badSeat.message ?? ''))

  // prompt field bounds
  const longSnippet = validatePluginToolSpec({
    name: 'x', description: 'd', kind: 'native', promptSnippet: 'a'.repeat(301),
  })
  check('promptSnippet over 300 chars rejected', !longSnippet.ok)
  const longGuideline = validatePluginToolSpec({
    name: 'x', description: 'd', kind: 'native', promptGuidelines: ['a'.repeat(2001)],
  })
  check('promptGuideline over 2000 chars rejected', !longGuideline.ok)
  const badGuidelines = validatePluginToolSpec({
    name: 'x', description: 'd', kind: 'native', promptGuidelines: [1, 2],
  })
  check('non-string promptGuidelines rejected', !badGuidelines.ok)
  const badSilent = validatePluginToolSpec({ name: 'x', description: 'd', kind: 'native', silent: 'yes' })
  check('non-boolean silent rejected', !badSilent.ok)

  check('validParamSchema unchanged (flat only)', validParamSchema(rich) === false)
  check('validAgentParamSchema accepts nested object', validAgentParamSchema(rich) === true)
  check('validAgentParamSchema rejects $ref', validAgentParamSchema({ type: 'object', properties: { a: { $ref: 'x' } } }) === false)
}

// ── 2. agentToolRunContext: begin/get/end + ALS fallback + stale guard ──────
{
  check('no context before begin', getAgentToolRunContext('sess-a') === null)
  const emit = () => {}
  const ctx = { sessionId: 'sess-a', runId: 'run-1', emit, cwd: '/tmp/x' }
  beginAgentToolRunContext(ctx)
  check('context resolves by explicit sessionId', getAgentToolRunContext('sess-a')?.runId === 'run-1')
  check('no session context resolves to null', getAgentToolRunContext() === null)
  await withAgentSessionId('sess-a', async () => {
    check('ALS fallback finds the run context', getAgentToolRunContext()?.runId === 'run-1')
  })

  // stale end (different runId) must not clear a newer context
  beginAgentToolRunContext({ sessionId: 'sess-a', runId: 'run-2', emit, cwd: '/tmp/x' })
  endAgentToolRunContext('sess-a', 'run-1')
  check('stale end (old runId) keeps the new context', getAgentToolRunContext('sess-a')?.runId === 'run-2')
  endAgentToolRunContext('sess-a', 'run-2')
  check('matching end clears the context', getAgentToolRunContext('sess-a') === null)
}

// ── 3. hostBridge: register/clear agent hooks + listPackAgentHooks ──────────
{
  const { createHostBridge, disposePackBackend, listPackAgentHooks } = await import(
    './plugins/hostBridge.ts'
  )
  const bridge = createHostBridge('hookpack', null)
  const calls = []
  const before = async (e) => ({ systemPrompt: e.systemPrompt + '[x]' })
  const settled = async () => calls.push('settled')
  bridge.onBeforeAgentStart(before)
  bridge.onAgentSettled(settled)

  const hooks = listPackAgentHooks().find((h) => h.slug === 'hookpack')
  check('listPackAgentHooks exposes the before hook', hooks?.beforeAgentStart.length === 1)
  check('listPackAgentHooks exposes the settled hook', hooks?.settled.length === 1)

  // agent-seat ports fail closed without a run context
  let askErr = ''
  try {
    await bridge.askRaise({ kind: 'confirm', title: 'x' })
  } catch (e) {
    askErr = e.message
  }
  check('askRaise without a run context rejects clearly', /no active ask-user/.test(askErr), askErr)
  let childErr = ''
  try {
    await bridge.createChildSession({ prompt: 'x' })
  } catch (e) {
    childErr = e.message
  }
  check('createChildSession without a run context throws', /no active agent run context/.test(childErr), childErr)
  bridge.emitAgentEvent({ sessionId: 'z', runId: 'z', kind: 'assistant_text', ts: 0, text: 'x' })
  check('emitAgentEvent with no run is a no-op', true)

  // emitAgentEvent forwards the run's emit through agentToolRunContext
  const seen = []
  beginAgentToolRunContext({ sessionId: 'sess-e', runId: 'run-e', emit: (e) => seen.push(e), cwd: '/tmp' })
  await withAgentSessionId('sess-e', async () => {
    bridge.emitAgentEvent({ sessionId: 'spoof', runId: 'spoof', kind: 'assistant_text', ts: 0, text: 'hi' })
  })
  check('emitAgentEvent forwards through the current run emitter', seen.length === 1 && seen[0].text === 'hi')
  endAgentToolRunContext('sess-e', 'run-e')

  await disposePackBackend('hookpack')
  check('disposePackBackend removes the pack hooks', listPackAgentHooks().every((h) => h.slug !== 'hookpack'))
}

// ── 4. real invokePluginTool + agent-seat name semantics ──────────────────
{
  const { listAgentSeatToolApiNames, listAgentSeatSilentApiNames, loadPackBackend, invokePluginTool } = await import(
    './pluginRuntime.ts'
  )
  const dr = mkdtempSync(join(tmpdir(), 'fatiao-agentseat-'))
  try {
    const packDir = join(dr, 'agent', 'plugins', 'mypack')
    mkdirSync(packDir, { recursive: true })
    writeFileSync(
      join(packDir, 'plugin.json'),
      JSON.stringify({ id: 'mypack', name: 'mypack', version: '1.0.0', api: 2, bricks: [], capabilities: {} }),
    )
    writeFileSync(
      join(packDir, 'tools.json'),
      JSON.stringify({
        tools: [
          { name: 'loud', kind: 'native', seat: 'agent', description: 'd', parameters: { type: 'object', properties: {} }, silent: false },
          { name: 'quiet', kind: 'native', seat: 'agent', description: 'd', parameters: { type: 'object', properties: {} } },
          { name: 'hosttool', kind: 'native', description: 'd', parameters: { type: 'object', properties: {} } },
        ],
      }),
    )
    writeFileSync(join(packDir, 'tools.json'), JSON.stringify({ tools: ['probe', 'string', 'object', 'undefined', 'ask', 'child', 'loud', 'quiet'].map((name) => ({ name, kind: 'native', seat: 'agent', description: 'd', parameters: { type: 'object', properties: {} }, ...(name === 'loud' ? { silent: false } : {}) })).concat([{ name: 'hosttool', kind: 'native', description: 'd', parameters: { type: 'object', properties: {} } }]) }))
    writeFileSync(join(packDir, 'backend.js'), `
      export function register(ctx) {
        ctx.registerTool('probe', async (args, toolCtx) => ({ args, toolCtx }))
        ctx.registerTool('string', async () => 'plain text')
        ctx.registerTool('object', async () => ({ ok: true }))
        ctx.registerTool('undefined', async () => undefined)
        ctx.registerTool('ask', async () => ctx.askRaise({ title: 'x' }))
        ctx.registerTool('child', async () => ctx.createChildSession({ prompt: 'x' }))
      }
    `)
    const names = listAgentSeatToolApiNames(dr)
    check('agent-seat api names derived', names.includes('plugin_mypack_loud') && names.includes('plugin_mypack_quiet'))
    check('host-seat tool excluded', !names.includes('plugin_mypack_hosttool'))
    const silent = listAgentSeatSilentApiNames(dr)
    check('silent default true → quiet in silent set', silent.includes('plugin_mypack_quiet'))
    check('silent:false → loud NOT in silent set', !silent.includes('plugin_mypack_loud'))

    await loadPackBackend(packDir, 'mypack', dr)
    const invoke = (tool, session) => invokePluginTool(dr, `plugin.mypack.${tool}`, { n: 1 }, session)
    beginAgentToolRunContext({ sessionId: 's1', runId: 'r1', emit: () => {}, cwd: '/tmp/session' })
    const plain = await invoke('probe', { id: 's1', runId: 'r1' })
    check('invokePluginTool injects toolCtx from active run', plain.ok && plain.value === '{"args":{"n":1},"toolCtx":{"sessionId":"s1","runId":"r1","seat":"main","cwd":"/tmp/session"}}', JSON.stringify(plain))
    check('invokePluginTool passes args to pack handler', plain.ok && plain.value.includes('"n":1'))
    const forged = await invoke('probe', { id: 's1', runId: 'forged' })
    check('agent-seat rejects caller-forged run identity', !forged.ok && /active matching run context/.test(forged.message))
    const str = await invoke('string', { id: 's1' })
    check('agent-seat string result passes through verbatim', str.ok && str.value === 'plain text')
    const obj = await invoke('object', { id: 's1' })
    check('agent-seat object result JSON wraps', obj.ok && obj.value === '{"ok":true}')
    const undef = await invoke('undefined', { id: 's1' })
    check('agent-seat undefined result wraps as ok', undef.ok && undef.value === 'ok')
    endAgentToolRunContext('s1', 'r1')
    const ask = await invoke('ask', { id: 's1' })
    const child = await invoke('child', { id: 's1' })
    check('invoke askRaise fails closed without run ctx', !ask.ok && /active matching run context/.test(ask.message))
    check('invoke createChildSession fails closed without run ctx', !child.ok && /active matching run context/.test(child.message))
  } finally {
    rmSync(dr, { recursive: true, force: true })
  }
}

console.log(failed === 0 ? '\nagentSeat.selfcheck: all passed' : `\n${failed} failed`)
if (failed > 0) process.exit(1)
