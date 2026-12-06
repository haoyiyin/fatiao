// packPiExtensions — PORT B: pack-owned agent extensions.
//
// A pack MAY ship `extension.js` next to plugin.json (plain ESM, no TS/JSX,
// no top-level await). It exports
//
//   export function createExtensions(agent) {
//     return { memory: [(agent) => agent.registerTool(...)], selfImprove: [...] }
//   }
//
// returning an object keyed by capability. Each factory is `(agent) => void` and
// runs in whatever process hosts the agent runtime (Electron main for inproc
// runs, the sandboxed agent worker for sandboxed runs). The factory receives an
// `api` object built BY THAT PROCESS — not over RPC — because the extension
// executes in-process:
//
//   slug                string   pack dir name (rebound by the loader per pack)
//   dataRoot            string   Fatiao data root (agent/, plugins/, ...)
//   agentDir            string   dataRoot/agent (PI_CODING_AGENT_DIR)
//   sessionId           string|null  current run's session, null when idle
//   cwd                 string   session working directory
//   require(id)         Promise  allowlisted host npm ids only (fail-closed)
//   hostCall(name,args) Promise  allowlisted host service (bridge.host.call set)
//   log(msg,...args)    void     process logger (stderr in the worker)
//   seat?               'inproc' | 'worker'  which process hosts the agent runtime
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
// PORT B TODAY: only the hook-heavy packs (`memory`, `selfImprove`) still ship an
// extension.js, plus the generic `agentHooks` key any pack may use to register
// on('context'|'before_provider_request'|'message_end') hooks in the agent
// process. todo / ask / subagent moved to the generic agent-seat
// mechanism (`tools.json` seat:'agent' + backend.js registerTool + the
// hostBridge / worker-agent-backends ports), so their keys are no longer
// accepted here.
//
// Entry-file contract (new name first, legacy fallback):
//   * `extension.js` + `createExtensions`     ← the current contract
//   * `pi-extension.js` + `createPiExtensions` ← the pre-rename contract, still
//     loaded so packs published before the rename keep working with ZERO edits.
//     Per pack the NEW name wins: when both files exist the legacy one is logged
//     as deprecated and never imported.
//   * the export-name fallback is independent of the file name, so a file that
//     only exports the legacy `createPiExtensions` still loads (deprecation-logged).
//
// Fail-closed contract (this module never throws into a run):
//   * no extension entry file       → that pack contributes nothing (silent)
//   * no createExtensions export    → logged, pack skipped
//   * createExtensions throws       → logged, pack skipped, others still load
//   * bad return shape / bad entry  → logged, offending key/entry dropped
// A pack may therefore be half-authored without ever breaking the agent.
//
// The loader is the ONLY place that rebinds `slug` and wraps `hostCall`, so a
// pack cannot reach another pack's host-service scope: the template's hostCall
// takes the loader-injected slug as its third argument (host side), while the
// pack always calls hostCall(name, args).
//
// NOT RENAMED HERE (deliberate): `loadPackPiExtensions` / `resolvePiFactories` /
// `listLoadedPackPiModules` keep their names because `agent/piSession.ts` and
// `agent/sandbox/agentWorker.ts` import and call them, and their own selfchecks
// assert on those literal call sites. Renaming those call sites is a separate
// change (the pack-facing contract is what changed here).

import { existsSync } from 'fs'
import { basename, join } from 'path'
import { pathToFileURL } from 'url'
import { listEnabledPluginMetas, pluginsRoot } from '../pluginsStore'

/** Per-pack extension entry file name. Fixed for now; a manifest override can land later. */
export const PACK_AGENT_EXTENSION_FILE = 'extension.js'

/**
 * LEGACY entry file name, kept ONLY as a fallback: packs published before the
 * neutral rename (and packs authored against the old docs) still load unchanged.
 */
export const PACK_LEGACY_PI_EXTENSION_FILE = 'pi-extension.js'

/** Export name the current contract requires. */
export const PACK_AGENT_EXTENSION_CREATE = 'createExtensions'

/** LEGACY exported factory name; accepted as a fallback (deprecation-logged). */
export const PACK_LEGACY_PI_EXTENSION_CREATE = 'createPiExtensions'

/** Capability keys a pack's extension may contribute factories for. */
export const PACK_AGENT_EXTENSION_CAPABILITIES = ['memory', 'selfImprove', 'agentHooks'] as const
export type PackAgentExtensionCapability = (typeof PACK_AGENT_EXTENSION_CAPABILITIES)[number]

export type PackAgentExtensionFactory = (agent: any) => void | Promise<void>
export type PackAgentExtensions = Partial<Record<PackAgentExtensionCapability, PackAgentExtensionFactory[]>>

/** Factory a host builtin is wrapped in before being used as a fallback. */
export type PackAgentHostFactory = PackAgentExtensionFactory

/** Host-side hostCall implementation: receives the loader-bound pack slug. */
export type PackAgentHostCall = (name: string, args: unknown, slug: string) => Promise<unknown>

/**
 * The pack-visible api. `hostCall` is always 2-arg here — the loader binds the
 * third (slug) argument to the template's `PackAgentHostCall`.
 */
export type PackAgentExtensionApi = {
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
  /** #286 — owner bot this run belongs to (drives memory/skills/model resolution). */
  botId?: string
  require(id: string): Promise<any>
  hostCall(name: string, args: unknown): Promise<unknown>
  log(message: string, ...args: unknown[]): void
  /** 'inproc' = Electron main host, 'worker' = sandboxed agent worker. */
  seat?: 'inproc' | 'worker'
  /** Child agent session; resolves to runChildSession's { abort, dispose, steer, done }. */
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
export type PackAgentApiTemplate = Omit<
  PackAgentExtensionApi,
  'slug' | 'dataDir' | 'require' | 'hostCall' | 'log' | 'askRaise'
> & {
  slug?: string
  /** Two-arg form: the loader binds the pack slug as the second argument. */
  require: (id: string, slug: string) => Promise<any>
  hostCall: PackAgentHostCall
  /** Two-arg form; the loader binds the pack slug so the worker can use hostCall. */
  askRaise?: (payload: unknown, slug: string) => Promise<unknown>
  log?: PackAgentExtensionApi['log']
}

const defaultLog: PackAgentExtensionApi['log'] = (message, ...args) =>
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

/** The entry file the loader picked for one pack dir. */
export type PackExtensionFileHit = {
  /** Absolute path of the file to import. */
  file: string
  /** File name only (log-friendly). */
  name: string
  /** True when this is the LEGACY file (deprecation-logged). */
  legacy: boolean
}

/**
 * Picks a pack's extension entry file: `extension.js` first, the legacy
 * `pi-extension.js` as the fallback. When BOTH exist the legacy file is logged
 * as deprecated and NEVER imported (the new name wins). Never throws.
 */
function pickExtensionFile(
  packDir: string,
  slug: string,
  log: PackAgentExtensionApi['log'],
): PackExtensionFileHit | null {
  const current = join(packDir, PACK_AGENT_EXTENSION_FILE)
  const legacy = join(packDir, PACK_LEGACY_PI_EXTENSION_FILE)
  let hasCurrent: boolean
  let hasLegacy: boolean
  try {
    hasCurrent = existsSync(current)
    hasLegacy = existsSync(legacy)
  } catch {
    return null
  }
  if (hasCurrent) {
    if (hasLegacy) {
      log(
        `pack '${slug}' ships both ${PACK_AGENT_EXTENSION_FILE} and the deprecated ` +
          `${PACK_LEGACY_PI_EXTENSION_FILE}; ignoring the legacy file`,
      )
    }
    return { file: current, name: PACK_AGENT_EXTENSION_FILE, legacy: false }
  }
  if (hasLegacy) {
    log(
      `pack '${slug}' ships the deprecated ${PACK_LEGACY_PI_EXTENSION_FILE}; ` +
        `rename it to ${PACK_AGENT_EXTENSION_FILE} (still supported for now)`,
    )
    return { file: legacy, name: PACK_LEGACY_PI_EXTENSION_FILE, legacy: true }
  }
  return null
}

/**
 * Resolves the extension factory from a loaded ESM module: the current
 * `createExtensions` export first (named, then default, then a default object
 * carrying it), then the legacy `createPiExtensions` the same way. `viaLegacy`
 * reports that only the legacy name was found (deprecation-logged by the caller).
 */
function resolveCreate(mod: unknown): { create?: unknown; viaLegacy: boolean } {
  if (!mod || typeof mod !== 'object') return { viaLegacy: false }
  const m = mod as Record<string, unknown>
  const def = m.default as Record<string, unknown> | undefined

  if (typeof m[PACK_AGENT_EXTENSION_CREATE] === 'function') {
    return { create: m[PACK_AGENT_EXTENSION_CREATE], viaLegacy: false }
  }
  if (typeof m.default === 'function') return { create: m.default, viaLegacy: false }
  if (def && typeof def[PACK_AGENT_EXTENSION_CREATE] === 'function') {
    return { create: def[PACK_AGENT_EXTENSION_CREATE], viaLegacy: false }
  }

  if (typeof m[PACK_LEGACY_PI_EXTENSION_CREATE] === 'function') {
    return { create: m[PACK_LEGACY_PI_EXTENSION_CREATE], viaLegacy: true }
  }
  if (def && typeof def[PACK_LEGACY_PI_EXTENSION_CREATE] === 'function') {
    return { create: def[PACK_LEGACY_PI_EXTENSION_CREATE], viaLegacy: true }
  }
  return { viaLegacy: false }
}

/**
 * Validates + normalizes the object createExtensions returned. Unknown keys are
 * ignored (forward-compatible); non-array capability values and non-function
 * entries are logged and dropped. Never throws.
 */
function normalizeExtensions(
  raw: unknown,
  slug: string,
  exportName: string,
  log: PackAgentExtensionApi['log'],
): PackAgentExtensions {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    if (raw !== undefined && raw !== null) {
      log(`pack '${slug}' ${exportName} returned a non-object; ignored`)
    }
    return {}
  }
  const src = raw as Record<string, unknown>
  const out: PackAgentExtensions = {}
  for (const cap of PACK_AGENT_EXTENSION_CAPABILITIES) {
    const v = src[cap]
    if (v === undefined || v === null) continue
    if (!Array.isArray(v)) {
      log(`pack '${slug}' capability '${cap}' is not an array; ignored`)
      continue
    }
    const fns = v.filter((f): f is PackAgentExtensionFactory => typeof f === 'function')
    if (fns.length !== v.length) {
      log(`pack '${slug}' capability '${cap}' dropped ${v.length - fns.length} non-function entr(ies)`)
    }
    if (fns.length > 0) out[cap] = fns
  }
  return out
}

function bindApi(template: PackAgentApiTemplate, slug: string): PackAgentExtensionApi {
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
 * Scans every ENABLED pack dir for `extension.js` (falling back to the legacy
 * `pi-extension.js`), imports it, calls `createExtensions(api)` (falling back to
 * the legacy `createPiExtensions`), validates the shape and merges the factories
 * by capability. Import/creation/shape failures are logged and skipped — this
 * function resolves with whatever loaded and never rejects for a bad pack.
 */
export async function loadPackPiExtensions(
  dataRoot: string,
  template: PackAgentApiTemplate,
): Promise<PackAgentExtensions> {
  const out: PackAgentExtensions = {}
  const rootLog = template.log ?? defaultLog

  let metas
  try {
    metas = listEnabledPluginMetas(dataRoot)
  } catch (err) {
    rootLog(`enumerate enabled packs failed: ${err instanceof Error ? err.message : String(err)}`)
    return out
  }

  for (const row of metas) {
    const packDir = join(pluginsRoot(dataRoot), row.slug)
    const hit = pickExtensionFile(packDir, row.slug, rootLog)
    if (!hit) continue

    try {
      const mod: unknown = await import(pathToFileURL(hit.file).href)
      loadedPackPiModules.set(row.slug, mod)
      const { create, viaLegacy } = resolveCreate(mod)
      if (viaLegacy) {
        rootLog(
          `pack '${row.slug}' exports the deprecated ${PACK_LEGACY_PI_EXTENSION_CREATE}; ` +
            `rename it to ${PACK_AGENT_EXTENSION_CREATE} (still supported for now)`,
        )
      }
      if (typeof create !== 'function') {
        rootLog(
          `pack '${row.slug}' ${basename(hit.file)} has no ${PACK_AGENT_EXTENSION_CREATE} export; skipped`,
        )
        continue
      }
      const api = bindApi(template, row.slug)
      const raw = await (create as (a: PackAgentExtensionApi) => unknown)(api)
      const exportName = viaLegacy ? PACK_LEGACY_PI_EXTENSION_CREATE : PACK_AGENT_EXTENSION_CREATE
      const norm = normalizeExtensions(raw, row.slug, exportName, rootLog)
      for (const cap of PACK_AGENT_EXTENSION_CAPABILITIES) {
        const fns = norm[cap]
        if (!fns || fns.length === 0) continue
        out[cap] = [...(out[cap] ?? []), ...fns]
      }
    } catch (err) {
      // A pack we cannot load must never fail the run.
      rootLog(
        `pack '${row.slug}' ${basename(hit.file)} skipped: ${err instanceof Error ? err.message : String(err)}`,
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
  loaded: PackAgentExtensions,
  capability: PackAgentExtensionCapability,
  hostBuiltin?: PackAgentHostFactory | null,
): PackAgentExtensionFactory[] {
  const fromPack = loaded[capability]
  if (fromPack && fromPack.length > 0) return fromPack
  return hostBuiltin ? [hostBuiltin] : []
}
