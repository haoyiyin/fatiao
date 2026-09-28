// packPiExtensions — PORT B: pack-owned pi extensions.
//
// A pack MAY ship `pi-extension.js` next to plugin.json (plain ESM, no TS/JSX,
// no top-level await). It exports
//
//   export function createPiExtensions(api) {
//     return { memory: [(pi) => pi.registerTool(...)], selfImprove: [...] }
//   }
//
// returning an object keyed by capability. Each factory is `(pi) => void` and runs
// in whatever process hosts pi (Electron main for inproc runs, the sandboxed
// agent worker for sandboxed runs). The factory receives an `api` object built BY
// THAT PROCESS — not over RPC — because the extension executes in-process:
//
//   slug                string   pack dir name (rebound by the loader per pack)
//   dataRoot            string   Fatiao data root (agent/, plugins/, ...)
//   agentDir            string   dataRoot/agent (PI_CODING_AGENT_DIR)
//   sessionId           string|null  current run's session, null when idle
//   cwd                 string   session working directory
//   require(id)         Promise  allowlisted host npm ids only (fail-closed)
//   hostCall(name,args) Promise  allowlisted host service (bridge.host.call set)
//   log(msg,...args)    void     process logger (stderr in the worker)
//   seat?               'inproc' | 'worker'  which process hosts pi
//   createChildSession?(opts)    Promise<{abort,dispose,steer,done}>; both seats
//   emitEvent?(event)            agent-event emitter when the process has one
//   askRaise?(payload)           HITL raise → Promise<answer>; both seats
//
// The last three are OPTIONAL: the loader passes through whatever the process can
// actually supply and never invents them. `askRaise` is slug-bound like
// `require`/`hostCall` (the process declares `(payload, slug)`), so the worker
// can implement it as a `hostCall('askRaise', payload)` without knowing the pack
// slug up front. `seat` is always set by the loader's caller (main = 'inproc',
// sandbox worker = 'worker').
//
// PORT B TODAY: only the hook-heavy packs (`memory`, `selfImprove`) still ship a
// pi-extension.js, plus the generic `agentHooks` key any pack may use to register
// on('context'|'before_provider_request'|'message_end') hooks in the pi process.
// todo / ask / subagent moved to the generic agent-seat
// mechanism (`tools.json` seat:'agent' + backend.js registerTool + the
// hostBridge / worker-agent-backends ports), so their keys are no longer
// accepted here.
//
// Fail-closed contract (this module never throws into a run):
//   * no pi-extension.js          → that pack contributes nothing (silent)
//   * no createPiExtensions export → logged, pack skipped
//   * createPiExtensions throws    → logged, pack skipped, others still load
//   * bad return shape / bad entry → logged, offending key/entry dropped
// A pack may therefore be half-authored without ever breaking the agent.
//
// The loader is the ONLY place that rebinds `slug` and wraps `hostCall`, so a
// pack cannot reach another pack's host-service scope: the template's hostCall
// takes the loader-injected slug as its third argument (host side), while the
// pack always calls hostCall(name, args).

import { existsSync } from 'fs'
import { join } from 'path'
import { pathToFileURL } from 'url'
import { listEnabledPluginMetas, pluginsRoot } from '../pluginsStore'

/** Optional per-pack file name. Fixed for now; a manifest override can land later. */
export const PACK_PI_EXTENSION_FILE = 'pi-extension.js'

/** Capability keys a pack's pi extension may contribute factories for. */
export const PACK_PI_CAPABILITIES = ['memory', 'selfImprove', 'agentHooks'] as const
export type PackPiCapability = (typeof PACK_PI_CAPABILITIES)[number]

export type PackPiExtensionFactory = (pi: any) => void | Promise<void>
export type PackPiExtensions = Partial<Record<PackPiCapability, PackPiExtensionFactory[]>>

/** Factory a host builtin is wrapped in before being used as a fallback. */
export type PackPiHostFactory = PackPiExtensionFactory

/** Host-side hostCall implementation: receives the loader-bound pack slug. */
export type PackPiHostCall = (name: string, args: unknown, slug: string) => Promise<unknown>

/**
 * The pack-visible api. `hostCall` is always 2-arg here — the loader binds the
 * third (slug) argument to the template's `PackPiHostCall`.
 */
export type PackPiExtensionApi = {
  slug: string
  dataRoot: string
  agentDir: string
  /**
   * The pack's OWN runtime store: <dataRoot>/agent/plugins/<slug>/data.
   * Created on demand by the pack. Host policy keeps it out of the workshop
   * content hash and restores it across pack updates, so it is safe for user data.
   */
  dataDir: string
  sessionId: string | null
  cwd: string
  require(id: string): Promise<any>
  hostCall(name: string, args: unknown): Promise<unknown>
  log(message: string, ...args: unknown[]): void
  /** 'inproc' = Electron main host, 'worker' = sandboxed agent worker. */
  seat?: 'inproc' | 'worker'
  /** Child pi session; resolves to runChildSession's { abort, dispose, steer, done }. */
  createChildSession?: (opts: unknown) => Promise<unknown>
  emitEvent?: (event: unknown) => void
  /** Raise a host HITL prompt and await the user's answer. */
  askRaise?: (payload: unknown) => Promise<unknown>
}

/**
 * What a hosting process supplies. `slug`/`hostCall`/`require`/`askRaise`/`log`
 * are rebound per pack: those functions take an explicit slug (the loader drops
 * it from the pack view).
 */
export type PackPiApiTemplate = Omit<
  PackPiExtensionApi,
  'slug' | 'dataDir' | 'require' | 'hostCall' | 'log' | 'askRaise'
> & {
  slug?: string
  /** Two-arg form: the loader binds the pack slug as the second argument. */
  require: (id: string, slug: string) => Promise<any>
  hostCall: PackPiHostCall
  /** Two-arg form; the loader binds the pack slug so the worker can use hostCall. */
  askRaise?: (payload: unknown, slug: string) => Promise<unknown>
  log?: PackPiExtensionApi['log']
}

const defaultLog: PackPiExtensionApi['log'] = (message, ...args) =>
  console.warn(`[packPi] ${String(message)}`, ...args)

/**
 * Every module `loadPackPiExtensions` imported in THIS process, keyed by slug
 * (same URL → same module instance, so this is the live run-scoped state).
 *
 * FIX 5: teardown must not re-import by path. Uninstall deletes the pack dir
 * first, and a disk scan then finds nothing while the live module still holds
 * the running children — so the broadcast would silently skip the drain.
 */
const loadedPackPiModules = new Map<string, unknown>()

/** Modules imported by `loadPackPiExtensions` in this process (slug → module). */
export function listLoadedPackPiModules(): Array<{ slug: string; mod: unknown }> {
  return [...loadedPackPiModules.entries()].map(([slug, mod]) => ({ slug, mod }))
}

/** Resolves the `createPiExtensions` export from a loaded ESM module. */
function resolveCreate(mod: unknown): unknown {
  if (!mod || typeof mod !== 'object') return undefined
  const m = mod as { createPiExtensions?: unknown; default?: unknown }
  if (typeof m.createPiExtensions === 'function') return m.createPiExtensions
  if (typeof m.default === 'function') return m.default
  const def = m.default as { createPiExtensions?: unknown } | undefined
  if (def && typeof def.createPiExtensions === 'function') return def.createPiExtensions
  return undefined
}

/**
 * Validates + normalizes the object createPiExtensions returned. Unknown keys are
 * ignored (forward-compatible); non-array capability values and non-function
 * entries are logged and dropped. Never throws.
 */
function normalizeExtensions(raw: unknown, slug: string, log: PackPiExtensionApi['log']): PackPiExtensions {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    if (raw !== undefined && raw !== null) {
      log(`pack '${slug}' createPiExtensions returned a non-object; ignored`)
    }
    return {}
  }
  const src = raw as Record<string, unknown>
  const out: PackPiExtensions = {}
  for (const cap of PACK_PI_CAPABILITIES) {
    const v = src[cap]
    if (v === undefined || v === null) continue
    if (!Array.isArray(v)) {
      log(`pack '${slug}' capability '${cap}' is not an array; ignored`)
      continue
    }
    const fns = v.filter((f): f is PackPiExtensionFactory => typeof f === 'function')
    if (fns.length !== v.length) {
      log(`pack '${slug}' capability '${cap}' dropped ${v.length - fns.length} non-function entr(ies)`)
    }
    if (fns.length > 0) out[cap] = fns
  }
  return out
}

function bindApi(template: PackPiApiTemplate, slug: string): PackPiExtensionApi {
  const baseLog = template.log ?? defaultLog
  return {
    ...template,
    slug,
    dataDir: join(pluginsRoot(template.dataRoot), slug, 'data'),
    log: (message: string, ...args: unknown[]) => baseLog(`[${slug}] ${message}`, ...args),
    require: (id: string) => template.require(id, slug),
    hostCall: (name: string, args: unknown) => template.hostCall(name, args, slug),
    // Slug-bound so the worker's implementation can call hostCall('askRaise', …).
    askRaise: template.askRaise ? (payload: unknown) => template.askRaise!(payload, slug) : undefined,
  }
}

/**
 * Scans every ENABLED pack dir for `pi-extension.js`, imports it, calls
 * createPiExtensions(api), validates the shape and merges the factories by
 * capability. Import/creation/shape failures are logged and skipped — this
 * function resolves with whatever loaded and never rejects for a bad pack.
 */
export async function loadPackPiExtensions(
  dataRoot: string,
  template: PackPiApiTemplate,
): Promise<PackPiExtensions> {
  const out: PackPiExtensions = {}
  const rootLog = template.log ?? defaultLog

  let metas
  try {
    metas = listEnabledPluginMetas(dataRoot)
  } catch (err) {
    rootLog(`enumerate enabled packs failed: ${err instanceof Error ? err.message : String(err)}`)
    return out
  }

  for (const row of metas) {
    const file = join(pluginsRoot(dataRoot), row.slug, PACK_PI_EXTENSION_FILE)
    let exists: boolean
    try {
      exists = existsSync(file)
    } catch {
      continue
    }
    if (!exists) continue

    try {
      const mod: unknown = await import(pathToFileURL(file).href)
      loadedPackPiModules.set(row.slug, mod)
      const create = resolveCreate(mod)
      if (typeof create !== 'function') {
        rootLog(`pack '${row.slug}' ${PACK_PI_EXTENSION_FILE} has no createPiExtensions export; skipped`)
        continue
      }
      const api = bindApi(template, row.slug)
      const raw = await (create as (a: PackPiExtensionApi) => unknown)(api)
      const norm = normalizeExtensions(raw, row.slug, rootLog)
      for (const cap of PACK_PI_CAPABILITIES) {
        const fns = norm[cap]
        if (!fns || fns.length === 0) continue
        out[cap] = [...(out[cap] ?? []), ...fns]
      }
    } catch (err) {
      // A pack we cannot load must never fail the run.
      rootLog(
        `pack '${row.slug}' ${PACK_PI_EXTENSION_FILE} skipped: ${err instanceof Error ? err.message : String(err)}`,
      )
      continue
    }
  }

  return out
}

/**
 * Per-capability resolution with host fallback: prefer the pack's factories when
 * it shipped any, otherwise the host builtin (which may itself be absent).
 */
export function resolvePiFactories(
  loaded: PackPiExtensions,
  capability: PackPiCapability,
  hostBuiltin?: PackPiHostFactory | null,
): PackPiExtensionFactory[] {
  const fromPack = loaded[capability]
  if (fromPack && fromPack.length > 0) return fromPack
  return hostBuiltin ? [hostBuiltin] : []
}
