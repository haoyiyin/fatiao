import { join, resolve } from 'path'
import { mkdirSync, renameSync, existsSync, readdirSync, rmdirSync } from 'fs'

export function agentDir(dataRoot: string): string {
  return join(dataRoot, 'agent')
}

export function authPath(dataRoot: string): string {
  return join(agentDir(dataRoot), 'auth.json')
}

export function modelsPath(dataRoot: string): string {
  return join(agentDir(dataRoot), 'models.json')
}

/**
 * OS-encrypted provider credentials (#166) — the durable SoR for API keys.
 *
 * `agent/auth.json` remains on disk as the *legacy* shape pi still reads (and
 * as a migration source), but every secret that lands there is written through
 * `credentials/encryptedStore.ts`, which seals it here. Until the migration has
 * run, this file may not exist at all: readers must treat "missing" as
 * "no encrypted credential yet", never as an error.
 */
export function credentialsPath(dataRoot: string): string {
  return join(agentDir(dataRoot), 'credentials.enc')
}

export function memoryDir(dataRoot: string): string {
  return resolve(join(agentDir(dataRoot), 'memory'))
}

// ── helpers ────────────────────────────────────────────────────────

function tryRename(from: string, to: string, label: string): void {
  try {
    renameSync(from, to)
  } catch (err) {
    console.warn(`[agentPaths] migrate ${label}: rename failed`, (err as Error).message)
  }
}

function tryRmdir(dir: string, label: string): void {
  try {
    rmdirSync(dir)
  } catch (err) {
    console.warn(`[agentPaths] migrate ${label}: rmdir failed`, (err as Error).message)
  }
}

function statDir(path: string): { exists: boolean; entries: string[] } {
  try {
    return { exists: true, entries: readdirSync(path) }
  } catch {
    return { exists: false, entries: [] }
  }
}

// ── migrate ────────────────────────────────────────────────────────

/**
 * Idempotent migration: move old pi-prefixed agent files to new agent/ layout.
 *
 * Old layout (dataRoot):
 *   pi/auth.json        → agent/auth.json
 *   pi/models.json      → agent/models.json
 *   pi/pi-hermes-memory → agent/memory
 *
 * Rules:
 * - If old exists and new does NOT exist → renameSync(old, new)
 * - If BOTH exist → keep new, leave old in place (no data loss)
 * - If pi/ becomes empty after migration → rmdirSync it
 * - Errors are caught and logged; NEVER throws (boot must survive)
 * - Idempotent: safe to call multiple times
 */
export function migrateAgentLayoutIfNeeded(dataRoot: string): void {
  const agent = agentDir(dataRoot)
  const piDir = join(dataRoot, 'pi')

  // 1. ensure agent/ directory exists
  try {
    mkdirSync(agent, { recursive: true })
  } catch (err) {
    console.warn('[agentPaths] migrate: mkdir agent/ failed', (err as Error).message)
    return // can't proceed without agent dir
  }

  const oldAuth = join(piDir, 'auth.json')
  const newAuth = authPath(dataRoot)
  const oldModels = join(piDir, 'models.json')
  const newModels = modelsPath(dataRoot)
  const oldMemory = join(piDir, 'pi-hermes-memory')
  const newMemory = memoryDir(dataRoot)

  // 2. auth.json
  if (existsSync(oldAuth) && !existsSync(newAuth)) {
    tryRename(oldAuth, newAuth, 'auth.json')
  } else if (existsSync(oldAuth) && existsSync(newAuth)) {
    console.warn('[agentPaths] migrate: both old and new auth.json exist, keeping new')
  }

  // 3. models.json
  if (existsSync(oldModels) && !existsSync(newModels)) {
    tryRename(oldModels, newModels, 'models.json')
  } else if (existsSync(oldModels) && existsSync(newModels)) {
    console.warn('[agentPaths] migrate: both old and new models.json exist, keeping new')
  }

  // 4. memory dir
  if (existsSync(oldMemory) && !existsSync(newMemory)) {
    tryRename(oldMemory, newMemory, 'memory')
  } else if (existsSync(oldMemory) && existsSync(newMemory)) {
    console.warn('[agentPaths] migrate: both old and new memory dirs exist, keeping new')
  }

  // 5. cleanup empty pi/ directory
  const pi = statDir(piDir)
  if (pi.exists && pi.entries.length === 0) {
    tryRmdir(piDir, 'pi/ (empty)')
  } else if (pi.exists && pi.entries.length > 0) {
    // ponytail: allowlist guards historical pi/ leftovers that are no longer written;
    // add to set only when a new pi/ writer is confirmed via grep.
    const LEGACY_ALLOW = new Set([
      '.pi-hermes-locks.sqlite',
      'hermes-memory-config.json',
      'models-store.json',
    ])
    const unknown = pi.entries.filter((e) => !LEGACY_ALLOW.has(e))
    if (unknown.length === 0) {
      // all residual entries are known legacy leftovers → silent (debug only)
    } else {
      console.warn(
        `[agentPaths] migrate: pi/ still has ${pi.entries.length} entries (${pi.entries.join(', ')}), leaving in place`
      )
    }
  }
}
