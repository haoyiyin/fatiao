// Host-owned memory runtime barrel.
// Re-exports the markdown store, content scanner, FTS index, learn loop,
// session search, extension factory and UI-facing helpers so host callers can
// drop the `memory` plugin pack entirely in Lane 118-C.

export * from './contentScanner.js'
export * from './correctionDetect.js'
export * from './llmQueue.js'
export * from './memoryDb.js'
export * from './memoryIndex.js'
export * from './memoryStore.js'
export * from './memoryPolicy.js'
export * from './memoryLearn.js'
export * from './sessionIndex.js'
export * from './extension.js'

import { join } from 'node:path'
import {
  addMemoryEntry,
  listMemoryEntries,
  memoryDirForBot,
  removeMemoryEntry,
  replaceMemoryEntry,
  resolveBotId,
  type AddMemoryEntryOpts,
  type AddMemoryEntryResult,
  type ListMemoryEntriesResult,
  type MemoryTarget,
} from './memoryStore.js'
import { createMemoryOpsExecutor, type MemoryOp, type MemoryOpsExecutor } from './memoryLearn.js'

const MEMORY_TARGETS: readonly MemoryTarget[] = ['user', 'memory', 'failure']

/** Generic path-leak guard mirrored from the old memory pack backend. */
export const MEMORY_PATH_LEAK_RE = /[A-Za-z]:\\|[\\/](Users|home|usr|var|tmp|etc|opt)[\\/]/

/** Replace an error message that leaks a host path with a safe fallback. */
export function sanitizeMemoryError(message: unknown, fallback = 'Memory operation failed'): string {
  const msg = message instanceof Error ? message.message : String(message ?? '')
  return MEMORY_PATH_LEAK_RE.test(msg) ? fallback : msg
}

function assertMemoryTarget(target: unknown): asserts target is MemoryTarget {
  if (typeof target !== 'string' || !MEMORY_TARGETS.includes(target as MemoryTarget)) {
    throw new Error('target: must be one of user|memory|failure')
  }
}

function assertMemoryContent(content: unknown, field = 'content'): asserts content is string {
  if (typeof content !== 'string' || content.length < 1 || content.length > 64000) {
    throw new Error(`${field}: must be 1–64000 characters`)
  }
}

/** Resolve one bot's memory directory with zero-migration compatibility. */
export function hostMemoryDirForBot(dataRoot: string, botId?: string | null): string {
  const legacyDir = join(dataRoot, 'agent', 'plugins', 'memory', 'data')
  return memoryDirForBot(dataRoot, resolveBotId(botId, undefined, dataRoot), legacyDir)
}

/**
 * UI-facing list helper. `default`/omitted reads the legacy
 * `<dataRoot>/agent/plugins/memory/data`; any other bot reads
 * `<dataRoot>/bots/<botId>/memory`.
 */
export function listHostBotMemory(dataRoot: string, botId?: string | null): ListMemoryEntriesResult {
  return listMemoryEntries(hostMemoryDirForBot(dataRoot, botId))
}

/** UI-facing add helper (validates target/content; adds created metadata). */
export function addHostBotMemory(
  dataRoot: string,
  botId: string | null | undefined,
  target: MemoryTarget | string,
  content: string,
  opts?: AddMemoryEntryOpts,
): AddMemoryEntryResult {
  assertMemoryTarget(target)
  assertMemoryContent(content)
  const dir = hostMemoryDirForBot(dataRoot, botId)
  return addMemoryEntry(dir, target, content, {
    metadata: { created: new Date().toISOString() },
    ...opts,
  })
}

/** UI-facing remove helper with sanitized not-found/generic errors. */
export function removeHostBotMemory(
  dataRoot: string,
  botId: string | null | undefined,
  target: MemoryTarget | string,
  content: string,
): { removed: boolean; sqliteReconciled: boolean } {
  assertMemoryTarget(target)
  assertMemoryContent(content)
  const dir = hostMemoryDirForBot(dataRoot, botId)
  try {
    return removeMemoryEntry(dir, target, content)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const notFound = /not found|no matching/i.test(msg)
    throw new Error(sanitizeMemoryError(msg, notFound ? 'Memory entry not found' : 'Failed to remove memory'))
  }
}

/** UI-facing replace helper with sanitized not-found/generic errors. */
export function replaceHostBotMemory(
  dataRoot: string,
  botId: string | null | undefined,
  target: MemoryTarget | string,
  content: string,
  newText: string,
): { replaced: boolean; sqliteReconciled: boolean } {
  assertMemoryTarget(target)
  assertMemoryContent(content)
  assertMemoryContent(newText, 'newText')
  const dir = hostMemoryDirForBot(dataRoot, botId)
  try {
    return replaceMemoryEntry(dir, target, content, newText)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const notFound = /not found|no matching/i.test(msg)
    throw new Error(sanitizeMemoryError(msg, notFound ? 'Memory entry not found' : 'Failed to replace memory'))
  }
}

export interface HostMemoryOpsArgs {
  op?: string
  botId?: string
  sessionId?: string
  ops?: MemoryOp[]
  files?: Record<string, { preContent: string }>
  target?: string
}

/**
 * Host service entry point for `pluginRuntime.ts`'s `memoryOps` bridge service
 * (evolution pack finishes memory refinements through it). Mirrors the old
 * pack backend's `memoryOps` service verbatim.
 */
export async function executeHostMemoryOps(dataRoot: string, rawArgs: unknown): Promise<unknown> {
  const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as HostMemoryOpsArgs
  const op = args.op
  if (op === 'probe') return { ok: true }
  const dir = hostMemoryDirForBot(dataRoot, resolveBotId(args.botId, args.sessionId, dataRoot))
  const memoryOps: MemoryOpsExecutor = createMemoryOpsExecutor(dir)
  if (op === 'execute') return memoryOps.execute(Array.isArray(args.ops) ? args.ops : [])
  if (op === 'restore') return memoryOps.restore(args.files && typeof args.files === 'object' ? args.files : {})
  if (op === 'readTarget') return memoryOps.readTarget(String(args.target ?? ''))
  throw new Error(`memoryOps: unknown op ${String(op)}`)
}
