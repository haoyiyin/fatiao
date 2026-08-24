import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { isAbsolute, join, relative, resolve, sep } from 'path'
import { FatiaoErrorCode } from '@fatiao/shared'
import {
  listEnabledPluginMetas,
  pluginsRoot,
  isSafeSlug,
  readPluginConfig,
  validParamSchema,
  type PluginConfig,
} from './pluginsStore'
import { readPluginManifestFile, DESKTOP_BRIDGE_SLUG } from './pluginManifest'
import { assertSafeUrl, assertResolvedIp } from './tools/urlGuard'
import { resolveSessionCwd } from './session/store'
import { withInputMutex } from './agent/inputMutex'
// Desktop bridge executes an EXISTING host registry tool (never koffi direct):
// the spec references a registry tool name; the host runs THAT tool's execute.
import { getTool, invokeTool } from './tools/registry'
import { isDeniedToolName } from './tools/denyList'


// ── Types ──

export type PluginToolDef = {
  name: string
  description: string
  parameters: Record<string, unknown>
}

type PluginToolSpec = {
  name: string
  description: string
  parameters: Record<string, unknown>
  kind: 'http' | 'text' | 'artifact' | 'retrieval' | 'memory' | 'desktop'
  target?: string
  fileName?: string
  content?: string
  encoding?: 'utf8'
  http?: {
    method: 'GET' | 'POST'
    url: string
    headers?: Record<string, string>
    body?: string
    timeoutMs: number
  }
  text?: string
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
 * Approval Stage for a plugin instance tool (1 or 2). Default 2.
 * Downgrades to Stage-1 ONLY when the plugin manifest declares
 * `capabilities.approval.stage === 1` AND the tool spec kind is `text` or
 * `artifact`. http / retrieval / desktop kinds are never downgraded.
 */
export function getPluginToolStage(name: string, dataRoot: string): 1 | 2 {
  const parsed = slugAndToolFromName(name)
  if (!parsed) return 2
  const pluginDir = join(pluginsRoot(dataRoot), parsed.slug)
  const manifest = readPluginManifestFile(pluginDir)
  if (manifest?.capabilities?.approval?.stage !== 1) return 2
  const spec = readPluginToolSpecs(dataRoot, parsed.slug).find((s) => s.name === parsed.tool)
  if (!spec) return 2
  return spec.kind === 'text' || spec.kind === 'artifact' ? 1 : 2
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

// ── tools.json validation (host-interpreted runtime; author-time minimal check stays in pluginsStore) ──

export function validatePluginToolSpec(tool: unknown): {
  ok: boolean
  message?: string
  tool?: PluginToolSpec
} {
  if (!tool || typeof tool !== 'object') return { ok: false, message: 'invalid tool' }
  const t = tool as Record<string, unknown>
  if (typeof t.name !== 'string' || !isSafeSlug(t.name)) {
    return { ok: false, message: 'tool name must be a safe slug' }
  }
  if (typeof t.description !== 'string' || t.description.trim().length === 0) {
    return { ok: false, message: 'tool description is required' }
  }
  const parameters = (t.parameters ?? { type: 'object', properties: {} }) as Record<string, unknown>
  // retrieval params carry an array (kbIds); desktop params are an arbitrary
  // object validated by the referenced registry tool at execute time — both
  // bypass the flat-schema gate.
  if (t.kind !== 'retrieval' && t.kind !== 'desktop' && !validParamSchema(parameters)) {
    return { ok: false, message: 'tool parameters must be a flat JSON Schema object (string|number|integer|boolean)' }
  }
  if (t.kind !== 'http' && t.kind !== 'text' && t.kind !== 'artifact' && t.kind !== 'retrieval' && t.kind !== 'memory' && t.kind !== 'desktop') {
    return { ok: false, message: 'tool kind must be http, text, artifact, retrieval, memory, or desktop' }
  }

  if (t.kind === 'retrieval') {
    return { ok: true, tool: { name: t.name, description: t.description, parameters, kind: 'retrieval' } }
  }

  if (t.kind === 'artifact') {
    if (typeof t.fileName !== 'string' || !t.fileName) return { ok: false, message: 'artifact fileName is required' }
    if (isAbsolute(t.fileName) || t.fileName.split(/[\\/]/).some((part) => part === '..')) {
      return { ok: false, message: 'artifact fileName must stay within session cwd' }
    }
    if (typeof t.content !== 'string' || t.content.length === 0) return { ok: false, message: 'artifact content is required' }
    return { ok: true, tool: { name: t.name, description: t.description, parameters, kind: 'artifact', fileName: t.fileName, content: t.content, encoding: 'utf8' } }
  }

  if (t.kind === 'http') {
    const nested = (t.http && typeof t.http === 'object' ? t.http : {}) as Record<string, unknown>
    const method = t.method ?? nested.method ?? 'GET'
    const url = t.url ?? nested.url
    const headers = t.headers ?? nested.headers
    const body = t.body ?? nested.body
    const timeoutMs = t.timeoutMs ?? nested.timeoutMs
    if (method !== 'GET' && method !== 'POST') return { ok: false, message: 'http method must be GET or POST' }
    if (typeof url !== 'string' || url.length === 0) return { ok: false, message: 'http url is required' }
    if (headers !== undefined) {
      if (!headers || typeof headers !== 'object' || Array.isArray(headers)) {
        return { ok: false, message: 'http headers must be a string→string object' }
      }
      for (const v of Object.values(headers as Record<string, unknown>)) {
        if (typeof v !== 'string') return { ok: false, message: 'http headers must be a string→string object' }
      }
    }
    if (body !== undefined && typeof body !== 'string') return { ok: false, message: 'http body must be a string' }
    if (body !== undefined && method !== 'POST') return { ok: false, message: 'http body is only allowed for POST' }
    if (timeoutMs !== undefined) {
      if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs)) {
        return { ok: false, message: 'http timeoutMs must be a number' }
      }
      if (timeoutMs < 1000 || timeoutMs > 30000) {
        return { ok: false, message: 'http timeoutMs must be 1000–30000' }
      }
    }
    return {
      ok: true,
      tool: {
        name: t.name,
        description: t.description,
        parameters,
        kind: 'http',
        http: {
          method,
          url: url as string,
          headers: (headers as Record<string, string> | undefined) ?? undefined,
          body: body as string | undefined,
          timeoutMs: (timeoutMs as number | undefined) ?? 15000,
        },
      },
    }
  }

  if (t.kind === 'memory') {
    return { ok: true, tool: { name: t.name, description: t.description, parameters, kind: 'memory' } }
  }

  if (t.kind === 'desktop') {
    const target = t.target
    if (typeof target !== 'string' || !DESKTOP_BRIDGE_SLUG.test(target)) {
      return { ok: false, message: 'desktop target must be a registry tool name (a.b.c)' }
    }
    return { ok: true, tool: { name: t.name, description: t.description, parameters, kind: 'desktop', target } }
  }

  const template = typeof t.template === 'string' ? t.template : typeof t.text === 'string' ? t.text : null
  if (template === null) return { ok: false, message: 'text template is required' }
  return {
    ok: true,
    tool: {
      name: t.name,
      description: t.description,
      parameters,
      kind: 'text',
      text: template,
    },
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
  session?: { id: string; runId?: string },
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
  session?: { id: string; runId?: string },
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
    // lazy electron-chain import: keep pluginRuntime node-selfcheckable (pluginsStore.selfcheck imports it)
    const { importSessionCwdFile } = await import('./artifact/tools')
    await importSessionCwdFile({ absPath, sessionCwd: cwd, sessionId: session.id })
    return { ok: true, value: { text: `已写入 ${relative(cwd, absPath).replace(/\\/g, '/')}` } }
  }

  if (spec.kind === 'retrieval') {
    if (!hasCapability(pluginDir, 'retrieval')) return { ok: false, message: 'retrieval capability required' }
    if (!session) return { ok: false, message: 'session required' }
    // lazy electron-chain import (see artifact branch comment)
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
      return res.details && res.details.error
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
    // Gate 4 — host executes the referenced registry tool (no koffi bridge).
    const ctx = session?.runId ? { runId: session.runId } : undefined
    return (await invokeTool(target, argObj, ctx)) as PluginToolResult
  }

  return httpInvoke(spec.http!, argObj, config, sessionCtx)
}
