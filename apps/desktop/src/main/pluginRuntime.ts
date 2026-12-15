import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { isAbsolute, join, relative, resolve, sep } from 'path'
import { pathToFileURL } from 'url'
import { FatiaoErrorCode } from '@fatiao/shared'
import {
  getPlugin,
  isPluginEnabledForAnyBot,
  listEnabledPluginMetas,
  listEnabledBackendPluginMetas,
  pluginsRoot,
  readPluginConfig,
  type PluginConfig,
} from './pluginsStore'
import { validatePluginToolSpec, type PluginToolSpec } from './pluginToolSpec'
export { validatePluginToolSpec } from './pluginToolSpec'
export type { PluginToolSpec } from './pluginToolSpec'
import { readPluginManifestFile, DESKTOP_BRIDGE_SLUG } from './pluginManifest'
import {
  activePackBackends,
  hasHostReadyEmitted,
  createHostBridge,
  disposePackBackend,
  emitHostLifecycle,
  invokePluginService,
  provideHostService,
  type HostBridge,
  type PluginLifecycleEvent,
  type PluginToolCtx,
} from './plugins/hostBridge'
// Re-exported so callers (S8/S11 enable/disable wiring) reach the registry and
// invocation helpers from one module.
//
// TODO(S11): call disposePackBackend(slug) on the disable/uninstall path
// (plugin.setEnabled(false) / plugin.remove in pluginTools.ts, plugins:setEnabled
// in pluginsIpc.ts). pluginRuntime.ts itself owns no disable/remove handler, so
// no hook is added here in S1 (per the plan: do not add new hooks in other
// files in this step).
export { disposePackBackend, invokePluginService, activePackBackends, createHostBridge }
export type { HostBridge, PluginLifecycleEvent }
import { assertSafeUrl, assertResolvedIp } from './tools/urlGuard'
import { migratePackDataForSlug } from './seedPlugins'
import { resolveSessionCwd } from './session/store'
import { withInputMutex } from './agent/inputMutex'
import { getAgentToolRunContext } from './agent/agentToolRunContext'
import { capabilityEnabled } from './pluginHost/capabilityRegistry'
// Desktop bridge executes an EXISTING host registry tool (never koffi direct):
// the spec references a registry tool name; the host runs THAT tool's execute.
import { getTool, invokeTool } from './tools/registry'
import { isDeniedToolName } from './tools/denyList'
import { toolCapability } from './agent/bridgePolicy'
import { readStandardProviderMeta, registerStandardProviderBackend } from './pluginHost/standardProviderTemplate'


// ── Types ──

export type PluginToolDef = {
  name: string
  description: string
  parameters: Record<string, unknown>
  /** Native only: which seat executes the tool (default 'host'). */
  seat?: 'host' | 'agent'
  /** Native agent-seat only: forwarded to pi defineTool. */
  promptSnippet?: string
  promptGuidelines?: string[]
  /** Native agent-seat only: suppress tool_start/tool_end UI rows. */
  silent?: boolean
}

export type PluginToolResult =
  | { ok: true; value: unknown }
  | { ok: false; message: string; fatiaoCode?: string }

// Resolved session values threaded from an execute path. Present only when the
// plugin manifest declares capabilities.sessionContext AND a session is known.
type SessionCtx = { id: string; runId: string }

/** True iff the plugin manifest opts into session-context interpolation. */
function hasSessionContext(pluginDir: string): boolean {
  const manifest = readPluginManifestFile(pluginDir)
  return manifest?.capabilities?.sessionContext === true
}

function hasCapability(pluginDir: string, capability: string): boolean {
  const manifest = readPluginManifestFile(pluginDir)
  return (manifest?.capabilities as Record<string, unknown> | undefined)?.[capability] === true
}

/**
 * All plugin instance tools are 免批 (Stage-1). Plugin enablement is the sole
 * trust gate. Kept for selfcheck parity — always returns 1.
 */
export function getPluginToolStage(_name: string, _dataRoot: string): 1 | 2 {
  return 1
}

// ── Name helpers ──

const RESERVED_PLUGIN_TOOL_NAMES = new Set([
  'plugin.list',
  'plugin.author',
  'plugin.setEnabled',
  'plugin.remove',
])

const PLUGIN_TOOL_NAME_RE = /^plugin\.[a-z0-9]+(?:-[a-z0-9]+)*\.[a-z0-9]+(?:-[a-z0-9]+)*$/

export function isPluginInstanceName(name: string): boolean {
  return PLUGIN_TOOL_NAME_RE.test(name) && !RESERVED_PLUGIN_TOOL_NAMES.has(name)
}

function slugAndToolFromName(name: string): { slug: string; tool: string } | null {
  const m = /^plugin\.([a-z0-9]+(?:-[a-z0-9]+)*)\.([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(name)
  if (!m) return null
  return { slug: m[1], tool: m[2] }
}

// ── Pack backend loader (S1 precursor) ──
//
// A pack MAY ship a `backend.js` next to plugin.json. It is OPTIONAL: when the
// file is absent the loader returns silently and no behavior changes. The
// loader is wired as infrastructure only in this step — no enabled-pack path
// calls it yet. The actual enable/disable call sites (syncFamilyRegistrations
// in familyTools.ts, plugin.setEnabled / plugin.remove in pluginTools.ts) are
// touched in later steps (S8/S11); see TODOs below.

/**
 * Monotonic cache-bust counter for pack backend imports (FIX 11). Node ESM
 * caches modules by URL, so re-loading a pack whose files changed on disk
 * (workshop update) would silently run the OLD module. The query is invisible
 * to pack code: fileURLToPath/createRequire drop it and relative imports
 * resolve against the containing directory.
 */
let packBackendLoadSeq = 0

/**
 * W2-C single-flight guard (mac R2-B12): one in-flight load per slug.
 *
 * The `activePackBackends.has(slug)` fast path below can only be honoured once
 * a load FINISHED — the entry is created inside `createHostBridge`, which runs
 * after `await import(...)`. Two loads for the same slug that start before the
 * first one registers both pass the guard, both call `createHostBridge(slug)`
 * (the second REUSES the first entry) and both run `register()`, so the second
 * `registerTool('file.search')` throws `[hostBridge file] duplicate tool: …`,
 * the catch then disposes the shared entry, and the pack is left half-dead until
 * the next load. That is exactly what an enable transition (pluginsStore
 * setPluginEnabled → loadPackBackend) racing the family-sync path
 * (familyTools loadFamilyExecutors → loadPackBackend) produced on mac.
 *
 * The first caller owns the promise; every later caller for the same slug awaits
 * that same promise and returns without importing again. The lock is released in
 * a `finally`, so a failed load never wedges the slug — the next call retries.
 * The lock deliberately covers import + register ONLY: `setDataRoot` and the
 * app-ready replay stay outside it (post-resolve work for the owning caller).
 * One asymmetry is repaired explicitly: if a dataRoot-less caller wins the race
 * (familyTools.ts loadFamilyExecutors calls `loadPackBackend(dir, slug)` with no
 * dataRoot), a joiner that DOES hold a dataRoot re-applies it through the same
 * idempotent setDataRoot service, so the pack is never left un-rooted. Before
 * this guard the same race threw + rolled the whole entry back, so the pack was
 * left dead instead of merely un-rooted.
 */
const loadLocks = new Map<string, { promise: Promise<void>; dataRoot?: string }>()

/**
 * Loads a pack's backend.js (if present) and runs its `register(bridge)` once.
 * Returns without throwing when the backend file is absent (backends optional).
 * Throws (pack-attributed) when the import fails or the module has no usable
 * register export — tool/service registration failures must surface, not be
 * swallowed (AGENTS.md rule).
 *
 * Single-flight (W2-C / mac R2-B12): the import + register half runs in
 * `doLoadPackBackend` behind the per-slug `loadLocks` promise, so concurrent
 * loads of one slug can never both call `register()` against the same
 * hostBridge entry (duplicate tool → rolled-back, half-dead pack). The
 * `setDataRoot` + app-ready replay below stay OUTSIDE the lock: they run after
 * the promise resolves, exactly as before, and only for the caller that owned
 * the load.
 */
export async function loadPackBackend(
  packRoot: string,
  slug: string,
  dataRoot?: string,
): Promise<void> {
  // Guard: load once per slug; skip if already active.
  if (activePackBackends.has(slug)) return

  // Single-flight (W2-C / mac R2-B12): a load for this slug is already running
  // and has not reached createHostBridge yet (so the fast path above cannot see
  // it). Await that load instead of racing it into a duplicate-tool
  // registration; the owner runs the post-load steps below.
  const pending = loadLocks.get(slug)
  if (pending) {
    await pending.promise
    // The owner may have been a caller WITHOUT a dataRoot (family-tools sync
    // calls loadPackBackend(dir, slug) — no root). This caller often holds the
    // root (enable transition / workshop reload); apply it en route, through
    // the same idempotent setDataRoot service the owner path uses, so the pack
    // is never left un-rooted just because the other racer won the lock.
    if (dataRoot && !pending.dataRoot) {
      const rootSvc = activePackBackends.get(slug)?.services.get('setDataRoot')
      if (typeof rootSvc === 'function') {
        try {
          await rootSvc({ root: dataRoot })
        } catch (err) {
          console.error(`[pluginRuntime] setDataRoot for '${slug}' failed (joiner):`, err)
        }
      }
    }
    return
  }

  const lock = doLoadPackBackend(packRoot, slug, dataRoot)
  loadLocks.set(slug, { promise: lock, dataRoot })
  try {
    await lock
  } finally {
    // Always released, also on failure: the next load must be able to retry.
    loadLocks.delete(slug)
  }

  // Pack backends keep their data root in module state and expose it through a
  // `setDataRoot` service (windows / automation / knowledge). Every load — boot
  // and, critically, the workshop-install/sync reload — imports a FRESH module,
  // so the root the pack received earlier is gone. Re-apply it (idempotent);
  // without this a post-boot reload left KB/automation with an uninitialised
  // store ("dataRoot not initialized" / "Load failed", 2026-09-25 ARM VM).
  const setRoot = activePackBackends.get(slug)?.services.get('setDataRoot')
  if (dataRoot && typeof setRoot === 'function') {
    try {
      await setRoot({ root: dataRoot })
    } catch (err) {
      console.error(`[pluginRuntime] setDataRoot for '${slug}' failed:`, err)
    }
  }

  // A backend loaded after app-ready missed the event (boot raced a workshop
  // import, or a later reload/enable): packs start host-dependent work there —
  // knowledge calls kbInit() + starts its sidecar, automation starts its 15s
  // tick. Replay it so a reload does not leave them half-initialised.
  if (hasHostReadyEmitted()) {
    for (const fn of activePackBackends.get(slug)?.lifecycle ?? []) {
      try {
        await fn({ type: 'app-ready' })
      } catch (err) {
        console.error(`[pluginRuntime] app-ready replay for '${slug}' failed:`, err)
      }
    }
  }
}

/**
 * The import + register half of a pack backend load. Never call this directly:
 * it is NOT single-flight, it is the body `loadPackBackend` runs once per slug.
 *
 * Resolution: manifest `backend` field overrides the filename; otherwise the
 * loader falls back to `backend.js`. `pathToFileURL` is MANDATORY on win32 so
 * the file: URL import resolves correctly.
 */
async function doLoadPackBackend(
  packRoot: string,
  slug: string,
  dataRoot?: string,
): Promise<void> {
  // Data-layout migration (agent/memory → plugins/memory/data, …) runs the
  // moment the pack becomes able to read its own store — before its backend is
  // imported and before anything else in this load path. Inert until the pack
  // ships extension.js (migratePackDataForSlug gates on that). Fail-soft: it
  // never throws, so a locked legacy file cannot break pack activation.
  if (dataRoot) migratePackDataForSlug(dataRoot, slug)

  const manifest = readPluginManifestFile(packRoot)
  const backendFile = manifest?.backend ?? 'backend.js'
  const backendPath = join(packRoot, backendFile)
  if (!existsSync(backendPath)) {
    // Fallback to standard provider template if manifest declares provider brick and meta is readable.
    if (manifest?.bricks && manifest.bricks.includes('provider')) {
      const meta = readStandardProviderMeta(packRoot, slug)
      if (meta) {
        const bridge = createHostBridge(slug, manifest)
        try {
          registerStandardProviderBackend(bridge as any, packRoot, slug)
        } catch (err) {
          // Roll back any partial registration before rethrowing.
          await disposePackBackend(slug).catch(() => {})
          throw new Error(
            `[pluginRuntime] standard provider backend registration failed for pack '${slug}': ${err instanceof Error ? err.message : String(err)}`,
          )
        }
        return
      }
    }
    return // backends optional; silent
  }

  let mod: { register?: unknown; default?: unknown }
  try {
    mod = (await import(
      `${pathToFileURL(backendPath).href}?v=${++packBackendLoadSeq}`
    )) as typeof mod
  } catch (err) {
    throw new Error(
      `[pluginRuntime] failed to import backend for pack '${slug}' at ${backendPath}: ${err instanceof Error ? err.message : String(err)}`,
    )
  }

  const registerFn = resolveRegister(mod)
  if (typeof registerFn !== 'function') {
    throw new Error(
      `[pluginRuntime] backend for pack '${slug}' has no register export (expected named export 'register' or a default exporting a register function)`,
    )
  }

  const bridge = createHostBridge(slug, manifest)
  try {
    const extra = await registerFn(bridge)
    if (typeof extra === 'function') {
      // register() may return a disposer fn; keep it as an extra disposer.
      activePackBackends.get(slug)?.disposers.push(extra as () => void | Promise<void>)
    }
  } catch (err) {
    // Roll back any partial registration before rethrowing.
    await disposePackBackend(slug).catch(() => {})
    throw new Error(
      `[pluginRuntime] backend register() failed for pack '${slug}': ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

/** Accepts named `register`, a default function, or a default object with `.register`. */
function resolveRegister(mod: { register?: unknown; default?: unknown }): unknown {
  if (typeof mod.register === 'function') return mod.register
  if (typeof mod.default === 'function') return mod.default
  const def = mod.default as { register?: unknown } | undefined
  if (def && typeof def.register === 'function') return def.register
  return undefined
}

/**
 * Enumerates enabled packs and loads each backend once. Additive helper for
 * the enable flow; NOT called by any existing path in this step.
 *
 * TODO(S8): call from syncFamilyRegistrations (familyTools.ts) after family
 * tool registration, so a freshly enabled pack's backend boots.
 */
export async function loadEnabledPackBackends(dataRoot: string): Promise<void> {
  // #265 multi-bot: a pack enabled on a NON-default bot must still boot here,
  // even when `default` has it switched off (there is one backend per pack, and
  // the process keeps it while ANY bot has it on).
  for (const row of listEnabledBackendPluginMetas(dataRoot)) {
    // Migration also runs for already-active slugs (the loop `continue` below
    // skips their load) so a boot after an install/sync still converges.
    migratePackDataForSlug(dataRoot, row.slug)
    if (activePackBackends.has(row.slug)) continue
    // Per-pack isolation: a broken pack stays fail-closed (its tools/services
    // are simply absent), but one bad pack must not abort the loop — that used
    // to starve every later pack AND the app-ready lifecycle (automation's
    // tick, knowledge's setDataRoot), which surfaced as unrelated plugins
    // reporting "dataRoot not initialized"/"Load failed" (2026-09-25 ARM VM).
    try {
      await loadPackBackend(join(pluginsRoot(dataRoot), row.slug), row.slug, dataRoot)
      // fail-closed: every kind:'native' spec must have a backend handler
      const specs = readPluginToolSpecs(dataRoot, row.slug).filter((s) => s.kind === 'native')
      for (const spec of specs) {
        if (!activePackBackends.get(row.slug)?.tools.has(spec.name)) {
          throw new Error(`[pluginRuntime] native tool '${spec.name}' declared in ${row.slug}/tools.json but not registered by backend.js`)
        }
      }
    } catch (err) {
      console.error(`[pluginRuntime] pack '${row.slug}' failed to activate:`, err)
    }
  }
}

/**
 * FIX 11: (re)activate ONE pack's backend after its content changed under it
 * (workshop install / sync update). `loadEnabledPackBackends` only runs at
 * boot, so without this a freshly installed pack's UI (`ctx.host.call`) fails
 * with 'plugin backend not active' until the app restarts.
 *
 * Disposes any stale registration first — the registered handlers belong to
 * the OLD module object, the new files must be what runs — then loads the new
 * code and emits the enable lifecycle, exactly like setPluginEnabled(true).
 * No-op (returns false) when the pack is disabled or ships no backend.js.
 * Throws when the fresh code fails to load; the caller decides whether that is
 * fatal (for a workshop install it is not: a broken pack backend must not make
 * the install itself fail).
 */
export async function reloadPackBackend(dataRoot: string, slug: string): Promise<boolean> {
  const row = getPlugin(dataRoot, slug)
  if (!row) return false
  // Any-bot union: enabled on a non-default bot must still hot-reload.
  if (!row.enabled && !isPluginEnabledForAnyBot(dataRoot, slug)) return false
  await disposePackBackend(slug)
  await loadPackBackend(join(pluginsRoot(dataRoot), slug), slug, dataRoot)
  // Same fail-closed native-tool check loadEnabledPackBackends performs.
  const specs = readPluginToolSpecs(dataRoot, slug).filter((s) => s.kind === 'native')
  for (const spec of specs) {
    if (!activePackBackends.get(slug)?.tools.has(spec.name)) {
      throw new Error(`[pluginRuntime] native tool '${spec.name}' declared in ${slug}/tools.json but not registered by backend.js`)
    }
  }
  await emitHostLifecycle({ type: 'plugin-enabled', slug })
  return true
}

/**
 * FIX 10 (update half): dispose a loaded pack backend BEFORE its directory is
 * renamed/deleted (sqlite on win32 opens without FILE_SHARE_DELETE, so the
 * rename itself can fail with EPERM while the pack holds the file). Fail-soft:
 * a pack with no active backend is a no-op, a throwing disposer is logged.
 */
export async function deactivatePackBackend(slug: string): Promise<void> {
  await disposePackBackend(slug).catch((err) =>
    console.error(`[pluginRuntime] dispose before replace failed for '${slug}':`, err),
  )
}

// ── Load ──

export function readPluginToolSpecs(dataRoot: string, slug: string): PluginToolSpec[] {
  const path = join(pluginsRoot(dataRoot), slug, 'tools.json')
  if (!existsSync(path)) return []
  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as { tools?: unknown }
    if (!Array.isArray(raw.tools)) return []
    const out: PluginToolSpec[] = []
    for (const t of raw.tools) {
      const v = validatePluginToolSpec(t)
      if (!v.ok || !v.tool) {
        console.warn(`[pluginRuntime] skip bad tool in ${slug}/tools.json: ${v.message}`)
        continue
      }
      out.push(v.tool)
    }
    return out
  } catch {
    return []
  }
}

export function listEnabledPluginToolDefs(dataRoot: string): PluginToolDef[] {
  const out: PluginToolDef[] = []
  for (const row of listEnabledPluginMetas(dataRoot)) {
    for (const spec of readPluginToolSpecs(dataRoot, row.slug)) {
      // Desktop specs belong to the FAMILY layer (registered via familyTools),
      // not the plugin-instance tool layer. Exposing them here constructs a
      // `plugin.<slug>.<name>` instance tool whose api-name conversion then
      // fails isPluginInstanceTool, and sandbox buildStart crashes with
      // "No tool registered for schema". Skip BEFORE name construction so
      // desktop specs never surface as plugin instance tools.
      if (spec.kind === 'desktop') continue
      out.push({
        name: `plugin.${row.slug}.${spec.name}`,
        description: spec.description,
        parameters: spec.parameters,
        ...(spec.seat !== undefined ? { seat: spec.seat } : {}),
        ...(spec.promptSnippet !== undefined ? { promptSnippet: spec.promptSnippet } : {}),
        ...(spec.promptGuidelines !== undefined ? { promptGuidelines: spec.promptGuidelines } : {}),
        ...(spec.silent !== undefined ? { silent: spec.silent } : {}),
      })
    }
  }
  return out
}

export function getPluginToolDef(dataRoot: string, name: string): PluginToolDef | null {
  const parsed = slugAndToolFromName(name)
  if (!parsed) return null
  if (!listEnabledPluginMetas(dataRoot).some((r) => r.slug === parsed.slug)) return null
  const spec = readPluginToolSpecs(dataRoot, parsed.slug).find((s) => s.name === parsed.tool)
  if (!spec) return null
  // Desktop specs are FAMILY-layer tools, never plugin instance tools; do not
  // resolve an instance def for them (see listEnabledPluginToolDefs).
  if (spec.kind === 'desktop') return null
  return {
    name: `plugin.${parsed.slug}.${spec.name}`,
    description: spec.description,
    parameters: spec.parameters,
    ...(spec.seat !== undefined ? { seat: spec.seat } : {}),
    ...(spec.promptSnippet !== undefined ? { promptSnippet: spec.promptSnippet } : {}),
    ...(spec.promptGuidelines !== undefined ? { promptGuidelines: spec.promptGuidelines } : {}),
    ...(spec.silent !== undefined ? { silent: spec.silent } : {}),
  }
}

export function getPluginToolSchema(dataRoot: string, name: string): Record<string, unknown> | null {
  return getPluginToolDef(dataRoot, name)?.parameters ?? null
}

// ── Agent-seat name helpers (plan §5) ──

/** `plugin.<slug>.<tool>` → API-safe `plugin_<slug>_<tool>` (dots in a tool name stay underscores). */
function toAgentSeatApiName(slug: string, tool: string): string {
  return `plugin.${slug}.${tool}`.replace(/\./g, '_')
}

/**
 * API names of every ENABLED pack's native seat:'agent' tool. The host composes
 * the run's active-tool list + the worker's `toolNames` from this; the pack
 * owns the executor.
 */
export function listAgentSeatToolApiNames(dataRoot: string): string[] {
  const out: string[] = []
  for (const row of listEnabledPluginMetas(dataRoot)) {
    for (const spec of readPluginToolSpecs(dataRoot, row.slug)) {
      if (spec.kind !== 'native' || spec.seat !== 'agent') continue
      out.push(toAgentSeatApiName(row.slug, spec.name))
    }
  }
  return out
}

/**
 * Subset of {@link listAgentSeatToolApiNames} whose tools suppress the
 * tool_start/tool_end UI rows. Per plan §1 the default for seat:'agent' is
 * silent, so only an explicit `silent: false` opts a tool back into the rows.
 */
export function listAgentSeatSilentApiNames(dataRoot: string): string[] {
  const out: string[] = []
  for (const row of listEnabledPluginMetas(dataRoot)) {
    for (const spec of readPluginToolSpecs(dataRoot, row.slug)) {
      if (spec.kind !== 'native' || spec.seat !== 'agent') continue
      if (spec.silent === false) continue
      out.push(toAgentSeatApiName(row.slug, spec.name))
    }
  }
  return out
}

// ── Interpolation (no eval) ──

function interpolate(
  template: string,
  args: Record<string, unknown>,
  config: PluginConfig,
  sessionCtx?: SessionCtx,
): string {
  return template.replace(
    /\{\{(?:config\.([a-z0-9]+(?:-[a-z0-9]+)*)|input\.([a-z0-9]+(?:-[a-z0-9]+)*)|session\.(id|runId)|([a-z0-9-]+))\}\}/g,
    (
      _m,
      cfgKey: string | undefined,
      inputKey: string | undefined,
      sessionKey: string | undefined,
      argKey: string | undefined,
    ) => {
      if (cfgKey) return String(config[cfgKey] ?? '')
      // Only resolve {{session.*}} when a session context is in scope (flag on
      // AND session known). Otherwise leave the literal untouched.
      if (sessionKey) return sessionCtx ? String((sessionCtx as Record<string, string>)[sessionKey] ?? '') : _m
      const key = inputKey ?? argKey
      return String(args[key!] ?? '')
    },
  )
}

function interpolateHeaders(
  headers: Record<string, string> | undefined,
  args: Record<string, unknown>,
  config: PluginConfig,
  sessionCtx?: SessionCtx,
): Record<string, string> | undefined {
  if (!headers) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) out[k] = interpolate(v, args, config, sessionCtx)
  return out
}

// ── HTTP (thin manual-redirect fetch; no cookie jar, no browser fallback) ──

const MAX_REDIRECTS = 10
const MAX_BYTES = 2 * 1024 * 1024

async function httpInvoke(
  spec: NonNullable<PluginToolSpec['http']>,
  args: Record<string, unknown>,
  config: PluginConfig,
  sessionCtx?: SessionCtx,
): Promise<PluginToolResult> {
  const urlRaw = interpolate(spec.url, args, config, sessionCtx)
  let current: URL

  const firstSafe = assertSafeUrl(urlRaw)
  if (!firstSafe.ok) return firstSafe
  current = firstSafe.url

  for (let redirects = 0; ; redirects++) {
    if (redirects > MAX_REDIRECTS) {
      return { ok: false, message: 'Too many redirects', fatiaoCode: FatiaoErrorCode.FETCH_NETWORK }
    }

    const resolved = await assertResolvedIp(current.hostname)
    if (!resolved.ok) return resolved

    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(new Error('Request timed out')), spec.timeoutMs)

    let resp: Response
    try {
      resp = await fetch(current.href, {
        method: spec.method,
        redirect: 'manual',
        signal: controller.signal,
        headers: interpolateHeaders(spec.headers, args, config, sessionCtx),
        body: spec.method === 'POST' && spec.body !== undefined ? interpolate(spec.body, args, config, sessionCtx) : undefined,
      })
    } catch (err: unknown) {
      clearTimeout(timeout)
      const msg = err instanceof Error ? err.message : String(err)
      return {
        ok: false,
        message: msg,
        fatiaoCode: controller.signal.aborted ? FatiaoErrorCode.FETCH_TIMEOUT : FatiaoErrorCode.FETCH_NETWORK,
      }
    }
    clearTimeout(timeout)

    const location = resp.headers.get('location')
    if (
      location &&
      (resp.status === 301 || resp.status === 302 || resp.status === 303 ||
        resp.status === 307 || resp.status === 308)
    ) {
      let nextUrl: URL
      try {
        nextUrl = new URL(location, current)
      } catch {
        return { ok: false, message: `Invalid redirect location: ${location}`, fatiaoCode: FatiaoErrorCode.FETCH_BAD_URL }
      }
      const safe = assertSafeUrl(nextUrl.href)
      if (!safe.ok) return safe
      current = safe.url
      continue
    }

    const contentType = resp.headers.get('content-type') ?? 'unknown'

    const reader = resp.body?.getReader()
    if (!reader) {
      return {
        ok: true,
        value: { status: resp.status, contentType, bodyText: '' },
      }
    }

    const chunks: Buffer[] = []
    let total = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.length
        if (total > MAX_BYTES) {
          await reader.cancel().catch(() => {})
          return {
            ok: false,
            message: `Response body exceeds ${MAX_BYTES} bytes`,
            fatiaoCode: FatiaoErrorCode.FETCH_TOO_LARGE,
          }
        }
        chunks.push(Buffer.from(value))
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        ok: false,
        message: msg,
        fatiaoCode: controller.signal.aborted ? FatiaoErrorCode.FETCH_TIMEOUT : FatiaoErrorCode.FETCH_NETWORK,
      }
    }

    const bodyText = Buffer.concat(chunks).toString('utf-8').slice(0, MAX_BYTES)
    return {
      ok: true,
      value: { status: resp.status, contentType, bodyText },
    }
  }
}

// ── Invoke ──

/**
 * Wrap an agent-seat tool's return value for pi: a string is passed through
 * verbatim (the pack authored the model-facing text), undefined becomes 'ok',
 * anything else is JSON-serialized. The bridge (piTools.bridgePluginTool) then
 * renders it as the tool result.
 */
function wrapAgentToolResult(value: unknown): unknown {
  if (typeof value === 'string') return value
  if (value === undefined) return 'ok'
  return JSON.stringify(value)
}

export async function invokePluginTool(
  dataRoot: string,
  name: string,
  args: unknown,
  session?: { id: string; runId?: string; signal?: AbortSignal },
): Promise<PluginToolResult> {
  const parsed = slugAndToolFromName(name)
  if (!parsed) return { ok: false, message: `Invalid plugin tool name: ${name}` }
  const pluginDir = join(pluginsRoot(dataRoot), parsed.slug)
  // inputMutex: serialize plugin execution with host key/mouse input tools so
  // the plugin can't interleave with synthetic input on the shared cursor.
  const run = () => invokePluginToolInner(dataRoot, name, args, session)
  return hasCapability(pluginDir, 'inputMutex') ? withInputMutex(run) : run()
}

async function invokePluginToolInner(
  dataRoot: string,
  name: string,
  args: unknown,
  session?: { id: string; runId?: string; signal?: AbortSignal },
): Promise<PluginToolResult> {
  const parsed = slugAndToolFromName(name)
  if (!parsed) return { ok: false, message: `Invalid plugin tool name: ${name}` }

  const meta = listEnabledPluginMetas(dataRoot).find((r) => r.slug === parsed.slug)
  if (!meta) return { ok: false, message: `Plugin not found or disabled: ${parsed.slug}` }

  const spec = readPluginToolSpecs(dataRoot, parsed.slug).find((s) => s.name === parsed.tool)
  if (!spec) return { ok: false, message: `Plugin tool not found: ${name}` }

  const argObj = args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {}
  const pluginDir = join(pluginsRoot(dataRoot), parsed.slug)
  const config = readPluginConfig(pluginDir)
  // Thread session only when the pack opted in AND a session is known at call
  // time. runId may be absent → resolved as empty string by interpolate.
  const sessionCtx = session && hasSessionContext(pluginDir) ? { id: session.id, runId: session.runId ?? '' } : undefined

  if (spec.kind === 'text') {
    return { ok: true, value: { text: interpolate(spec.text!, argObj, config, sessionCtx) } }
  }

  if (spec.kind === 'artifact') {
    if (!hasCapability(pluginDir, 'artifacts')) return { ok: false, message: 'artifact capability required' }
    if (!session) return { ok: false, message: 'session required' }
    const usesSession = /\{\{session\.(?:id|runId)\}\}/.test(spec.fileName!) || /\{\{session\.(?:id|runId)\}\}/.test(spec.content!)
    if (usesSession && !hasCapability(pluginDir, 'sessionFiles')) return { ok: false, message: 'sessionFiles capability required' }
    // Session interpolation for artifacts follows sessionFiles (not sessionContext).
    const artifactSessionCtx = hasCapability(pluginDir, 'sessionFiles') ? { id: session.id, runId: session.runId ?? '' } : undefined
    const cwd = resolveSessionCwd(session.id, dataRoot)
    const relPath = interpolate(spec.fileName!, argObj, config, artifactSessionCtx)
    if (isAbsolute(relPath) || relPath.split(/[\\/]/).some((part) => part === '..')) return { ok: false, message: 'artifact fileName must stay within session cwd' }
    const absPath = resolve(cwd, relPath)
    if (absPath !== cwd && !absPath.startsWith(cwd + sep)) return { ok: false, message: 'artifact fileName escapes session cwd' }
    const content = interpolate(spec.content!, argObj, config, artifactSessionCtx)
    if (!content) return { ok: false, message: 'artifact content is empty' }
    mkdirSync(join(absPath, '..'), { recursive: true })
    writeFileSync(absPath, content, 'utf8')
    return { ok: true, value: { text: `已写入 ${relative(cwd, absPath).replace(/\\/g, '/')}` } }
  }

  if (spec.kind === 'retrieval') {
    if (!hasCapability(pluginDir, 'retrieval')) return { ok: false, message: 'retrieval capability required' }
    if (!session) return { ok: false, message: 'session required' }
    const own = activePackBackends.get(parsed.slug)
    if (own?.retrieval) {
      try {
        const value = await own.retrieval(session.id, argObj)
        // Pack retrieval may return Observation or raw value; normalize.
        if (value && typeof value === 'object' && 'ok' in (value as Record<string, unknown>)) {
          const obs = value as { ok: boolean; value?: unknown; message?: string; fatiaoCode?: string }
          return obs.ok ? { ok: true, value: obs.value ?? value } : { ok: false, message: obs.message ?? 'retrieval failed', fatiaoCode: obs.fatiaoCode }
        }
        return { ok: true, value }
      } catch (e) {
        return { ok: false, message: e instanceof Error ? e.message : String(e) }
      }
    }
    // fallback original hard-wired path
    const { runPluginRetrieval } = await import('./tools/knowledgeTools')
    const obs = await runPluginRetrieval(session.id, argObj)
    return obs.ok
      ? { ok: true, value: obs.value }
      : { ok: false, message: obs.message, fatiaoCode: obs.fatiaoCode }
  }

  if (spec.kind === 'desktop') {
    const target = spec.target!
    // Gate 1 — manifest must declare the target in capabilities.desktopBridge.
    const manifest = readPluginManifestFile(pluginDir)
    const declared = manifest?.capabilities?.desktopBridge
    if (!Array.isArray(declared) || !declared.includes(target)) {
      return { ok: false, message: `desktop bridge target not declared in manifest capabilities.desktopBridge: ${target}` }
    }
    // Gate 2 — target must exist in the host tool registry.
    const tool = getTool(target)
    if (!tool) return { ok: false, message: `desktop bridge target not in registry: ${target}` }
    // Gate 3 — never bridge denied names (process.kill etc).
    if (isDeniedToolName(target)) return { ok: false, message: `desktop bridge target is denied: ${target}` }
    // Gate 5 — family capability gate: the bridged tool's owning capability must
    // be enabled by some enabled plugin (mirrors evaluateTool's bridge gating).
    // Covers BOTH scheduler fire and the agent bridge, since both route through
    // invokePluginTool. Fail-closed when the capability is disabled.
    const bridgeCap = toolCapability(target, dataRoot)
    if (bridgeCap && !capabilityEnabled(dataRoot, bridgeCap)) {
      return { ok: false, message: `desktop bridge target capability disabled: ${bridgeCap}` }
    }
    // Gate 4 — host executes the referenced registry tool (no koffi bridge).
    const ctx = session?.runId || session?.signal ? { runId: session.runId, signal: session.signal } : undefined
    return (await invokeTool(target, argObj, ctx)) as PluginToolResult
  }

  if (spec.kind === 'native') {
    const be = activePackBackends.get(parsed.slug)
    if (!be) return { ok: false, message: `native backend not active: ${parsed.slug}` }
    const h = be.tools.get(spec.name)
    if (!h) return { ok: false, message: `native tool not registered: ${parsed.slug}/${spec.name}` }
    // Agent-seat tools execute in the seat that hosts pi with a run ctx; the
    // host bridge (main seat) supplies it through agentToolRunContext. Sandbox
    // runs have no main-side ctx on purpose, so ask/subagent fail closed here.
    if (spec.seat === 'agent') {
      const runCtx = getAgentToolRunContext(session?.id)
      if (!runCtx || (session?.runId !== undefined && session.runId !== runCtx.runId)) {
        return { ok: false, message: 'agent tool requires an active matching run context' }
      }
      const toolCtx: PluginToolCtx = {
        sessionId: runCtx.sessionId,
        runId: runCtx.runId,
        seat: 'main',
        ...(runCtx.signal ? { signal: runCtx.signal } : {}),
        cwd: runCtx.cwd,
      }
      try {
        const value = await h.fn(argObj, toolCtx)
        return { ok: true, value: wrapAgentToolResult(value) }
      } catch (e) {
        return { ok: false, message: e instanceof Error ? e.message : String(e) }
      }
    }
    try {
      // Host-seat native tools get the same run-scoped ctx shape as the
      // agent-seat branch above (minus `seat`), so a pack can resolve "which
      // conversation is this for" instead of guessing a session. Undefined for
      // calls with no session — the pack must then fail closed itself.
      // `cwd`: host-seat tools used to have no cwd, so a pack resolving a
      // model-supplied relative path fell back to the app's own cwd. Copy it
      // from the live run context when there is one (same source the agent-seat
      // branch gates on) — omit it otherwise rather than inventing a value.
      const runCwd = session?.id ? getAgentToolRunContext(session.id)?.cwd : undefined
      const toolCtx: PluginToolCtx | undefined = session
        ? {
            sessionId: session.id,
            runId: session.runId ?? null,
            seat: 'main',
            ...(session.signal ? { signal: session.signal } : {}),
            ...(runCwd ? { cwd: runCwd } : {}),
          }
        : undefined
      const value = await h.fn(argObj, toolCtx)
      return { ok: true, value }
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) }
    }
  }

  return httpInvoke(spec.http!, argObj, config, sessionCtx)
}

// ── Host services injection point (S7b) ──
//
// Host services a pack backend may call via bridge.host.call (the canonical
// allowlist lives in plugins/hostBridge.ts): agentRun, invokePluginTool,
// getPluginToolDef, ensureSessionDir, annotateMessage, setSessionTitle, plus
// the config/LLM services. Dynamic imports (runAgentGoal, ensureSessionDir,
// getAutomationsDataRoot) avoid load-order cycles. Idempotent via
// provideHostService skip-with-log.
let hostRuntimeHooks: {
  broadcastSessionChanged?: (
    sessionId: string,
    extra?: { relativeDir?: string; title?: string; permissionMode?: { approvals: 'auto' | 'skip' } },
  ) => void
} = {}

/** Wire renderer-facing notifications from the app bootstrap (index.ts). */
export function setHostRuntimeHooks(hooks: typeof hostRuntimeHooks): void {
  hostRuntimeHooks = { ...hostRuntimeHooks, ...hooks }
}

export async function provideHostServices(): Promise<void> {
  const { runAgentGoal } = await import('./agent/runAgentGoal')
  const { ensureSessionDir, sessionBotId } = await import('./session/store')
  const { resolveBotId } = await import('./session/paths')
  const { getAutomationsDataRoot } = await import('./pluginHost/purgeJobs')
  provideHostService('agentRun', (args, callerSlug) => {
    // #249 — give the run an explicit bot even when the caller did not: the
    // resolution order (explicit → session index → id shape → default) lives in
    // `paths.resolveBotId`, and doing it once here means the approval audit and
    // the cascade guard see the SAME answer.
    const a = (args && typeof args === 'object' ? args : {}) as { sessionId?: unknown; botId?: unknown }
    const sessionId = typeof a.sessionId === 'string' ? a.sessionId : ''
    const passed = typeof a.botId === 'string' && a.botId ? a.botId : undefined
    args = sessionId
      ? { ...(args as object), botId: passed ?? resolveBotId(undefined, sessionBotId(sessionId), sessionId) }
      : (args as object)
    // Keep the `callerSlug ? { ...(args as object), callerSlug }` shape: the
    // background-notice gate pins this passthrough textually, and the marker is
    // what tells agentIpc which silent-capable pack started the run.
    return runAgentGoal(
      callerSlug
        ? ({ ...(args as object), callerSlug } as Parameters<typeof runAgentGoal>[0])
        : (args as object) as Parameters<typeof runAgentGoal>[0],
    )
  })
  provideHostService('invokePluginTool', (args) => {
    const a = args as { name: string; args: unknown; ctx: { id: string; runId?: string } }
    return invokePluginTool(getAutomationsDataRoot(), a.name, a.args, a.ctx)
  })
  provideHostService('getPluginToolDef', (args) => {
    const a = args as { name: string }
    return getPluginToolDef(getAutomationsDataRoot(), a.name)
  })
  provideHostService('ensureSessionDir', (args) => {
    // firstMessage → index title. Automation fires pass the job title/goal so
    // the run is visible + titled in the left task list immediately, even if a
    // failure means pi never writes a transcript.
    const a = args as { sessionId: string; firstMessage?: string; permissionMode?: { approvals: 'auto' | 'skip' }; botId?: string }
    // #249 — a pack-created session belongs to the bot that asked for it.
    const result = ensureSessionDir(a.sessionId, a.firstMessage, undefined, a.botId)
    // Pack-created sessions (automation plugin jobs, future packs) must reach
    // the renderer LIVE: agentIpc broadcasts its own runs, but a plugin job runs
    // no agent loop, so without this the run is only visible after next boot's
    // index adopt. relativeDir lets the renderer mark the row as history.
    try {
      hostRuntimeHooks.broadcastSessionChanged?.(result.sessionId, {
        relativeDir: result.relativeDir,
        title: a.firstMessage,
        ...(a.permissionMode ? { permissionMode: a.permissionMode } : {}),
      })
    } catch {
      /* notification only */
    }
    return result
  })
  provideHostService('annotateMessage', async (args, callerSlug) => {
    // Generic message-annotation service: any pack may attach durable,
    // renderable chips to a chat message (host stamps callerSlug; the renderer
    // merges + persists). Cosmetic data only — never throws at the pack boundary.
    const { annotateMessage } = await import('./agent/messageAnnotations')
    return annotateMessage(args, callerSlug)
  })
  provideHostService('setSessionTitle', async (args) => {
    // Generic "any pack may title an existing session" seam. The session index
    // (sessions/index.json) is the ONLY authority for a row's title, so packs
    // must go through here rather than writing it themselves; the host rewrites
    // that row only, broadcasts session:changed and records a title ui-event.
    // Unknown/deleted ids answer {ok:false} and are never created. Not an LLM
    // service — deliberately absent from LLM_HOST_SERVICES.
    const { setSessionTitleService } = await import('./session/sessionTitle')
    return setSessionTitleService(args)
  })
  provideHostService('agentCancel', async (args) => {
    // Generic cancel seam: any pack (a channel pack's /stop, an automation job)
    // stops a session's active run. Reuses agentIpc.cancelAgentRun — the SINGLE
    // implementation behind the agent:cancel IPC — so the native queue is kept
    // and skip-drain is set identically. Never throws for an unknown/idle session.
    const a = (args && typeof args === 'object' ? args : {}) as { sessionId?: unknown }
    if (typeof a.sessionId !== 'string' || !a.sessionId) {
      return { ok: false, message: 'sessionId required' }
    }
    const { cancelAgentRun } = await import('./agentIpc')
    return cancelAgentRun(a.sessionId)
  })
  provideHostService('setPluginConfig', async (args, callerSlug) => {
    if (!callerSlug) throw new Error('[hostBridge] setPluginConfig requires caller context')
    const a = args as { slug?: string; patch: Record<string, unknown>; config?: Record<string, unknown> }
    const patch = (a.patch ?? a.config) as Record<string, unknown> | undefined
    if (!patch || typeof patch !== 'object') throw new Error('patch/config required')
    const { setPluginConfig } = await import('./pluginsStore')
    const { syncPluginProviders } = await import('./agent/modelAuth')
    // dataRoot fallback: module state may be unset if a pack calls before init.
    let dataRoot: string
    try {
      dataRoot = getAutomationsDataRoot()
    } catch {
      const { app } = await import('electron')
      dataRoot = (await import('node:path')).join(app.getPath('appData'), 'Fatiao')
      console.warn(`[hostBridge] setPluginConfig: dataRoot uninitialized, fell back to ${dataRoot}`)
    }
    const { join } = await import('node:path')
    const { pluginsRoot, readPluginConfig } = await import('./pluginsStore')
    // slug-bound: force to callerSlug regardless of args
    const merged = { ...readPluginConfig(join(pluginsRoot(dataRoot), callerSlug)), ...patch }
    console.log(`[hostBridge] setPluginConfig slug=${callerSlug} keys=${Object.keys(patch).join(',')} dataRoot=${dataRoot}`)
    let detail
    try {
      detail = setPluginConfig(dataRoot, callerSlug, merged as any)
    } catch (err) {
      console.error(`[hostBridge] setPluginConfig WRITE FAILED slug=${callerSlug}: ${err instanceof Error ? err.message : String(err)}`)
      throw err
    }
    console.log(`[hostBridge] setPluginConfig wrote config for ${callerSlug}: ${Object.keys(detail.config).join(',')}`)
    await syncPluginProviders(dataRoot).catch((e) => {
      console.error(`[hostBridge] syncPluginProviders failed: ${e instanceof Error ? e.message : String(e)}`)
    })
    try { const { notifyProvidersChanged } = await import('./agent/modelAuthIpc'); notifyProvidersChanged() } catch {}
    return detail.config
  })
  provideHostService('getPluginConfig', async (args, callerSlug) => {
    if (!callerSlug) throw new Error('[hostBridge] getPluginConfig requires caller context')
    const { readPluginConfig, pluginsRoot } = await import('./pluginsStore')
    const { join } = await import('node:path')
    const dataRoot = getAutomationsDataRoot()
    // slug-bound: ignore any slug in args, return caller's config unmasked
    return readPluginConfig(join(pluginsRoot(dataRoot), callerSlug))
  })
  // Pack pi extensions raise HITL through the SAME askUserUi registry the
  // ask_user_question tool uses — never a second pending map. Used by the sandbox
  // worker seat; the in-process seat calls raiseAskUser directly. raisePromptIntent
  // emits the ask_user event through the active run context's own emitter (the
  // host installed it via beginAskUserRunContext), so no extra emit is needed here;
  // we just await the shared pending registry and return the answer in one
  // round-trip. A missing run context rejects clearly (host_call_result ok:false).
  provideHostService('askRaise', async (args, callerSlug) => {
    if (!callerSlug) throw new Error('[hostBridge] askRaise requires caller context')
    const { raiseAskUser } = await import('./agent/askUserUi')
    const { answer } = await raiseAskUser(args)
    return answer
  })
  // Cross-pack store seam: the evolution pack applies memory-kind refinements
  // through this name, and whichever pack owns the memory store answers it. The
  // host only routes by service name — it never touches the pack's files.
  provideHostService('memoryOps', async (args) => {
    const { invokeServiceByName } = await import('./plugins/hostBridge')
    return invokeServiceByName('memoryOps', args)
  })
  // Cross-pack auto-refine seam: the memory pack fires this at its N-turn review;
  // the evolution pack owns the reviewAutoRefine gate + one refineHarnessOnce
  // pass. Packs cannot reach an LLM themselves (backends never import host
  // modules, and the worker seat cannot serialize functions over host_call), so
  // the host builds a one-shot completion here and passes it on the service
  // call. The caller's own args stay JSON — this works from both seats.
  provideHostService('refineOnce', async (args) => {
    const { invokeServiceByName } = await import('./plugins/hostBridge')
    const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
    if (a.op !== 'run') return invokeServiceByName('refineOnce', a)
    const { makeRefineCompleteSimple } = await import('./agent/refineOnceLlm')
    const completeSimple = await makeRefineCompleteSimple()
    if (!completeSimple) {
      console.warn('[hostBridge] refineOnce: no model available, auto-refine skipped')
      return { ok: false, code: 'E_NOT_WIRED', message: 'no model available for auto-refine' }
    }
    return invokeServiceByName('refineOnce', { ...a, completeSimple })
  })
  // Tool-approval seam: the sandbox worker's `tool_call` hook asks the host for
  // a verdict (the worker has no session/runtime of its own for this, and one
  // implementation keeps the cache, the per-run budget and the audit log
  // single-sourced). Returns { allow, reason, source }; never throws for a bad
  // verdict — an invalid payload rejects and the worker hook fails closed.
  provideHostService('toolApproval', async (args) => {
    const a = (args && typeof args === 'object' ? args : {}) as {
      sessionId?: unknown
      runId?: unknown
      toolName?: unknown
      args?: unknown
    }
    if (typeof a.toolName !== 'string' || !a.toolName) {
      throw new Error('toolApproval requires toolName')
    }
    const { decideToolCall } = await import('./agent/toolApproval')
    return decideToolCall({
      sessionId: typeof a.sessionId === 'string' ? a.sessionId : undefined,
      runId: typeof a.runId === 'string' ? a.runId : undefined,
      toolName: a.toolName,
      args: a.args,
    })
  })
  // Pack LLM completion seam: packs have no way to run one themselves — backends
  // never import host modules, the worker seat cannot serialize functions over
  // host_call, and the PINNED pi (apps/desktop node_modules) ModelRegistry has
  // no `complete` (root node_modules is a newer pi; don't trust it). The host
  // builds the SAME bridge refineOnce uses and answers with plain text so any
  // pack can ask `completeOnce({ system, user })`.
  provideHostService('completeOnce', async (args) => {
    const a = (args && typeof args === 'object' ? args : {}) as { system?: unknown; user?: unknown }
    const user = typeof a.user === 'string' ? a.user : ''
    if (!user.trim()) return { ok: false, code: 'E_INVALID', message: 'user prompt required' }
    const { makeRefineCompleteSimple } = await import('./agent/refineOnceLlm')
    const completeSimple = await makeRefineCompleteSimple()
    if (!completeSimple) {
      console.warn('[hostBridge] completeOnce: no model available')
      return { ok: false, code: 'E_NOT_WIRED', message: 'no model available' }
    }
    const res = await completeSimple(typeof a.system === 'string' ? a.system : '', [user])
    return { ok: true, text: res.text, stopReason: res.stopReason }
  })
  // Model-store refresh seam: the models pack owns settings.json /
  // agent/auth.json / agent/models.json. After pack CRUD or a built-in key
  // save the host's model-auth singleton and the renderer's chat model list
  // are stale, so the pack asks the host to drop the cached runtime and
  // broadcast `custom_models_changed` (the renderer refetches on that event).
  provideHostService('modelStoreChanged', async () => {
    const { invalidateModelAuthRuntime } = await import('./agent/modelAuth')
    invalidateModelAuthRuntime()
    try {
      const { notifyProvidersChanged } = await import('./agent/modelAuthIpc')
      notifyProvidersChanged()
    } catch (err) {
      console.warn('[hostBridge] modelStoreChanged: notify failed:', err instanceof Error ? err.message : String(err))
    }
    return { ok: true }
  })
  // #166 凭据隔离：models pack 不再自己写 agent/auth.json 明文，key 的读/写都
  // 走宿主。pack 只能动自己的 providerId —— 这里没有「列出所有 key」的通道，
  // 也不返回 key 本身（providerKeyStatus 只回 hasKey）。实现见
  // agent/credentials/providerKeyHost.ts。
  provideHostService('saveProviderKey', async (args, callerSlug) => {
    const { saveProviderKey } = await import('./agent/credentials/providerKeyHost')
    return saveProviderKey(args, callerSlug)
  })
  provideHostService('providerKeyStatus', async (args, callerSlug) => {
    const { providerKeyStatus } = await import('./agent/credentials/providerKeyHost')
    return providerKeyStatus(args, callerSlug)
  })
  // provider-plugin-split：provider pack 的登录/退出/取消也走宿主。交互对象仍是
  // 被删掉那个设置页用的 createAuthInteraction（复用 modelAuth:event /
  // modelAuth:prompt 两条窗口通道），pack 永远看不到凭证本体；callerSlug 是绑定。
  provideHostService('providerOAuthLogin', async (args, callerSlug) => {
    const { providerOAuthLogin } = await import('./agent/modelAuthInteraction')
    return providerOAuthLogin(args, callerSlug)
  })
  provideHostService('providerOAuthLogout', async (args, callerSlug) => {
    const { providerOAuthLogout } = await import('./agent/modelAuthInteraction')
    return providerOAuthLogout(args, callerSlug)
  })
  provideHostService('providerOAuthCancel', async () => {
    const { providerOAuthCancel } = await import('./agent/modelAuthInteraction')
    return providerOAuthCancel()
  })
  // #177（用户决定）：主动消息（proactive）功能已删除，所以这里**不再**提供
  // `proactiveTick` —— automation pack 也不再每 30 分钟问一次「值不值得打扰」。
  // 保留下来的是**通知**：后台 run 跑完由 agentIpc → notify/backgroundNotice.ts
  // 发系统通知（那条链路在别处接线，不经过 host service 表）。
  // `agent/proactive/**` 的模块故意不删（孤儿模块无害），但没人调度它们。
}

// Provide once at module init (host owns these services; the pack merely calls
// them). Fire-and-forget: registration failures are logged, never fatal.
void provideHostServices().catch(console.error)

