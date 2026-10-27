// plugins/hostBridge.ts — host-side bridge a pack backend.js registers against.
//
// PRECURSOR (S1): the bridge + registry are wired as infrastructure only. No
// pack backend.js is authored yet, so nothing calls these beyond the loader in
// pluginRuntime.ts. Fail-closed: every registerX validates its inputs and
// stores handlers strictly under the calling pack's slug (cross-slug access is
// forbidden — there is no API to reach another slug's handlers).

import type { WebFrameMain } from 'electron'
import type { PluginManifest } from '../pluginManifest'
import type { AgentEvent } from '../agent/types'
import { getAgentToolRunContext } from '../agent/agentToolRunContext'
import { getCurrentAgentSessionId } from '../agent/runContext'
import { createRequire } from 'node:module'
import { join, isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'

// ── Types ──

export type PluginLifecycleEvent = {
  type: 'app-ready' | 'before-quit' | 'plugin-enabled' | 'plugin-disabled'
  /** When set, deliver only to this pack; absent = broadcast (app-ready / before-quit). */
  slug?: string
}

/**
 * Tool ctx an agent-seat (seat:'agent') tool receives as its second argument.
 * The pack owns the executor; the host supplies run identity + seat only. Fields
 * are null when there is no active run so the pack can fail closed itself.
 */
export type PluginToolCtx = {
  sessionId: string | null
  runId: string | null
  seat: 'main' | 'worker'
  signal?: AbortSignal
  cwd?: string
}

export type PluginToolHandler = (args: any, ctx?: PluginToolCtx) => Promise<any>
export type PluginIpcHandler = (
  payload: any,
  ctx: { senderFrame: WebFrameMain | null },
) => Promise<any> | any
export type PluginServiceHandler = (args: any) => Promise<any> | any
export type PluginRetrievalHandler = (sessionId: string, args: any) => Promise<any>
export type PluginLifecycleHandler = (event: PluginLifecycleEvent) => void | Promise<void>

/**
 * Pack-facing agent hooks (agent-seat mechanism). A pack registers them from
 * its backend.js; the host calls them around each in-proc run. Both receive the
 * run identity and are slug-bound (the pack only ever sees its own hooks).
 */
export type PackAgentHookNames = {
  beforeAgentStart: PackBeforeAgentStartHook[]
  settled: PackAgentSettledHook[]
}
export type AgentBeforeStartEvent = { sessionId: string; runId?: string; systemPrompt: string }
export type AgentSettledEvent = { sessionId: string; runId?: string }
export type PackBeforeAgentStartHook = (
  e: AgentBeforeStartEvent,
) => { systemPrompt?: string } | undefined | Promise<{ systemPrompt?: string } | undefined>
export type PackAgentSettledHook = (e: AgentSettledEvent) => void | Promise<void>

export type HostBridge = {
  slug: string
  // Controlled host require port (S2b). Resolves `id` from the HOST app root
  // (not the pack dir), so a packaged pack with no node_modules above it can
  // still load host-bundled libs. Allowlist-enforced — see REQUIRE_ALLOWLIST.
  require(id: string): Promise<any>
  registerTool(name: string, fn: PluginToolHandler, meta?: { description?: string }): void
  registerIpcChannel(
    channel: string,
    handler: PluginIpcHandler,
  ): void
  registerService(name: string, fn: PluginServiceHandler): void
  registerRetrieval(fn: PluginRetrievalHandler): void
  onLifecycle(fn: PluginLifecycleHandler): void
  // Controlled host-services port (S7b). Packs CALL host functions through this
  // thin wrapper over callHostService. Fail-closed: only allowlisted services
  // are reachable; unknown names throw. Host provides them at boot via
  // provideHostService (pluginRuntime.provideHostServices).
  host: { call(name: string, args: unknown): Promise<any> }
  // ── Agent-seat ports (plan §3) ──
  // A native seat:'agent' tool executes in pi's seat. These ports bind the
  // running host loop to the pack: all resolve the CURRENT run, so a call with
  // no active run is a no-op (emit) or a clear throw (ask/child).
  emitAgentEvent(event: AgentEvent): void
  askRaise(payload: unknown): Promise<unknown>
  createChildSession(opts: unknown): Promise<unknown>
  onBeforeAgentStart(fn: PackBeforeAgentStartHook): void
  onAgentSettled(fn: PackAgentSettledHook): void
}

// ── Registry ──

type PackBackend = {
  slug: string
  tools: Map<string, { fn: PluginToolHandler; meta?: { description?: string } }>
  channels: Map<string, PluginIpcHandler>
  services: Map<string, PluginServiceHandler>
  retrieval: PluginRetrievalHandler | null
  lifecycle: PluginLifecycleHandler[]
  beforeAgentStart: PackBeforeAgentStartHook[]
  settled: PackAgentSettledHook[]
  disposers: Array<() => void | Promise<void>>
  backendUrl?: string
}

/**
 * Active pack backends, keyed by slug. Exported so the loader (pluginRuntime)
 * can guard "load once per slug" and later steps (S8/S11) can invoke handlers.
 * Everything inside is slug-scoped — there is no cross-slug accessor.
 */
export const activePackBackends = new Map<string, PackBackend>()

/** True once the boot chain emitted app-ready; used to replay it to late loads. */
let hostReadyEmitted = false

export function hasHostReadyEmitted(): boolean {
  return hostReadyEmitted
}

// ── Host require port (S2b) ──

//
// SECURITY: this allowlist is the trust boundary. Packs run in-process in the
// host main process, so bridge.require is containment-by-convention: a pack may
// ONLY require these host-bundled modules. Anything not listed (fs, child_process,
// node:fs, koffi-abuse paths, etc.) is unreachable through this port. Widening the
// list without review breaks the sandbox model — packs must not gain arbitrary
// module access.
type AllowedRequireId =
  | 'koffi'
  | 'linkedom'
  | 'turndown'
  | '@mozilla/readability'
  | 'electron'
  | '@ff-labs/fff-node'
  | 'better-sqlite3'
  // node builtins: the notify pack resolves its sound asset and spawns the
  // platform player (afplay) through this port. Bare builtins are already
  // reachable in-process (several pack backends use static `import 'node:*'`),
  // so listing them here keeps the port injectable/testable instead of being
  // the only way to reach them. Still a reviewed list — no arbitrary access.
  | 'node:fs'
  | 'node:path'
  | 'node:child_process'
const REQUIRE_ALLOWLIST: readonly AllowedRequireId[] = [
  'koffi',
  'linkedom',
  'turndown',
  '@mozilla/readability',
  'electron',
  // S3: fatiao-file pack backend imports the native fff indexer lazily via
  // hostRequire('@ff-labs/fff-node') — resolves from the HOST app root so its
  // bundled native DLL loads in dev and packaged builds (matches web tools).
  '@ff-labs/fff-node',
  // PORT C: pack pi extensions (and pack backends) may keep their own SQLite
  // store. better-sqlite3 is shipped, asar-unpacked (electron-builder.yml
  // asarUnpack `**/node_modules/better-sqlite3/**`), and its loader is
  // bundle-relative, so the module resolves wherever the require is rooted.
  'better-sqlite3',
  'node:fs',
  'node:path',
  'node:child_process',
]

/**
 * Resolve the host app root. In the Electron main process that is app.getAppPath()
 * (packaged build → resources/app; dev → the source dir). Outside Electron (a
 * non-Electron test harness) fall back to process.cwd() so the port still resolves
 * against the repo's node_modules.
 */
function resolveAppRoot(): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { app } = require('electron') as typeof import('electron')
    if (typeof app?.getAppPath === 'function') return app.getAppPath()
  } catch {
    /* electron not present (non-Electron test context) */
  }
  return process.cwd()
}

/**
 * Builds the per-pack `bridge.require(id)` resolver. It resolves `id` through a
 * require rooted at the HOST app root (via createRequire + pathToFileURL import),
 * then dynamically imports that absolute path so BOTH CJS and ESM host modules load.
 * Non-allowlisted ids throw immediately. Each success is logged (slug + id).
 */
function makeHostRequire(slug: string): (id: string) => Promise<any> {
  const req = createRequire(join(resolveAppRoot(), 'package.json'))
  return async (id: string): Promise<any> => {
    if (!(REQUIRE_ALLOWLIST as readonly string[]).includes(id)) {
      throw new Error(
        `[hostBridge ${slug}] require denied: '${id}' not in HostBridge allowlist [${REQUIRE_ALLOWLIST.join(', ')}]`,
      )
    }
    console.log(`[hostBridge ${slug}] require ${id}`)
    let resolved: string
    try {
      resolved = req.resolve(id)
    } catch {
      // Pure ESM package (e.g. @ff-labs/fff-node: "type":"module" with only "import" export)
      // throws ERR_PACKAGE_PATH_NOT_EXPORTED from CJS req.resolve. Fall back to
      // bare-specifier ESM import which walks node_modules from out/main upward
      // (verified: importing '@ff-labs/fff-node' from out/main succeeds).
      // ponytail: no cache; upgrade when require hot-path needs memoization.
      const mod: any = await import(id)
      return (mod.default ?? mod) as any
    }
    // require.resolve('electron') in the Electron main process returns the
    // builtin marker 'electron' (not a path). Resolve BUILTINS through
    // createRequire, NEVER through dynamic import: `import('electron')` from an
    // ESM main-process chunk goes through the ESM loader's context-aware
    // builtin path and kills the main process on macOS (SIGTRAP inside
    // v8::ValueSerializer during the module request) — measured as the
    // DeepSeek Web "登录" crash. Any other non-absolute/bare resolution keeps
    // the import path so relative specifiers never reach pathToFileURL.
    if (resolved === id) {
      return req(id)
    }
    if (!isAbsolute(resolved)) {
      return import(id)
    }
    return import(pathToFileURL(resolved).href)
  }
}

/**
 * PORT B: resolve an allowlisted host npm module for code that is not a pack
 * backend but still needs the same containment (pack-owned pi extensions run in
 * the host process). Mirrors bridge.require — rejects non-allowlisted ids.
 */
export async function requireHostModule(id: string, slug = 'host'): Promise<any> {
  return makeHostRequire(slug)(id)
}

// ── Host services port (S7b) ──
//
// SECURITY: this allowlist is the trust boundary for host-function calls from a
// pack. A pack runs in-process in the host main process and may ONLY invoke the
// allowlisted host services via bridge.host.call — anything else (runAgentGoal,
// invokePluginTool, etc. by arbitrary name) is unreachable. Widening the list
// without review breaks the sandbox model.
//
// PORT B (pack-owned pi extensions) reuses this exact table for api.hostCall,
// in BOTH processes: the in-process path calls callHostService directly, and the
// sandbox worker sends a `host_call` frame that workerHost dispatches here. The
// caller slug is always loader-bound, so slug-scoped services cannot be spoofed.
// Why each entry is reachable from a pack extension:
//   agentRun          — a pack extension may trigger a follow-up agent run
//   invokePluginTool  — call the pack's own instance tools from an extension
//   getPluginToolDef  — resolve a plugin tool's def/schema before invoking it
//   ensureSessionDir  — materialize the session dir an extension writes into
//   setPluginConfig   — persist pack config from an extension (slug-bound)
//   getPluginConfig   — read the pack's own config from an extension (slug-bound)
//   askRaise          — HITL prompt from an extension: the host raises through
//                       the SAME askUserUi pending registry the ask_user_question
//                       tool uses (no second HITL path) and returns the answer.
//                       Needed only by the sandbox worker seat; the in-process
//                       seat calls raiseAskUser directly. Slug-bound like the
//                       config services; a missing run context rejects clearly.
//   memoryOps         — cross-pack store seam (evolution → whatever pack owns
//                       the memory store); the host only routes by service name.
//   refineOnce        — cross-pack auto-refine seam (memory pack's N-turn review
//                       → evolution pack's reviewAutoRefine gate + one refine
//                       pass); host routes by service name and supplies the
//                       LLM completion (packs have no LLM port).
//   completeOnce      — the pack LLM port itself: builds the same one-shot
//                       completion bridge as refineOnce (current model from
//                       settings, same auth resolution) and answers with plain
//                       text. Used by the memory pack's learn loop, which must
//                       not touch ctx.modelRegistry (the pinned pi's
//                       ModelRegistry has no `complete`).
//   modelStoreChanged — cache-refresh + renderer-notify seam for the models
//                       pack: it owns settings.json/auth.json/models.json, the
//                       host invalidates its model-auth runtime and broadcasts
//                       custom_models_changed after pack CRUD / built-in key
//                       save. The pack stays the store owner; the host only
//                       refreshes caches and notifies.
//   annotateMessage   — attach a durable, renderable annotation (chips) to a
//                       chat message: the host stamps the caller slug, forwards
//                       the payload to the renderer, which merges it onto the
//                       target message and persists it as a ui-event. Generic
//                       for every pack; cosmetic UI data only (no host state).
//   agentCancel       — stop a session's active run (channel `/stop`). Reuses the
//                       exact agent:cancel implementation (abort the run; keep
//                       the native queue; mark the session skip-drain). Returns
//                       {ok:true} / {ok:true,value:{alreadyIdle:true}} and never
//                       throws for an unknown or idle session.
//   setSessionTitle   — rename an EXISTING session row. Channel packs keep a
//                       conversation's title following its agent (agent name,
//                       not the first message), so the host sews the session
//                       index: it rewrites that row only, broadcasts
//                       session:changed and writes a title ui-event. Unknown /
//                       deleted ids answer {ok:false} and are never created.
//   saveProviderKey   — write/clear the caller's OWN `plugin_<slug>` api key in
//                       the OS-encrypted credential store (slug-bound; a pack can
//                       never read a key back out).
//   providerKeyStatus — "does my provider have a key?" boolean only (slug-bound).
//   providerOAuthLogin  — run the BUILTIN OAuth flow for the caller's provider:
//                       `plugin_<slug>` for a normal pack, or a builtin id when an
//                       enabled pack adopts it (provider.json.providerId).
//                       Cancellable from the card via providerOAuthCancel.
//   providerOAuthLogout — drop that credential + refresh every model list.
//   providerOAuthCancel — abort the in-flight login (for the card's Cancel button).
// The list stays minimal, but it is not closed: a shipped pack with a concrete
// need (setSessionTitle, for the agent-bot channel titles) adds a reviewed
// entry rather than hiding the write inside the pack.
type HostServiceFn = (args: unknown, callerSlug?: string) => unknown | Promise<unknown>
// #177: `proactiveTick` was REMOVED from this list together with the proactive
// feature (the user deleted proactive; only the run-complete OS notice stays,
// see notify/backgroundNotice.ts). Keep it out: providing it again would re-arm
// the automation pack's 30-minute judge beat against the user's decision.
// #166: saveProviderKey / providerKeyStatus — the models pack no longer writes
// agent/auth.json plaintext; the host owns the OS-level sealed store. Two names
// (not three) keeps the surface minimal: removal rides on clear:true.
// provider-plugin-split: providerOAuthLogin / providerOAuthLogout /
// providerOAuthCancel — a provider pack's card drives the BUILTIN OAuth flow
// (`rt.login`/`rt.logout`) through the host; the interaction reuses the existing
// modelAuth:event / modelAuth:prompt window channels. The pack never sees a token.
// saveProviderKey / providerKeyStatus / providerOAuth* are SLUG-BOUND: a pack may
// only touch `plugin_<its own slug>` (and a builtin id only when an enabled pack
// adopts it via provider.json.providerId).
// The allowlist stays ONE LINE per name on purpose: packPiExtensions.selfcheck's
// S14 assertions match `HOST_SERVICE_ALLOWLIST[^\n]*'<name>'`.
const HOST_SERVICE_ALLOWLIST = ['agentRun', 'invokePluginTool', 'getPluginToolDef', 'ensureSessionDir', 'setPluginConfig', 'getPluginConfig', 'askRaise', 'memoryOps', 'refineOnce', 'completeOnce', 'modelStoreChanged', 'annotateMessage', 'agentCancel', 'toolApproval', 'setSessionTitle', 'saveProviderKey', 'providerKeyStatus', 'providerOAuthLogin', 'providerOAuthLogout', 'providerOAuthCancel'] as const
const hostServices = new Map<string, HostServiceFn>()

// ── LLM host-service guard (runaway spend, TASK C) ──
//
// `completeOnce` / `refineOnce` are the only SINGLE-SHOT LLM services, so they
// are the only ones guarded here. `agentRun` and `invokePluginTool` also spend
// model time, but they are deliberately NOT capped: the automation scheduler
// legitimately fires several agent jobs at once, and a per-pack in-flight cap
// would turn scheduled work into "busy" errors. Enabled packs already run
// in-process with full node access, so this guard is defence-in-depth against a
// runaway single-shot loop, not a trust boundary.
//
// The sandbox worker abandons its own host_call after its budget, but the host
// keeps working on the abandoned call — so a worker-side timeout alone does not
// cap spend. Keep this deliberately minimal — one payload ceiling, a small
// per-pack in-flight cap and a host-side deadline; NOT a general rate limiter.
// Over-limit calls reject with a clear error the pack may catch or log; the host
// never queues (a queued pack would just learn later that it burned its quota).
/** Max serialized size of an LLM host-call payload (system+user+trajectory). */
export const MAX_LLM_HOST_PROMPT_CHARS = 100_000
/**
 * Max concurrent in-flight LLM host calls per pack slug. The counter is per
 * slug but shared by every seat of that pack (main + each sandbox worker), and
 * a run-end burst (review + flush + consolidate + distill) can fire four
 * single-shot calls across seats. Packs are expected to serialise their own LLM
 * calls; this cap is the runaway-spend backstop, so it must stay above a
 * legitimate burst — 2 was low enough to reject real learn passes.
 */
export const MAX_LLM_HOST_INFLIGHT_PER_PACK = 4
/**
 * Host-side deadline for one guarded LLM call. Without it a wedged provider call
 * (SDK default timeout × retries) could hold an in-flight slot for tens of
 * minutes and make the port reject that pack as "busy" for the whole time.
 * Reaching the deadline frees the slot and rejects the caller; the model call
 * itself has no cancellation path, so it may still finish in the background.
 */
export const LLM_HOST_CALL_TIMEOUT_MS = 600_000
const LLM_HOST_SERVICES: ReadonlySet<string> = new Set(['completeOnce', 'refineOnce'])
const llmHostInflight = new Map<string, number>()

/** Test seam: shrink the LLM host deadline so a selfcheck can observe it. */
let llmHostCallTimeoutMs = LLM_HOST_CALL_TIMEOUT_MS
export function setLlmHostCallTimeoutMsForTest(ms: number): void {
  llmHostCallTimeoutMs = ms
}

/** Serialized payload size in chars; null when unmeasurable (circular args). */
function llmPayloadChars(args: unknown): number | null {
  try {
    return JSON.stringify(args ?? null)?.length ?? 0
  } catch {
    return null
  }
}

/** Test/observability helper: in-flight LLM host calls for one pack slug. */
export function inflightLlmHostCalls(slug: string): number {
  return llmHostInflight.get(slug) ?? 0
}

/**
 * Size ceiling + per-pack in-flight cap for the LLM services. The slot is
 * released in `finally`, so both a resolved and a throwing call free it.
 */
async function callLlmHostService(
  name: string,
  fn: HostServiceFn,
  args: unknown,
  callerSlug?: string,
): Promise<unknown> {
  const chars = llmPayloadChars(args)
  if (chars !== null && chars > MAX_LLM_HOST_PROMPT_CHARS) {
    throw new Error(
      `[hostBridge] ${name} rejected: payload ${chars} chars exceeds the ${MAX_LLM_HOST_PROMPT_CHARS}-char ceiling`,
    )
  }
  const slug = callerSlug ?? 'unknown'
  const inflight = llmHostInflight.get(slug) ?? 0
  if (inflight >= MAX_LLM_HOST_INFLIGHT_PER_PACK) {
    throw new Error(
      `[hostBridge] ${name} busy: ${inflight} LLM host call(s) already in flight for pack '${slug}' (limit ${MAX_LLM_HOST_INFLIGHT_PER_PACK}); retry later`,
    )
  }
  llmHostInflight.set(slug, inflight + 1)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      fn(args, callerSlug),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `[hostBridge] ${name} timed out after ${llmHostCallTimeoutMs}ms (host deadline; slot released)`,
              ),
            ),
          llmHostCallTimeoutMs,
        )
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
    const left = (llmHostInflight.get(slug) ?? 1) - 1
    if (left <= 0) llmHostInflight.delete(slug)
    else llmHostInflight.set(slug, left)
  }
}

/**
 * Register a host function the packs may call via bridge.host.call. Only
 * allowlisted names are accepted (throw otherwise). Idempotent: a second
 * registration of the same name is skipped with a single-line log.
 */
export function provideHostService(name: string, fn: HostServiceFn): void {
  if (!(HOST_SERVICE_ALLOWLIST as readonly string[]).includes(name)) {
    throw new Error(
      `[hostBridge] provideHostService denied: '${name}' not in HOST_SERVICE_ALLOWLIST [${HOST_SERVICE_ALLOWLIST.join(', ')}]`,
    )
  }
  if (hostServices.has(name)) {
    console.log(`[hostBridge] host service already provided (skip): ${name}`)
    return
  }
  hostServices.set(name, fn)
  console.log(`[hostBridge] host service provided: ${name}`)
}

/**
 * Invoke a host-provided service from a pack. Fail-closed: throws if the name
 * is not allowlisted or not currently provided (no silent no-op). Returns the
 * host function's result.
 */
export async function callHostService(name: string, args: unknown, callerSlug?: string): Promise<any> {
  if (!(HOST_SERVICE_ALLOWLIST as readonly string[]).includes(name)) {
    throw new Error(
      `[hostBridge] callHostService denied: '${name}' not in HOST_SERVICE_ALLOWLIST [${HOST_SERVICE_ALLOWLIST.join(', ')}]`,
    )
  }
  const fn = hostServices.get(name)
  if (!fn) {
    throw new Error(`[hostBridge] host service not provided: ${name}`)
  }
  if (LLM_HOST_SERVICES.has(name)) return callLlmHostService(name, fn, args, callerSlug)
  return fn(args, callerSlug)
}

// ── Bridge factory ──

/**
 * Builds a hostBridge for one pack slug. Creates the registry entry if absent
 * (the loader guarantees a fresh slug, so existing entries mean a re-activation
 * that should be skipped). Every registerX validates and records a disposer
 * that removes exactly its own handler.
 */
export function createHostBridge(slug: string, _manifest: PluginManifest | null): HostBridge {
  let entry = activePackBackends.get(slug)
  if (!entry) {
    entry = {
      slug,
      tools: new Map(),
      channels: new Map(),
      services: new Map(),
      retrieval: null,
      lifecycle: [],
      beforeAgentStart: [],
      settled: [],
      disposers: [],
    }
    activePackBackends.set(slug, entry)
  }
  const e = entry

  const addDisposer = (d: () => void | Promise<void>) => {
    e.disposers.push(d)
  }

  return {
    slug,

    require: makeHostRequire(slug),

    host: { call: (name: string, args: unknown) => callHostService(name, args, slug) },

    registerTool(name, fn, meta) {
      if (e.tools.has(name)) {
        throw new Error(`[hostBridge ${slug}] duplicate tool: ${name}`)
      }
      e.tools.set(name, { fn, meta })
      addDisposer(() => {
        e.tools.delete(name)
      })
    },

    registerIpcChannel(channel, handler) {
      if (!channel.startsWith(`${slug}:`)) {
        throw new Error(
          `[hostBridge ${slug}] ipc channel must start with '${slug}:': ${channel}`,
        )
      }
      if (e.channels.has(channel)) {
        throw new Error(`[hostBridge ${slug}] duplicate ipc channel: ${channel}`)
      }
      e.channels.set(channel, handler)
      addDisposer(() => {
        e.channels.delete(channel)
      })
    },

    registerService(name, handler) {
      if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(name)) {
        throw new Error(
          `[hostBridge ${slug}] invalid service name (must match /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/): ${name}`,
        )
      }
      if (e.services.has(name)) {
        throw new Error(`[hostBridge ${slug}] duplicate service: ${name}`)
      }
      e.services.set(name, handler)
      addDisposer(() => {
        e.services.delete(name)
      })
    },

    registerRetrieval(fn) {
      if (e.retrieval) {
        throw new Error(`[hostBridge ${slug}] retrieval already registered`)
      }
      e.retrieval = fn
      addDisposer(() => {
        e.retrieval = null
      })
    },

    onLifecycle(fn) {
      e.lifecycle.push(fn)
      addDisposer(() => {
        const i = e.lifecycle.indexOf(fn)
        if (i >= 0) e.lifecycle.splice(i, 1)
      })
    },

    emitAgentEvent(event) {
      // Resolve the CURRENT run (ALS sessionId → agentToolRunContext). No run →
      // drop the event: the pack cannot know the run, and inventing identity
      // would put a row in a session that did not produce it.
      const ctx = getAgentToolRunContext()
      if (!ctx) return
      ctx.emit(event)
    },

    async askRaise(payload) {
      // HITL through the SAME askUserUi pending registry every ask surface uses
      // (no second path). A missing run context rejects with the same family of
      // message raiseAskUser already produces — never a hang.
      const ctx = getAgentToolRunContext()
      const sessionId = ctx?.sessionId ?? getCurrentAgentSessionId() ?? undefined
      const { raiseAskUser } = await import('../agent/askUserUi')
      const { answer } = await raiseAskUser(payload, sessionId)
      return answer
    },

    createChildSession(opts) {
      const ctx = getAgentToolRunContext()
      if (!ctx?.createChildSession) {
        throw new Error(`[hostBridge ${slug}] createChildSession: no active agent run context`)
      }
      return ctx.createChildSession(opts)
    },

    onBeforeAgentStart(fn) {
      if (typeof fn !== 'function') {
        throw new Error(`[hostBridge ${slug}] onBeforeAgentStart requires a function`)
      }
      e.beforeAgentStart.push(fn)
      addDisposer(() => {
        const i = e.beforeAgentStart.indexOf(fn)
        if (i >= 0) e.beforeAgentStart.splice(i, 1)
      })
    },

    onAgentSettled(fn) {
      if (typeof fn !== 'function') {
        throw new Error(`[hostBridge ${slug}] onAgentSettled requires a function`)
      }
      e.settled.push(fn)
      addDisposer(() => {
        const i = e.settled.indexOf(fn)
        if (i >= 0) e.settled.splice(i, 1)
      })
    },
  }
}

// ── Dispose ──

/**
 * Runs every disposer the pack registered (each registerX contributed one that
 * removes its own handler), then drops the slug entry. Idempotent: a second
 * call on an already-removed slug is a no-op.
 */
export async function disposePackBackend(slug: string): Promise<void> {
  const entry = activePackBackends.get(slug)
  if (!entry) return
  for (const d of entry.disposers) {
    try {
      await d()
    } catch (err) {
      console.error(`[hostBridge] disposer error for ${slug}:`, err)
    }
  }
  activePackBackends.delete(slug)
}

// ── Agent hooks accessor (host wiring, plan §3) ──
//
// Snapshot of every active pack's registered agent hooks, in load order. The
// host composes them into the run's `before_agent_start` (systemPrompt chain)
// and `agent_settled` (fan-out) behaviour. Returns fresh arrays so a caller
// mutating its copy cannot corrupt the registry.
export function listPackAgentHooks(): Array<{
  slug: string
  beforeAgentStart: PackBeforeAgentStartHook[]
  settled: PackAgentSettledHook[]
}> {
  return [...activePackBackends.values()].map((e) => ({
    slug: e.slug,
    beforeAgentStart: [...e.beforeAgentStart],
    settled: [...e.settled],
  }))
}

// ── Lifecycle emit ──
//
// Emits a lifecycle event to active pack backends. app-ready / before-quit are
// broadcasts; plugin-enabled / plugin-disabled carry the toggled slug and must
// reach ONLY that pack (a broadcast made disabling one plugin stop every other
// pack's tick). Each handler is awaited; a throwing handler is logged and
// skipped so one misbehaving pack can't block the others.
export async function emitHostLifecycle(event: PluginLifecycleEvent): Promise<void> {
  // A pack backend loaded AFTER app-ready (boot raced a workshop import, or a
  // later reload/enable) never sees the event and stays half-initialised — e.g.
  // the knowledge pack only calls kbInit()/starts its sidecar on app-ready, so
  // a reload left it reporting 'dataRoot not initialized'. Callers replay the
  // event through `hasHostReadyEmitted()`. (2026-09-25)
  if (event.type === 'app-ready') hostReadyEmitted = true
  const targets = event.slug
    ? [activePackBackends.get(event.slug)].filter((e): e is PackBackend => !!e)
    : activePackBackends.values()
  for (const entry of targets) {
    for (const fn of entry.lifecycle) {
      try {
        await fn(event)
      } catch (err) {
        console.error(`[hostBridge ${entry.slug}] lifecycle ${event.type}:`, err)
      }
    }
  }
}

// ── Invocation ──

/**
 * Invokes a pack-registered service. Throws when the slug is not active or the
 * service name is not registered (fail-closed). No suitable E_* code exists in
 * packages/shared for "plugin backend not active", so a clear plain Error is
 * used per the migration plan.
 */
export async function invokePluginService(
  slug: string,
  name: string,
  args: any,
): Promise<any> {
  const entry = activePackBackends.get(slug)
  if (!entry) {
    throw new Error(`[hostBridge] plugin backend not active: ${slug}`)
  }
  const fn = entry.services.get(name)
  if (!fn) {
    throw new Error(`[hostBridge] plugin service not registered: ${slug}/${name}`)
  }
  return fn(args)
}

/**
 * Invoke a service by NAME across the active pack backends (slug-free). This is
 * the documented cross-pack seam: a pack that provides a store registers a
 * service, consumers reach it through an allowlisted host service that routes
 * here, and the host never learns which slug owns it. Throws when no enabled
 * pack registered the name (fail-closed).
 */
export async function invokeServiceByName(name: string, args: unknown): Promise<any> {
  for (const entry of activePackBackends.values()) {
    const fn = entry.services.get(name)
    if (fn) return fn(args)
  }
  throw new Error(`[hostBridge] no active pack provides service: ${name}`)
}
