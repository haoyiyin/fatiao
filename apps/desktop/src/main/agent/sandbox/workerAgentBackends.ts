// workerAgentBackends — worker-side host bridge for agent-seat pack tools
// (plan §3/§4).
//
// A native tool declared with `seat:'agent'` executes in the seat that hosts pi.
// For a SANDBOXED run that seat is this agent worker, so the pack's `backend.js`
// must be loaded HERE and its `registerTool` handlers called locally. The surface
// mirrors plugins/hostBridge (the main-seat bridge) minus the ports a worker
// cannot honour: NO registerIpcChannel / registerRetrieval — a pack that calls
// one of those throws at load, which fails only its own tools. `onLifecycle` IS
// offered (fired once with app-ready after load), so a pack that registers a
// lifecycle hook loads here instead of losing every tool it declares.
//
// Load policy:
//   * once per worker process per slug (ESM module cache), from
//     <dataRoot>/agent/plugins/<slug>/backend.js on disk — never statically
//     bundled into the worker build
//   * per-pack try/catch, fail-closed: a broken pack's tools are absent, every
//     other pack is unaffected
//
// The call-time ports (hostCall / askRaise / createChildSession / emitEvent /
// cwd) are resolved through a mutable deps holder so a resident session's later
// runs use the CURRENT run's wiring instead of the first run's closures.

import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { pluginsRoot } from '../../pluginsStore'
import { isSafeSlug } from '../../pluginToolSpec'
import type { AgentEvent } from '../types'

// ── Pack-facing types ──

/**
 * Tool ctx an agent-seat tool receives as its second argument in the worker.
 * Mirrors plugins/hostBridge.PluginToolCtx (seat 'worker'). Fields are null when
 * there is no active run so the pack can fail closed itself.
 */
export type WorkerAgentToolCtx = {
  sessionId: string | null
  runId: string | null
  seat: 'worker'
  signal?: AbortSignal
  cwd?: string
}

export type WorkerAgentToolHandler = (args: any, ctx: WorkerAgentToolCtx) => Promise<any> | any
export type WorkerAgentServiceHandler = (args: any) => Promise<any> | any

export type WorkerAgentBeforeStartEvent = { sessionId: string; runId?: string; systemPrompt: string }
export type WorkerAgentSettledEvent = { sessionId: string; runId?: string }
export type WorkerAgentBeforeStartHook = (
  e: WorkerAgentBeforeStartEvent,
) =>
  | { systemPrompt?: string }
  | undefined
  | Promise<{ systemPrompt?: string } | undefined>
export type WorkerAgentSettledHook = (e: WorkerAgentSettledEvent) => void | Promise<void>

/** The bridge a worker-hosted pack backend.js registers against. */
export type WorkerAgentBridge = {
  slug: string
  dataRoot: string
  /** The pack's own runtime store: <dataRoot>/agent/plugins/<slug>/data. */
  dataDir: string
  cwd: string
  seat: 'worker'
  require(id: string): Promise<any>
  registerTool(name: string, fn: WorkerAgentToolHandler, meta?: { description?: string }): void
  registerService(name: string, fn: WorkerAgentServiceHandler): void
  host: { call(name: string, args: unknown): Promise<any> }
  emitAgentEvent(event: AgentEvent): void
  askRaise(payload: unknown): Promise<unknown>
  createChildSession(opts: unknown): Promise<unknown>
  onBeforeAgentStart(fn: WorkerAgentBeforeStartHook): void
  onAgentSettled(fn: WorkerAgentSettledHook): void
  /**
   * Lifecycle hook. The worker has no host lifecycle of its own, so registering
   * one fires `app-ready` ONCE shortly after load (the pack's "start now" init);
   * `before-quit` / enable / disable never arrive here — the main-seat load of
   * the same pack owns those. The port exists because an unguarded registration
   * used to throw at load and drop every tool the pack declares, which is
   * invisible to the user in the sandbox seat (the default for chat runs).
   */
  onLifecycle(fn: (event: { type: 'app-ready' }) => void | Promise<void>): void
  log(message: string, ...args: unknown[]): void
}

/**
 * What the agentWorker supplies. `require`/`hostCall`/`askRaise` take an
 * explicit slug (the loader binds it); `createChildSession`/`emitEvent`/`log`
 * are the worker's own run-scoped wiring. The whole holder is replaced per run so
 * backend calls always observe the CURRENT run's ports.
 */
export type WorkerAgentBackendDeps = {
  dataRoot: string
  cwd: string
  require: (id: string, slug: string) => Promise<any>
  hostCall: (name: string, args: unknown, slug: string) => Promise<unknown>
  askRaise?: (payload: unknown, slug: string) => Promise<unknown>
  createChildSession?: (opts: unknown) => Promise<unknown>
  emitEvent?: (event: unknown) => void
  log?: (message: string, ...args: unknown[]) => void
}

// ── Registry (slug → runtime) ──

type WorkerAgentRuntime = {
  slug: string
  tools: Map<string, { fn: WorkerAgentToolHandler; meta?: { description?: string } }>
  services: Map<string, WorkerAgentServiceHandler>
  beforeAgentStart: WorkerAgentBeforeStartHook[]
  settled: WorkerAgentSettledHook[]
  lifecycle: Array<(event: { type: 'app-ready' }) => void | Promise<void>>
  disposers: Array<() => void | Promise<void>>
}

const runtimes = new Map<string, WorkerAgentRuntime>()
/** Slugs with successful registration — load-once per worker. */
const attempted = new Set<string>()

let deps: WorkerAgentBackendDeps | null = null

const defaultLog = (message: string, ...args: unknown[]): void => {
  process.stderr.write(`[workerAgentBackends] ${String(message)} ${args.map(String).join(' ')}\n`)
}

/** Install (or clear) the current run's deps. Called by agentWorker per run. */
export function setWorkerAgentBackendDeps(next: WorkerAgentBackendDeps | null): void {
  deps = next
}

/**
 * Merge extra run-scoped ports into the installed deps (the child-session
 * factory is only declared after the bridge load). No-op when nothing is
 * installed — a run that never armed deps has no backends to serve.
 */
export function patchWorkerAgentBackendDeps(patch: Partial<WorkerAgentBackendDeps>): void {
  if (!deps) return
  deps = { ...deps, ...patch }
}

function currentDeps(): WorkerAgentBackendDeps {
  if (!deps) throw new Error('[workerAgentBackends] no active run context')
  return deps
}

function resolveRegister(mod: unknown): ((bridge: WorkerAgentBridge) => unknown) | undefined {
  if (!mod || typeof mod !== 'object') return undefined
  const m = mod as { register?: unknown; default?: unknown }
  if (typeof m.register === 'function') return m.register as (b: WorkerAgentBridge) => unknown
  if (typeof m.default === 'function') return m.default as (b: WorkerAgentBridge) => unknown
  const def = m.default as { register?: unknown } | undefined
  if (def && typeof def.register === 'function') return def.register as (b: WorkerAgentBridge) => unknown
  return undefined
}

/**
 * Builds the per-pack bridge. `require` is bound at load (the module URL is
 * fixed); every other port is resolved through the mutable deps holder at CALL
 * time so a resident session's later runs see current wiring.
 */
function buildBridge(
  slug: string,
  loadDeps: WorkerAgentBackendDeps,
  runtime: WorkerAgentRuntime,
): WorkerAgentBridge {
  const loadLog = loadDeps.log ?? defaultLog
  return {
    slug,
    dataRoot: loadDeps.dataRoot,
    dataDir: join(pluginsRoot(loadDeps.dataRoot), slug, 'data'),
    get cwd() {
      return currentDeps().cwd
    },
    seat: 'worker',

    require: (id: string) => loadDeps.require(id, slug),

    registerTool(name, fn, meta) {
      if (typeof name !== 'string' || name.length === 0) {
        throw new Error(`[workerAgentBackends ${slug}] tool name is required`)
      }
      if (typeof fn !== 'function') {
        throw new Error(`[workerAgentBackends ${slug}] tool handler must be a function: ${name}`)
      }
      if (runtime.tools.has(name)) {
        throw new Error(`[workerAgentBackends ${slug}] duplicate tool: ${name}`)
      }
      runtime.tools.set(name, { fn, meta })
      runtime.disposers.push(() => {
        runtime.tools.delete(name)
      })
    },

    registerService(name, handler) {
      if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(name)) {
        throw new Error(`[workerAgentBackends ${slug}] invalid service name: ${name}`)
      }
      if (typeof handler !== 'function') {
        throw new Error(`[workerAgentBackends ${slug}] service handler must be a function: ${name}`)
      }
      if (runtime.services.has(name)) {
        throw new Error(`[workerAgentBackends ${slug}] duplicate service: ${name}`)
      }
      runtime.services.set(name, handler)
      runtime.disposers.push(() => {
        runtime.services.delete(name)
      })
    },

    host: {
      call: (name: string, args: unknown) => currentDeps().hostCall(name, args, slug),
    },

    onLifecycle(fn) {
      if (typeof fn !== 'function') {
        throw new Error(`[workerAgentBackends ${slug}] onLifecycle requires a function`)
      }
      runtime.lifecycle.push(fn)
      runtime.disposers.push(() => {
        const i = runtime.lifecycle.indexOf(fn)
        if (i >= 0) runtime.lifecycle.splice(i, 1)
      })
      // Defer past register(): the pack finishes wiring its own state first, then
      // gets the same "app ready" signal the main seat sends at boot.
      queueMicrotask(() => {
        try {
          void fn({ type: 'app-ready' })
        } catch (err) {
          loadLog(`pack '${slug}' app-ready failed: ${err instanceof Error ? err.message : String(err)}`)
        }
      })
    },

    emitAgentEvent(event) {
      if (deps) deps.emitEvent?.(event)
    },

    // HITL awaits a HUMAN — the worker hostCall opts into the 600 s ask budget
    // (see workerPackPi.HOST_CALL_ASK_TIMEOUT_MS). Rejections propagate to the
    // pack; a missing run context is the host's problem, never a hang here.
    askRaise(payload) {
      const d = currentDeps()
      if (d.askRaise) return d.askRaise(payload, slug)
      return d.hostCall('askRaise', payload, slug)
    },

    createChildSession(opts) {
      const fn = currentDeps().createChildSession
      if (!fn) throw new Error(`[workerAgentBackends ${slug}] createChildSession: no active agent run`)
      return fn(opts)
    },

    onBeforeAgentStart(fn) {
      if (typeof fn !== 'function') {
        throw new Error(`[workerAgentBackends ${slug}] onBeforeAgentStart requires a function`)
      }
      runtime.beforeAgentStart.push(fn)
      runtime.disposers.push(() => {
        const i = runtime.beforeAgentStart.indexOf(fn)
        if (i >= 0) runtime.beforeAgentStart.splice(i, 1)
      })
    },

    onAgentSettled(fn) {
      if (typeof fn !== 'function') {
        throw new Error(`[workerAgentBackends ${slug}] onAgentSettled requires a function`)
      }
      runtime.settled.push(fn)
      runtime.disposers.push(() => {
        const i = runtime.settled.indexOf(fn)
        if (i >= 0) runtime.settled.splice(i, 1)
      })
    },

    log: (message: string, ...args: unknown[]) =>
      (deps?.log ?? loadLog)(`[${slug}] ${message}`, ...args),
  }
}

async function loadBackendOnce(slug: string, loadDeps: WorkerAgentBackendDeps): Promise<boolean> {
  const runtime: WorkerAgentRuntime = {
    slug,
    tools: new Map(),
    services: new Map(),
    beforeAgentStart: [],
    settled: [],
    lifecycle: [],
    disposers: [],
  }
  const log = loadDeps.log ?? defaultLog
  try {
    if (!isSafeSlug(slug)) throw new Error(`unsafe pack slug: ${slug}`)
    const file = join(pluginsRoot(loadDeps.dataRoot), slug, 'backend.js')
    const mod: unknown = await import(/* @vite-ignore */ pathToFileURL(file).href)
    const register = resolveRegister(mod)
    if (typeof register !== 'function') {
      throw new Error('backend.js has no register export')
    }
    // Publish the runtime BEFORE register so ports registering a tool can see
    // each other; any throw rolls the whole entry back (fail-closed).
    runtimes.set(slug, runtime)
    const extra = await register(buildBridge(slug, loadDeps, runtime))
    if (typeof extra === 'function') runtime.disposers.push(extra as () => void | Promise<void>)
    return true
  } catch (err) {
    runtimes.delete(slug)
    for (const dispose of runtime.disposers.reverse()) {
      try { await dispose() } catch {}
    }
    log(`pack '${slug}' backend.js skipped: ${err instanceof Error ? err.message : String(err)}`)
    return false
  }
}

/**
 * Idempotently materializes every agent-seat tool's owning pack backend.
 * `agentTools` is the start frame's list; a slug loads once per worker after
 * successful registration. Failed loads can retry on a later start. No deps
 * installed → nothing loads (fail-closed).
 */
export async function ensureWorkerAgentBackends(
  agentTools?: Array<{ slug: string }>,
): Promise<void> {
  const loadDeps = deps
  if (!loadDeps) return
  if (!agentTools || agentTools.length === 0) return
  const seen = new Set<string>()
  for (const tool of agentTools) {
    const slug = tool?.slug
    if (typeof slug !== 'string' || slug.length === 0 || seen.has(slug)) continue
    seen.add(slug)
    if (runtimes.has(slug) || attempted.has(slug)) continue
    if (await loadBackendOnce(slug, loadDeps)) attempted.add(slug)
  }
}

// ── Accessors (host wiring) ──

/** Snapshot of loaded packs' agent hooks, in load order (fresh arrays). */
export function listWorkerAgentHooks(): Array<{
  slug: string
  beforeAgentStart: WorkerAgentBeforeStartHook[]
  settled: WorkerAgentSettledHook[]
}> {
  return [...runtimes.values()].map((r) => ({
    slug: r.slug,
    beforeAgentStart: [...r.beforeAgentStart],
    settled: [...r.settled],
  }))
}

/**
 * Loaded worker pack backends (for `cancel_subagents`). Exposes the registered
 * services so the worker can reach e.g. the subagent pack's `cancelAndDrain`.
 */
export function listLoadedWorkerAgentBackends(): Array<{
  slug: string
  services: Map<string, WorkerAgentServiceHandler>
}> {
  return [...runtimes.values()].map((r) => ({ slug: r.slug, services: r.services }))
}

/** The local impl a registered agent-seat tool executes with, or null. */
export function getWorkerAgentTool(
  slug: string,
  tool: string,
): { fn: WorkerAgentToolHandler; meta?: { description?: string } } | null {
  return runtimes.get(slug)?.tools.get(tool) ?? null
}
