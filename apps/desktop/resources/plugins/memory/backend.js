// memory/backend.js — renderer-facing services for the memory pack config page.
// Plain ESM; loaded by pluginRuntime.loadPackBackend via pathToFileURL import.
//
// Ports the host's memory:list / memory:remove / memory:replace IPC handlers
// (src/main/memoryIpc.ts) behind the generic PORT A `ctx.host.call(method,args)`
// route. The UI half uses `list` / `remove` / `replace`; error semantics match
// the old envelope: a failed call throws with the same sanitized message.

import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { listMemoryEntries, removeMemoryEntry, replaceMemoryEntry, setMemoryIndexReconciler } from './memoryStore.js'
import { createMemoryOpsExecutor } from './memoryLearn.js'
import { deleteMemory } from './memoryIndex.js'
import { setMemoryDatabase, closeMemoryDb } from './memoryDb.js'

const PATH_LEAK = /[A-Za-z]:\\|[\\/](Users|home|usr|var|tmp|etc|opt)[\\/]/

function sanitize(msg, fallback) {
  return PATH_LEAK.test(msg) ? fallback : msg
}

function invalid(message) {
  return new Error(message)
}

function assertTarget(target) {
  if (target !== 'user' && target !== 'memory' && target !== 'failure') {
    throw invalid('target: must be one of user|memory|failure')
  }
}

function assertContent(content) {
  if (typeof content !== 'string' || content.length < 1 || content.length > 64000) {
    throw invalid('content: must be 1–64000 characters')
  }
}

function findDataRoot() {
  const env = (process.env.FATIAO_DATA_ROOT || '').trim()
  if (env) return env
  // <dataRoot>/agent/plugins/<slug>/backend.js → up three levels.
  const packDir = dirname(fileURLToPath(import.meta.url))
  return resolve(packDir, '..', '..', '..')
}

export async function register(bridge) {
  let dataRoot = findDataRoot()

  const dataDir = () => join(dataRoot, 'agent', 'plugins', bridge.slug, 'data')

  // The pack owns its SQLite index; absence (ABI/missing) keeps the markdown
  // store working and the FTS reconcile a no-op — same soft-fail as the host.
  try {
    const mod = await bridge.require('better-sqlite3')
    const Database = mod?.default ?? mod
    if (typeof Database === 'function') {
      setMemoryDatabase(Database)
      setMemoryIndexReconciler((target, content) => {
        try {
          const r = deleteMemory(dataDir(), { target, content })
          return r.ok ? r.deleted : false
        } catch {
          return false
        }
      })
    }
  } catch (err) {
    console.warn('[memory] better-sqlite3 unavailable in backend:', err instanceof Error ? err.message : String(err))
  }

  bridge.registerService('setDataRoot', (args) => {
    const root = args && typeof args.root === 'string' ? args.root : ''
    if (root) dataRoot = root
    return { ok: true }
  })

  bridge.registerService('list', () => listMemoryEntries(dataDir()))

  // Cross-pack seam: the evolution pack applies `kind:'memory'` refinements
  // through the allowlisted host service `memoryOps`, which the host routes back
  // here BY NAME (invokeServiceByName). The store stays pack-owned — the host
  // never reads or writes these files.
  const memoryOps = createMemoryOpsExecutor(dataDir())
  bridge.registerService('memoryOps', (args) => {
    const op = args && typeof args === 'object' ? args.op : undefined
    if (op === 'probe') return { ok: true }
    if (op === 'execute') return memoryOps.execute(args.ops)
    if (op === 'restore') return memoryOps.restore(args.files)
    if (op === 'readTarget') return memoryOps.readTarget(args.target)
    throw new Error(`memoryOps: unknown op ${String(op)}`)
  })

  bridge.registerService('remove', (args) => {
    const target = args?.target
    assertTarget(target)
    assertContent(args?.content)
    try {
      return removeMemoryEntry(dataDir(), target, args.content)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const notFound = /not found|no matching/i.test(msg)
      throw invalid(sanitize(msg, notFound ? 'Memory entry not found' : 'Failed to remove memory'))
    }
  })

  bridge.registerService('replace', (args) => {
    const target = args?.target
    assertTarget(target)
    assertContent(args?.content)
    assertContent(args?.newText)
    try {
      return replaceMemoryEntry(dataDir(), target, args.content, args.newText)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const notFound = /not found|no matching/i.test(msg)
      throw invalid(sanitize(msg, notFound ? 'Memory entry not found' : 'Failed to replace memory'))
    }
  })

  // FIX 10: the host disposes the backend BEFORE deleting/renaming the pack dir
  // (removePlugin on uninstall, deactivatePackBackend on workshop update). The
  // SQLite handle is cached for the process lifetime and WAL keeps `-wal`/
  // `-shm` open, which win32 cannot delete while the handle lives. Returning a
  // disposer makes disposePackBackend close it first; closeMemoryDb is
  // idempotent and openMemoryDb reopens on demand (enable/update reloads the
  // backend module anyway).
  return () => closeMemoryDb()
}
