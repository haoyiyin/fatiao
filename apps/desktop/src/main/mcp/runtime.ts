// mcp/runtime.ts — process lifecycle + config glue for the MCP host.
//
// Scope: exactly the pieces `./host` and `./store` deliberately do not own —
//
//   · ONE host singleton, scoped to the CURRENT data root. A different data root
//     (an isolated profile) gets a different host; the old one is closed so its
//     children and tools can never leak across profiles.
//   · the boot hook (`startMcpRuntime`). Returns immediately: the initial
//     `read → sync` runs in the BACKGROUND, so a slow/hung stdio server can
//     never delay the main window. Every failure is caught and logged here —
//     a background sync must never surface as an unhandled rejection.
//   · the quit hook (`shutdownMcpRuntime`). Closes the clients THIS host owns
//     and nothing else (no pgrep, no process-tree sweep, no signals to servers
//     we did not spawn), bounded so quit cannot hang on a wedged server.
//   · the three config operations the IPC layer exposes:
//       listMcpServers     — snapshot of the in-memory state (waits, bounded,
//                            for an in-flight sync so the UI never reads a
//                            half-applied list);
//       saveMcpServers     — write a COMPLETE validated list, then reconcile;
//       refreshMcpServers  — re-read the on-disk file, then reconcile.
//     "Reconcile" is always `host.sync(entries)`: it connects new/enabled
//     servers, re-uses unchanged ones, and throws away the client + registry
//     tools of every disabled, deleted or re-configured entry.
//
// Frozen semantics (from the brief), all fail-closed:
//   · no server auto-add / auto-enable — nothing here ever invents or flips an
//     entry; `enabled` is copied verbatim from the caller / the file;
//   · a corrupt or unreadable config is NEVER rewritten, truncated or reset: the
//     store's actionable message (path + reason + "left untouched") is surfaced
//     to the caller, the connections a last-good list already owns stay up, and
//     the file is left for the user to fix;
//   · save validates the whole list through the store BEFORE any byte is
//     written, so an invalid save keeps the previous config exactly as it was;
//   · the dynamic ESM import of `@earendil-works/pi-mcp` stays inside
//     `./host` (`loadMcp()`); this module never imports the package.

import { readMcpServers, writeMcpServers, type McpServerEntry } from './store'
import { createMcpHost, type McpHost, type McpHostStatus } from './host'

// ── Public types ──

/** Error codes the IPC layer forwards as `fatiaoCode`. */
export type McpRuntimeErrorCode = 'E_MCP_CONFIG' | 'E_MCP_SAVE' | 'E_MCP_RUNTIME'

/**
 * A runtime failure that already carries an actionable, user-facing message.
 * Anything else that escapes this module is an unexpected bug and the IPC layer
 * still answers a `Result` envelope (never a thrown handler).
 */
export class McpRuntimeError extends Error {
  readonly code: McpRuntimeErrorCode
  constructor(code: McpRuntimeErrorCode, message: string) {
    super(message)
    this.name = 'McpRuntimeError'
    this.code = code
  }
}

/** The frozen `mcp:list` / `mcp:save` / `mcp:refresh` payload. */
export interface McpRuntimeSnapshot {
  servers: McpServerEntry[]
  /** `host.status()` — counts only; tool NAMES are never claimed here. */
  status: McpHostStatus[]
}

/** How long a caller waits for an in-flight sync before reading the current state. */
export const MCP_READY_TIMEOUT_MS = 15_000
/** How long quit waits for the owned clients to close before giving up. */
export const MCP_QUIT_CLOSE_TIMEOUT_MS = 5_000

// ── Internal state ──

interface McpRuntime {
  /** Resolved data root this host belongs to (exact string match on re-entry). */
  dataRoot: string
  host: McpHost
  /** The initial background sync has been queued. */
  started: boolean
  closed: boolean
  /** Last successful read of the config file — also what the host was synced to. */
  entries: McpServerEntry[]
  /** Set when the config file could not be read/validated; cleared by a good read. */
  configError?: string
  /** Set when `host.sync()` itself failed (e.g. the ESM dependency is missing). */
  syncError?: string
  /** Settles when the most recently queued sync settles. Never rejects. */
  ready: Promise<void>
  /** Serialises sync work; never rejects, so one failure cannot poison the next. */
  chain: Promise<void>
  lastSyncAt?: number
}

/** The single host for the current data root. */
let runtime: McpRuntime | undefined

function logError(...args: unknown[]): void {
  console.error('[mcp]', ...args)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function rootOf(dataRoot: unknown): string {
  if (typeof dataRoot !== 'string' || dataRoot.trim().length === 0) {
    throw new McpRuntimeError('E_MCP_RUNTIME', 'mcp runtime: dataRoot must be a non-empty string')
  }
  // The store resolves/validates the real path (symlink + jail checks); keep the
  // caller's string as the identity of the profile so `===` stays predictable.
  return dataRoot
}

// ── Runtime identity ──

/**
 * Get-or-create the host for `dataRoot`.
 *
 * A DIFFERENT root closes the previous host first (its clients and their
 * registry tools go away with it) so two profiles can never both own tools.
 * Closing is fire-and-forget here: a wedged server must not block a read, and
 * `shutdownMcpRuntime()` is the place that waits.
 */
function ensureRuntime(dataRoot: string): McpRuntime {
  const root = rootOf(dataRoot)
  if (runtime && !runtime.closed) {
    if (runtime.dataRoot === root) return runtime
    const stale = runtime
    runtime = undefined
    logError(`data root changed (${stale.dataRoot} → ${root}); closing the previous host`)
    void disposeRuntime(stale, MCP_QUIT_CLOSE_TIMEOUT_MS)
  }
  const created: McpRuntime = {
    dataRoot: root,
    host: createMcpHost(),
    started: false,
    closed: false,
    entries: [],
    ready: Promise.resolve(),
    chain: Promise.resolve(),
  }
  runtime = created
  return created
}

/** Queue the boot sync exactly once per runtime. Never awaits, never rejects. */
function ensureStarted(rt: McpRuntime): void {
  if (rt.started) return
  rt.started = true
  void queueSync(rt, 'startup').catch((error) => {
    logError(`startup sync failed: ${messageOf(error)}`)
  })
}

// ── Sync ──

/**
 * Read the config and reconcile the host with it.
 *
 * Throws `E_MCP_CONFIG` when the file cannot be read/validated — after recording
 * the message on the runtime and WITHOUT touching the disk or the live clients.
 * A `host.sync()` failure is recorded (`syncError`) but not rethrown: the status
 * snapshot can explain it per enabled server and background callers stay silent.
 */
async function applyConfig(rt: McpRuntime, reason: string): Promise<void> {
  if (rt.closed) throw new McpRuntimeError('E_MCP_RUNTIME', 'MCP runtime is closed')

  let entries: McpServerEntry[]
  try {
    entries = readMcpServers(rt.dataRoot)
  } catch (error) {
    // Corrupt/unreadable/invalid config: surface it, keep last-known-good
    // connections, never write. `readMcpServers` never repairs either.
    rt.configError = messageOf(error)
    rt.syncError = undefined
    throw new McpRuntimeError('E_MCP_CONFIG', rt.configError)
  }
  rt.configError = undefined
  // Publish the intended list BEFORE connecting: a server that is slow to start
  // must still be listed (as `error`) instead of silently missing.
  rt.entries = entries

  try {
    await rt.host.sync(entries)
    rt.syncError = undefined
  } catch (error) {
    rt.syncError = messageOf(error)
    logError(`sync(${reason}) failed: ${rt.syncError}`)
  }
  rt.lastSyncAt = Date.now()
}

/**
 * Serialise one read+sync onto the runtime chain and expose a settled promise
 * (`ready`) for callers that must not observe a half-applied list.
 */
function queueSync(rt: McpRuntime, reason: string): Promise<void> {
  if (rt.closed) return Promise.reject(new McpRuntimeError('E_MCP_RUNTIME', 'MCP runtime is closed'))
  const run = rt.chain.then(() => applyConfig(rt, reason))
  rt.chain = run.then(
    () => undefined,
    () => undefined,
  )
  rt.ready = rt.chain
  return run
}

/** Wait for the queued sync, capped: a hung server must not hang the caller. */
async function waitReady(rt: McpRuntime, timeoutMs: number): Promise<boolean> {
  if (rt.closed) return true
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true
      resolve()
    }, timeoutMs)
  })
  try {
    await Promise.race([rt.ready, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
  if (timedOut) {
    logError(`sync still running after ${timeoutMs}ms; returning the current state`)
    return false
  }
  return true
}

// ── Status ──

/** Status rows for a list we know but could not hand to the host at all. */
function unreachableStatus(entries: McpServerEntry[], message: string): McpHostStatus[] {
  const rows: McpHostStatus[] = []
  for (const entry of entries) {
    if (entry.enabled !== true) {
      rows.push({ id: entry.id, state: 'disabled', toolCount: 0 })
      continue
    }
    rows.push({ id: entry.id, state: 'error', toolCount: 0, error: message })
  }
  return rows
}

/** The frozen payload. Entries are copies — callers cannot mutate runtime state. */
function snapshotOf(rt: McpRuntime): McpRuntimeSnapshot {
  const status = rt.syncError ? unreachableStatus(rt.entries, rt.syncError) : rt.host.status()
  return {
    servers: rt.entries.map((entry) => structuredClone(entry)),
    status: status.map((row) => ({ ...row })),
  }
}

function assertNoConfigError(rt: McpRuntime): void {
  if (rt.configError) throw new McpRuntimeError('E_MCP_CONFIG', rt.configError)
}

// ── Lifecycle (called from main/index.ts) ──

/**
 * Boot hook. Creates the host for `dataRoot` and starts the initial
 * `read → sync` in the background.
 *
 * Returns `void`, immediately: the window creation that follows must not wait
 * for any server (an `npx` stdio server can take seconds, a locked-down one
 * never answers at all). Total by design — a bad data root or a corrupt config
 * logs once and leaves the rest of boot untouched.
 */
export function startMcpRuntime(dataRoot: string): void {
  try {
    const rt = ensureRuntime(dataRoot)
    ensureStarted(rt)
  } catch (error) {
    logError(`startup skipped: ${messageOf(error)}`)
  }
}

/**
 * Quit hook. Closes the clients this host owns — exactly those, no discovery of
 * other processes — and forgets the singleton so a later call (or a test) starts
 * from a clean slate. Bounded: a wedged child cannot hold the quit path.
 */
export async function shutdownMcpRuntime(options: { timeoutMs?: number } = {}): Promise<void> {
  const rt = runtime
  if (!rt) return
  runtime = undefined
  await disposeRuntime(rt, options.timeoutMs ?? MCP_QUIT_CLOSE_TIMEOUT_MS)
}

async function disposeRuntime(rt: McpRuntime, timeoutMs: number): Promise<void> {
  rt.closed = true
  const closing = rt.host.close().catch((error: unknown) => {
    logError(`host close failed: ${messageOf(error)}`)
  })
  const finished = await Promise.race([closing.then(() => true), delay(timeoutMs).then(() => false)])
  if (!finished) logError(`host close still running after ${timeoutMs}ms; leaving it to process exit`)
}

// ── Config operations (called from ./ipc) ──

/**
 * Current state. Waits (bounded) for an in-flight sync so the first `mcp:list`
 * after boot cannot report an empty list; a corrupt config throws `E_MCP_CONFIG`
 * with the store's actionable message instead of pretending there are no servers.
 */
export async function listMcpServers(dataRoot: string): Promise<McpRuntimeSnapshot> {
  const rt = ensureRuntime(dataRoot)
  ensureStarted(rt)
  await waitReady(rt, MCP_READY_TIMEOUT_MS)
  assertNoConfigError(rt)
  return snapshotOf(rt)
}

/**
 * Replace the configured server list with `servers` (a COMPLETE list), then
 * reconcile the host with what is now on disk.
 *
 * `writeMcpServers` validates the whole list (schema, ids, URL, size) before the
 * first byte is written, so an invalid save throws and the previous config is
 * preserved byte-for-byte. Nothing is added or enabled here: the caller's list
 * is written as given.
 */
export async function saveMcpServers(
  dataRoot: string,
  servers: McpServerEntry[],
): Promise<McpRuntimeSnapshot> {
  const rt = ensureRuntime(dataRoot)
  ensureStarted(rt)

  try {
    writeMcpServers(rt.dataRoot, servers)
  } catch (error) {
    throw new McpRuntimeError('E_MCP_SAVE', messageOf(error))
  }

  try {
    // Re-read instead of syncing the caller's object: the file is the source of
    // truth, and this also proves the write round-trips through the reader.
    await queueSync(rt, 'save')
  } catch (error) {
    throw new McpRuntimeError(
      'E_MCP_SAVE',
      `the server list was written, but the MCP runtime could not apply it: ${messageOf(error)}`,
    )
  }
  return snapshotOf(rt)
}

/**
 * Re-read `<dataRoot>/agent/mcp.json` and reconcile the host (disabled/deleted
 * entries lose their client and their registry tools). Throws `E_MCP_CONFIG` on
 * a corrupt file — untouched, unreset.
 */
export async function refreshMcpServers(dataRoot: string): Promise<McpRuntimeSnapshot> {
  const rt = ensureRuntime(dataRoot)
  ensureStarted(rt)
  await queueSync(rt, 'refresh')
  return snapshotOf(rt)
}

/**
 * The synchronization seam for anything that needs the tools to be live before
 * it snapshots the registry (an agent run builds its tool list from
 * `tools/registry` via `fatiaoToolsExtension`). Resolves `true` when no sync is
 * in flight, `false` if the budget ran out — it never rejects and never waits
 * unbounded.
 */
export async function whenMcpReady(timeoutMs: number = MCP_READY_TIMEOUT_MS): Promise<boolean> {
  const rt = runtime
  if (!rt || rt.closed) return true
  return waitReady(rt, timeoutMs)
}

/** Diagnostics for boot logging / selfchecks. Copy, not live state. */
export function mcpRuntimeInfo():
  | { dataRoot: string; started: boolean; serverCount: number; configError?: string; syncError?: string }
  | undefined {
  if (!runtime) return undefined
  return {
    dataRoot: runtime.dataRoot,
    started: runtime.started,
    serverCount: runtime.entries.length,
    ...(runtime.configError ? { configError: runtime.configError } : {}),
    ...(runtime.syncError ? { syncError: runtime.syncError } : {}),
  }
}
