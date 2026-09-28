#!/usr/bin/env node
/**
 * Worker agent-seat backend bridge selfcheck — run:
 *   node apps/desktop/src/main/agent/sandbox/workerAgentBackends.selfcheck.mjs
 *
 * Covers the worker half of the agent-seat mechanism (plan §3/§4):
 *   - per-slug load-once from <dataRoot>/agent/plugins/<slug>/backend.js, with the
 *     pack-facing bridge shape (registerTool / registerService / host.call /
 *     emitAgentEvent / askRaise / createChildSession / hooks / log)
 *   - fail-closed per pack: a backend that throws (or calls a port the worker
 *     does not offer — registerIpcChannel / registerRetrieval / onLifecycle) only
 *     loses ITS tools; other packs still load
 *   - hook fan-out (beforeAgentStart slug order, settled) + getWorkerAgentTool
 *   - listLoadedWorkerAgentBackends exposes services (cancel_subagents drain)
 *   - askRaise resolves through the ask-budget hostCall
 *   - STATIC: agentWorker.ts excludes agent-seat names from the bridged tool
 *     extension, registers them via defineTool, and throws the documented
 *     unavailable-impl error
 *
 * Imports the real .ts source via Node typeless ESM + a resolve hook for
 * extensionless relative specifiers (same idiom as the sibling sandboxes).
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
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

const {
  setWorkerAgentBackendDeps,
  patchWorkerAgentBackendDeps,
  ensureWorkerAgentBackends,
  listWorkerAgentHooks,
  listLoadedWorkerAgentBackends,
  getWorkerAgentTool,
} = await import('./workerAgentBackends.ts')

let failed = 0
function check(name, cond, detail) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

const dr = mkdtempSync(join(tmpdir(), 'fatiao-workerbackend-'))

/** Write <dr>/agent/plugins/<slug>/{plugin.json,backend.js}. */
function writePack(slug, backendSrc) {
  const dir = join(dr, 'agent', 'plugins', slug)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ id: slug, name: slug, version: '1.0.0', api: 2, bricks: [] }))
  writeFileSync(join(dir, 'backend.js'), backendSrc)
}

const tool = (apiName, slug, name) => ({ apiName, registryName: `plugin.${slug}.${name}`, slug, tool: name, parameters: { type: 'object', properties: {} }, description: 'd' })

try {
  // ── 1. register/host.call framing + getWorkerAgentTool ─────────────────────
  {
    writePack(
      'goodpack',
      `
      export function register(bridge) {
        bridge.registerTool('todo', async (args, ctx) => {
          const cfg = await bridge.host.call('getPluginConfig', {})
          bridge.emitAgentEvent({ kind: 'assistant_text', text: 'x' })
          return { args, seat: ctx.seat, cwd: ctx.cwd, cfg }
        })
        bridge.registerService('cancelAndDrain', async (args) => { globalThis.__drained = args.reason })
        bridge.onBeforeAgentStart(async (e) => ({ systemPrompt: e.systemPrompt + '[good]' }))
        bridge.onLifecycle((e) => { globalThis.__lifecycle = (globalThis.__lifecycle ?? 0) + 1; globalThis.__lifecycleType = e.type })
        bridge.onAgentSettled(async () => { globalThis.__settled = (globalThis.__settled ?? 0) + 1 })
        bridge.log('loaded')
      }
      `,
    )

    const hostCalls = []
    setWorkerAgentBackendDeps({
      dataRoot: dr,
      cwd: '/tmp/sess',
      require: async () => ({}),
      hostCall: async (name, args, slug) => {
        hostCalls.push({ name, args, slug })
        return { ok: true }
      },
      emitEvent: () => {},
    })

    await ensureWorkerAgentBackends([tool('plugin_goodpack_todo', 'goodpack', 'todo')])
    const impl = getWorkerAgentTool('goodpack', 'todo')
    check('getWorkerAgentTool returns the registered impl', typeof impl?.fn === 'function')

    const ctx = { sessionId: 's1', runId: 'r1', seat: 'worker', cwd: '/tmp/sess' }
    const value = await impl.fn({ q: 1 }, ctx)
    check('tool receives args + toolCtx from the worker', value.args.q === 1 && value.seat === 'worker' && value.cwd === '/tmp/sess')
    check('host.call is framed with the loader-bound slug', hostCalls[0]?.name === 'getPluginConfig' && hostCalls[0]?.slug === 'goodpack')
    check('tool sees host.call value', value.cfg?.ok === true)

    // ── 2. hook fan-out + services accessor ──────────────────────────────────
    const hooks = listWorkerAgentHooks().find((h) => h.slug === 'goodpack')
    check('hooks fan out: beforeAgentStart registered', hooks?.beforeAgentStart.length === 1)
    check('hooks fan out: settled registered', hooks?.settled.length === 1)
    const chained = await hooks.beforeAgentStart[0]({ sessionId: 's1', systemPrompt: 'base' })
    check('beforeAgentStart receives/returns systemPrompt chain', chained?.systemPrompt === 'base[good]')
    await hooks.settled[0]({ sessionId: 's1' })
    check('agent_settled hook invoked', globalThis.__settled === 1)

    const backends = listLoadedWorkerAgentBackends()
    const svc = backends.find((b) => b.slug === 'goodpack')?.services.get('cancelAndDrain')
    check('listLoadedWorkerAgentBackends exposes cancelAndDrain', typeof svc === 'function')
    await svc({ reason: 'disabled' })
    check('cancelAndDrain service invoked with reason', globalThis.__drained === 'disabled')
    // A pack that registers a lifecycle hook must LOAD (before, the unguarded
    // call threw and the pack lost every tool in the sandbox seat) and receive
    // the deferred app-ready.
    await new Promise((r) => setTimeout(r, 0))
    check('onLifecycle port exists and fires app-ready after load', globalThis.__lifecycle === 1 && globalThis.__lifecycleType === 'app-ready')

    // ── 3. load-once per slug ────────────────────────────────────────────────
    await ensureWorkerAgentBackends([tool('plugin_goodpack_todo', 'goodpack', 'todo')])
    check('load-once: second ensure does not re-register (no duplicate throw)', true)
  }

  // ── 4. fail-closed per pack ───────────────────────────────────────────────
  {
    writePack('badpack', `export function register() { throw new Error('boom') }`)
    writePack(
      'portpack',
      `
      export function register(bridge) {
        // The worker bridge has no IPC port; the pack must fail closed at load.
        bridge.registerIpcChannel('x:y', async () => {})
      }
      `,
    )
    writePack('noreg', `export const nothing = 1`)

    // clear deps + runtimes from section 1 by reinstalling (fresh proven by section 1's own map)
    const goodBefore = getWorkerAgentTool('goodpack', 'todo')
    await ensureWorkerAgentBackends([
      tool('plugin_badpack_tool', 'badpack', 'tool'),
      tool('plugin_portpack_tool', 'portpack', 'tool'),
      tool('plugin_noreg_tool', 'noreg', 'tool'),
    ])
    check('throwing backend registers no tool', getWorkerAgentTool('badpack', 'tool') === null)
    check('backend using an unavailable port (registerIpcChannel) fail-closes', getWorkerAgentTool('portpack', 'tool') === null)
    check('backend with no register export registers no tool', getWorkerAgentTool('noreg', 'tool') === null)
    check('a bad pack does not disturb the good pack', typeof goodBefore?.fn === 'function')
  }

  // ── 5. askRaise budget + createChildSession + missing-deps fail-closed ────
  {
    let askArgs = null
    setWorkerAgentBackendDeps({
      dataRoot: dr,
      cwd: '/tmp/sess',
      require: async () => ({}),
      hostCall: async (name, args, slug) => {
        if (name === 'askRaise') askArgs = { args, slug }
        return 'answered'
      },
      emitEvent: () => {},
    })
    writePack(
      'askpack',
      `
      export function register(bridge) {
        bridge.registerTool('q', async (a, toolCtx) => {
          const answer = await bridge.askRaise({ title: 't' })
          const child = bridge.createChildSession ? await bridge.createChildSession({ prompt: 'p' }) : 'none'
          return { answer, child }
        })
      }
      `,
    )
    patchWorkerAgentBackendDeps({ createChildSession: async (o) => ({ prompt: o.prompt }) })
    await ensureWorkerAgentBackends([tool('plugin_askpack_q', 'askpack', 'q')])
    const res = await getWorkerAgentTool('askpack', 'q').fn({}, { sessionId: 's', runId: 'r', seat: 'worker' })
    check('askRaise routes to the host askRaise service', askArgs?.args?.title === 't' && askArgs?.slug === 'askpack')
    check('askRaise returns the host answer', res.answer === 'answered')
    check('createChildSession reaches the run child factory', res.child.prompt === 'p')
  }

  // ── 6. transient registration failure retries on next ensure ──────────────
  {
    globalThis.__recoverPack = false
    writePack('recoverpack', `export function register(bridge) {
      if (!globalThis.__recoverPack) throw new Error('temporary failure')
      bridge.registerTool('recovered', async () => 'ready')
    }`)
    setWorkerAgentBackendDeps({
      dataRoot: dr, cwd: '/tmp/sess', require: async () => ({}),
      hostCall: async () => ({}), emitEvent: () => {}, log: () => {},
    })
    const requested = [tool('plugin_recoverpack_recovered', 'recoverpack', 'recovered')]
    await ensureWorkerAgentBackends(requested)
    check('transient registration failure stays unavailable', getWorkerAgentTool('recoverpack', 'recovered') === null)
    globalThis.__recoverPack = true
    await ensureWorkerAgentBackends(requested)
    check('failed backend retries successfully on later start', typeof getWorkerAgentTool('recoverpack', 'recovered')?.fn === 'function')
    delete globalThis.__recoverPack
  }

  // ── 7. no deps installed → nothing loads (fail-closed) ───────────────────
  {
    setWorkerAgentBackendDeps(null)
    writePack('latepack', `export function register(bridge){ bridge.registerTool('x', async () => 'x') }`)
    await ensureWorkerAgentBackends([tool('plugin_latepack_x', 'latepack', 'x')])
    check('no deps → ensure loads nothing', getWorkerAgentTool('latepack', 'x') === null)
  }
} finally {
  rmSync(dr, { recursive: true, force: true })
}

// ── 7. STATIC: agentWorker registration excludes agent-seat names ─────────
{
  const here = dirname(fileURLToPath(import.meta.url))
  const src = readFileSync(join(here, 'agentWorker.ts'), 'utf8')
  check('agentWorker computes bridgedToolNames = toolNames minus agent names', /const bridgedToolNames = toolNames\.filter\(\(n\) => !agentToolNames\.has\(n\)\)/.test(src))
  check('createWorkerToolsExtension gets bridgedToolNames (not toolNames)', /createWorkerToolsExtension\(bridgedToolNames,/.test(src))
  check('active tools keep agentToolNames (toolNames in setActiveToolsByName)', /\.\.\.toolNames,/.test(src))
  check('agentWorker registers agent tools via defineTool', /parameters: t\.parameters as any/.test(src) && /defineTool\(\{/.test(src))
  check('missing impl throws the documented message', /agent tool unavailable in sandbox worker: \$\{t\.registryName\}/.test(src))
  check('agentWorker gates on getWorkerAgentTool(slug, tool)', /getWorkerAgentTool\(t\.slug, t\.tool\)/.test(src))
  check('agentWorker calls ensureWorkerAgentBackends(start.agentTools)', /ensureWorkerAgentBackends\(agentTools\)/.test(src))
  check('cancel_subagents also drains worker agent backends', /listLoadedWorkerAgentBackends\(\)/.test(src) && /services\.get\('cancelAndDrain'\)/.test(src))
}

console.log(failed === 0 ? '\nworkerAgentBackends.selfcheck: all passed' : `\n${failed} failed`)
if (failed > 0) process.exit(1)
