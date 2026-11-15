// mcp/host.ts — standalone MCP client host + tool-registry adapter.
//
// Scope: owns one MCP client per ENABLED server entry, mirrors each server's
// tools into the shared host tool registry (`../tools/registry`), and tears the
// client + its tools down on disable / delete / child exit. There is no store,
// no IPC, no UI and no startup wiring here — the integration lane calls
// `createMcpHost().sync(entries)` from wherever the server list lives.
//
// Frozen contract (same shape the store persists — `./store`'s McpServerEntry is
// structurally identical; no runtime import of it, so the two lanes stay
// independent until the integration lane wires them together):
//   stdio { id, name, enabled, transport: 'stdio', command, args?, cwd? }
//   http  { id, name, enabled, transport: 'http', url }
//
// Deliberate limits, all fail-closed:
//   · The dependency is ESM-only, so it is loaded with `await import()` inside
//     `loadMcp()` and never at module scope (see docs/plans/plugin-mcp-probe.md
//     D5). A load failure degrades only this feature; sync() rejects.
//   · A stdio server gets an OS-operational env allowlist, never process.env —
//     provider credentials must not reach a third-party server.
//   · Tool names come from `createMcpToolName` with a live registry `isTaken`
//     guard, so an MCP tool can never overwrite a core/plugin tool.
//   · An untrusted `inputSchema` is model-facing verbatim (the registry's
//     parametersForRegistry path already serialises ToolDef.schema), while the
//     arguments a model sends are really validated here (zod JSON-schema
//     conversion, plus a structural fallback for keywords zod cannot express).
//   · No auto-reconnect: a closed connection stays down until the next sync.

import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import type { Observation, ToolDef } from '../tools/types'
import {
  getTool,
  isRegistered,
  register,
  replaceTool,
  unregister,
  type InvokeContext,
} from '../tools/registry'
import { clearParametersCache } from '../agent/toolTypebox'

// ── Frozen entry contract ──

export interface McpHostServerEntryStdio {
  id: string
  name: string
  enabled: boolean
  transport: 'stdio'
  command: string
  args?: string[]
  cwd?: string
}

export interface McpHostServerEntryHttp {
  id: string
  name: string
  enabled: boolean
  transport: 'http'
  url: string
}

export type McpHostServerEntry = McpHostServerEntryStdio | McpHostServerEntryHttp

export interface McpHostStatus {
  id: string
  state: 'connected' | 'error' | 'disabled'
  toolCount: number
  error?: string
}

export interface McpHostOptions {
  /** Initialize + per-call timeout. Default 30000 ms. */
  timeoutMs?: number
  /** Where oversized outputs and images are written. Default `<tmp>/fatiao-mcp-output`. */
  outputDir?: string
  /** clientInfo sent on initialize. Defaults fit the desktop host. */
  clientName?: string
  clientVersion?: string
}

export interface McpHost {
  sync(entries: McpHostServerEntry[]): Promise<void>
  close(): Promise<void>
  status(): McpHostStatus[]
}

const DEFAULT_TIMEOUT_MS = 30_000
/** A single image block larger than this is not materialised to disk. */
const MAX_IMAGE_BYTES = 8 * 1024 * 1024

// ── Structural types for the dependency ──
//
// The package is ESM-only; importing its types with `import type` is erased at
// build time, but keeping the surface local means this file type-checks even if
// the package is not installed (e.g. a packaged build that strips it).

interface McpToolDescriptor {
  name: string
  title?: string
  description?: string
  inputSchema: Record<string, unknown>
}

interface McpContentBlock {
  type: string
  text?: string
  data?: string
  mimeType?: string
  [key: string]: unknown
}

interface McpCallResult {
  content?: McpContentBlock[]
  structuredContent?: unknown
  isError?: boolean
}

type LlmPart = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }

interface McpClientLike {
  connect(transport: unknown): Promise<unknown>
  close(): Promise<void>
  listTools(options?: { timeoutMs?: number }): Promise<McpToolDescriptor[]>
  callTool(
    name: string,
    args?: Record<string, unknown>,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<McpCallResult>
  onClose(listener: () => void): () => void
  readonly serverCapabilities?: { tools?: unknown }
}

interface McpModule {
  McpClient: new (options: {
    name: string
    version: string
    requestTimeoutMs?: number
  }) => McpClientLike
  StdioTransport: new (options: {
    command: string
    args?: readonly string[]
    cwd?: string
    env?: Record<string, string>
    inheritEnv?: boolean
    stderr?: 'pipe' | 'inherit'
    maxStderrBytes?: number
  }) => unknown
  StreamableHttpTransport: new (options: { url: string; openGetStream?: boolean }) => unknown
  createMcpToolName(server: string, tool: string, isTaken?: (name: string) => boolean): string
  normalizeMcpInputSchema(schema: Record<string, unknown>): Record<string, unknown>
  toLlmContent(result: McpCallResult): LlmPart[]
  limitMcpContent(
    content: LlmPart[],
    saveOutput?: (data: string | Uint8Array, extension: string) => Promise<string>,
  ): Promise<{ content: LlmPart[]; fullOutputPath?: string }>
  validateMcpServerConfig(
    name: string,
    raw: unknown,
  ): { kind: 'stdio' | 'http' | 'invalid'; error?: string }
  McpError: new (...args: never[]) => Error & { code?: number }
  McpTimeoutError: new (...args: never[]) => Error & { timeoutMs?: number }
  McpAbortError: new (...args: never[]) => Error
  McpConnectionClosedError: new (...args: never[]) => Error
}

let mcpModule: Promise<McpModule> | undefined
function loadMcp(): Promise<McpModule> {
  if (!mcpModule) {
    mcpModule = import('@earendil-works/pi-mcp') as unknown as Promise<McpModule>
    // A failed load must not be cached as a permanently rejected promise that
    // makes every later sync fail with the first attempt's stack.
    mcpModule.catch(() => {
      mcpModule = undefined
    })
  }
  return mcpModule
}

// ── Stdio environment allowlist ──
//
// Only what an OS-level child process needs to start. Deliberately excludes
// OPENAI_* / ANTHROPIC_* / AWS_* / GITHUB_TOKEN etc.: the MCP server is a third
// party, and v1 has no env-credential configuration at all.

const STDIO_ENV_ALLOWLIST = [
  // POSIX
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LANGUAGE',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  // Windows
  'SystemRoot',
  'SYSTEMROOT',
  'windir',
  'ComSpec',
  'PATHEXT',
  'APPDATA',
  'LOCALAPPDATA',
  'USERPROFILE',
  'USERNAME',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'PROGRAMW6432',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'OS',
] as const

/** The only env a spawned MCP server sees. Exported for the selfcheck. */
export function stdioEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {}
  for (const key of STDIO_ENV_ALLOWLIST) {
    const value = env[key]
    if (typeof value === 'string') out[key] = value
  }
  return out
}

// ── Untrusted input schema → real argument validation ──

/**
 * Model-facing schema: exactly what the server declared (normalized to an object
 * schema). `parametersForRegistry` reads this back through `z.toJSONSchema`, and
 * a `.meta(json)` base round-trips the keywords zod does not model, so the model
 * sees the server's document and not a zod reconstruction of it.
 *
 * Validation: zod's JSON-schema converter runs as a `superRefine` so the outer
 * schema stays the verbatim document. `fromJSONSchema` rejects some keywords
 * (`not`, `if`/`then`, …) and silently drops others (`uniqueItems`, some
 * formats); a structural pass covers required/type/enum/additionalProperties
 * either way. Keywords outside that set stay the MCP server's responsibility —
 * documented limit, not a silent accept of wrong *declared* args.
 */
function jsonSchemaToZod(schema: Record<string, unknown>): z.ZodType<unknown> {
  let converted: z.ZodType<unknown> | undefined
  try {
    converted = z.fromJSONSchema(schema as never) as unknown as z.ZodType<unknown>
  } catch {
    converted = undefined
  }
  return z.any()
    .meta(schema)
    .superRefine((value, ctx) => {
      if (converted) {
        const parsed = converted.safeParse(value)
        if (!parsed.success) {
          for (const issue of parsed.error.issues) {
            ctx.addIssue({
              code: 'custom',
              message: issue.message,
              path: issue.path as (string | number)[],
            })
          }
          return
        }
      }
      for (const issue of structuralIssues(value, schema)) {
        ctx.addIssue({ code: 'custom', message: issue.message, path: issue.path })
      }
    }) as unknown as z.ZodType<unknown>
}

const TYPE_CHECKS: Record<string, (value: unknown) => boolean> = {
  object: (v) => typeof v === 'object' && v !== null && !Array.isArray(v),
  array: (v) => Array.isArray(v),
  string: (v) => typeof v === 'string',
  number: (v) => typeof v === 'number' && Number.isFinite(v),
  integer: (v) => typeof v === 'number' && Number.isInteger(v),
  boolean: (v) => typeof v === 'boolean',
  null: (v) => v === null,
}

interface StructuralIssue {
  message: string
  path: (string | number)[]
}

/** Minimal JSON-schema checks for the parts zod may drop. Depth-bounded. */
function structuralIssues(
  value: unknown,
  schema: unknown,
  path: (string | number)[] = [],
  depth = 0,
): StructuralIssue[] {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return []
  if (depth > 4) return []
  const doc = schema as Record<string, unknown>
  const issues: StructuralIssue[] = []

  if (Array.isArray(doc.enum) && !doc.enum.some((candidate) => deepEqual(candidate, value))) {
    issues.push({ message: `must be one of ${JSON.stringify(doc.enum)}`, path })
  }
  if ('const' in doc && !deepEqual(doc.const, value)) {
    issues.push({ message: `must equal ${JSON.stringify(doc.const)}`, path })
  }

  const declared = doc.type
  const types = Array.isArray(declared) ? declared : declared === undefined ? [] : [declared]
  if (types.length > 0) {
    const checks = types
      .map((type) => (typeof type === 'string' ? TYPE_CHECKS[type] : undefined))
      .filter((check): check is (v: unknown) => boolean => check !== undefined)
    if (checks.length > 0 && !checks.some((check) => check(value))) {
      issues.push({ message: `must be ${types.join(' or ')}`, path })
      return issues
    }
  }

  if (Array.isArray(value)) {
    if (typeof doc.minItems === 'number' && value.length < doc.minItems) {
      issues.push({ message: `must have at least ${doc.minItems} items`, path })
    }
    if (doc.uniqueItems === true) {
      const seen = new Set<string>()
      for (const item of value) {
        const key = stableStringify(item)
        if (seen.has(key)) issues.push({ message: 'must not contain duplicate items', path })
        seen.add(key)
      }
    }
    if (doc.items && typeof doc.items === 'object' && !Array.isArray(doc.items)) {
      value.forEach((item, index) => {
        issues.push(...structuralIssues(item, doc.items, [...path, index], depth + 1))
      })
    }
    return issues
  }

  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>
    const properties = isRecord(doc.properties) ? doc.properties : undefined
    if (Array.isArray(doc.required)) {
      for (const key of doc.required) {
        if (typeof key === 'string' && !(key in record)) {
          issues.push({ message: 'required', path: [...path, key] })
        }
      }
    }
    if (properties) {
      for (const [key, child] of Object.entries(properties)) {
        if (key in record) {
          issues.push(...structuralIssues(record[key], child, [...path, key], depth + 1))
        }
      }
    }
    if (doc.additionalProperties === false && properties) {
      for (const key of Object.keys(record)) {
        if (!(key in properties)) {
          issues.push({ message: 'unrecognized key', path: [...path, key] })
        }
      }
    }
  }
  return issues
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function deepEqual(a: unknown, b: unknown): boolean {
  return stableStringify(a) === stableStringify(b)
}

function stableStringify(value: unknown): string {
  try {
    return JSON.stringify(value, (_key, item) =>
      isRecord(item)
        ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
        : item,
    )
  } catch {
    return String(value)
  }
}

// ── Host ──

interface OwnedTool {
  registryName: string
  schemaKey: string
  def: ToolDef
}

interface LiveServer {
  id: string
  name: string
  fingerprint: string
  client: McpClientLike
  down: boolean
  error?: string
  tools: Map<string, OwnedTool>
}

export function createMcpHost(options: McpHostOptions = {}): McpHost {
  const timeoutMs =
    typeof options.timeoutMs === 'number' && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS
  const outputDir = options.outputDir ?? join(tmpdir(), 'fatiao-mcp-output')
  const clientName = options.clientName ?? 'fatiao-desktop'
  const clientVersion = options.clientVersion ?? '1.0.0'

  /** id → live client. */
  const live = new Map<string, LiveServer>()
  /** id → last failure, cleared when that entry connects. */
  const errors = new Map<string, string>()
  /** The list the caller last handed us (drives status() order and `disabled` rows). */
  let lastEntries: McpHostServerEntry[] = []
  let closed = false
  let chain: Promise<void> = Promise.resolve()

  async function saveOutput(data: string | Uint8Array, extension: string): Promise<string> {
    await mkdir(outputDir, { recursive: true })
    const file = join(outputDir, `mcp-${Date.now()}-${randomUUID().slice(0, 8)}${extension}`)
    await writeFile(file, typeof data === 'string' ? data : Buffer.from(data))
    return file
  }

  function unregisterOwnedTools(server: LiveServer): boolean {
    let removed = false
    for (const owned of server.tools.values()) {
      // Only remove our own def: never a core/plugin tool that took the name.
      if (getTool(owned.registryName) === owned.def) {
        unregister(owned.registryName)
        removed = true
      }
    }
    server.tools.clear()
    if (removed) clearParametersCache()
    return removed
  }

  function markDown(server: LiveServer, message: string): void {
    if (server.down) return
    server.down = true
    server.error = message
    // Always drop this server's own tools; only the error bookkeeping is
    // guarded, because a close from a replaced client must not overwrite the
    // state of the live entry that took its place.
    unregisterOwnedTools(server)
    if (live.get(server.id) === server) errors.set(server.id, message)
  }

  function isCurrent(server: LiveServer): boolean {
    return live.get(server.id) === server
  }

  /** Register/replace/remove this server's tools from a fresh tools/list. */
  async function refreshTools(entry: McpHostServerEntry, server: LiveServer, mcp: McpModule) {
    if (server.client.serverCapabilities?.tools === undefined) {
      // A server that declares no tools capability may legally answer
      // tools/list with an error, so do not even ask.
      unregisterOwnedTools(server)
      return
    }
    const listed = await server.client.listTools({ timeoutMs })

    // Names this server still owns. A name that was ours but has since been
    // taken by a core/plugin tool is NOT ours: re-registering over it would be
    // exactly the overwrite this guard exists to prevent.
    const ownedNames = new Set(
      [...server.tools.values()]
        .filter((owned) => getTool(owned.registryName) === owned.def)
        .map((owned) => owned.registryName),
    )
    const assigned = new Set<string>()
    const isTaken = (candidate: string): boolean =>
      (isRegistered(candidate) && !ownedNames.has(candidate)) || assigned.has(candidate)
    const nameOf = (toolName: string): string => {
      // Keep a tool's existing name across re-syncs (stable ids for the model
      // and for the approval layer), as long as we still own it.
      const previous = server.tools.get(toolName)
      if (previous && getTool(previous.registryName) === previous.def) return previous.registryName
      return mcp.createMcpToolName(entry.name, toolName, isTaken)
    }

    const previous = new Map(server.tools)
    const next = new Map<string, OwnedTool>()
    const collisions: string[] = []
    let changed = false

    for (const tool of listed) {
      if (!tool || typeof tool.name !== 'string' || !tool.name) continue
      const schemaJson = mcp.normalizeMcpInputSchema(
        isRecord(tool.inputSchema) ? tool.inputSchema : {},
      )
      const defKey = `${stableStringify(schemaJson)}\u0000${tool.description ?? tool.title ?? ''}`
      const registryName = nameOf(tool.name)
      assigned.add(registryName)

      const prior = previous.get(tool.name)
      if (
        prior &&
        prior.registryName === registryName &&
        prior.schemaKey === defKey &&
        getTool(registryName) === prior.def
      ) {
        next.set(tool.name, prior)
        continue
      }

      const def = buildToolDef(entry, server, tool, schemaJson, registryName, mcp)
      if (isRegistered(registryName)) {
        if (!ownedNames.has(registryName) || getTool(registryName) !== previous.get(tool.name)?.def) {
          // Someone else owns the name: fail closed and keep theirs.
          collisions.push(registryName)
          continue
        }
        replaceTool(def)
      } else {
        register(def)
      }
      next.set(tool.name, { registryName, schemaKey: defKey, def })
      changed = true
    }

    for (const [toolName, prior] of previous) {
      if (next.has(toolName)) continue
      if (getTool(prior.registryName) === prior.def) unregister(prior.registryName)
      changed = true
    }

    server.tools = next
    server.error = collisions.length
      ? `tool name collision: ${collisions.join(', ')} already registered`
      : undefined
    if (changed) clearParametersCache()
  }

  function buildToolDef(
    entry: McpHostServerEntry,
    server: LiveServer,
    tool: McpToolDescriptor,
    schemaJson: Record<string, unknown>,
    registryName: string,
    mcp: McpModule,
  ): ToolDef {
    const serverToolName = tool.name
    const described =
      typeof tool.description === 'string' && tool.description.trim()
        ? tool.description.trim()
        : typeof tool.title === 'string' && tool.title.trim()
          ? tool.title.trim()
          : ''
    const description = described || `${serverToolName} (MCP server ${entry.name})`
    const fn = async (args: unknown, ctx?: InvokeContext): Promise<Observation> =>
      invokeMcpTool(entry, server, serverToolName, args, ctx, mcp)
    return {
      name: registryName,
      description,
      schema: jsonSchemaToZod(schemaJson),
      fn: fn as unknown as (args: unknown) => unknown,
      timeoutMs,
    }
  }

  async function invokeMcpTool(
    entry: McpHostServerEntry,
    server: LiveServer,
    serverToolName: string,
    args: unknown,
    ctx: InvokeContext | undefined,
    mcp: McpModule,
  ): Promise<Observation> {
    const signal = ctx?.signal
    if (signal?.aborted) return { ok: false, message: 'tool cancelled' }
    if (server.down || !isCurrent(server)) {
      return { ok: false, message: `MCP server ${entry.name} is not connected` }
    }
    const argsRecord = isRecord(args) ? args : {}

    let result: McpCallResult
    try {
      result = await server.client.callTool(serverToolName, argsRecord, { signal, timeoutMs })
    } catch (error) {
      if (mcp && error instanceof mcp.McpAbortError) {
        return { ok: false, message: 'tool cancelled' }
      }
      if (signal?.aborted) return { ok: false, message: 'tool cancelled' }
      if (mcp && error instanceof mcp.McpTimeoutError) {
        const limit = typeof error.timeoutMs === 'number' ? error.timeoutMs : timeoutMs
        return { ok: false, message: `MCP ${entry.name} timed out after ${limit}ms` }
      }
      if (mcp && error instanceof mcp.McpConnectionClosedError) {
        markDown(server, 'connection closed')
        return { ok: false, message: `MCP server ${entry.name} is not connected` }
      }
      if (mcp && error instanceof mcp.McpError) {
        const code = typeof error.code === 'number' ? `${error.code}: ` : ''
        return { ok: false, message: `MCP ${entry.name} rejected ${serverToolName}: ${code}${error.message}` }
      }
      const message = error instanceof Error ? error.message : String(error)
      return { ok: false, message: `MCP ${entry.name} ${serverToolName} failed: ${message}` }
    }
    return toObservation(result, entry, serverToolName, mcp)
  }

  async function toObservation(
    result: McpCallResult,
    entry: McpHostServerEntry,
    serverToolName: string,
    mcp: McpModule,
  ): Promise<Observation> {
    const parts = mcp.toLlmContent(result)
    // Bound text (head+tail, full copy saved) before anything else touches it.
    const limited = await mcp.limitMcpContent(parts, saveOutput)
    const text = limited.content
      .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
      .map((part) => part.text)
      .join('\n')
    if (result.isError === true) {
      return {
        ok: false,
        message: text || `MCP tool ${serverToolName} on ${entry.name} reported an error`,
      }
    }

    // The registry's Observation has no image channel (pi's bridge renders a
    // single text block), so image bytes are preserved on disk and referenced
    // from the text instead of being inlined as base64.
    const notes: string[] = []
    for (const part of limited.content) {
      if (part.type !== 'image') continue
      const bytes = Buffer.from(part.data, 'base64')
      if (bytes.byteLength > MAX_IMAGE_BYTES) {
        notes.push(`[image omitted: ${part.mimeType}, ${bytes.byteLength} bytes exceeds limit]`)
        continue
      }
      try {
        const file = await saveOutput(bytes, imageExtension(part.mimeType))
        notes.push(`[image saved: ${file} (${part.mimeType}, ${bytes.byteLength} bytes)]`)
      } catch (error) {
        notes.push(
          `[image not saved: ${part.mimeType}, ${bytes.byteLength} bytes, ${
            error instanceof Error ? error.message : String(error)
          }]`,
        )
      }
    }
    if (limited.fullOutputPath) notes.push(`[full output: ${limited.fullOutputPath}]`)
    const value = [text, ...notes].filter((chunk) => chunk.length > 0).join('\n')
    return { ok: true, value: value || 'ok' }
  }

  async function startServer(entry: McpHostServerEntry, mcp: McpModule): Promise<LiveServer> {
    const transport =
      entry.transport === 'stdio'
        ? new mcp.StdioTransport({
            command: entry.command,
            ...(entry.args ? { args: [...entry.args] } : {}),
            ...(entry.cwd ? { cwd: entry.cwd } : {}),
            // inheritEnv:false + allowlist: never hand the server process.env.
            env: stdioEnv(),
            inheritEnv: false,
            stderr: 'pipe',
            maxStderrBytes: 8 * 1024,
          })
        : new mcp.StreamableHttpTransport({ url: entry.url })

    const client = new mcp.McpClient({
      name: clientName,
      version: clientVersion,
      requestTimeoutMs: timeoutMs,
    })
    const server: LiveServer = {
      id: entry.id,
      name: entry.name,
      fingerprint: fingerprintOf(entry),
      client,
      down: false,
      tools: new Map(),
    }

    let timer: NodeJS.Timeout | undefined
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`MCP ${entry.name} initialize timed out after ${timeoutMs}ms`)),
          timeoutMs,
        )
      })
      await Promise.race([client.connect(transport), timeout])
      client.onClose(() => markDown(server, 'connection closed'))
      await refreshTools(entry, server, mcp)
    } catch (error) {
      unregisterOwnedTools(server)
      await client.close().catch(() => {})
      throw error
    } finally {
      if (timer) clearTimeout(timer)
    }
    return server
  }

  async function stopServer(server: LiveServer): Promise<void> {
    const wasCurrent = isCurrent(server)
    if (wasCurrent) live.delete(server.id)
    unregisterOwnedTools(server)
    server.down = true
    await server.client.close().catch(() => {})
  }

  async function doSync(entries: McpHostServerEntry[]): Promise<void> {
    if (closed) throw new Error('MCP host is closed')
    const mcp = await loadMcp()

    lastEntries = Array.isArray(entries) ? entries.slice() : []
    const desired = new Map<string, McpHostServerEntry>()
    const problems = new Map<string, string>()
    const seenIds = new Set<string>()

    for (const [index, entry] of lastEntries.entries()) {
      const id = idOf(entry, index)
      if (seenIds.has(id)) {
        problems.set(id, 'duplicate server id')
        continue
      }
      seenIds.add(id)
      if (entry?.enabled !== true) continue
      const problem = entryProblem(entry, mcp)
      if (problem) {
        problems.set(id, problem)
        continue
      }
      desired.set(id, entry)
    }

    // Server names share one tool namespace; two enabled servers with the same
    // name would shadow each other. First wins, the rest stay failed. This runs
    // BEFORE the stale sweep: an entry that loses the name race must have its
    // client and tools taken down like any other no-longer-wanted entry.
    const usedNames = new Set<string>()
    for (const [id, entry] of [...desired]) {
      if (usedNames.has(entry.name)) {
        problems.set(id, `duplicate server name "${entry.name}"`)
        desired.delete(id)
        continue
      }
      usedNames.add(entry.name)
    }

    // Entries that are gone, disabled, broken or re-configured lose their client.
    for (const server of [...live.values()]) {
      const target = desired.get(server.id)
      if (!target || fingerprintOf(target) !== server.fingerprint) {
        await stopServer(server)
      }
    }

    for (const [id, entry] of desired) {
      const existing = live.get(id)
      // A connection we are merely re-listing keeps working if the refresh
      // fails (its previous tools are still callable); a connection we are
      // establishing must not be left half-open.
      const reused = existing !== undefined && !existing.down
      try {
        if (reused) {
          existing.error = undefined
          await refreshTools(entry, existing, mcp)
          errors.delete(id)
          continue
        }
        if (existing) await stopServer(existing)
        const server = await startServer(entry, mcp)
        live.set(id, server)
        errors.delete(id)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (reused) {
          existing.error = message
        } else {
          const partial = live.get(id)
          if (partial) await stopServer(partial)
        }
        // Never let one server break the rest of the sync.
        errors.set(id, message)
      }
    }

    for (const [id, problem] of problems) errors.set(id, problem)
    // Drop bookkeeping for ids the caller no longer lists.
    for (const id of [...errors.keys()]) if (!seenIds.has(id)) errors.delete(id)
  }

  function sync(entries: McpHostServerEntry[]): Promise<void> {
    const next = chain.then(() => doSync(entries))
    // A failed sync must not poison the chain for the next caller.
    chain = next.catch(() => {})
    return next
  }

  function status(): McpHostStatus[] {
    const out: McpHostStatus[] = []
    const seen = new Set<string>()
    for (const [index, entry] of lastEntries.entries()) {
      const id = idOf(entry, index)
      if (seen.has(id)) continue
      seen.add(id)
      const server = live.get(id)
      if (entry?.enabled !== true) {
        out.push({ id, state: 'disabled', toolCount: 0 })
        continue
      }
      if (server && !server.down) {
        const error = server.error
        out.push({
          id,
          state: 'connected',
          toolCount: server.tools.size,
          ...(error ? { error } : {}),
        })
        continue
      }
      out.push({
        id,
        state: 'error',
        toolCount: 0,
        error: errors.get(id) ?? server?.error ?? 'not connected',
      })
    }
    return out
  }

  async function close(): Promise<void> {
    if (closed) return
    closed = true
    await chain.catch(() => {})
    for (const server of [...live.values()]) await stopServer(server)
    live.clear()
    errors.clear()
    lastEntries = []
  }

  return { sync, close, status }
}

function idOf(entry: McpHostServerEntry | undefined, index: number): string {
  const raw = (entry as { id?: unknown } | undefined)?.id
  return typeof raw === 'string' && raw.length > 0 ? raw : `#${index}`
}

function fingerprintOf(entry: McpHostServerEntry): string {
  return stableStringify({
    id: entry.id,
    name: entry.name,
    enabled: entry.enabled,
    transport: entry.transport,
    command: (entry as { command?: unknown }).command,
    args: (entry as { args?: unknown }).args,
    cwd: (entry as { cwd?: unknown }).cwd,
    url: (entry as { url?: unknown }).url,
  })
}

function entryProblem(entry: McpHostServerEntry, mcp: McpModule): string | undefined {
  if (!isRecord(entry)) return 'server entry must be an object'
  if (typeof entry.id !== 'string' || entry.id.length === 0) return 'server entry needs a non-empty id'
  if (typeof entry.name !== 'string' || entry.name.length === 0) return 'server entry needs a name'
  if (entry.transport !== 'stdio' && entry.transport !== 'http') {
    return `unsupported transport ${JSON.stringify((entry as { transport?: unknown }).transport)}`
  }
  if (entry.transport === 'stdio') {
    if (typeof entry.command !== 'string' || entry.command.length === 0) {
      return 'stdio server needs a command'
    }
    if (entry.args !== undefined && !(Array.isArray(entry.args) && entry.args.every((a) => typeof a === 'string'))) {
      return 'stdio args must be an array of strings'
    }
    if (entry.cwd !== undefined && typeof entry.cwd !== 'string') return 'stdio cwd must be a string'
  } else if (typeof entry.url !== 'string' || entry.url.length === 0) {
    return 'http server needs a url'
  }
  // The dependency validates the name alphabet ([A-Za-z0-9_-]+) and the URL.
  const raw =
    entry.transport === 'stdio'
      ? {
          type: 'stdio',
          command: entry.command,
          ...(entry.args ? { args: entry.args } : {}),
          ...(entry.cwd ? { cwd: entry.cwd } : {}),
        }
      : { type: 'http', url: entry.url }
  const validated = mcp.validateMcpServerConfig(entry.name, raw)
  if (validated.kind === 'invalid') return validated.error ?? 'invalid server configuration'
  if (validated.kind !== entry.transport) return 'transport does not match server configuration'
  return undefined
}

function imageExtension(mimeType: string): string {
  switch (mimeType) {
    case 'image/png':
      return '.png'
    case 'image/jpeg':
    case 'image/jpg':
      return '.jpg'
    case 'image/gif':
      return '.gif'
    case 'image/webp':
      return '.webp'
    default:
      return '.bin'
  }
}
