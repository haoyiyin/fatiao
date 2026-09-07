import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { isAbsolute, join, relative, resolve, sep } from 'path'
import { pathToFileURL } from 'url'
import { FatiaoErrorCode } from '@fatiao/shared'
import {
  listEnabledPluginMetas,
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
  createHostBridge,
  disposePackBackend,
  invokePluginService,
  provideHostService,
  type HostBridge,
  type PluginLifecycleEvent,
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
import { resolveSessionCwd } from './session/store'
import { withInputMutex } from './agent/inputMutex'
import { capabilityEnabled } from './pluginHost/capabilityRegistry'
import { getCurrentTodoSessionId } from './agent/todo/todoStore'
import { getCurrentAskUserSessionId } from './agent/askUserUi'
import { ASK_HEADER_MAX, ASK_OPTIONS_MIN, ASK_OPTIONS_MAX } from './agent/askUserNormalize'
// Desktop bridge executes an EXISTING host registry tool (never koffi direct):
// the spec references a registry tool name; the host runs THAT tool's execute.
import { getTool, invokeTool } from './tools/registry'
import { isDeniedToolName } from './tools/denyList'
import { toolCapability } from './agent/bridgePolicy'


// ── Types ──

export type PluginToolDef = {
  name: string
  description: string
  parameters: Record<string, unknown>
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
 * Memory capability gate. `capabilities.memory` is an OBJECT ({ write }), so it
 * is never truthy per `hasCapability`. Presence (= declared at all) unlocks
 * search; `write: true` additionally unlocks writes. Session is NOT required
 * (memory is a global store).
 */
function getMemoryCapability(pluginDir: string): { present: boolean; write: boolean } {
  const manifest = readPluginManifestFile(pluginDir)
  const mem = (manifest?.capabilities as Record<string, unknown> | undefined)?.memory
  const present = !!mem && typeof mem === 'object'
  const write = present && (mem as { write?: boolean }).write === true
  return { present, write }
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
 * Loads a pack's backend.js (if present) and runs its `register(bridge)` once.
 * Returns without throwing when the backend file is absent (backends optional).
 * Throws (pack-attributed) when the import fails or the module has no usable
 * register export — tool/service registration failures must surface, not be
 * swallowed (AGENTS.md rule).
 *
 * Resolution: manifest `backend` field overrides the filename; otherwise the
 * loader falls back to `backend.js`. `pathToFileURL` is MANDATORY on win32 so
 * the file: URL import resolves correctly.
 */
export async function loadPackBackend(packRoot: string, slug: string): Promise<void> {
  // Guard: load once per slug; skip if already active.
  if (activePackBackends.has(slug)) return

  const manifest = readPluginManifestFile(packRoot)
  const backendFile = manifest?.backend ?? 'backend.js'
  const backendPath = join(packRoot, backendFile)
  if (!existsSync(backendPath)) return // backends optional; silent

  let mod: { register?: unknown; default?: unknown }
  try {
    mod = (await import(pathToFileURL(backendPath).href)) as typeof mod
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
  for (const row of listEnabledPluginMetas(dataRoot)) {
    if (activePackBackends.has(row.slug)) continue
    await loadPackBackend(join(pluginsRoot(dataRoot), row.slug), row.slug)
    // fail-closed: every kind:'native' spec must have a backend handler
    const specs = readPluginToolSpecs(dataRoot, row.slug).filter((s) => s.kind === 'native')
    for (const spec of specs) {
      if (!activePackBackends.get(row.slug)?.tools.has(spec.name)) {
        throw new Error(`[pluginRuntime] native tool '${spec.name}' declared in ${row.slug}/tools.json but not registered by backend.js`)
      }
    }
  }
}

// ── Load ──

function readPluginToolSpecs(dataRoot: string, slug: string): PluginToolSpec[] {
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
  }
}

export function getPluginToolSchema(dataRoot: string, name: string): Record<string, unknown> | null {
  return getPluginToolDef(dataRoot, name)?.parameters ?? null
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

  if (spec.kind === 'memory') {
    const mem = getMemoryCapability(pluginDir)
    if (!mem.present) return { ok: false, message: 'memory capability required' }
    const query = typeof argObj.query === 'string' ? argObj.query : undefined
    const content = typeof argObj.content === 'string' ? argObj.content : undefined
    // write path takes priority when content is supplied
    if (content && content.trim()) {
      if (!mem.write) return { ok: false, message: 'memory.write capability required' }
      const target = argObj.target === 'user' ? 'user' : 'memory'
      // canonical write path: memoryTools.executeMemory('add') runs the scanner
      // + atomic-replace (addMemoryEntry) + FTS upsert — do NOT bypass it.
      // lazy electron-chain import (see artifact/retrieval branch comments).
      const { executeMemory } = await import('./agent/memory/memoryTools')
      const res = await executeMemory({ action: 'add', target, content }, dataRoot)
      const text = res.content?.[0]?.text ?? ''
      const failed = res.details && (res.details as { error?: string }).error
      return failed
        ? { ok: false, message: text }
        : { ok: true, value: { text } }
    }
    if (!query) return { ok: false, message: 'query or content required' }
    const target = argObj.target === 'user' ? 'user' : argObj.target === 'memory' ? 'memory' : undefined
    const { searchMemories } = await import('./agent/memory/memoryIndex')
    const sr = searchMemories(dataRoot, { query, target, limit: 10 })
    if (!sr.ok) return { ok: false, message: sr.error }
    const lines = sr.results
      .map((r, i) => `${i + 1}. [${r.target}] ${r.content.slice(0, 200)}`)
      .join('\n')
    return { ok: true, value: { text: lines.length ? lines : 'No matching memory entries found' } }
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

  // Normalize kebab-case schema keys (forced by the flat-schema gate) into the
  // camelCase keys the host todo executor (applyTaskMutation) actually reads.
  function normalizeTodoArgs(raw: Record<string, unknown>): Record<string, unknown> {
    const out = { ...raw }
    if (typeof out['active-form'] === 'string' && out['activeForm'] === undefined) {
      out['activeForm'] = out['active-form']
      delete out['active-form']
    }
    if (typeof out['blocked-by'] === 'string') {
      const parsed = out['blocked-by']
        .split(',')
        .map((t) => parseInt(t.trim(), 10))
        .filter((n) => Number.isInteger(n))
      if (out['blockedBy'] === undefined) out['blockedBy'] = parsed
      delete out['blocked-by']
    }
    return out
  }

  if (spec.kind === 'todo') {
    // Fail-closed: only when some enabled plugin declares the `todo` capability.
    if (!capabilityEnabled(dataRoot, 'todo')) {
      throw new Error('todo capability not enabled — plugin tool cannot mutate the todo store')
    }
    if (!session) return { ok: false, message: 'session required' }
    // Mirror todoIpc: route to the ACTIVE todo session via ALS (+ single-context
    // fallback); fall back to the explicit agent session id. The builtin
    // `todo` tool runs through the SAME executor (applyTaskMutation +
    // setTodoState + emitTodoSnapshot), so the todo dock occupant re-renders.
    const sid = getCurrentTodoSessionId() ?? session.id
    if (!sid) return { ok: false, message: 'no active todo session' }
    const todoArgs = normalizeTodoArgs(argObj)
    const { executeTodo } = await import('./agent/todo/todoTool')
    return { ok: true, value: executeTodo(todoArgs, sid) }
  }

  if (spec.kind === 'native') {
    const be = activePackBackends.get(parsed.slug)
    if (!be) return { ok: false, message: `native backend not active: ${parsed.slug}` }
    const h = be.tools.get(spec.name)
    if (!h) return { ok: false, message: `native tool not registered: ${parsed.slug}/${spec.name}` }
    try {
      const value = await h.fn(argObj)
      return { ok: true, value }
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) }
    }
  }

  if (spec.kind === 'ask') {
    // Fail-closed: only when some enabled plugin declares the `askUser` capability.
    if (!capabilityEnabled(dataRoot, 'askUser')) {
      throw new Error('askUser capability not enabled — plugin ask tool cannot prompt the user')
    }
    // Mirror askUserTool: derive the session the same way the builtin does
    // (ALS + single-context fallback), then the explicit agent session id.
    const sid = getCurrentAskUserSessionId() ?? session?.id
    if (!sid) {
      throw new Error('ask requires an active agent session context; none available')
    }
    // Merge optional top-level defaults (question/header/options) with the
    // dynamic tool-call args; args OVERRIDE defaults. The model may pass a
    // full {questions:[...]} (builtin shape) OR flat question/header/options
    // (this tool's dynamic shape). Both normalize to {questions:[...]}.
    const defaults: Record<string, unknown> = {}
    if (typeof spec.question === 'string') defaults.question = spec.question
    if (typeof spec.header === 'string') defaults.header = spec.header
    if (Array.isArray(spec.options)) defaults.options = spec.options
    const argQuestions = Array.isArray(argObj.questions)
      ? (argObj.questions as Record<string, unknown>[])
      : null
    const questions = argQuestions
      ? argQuestions.map((q) => ({ ...defaults, ...q }))
      : [{ ...defaults, ...argObj }]
    const { executeAskUserQuestion } = await import('./agent/askUserTool')
    return { ok: true, value: await executeAskUserQuestion({ questions }, sid) }
  }

  return httpInvoke(spec.http!, argObj, config, sessionCtx)
}

// ── Host services injection point (S7b) ──
//
// Provide the 4 host services the automation pack backend calls via
// bridge.host.call: agentRun, invokePluginTool, getPluginToolDef,
// ensureSessionDir. Dynamic imports (runAgentGoal, ensureSessionDir,
// getAutomationsDataRoot) avoid load-order cycles — pluginRuntime is imported by
// scheduler.ts today. Idempotent via provideHostService skip-with-log.
export async function provideHostServices(): Promise<void> {
  const { runAgentGoal } = await import('./agent/runAgentGoal')
  const { ensureSessionDir } = await import('./session/store')
  const { getAutomationsDataRoot } = await import('./pluginHost/purgeJobs')
  provideHostService('agentRun', (args) => runAgentGoal(args as Parameters<typeof runAgentGoal>[0]))
  provideHostService('invokePluginTool', (args) => {
    const a = args as { name: string; args: unknown; ctx: { id: string; runId?: string } }
    return invokePluginTool(getAutomationsDataRoot(), a.name, a.args, a.ctx)
  })
  provideHostService('getPluginToolDef', (args) => {
    const a = args as { name: string }
    return getPluginToolDef(getAutomationsDataRoot(), a.name)
  })
  provideHostService('ensureSessionDir', (args) => {
    const a = args as { sessionId: string }
    return ensureSessionDir(a.sessionId)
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
}

// Provide once at module init (host owns these services; the pack merely calls
// them). Fire-and-forget: registration failures are logged, never fatal.
void provideHostServices().catch(console.error)

